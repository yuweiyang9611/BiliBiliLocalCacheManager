using System.Text.Json;
using BiliBiliLocalCacheManager.Core.Application.Models;
using BiliBiliLocalCacheManager.Core.Domain.Models;
using BiliBiliLocalCacheManager.Core.Infrastructure.Management;
using BiliBiliLocalCacheManager.Desktop.Host.Rpc;
using BiliBiliLocalCacheManager.Playback.Models;

namespace BiliBiliLocalCacheManager.Desktop.Host;

internal sealed partial class DesktopHostApplication
{
    private async Task<CacheIndex> ResolveIndexAsync(
        string requestId,
        string operation,
        string root,
        bool includeIncomplete,
        CancellationToken cancellationToken)
    {
        using (var build = await _indexSession.BeginBuildAsync(cancellationToken))
        {
            if (_indexSession.TryReuse(root, includeIncomplete) is { } current) return current;

            var progress = new InlineProgress<CacheScanProgress>(value =>
                ReportProgress(new HostProgressEvent(
                    requestId,
                    operation,
                    "indexing",
                    Current: value.ProcessedAvidDirectories,
                    Message: value.CurrentPath,
                    Details: new
                    {
                        value.ProcessedAvidDirectories,
                        value.ProcessedSegmentDirectories,
                        value.IncludedEntries
                    }, Phase: "scan")));
            var options = new CacheIndexBuildOptions
            {
                IncludeIncompleteEntries = includeIncomplete,
                RequireCanonicalAvidDirectory = true,
                CapturePartIdentities = _trashService is FileSystemCacheTrashService,
                MaximumCacheBytes = MaximumWireBytes
            };
            var report = await Task.Run(
                () => _indexBuilder.BuildIndexWithReport(
                    root,
                    options,
                    cancellationToken,
                    progress),
                cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            var completedAt = DateTimeOffset.UtcNow;
            var snapshot = CreateIndexSnapshot(report, root, cancellationToken,
                count => ReportPartCaptureProgress(requestId, operation, count));
            build.Publish(snapshot, includeIncomplete, completedAt);
            return snapshot.Index;
        }
    }

    private CachePageDto CreateCachePage(
        CurrentIndexSnapshot snapshot,
        IEnumerable<BiliVideoCache> caches,
        int offset,
        int pageSize,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ordered = caches as IReadOnlyCollection<BiliVideoCache> ?? caches.ToArray();
        var items = ordered
            .Skip(offset)
            .Take(pageSize)
            .Select(cache =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return snapshot.Summaries[cache.Avid];
            })
            .ToArray();
        return new CachePageDto(
            snapshot.IndexToken,
            offset,
            pageSize,
            ordered.Count,
            HasMore(offset, pageSize, ordered.Count),
            items);
    }

    private static CacheSummaryDto MapCacheSummary(BiliVideoCache cache)
    {
        var avid = cache.Avid.ToString(System.Globalization.CultureInfo.InvariantCulture);
        var lastUpdated = GetLastUpdatedUtc(cache);
        return new CacheSummaryDto(
            avid,
            avid,
            BoundWireString(cache.Title),
            BoundWireString(cache.Bvid),
            BoundWireString(cache.OwnerName),
            cache.TotalDuration.TotalSeconds,
            cache.Segments.Count,
            cache.TotalSize,
            cache.IsAllCompleted,
            lastUpdated == DateTimeOffset.MinValue ? null : lastUpdated,
            cache.Segments.Select(segment => segment.PageIndex).Distinct().Count());
    }

    private SegmentDto MapSegment(BiliSegment segment)
    {
        CachePlaybackPlan? plan = null;
        try
        {
            plan = _playbackService.CreatePlan(segment);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException ||
                                           exception.GetType() == typeof(InvalidOperationException) ||
                                           exception.GetType() == typeof(ArgumentException))
        {
            _eventRecorder.Record("Playback", "Warning", $"Cannot inspect playback plan for av{segment.Avid} P{segment.PageIndex}: {exception.Message}", exception);
        }

        var segmentKey = Path.GetFileName(
            Path.TrimEndingDirectorySeparator(segment.SegmentDirectory));
        return new SegmentDto(
            BoundWireString($"{segment.Avid}:{segment.PageIndex}:{segmentKey}"),
            BoundWireString(segmentKey),
            segment.PageIndex,
            BoundWireString(segment.PartName),
            BoundWireString(plan?.StructureKind ?? "Unknown"),
            BoundWireString(plan?.MaterialKind.ToString() ?? "Unavailable"),
            segment.TotalBytes,
            segment.TotalDuration.TotalSeconds,
            plan?.IsPlayable == true,
            BoundWireString(segment.SegmentDirectory));
    }

    private static PaginationRequest ParsePagination(JsonElement parameters)
    {
        var offset = parameters.OptionalInt32("offset") ?? 0;
        var pageSize = parameters.OptionalInt32("pageSize") ?? DefaultPageSize;
        if (offset < 0)
        {
            throw new RpcException("invalid_params", "offset must be a non-negative integer.");
        }

        if (pageSize is < 1 or > MaximumPageSize)
        {
            throw new RpcException(
                "invalid_params",
                $"pageSize must be between 1 and {MaximumPageSize}.");
        }

        return new PaginationRequest(offset, pageSize);
    }

    private static string RequireIndexToken(JsonElement parameters)
    {
        var indexToken = parameters.RequireString("indexToken");
        if (indexToken.Length > MaximumIndexTokenLength)
        {
            throw new RpcException(
                "invalid_params",
                $"indexToken may not exceed {MaximumIndexTokenLength} characters.");
        }

        return indexToken;
    }

    private CurrentIndexSnapshot CreateIndexSnapshot(
        CacheIndexBuildResult report,
        string root,
        CancellationToken cancellationToken,
        Action<int> partCaptureProgress,
        CurrentIndexSnapshot? previous = null,
        IReadOnlySet<long>? changedAvids = null,
        int maximumIssues = 100,
        IReadOnlyDictionary<BiliSegment, CacheScanPartIdentity>? scannedParts = null)
    {
        var orderedIndex = new CacheIndex(report.Index.VideoCaches.OrderByDescending(GetLastUpdatedUtc).ThenBy(cache => cache.Avid));
        scannedParts ??= report.PartIdentities;
        // The snapshot reports identity issues for its published selections, including ambiguous and legacy targets.
        var issues = scannedParts is null ? report.Issues : report.Issues.Where(issue => issue.Kind != CacheScanIssueKind.PartIdentityUnavailable);
        var snapshot = new CurrentIndexSnapshot(orderedIndex, Guid.NewGuid().ToString("N"), root, issues, maximumIssues);
        snapshot.CaptureTrashPartTargets(_trashService, cancellationToken, partCaptureProgress, previous, changedAvids,
            scannedParts);
        return snapshot;
    }

    private static RpcException StaleIndexException() => new(
        "stale_index",
        "The cache index token is missing or no longer current. Run scan again.");

    private static bool HasMore(int offset, int pageSize, int totalItems) =>
        offset < totalItems && pageSize < totalItems - offset;

    private static string BoundWireString(string? value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return string.Empty;
        }

        if (value.Length <= MaximumWireTextLength)
        {
            return value;
        }

        var length = MaximumWireTextLength;
        if (char.IsHighSurrogate(value[length - 1]))
        {
            length--;
        }

        return value[..length];
    }
}
