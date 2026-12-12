using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

internal static class PhysicalFileLease
{
    private const uint GenericRead = 0x80000000;
    private const uint DeleteAccess = 0x00010000;
    private const uint FileReadAttributes = 0x00000080;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint FileFlagOpenReparsePoint = 0x00200000;
    private const uint OpenExisting = 3;
    private const int FileAttributeTagInfoClass = 9;
    private const int FileIdInfoClass = 18;

    internal static SafeFileHandle OpenPhysicalDirectoryLease(
        string directoryPath,
        string description,
        bool allowDelete)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException(
                "Race-safe permanent trash deletion is currently supported only on Windows.");
        }

        var desiredAccess = FileReadAttributes | (allowDelete ? DeleteAccess : 0);
        var handle = OpenWindowsHandle(
            directoryPath,
            desiredAccess,
            FileFlagBackupSemantics | FileFlagOpenReparsePoint,
            description);

        try
        {
            var attributes = GetHandleAttributes(handle, description);
            if (!attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidOperationException(
                    $"{description} must be a locked physical directory, not a symbolic link or directory junction.");
            }

            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    internal static SafeFileHandle OpenPhysicalFileLease(
        string filePath,
        string description)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException(
                "Race-safe trash file handling is currently supported only on Windows.");
        }

        var handle = OpenWindowsHandle(
            filePath,
            DeleteAccess | FileReadAttributes,
            FileFlagOpenReparsePoint,
            description);
        try
        {
            var attributes = GetHandleAttributes(handle, description);
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidOperationException(
                    $"{description} must be a locked physical file, not a directory or reparse point.");
            }

            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    internal static PhysicalDirectoryIdentity GetPhysicalDirectoryIdentity(
        SafeFileHandle handle,
        string description)
    {
        if (!GetFileIdInformation(
                handle,
                FileIdInfoClass,
                out var information,
                (uint)Marshal.SizeOf<FileIdInformation>()))
        {
            var error = Marshal.GetLastWin32Error();
            throw new IOException(
                $"{description} identity could not be inspected safely: {new Win32Exception(error).Message}");
        }
        if (information.FileIdLow == 0 && information.FileIdHigh == 0)
        {
            throw new PlatformNotSupportedException(
                $"{description} is on a file system that does not expose a stable 128-bit file identity.");
        }

        return new PhysicalDirectoryIdentity(
            information.VolumeSerialNumber,
            information.FileIdLow,
            information.FileIdHigh);
    }

    internal static FileStream OpenStateFileLease(string path, string description, bool requireDeleteAccess = true, int bufferSize = 4096)
    {
        if (!OperatingSystem.IsWindows())
        {
            var attributes = File.GetAttributes(path);
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidDataException(
                    $"{description} must be a physical file.");
            }

            return new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                bufferSize: bufferSize,
                FileOptions.SequentialScan);
        }

        var handle = OpenWindowsHandle(
            path,
            GenericRead | FileReadAttributes | (requireDeleteAccess ? DeleteAccess : 0),
            FileFlagOpenReparsePoint,
            description,
            FileShare.Read);
        try
        {
            var attributes = GetHandleAttributes(handle, description);
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidDataException(
                    $"{description} must be a physical file.");
            }

            return new FileStream(
                handle,
                FileAccess.Read,
                bufferSize: bufferSize,
                isAsync: false);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    private static SafeFileHandle OpenWindowsHandle(
        string path,
        uint desiredAccess,
        uint flags,
        string description,
        FileShare shareMode = FileShare.Read | FileShare.Write)
    {
        var handle = CreateFileW(
            WindowsNativePath.ForFileApi(path),
            desiredAccess,
            shareMode,
            IntPtr.Zero,
            OpenExisting,
            flags,
            IntPtr.Zero);
        if (!handle.IsInvalid)
        {
            return handle;
        }

        var error = Marshal.GetLastWin32Error();
        handle.Dispose();
        throw new IOException(
            $"{description} could not be opened safely: {new Win32Exception(error).Message}");
    }

    private static FileAttributes GetHandleAttributes(SafeFileHandle handle, string description)
    {
        if (GetFileAttributeTagInformation(
                handle,
                FileAttributeTagInfoClass,
                out var information,
                (uint)Marshal.SizeOf<FileAttributeTagInformation>()))
        {
            return (FileAttributes)information.FileAttributes;
        }

        var error = Marshal.GetLastWin32Error();
        throw new IOException(
            $"{description} could not be inspected safely: {new Win32Exception(error).Message}");
    }

    [DllImport(
        "kernel32.dll",
        EntryPoint = "CreateFileW",
        CharSet = CharSet.Unicode,
        SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string fileName,
        uint desiredAccess,
        FileShare shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport(
        "kernel32.dll",
        EntryPoint = "GetFileInformationByHandleEx",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileAttributeTagInformation(
        SafeFileHandle fileHandle,
        int fileInformationClass,
        out FileAttributeTagInformation fileInformation,
        uint bufferSize);

    [DllImport(
        "kernel32.dll",
        EntryPoint = "GetFileInformationByHandleEx",
        SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileIdInformation(
        SafeFileHandle fileHandle,
        int fileInformationClass,
        out FileIdInformation fileInformation,
        uint bufferSize);

    [StructLayout(LayoutKind.Sequential)]
    private struct FileAttributeTagInformation
    {
        public uint FileAttributes;
        public uint ReparseTag;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileIdInformation
    {
        public ulong VolumeSerialNumber;
        public ulong FileIdLow;
        public ulong FileIdHigh;
    }

    internal sealed record PhysicalDirectoryIdentity(
        ulong VolumeSerialNumber,
        ulong FileIdLow,
        ulong FileIdHigh);
}
