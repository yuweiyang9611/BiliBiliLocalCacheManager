namespace BiliBiliLocalCacheManager.Desktop.Host;

/// <summary>
/// Host 对外声明并实际执行的平台能力判定，保证“声明”与“拦截”使用同一条件。
/// </summary>
internal static class HostPlatformCapabilities
{
    /// <summary>
    /// 永久清空回收站仅在 Windows 上启用；Unix 上的物理目录安全检查尚未实现。
    /// </summary>
    public static bool TrashPurgeSupported => OperatingSystem.IsWindows();
}
