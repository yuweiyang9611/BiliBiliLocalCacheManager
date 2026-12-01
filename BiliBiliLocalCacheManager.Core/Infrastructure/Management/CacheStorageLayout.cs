using System.Text.RegularExpressions;

namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

public static partial class CacheStorageLayout
{
    public const string TrashDirectoryName = ".BiliBiliLocalCacheManager-Trash";
    public const string ExportBatchDirectoryName = "cache-export";

    private const string NumberedExportBatch = ExportBatchDirectoryName + @"(?: \([0-9]+\))?";

    [GeneratedRegex(@"^(?:" + NumberedExportBatch + @"|\." + NumberedExportBatch + @"\.[0-9a-f]{32}\.staging)\z")]
    private static partial Regex ExportBatchNamePattern();

    public static bool IsExportBatchDirectoryName(string name) => ExportBatchNamePattern().IsMatch(name);

    public static string GetTrashDirectory(string rootDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(rootDirectory);
        return Path.Combine(Path.GetFullPath(rootDirectory), TrashDirectoryName);
    }
}
