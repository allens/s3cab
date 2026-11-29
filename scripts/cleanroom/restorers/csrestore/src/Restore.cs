// s3cab-restore: an independent restorer for the s3cab storage format, written from its
// spec (format.md, the spec of 2026-10-30) and nothing else.
//
//     s3cab-restore.exe <bucket> <set> <dir> [<snapshot>]
//
// Credentials and region come from the environment (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
// AWS_SESSION_TOKEN, AWS_REGION). It only ever reads the bucket.
//
// Exit status: 0 when every file row was restored, or was already there, or was deliberately
// deleted; 1 when some path wasn't restored or a time wasn't kept; 2 when nothing was
// attempted (the snapshot was refused whole, a request failed for good, or the arguments
// were wrong) or when a failure stopped the restore part-way.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace S3CabRestore
{
    sealed class Fate
    {
        public string Word;      // "deleted", "MISSING" or "WITHHELD"
        public string Detail;
        public bool IsDamage;
    }

    sealed class Restorer
    {
        const long EpochGapMs = 11644473600000L;   // 1601-01-01 to 1970-01-01

        readonly S3Client s3;
        readonly string output;        // a \\?\ path, with no trailing separator unless it is a root
        readonly int pageSize;
        readonly bool verbose;

        // What this restore has written: by identity, and by a loosened spelling for a disk whose
        // identities don't last the run.
        readonly HashSet<FileIdentity> written = new HashSet<FileIdentity>();
        readonly Dictionary<string, List<string>> writtenBySpelling = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        internal static bool TestForgetIdentities = false;   // for tests only: as if no identity ever matched
        readonly Dictionary<string, Fate> fates = new Dictionary<string, Fate>(StringComparer.Ordinal);
        DeletionRecords records;
        Snapshot snap;

        public int Restored, Skipped, Deleted, Missing, Withheld, Refused, Collisions, InTheWay, Failed, TimesRounded, TimesNotKept;
        public long BytesRestored;

        public Restorer(S3Client s3, string outputLongPath, int pageSize, bool verbose)
        {
            this.s3 = s3; output = outputLongPath; this.pageSize = pageSize; this.verbose = verbose;
        }

        /// <summary>Turns the directory named on the command line into a \\?\ path.</summary>
        public static string LongPath(string dir)
        {
            string full;
            if (dir.StartsWith(@"\\?\", StringComparison.Ordinal)) full = dir;
            else
            {
                full = Path.GetFullPath(dir);
                full = full.StartsWith(@"\\", StringComparison.Ordinal) ? @"\\?\UNC\" + full.Substring(2) : @"\\?\" + full;
            }
            int root = RootLength(full);
            while (full.Length > root && full[full.Length - 1] == '\\') full = full.Substring(0, full.Length - 1);
            return full;
        }

        static int RootLength(string p)
        {
            if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            {
                int server = p.IndexOf('\\', 8);
                if (server < 0) return p.Length;
                int share = p.IndexOf('\\', server + 1);
                return share < 0 ? p.Length : share + 1;
            }
            int first = p.IndexOf('\\', 4);
            return first < 0 ? p.Length : first + 1;
        }

        static string Parent(string p)
        {
            int root = RootLength(p);
            if (p.Length <= root) return null;
            int i = p.LastIndexOf('\\');
            return i < root ? p.Substring(0, root) : p.Substring(0, i);
        }

        static string Join(string dir, string name)
        {
            return dir[dir.Length - 1] == '\\' ? dir + name : dir + "\\" + name;
        }

        static string Plain(string longPath)
        {
            if (longPath.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + longPath.Substring(8);
            return longPath.StartsWith(@"\\?\", StringComparison.Ordinal) ? longPath.Substring(4) : longPath;
        }

        // A spelling with letter case, Unicode normalization and trailing dots and spaces taken
        // out. It only picks which written paths to look at again; identity still decides.
        static string Loosen(string path)
        {
            string[] names = path.Split('\\');
            for (int i = 0; i < names.Length; i++)
            {
                string n = names[i];
                try { n = n.Normalize(NormalizationForm.FormC); } catch (ArgumentException) { }
                names[i] = n.ToUpperInvariant().TrimEnd('.', ' ');
            }
            return string.Join("\\", names);
        }

        void Remember(string finalPath, FileIdentity id)
        {
            written.Add(id);
            string key = Loosen(finalPath);
            List<string> paths;
            if (!writtenBySpelling.TryGetValue(key, out paths)) writtenBySpelling[key] = paths = new List<string>();
            paths.Add(finalPath);
        }

        /// <summary>Whether the file now at a destination, with this identity, is one this restore wrote.</summary>
        bool WroteIt(string finalPath, FileIdentity id)
        {
            if (!TestForgetIdentities && written.Contains(id)) return true;
            // Some disks number a file anew during a run. Read again, side by side, each written
            // path whose spelling could name the same entry: the same identity now is the same file.
            List<string> paths;
            if (!writtenBySpelling.TryGetValue(Loosen(finalPath), out paths)) return false;
            foreach (string p in paths)
            {
                FileIdentity other;
                int error;
                if (Win32.TryIdentity(p, out other, out error) && other.Equals(id)) return true;
            }
            return false;
        }

        void Say(string word, FileRow row, string detail)
        {
            Console.WriteLine("{0,-10} {1}{2}", word, Text.Show(row.Path), detail == null ? "" : "  -- " + detail);
        }

        // ---- the run ----------------------------------------------------------------------

        /// <summary>Restores one snapshot, given the bytes of its .tsv.gz. Returns the exit status.</summary>
        public int Run(byte[] gz)
        {
            // The whole snapshot is checked before any row of it is restored.
            byte[] text;
            try { text = Gzip.Decompress(gz); }
            catch (DamagedException e)
            {
                Console.Error.WriteLine("REFUSED: the snapshot is damaged, and nothing was restored: " + e.Message);
                return 2;
            }
            try { snap = Snapshot.Parse(text); }
            catch (RefusedException e)
            {
                Console.Error.WriteLine("REFUSED: the snapshot is refused whole, and nothing was restored: " + e.Message);
                return 2;
            }
            if (Lowercase.UsedFallback)
                Console.Error.WriteLine("warning: icu.dll isn't available, so Windows paths were matched to their @SET DIR with .NET's approximate lowercasing");

            Console.WriteLine("snapshot: {0} lines, {1} file rows, {2} member directories, started {3}",
                snap.Lines, snap.Rows.Count, snap.Dirs.Count, snap.Start ?? "(no START)");
            foreach (MemberDir d in snap.Dirs)
                if (!d.Usable) Console.WriteLine("note: the @SET DIR '" + Text.Show(d.Raw) + "' can match no path");

            foreach (FileRow row in snap.Rows)
            {
                if (row.Refusal != null)
                {
                    Refused++;
                    Say("REFUSED", row, "line " + row.Line + ": " + row.Refusal);
                    continue;
                }
                RestoreRow(row);
            }

            Console.WriteLine();
            Console.WriteLine("restored {0} file(s), {1} byte(s), under {2}", Restored, BytesRestored, Plain(output));
            if (Skipped > 0) Console.WriteLine("  {0} skipped: already there before this restore, and left alone unchecked", Skipped);
            if (Deleted > 0) Console.WriteLine("  {0} not restored: deliberately deleted, as the deletion records say", Deleted);
            if (TimesRounded > 0) Console.WriteLine("  {0} restored with a time the disk rounded by less than 2 seconds", TimesRounded);
            if (Refused > 0) Console.WriteLine("  {0} REFUSED: a row this reader won't restore", Refused);
            if (Missing > 0) Console.WriteLine("  {0} MISSING: the object is gone and nothing explains it", Missing);
            if (Withheld > 0) Console.WriteLine("  {0} WITHHELD: the download didn't hash to its key", Withheld);
            if (Collisions > 0) Console.WriteLine("  {0} COLLISION: the path lands on a file this restore had already written", Collisions);
            if (InTheWay > 0) Console.WriteLine("  {0} IN THE WAY: something at the destination stopped the file landing", InTheWay);
            if (Failed > 0) Console.WriteLine("  {0} FAILED: the destination wouldn't take the file", Failed);
            if (TimesNotKept > 0) Console.WriteLine("  {0} restored, but with a modification time the destination didn't keep", TimesNotKept);

            bool clean = Refused + Missing + Withheld + Collisions + InTheWay + Failed + TimesNotKept == 0;
            Console.WriteLine(clean ? "complete." : "NOT a complete restore.");
            return clean ? 0 : 1;
        }

        enum Dest { Free, Existing, InTheWay, Unusable, Error }

        Dest Examine(string[] names, out string finalPath, out string why)
        {
            why = null;
            finalPath = output;
            foreach (string n in names) finalPath = Join(finalPath, n);

            Stat s = Win32.Look(output);
            if (!s.Exists)
            {
                if (s.NotThere) return Dest.Free;
                why = "can't look at the output directory: " + Win32.Message(s.Error);
                return Dest.Error;
            }
            if (!s.IsDirectory) { why = "a file is at the output directory itself"; return Dest.InTheWay; }

            string at = output;
            for (int i = 0; i < names.Length; i++)
            {
                bool last = i == names.Length - 1;
                at = Join(at, names[i]);
                s = Win32.Look(at);
                if (!s.Exists)
                {
                    if (s.Error == Win32.ERROR_FILE_NOT_FOUND || s.Error == Win32.ERROR_PATH_NOT_FOUND) return Dest.Free;
                    if (s.NotThere)
                    {
                        why = "Windows won't take the name '" + Text.Show(names[i]) + "': " + Win32.Message(s.Error);
                        return Dest.Unusable;
                    }
                    why = "can't look at " + Text.Show(Plain(at)) + ": " + Win32.Message(s.Error);
                    return Dest.Error;
                }
                if (last)
                {
                    if (s.IsLink) return Dest.Existing;   // a link at the file's own name is a file already there
                    if (s.IsDirectory) { why = "a folder is where the file should land: " + Text.Show(Plain(at)); return Dest.InTheWay; }
                    return Dest.Existing;
                }
                if (s.IsLink) { why = "a link is where a folder should be, and writing through it would land the file wherever it points: " + Text.Show(Plain(at)); return Dest.InTheWay; }
                if (!s.IsDirectory) { why = "a file is where a folder should be: " + Text.Show(Plain(at)); return Dest.InTheWay; }
            }
            return Dest.Free;
        }

        void RestoreRow(FileRow row)
        {
            string[] names = Snapshot.Landing(row);
            string finalPath, why;
            Dest dest = Examine(names, out finalPath, out why);

            bool collision = false;
            if (dest == Dest.Existing)
            {
                FileIdentity id;
                int error;
                if (!Win32.TryIdentity(finalPath, out id, out error))
                {
                    dest = Dest.Error;
                    why = "something is at the destination, and whether this restore wrote it can't be told: " + Win32.Message(error);
                }
                else if (WroteIt(finalPath, id)) collision = true;
                else
                {
                    // There before the restore began: left alone, and nothing is fetched or checked.
                    Skipped++;
                    Say("skipped", row, "already at " + Text.Show(Plain(finalPath)));
                    return;
                }
            }

            // A hash already found missing or withheld is reported as that, and not fetched again.
            Fate fate;
            if (fates.TryGetValue(row.Hash, out fate)) { Count(fate); Say(fate.Word, row, fate.Detail); return; }

            if (collision)
            {
                Collisions++;
                Say("COLLISION", row, "an earlier row of this restore already landed at " + Text.Show(Plain(finalPath)));
                return;
            }
            if (dest == Dest.InTheWay) { InTheWay++; Say("IN THE WAY", row, why); return; }
            if (dest == Dest.Unusable || dest == Dest.Error) { Failed++; Say("FAILED", row, why); return; }

            Write(row, names, finalPath);
        }

        void Count(Fate fate)
        {
            if (fate.Word == "deleted") Deleted++;
            else if (fate.Word == "MISSING") Missing++;
            else Withheld++;
        }

        // Makes the output directory, or a folder above it, with whatever is missing above that.
        // Here a link is followed: the output directory was named, as it stands.
        string MakeAbove(string path, List<string> made)
        {
            Stat s = Win32.Look(path);
            if (s.Exists) return s.IsDirectory ? null : "a file is at " + Text.Show(Plain(path));
            if (!s.NotThere) return "can't look at " + Text.Show(Plain(path)) + ": " + Win32.Message(s.Error);
            string parent = Parent(path);
            if (parent == null) return Text.Show(Plain(path)) + " doesn't exist";
            string problem = MakeAbove(parent, made);
            if (problem != null) return problem;
            int error = Win32.MakeDirectory(path);
            if (error != 0) return "can't make the folder " + Text.Show(Plain(path)) + ": " + Win32.Message(error);
            made.Add(path);
            return null;
        }

        void Write(FileRow row, string[] names, string finalPath)
        {
            var made = new List<string>();   // folders made for this file, to take away again if it fails
            string temp = null;
            bool landed = false;
            try
            {
                string problem = MakeAbove(output, made);
                if (problem != null) { Failed++; Say("FAILED", row, problem); return; }

                // The file's folders, each looked at again just before use: never through a link.
                string dir = output;
                for (int i = 0; i < names.Length - 1; i++)
                {
                    dir = Join(dir, names[i]);
                    Stat s = Win32.Look(dir);
                    if (s.Exists)
                    {
                        if (s.IsLink) { InTheWay++; Say("IN THE WAY", row, "a link is where a folder should be: " + Text.Show(Plain(dir))); return; }
                        if (!s.IsDirectory) { InTheWay++; Say("IN THE WAY", row, "a file is where a folder should be: " + Text.Show(Plain(dir))); return; }
                        continue;
                    }
                    int error = s.Error == Win32.ERROR_FILE_NOT_FOUND || s.Error == Win32.ERROR_PATH_NOT_FOUND ? Win32.MakeDirectory(dir) : s.Error;
                    if (error != 0)
                    {
                        Failed++;
                        Say("FAILED", row, "can't make the folder " + Text.Show(Plain(dir)) + ": " + Win32.Message(error));
                        return;
                    }
                    made.Add(dir);
                }

                // Download beside the destination, under a name nothing else has, created exclusively.
                // The name is random, so nothing can have been planted under it; look all the same,
                // since creating a file "exclusively" still goes through a link whose target is missing.
                for (int attempt = 0; ; attempt++)
                {
                    temp = Join(dir, ".s3cab-restore-" + Guid.NewGuid().ToString("N") + ".tmp");
                    int e = Win32.Look(temp).Error;
                    if (e == Win32.ERROR_FILE_NOT_FOUND) break;
                    if (attempt == 4)
                    {
                        temp = null;
                        Failed++;
                        Say("FAILED", row, "can't find a free name for the download in " + Text.Show(Plain(dir)) + ": " + Win32.Message(e));
                        return;
                    }
                }
                int createError;
                SafeFileHandle handle = Win32.CreateNew(temp, out createError);
                if (handle.IsInvalid)
                {
                    temp = null;
                    Failed++;
                    Say("FAILED", row, "can't create a file in " + Text.Show(Plain(dir)) + ": " + Win32.Message(createError));
                    return;
                }

                long length = 0;
                bool timeSet = false;
                FileIdentity identity;
                using (var file = new FileStream(handle, FileAccess.Write, 1 << 16))
                {
                    string actual;
                    try
                    {
                        actual = s3.Get<string>("fetching objects/" + row.Hash, "objects/" + row.Hash, null, delegate(HttpWebResponse resp, Stream body)
                        {
                            // May run again after a dropped connection: start the file and the hash afresh.
                            file.SetLength(0);
                            file.Position = 0;
                            length = 0;
                            using (SHA256 sha = SHA256.Create())
                            {
                                var buf = new byte[1 << 16];
                                int n;
                                while ((n = body.Read(buf, 0, buf.Length)) > 0)
                                {
                                    sha.TransformBlock(buf, 0, n, null, 0);
                                    file.Write(buf, 0, n);
                                    length += n;
                                }
                                sha.TransformFinalBlock(buf, 0, 0);
                                return S3Client.Hex(sha.Hash);
                            }
                        });
                    }
                    catch (S3Error e)
                    {
                        if (!e.IsMiss) throw;   // anything but a miss says nothing about the file, and stops the restore
                        Fate f = Explain(row.Hash);
                        fates[row.Hash] = f;
                        Count(f);
                        Say(f.Word, row, f.Detail);
                        return;
                    }
                    catch (IOException e)
                    {
                        // The disk, not the network: a failed read of the answer arrives as DroppedException instead.
                        Failed++;
                        Say("FAILED", row, "can't write the download beside its destination: " + e.Message);
                        return;
                    }

                    if (!string.Equals(actual, row.Hash, StringComparison.Ordinal))
                    {
                        var f = new Fate();
                        f.Word = "WITHHELD";
                        f.IsDamage = true;
                        f.Detail = "objects/" + row.Hash + " holds " + length + " byte(s) that hash to " + actual + ", not to its key; nothing was written";
                        fates[row.Hash] = f;
                        Count(f);
                        Say(f.Word, row, f.Detail);
                        return;
                    }

                    file.Flush(true);
                    long ticks = (row.MtimeMs + EpochGapMs) * 10000L;
                    // NTFS holds nothing before 1601, and takes 1601-01-01T00:00:00Z itself, a FILETIME of 0, for "leave the time alone".
                    if (row.MtimeMs + EpochGapMs > 0) timeSet = Win32.SetTimes(handle, ticks) == 0;
                    int idError;
                    if (!Win32.TryIdentity(handle, out identity, out idError))
                    {
                        Failed++;
                        Say("FAILED", row, "can't read the new file's identity: " + Win32.Message(idError));
                        return;
                    }
                }

                int moveError = Win32.MoveNoReplace(temp, finalPath);
                if (moveError != 0)
                {
                    Failed++;
                    Say("FAILED", row, "can't give the file its name " + Text.Show(Plain(finalPath)) + ": " + Win32.Message(moveError));
                    return;
                }
                temp = null;
                landed = true;
                Remember(finalPath, identity);
                Restored++;
                BytesRestored += length;

                // Read the time back, at the millisecond, rounded not cut.
                Stat now = Win32.Look(finalPath);
                long wantMs = row.MtimeMs + EpochGapMs;
                long haveMs = now.Exists ? (now.WriteTicks + 5000) / 10000 : long.MinValue;
                long off = now.Exists ? Math.Abs(haveMs - wantMs) : long.MaxValue;
                if (!timeSet || off >= 2000)
                {
                    TimesNotKept++;
                    Say("TIME", row, "restored, but its time " + row.TimeText + " wasn't kept: the file has "
                        + (now.Exists ? Text.FormatInstant(haveMs - EpochGapMs) : "(unreadable)"));
                }
                else if (off != 0) TimesRounded++;
                if (verbose) Say("restored", row, null);
            }
            finally
            {
                if (temp != null) Win32.DeleteFile(temp);
                if (!landed) for (int i = made.Count - 1; i >= 0; i--) Win32.RemoveDirectory(made[i]);
            }
        }

        /// <summary>A fetch missed: only now are the deletion records read, all of them as one set.</summary>
        Fate Explain(string hash)
        {
            if (records == null)
            {
                records = DeletionRecords.Load(s3, pageSize);
                Console.WriteLine("note: read {0} deletion record file(s), {1} well-formed row(s){2}", records.Files, records.Rows,
                    records.GoneBeforeRead > 0 ? "; " + records.GoneBeforeRead + " listed but gone before it could be read" : "");
            }
            var f = new Fate();
            string when = records.DeliberatelyDeleted(hash, snap.Start);
            if (when != null)
            {
                f.Word = "deleted";
                f.Detail = "deliberately deleted on " + when + ", after this snapshot was taken";
                return f;
            }
            f.Word = "MISSING";
            f.IsDamage = true;
            string row = records.NewestRow(hash);
            f.Detail = "objects/" + hash + " isn't in the bucket, and no deletion record explains it"
                + (row == null ? "" : snap.Start == null
                    ? " (one lists it on " + row + ", but this snapshot has no START to compare)"
                    : " (one lists it on " + row + ", which isn't after this snapshot's START)");
            return f;
        }
    }

    static class Program
    {
        static int Main(string[] argv)
        {
            Console.OutputEncoding = new UTF8Encoding(false);
            var args = new List<string>();
            bool pathStyle = false, trace = false, verbose = false;
            int pageSize = 0;
            string region = null;
            foreach (string a in argv)
            {
                // Switches for testing the transport; none is needed for a restore.
                if (a == "--path-style") pathStyle = true;
                else if (a == "--trace") trace = true;
                else if (a == "--verbose") verbose = true;
                else if (a.StartsWith("--page-size=", StringComparison.Ordinal) && int.TryParse(a.Substring(12), NumberStyles.None, CultureInfo.InvariantCulture, out pageSize)) { }
                else if (a.StartsWith("--region=", StringComparison.Ordinal)) region = a.Substring(9);
                else args.Add(a);
            }
            if (args.Count < 3 || args.Count > 4)
            {
                Console.Error.WriteLine("usage: s3cab-restore <bucket> <set> <dir> [<snapshot>]");
                Console.Error.WriteLine("       credentials and region come from the environment; the latest snapshot is restored when none is named");
                return 2;
            }

            try
            {
                string bucket = args[0];
                if (bucket.StartsWith("s3://", StringComparison.Ordinal)) bucket = bucket.Substring(5).TrimEnd('/');
                string set = args[1];
                if (!IsSetName(set))
                    throw new FatalException("'" + Text.Show(set) + "' can't be a set: a set's name is made of a to z, digits and hyphens");
                string name = args.Count == 4 ? args[3] : null;
                if (name != null && name.EndsWith(".tsv.gz", StringComparison.Ordinal)) name = name.Substring(0, name.Length - 7);
                if (name != null && !IsSnapshotName(name))
                    throw new FatalException("'" + Text.Show(name) + "' can't be a snapshot: a snapshot's name is YYYYMMDDTHHMM");
                string output = Restorer.LongPath(args[2]);

                var s3 = new S3Client(bucket, region, pathStyle);
                s3.Trace = trace;

                string prefix = "snapshots/" + set + "/";
                if (name == null)
                {
                    // The key directly in the set's folder whose name sorts last, every page of the listing read.
                    foreach (S3Client.Entry e in s3.List("listing " + prefix, prefix, "/", pageSize))
                    {
                        if (e.IsPrefix || !e.Key.StartsWith(prefix, StringComparison.Ordinal) || !e.Key.EndsWith(".tsv.gz", StringComparison.Ordinal)) continue;
                        string n = e.Key.Substring(prefix.Length, e.Key.Length - prefix.Length - 7);
                        if (!IsSnapshotName(n)) continue;
                        if (name == null || string.CompareOrdinal(n, name) > 0) name = n;
                    }
                    if (name == null) throw new FatalException("the set '" + set + "' has no snapshot in s3://" + bucket);
                }

                string key = prefix + name + ".tsv.gz";
                Console.WriteLine("restoring s3://{0}/{1} to {2}", bucket, key, args[2]);
                byte[] gz;
                try { gz = s3.GetBytes("fetching " + key, key); }
                catch (S3Error e)
                {
                    if (e.IsMiss) throw new FatalException("there is no snapshot " + name + " in the set '" + set + "'");
                    throw;
                }

                var restorer = new Restorer(s3, output, pageSize, verbose);
                int status;
                try { status = restorer.Run(gz); }
                catch (Exception)
                {
                    Console.Error.WriteLine("STOPPED after restoring " + restorer.Restored + " file(s): this is NOT a complete restore.");
                    throw;
                }
                if (trace) Console.Error.WriteLine("  [http] " + s3.RequestsSent + " request(s) sent");
                return status;
            }
            catch (FatalException e) { Console.Error.WriteLine("error: " + e.Message); return 2; }
            catch (S3Error e) { Console.Error.WriteLine("error: " + e.Message); return 2; }
            catch (Exception e) { Console.Error.WriteLine("error: " + e); return 2; }
        }

        static bool IsSetName(string s)
        {
            if (s.Length == 0) return false;
            foreach (char c in s) if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-')) return false;
            return true;
        }

        /// <summary>YYYYMMDDTHHMM: digits in those places and nothing more. Whether they make a date isn't checked.</summary>
        internal static bool IsSnapshotName(string s)
        {
            if (s.Length != 13 || s[8] != 'T') return false;
            for (int i = 0; i < 13; i++)
                if (i != 8 && (s[i] < '0' || s[i] > '9')) return false;
            return true;
        }
    }
}
