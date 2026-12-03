using BiliBiliLocalCacheManager.Playback.Contracts;
using BiliBiliLocalCacheManager.Playback.Infrastructure.Playback;
using BiliBiliLocalCacheManager.Playback.Models;
using BiliBiliLocalCacheManager.Playback.Services;

namespace BiliBiliLocalCacheManager.Playback.Tests;

public sealed class ArtifactStoreProtectionInjectionTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "blcm-store-inj-" + Guid.NewGuid().ToString("N"));

    [Fact]
    public async Task CacheExportService_UsesInjectedArtifactStoreForProtectionOnInitialAndReusedRuns()
    {
        Directory.CreateDirectory(_root);
        var source = Path.Combine(_root, "video.mp4");
        var artifact = Path.Combine(_root, "prepared.mp4");
        await File.WriteAllTextAsync(source, "source-bytes");
        var store = new SpyArtifactStore(_root, artifact);
        var processor = new CopyExportProcessor();
        var service = new CacheExportService(store, processor);
        var plan = CachePlaybackPlan.Playable(
            100, "Title", 1, "Part 1", "c_1", _root, "SingleFile",
            CachePlaybackMaterialKind.SingleFile, [source]);

        var first = await service.MaterializeAsync(plan, [], null, CancellationToken.None);
        var second = await service.MaterializeAsync(plan, [], null, CancellationToken.None);

        Assert.True(first.Succeeded);
        Assert.Equal(first.OutputPath, second.OutputPath);
        Assert.Equal(1, processor.PrepareCount);
        Assert.True(store.ProtectedPaths.Count >= 2);
        Assert.All(store.ProtectedPaths, path => Assert.Equal(artifact, path));
    }

    [Fact]
    public void PlaybackBatchLauncher_UsesInjectedArtifactStoreForProtectionAndPlaylistCreation()
    {
        Directory.CreateDirectory(_root);
        var first = Path.Combine(_root, "part1.mp4");
        var second = Path.Combine(_root, "part2.mp4");
        var playlist = Path.Combine(_root, "queue.m3u8");
        File.WriteAllText(first, "one");
        File.WriteAllText(second, "two");
        File.WriteAllText(playlist, "#EXTM3U");

        var store = new SpyArtifactStore(_root, playlist);
        var launcher = new CapturingLauncher();
        var batchLauncher = new PlaybackBatchLauncher(store, launcher);

        var result = batchLauncher.LaunchBatch([
            new PlaybackQueueItem(first, "Part 1", TimeSpan.FromSeconds(10)),
            new PlaybackQueueItem(second, "Part 2", TimeSpan.FromSeconds(20))
        ]);

        Assert.True(result.Succeeded);
        Assert.Equal([first, second], store.ProtectedPaths);
        Assert.Equal(2, store.PlaylistItemsCount);
        Assert.Equal(playlist, launcher.LaunchedPath);
    }

    public void Dispose()
    {
        try { if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true); }
        catch (IOException) { }
    }

    private sealed class SpyArtifactStore(string rootDirectory, string outputPath) : IPlaybackArtifactStore
    {
        public string RootDirectory { get; } = rootDirectory;
        public List<string> ProtectedPaths { get; } = [];
        public int PlaylistItemsCount { get; private set; }

        public PlaybackArtifactMaterialization GetOrCreate(
            CachePlaybackPlan plan, string extension, Action<string> producer, CancellationToken cancellationToken = default)
        {
            producer(outputPath);
            return new PlaybackArtifactMaterialization(outputPath, WasReused: false);
        }

        public PlaybackArtifactCacheStatistics GetStatistics() => new(RootDirectory, 0, 0);
        public PlaybackArtifactCleanupPreview PreviewCleanup(PlaybackArtifactCleanupOptions? options = null) => new(0, 0, 0);
        public PlaybackArtifactCleanupResult Cleanup(PlaybackArtifactCleanupOptions? options = null) => new(0, 0, 0, 0);
        public PlaybackArtifactCleanupResult Clear() => new(0, 0, 0, 0);

        public void ProtectUntilIfManaged(string path, DateTimeOffset until, CancellationToken cancellationToken = default)
        {
            ProtectedPaths.Add(path);
        }

        public string CreatePlaylist(IReadOnlyList<PlaybackQueueItem> items, DateTimeOffset until, CancellationToken cancellationToken = default)
        {
            PlaylistItemsCount = items.Count;
            return outputPath;
        }
    }

    private sealed class CopyExportProcessor : IExportMediaProcessor
    {
        public int PrepareCount { get; private set; }

        public Task ProcessAsync(
            CachePlaybackPlan plan, string outputPath, Action<string> requireAudioTranscode,
            IProgress<PlaybackPreparationProgress>? progress, CancellationToken cancellationToken)
        {
            PrepareCount++;
            File.WriteAllText(outputPath, "prepared-mp4");
            return Task.CompletedTask;
        }
    }

    private sealed class CapturingLauncher : IPlaybackLauncher
    {
        public string? LaunchedPath { get; private set; }

        public PlaybackLaunchResult Launch(PlaybackMaterializationResult materializationResult, PlaybackLaunchOptions? launchOptions = null)
        {
            LaunchedPath = materializationResult.OutputPath;
            return PlaybackLaunchResult.Success("Launched", "TestPlayer");
        }
    }
}
