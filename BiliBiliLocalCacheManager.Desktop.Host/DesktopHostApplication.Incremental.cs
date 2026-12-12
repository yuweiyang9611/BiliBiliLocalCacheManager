using BiliBiliLocalCacheManager.Core.Application.Models;

namespace BiliBiliLocalCacheManager.Desktop.Host;

internal sealed partial class DesktopHostApplication
{
    private sealed record MutationRefresh(CurrentIndexSnapshot Snapshot, int SegmentDirectories,
        bool IncludeIncomplete, HashSet<long> Avids)
    {
        public CacheIndexBuildResult Merge(CacheIndexBuildResult changed)
        {
            var videos = Snapshot.Index.VideoCaches;
            var retained = videos.Where(cache => !Avids.Contains(cache.Avid)).ToArray();
            var removedSegments = videos.Where(cache => Avids.Contains(cache.Avid)).Sum(cache => cache.Segments.Count);
            return new(new CacheIndex(retained.Concat(changed.Index.VideoCaches)),
                retained.Length + changed.ScannedAvidDirectories,
                SegmentDirectories - removedSegments + changed.ScannedSegmentDirectories,
                retained.Sum(cache => cache.Segments.Count) + changed.IncludedEntries,
                changed.SkippedIncompleteEntries, changed.InvalidEntries, changed.InaccessibleDirectories, changed.Issues)
            {
                UnavailablePartIdentities = changed.UnavailablePartIdentities
            };
        }
    }
}
