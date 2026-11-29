// The five reading rules: strict UTF-8, lines split on LF alone, nothing unescaped, leading
// fields trimmed by one exact set, and five fields split at the first four tabs.
//
// This file is pure ASCII on purpose, with every character outside it written as a number:
// the C# compiler takes a literal U+2028 or U+2029 in source for a line end.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace S3CabRestore
{
    static class Text
    {
        public const string HeadingAddress = "https://s3cab.plantegral.com/guide/format";

        static readonly UTF8Encoding Strict = new UTF8Encoding(false, true);

        /// <summary>
        /// Strict UTF-8, checked by hand rather than left to the library: no overlong form, no
        /// surrogate, nothing past U+10FFFF, no sequence cut short. Null when the bytes aren't UTF-8.
        /// </summary>
        public static string DecodeStrict(byte[] b, int start, int count)
        {
            int i = start, end = start + count;
            while (i < end)
            {
                byte c = b[i];
                if (c < 0x80) { i++; continue; }
                int need;
                byte lo = 0x80, hi = 0xBF;
                if (c >= 0xC2 && c <= 0xDF) need = 1;
                else if (c == 0xE0) { need = 2; lo = 0xA0; }
                else if (c >= 0xE1 && c <= 0xEC) need = 2;
                else if (c == 0xED) { need = 2; hi = 0x9F; }
                else if (c >= 0xEE && c <= 0xEF) need = 2;
                else if (c == 0xF0) { need = 3; lo = 0x90; }
                else if (c >= 0xF1 && c <= 0xF3) need = 3;
                else if (c == 0xF4) { need = 3; hi = 0x8F; }
                else return null;
                if (end - i <= need) return null;
                if (b[i + 1] < lo || b[i + 1] > hi) return null;
                for (int k = 2; k <= need; k++)
                    if (b[i + k] < 0x80 || b[i + k] > 0xBF) return null;
                i += need + 1;
            }
            try { return Strict.GetString(b, start, count); }
            catch (ArgumentException) { return null; }   // DecoderFallbackException is one
        }

        /// <summary>The trim for leading fields: JavaScript's trim() set, by code point.</summary>
        public static bool IsTrimmed(char ch)
        {
            int c = ch;
            if (c >= 0x0009 && c <= 0x000D) return true;                  // tab, LF, VT, FF, CR
            if (c == 0x0020 || c == 0x00A0 || c == 0x1680) return true;   // Zs ...
            if (c >= 0x2000 && c <= 0x200A) return true;
            if (c == 0x202F || c == 0x205F || c == 0x3000) return true;
            return c == 0x2028 || c == 0x2029 || c == 0xFEFF;             // LS, PS, the byte-order mark
        }

        public static string Trim(string s)
        {
            int a = 0, z = s.Length;
            while (a < z && IsTrimmed(s[a])) a++;
            while (z > a && IsTrimmed(s[z - 1])) z--;
            return s.Substring(a, z - a);
        }

        public static bool IsBlank(string line)
        {
            foreach (char c in line) if (!IsTrimmed(c)) return false;
            return true;
        }

        /// <summary>
        /// Splits a line at its first four tabs. The array holds as many fields as the line has,
        /// five at most: the fifth is everything after the fourth tab, later tabs included.
        /// </summary>
        public static string[] Fields(string line)
        {
            var f = new List<string>(5);
            int from = 0;
            while (f.Count < 4)
            {
                int tab = line.IndexOf((char)9, from);
                if (tab < 0) break;
                f.Add(line.Substring(from, tab - from));
                from = tab + 1;
            }
            f.Add(line.Substring(from));
            return f.ToArray();
        }

        /// <summary>A leading field, trimmed; empty when the line has no such field.</summary>
        public static string Lead(string[] f, int i) { return i < f.Length ? Trim(f[i]) : ""; }

        public static bool IsHeading(string line)
        {
            string[] f = Fields(line);
            return f.Length == 5 && Trim(f[0]) == "@S3CAB" && Trim(f[1]) == "FORMAT" && Trim(f[2]) == "size"
                && Trim(f[3]) == "time" && string.Equals(f[4], HeadingAddress, StringComparison.Ordinal);
        }

        public static bool IsHash(string s)
        {
            if (s.Length != 64) return false;
            foreach (char c in s) if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            return true;
        }

        public static bool IsSize(string s)
        {
            if (s.Length == 0) return false;
            foreach (char c in s) if (c < '0' || c > '9') return false;
            return true;
        }

        static bool Digits(string s, int at, int n, out int value)
        {
            value = 0;
            for (int i = 0; i < n; i++)
            {
                char c = s[at + i];
                if (c < '0' || c > '9') return false;
                value = value * 10 + (c - '0');
            }
            return true;
        }

        /// <summary>
        /// An instant as exactly YYYY-MM-DDTHH:MM:SS.sssZ, and a real one: a day the proleptic
        /// Gregorian calendar has (year 0000 is a leap year), hours to 23, minutes and seconds to 59.
        /// Gives milliseconds since 1970-01-01T00:00:00Z, which may be far below zero.
        /// </summary>
        public static bool TryInstant(string s, out long unixMs)
        {
            unixMs = 0;
            if (s.Length != 24) return false;
            if (s[4] != '-' || s[7] != '-' || s[10] != 'T' || s[13] != ':' || s[16] != ':' || s[19] != '.' || s[23] != 'Z') return false;
            int y, mo, d, h, mi, sec, ms;
            if (!Digits(s, 0, 4, out y) || !Digits(s, 5, 2, out mo) || !Digits(s, 8, 2, out d) || !Digits(s, 11, 2, out h)
                || !Digits(s, 14, 2, out mi) || !Digits(s, 17, 2, out sec) || !Digits(s, 20, 3, out ms)) return false;
            if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || sec > 59) return false;
            bool leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
            int[] days = { 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
            if (d > days[mo - 1]) return false;

            // Days from 1970-01-01, by the usual civil-calendar arithmetic.
            long yy = mo <= 2 ? y - 1 : y;
            long era = (yy >= 0 ? yy : yy - 399) / 400;
            long yoe = yy - era * 400;
            long doy = (153 * (mo + (mo > 2 ? -3 : 9)) + 2) / 5 + d - 1;
            long doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
            long dayNumber = era * 146097 + doe - 719468;
            unixMs = ((dayNumber * 24 + h) * 60 + mi) * 60000L + sec * 1000L + ms;
            return true;
        }

        /// <summary>The 24-character form of an instant given as milliseconds since 1970, for messages.</summary>
        public static string FormatInstant(long unixMs)
        {
            long days = unixMs / 86400000L;
            long rem = unixMs - days * 86400000L;
            if (rem < 0) { rem += 86400000L; days--; }   // C#'s / cuts toward zero: floor it
            long z = days + 719468;
            long era = (z >= 0 ? z : z - 146096) / 146097;
            long doe = z - era * 146097;
            long yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
            long y = yoe + era * 400;
            long doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            long mp = (5 * doy + 2) / 153;
            long d = doy - (153 * mp + 2) / 5 + 1;
            long m = mp < 10 ? mp + 3 : mp - 9;
            if (m <= 2) y++;
            return string.Format(CultureInfo.InvariantCulture, "{0:0000}-{1:00}-{2:00}T{3:00}:{4:00}:{5:00}.{6:000}Z",
                y, m, d, rem / 3600000, rem / 60000 % 60, rem / 1000 % 60, rem % 1000);
        }

        /// <summary>For printing: control characters, and the line breaks a terminal would act on, spelled out.</summary>
        public static string Show(string s)
        {
            StringBuilder sb = null;
            for (int i = 0; i < s.Length; i++)
            {
                int c = s[i];
                bool odd = c < 0x20 || (c >= 0x7F && c <= 0x9F) || c == 0x2028 || c == 0x2029 || c == 0xFEFF
                    || (char.IsSurrogate(s[i]) && !IsPairedAt(s, i));
                if (odd)
                {
                    if (sb == null) sb = new StringBuilder(s, 0, i, s.Length + 16);
                    sb.Append("<U+").Append(c.ToString("X4", CultureInfo.InvariantCulture)).Append('>');
                }
                else if (sb != null) sb.Append(s[i]);
            }
            return sb == null ? s : sb.ToString();
        }

        static bool IsPairedAt(string s, int i)
        {
            if (char.IsHighSurrogate(s[i])) return i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]);
            return i > 0 && char.IsHighSurrogate(s[i - 1]);
        }
    }
}
