// The deletion records: every objects.deleted-<n>.tsv read as one set, consulted only when a
// fetch has missed. A record is never refused whole; its well-formed rows before the first
// '.' line, each ended by an LF, count, and everything else explains nothing.
using System;
using System.Collections.Generic;
using System.Globalization;

namespace S3CabRestore
{
    sealed class DeletionRecords
    {
        // hash -> the newest instant any well-formed row gives it
        readonly Dictionary<string, string> newest = new Dictionary<string, string>(StringComparer.Ordinal);
        public int Files, Rows, GoneBeforeRead;

        public static bool IsRecordKey(string key)
        {
            const string head = "objects.deleted-", tail = ".tsv";
            if (!key.StartsWith(head, StringComparison.Ordinal) || !key.EndsWith(tail, StringComparison.Ordinal)) return false;
            if (key.Length <= head.Length + tail.Length) return false;
            string n = key.Substring(head.Length, key.Length - head.Length - tail.Length);
            if (n[0] == '0') return false;                      // a whole number from 1 up, no leading zero
            foreach (char c in n) if (c < '0' || c > '9') return false;
            return true;
        }

        public static DeletionRecords Load(S3Client s3, int pageSize)
        {
            var records = new DeletionRecords();
            // Any failure listing them stops the restore: Get and List throw for it.
            foreach (S3Client.Entry e in s3.List("listing the deletion records", "objects.deleted-", "/", pageSize))
            {
                if (e.IsPrefix || !IsRecordKey(e.Key)) continue;
                byte[] data;
                try
                {
                    data = s3.GetBytes("reading " + e.Key, e.Key);
                }
                catch (S3Error err)
                {
                    if (!err.IsMiss) throw;
                    records.GoneBeforeRead++;   // listed, then compacted away: it explains nothing
                    continue;
                }
                records.Files++;
                records.Add(data);
            }
            return records;
        }

        public void Add(byte[] data)
        {
            int start = 0;
            for (;;)
            {
                int lf = Array.IndexOf(data, (byte)10, start);
                if (lf < 0) break;                                   // a last row with no LF explains nothing
                int length = lf - start;
                if (length == 1 && data[start] == (byte)'.') break;  // the whole line, byte for byte: rows after it don't count
                string line = Text.DecodeStrict(data, start, length);   // each line on its own
                start = lf + 1;
                if (line == null) continue;

                string[] f = Text.Fields(line);
                if (Text.Trim(f[0]) != "#deleted") continue;
                string hash = Text.Lead(f, 1), size = Text.Lead(f, 2), instant = Text.Lead(f, 3);
                long ms;
                if (f.Length < 4 || !Text.IsHash(hash) || !Text.IsSize(size) || !Text.TryInstant(instant, out ms)) continue;
                Rows++;
                string have;
                if (!newest.TryGetValue(hash, out have) || string.CompareOrdinal(instant, have) > 0) newest[hash] = instant;
            }
        }

        /// <summary>
        /// The instant a hash was deliberately deleted, for a snapshot that started at
        /// <paramref name="snapshotStart"/>: only a row dated later than that explains the miss.
        /// Null when nothing does, which makes the miss damage.
        /// </summary>
        public string DeliberatelyDeleted(string hash, string snapshotStart)
        {
            string instant;
            if (snapshotStart == null || !newest.TryGetValue(hash, out instant)) return null;
            return string.CompareOrdinal(instant, snapshotStart) > 0 ? instant : null;
        }

        /// <summary>The newest row for a hash, whether or not it explains anything.</summary>
        public string NewestRow(string hash)
        {
            string instant;
            return newest.TryGetValue(hash, out instant) ? instant : null;
        }
    }
}
