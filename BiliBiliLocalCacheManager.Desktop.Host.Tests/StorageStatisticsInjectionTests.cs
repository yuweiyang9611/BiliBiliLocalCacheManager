using System.Text.Json;
using BiliBiliLocalCacheManager.Core.Application.Contracts;
using BiliBiliLocalCacheManager.Core.Application.Models;
using BiliBiliLocalCacheManager.Core.Domain.Models;

namespace BiliBiliLocalCacheManager.Desktop.Host.Tests;

public sealed partial class DesktopHostContractTests
{
    [Fact]
    public async Task StorageGet_UsesInjectedStatisticsServicesWithPerRequestActivity()
    {
        using var workspace = new HostTestWorkspace();
        var storageStatistics = new FixedStorageStatisticsService();
        var trash = new FixedTrashStatisticsService();
        var application = new DesktopHostApplication(
            trashService: trash,
            ffmpegPrewarmService: workspace.FfmpegPrewarm,
            storageStatisticsService: storageStatistics);
        var measuringEvents = 0;
        application.ProgressReported += (_, progress) =>
        {
            if (progress is { Operation: "storage.get", Stage: "measuring" }) Interlocked.Increment(ref measuringEvents);
        };

        var storage = await DispatchAsync(application, "storage.get",
            JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot }));

        Assert.Equal(1, storageStatistics.Calls);
        Assert.Equal(1, trash.Calls);
        Assert.True(storageStatistics.ReceivedActivity);
        Assert.True(trash.ReceivedActivity);
        Assert.True(Volatile.Read(ref measuringEvents) > 0);
        var originalCache = storage.GetProperty("originalCache");
        Assert.Equal(7_340_033L, originalCache.GetProperty("bytes").GetInt64());
        Assert.Equal(37, originalCache.GetProperty("itemCount").GetInt32());
        var trashResult = storage.GetProperty("trash");
        Assert.Equal(1_048_583L, trashResult.GetProperty("bytes").GetInt64());
        Assert.Equal(11, trashResult.GetProperty("itemCount").GetInt32());
        Assert.Equal(FixedTrashStatisticsService.TrashDirectory, trashResult.GetProperty("path").GetString());
        Assert.Equal(
            7_340_033L + 1_048_583L + storage.GetProperty("transcodeCache").GetProperty("bytes").GetInt64(),
            storage.GetProperty("totalBytes").GetInt64());
        Assert.False(storage.TryGetProperty("measurementWarning", out var warning) && warning.ValueKind == JsonValueKind.String);
    }

    private sealed class FixedStorageStatisticsService : ICacheStorageStatisticsService
    {
        public int Calls { get; private set; }
        public bool ReceivedActivity { get; private set; }

        public CacheStorageStatistics GetStatistics(string rootDirectory, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("The host must pass its per-request activity callback.");

        public CacheStorageStatistics GetStatistics(string rootDirectory, CancellationToken cancellationToken, Action? activity)
        {
            Calls++;
            ReceivedActivity = activity is not null;
            activity?.Invoke();
            return new CacheStorageStatistics(rootDirectory, 37, 41, 7_340_033, 0, 0, null);
        }
    }

    private sealed class FixedTrashStatisticsService : ICacheTrashService
    {
        public const string TrashDirectory = "injected-trash-directory";
        public int Calls { get; private set; }
        public bool ReceivedActivity { get; private set; }

        public CacheTrashStatistics GetStatistics(string rootDirectory, CancellationToken cancellationToken = default) =>
            throw new InvalidOperationException("The host must pass its per-request activity callback.");

        public CacheTrashStatistics GetStatistics(string rootDirectory, CancellationToken cancellationToken, Action? activity)
        {
            Calls++;
            ReceivedActivity = activity is not null;
            activity?.Invoke();
            return new CacheTrashStatistics(TrashDirectory, 11, 13, 1_048_583, 0, 0, null);
        }

        public string GetTrashDirectory(string rootDirectory) => throw new NotSupportedException();
        public CacheTrashOperationResult MoveToTrash(string rootDirectory, long avid) => throw new NotSupportedException();
        public CacheTrashOperationResult Restore(string rootDirectory, long avid, string trashPath) => throw new NotSupportedException();
        public IReadOnlyList<CacheTrashEntry> ListEntries(string rootDirectory, CancellationToken cancellationToken = default) =>
            throw new NotSupportedException();
        public CacheTrashPurgeResult Purge(
            string rootDirectory,
            bool includeUntrustedLegacyEntries = false,
            IReadOnlyCollection<string>? expectedEntryIds = null) => throw new NotSupportedException();
    }
}
