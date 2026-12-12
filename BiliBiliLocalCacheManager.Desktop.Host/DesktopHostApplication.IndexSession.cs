using System.Text.Json;
using BiliBiliLocalCacheManager.Core.Application.Models;
using BiliBiliLocalCacheManager.Desktop.Host.Services;

namespace BiliBiliLocalCacheManager.Desktop.Host;

internal sealed partial class DesktopHostApplication
{
    // Builds are serialized, but settings and committed disk mutations may invalidate a
    // running or queued build. Expensive scanning and mapping happen outside the state lock.
    private sealed class IndexSession(SettingsStore settingsStore, Action<string, bool> persistScanSettings)
    {
        private readonly object _sync = new();
        private readonly SemaphoreSlim _buildGate = new(1, 1);
        private long _generation;
        private PublishedIndex? _current;
        private MutationRefresh? _pendingRefresh;

        private sealed record PublishedIndex(CurrentIndexSnapshot Snapshot, bool IncludeIncomplete,
            DateTimeOffset CompletedAtUtc, int? CompleteSegmentCount);

        public string? Root
        {
            get { lock (_sync) return _current?.Snapshot.Root; }
        }

        public object GetDiagnostics()
        {
            lock (_sync)
            {
                return new
                {
                    rootConfigured = _current is not null,
                    includeIncomplete = _current?.IncludeIncomplete,
                    cacheCount = _current?.Snapshot.Index.VideoCaches.Count ?? 0,
                    lastScanCompletedAtUtc = _current?.CompletedAtUtc
                };
            }
        }

        public DesktopSettings UpdateSettings(JsonElement patch)
        {
            lock (_sync)
            {
                var before = settingsStore.GetState().Settings;
                var after = settingsStore.Update(patch).Settings;
                var changed = before.IncludeIncomplete != after.IncludeIncomplete ||
                              !PathsEqual(before.RootPath, after.RootPath);
                // A non-remembered directory remains usable for this session after validation.
                var matches = _current is not null && _current.IncludeIncomplete == after.IncludeIncomplete &&
                              (!after.RememberRootPath || PathsEqual(_current.Snapshot.Root, after.RootPath));
                if (changed && !matches) Invalidate();
                return after;
            }
        }

        public CurrentIndexSnapshot Resolve(string token, string? root = null, bool? includeIncomplete = null)
        {
            lock (_sync)
            {
                if (_current is null || _current.Snapshot.IndexToken != token ||
                    (root is not null && !PathsEqual(_current.Snapshot.Root, root)) ||
                    (includeIncomplete.HasValue && _current.IncludeIncomplete != includeIncomplete))
                    throw StaleIndexException();
                return _current.Snapshot;
            }
        }

        public void EnsureCurrent(CurrentIndexSnapshot snapshot)
        {
            lock (_sync)
            {
                if (!ReferenceEquals(_current?.Snapshot, snapshot)) throw StaleIndexException();
            }
        }

        public CacheIndex? TryReuse(string root, bool includeIncomplete)
        {
            lock (_sync)
            {
                return _current is not null && _current.IncludeIncomplete == includeIncomplete &&
                       PathsEqual(_current.Snapshot.Root, root) ? _current.Snapshot.Index : null;
            }
        }

        public async Task<Build> BeginBuildAsync(CancellationToken cancellationToken)
        {
            long generation;
            lock (_sync) generation = _generation;
            await _buildGate.WaitAsync(cancellationToken);
            lock (_sync)
            {
                if (generation == _generation) return new Build(this, generation, cancellationToken);
                _buildGate.Release();
                throw StaleIndexException();
            }
        }

        public sealed class Build(IndexSession session, long generation, CancellationToken cancellationToken) : IDisposable
        {
            public void Publish(CurrentIndexSnapshot snapshot, bool includeIncomplete, DateTimeOffset completedAtUtc,
                CacheIndexBuildResult? report = null, bool persistSettings = false)
            {
                lock (session._sync)
                {
                    if (session._generation != generation) throw StaleIndexException();
                    // Cancellation may interrupt construction, but must not hide a committed token.
                    cancellationToken.ThrowIfCancellationRequested();
                    session.Publish(snapshot, includeIncomplete, completedAtUtc, report, persistSettings);
                }
            }

            public void Dispose() => session._buildGate.Release();
        }

        private void Publish(CurrentIndexSnapshot snapshot, bool includeIncomplete, DateTimeOffset completedAtUtc,
            CacheIndexBuildResult? report, bool persistSettings)
        {
            // Reuse only a complete, warning-free explicit scan. Media-only builds lack a report.
            int? completeSegmentCount = report is { IssuesCollected: true, HasWarnings: false } &&
                snapshot.PartIdentityIssueCount == 0 && report.ScannedAvidDirectories == snapshot.Index.VideoCaches.Count &&
                report.ScannedSegmentDirectories == report.IncludedEntries ? report.ScannedSegmentDirectories : null;
            _current?.Snapshot.Invalidate();
            _current = new PublishedIndex(snapshot, includeIncomplete, completedAtUtc, completeSegmentCount);
            _pendingRefresh = null;
            if (persistSettings) persistScanSettings(snapshot.Root, includeIncomplete);
        }

        private void Invalidate()
        {
            _generation++;
            _current?.Snapshot.Invalidate();
            _current = null;
            _pendingRefresh = null;
        }

        public void InvalidateAfterMutation(string root, long avid)
        {
            lock (_sync)
            {
                var refresh = _pendingRefresh;
                if (_current?.CompleteSegmentCount is { } segments)
                    refresh = new MutationRefresh(_current.Snapshot, segments, _current.IncludeIncomplete, []);
                Invalidate();
                if (refresh is not null && PathsEqual(refresh.Snapshot.Root, root))
                {
                    refresh.Avids.Add(avid);
                    _pendingRefresh = refresh;
                }
            }
        }

        public MutationRefresh? GetMutationRefresh(string root, bool includeIncomplete)
        {
            lock (_sync)
            {
                var refresh = _pendingRefresh;
                if (refresh is null || refresh.IncludeIncomplete != includeIncomplete ||
                    !PathsEqual(refresh.Snapshot.Root, root)) return null;
                // Further mutations can add IDs while the builder enumerates its private copy.
                return refresh with { Avids = new HashSet<long>(refresh.Avids) };
            }
        }
    }
}
