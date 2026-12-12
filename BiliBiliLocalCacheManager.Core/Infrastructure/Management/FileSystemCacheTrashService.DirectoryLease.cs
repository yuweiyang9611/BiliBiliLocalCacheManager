using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using static BiliBiliLocalCacheManager.Core.Infrastructure.Management.PhysicalFileLease;

namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

public sealed partial class FileSystemCacheTrashService
{
    private const int FileStandardInfoClass = 1;
    private const int FileDispositionInfoExClass = 21;
    private const int FileRenameInfoClass = 3;
    private const uint FileDispositionDelete = 0x00000001;
    private const uint FileDispositionPosixSemantics = 0x00000002;
    private const uint FileDispositionIgnoreReadOnlyAttribute = 0x00000010;

    private static long DeletePhysicalFileByHandle(string filePath, string description)
    {
        using var handle = OpenPhysicalFileLease(filePath, description);
        var length = GetPhysicalFileLength(handle, description);
        MarkHandleForDeletion(handle, description);
        return length;
    }

    private static long GetPhysicalFileLength(SafeFileHandle handle, string description)
    {
        if (!GetFileStandardInformation(
                handle,
                FileStandardInfoClass,
                out var standardInformation,
                (uint)Marshal.SizeOf<FileStandardInformation>()))
        {
            var error = Marshal.GetLastWin32Error();
            throw new IOException(
                $"{description} size could not be inspected safely: {new Win32Exception(error).Message}");
        }

        return Math.Max(0, standardInformation.EndOfFile);
    }

    private static void MarkHandleForDeletion(SafeFileHandle handle, string description)
    {
        var disposition = new FileDispositionInformationEx
        {
            Flags = FileDispositionDelete |
                    FileDispositionPosixSemantics |
                    FileDispositionIgnoreReadOnlyAttribute
        };
        if (!SetFileDispositionInformation(
                handle,
                FileDispositionInfoExClass,
                ref disposition,
                (uint)Marshal.SizeOf<FileDispositionInformationEx>()))
        {
            var error = Marshal.GetLastWin32Error();
            throw new IOException(
                $"{description} could not be deleted safely: {new Win32Exception(error).Message}");
        }
    }

    private static void RenamePhysicalDirectoryByHandle(
        SafeFileHandle handle,
        string destinationPath,
        string description)
    {
        var normalizedDestinationPath = WindowsNativePath.ForFileApi(Path.GetFullPath(destinationPath));
        var fileNameBytes = Encoding.Unicode.GetBytes(normalizedDestinationPath);
        var rootDirectoryOffset = IntPtr.Size;
        var fileNameLengthOffset = rootDirectoryOffset + IntPtr.Size;
        var fileNameOffset = fileNameLengthOffset + sizeof(uint);
        var headerSize = IntPtr.Size == sizeof(long) ? 24 : 16;
        var bufferSize = checked(headerSize + fileNameBytes.Length + sizeof(char));
        var buffer = Marshal.AllocHGlobal(bufferSize);
        try
        {
            Marshal.Copy(new byte[bufferSize], 0, buffer, bufferSize);
            Marshal.WriteInt32(buffer, 0, 0);
            Marshal.WriteIntPtr(buffer, rootDirectoryOffset, IntPtr.Zero);
            Marshal.WriteInt32(buffer, fileNameLengthOffset, fileNameBytes.Length);
            Marshal.Copy(fileNameBytes, 0, IntPtr.Add(buffer, fileNameOffset), fileNameBytes.Length);

            if (!SetFileRenameInformation(
                    handle,
                    FileRenameInfoClass,
                    buffer,
                    (uint)bufferSize))
            {
                var error = Marshal.GetLastWin32Error();
                throw new IOException(
                    $"{description} could not be restored safely: {new Win32Exception(error).Message}");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    private string? TryDeleteRestoredMetadata(string directoryPath)
    {
        try
        {
            using var metadataLease = OpenPhysicalFileLease(
                Path.Combine(directoryPath, MetadataFileName),
                "Restored trash metadata");
            BeforeRestoredMetadataDeleteForTesting?.Invoke(directoryPath);
            MarkHandleForDeletion(metadataLease, "Restored trash metadata");
            return null;
        }
        catch (Exception ex) when (
            ex is IOException or
                UnauthorizedAccessException or
                InvalidDataException or
                InvalidOperationException or
                System.Security.SecurityException)
        {
            return $"缓存内容已恢复，但保留元数据未能删除：{ex.Message}";
        }
    }

    [DllImport(
        "kernel32.dll",
        EntryPoint = "GetFileInformationByHandleEx",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileStandardInformation(
        SafeFileHandle fileHandle,
        int fileInformationClass,
        out FileStandardInformation fileInformation,
        uint bufferSize);

    [DllImport(
        "kernel32.dll",
        EntryPoint = "SetFileInformationByHandle",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileDispositionInformation(
        SafeFileHandle fileHandle,
        int fileInformationClass,
        ref FileDispositionInformationEx fileInformation,
        uint bufferSize);

    [DllImport(
        "kernel32.dll",
        EntryPoint = "SetFileInformationByHandle",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFileRenameInformation(
        SafeFileHandle fileHandle,
        int fileInformationClass,
        IntPtr fileInformation,
        uint bufferSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct FileStandardInformation
    {
        public long AllocationSize;
        public long EndOfFile;
        public uint NumberOfLinks;

        [MarshalAs(UnmanagedType.U1)]
        public bool DeletePending;

        [MarshalAs(UnmanagedType.U1)]
        public bool Directory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileDispositionInformationEx
    {
        public uint Flags;
    }
}
