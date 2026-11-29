// A snapshot's text, read and judged: refused whole, or its file rows each kept or refused.
// (Pure ASCII; see the note at the top of Text.cs.)
using System;
using System.Collections.Generic;
using System.Globalization;

namespace S3CabRestore
{
    /// <summary>The snapshot isn't what it claims to be; nothing of it is restored.</summary>
    sealed class RefusedException : Exception
    {
        public RefusedException(string message) : base(message) { }
    }

    sealed class FileRow
    {
        public int Line;             // 1-based, in the decompressed text
        public string Hash;
        public string Path = "";     // verbatim: everything after the fourth tab
        public long MtimeMs;         // since 1970, from the stored instant
        public string TimeText;
        public PathParts Parts;
        public string Refusal;       // why this one path is refused; null when it restores
    }

    sealed class Snapshot
    {
        public readonly List<FileRow> Rows = new List<FileRow>();
        public readonly List<MemberDir> Dirs = new List<MemberDir>();
        public string Start;         // the last @SNAPSHOT START's instant, when it is a real one; else null
        public int Lines;

        const char Tab = (char)9, CR = (char)13, LF = (char)10, NUL = (char)0;

        public static Snapshot Parse(byte[] bytes)
        {
            string text = Text.DecodeStrict(bytes, 0, bytes.Length);
            if (text == null) throw new RefusedException("it isn't UTF-8");
            if (text.Length == 0) throw new RefusedException("it is empty: no heading row, and no '.' line");
            if (text[text.Length - 1] != LF) throw new RefusedException("its last line doesn't end with a line feed, so it was cut short");

            string[] lines = text.Substring(0, text.Length - 1).Split(LF);
            if (!Text.IsHeading(lines[0])) throw new RefusedException("it doesn't start with the heading row");
            if (lines[lines.Length - 1] != ".") throw new RefusedException("it doesn't end with the '.' line, so it was cut short or isn't a snapshot");

            var snap = new Snapshot();
            snap.Lines = lines.Length;
            for (int i = 1; i < lines.Length - 1; i++)
            {
                string line = lines[i];
                string at = "line " + (i + 1).ToString(CultureInfo.InvariantCulture);
                if (line == ".") throw new RefusedException(at + " is the '.' line, and rows follow it");
                if (Text.IsBlank(line)) throw new RefusedException(at + " is blank");

                string[] f = Text.Fields(line);
                string type = Text.Trim(f[0]);
                if (type == "-")
                {
                    snap.Rows.Add(ReadFileRow(f, i + 1));
                }
                else if (type.Length > 0 && type[0] == '@')
                {
                    string property = Text.Lead(f, 1);
                    if (type == "@SET" && property == "DIR")
                    {
                        // A DIR with no value, or an empty one, is no directory.
                        if (f.Length == 5 && f[4].Length > 0) snap.Dirs.Add(new MemberDir(f[4]));
                    }
                    else if (type == "@SNAPSHOT" && property == "START")
                    {
                        // The last one counts, so a last one that isn't a real instant counts as none.
                        string instant = Text.Lead(f, 3);
                        long ms;
                        snap.Start = Text.TryInstant(instant, out ms) ? instant : null;
                    }
                    // Any other @ row is for people, or something newer: skipped.
                }
                else if (type.Length > 0 && type[0] == '#')
                {
                    // A path a restore doesn't act on, or a row type this reader doesn't know: skipped.
                }
                else
                {
                    throw new RefusedException(at + " has the type '" + Text.Show(type) + "', which this reader doesn't know and may be content it would miss");
                }
            }

            snap.Judge();
            return snap;
        }

        static FileRow ReadFileRow(string[] f, int lineNumber)
        {
            var row = new FileRow();
            row.Line = lineNumber;
            row.Hash = Text.Lead(f, 1);
            string size = Text.Lead(f, 2);
            row.TimeText = Text.Lead(f, 3);
            if (f.Length == 5) row.Path = f[4];

            if (f.Length < 5) row.Refusal = "malformed: the row has fewer than five fields";
            else if (!Text.IsHash(row.Hash)) row.Refusal = "malformed: the hash isn't 64 lowercase hex characters";
            else if (!Text.IsSize(size)) row.Refusal = "malformed: the size isn't a decimal number";
            else if (!Text.TryInstant(row.TimeText, out row.MtimeMs)) row.Refusal = "malformed: the time isn't a real instant in the 24-character form";
            return row;
        }

