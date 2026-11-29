// S3 over plain HTTPS: AWS Signature Version 4 worked by hand, HttpWebRequest for transport,
// System.Xml for the list answers. No AWS SDK and no S3 library. Only GET is ever sent.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Xml;

namespace S3CabRestore
{
    /// <summary>Something that stops the whole run: the message is all there is to say.</summary>
    sealed class FatalException : Exception
    {
        public FatalException(string message) : base(message) { }
    }

    /// <summary>An HTTP answer other than 200 that the retries could not get past.</summary>
    sealed class S3Error : Exception
    {
        public readonly int Status;
        public readonly string Code;        // the <Code> of an S3 error body, or null
        public readonly bool BodyEmpty;     // no body at all
        public readonly bool BodyIsXml;     // the body parsed as XML
        public readonly string What;

        public S3Error(string what, int status, string code, bool bodyEmpty, bool bodyIsXml, string detail)
            : base(what + ": HTTP " + status.ToString(CultureInfo.InvariantCulture)
                   + (code != null ? " " + code : "") + (detail != null ? " (" + detail + ")" : ""))
        {
            What = what; Status = status; Code = code; BodyEmpty = bodyEmpty; BodyIsXml = bodyIsXml;
        }

        /// <summary>A miss: a 404 saying the key is not there, as opposed to anything else a 404 can say.</summary>
        public bool IsMiss
        {
            get
            {
                if (Status != 404) return false;
                if (Code != null) return Code == "NoSuchKey" || Code == "NotFound";
                return BodyEmpty || BodyIsXml;
            }
        }
    }

    /// <summary>The connection failed under a request: no answer, or an answer cut short.</summary>
    sealed class DroppedException : Exception
    {
        public DroppedException(string message, Exception inner) : base(message, inner) { }
    }

    /// <summary>Turns a failure reading the network into a DroppedException, so it can't be taken for a disk error.</summary>
    sealed class NetworkStream2 : Stream
    {
        readonly Stream inner;
        public long Total;
        public NetworkStream2(Stream inner) { this.inner = inner; }
        public override int Read(byte[] buffer, int offset, int count)
        {
            try
            {
                int n = inner.Read(buffer, offset, count);
                Total += n;
                return n;
            }
            catch (IOException e) { throw new DroppedException("the connection failed while the answer was being read: " + e.Message, e); }
            catch (WebException e) { throw new DroppedException("the connection failed while the answer was being read: " + e.Message, e); }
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

    sealed class S3Client
    {
        const string EmptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

        readonly string accessKey, secretKey, sessionToken, bucket;
        readonly bool pathStyle;
        readonly Random random = new Random();
        string region;

        public int RequestsSent;
        public bool Trace;

        public string Region { get { return region; } }
        public string Bucket { get { return bucket; } }

        public S3Client(string bucket, string regionOverride, bool forcePathStyle)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            ServicePointManager.Expect100Continue = false;

            accessKey = Env("AWS_ACCESS_KEY_ID");
            secretKey = Env("AWS_SECRET_ACCESS_KEY");
            sessionToken = Env("AWS_SESSION_TOKEN");
            if (accessKey == null || secretKey == null)
                throw new FatalException("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set in the environment");
            if (Env("AWS_ENDPOINT_URL_S3") != null || Env("AWS_ENDPOINT_URL") != null)
                throw new FatalException("AWS_ENDPOINT_URL_S3 or AWS_ENDPOINT_URL is set: this restorer speaks only to AWS's own S3 endpoints, and won't guess at another store");
            region = regionOverride ?? Env("AWS_REGION") ?? Env("AWS_DEFAULT_REGION") ?? "us-east-1";
            this.bucket = bucket;
            // A dotted bucket name can't match S3's wildcard certificate as a host name.
            pathStyle = forcePathStyle || bucket.IndexOf('.') >= 0;
        }

        static string Env(string name)
        {
            string v = Environment.GetEnvironmentVariable(name);
            return string.IsNullOrEmpty(v) ? null : v;
        }

        // ---- signing ----------------------------------------------------------------------

        static string UriEncode(string s, bool encodeSlash)
        {
            var sb = new StringBuilder();
            foreach (byte b in Encoding.UTF8.GetBytes(s))
            {
                char c = (char)b;
                if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
                    || c == '-' || c == '_' || c == '.' || c == '~' || (c == '/' && !encodeSlash))
                    sb.Append(c);
                else
                    sb.Append('%').Append(b.ToString("X2", CultureInfo.InvariantCulture));
            }
            return sb.ToString();
        }

