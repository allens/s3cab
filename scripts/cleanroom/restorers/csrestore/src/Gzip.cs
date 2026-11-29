// gzip, with the framing read by hand. .NET Framework's GZipStream stops after the first stream
// and never says where it ended or that a file was cut short, so only the inflating is left to
// the standard library (DeflateStream); headers, trailers, CRCs, further streams and padding
// are checked here.
using System;
using System.IO;
using System.IO.Compression;

namespace S3CabRestore
{
    sealed class DamagedException : Exception
    {
        public DamagedException(string message) : base(message) { }
    }

    static class Crc32
    {
        static readonly uint[] Table = MakeTable();

        static uint[] MakeTable()
        {
            var t = new uint[256];
            for (uint i = 0; i < 256; i++)
            {
                uint c = i;
                for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
                t[i] = c;
            }
            return t;
        }

        /// <summary>Start with 0xFFFFFFFF, and invert the result when done.</summary>
        public static uint Update(uint crc, byte[] buf, int offset, int count)
        {
            for (int i = 0; i < count; i++) crc = Table[(crc ^ buf[offset + i]) & 0xFF] ^ (crc >> 8);
            return crc;
        }

        public static uint Of(byte[] buf, int offset, int count)
        {
            return ~Update(0xFFFFFFFFu, buf, offset, count);
        }
    }

    /// <summary>
    /// Hands a byte array out one byte per Read. Fed that way, DeflateStream takes nothing past
    /// the last byte of the compressed data, so Position is then exactly where the trailer starts.
    /// </summary>
    sealed class OneByteStream : Stream
    {
        readonly byte[] data;
        int pos;
        public bool ReadPastEnd;   // asked for a byte when none was left: the data was cut short

        public OneByteStream(byte[] data, int start) { this.data = data; pos = start; }
        public int Offset { get { return pos; } }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (count == 0) return 0;
            if (pos >= data.Length) { ReadPastEnd = true; return 0; }
            buffer[offset] = data[pos++];
            return 1;
        }
        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return false; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { throw new NotSupportedException(); } }
        public override long Position { get { throw new NotSupportedException(); } set { throw new NotSupportedException(); } }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }

    static class Gzip
    {
        /// <summary>
        /// Every gzip stream in turn, joined. A zero byte after a stream ends the file; any other
        /// byte there that doesn't start a stream, and any gzip error, is damage.
        /// </summary>
        public static byte[] Decompress(byte[] data)
        {
            var output = new MemoryStream();
            int pos = 0, streams = 0;
            for (;;)
            {
                if (pos == data.Length)
                {
                    if (streams == 0) throw new DamagedException("the file is empty, with no gzip stream in it");
                    break;
                }
                if (data[pos] == 0)
                {
                    if (streams == 0) throw new DamagedException("a zero byte comes before the first gzip stream");
                    break;   // padding: it and everything after it are ignored
                }
                pos = ReadStream(data, pos, output, streams);
                streams++;
            }
            return output.ToArray();
        }

        static int ReadStream(byte[] data, int start, MemoryStream output, int index)
        {
            string where = index == 0 ? "" : " (in gzip stream " + (index + 1) + ")";
            int pos = start;
            if (data.Length - pos < 2 || data[pos] != 0x1f || data[pos + 1] != 0x8b)
                throw new DamagedException(index == 0
                    ? "not gzip: it doesn't start with gzip's magic bytes"
                    : "bytes after gzip stream " + index + " are neither zero padding nor another gzip stream");
            if (data.Length - pos < 10) throw new DamagedException("cut short inside a gzip header" + where);
            if (data[pos + 2] != 8) throw new DamagedException("gzip compression method " + data[pos + 2] + " isn't deflate" + where);
            int flags = data[pos + 3];
            if ((flags & 0xE0) != 0) throw new DamagedException("a reserved gzip flag bit is set" + where);
            pos += 10;

            if ((flags & 0x04) != 0)   // FEXTRA
            {
                if (data.Length - pos < 2) throw new DamagedException("cut short inside a gzip header" + where);
                int xlen = data[pos] | (data[pos + 1] << 8);
                pos += 2;
                if (data.Length - pos < xlen) throw new DamagedException("cut short inside a gzip header" + where);
                pos += xlen;
            }
            if ((flags & 0x08) != 0) pos = SkipZeroTerminated(data, pos, where);   // FNAME
            if ((flags & 0x10) != 0) pos = SkipZeroTerminated(data, pos, where);   // FCOMMENT
            if ((flags & 0x02) != 0)   // FHCRC: the low 16 bits of the CRC-32 of the header so far
            {
                if (data.Length - pos < 2) throw new DamagedException("cut short inside a gzip header" + where);
                int stored = data[pos] | (data[pos + 1] << 8);
                int actual = (int)(Crc32.Of(data, start, pos - start) & 0xFFFF);
                if (stored != actual) throw new DamagedException("the gzip header's CRC is wrong" + where);
                pos += 2;
            }

            var source = new OneByteStream(data, pos);
            uint crc = 0xFFFFFFFFu;
            uint length = 0;
            try
            {
                using (var inflate = new DeflateStream(source, CompressionMode.Decompress, true))
                {
                    var buf = new byte[65536];
                    int n;
                    while ((n = inflate.Read(buf, 0, buf.Length)) > 0)
                    {
                        crc = Crc32.Update(crc, buf, 0, n);
                        length = unchecked(length + (uint)n);
                        output.Write(buf, 0, n);
                    }
                }
            }
            catch (InvalidDataException e)
            {
                throw new DamagedException("the compressed data is damaged" + where + ": " + e.Message);
            }
            if (source.ReadPastEnd) throw new DamagedException("cut short inside the compressed data" + where);
            pos = source.Offset;

            if (data.Length - pos < 8) throw new DamagedException("cut short: the gzip trailer is missing or incomplete" + where);
            uint storedCrc = BitConverter.ToUInt32(data, pos);
            uint storedLen = BitConverter.ToUInt32(data, pos + 4);
            if (!BitConverter.IsLittleEndian) throw new DamagedException("this reader expects a little-endian machine");
            if (storedCrc != ~crc) throw new DamagedException("the gzip CRC-32 doesn't match the data" + where);
            if (storedLen != length) throw new DamagedException("the gzip length doesn't match the data" + where);
            return pos + 8;
        }

        static int SkipZeroTerminated(byte[] data, int pos, string where)
        {
            while (pos < data.Length && data[pos] != 0) pos++;
            if (pos >= data.Length) throw new DamagedException("cut short inside a gzip header" + where);
            return pos + 1;
        }
    }
}
