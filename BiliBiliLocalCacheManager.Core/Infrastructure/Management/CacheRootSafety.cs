namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

internal static class CacheRootSafety
{
    public static string ValidatePhysicalRoot(string rootDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(rootDirectory);

        var root = Path.GetFullPath(rootDirectory);
        if (!Directory.Exists(root))
        {
            throw new DirectoryNotFoundException($"Root directory not found: {rootDirectory}");
        }

        EnsurePhysicalDirectory(root, "The cache root directory");
        return root;
    }

    public static void EnsureDirectChild(string parentPath, string childPath)
    {
        var relative = Path.GetRelativePath(
            Path.GetFullPath(parentPath),
            Path.GetFullPath(childPath));
        if (string.IsNullOrWhiteSpace(relative) ||
            relative == "." ||
            relative == ".." ||
            relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal) ||
            Path.IsPathRooted(relative) ||
            relative.Contains(Path.DirectorySeparatorChar) ||
            relative.Contains(Path.AltDirectorySeparatorChar))
        {
            throw new InvalidOperationException(
                "The selected path is not a direct child of its managed parent.");
        }
    }

    public static void EnsurePhysicalDirectory(string path, string description)
    {
        var attributes = File.GetAttributes(path);
        if (!attributes.HasFlag(FileAttributes.Directory) ||
            attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            throw new InvalidOperationException(
                $"{description} must be a physical directory, not a symbolic link or directory junction.");
        }
    }
}