        internal static string Hex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (byte b in bytes) sb.Append(b.ToString("x2", CultureInfo.InvariantCulture));
            return sb.ToString();
        }

        static byte[] Hmac(byte[] key, string data)
        {
            using (var h = new HMACSHA256(key)) return h.ComputeHash(Encoding.UTF8.GetBytes(data));
        }

        static string Sha256Hex(string data)
        {
            using (var h = SHA256.Create()) return Hex(h.ComputeHash(Encoding.UTF8.GetBytes(data)));
        }

        HttpWebRequest Build(string key, SortedDictionary<string, string> query)
        {
            string host = pathStyle ? "s3." + region + ".amazonaws.com" : bucket + ".s3." + region + ".amazonaws.com";
            string path = (pathStyle ? "/" + UriEncode(bucket, true) : "") + "/" + UriEncode(key, false);

            var cq = new StringBuilder();
            if (query != null)
                foreach (KeyValuePair<string, string> kv in query)   // ordinal order, which is the order signing wants
                {
                    if (cq.Length > 0) cq.Append('&');
                    cq.Append(UriEncode(kv.Key, true)).Append('=').Append(UriEncode(kv.Value, true));
                }

            string amzDate = DateTime.UtcNow.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);
            string day = amzDate.Substring(0, 8);

            string canonicalHeaders = "host:" + host + "\n"
                + "x-amz-content-sha256:" + EmptyHash + "\n"
                + "x-amz-date:" + amzDate + "\n";
            string signedHeaders = "host;x-amz-content-sha256;x-amz-date";
            if (sessionToken != null)
            {
                canonicalHeaders += "x-amz-security-token:" + sessionToken + "\n";
                signedHeaders += ";x-amz-security-token";
            }

            string canonicalRequest = "GET\n" + path + "\n" + cq + "\n" + canonicalHeaders + "\n" + signedHeaders + "\n" + EmptyHash;
            string scope = day + "/" + region + "/s3/aws4_request";
            string stringToSign = "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + Sha256Hex(canonicalRequest);

            byte[] k = Hmac(Encoding.UTF8.GetBytes("AWS4" + secretKey), day);
            k = Hmac(k, region);
            k = Hmac(k, "s3");
            k = Hmac(k, "aws4_request");
            string signature = Hex(Hmac(k, stringToSign));

