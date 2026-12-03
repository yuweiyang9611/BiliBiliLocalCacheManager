using BiliBiliLocalCacheManager.Core.Application.Models;

namespace BiliBiliLocalCacheManager.Core.Application.Contracts;

public interface ICacheStorageStatisticsService
{
    CacheStorageStatistics GetStatistics(
        string rootDirectory,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// 统计原始缓存占用，并在访问磁盘条目时调用 <paramref name="activity"/>，用于按请求汇报进度与响应取消。
    /// 默认实现忽略该回调，转发到不带回调的重载。
    /// </summary>
    CacheStorageStatistics GetStatistics(
        string rootDirectory,
        CancellationToken cancellationToken,
        Action? activity)
        => GetStatistics(rootDirectory, cancellationToken);
}
