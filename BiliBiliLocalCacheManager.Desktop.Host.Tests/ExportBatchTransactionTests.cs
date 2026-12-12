using BiliBiliLocalCacheManager.Desktop.Host.Services;
using BiliBiliLocalCacheManager.Playback.Infrastructure.Playback;
using BiliBiliLocalCacheManager.Playback.Models;
using BiliBiliLocalCacheManager.Playback.Services;

namespace BiliBiliLocalCacheManager.Desktop.Host.Tests;

public sealed partial class DesktopHostContractTests
{
    [Fact]
    public void ExportBatch_DisposeRollsBackAnAbandonedStagingDirectoryOnly()
    {
        using var workspace = new HostTestWorkspace();
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var existing = Directory.CreateDirectory(Path.Combine(destination, "cache-export")).FullName;
        using (var batch = new ExportBatchTransaction(destination, 1))
        {
            batch.Begin(path => File.WriteAllText(Path.Combine(path, "unfinished.mp4"), "incomplete"));
            Assert.Equal(2, Directory.GetDirectories(destination).Length);
        }
        Assert.Equal(existing, Assert.Single(Directory.EnumerateFileSystemEntries(destination)));
    }

    [Fact]
    public async Task ExportBatch_IncompleteBatchCannotBePublished()
    {
        using var workspace = new HostTestWorkspace();
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var store = new PlaybackArtifactStore(workspace.TranscodeRoot);
        await using var protection = new PlaybackPreparationProtection(store);
        using var batch = new ExportBatchTransaction(destination, 1);
        batch.Begin();
        await Assert.ThrowsAsync<InvalidOperationException>(() => batch.PublishAsync(
            new CacheExportService(store), protection, CancellationToken.None, _ => new Progress<PlaybackPreparationProgress>()));
        Assert.Null(batch.Rollback());
        Assert.Null(batch.Rollback());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }
}