            string url = "https://" + host + path + (cq.Length > 0 ? "?" + cq : "");
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "GET";
            req.AllowAutoRedirect = false;
            req.AutomaticDecompression = DecompressionMethods.None;   // and so no Accept-Encoding goes out
            req.Timeout = 30000;
            req.ReadWriteTimeout = 30000;
            req.Headers["x-amz-content-sha256"] = EmptyHash;
            req.Headers["x-amz-date"] = amzDate;
            if (sessionToken != null) req.Headers["x-amz-security-token"] = sessionToken;
            req.Headers["Authorization"] = "AWS4-HMAC-SHA256 Credential=" + accessKey + "/" + scope
                + ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
            if (Trace) Console.Error.WriteLine("  [http] GET " + url);
            return req;
        }

        // ---- transport, with retries ------------------------------------------------------

        static bool IsDropped(WebExceptionStatus s)
        {
            switch (s)
            {
                case WebExceptionStatus.ConnectFailure:
                case WebExceptionStatus.NameResolutionFailure:
                case WebExceptionStatus.ProxyNameResolutionFailure:
                case WebExceptionStatus.ReceiveFailure:
                case WebExceptionStatus.SendFailure:
                case WebExceptionStatus.ConnectionClosed:
                case WebExceptionStatus.KeepAliveFailure:
                case WebExceptionStatus.PipelineFailure:
                case WebExceptionStatus.Timeout:
                    return true;
                default:
                    return false;
            }
        }

        void Sleep(double ceilingSeconds)
        {
            double wait;
            lock (random) wait = random.NextDouble() * ceilingSeconds;
            Thread.Sleep((int)(wait * 1000));
        }

        /// <summary>
        /// GETs a key (or, with key "", the bucket) and hands a 200 answer to <paramref name="consume"/>.
        /// A dropped connection is retried for two minutes from its first failure, a 5xx up to three
        /// attempts in all, and a 301 naming the bucket's region is followed there. Anything else
        /// that isn't a 200 comes out as an S3Error. consume may be called again after a retry.
        /// </summary>
        public T Get<T>(string what, string key, SortedDictionary<string, string> query, Func<HttpWebResponse, Stream, T> consume)
        {
            DateTime firstDrop = DateTime.MinValue;
            double dropCeiling = 0.5, serverCeiling = 0;
            int serverAttempts = 0;
            bool followed = false;

            for (;;)
            {
                HttpWebRequest req = Build(key, query);
                HttpWebResponse resp = null;
                try
                {
                    RequestsSent++;
                    try
                    {
                        resp = (HttpWebResponse)req.GetResponse();
                    }
                    catch (WebException e)
                    {
                        if (e.Status == WebExceptionStatus.ProtocolError && e.Response is HttpWebResponse)
                            resp = (HttpWebResponse)e.Response;
                        else if (IsDropped(e.Status))
                            throw new DroppedException(e.Status + ": " + e.Message, e);
                        else
                            throw new FatalException(what + ": " + e.Status + ": " + e.Message
                                + (e.InnerException != null ? " (" + e.InnerException.Message + ")" : ""));
                    }

                    int status = (int)resp.StatusCode;
                    var body = new NetworkStream2(resp.GetResponseStream());
                    if (status == 200)
                    {
                        T result = consume(resp, body);
                        if (resp.ContentLength >= 0 && body.Total != resp.ContentLength)
                            throw new DroppedException("the answer ended after " + body.Total + " of " + resp.ContentLength + " bytes", null);
                        return result;
                    }

                    // An error: read what it says.
                    byte[] raw = ReadUpTo(body, 1 << 20);
                    string code = null, detail = null;
                    bool isXml = false;
                    if (raw.Length > 0)
                    {
                        try
                        {
                            XmlDocument doc = LoadXml(new MemoryStream(raw));
                            isXml = true;
                            if (doc.DocumentElement != null)
                                foreach (XmlNode n in doc.DocumentElement.ChildNodes)
                                {
                                    if (n.LocalName == "Code") code = n.InnerText;
                                    else if (n.LocalName == "Message") detail = n.InnerText;
                                }
                        }
                        catch (XmlException) { isXml = false; }
                    }

                    if (status == 301 && !followed)
                    {
                        string there = resp.Headers["x-amz-bucket-region"];
                        if (!string.IsNullOrEmpty(there) && there != region)
                        {
                            Console.Error.WriteLine("note: the bucket is in " + there + ", not " + region + "; following the 301 there");
                            region = there;
                            followed = true;
                            continue;
                        }
                    }

                    if (status >= 500 && status <= 599)
                    {
                        serverAttempts++;
                        if (serverAttempts < 3)
                        {
                            bool throttled = status == 503 || code == "SlowDown" || code == "Throttling" || code == "RequestLimitExceeded";
                            if (serverCeiling == 0) serverCeiling = throttled ? 0.5 : 0.1;
                            Sleep(serverCeiling);
                            serverCeiling = Math.Min(serverCeiling * 2, 20);
                            continue;
                        }
                    }

                    throw new S3Error(what, status, code, raw.Length == 0, isXml, detail);
                }
                catch (DroppedException e)
                {
                    DateTime now = DateTime.UtcNow;
                    if (firstDrop == DateTime.MinValue) firstDrop = now;
                    if ((now - firstDrop).TotalSeconds >= 120)
                        throw new FatalException(what + ": the connection kept failing for two minutes: " + e.Message);
                    Console.Error.WriteLine("note: " + what + ": " + e.Message + "; trying again");
                    Sleep(dropCeiling);
                    dropCeiling = Math.Min(dropCeiling * 2, 2);
                }
                finally
                {
                    if (resp != null) resp.Close();
                }
            }
        }

        static byte[] ReadUpTo(Stream s, int limit)
        {
            var ms = new MemoryStream();
            var buf = new byte[8192];
            int n;
            while (ms.Length < limit && (n = s.Read(buf, 0, buf.Length)) > 0) ms.Write(buf, 0, n);
            return ms.ToArray();
        }

        static XmlDocument LoadXml(Stream s)
        {
            var settings = new XmlReaderSettings();
            settings.DtdProcessing = DtdProcessing.Prohibit;
            settings.XmlResolver = null;
            var doc = new XmlDocument();
            doc.XmlResolver = null;
            using (XmlReader r = XmlReader.Create(s, settings)) doc.Load(r);
            return doc;
        }

        /// <summary>The whole of a small object, in memory.</summary>
        public byte[] GetBytes(string what, string key)
        {
            return Get<byte[]>(what, key, null, delegate(HttpWebResponse resp, Stream body)
            {
                var ms = new MemoryStream();
                body.CopyTo(ms);
                return ms.ToArray();
            });
        }

        // ---- listing ----------------------------------------------------------------------

        public sealed class Entry
        {
            public string Key;
            public long Size;
            public string StorageClass;
            public bool IsPrefix;
        }

        /// <summary>
        /// ListObjectsV2, every page. With a delimiter, keys below a further delimiter come back
        /// rolled up as prefixes. Keys are asked for URL-encoded, since a key may hold characters
        /// XML 1.0 cannot carry, and decoded here.
        /// </summary>
        public List<Entry> List(string what, string prefix, string delimiter, int pageSize)
        {
            var all = new List<Entry>();
            string token = null;
            int pages = 0;
            for (;;)
            {
                var q = new SortedDictionary<string, string>(StringComparer.Ordinal);
                q["list-type"] = "2";
                q["encoding-type"] = "url";
                if (!string.IsNullOrEmpty(prefix)) q["prefix"] = prefix;
                if (!string.IsNullOrEmpty(delimiter)) q["delimiter"] = delimiter;
                if (pageSize > 0) q["max-keys"] = pageSize.ToString(CultureInfo.InvariantCulture);
                if (token != null) q["continuation-token"] = token;

                XmlDocument doc = Get<XmlDocument>(what, "", q, delegate(HttpWebResponse resp, Stream body)
                {
                    var ms = new MemoryStream();
                    body.CopyTo(ms);
                    ms.Position = 0;
                    try { return LoadXml(ms); }
                    catch (XmlException e) { throw new FatalException(what + ": the list answer isn't XML: " + e.Message); }
                });
                pages++;

                XmlElement root = doc.DocumentElement;
                if (root == null || root.LocalName != "ListBucketResult")
                    throw new FatalException(what + ": the list answer isn't a ListBucketResult");

                bool truncated = false;
                string next = null;
                foreach (XmlNode n in root.ChildNodes)
                {
                    if (n.LocalName == "IsTruncated") truncated = n.InnerText.Trim() == "true";
                    else if (n.LocalName == "NextContinuationToken") next = n.InnerText;
                    else if (n.LocalName == "Contents")
                    {
                        var e = new Entry();
                        foreach (XmlNode c in n.ChildNodes)
                        {
                            if (c.LocalName == "Key") e.Key = UrlDecode(c.InnerText);
                            else if (c.LocalName == "Size") long.TryParse(c.InnerText, NumberStyles.None, CultureInfo.InvariantCulture, out e.Size);
                            else if (c.LocalName == "StorageClass") e.StorageClass = c.InnerText;
                        }
                        if (e.Key != null) all.Add(e);
                    }
                    else if (n.LocalName == "CommonPrefixes")
                    {
                        foreach (XmlNode c in n.ChildNodes)
                            if (c.LocalName == "Prefix")
                            {
                                var e = new Entry();
                                e.Key = UrlDecode(c.InnerText);
                                e.IsPrefix = true;
                                all.Add(e);
                            }
                    }
                }

                if (!truncated) break;
                if (string.IsNullOrEmpty(next))
                    throw new FatalException(what + ": the list answer says there is more, and gives no token to ask for it");
                token = next;
            }
            if (Trace) Console.Error.WriteLine("  [http] " + what + ": " + all.Count + " entries in " + pages + " page(s)");
            return all;
        }

        /// <summary>Undoes S3's encoding-type=url: %XX is a byte, and + a space.</summary>
        static string UrlDecode(string s)
        {
            var bytes = new List<byte>(s.Length);
            byte[] raw = Encoding.UTF8.GetBytes(s);
            for (int i = 0; i < raw.Length; i++)
            {
                byte b = raw[i];
                if (b == (byte)'%' && i + 2 < raw.Length && IsHex(raw[i + 1]) && IsHex(raw[i + 2]))
                {
                    bytes.Add((byte)(HexVal(raw[i + 1]) * 16 + HexVal(raw[i + 2])));
                    i += 2;
                }
                else if (b == (byte)'+') bytes.Add((byte)' ');
                else bytes.Add(b);
            }
            return Encoding.UTF8.GetString(bytes.ToArray());
        }

        static bool IsHex(byte b) { return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F'); }
        static int HexVal(byte b) { return b <= '9' ? b - '0' : (b | 0x20) - 'a' + 10; }
    }
}
