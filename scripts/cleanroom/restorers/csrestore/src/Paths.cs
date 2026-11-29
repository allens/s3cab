// Recorded paths: what kind each is, how a @SET DIR holds one, and where one lands.
// (Pure ASCII; see the note at the top of Text.cs.)
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace S3CabRestore
{
    enum PathKind { Posix, Drive, Share }

    /// <summary>A path taken apart: its kind, told by its first characters alone, and the segments after its root.</summary>
    sealed class PathParts
    {
        public PathKind Kind;
        public bool Absolute;
        public char DriveLetter;     // as the row spells it
        public string[] Segments;    // may hold empty strings, where separators are doubled or trail

        public bool IsWindows { get { return Kind != PathKind.Posix; } }

        static readonly char[] WindowsSeparators = { '\\', '/' };
        static readonly char[] PosixSeparators = { '/' };

        static bool IsAnySeparator(char c) { return c == '\\' || c == '/'; }

        /// <param name="ignoreTrailingSeparators">For a @SET DIR: every separator it ends with, after its root, is ignored.</param>
        public static PathParts Parse(string p, bool ignoreTrailingSeparators)
        {
            var r = new PathParts();
            string rest;
            if (p.Length >= 3 && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':' && IsAnySeparator(p[2]))
            {
                r.Kind = PathKind.Drive; r.Absolute = true; r.DriveLetter = p[0]; rest = p.Substring(3);
            }
            else if (p.Length >= 2 && IsAnySeparator(p[0]) && IsAnySeparator(p[1]))
            {
                r.Kind = PathKind.Share; r.Absolute = true; rest = p.Substring(2);
            }
            else if (p.Length >= 1 && p[0] == '/')
            {
                r.Kind = PathKind.Posix; r.Absolute = true; rest = p.Substring(1);
            }
            else
            {
                r.Kind = PathKind.Posix; r.Absolute = false; rest = p;
            }
            char[] seps = r.IsWindows ? WindowsSeparators : PosixSeparators;
            if (ignoreTrailingSeparators) rest = rest.TrimEnd(seps);
            r.Segments = rest.Length == 0 ? new string[0] : rest.Split(seps);
            return r;
        }

        public static bool IsSeparatorOf(char c, bool windows) { return c == '/' || (windows && c == '\\'); }
    }

    /// <summary>One @SET DIR row, ready to be matched against file rows by whole segments.</summary>
    sealed class MemberDir
    {
        public readonly string Raw;
        public readonly PathParts Parts;
        public readonly bool Usable;       // false: it matches nothing
        readonly string[] folded;

        public MemberDir(string raw)
        {
            Raw = raw;
            Parts = PathParts.Parse(raw, true);
            Usable = Parts.Absolute;
            foreach (string s in Parts.Segments) if (s.Length == 0) Usable = false;   // a doubled separator after the root
            if (Parts.Kind == PathKind.Share && Parts.Segments.Length < 2) Usable = false;   // no server, or no share name
            folded = Fold(Parts);
        }

        /// <summary>Windows paths are matched with both sides lowercased; every other path exactly.</summary>
        public static string[] Fold(PathParts p)
        {
            if (!p.IsWindows) return p.Segments;
            var f = new string[p.Segments.Length];
            for (int i = 0; i < f.Length; i++) f[i] = Lowercase.Of(p.Segments[i]);
            return f;
        }

        /// <summary>0: the path is not under this directory. 1: strictly inside it. 2: it is this directory.</summary>
        public int Holds(PathParts path, string[] pathFolded)
        {
            if (!Usable || Parts.Kind != path.Kind) return 0;
            if (Parts.Kind == PathKind.Drive && char.ToLowerInvariant(Parts.DriveLetter) != char.ToLowerInvariant(path.DriveLetter)) return 0;
            if (folded.Length > pathFolded.Length) return 0;
            for (int i = 0; i < folded.Length; i++)
                if (!string.Equals(folded[i], pathFolded[i], StringComparison.Ordinal)) return 0;
            return folded.Length == pathFolded.Length ? 2 : 1;
        }
    }

    /// <summary>
    /// Unicode's full default lowercasing, Final_Sigma included, as JavaScript's toLowerCase()
    /// does it. .NET Framework has nothing that matches, so this asks the ICU that ships with
    /// Windows (icu.dll, Windows 10 1903 and later), root locale.
    /// </summary>
    static class Lowercase
    {
        [DllImport("icu.dll", EntryPoint = "u_strToLower", CharSet = CharSet.Unicode, CallingConvention = CallingConvention.Cdecl, ExactSpelling = true)]
        static extern int u_strToLower([Out] char[] dest, int destCapacity, [In] char[] src, int srcLength,
            [MarshalAs(UnmanagedType.LPStr)] string locale, ref int errorCode);

        static readonly Dictionary<string, string> Cache = new Dictionary<string, string>(StringComparer.Ordinal);
        static bool icuTried, icuWorks;
        public static bool UsedFallback;

        public static string Of(string s)
        {
            bool ascii = true;
            foreach (char c in s) if (c >= 0x80) { ascii = false; break; }
            if (ascii)
            {
                // For ASCII the full mapping is A-Z to a-z and nothing else.
                bool any = false;
                foreach (char c in s) if (c >= 'A' && c <= 'Z') { any = true; break; }
                if (!any) return s;
                var a = s.ToCharArray();
                for (int i = 0; i < a.Length; i++) if (a[i] >= 'A' && a[i] <= 'Z') a[i] = (char)(a[i] + 32);
                return new string(a);
            }
            string cached;
            if (Cache.TryGetValue(s, out cached)) return cached;
            string lower = IcuAvailable() ? Icu(s) : Fallback(s);
            Cache[s] = lower;
            return lower;
        }

        public static bool IcuAvailable()
        {
            if (!icuTried)
            {
                icuTried = true;
                // A-diaeresis and B must come back as a-diaeresis and b.
                try { icuWorks = Icu(new string(new char[] { (char)0x00C4, 'B' })) == new string(new char[] { (char)0x00E4, 'b' }); }
                catch (DllNotFoundException) { icuWorks = false; }
                catch (EntryPointNotFoundException) { icuWorks = false; }
                catch (BadImageFormatException) { icuWorks = false; }
            }
            return icuWorks;
        }

        public static string Icu(string s)
        {
            char[] src = s.ToCharArray();
            int capacity = src.Length * 3 + 16;
            for (;;)
            {
                var dest = new char[capacity];
                int error = 0;
                int n = u_strToLower(dest, capacity, src, src.Length, "", ref error);
                if (error == 15 && n > capacity) { capacity = n + 1; continue; }   // U_BUFFER_OVERFLOW_ERROR
                if (error > 0) throw new InvalidOperationException("ICU's u_strToLower failed with error " + error.ToString(CultureInfo.InvariantCulture));
                return new string(dest, 0, n);
            }
        }

        /// <summary>
        /// Without ICU: .NET's own per-character mapping, plus the two things it leaves out, U+0130
        /// and Final_Sigma. Cased and Case_Ignorable are approximated from general categories, and
        /// .NET's tables are older than ICU's, so this is close to the rule, not the rule.
        /// </summary>
        public static string Fallback(string s)
        {
            UsedFallback = true;
            var sb = new StringBuilder(s.Length + 4);
            for (int i = 0; i < s.Length; i++)
            {
                int c = s[i];
                if (c == 0x0130) { sb.Append('i').Append((char)0x0307); }
                else if (c == 0x03A3) sb.Append((char)(IsFinalSigma(s, i) ? 0x03C2 : 0x03C3));
                else if (char.IsHighSurrogate(s[i]) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]))
                {
                    sb.Append(s.Substring(i, 2).ToLowerInvariant());
                    i++;
                }
                else sb.Append(char.ToLowerInvariant(s[i]));
            }
            return sb.ToString();
        }

        static bool IsFinalSigma(string s, int at)
        {
            bool before = false;
            for (int i = at - 1; i >= 0; i--)
            {
                if (CaseIgnorable(s, i)) continue;
                before = Cased(s, i);
                break;
            }
            if (!before) return false;
            for (int i = at + 1; i < s.Length; i++)
            {
                if (CaseIgnorable(s, i)) continue;
                return !Cased(s, i);
            }
            return true;
        }

        static bool Cased(string s, int i)
        {
            UnicodeCategory k = CharUnicodeInfo.GetUnicodeCategory(s, i);
            return k == UnicodeCategory.UppercaseLetter || k == UnicodeCategory.LowercaseLetter || k == UnicodeCategory.TitlecaseLetter;
        }

        static bool CaseIgnorable(string s, int i)
        {
            int c = s[i];
            if (c == '\'' || c == '.' || c == ':' || c == '^' || c == '`' || c == 0x00A8 || c == 0x00AD || c == 0x00AF
                || c == 0x00B4 || c == 0x00B7 || c == 0x00B8 || c == 0x2018 || c == 0x2019 || c == 0x2024 || c == 0x2027) return true;
            UnicodeCategory k = CharUnicodeInfo.GetUnicodeCategory(s, i);
            return k == UnicodeCategory.NonSpacingMark || k == UnicodeCategory.EnclosingMark || k == UnicodeCategory.Format
                || k == UnicodeCategory.ModifierLetter || k == UnicodeCategory.ModifierSymbol;
        }
    }
}