        void Judge()
        {
            // 1. Each row on its own.
            foreach (FileRow row in Rows)
            {
                row.Parts = PathParts.Parse(row.Path, false);
                if (row.Refusal != null) continue;
                row.Refusal = JudgePath(row);
            }

            // 2. One path in two file rows, compared exactly: both are refused, so nobody guesses.
            //    Every file row takes part, a malformed one included.
            var count = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (FileRow row in Rows)
            {
                int n;
                count.TryGetValue(row.Path, out n);
                count[row.Path] = n + 1;
            }
            foreach (FileRow row in Rows)
                if (row.Refusal == null && count[row.Path] > 1)
                    row.Refusal = "the same path is in " + count[row.Path].ToString(CultureInfo.InvariantCulture) + " file rows, so none of them is restored";

            // 3. Last, among the rows everything else let through: one path running through
            //    another as a folder. After the exact prefix, any separator of the path's kind counts.
            var kept = new HashSet<string>(StringComparer.Ordinal);
            foreach (FileRow row in Rows) if (row.Refusal == null) kept.Add(row.Path);
            var through = new HashSet<string>(StringComparer.Ordinal);   // paths used as a folder by another row
            var inside = new List<FileRow>();
            foreach (FileRow row in Rows)
            {
                if (row.Refusal != null) continue;
                bool hit = false;
                for (int i = 1; i < row.Path.Length; i++)
                {
                    if (!PathParts.IsSeparatorOf(row.Path[i], row.Parts.IsWindows)) continue;
                    string prefix = row.Path.Substring(0, i);
                    if (kept.Contains(prefix)) { through.Add(prefix); hit = true; }
                }
                if (hit) inside.Add(row);
            }
            foreach (FileRow row in inside) row.Refusal = "another file row's path is a folder on the way to this one, and it can't be both";
            foreach (FileRow row in Rows)
                if (row.Refusal == null && through.Contains(row.Path))
                    row.Refusal = "another file row's path runs through this one as a folder, and it can't be both";
        }

        string JudgePath(FileRow row)
        {
            string p = row.Path;
            if (p.IndexOf(Tab) >= 0) return "the path holds a tab";
            if (p.IndexOf(CR) >= 0) return "the path holds a carriage return";
            if (p.IndexOf(NUL) >= 0) return "the path holds a NUL";
            PathParts parts = row.Parts;
            if (!parts.Absolute) return "the path isn't absolute";
            if (parts.Segments.Length == 0) return "the path is a root, not a file";
            foreach (string s in parts.Segments)
            {
                if (s.Length == 0) return "the path has an empty name in it (a doubled or trailing separator)";
                if (s == "." || s == "..") return "the path has a '" + s + "' in it";
            }

            string[] folded = MemberDir.Fold(parts);
            bool under = false;
            foreach (MemberDir d in Dirs)
            {
                int h = d.Holds(parts, folded);
                if (h == 2) return "the path is a member directory itself (" + Text.Show(d.Raw) + ")";
                if (h == 1) under = true;
            }
            if (!under) return "the path is under no @SET DIR";

            // This restorer writes to Windows, where two characters turn a name into something
            // else without an error: a backslash splits it into folders, and a colon names a
            // hidden stream of the file before it.
            foreach (string s in parts.Segments)
            {
                if (s.IndexOf('\\') >= 0) return "the name '" + Text.Show(s) + "' holds a backslash, which Windows would take for a separator";
                if (s.IndexOf(':') >= 0) return "the name '" + Text.Show(s) + "' holds a colon, which Windows would take for a stream of another file";
            }
            return null;
        }

        /// <summary>The folders and file name a row lands at, under the output directory.</summary>
        public static string[] Landing(FileRow row)
        {
            PathParts p = row.Parts;
            var names = new List<string>();
            if (p.Kind == PathKind.Drive) names.Add(char.ToUpperInvariant(p.DriveLetter).ToString());
            else if (p.Kind == PathKind.Share) names.Add("UNC");
            names.AddRange(p.Segments);
            return names.ToArray();
        }
    }
}
