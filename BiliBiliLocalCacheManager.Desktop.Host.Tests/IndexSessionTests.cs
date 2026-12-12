using System.Text.Json;
using BiliBiliLocalCacheManager.Desktop.Host.Rpc;

namespace BiliBiliLocalCacheManager.Desktop.Host.Tests;

public sealed partial class DesktopHostContractTests
{
    [Fact]
    public async Task IndexSession_InvalidatesQueuedBuildAndReleasesGateForNewGeneration()
    {
        using var workspace = new HostTestWorkspace();
        using var builder = new BlockingIndexBuilder();
        var app = new DesktopHostApplication(indexBuilder: builder);
        var parameters = JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, includeIncomplete = false });
        var running = DispatchAsync(app, "scan", parameters);
        await WaitForScanToStartAsync(builder, running);
        var queued = DispatchAsync(app, "scan", parameters);
        await DispatchAsync(app, "settings.update", """{"includeIncomplete":true}""");
        builder.Release.Set();

        foreach (var scan in new[] { running, queued })
        {
            var error = await Assert.ThrowsAsync<RpcException>(() => scan.WaitAsync(ScanWaitTimeout));
            Assert.Equal("stale_index", error.Code);
        }
        Assert.Equal(1, builder.BuildCalls);
        var fresh = await RefreshDispatchAsync(app, "scan", new { rootPath = workspace.CacheRoot }).WaitAsync(ScanWaitTimeout);
        Assert.True(fresh.GetProperty("includeIncomplete").GetBoolean());
        Assert.Equal(2, builder.BuildCalls);
    }

    [Fact]
    public async Task IndexSession_AccumulatesEveryCommittedMutationForTheNextRefresh()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "first");
        workspace.CreateCache(202, "second");
        workspace.CreateCache(303, "retained");
        var app = workspace.CreateApplication();
        var rootPath = workspace.CacheRoot;
        var first = await RefreshDispatchAsync(app, "scan", new { rootPath });
        var moved = await RefreshDispatchAsync(app, "trash.move", new
        {
            rootPath,
            indexToken = first.GetProperty("indexToken").GetString(),
            targets = new[] { new { avid = "101" }, new { avid = "202" } }
        });
        Assert.Equal(2, moved.GetProperty("moved").GetArrayLength());

        workspace.CreateCache(303, "external change");
        var refreshed = await RefreshDispatchAsync(app, "scan", new { rootPath, incremental = true });
        Assert.Equal("retained", Assert.Single(refreshed.GetProperty("items").EnumerateArray()).GetProperty("title").GetString());
        Assert.Equal(1, refreshed.GetProperty("scannedAvidDirectories").GetInt32());
        Assert.Equal(1, refreshed.GetProperty("scannedSegmentDirectories").GetInt32());
    }
}
