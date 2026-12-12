using System.ComponentModel;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using BiliBiliLocalCacheManager.Core.Application.Models;
using BiliBiliLocalCacheManager.Core.Domain.Models;
using Microsoft.Win32.SafeHandles;
using static BiliBiliLocalCacheManager.Core.Infrastructure.Management.CacheRootSafety;
using static BiliBiliLocalCacheManager.Core.Infrastructure.Management.PhysicalFileLease;

namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

internal static class PartIdentityReader
{
    private const int MaximumEntryMetadataBytes = 4 * 1024 * 1024;

    internal static CacheTrashPartTarget CaptureTarget(string rootDirectory, BiliSegment segment)
    {
        ArgumentNullException.ThrowIfNull(segment);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(segment.Avid);
        ArgumentOutOfRangeException.ThrowIfNegative(segment.PageIndex);
        var root = ValidatePhysicalRoot(rootDirectory);
        var parent = Path.Combine(root, segment.Avid.ToString(CultureInfo.InvariantCulture));
        var path = Path.GetFullPath(segment.SegmentDirectory);
        EnsureDirectChild(root, parent);
        EnsureDirectChild(parent, path);
        EnsurePhysicalDirectory(parent, "The parent video directory");
        EnsurePhysicalDirectory(path, "The selected part directory");
        using var parentLease = LeasePartDirectory(parent);
        using var lease = LeasePartDirectory(path);
        EnsureCanonicalEntry(segment, path);
        using var entry = OpenPartMetadata(segment.EntryJsonPath);
        var hash = HashPartEntry(entry, segment.Avid, segment.PageIndex, segment.Cid);
        return new CacheTrashPartTarget(segment.Avid, segment.PageIndex, path, hash,
            GetPartDirectoryIdentity(path, lease));
    }

