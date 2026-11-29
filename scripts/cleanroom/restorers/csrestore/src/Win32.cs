// The filesystem, through Win32 itself and always with \\?\ paths, so that a name is taken
// exactly as written: no trailing dot or space dropped, no reserved name reinterpreted, no
// 260-character limit. Nothing here follows a link.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace S3CabRestore
{
    struct FileIdentity : IEquatable<FileIdentity>
    {
        public uint Volume, IndexHigh, IndexLow;
        public bool Equals(FileIdentity o) { return Volume == o.Volume && IndexHigh == o.IndexHigh && IndexLow == o.IndexLow; }
        public override bool Equals(object o) { return o is FileIdentity && Equals((FileIdentity)o); }
        public override int GetHashCode() { return unchecked((int)(Volume * 31 + IndexHigh * 17 + IndexLow)); }
    }

    struct Stat
    {
        public int Error;          // 0 when the entry exists
        public bool IsDirectory;
        public bool IsLink;        // a symbolic link or a junction (a mount point is one)
        public long WriteTicks;    // FILETIME: 100 ns since 1601-01-01T00:00:00Z

        public bool Exists { get { return Error == 0; } }
        /// <summary>Nothing is there, or nothing could be: the name is one the filesystem refuses.</summary>
        public bool NotThere
        {
            get
            {
                return Error == Win32.ERROR_FILE_NOT_FOUND || Error == Win32.ERROR_PATH_NOT_FOUND || Error == Win32.ERROR_INVALID_NAME
                    || Error == Win32.ERROR_BAD_PATHNAME || Error == Win32.ERROR_FILENAME_EXCED_RANGE;
            }
        }
    }

    static class Win32
    {
        public const int ERROR_FILE_NOT_FOUND = 2, ERROR_PATH_NOT_FOUND = 3, ERROR_ACCESS_DENIED = 5, ERROR_FILE_EXISTS = 80,
            ERROR_INVALID_NAME = 123, ERROR_BAD_PATHNAME = 161, ERROR_ALREADY_EXISTS = 183, ERROR_FILENAME_EXCED_RANGE = 206;

        const uint FILE_ATTRIBUTE_DIRECTORY = 0x10, FILE_ATTRIBUTE_REPARSE_POINT = 0x400, FILE_ATTRIBUTE_NORMAL = 0x80;
        const uint FILE_READ_ATTRIBUTES = 0x80, GENERIC_WRITE = 0x40000000;
        const uint FILE_SHARE_ALL = 7, CREATE_NEW = 1, OPEN_EXISTING = 3;
        const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000, FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
        const uint IO_REPARSE_TAG_SYMLINK = 0xA000000C, IO_REPARSE_TAG_MOUNT_POINT = 0xA0000003;

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_ATTRIBUTE_DATA
        {
            public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh, SizeHigh, SizeLow;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct BY_HANDLE_FILE_INFORMATION
        {
            public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh,
                VolumeSerialNumber, SizeHigh, SizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_ATTRIBUTE_TAG_INFO { public uint Attributes, ReparseTag; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern bool GetFileAttributesExW(string name, int level, out FILE_ATTRIBUTE_DATA data);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern bool CreateDirectoryW(string name, IntPtr security);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern bool RemoveDirectoryW(string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern bool DeleteFileW(string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
        static extern bool MoveFileExW(string from, string to, uint flags);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileTime(SafeFileHandle handle, IntPtr creation, ref long access, ref long write);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out BY_HANDLE_FILE_INFORMATION info);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out FILE_ATTRIBUTE_TAG_INFO info, int size);

        public static string Message(int error)
        {
            return new Win32Exception(error).Message + " (Windows error " + error + ")";
        }

        /// <summary>What is at a path, without following a link there.</summary>
        public static Stat Look(string path)
        {
            var s = new Stat();
            FILE_ATTRIBUTE_DATA d;
            if (!GetFileAttributesExW(path, 0, out d))
            {
                s.Error = Marshal.GetLastWin32Error();
                if (s.Error == 0) s.Error = -1;
                return s;
            }
            s.IsDirectory = (d.Attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            s.WriteTicks = ((long)d.WriteHigh << 32) | d.WriteLow;
            if ((d.Attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) s.IsLink = IsLink(path);
            return s;
        }

        // Only symbolic links and junctions are links; other reparse points are ordinary files and folders.
        static bool IsLink(string path)
        {
            using (SafeFileHandle h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero))
            {
                if (h.IsInvalid) return true;   // can't tell, so take the careful answer
                FILE_ATTRIBUTE_TAG_INFO info;
                if (!GetFileInformationByHandleEx(h, 9 /* FileAttributeTagInfo */, out info, 8)) return true;
                return info.ReparseTag == IO_REPARSE_TAG_SYMLINK || info.ReparseTag == IO_REPARSE_TAG_MOUNT_POINT;
            }
        }

        /// <summary>The identity of whatever is at a path, a link itself rather than its target.</summary>
        public static bool TryIdentity(string path, out FileIdentity id, out int error)
        {
            id = new FileIdentity();
            error = 0;
            using (SafeFileHandle h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero))
            {
                if (h.IsInvalid) { error = Marshal.GetLastWin32Error(); return false; }
                return TryIdentity(h, out id, out error);
            }
        }

        public static bool TryIdentity(SafeFileHandle h, out FileIdentity id, out int error)
        {
            id = new FileIdentity();
            error = 0;
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(h, out info)) { error = Marshal.GetLastWin32Error(); return false; }
            id.Volume = info.VolumeSerialNumber;
            id.IndexHigh = info.FileIndexHigh;
            id.IndexLow = info.FileIndexLow;
            return true;
        }

        /// <summary>Makes one folder. 0, or the Windows error.</summary>
        public static int MakeDirectory(string path)
        {
            return CreateDirectoryW(path, IntPtr.Zero) ? 0 : Marshal.GetLastWin32Error();
        }

        public static int RemoveDirectory(string path)
        {
            return RemoveDirectoryW(path) ? 0 : Marshal.GetLastWin32Error();
        }

        public static int DeleteFile(string path)
        {
            return DeleteFileW(path) ? 0 : Marshal.GetLastWin32Error();
        }

        /// <summary>Creates a file that must not exist yet, for writing. Invalid handle and an error when it can't.</summary>
        public static SafeFileHandle CreateNew(string path, out int error)
        {
            SafeFileHandle h = CreateFileW(path, GENERIC_WRITE | FILE_READ_ATTRIBUTES, 0, IntPtr.Zero, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
            error = h.IsInvalid ? Marshal.GetLastWin32Error() : 0;
            return h;
        }

        /// <summary>Renames without replacing: fails if anything is already at the new name.</summary>
        public static int MoveNoReplace(string from, string to)
        {
            return MoveFileExW(from, to, 0) ? 0 : Marshal.GetLastWin32Error();
        }

        /// <summary>Sets the modification time and the access time to one FILETIME.</summary>
        public static int SetTimes(SafeFileHandle handle, long ticks)
        {
            long access = ticks, write = ticks;
            return SetFileTime(handle, IntPtr.Zero, ref access, ref write) ? 0 : Marshal.GetLastWin32Error();
        }
    }
}
