using BiliBiliLocalCacheManager.Playback.Models;

namespace BiliBiliLocalCacheManager.Playback.Contracts;

/// <summary>
/// 管理播放过程中生成的媒体产物，负责复用、原子写入和受控清理。
/// </summary>
public interface IPlaybackArtifactStore
{
    string RootDirectory { get; }

    Task<PlaybackArtifactMaterialization> GetOrCreateAsync(CachePlaybackPlan plan, string extension,
        Func<string, Task> producer, CancellationToken cancellationToken = default,
        Action<string, double?>? reportProgress = null) => Task.Run(() => GetOrCreate(plan, extension,
            path => producer(path).GetAwaiter().GetResult(), cancellationToken, reportProgress), cancellationToken);

    PlaybackArtifactMaterialization GetOrCreate(
        CachePlaybackPlan plan,
        string extension,
        Action<string> producer,
        CancellationToken cancellationToken = default);

    PlaybackArtifactMaterialization GetOrCreate(
        CachePlaybackPlan plan,
        string extension,
        Action<string> producer,
        CancellationToken cancellationToken,
        Action<string, double?>? reportProgress)
    {
        return GetOrCreate(plan, extension, producer, cancellationToken);
    }

    PlaybackArtifactCacheStatistics GetStatistics();

    PlaybackArtifactCacheStatistics GetStatistics(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return GetStatistics();
    }

    PlaybackArtifactCleanupPreview PreviewCleanup(PlaybackArtifactCleanupOptions? options = null);

    PlaybackArtifactCleanupResult Cleanup(PlaybackArtifactCleanupOptions? options = null);

    PlaybackArtifactCleanupResult Clear();

    void ProtectUntilIfManaged(string path, DateTimeOffset until, CancellationToken cancellationToken = default);

    string CreatePlaylist(IReadOnlyList<PlaybackQueueItem> items, DateTimeOffset until, CancellationToken cancellationToken = default);
}