    private static void EnsureCanonicalEntry(BiliSegment segment, string directory)
    {
        if (Path.GetFileName(Path.GetDirectoryName(directory)) != segment.Avid.ToString(CultureInfo.InvariantCulture) ||
            !string.Equals(Path.GetFullPath(segment.EntryJsonPath), Path.Combine(directory, "entry.json"),
                OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
            throw new InvalidDataException("The indexed metadata is outside its canonical part location.");
    }

    private static bool IsIdentityFailure(Exception ex) =>
        ex is IOException or InvalidDataException or UnauthorizedAccessException or PlatformNotSupportedException
            or InvalidOperationException or System.Security.SecurityException;

    // One parent handle per AV on Windows. Scanned metadata borrows the scan's scratch buffer
    // until the next ReadEntry, so parse and bind each entry inside the iteration that read it.
    internal sealed class VideoScan : IDisposable
    {
        private readonly string _root;
        private readonly string _parent;
        private readonly bool _captureIdentity;
        private readonly byte[] _smallEntryBuffer;
        private readonly SafeFileHandle? _parentLease;
        private readonly string? _parentError;

        public VideoScan(string root, string parent, bool captureIdentity, byte[] smallEntryBuffer)
        {
            _root = root;
            _parent = parent;
            _captureIdentity = captureIdentity;
            _smallEntryBuffer = smallEntryBuffer;
            if (!captureIdentity || !OperatingSystem.IsWindows()) return;
            try
            {
                EnsureDirectChild(root, parent);
                var lease = LeasePartDirectory(parent);
                try
                {
                    EnsurePhysicalDirectory(root, "The cache root directory");
                    _parentLease = lease;
                }
                catch { lease?.Dispose(); throw; }
            }
            catch (Exception ex) when (IsIdentityFailure(ex))
            {
                _parentError = ex.Message;
            }
        }

        public bool HasParentLease => _parentLease is not null;

        public ScannedPartMetadata ReadEntry(string directory, string entryPath, CancellationToken token)
        {
            SafeFileHandle? directoryLease = null;
            FileStream? entry = null;
            try
            {
                string? unixIdentity = null;
                var error = _parentError;
                if (_captureIdentity && error is null)
                {
                    try
                    {
                        if (OperatingSystem.IsWindows())
                            directoryLease = LeasePartDirectory(directory);
                        else
                        {
                            EnsurePhysicalDirectory(_root, "The cache root directory");
                            EnsurePhysicalDirectory(_parent, "The parent video directory");
                            unixIdentity = GetPartDirectoryIdentity(directory, null);
                        }
                        entry = OpenPartMetadata(entryPath, bufferSize: 1);
                    }
                    catch (FileNotFoundException) { throw; }
                    catch (Exception ex) when (IsIdentityFailure(ex))
                    {
                        // A readable entry can still be displayed if its deletion identity cannot be bound.
                        error = ex.Message;
                    }
                }
                if (error is not null && (!IsPhysicalScanDirectory(_root) || !IsPhysicalScanDirectory(_parent) || !IsPhysicalScanDirectory(directory)))
                    throw new InvalidDataException("The metadata is not inside physical cache directories.");
                entry ??= OpenPartMetadata(entryPath, requireDeleteAccess: false, bufferSize: 1);
                return new(ReadEntryBytes(entry, token, _smallEntryBuffer), directoryLease, unixIdentity, error);
            }
            catch
            {
                directoryLease?.Dispose();
                throw;
            }
            finally { entry?.Dispose(); }
        }

        public void Dispose() => _parentLease?.Dispose();
    }

    internal sealed class ScannedPartMetadata(ArraySegment<byte> bytes, SafeFileHandle? directoryLease, string? unixIdentity, string? error)
        : IDisposable
    {
        public string ReadText()
        {
            // The common UTF-8 object needs only its decoded string. Preserve StreamReader's BOM detection otherwise.
            if (bytes.Count > 0 && bytes[0] == (byte)'{') return Encoding.UTF8.GetString(bytes.AsSpan());
            using var reader = new StreamReader(new MemoryStream(bytes.Array!, bytes.Offset, bytes.Count, writable: false));
            return reader.ReadToEnd();
        }

        public CacheScanPartIdentity Bind(BiliSegment segment)
        {
            if (error is not null) return new(null, error);
            try
            {
                EnsureCanonicalEntry(segment, segment.SegmentDirectory);
                var identity = GetPartDirectoryIdentity(segment.SegmentDirectory, directoryLease);
                if (directoryLease is null && unixIdentity != identity)
                    throw new InvalidDataException("The selected part directory changed while indexing.");
                var hash = HashPartEntry(bytes, segment.Avid, segment.PageIndex, segment.Cid);
                return new(new(segment.Avid, segment.PageIndex, segment.SegmentDirectory, hash, identity), null);
            }
            catch (Exception ex) when (IsIdentityFailure(ex) || ex is JsonException)
            {
                return new(null, ex.Message);
            }
        }

        public void Dispose() => directoryLease?.Dispose();
    }

    internal static SafeFileHandle? LeasePartDirectory(string path, bool allowDelete = false)
        => OperatingSystem.IsWindows() ? OpenPhysicalDirectoryLease(path, "The selected cache directory", allowDelete) : null;

    internal static string GetPartDirectoryIdentity(string path, SafeFileHandle? lease)
        => lease is null ? ReadUnixPartDirectoryIdentity(path)
            : GetPhysicalDirectoryIdentity(lease, "The selected part directory").ToString();

    internal static void EnsurePartTargetIdentity(string path, SafeFileHandle? lease, CacheTrashPartTarget target)
    {
        EnsurePhysicalDirectory(path, "The selected part directory");
        if (GetPartDirectoryIdentity(path, lease) != target.DirectoryIdentity)
            throw new InvalidDataException("The selected part directory was replaced after indexing; scan again.");
    }

    internal static FileStream OpenVerifiedEntry(string path, CacheTrashPartTarget target)
    {
        var entry = OpenPartMetadata(Path.Combine(path, "entry.json"));
        try
        {
            VerifyEntry(entry, target, "The selected part changed after indexing; scan again.");
            return entry;
        }
        catch { entry.Dispose(); throw; }
    }

    internal static void VerifyEntry(FileStream entry, CacheTrashPartTarget target, string message)
    {
        if (HashPartEntry(entry, target.Avid, target.PageIndex) != target.EntryHash)
            throw new InvalidDataException(message);
    }

    private static string HashPartEntry(FileStream stream, long avid, int pageIndex, long? cid = null)
        => HashPartEntry(ReadEntryBytes(stream, CancellationToken.None), avid, pageIndex, cid);

    private static string HashPartEntry(ReadOnlyMemory<byte> bytes, long avid, int pageIndex, long? cid)
    {
        // The stream parser accepted UTF-8 BOMs. Strip one for parsing only;
        // the identity hash must still cover every original byte.
        var jsonBytes = bytes;
        if (bytes.Span.StartsWith("\uFEFF"u8)) jsonBytes = jsonBytes[3..];
        using var document = JsonDocument.Parse(jsonBytes);
        var root = document.RootElement;
        if (!root.TryGetProperty("avid", out var avidValue) || !avidValue.TryGetInt64(out var actualAvid) || actualAvid != avid ||
            !root.TryGetProperty("page_data", out var page) ||
            !page.TryGetProperty("page", out var number) || !number.TryGetInt32(out var actualPage) || actualPage != pageIndex)
            throw new InvalidDataException("Part metadata no longer matches the indexed selection.");
        if (cid is { } expectedCid && (!page.TryGetProperty("cid", out var cidValue) ||
            cidValue.ValueKind != JsonValueKind.Number || !cidValue.TryGetInt64(out var actualCid) || actualCid != expectedCid))
            throw new InvalidDataException("entry.json 的 page_data/cid 缺失、无效或已变化，请检查文件并重新扫描。");
        return Convert.ToHexString(SHA256.HashData(bytes.Span));
    }

    private static bool IsPhysicalScanDirectory(string path) =>
        (File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == FileAttributes.Directory;

    private static ArraySegment<byte> ReadEntryBytes(FileStream stream, CancellationToken token, byte[]? smallEntryBuffer = null)
    {
        token.ThrowIfCancellationRequested();
        if (!stream.CanSeek) throw new InvalidDataException("Part metadata must be a regular file.");
        var offset = 0;
        if (smallEntryBuffer is not null)
        {
            // A newly opened file starts at zero. Most entries fit in this scan-local buffer, so read to EOF
            // without querying length, allocating a per-entry I/O buffer, or seeking the handle.
            while (offset < smallEntryBuffer.Length)
            {
                var count = stream.Read(smallEntryBuffer.AsSpan(offset));
                if (count == 0) return new(smallEntryBuffer, 0, offset);
                offset += count;
            }
        }
        else
        {
            stream.Position = 0;
            // Revalidation rereads the same lease; an externally opened Unix fd also needs its native offset reset.
            if (OperatingSystem.IsLinux() && SeekLinuxFile(stream.SafeFileHandle, 0, 0) < 0)
                throw new IOException($"The part metadata could not be rewound: {new Win32Exception(Marshal.GetLastPInvokeError()).Message}");
        }
        var length = stream.Length;
        if (length > MaximumEntryMetadataBytes)
            throw new InvalidDataException($"entry.json exceeds the {MaximumEntryMetadataBytes}-byte metadata limit.");
        if (length < offset) throw new EndOfStreamException("Part metadata changed while reading.");
        var bytes = new byte[(int)length];
        if (offset != 0) smallEntryBuffer!.AsSpan(0, offset).CopyTo(bytes);
        while (offset < bytes.Length)
        {
            token.ThrowIfCancellationRequested();
            var count = stream.Read(bytes.AsSpan(offset, Math.Min(bytes.Length - offset, 64 * 1024)));
            if (count == 0) throw new EndOfStreamException("Part metadata changed while reading.");
            offset += count;
        }
        if (stream.ReadByte() != -1) throw new InvalidDataException("Part metadata changed while reading.");
        return bytes;
    }

    private static FileStream OpenPartMetadata(string path, bool requireDeleteAccess = true, int bufferSize = 4096)
    {
        if (!OperatingSystem.IsLinux())
        {
            try { return OpenStateFileLease(path, "The part metadata", requireDeleteAccess, bufferSize); }
            catch (IOException)
            {
                // The native lease reports IOException for all open failures. Preserve the scan's missing-file behavior.
                _ = File.GetAttributes(path);
                throw;
            }
        }
        // Linux open(2): enforce O_NOFOLLOW at open and avoid blocking on a FIFO before it can be rejected.
        const int closeOnExec = 0x80000, nonBlocking = 0x800;
        var noFollow = RuntimeInformation.ProcessArchitecture is Architecture.Arm or Architecture.Arm64 or Architecture.Ppc64le
            ? 0x8000 : 0x20000;
        var fd = OpenLinuxFile(path, closeOnExec | noFollow | nonBlocking);
        if (fd == -1)
        {
            var error = Marshal.GetLastPInvokeError();
            if (error == 2) throw new FileNotFoundException("Part metadata not found.", path);
            throw new IOException($"The part metadata could not be opened safely: {new Win32Exception(error).Message}");
        }
        var handle = new SafeFileHandle(fd, ownsHandle: true);
        try
        {
            // Match FileStream(FileShare.Read) on Linux: respect an exclusive lock, including during move revalidation.
            const int sharedNonBlocking = 1 | 4;
            if (LockLinuxFile(handle, sharedNonBlocking) != 0 && Marshal.GetLastPInvokeError() == 11)
                throw new IOException("The part metadata is exclusively locked.");
            return new FileStream(handle, FileAccess.Read, bufferSize: 1);
        }
        catch { handle.Dispose(); throw; }
    }

    [DllImport("libc", EntryPoint = "open", SetLastError = true)]
    private static extern int OpenLinuxFile([MarshalAs(UnmanagedType.LPUTF8Str)] string path, int flags);

    [DllImport("libc", EntryPoint = "flock", SetLastError = true)]
    private static extern int LockLinuxFile(SafeFileHandle handle, int operation);

    [DllImport("libc", EntryPoint = "lseek", SetLastError = true)]
    private static extern nint SeekLinuxFile(SafeFileHandle handle, nint offset, int origin);

    private static string ReadUnixPartDirectoryIdentity(string path)
    {
        if (!OperatingSystem.IsLinux()) throw new PlatformNotSupportedException("Part identity requires Windows or Linux.");
        // statx has a fixed 256-byte Linux UAPI layout, unlike the architecture-dependent stat structure.
        var buffer = Marshal.AllocHGlobal(256);
        try
        {
            const uint typeInodeAndBirthTime = 0x00000901;
            if (Statx(-100, path, 0x100, typeInodeAndBirthTime, buffer) != 0)
                throw new IOException($"Could not read the physical part identity (errno {Marshal.GetLastPInvokeError()}).");
            var mask = unchecked((uint)Marshal.ReadInt32(buffer, 0));
            var mode = unchecked((ushort)Marshal.ReadInt16(buffer, 28));
            if ((mask & 0x101) != 0x101 || (mode & 0xf000) != 0x4000)
                throw new InvalidDataException("The selected part does not expose a physical directory identity.");
            var inode = unchecked((ulong)Marshal.ReadInt64(buffer, 32));
            var major = unchecked((uint)Marshal.ReadInt32(buffer, 136));
            var minor = unchecked((uint)Marshal.ReadInt32(buffer, 140));
            var birthSeconds = (mask & 0x800) == 0 ? 0 : Marshal.ReadInt64(buffer, 80);
            var birthNanoseconds = (mask & 0x800) == 0 ? 0 : Marshal.ReadInt32(buffer, 88);
            return $"{major}:{minor}:{inode}:{birthSeconds}:{birthNanoseconds}";
        }
        catch (EntryPointNotFoundException exception)
        {
            throw new PlatformNotSupportedException("This system cannot safely identify selected part directories.", exception);
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    [DllImport("libc", EntryPoint = "statx", SetLastError = true)]
    private static extern int Statx(int directoryFd, [MarshalAs(UnmanagedType.LPUTF8Str)] string path,
        int flags, uint mask, IntPtr buffer);
}
