using System.Globalization;
using System.Text.Json;
using BiliBiliLocalCacheManager.Core.Application.Models;

namespace BiliBiliLocalCacheManager.Core.Infrastructure.Management;

public sealed partial class FileSystemCacheTrashService
{
    public CacheTrashPurgeResult Purge(
        string rootDirectory,
        bool includeUntrustedLegacyEntries = false,
        IReadOnlyCollection<string>? expectedEntryIds = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(rootDirectory);
        var expectedSnapshot = expectedEntryIds?.ToArray();
        var root = Path.GetFullPath(rootDirectory);
        using var transaction = EnterMutationTransaction(root, CacheTrashMutationOperation.Purge);
        ValidateRoot(root);
        var trashRoot = CacheStorageLayout.GetTrashDirectory(root);
        EnsureDirectChild(root, trashRoot);
        if (!Directory.Exists(trashRoot))
        {
            EnsureExpectedPurgeSnapshotMatches(
                trashRoot,
                expectedSnapshot,
                Array.Empty<string>());
            return new CacheTrashPurgeResult(0, 0, 0, 0, null);
        }

        if (!OperatingSystem.IsWindows())
        {
            return new CacheTrashPurgeResult(
                0,
                0,
                1,
                0,
                "当前 Linux 版本已禁用永久清空回收站：尚未实现与 Windows 物理目录句柄同等级的防符号链接竞态保护。请先还原需要保留的条目，再使用发行版文件管理器自行处理回收站目录。");
        }

        using var trashRootLease = OpenPhysicalDirectoryLease(
            trashRoot,
            "The application trash directory",
            allowDelete: true);
        var deletedCount = 0;
        var failedCount = 0;
        var skippedCount = 0;
        var partiallyDeletedCount = 0;
        var pendingPurgeCount = 0;
        var freedBytes = 0L;
        string? firstError = null;
        var protectedJournalEntryIds = new HashSet<Guid>();
        var nonRestorableTrashPaths = new List<string>();

        IEnumerable<string> candidates = Directory.EnumerateFileSystemEntries(trashRoot);
        if (expectedSnapshot is not null)
        {
            var confirmed = CaptureManagedPurgeEntrySnapshot(candidates, out skippedCount);
            EnsureExpectedPurgeSnapshotMatches(trashRoot, expectedSnapshot, confirmed);
            foreach (var path in confirmed)
                ValidateConfirmedPurgeEntry(trashRoot, path, includeUntrustedLegacyEntries);
            candidates = confirmed;
        }

        foreach (var path in candidates)
        {
            var name = Path.GetFileName(Path.TrimEndingDirectorySeparator(path));
            if (TryParsePurgeJournalFileName(name, out _))
            {
                continue;
            }

            if (!TryParseManagedTrashEntryName(name, out var entryIdentity))
            {
                skippedCount++;
                continue;
            }

            var progress = new PurgeDeletionProgress();
            var originalPath = Path.Combine(
                root,
                entryIdentity.Avid.ToString(CultureInfo.InvariantCulture));
            try
            {
                EnsureDirectChild(trashRoot, path);
                var attributes = File.GetAttributes(path);
                if (!attributes.HasFlag(FileAttributes.Directory) ||
                    attributes.HasFlag(FileAttributes.ReparsePoint))
                {
                    skippedCount++;
                    continue;
                }
                protectedJournalEntryIds.Add(entryIdentity.EntryId);
                var journalState = ReadPurgeJournalState(trashRoot, path);
                if (journalState is not null)
                {
                    progress.MarkPurgeStarted();
                    DeleteManagedTrashEntry(
                        trashRoot,
                        path,
                        entryIdentity.Avid,
                        originalPath,
                        progress);
                    deletedCount++;
                    nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                    freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                        freedBytes,
                        progress.FreedBytes);
                    continue;
                }

                if (TryFinalizeEmptyVersionedTrashEntry(
                        trashRoot,
                        path,
                        entryIdentity,
                        progress))
                {
                    progress.SetInitialBytesIfUnset(0);
                    progress.CompleteDeletion();
                    deletedCount++;
                    nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                    continue;
                }

                if (HasPurgeMarker(path))
                {
                    progress.MarkPurgeStarted();
                }

                EnsureTrashIdentity(
                    path,
                    entryIdentity.Avid,
                    originalPath,
                    allowPendingPurge: true);
                EnsurePhysicalDirectory(path, "The managed trash entry");
                EnsureTrashIdentity(
                    path,
                    entryIdentity.Avid,
                    originalPath,
                    allowPendingPurge: true);
                DeleteManagedTrashEntry(
                    trashRoot,
                    path,
                    entryIdentity.Avid,
                    originalPath,
                    progress);
                deletedCount++;
                nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                    freedBytes,
                    progress.FreedBytes);
            }
            catch (UntrustedTrashEntryException) when (
                !includeUntrustedLegacyEntries || entryIdentity.SchemaVersion != 0)
            {
                skippedCount++;
            }
            catch (UntrustedTrashEntryException)
            {
                try
                {
                    using (var legacyEntryLease = OpenPhysicalDirectoryLease(
                               path,
                               "The untrusted legacy trash entry",
                               allowDelete: true))
                    {
                        var inspection = InspectDirectoryTree(path, CancellationToken.None);
                        progress.SetInitialBytesIfUnset(inspection.TotalBytes);
                        var deletedAt = new DateTimeOffset(
                            DateTime.SpecifyKind(entryIdentity.DeletedAtUtc, DateTimeKind.Utc));
                        var legacyMetadataJson = JsonSerializer.Serialize(
                            new LegacyTrashMetadata(
                                entryIdentity.Avid,
                                originalPath,
                                deletedAt),
                            MetadataSerializerOptions);
                        WriteRawMetadataAtomically(path, legacyMetadataJson);
                        EnsureTrashIdentity(
                            path,
                            entryIdentity.Avid,
                            originalPath,
                            allowPendingPurge: true);
                    }
                    DeleteManagedTrashEntry(
                        trashRoot,
                        path,
                        entryIdentity.Avid,
                        originalPath,
                        progress);
                    deletedCount++;
                    nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                    freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                        freedBytes,
                        progress.FreedBytes);
                }
                catch (Exception ex) when (IsPurgeFailure(ex))
                {
                    failedCount++;
                    ReconcilePurgeProgress(
                        trashRoot,
                        path,
                        entryIdentity.EntryId,
                        progress);
                    freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                        freedBytes,
                        progress.FreedBytes);
                    if (progress.MutationCount > 0)
                    {
                        partiallyDeletedCount++;
                    }

                    if (progress.PurgeStarted)
                    {
                        pendingPurgeCount++;
                        nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                    }

                    firstError ??= ex.Message;
                }
            }
            catch (Exception ex) when (IsPurgeFailure(ex))
            {
                failedCount++;
                ReconcilePurgeProgress(
                    trashRoot,
                    path,
                    entryIdentity.EntryId,
                    progress);
                freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                    freedBytes,
                    progress.FreedBytes);
                if (progress.MutationCount > 0)
                {
                    partiallyDeletedCount++;
                }

                if (progress.PurgeStarted)
                {
                    pendingPurgeCount++;
                    nonRestorableTrashPaths.Add(Path.GetFullPath(path));
                }

                firstError ??= ex.Message;
            }
        }
        var journalCleanup = CleanupOrphanPurgeJournals(
            trashRoot,
            protectedJournalEntryIds);
        failedCount = FileSystemCacheStorageStatisticsService.SaturatingAdd(
            failedCount,
            journalCleanup.FailedCount);
        freedBytes = FileSystemCacheStorageStatisticsService.SaturatingAdd(
            freedBytes,
            journalCleanup.FreedBytes);
        firstError ??= journalCleanup.FirstError;

        return new CacheTrashPurgeResult(
            deletedCount,
            freedBytes,
            failedCount,
            skippedCount,
            firstError,
            partiallyDeletedCount,
            pendingPurgeCount,
            nonRestorableTrashPaths.ToArray());
    }

    private static IReadOnlyCollection<string> CaptureManagedPurgeEntrySnapshot(
        IEnumerable<string> candidates, out int skippedCount)
    {
        var paths = new List<string>();
        skippedCount = 0;
        foreach (var path in candidates)
        {
            var name = Path.GetFileName(Path.TrimEndingDirectorySeparator(path));
            if (!TryParseManagedTrashEntryName(name, out _))
            {
                if (!TryParsePurgeJournalFileName(name, out _)) skippedCount++;
                continue;
            }

            try
            {
                var attributes = File.GetAttributes(path);
                if (!attributes.HasFlag(FileAttributes.Directory) ||
                    attributes.HasFlag(FileAttributes.ReparsePoint))
                {
                    skippedCount++;
                    continue;
                }
            }
            catch (Exception ex) when (IsPurgeFailure(ex))
            {
                // ListEntries also reports an inaccessible managed directory as a blocked
                // entry. Keep it in the snapshot so permanent deletion fails closed.
            }

            paths.Add(Path.GetFullPath(path));
        }

        return paths;
    }

    private static void ValidateConfirmedPurgeEntry(string trashRoot, string path, bool includeUntrustedLegacyEntries)
    {
        try
        {
            if (!TryParseManagedTrashEntryName(Path.GetFileName(path), out var identity))
                throw new InvalidDataException("无法识别回收站条目。");
            using var lease = OpenPhysicalDirectoryLease(path, "The confirmed trash entry", allowDelete: true);
            var journal = ReadPurgeJournalState(trashRoot, path);
            if (journal is not null)
            {
                EnsurePurgeJournalMatchesPhysicalEntry(journal.Journal, lease, "The confirmed trash entry");
                EnsurePurgeJournalMatchesInternalState(path, journal.Journal);
            }
            else
            {
                _ = GetPhysicalDirectoryIdentity(lease, "The confirmed trash entry");
                if (IsEmptyVersionedTrashEntry(path, identity)) return;
                var marker = ReadPurgeMarker(path, identity);
                try { ValidateTrashIdentityMetadata(path, identity, marker, allowPendingPurge: true); }
                catch (UntrustedTrashEntryException) when (includeUntrustedLegacyEntries && identity.SchemaVersion == 0)
                {
                    // The caller explicitly permits adopting this legacy entry during deletion.
                }
            }
            InspectDirectoryTree(path, CancellationToken.None);
        }
        catch (Exception ex) when (IsPurgeFailure(ex) || ex is JsonException)
        {
            throw new InvalidDataException($"回收站整批校验失败，尚未开始永久清理。{Path.GetFileName(path)}：{ex.Message}", ex);
        }
    }

    private static void EnsureExpectedPurgeSnapshotMatches(
        string trashRoot,
        IReadOnlyCollection<string>? expectedEntryIds,
        IReadOnlyCollection<string> actualEntryIds)
    {
        if (expectedEntryIds is null)
        {
            return;
        }

        var comparer = OperatingSystem.IsWindows()
            ? StringComparer.OrdinalIgnoreCase
            : StringComparer.Ordinal;
        var expected = new HashSet<string>(comparer);
        var expectedIsValid = true;
        foreach (var entryId in expectedEntryIds)
        {
            if (string.IsNullOrWhiteSpace(entryId))
            {
                expectedIsValid = false;
                continue;
            }

            try
            {
                var normalizedEntryId = Path.GetFullPath(entryId);
                EnsureDirectChild(trashRoot, normalizedEntryId);
                expected.Add(normalizedEntryId);
            }
            catch (Exception ex) when (
                ex is ArgumentException or
                    InvalidOperationException or
                    NotSupportedException or
                    PathTooLongException)
            {
                expectedIsValid = false;
            }
        }

        var actual = actualEntryIds.ToHashSet(comparer);
        if (!expectedIsValid || !expected.SetEquals(actual))
        {
            throw new CacheTrashSnapshotMismatchException(
                expectedEntryIds.Count,
                actual.Count);
        }
    }

    private static bool TryParseManagedTrashEntryName(
        string name,
        out TrashEntryNameIdentity identity)
    {
        var parts = name.Split('_');
        var isPartEntry = parts.Length == 5 && parts[0] == "v2";
        var schemaVersion = 0;
        var valueOffset = 0;
        if ((parts.Length == 4 || isPartEntry) &&
            parts[0].Length > 1 &&
            parts[0][0] == 'v' &&
            int.TryParse(
                parts[0].AsSpan(1),
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var parsedVersion) &&
            parsedVersion > 0)
        {
            schemaVersion = parsedVersion;
            valueOffset = 1;
        }
        else if (parts.Length != 3)
        {
            identity = default!;
            return false;
        }

        if (!long.TryParse(
                parts[valueOffset],
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var avid) ||
            avid <= 0 ||
            !DateTime.TryParseExact(
                parts[valueOffset + 1],
                TrashEntryTimestampFormat,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var deletedAtUtc) ||
            !Guid.TryParseExact(parts[valueOffset + 2], "N", out var entryId))
        {
            identity = default!;
            return false;
        }

        if (isPartEntry && (parts[4].Length != 64 || parts[4].Any(character => !char.IsAsciiHexDigit(character))))
        {
            identity = default!;
            return false;
        }
        identity = new TrashEntryNameIdentity(
            schemaVersion,
            avid,
            parts[valueOffset + 1],
            deletedAtUtc,
            entryId,
            isPartEntry ? parts[4] : null);
        return true;
    }

    private static DirectoryTreeStatistics InspectDirectoryTree(
        string directoryPath,
        CancellationToken cancellationToken,
        Action? activity = null)
        => DirectoryTreeInspector.Inspect(directoryPath, cancellationToken, activity);

    private static bool IsEmptyVersionedTrashEntry(string path, TrashEntryNameIdentity identity) =>
        identity.SchemaVersion is CurrentMetadataSchemaVersion or PartMetadataSchemaVersion &&
        !Directory.EnumerateFileSystemEntries(path).Any();

    private static bool TryFinalizeEmptyVersionedTrashEntry(
        string trashRoot,
        string directoryPath,
        TrashEntryNameIdentity entryIdentity,
        PurgeDeletionProgress progress)
    {
        using var directoryLease = OpenPhysicalDirectoryLease(
            directoryPath,
            "An interrupted managed trash entry",
            allowDelete: true);
        if (!IsEmptyVersionedTrashEntry(directoryPath, entryIdentity) ||
            ReadPurgeJournalState(trashRoot, directoryPath) is not null)
        {
            return false;
        }
        MarkHandleForDeletion(directoryLease, "An interrupted managed trash entry");
        progress.MarkMutation();
        return true;
    }

    private void DeleteManagedTrashEntry(
        string trashRoot,
        string directoryPath,
        long avid,
        string originalPath,
        PurgeDeletionProgress progress)
    {
        using var directoryLease = OpenPhysicalDirectoryLease(
            directoryPath,
            "The managed trash entry",
            allowDelete: true);
        var physicalIdentity = GetPhysicalDirectoryIdentity(
            directoryLease,
            "The managed trash entry");
        var journalState = ReadPurgeJournalState(trashRoot, directoryPath);
        if (journalState is not null)
        {
            EnsurePurgeJournalMatchesPhysicalEntry(
                journalState.Journal,
                directoryLease,
                "The managed trash entry");
            progress.MarkPurgeStarted();
            var inspection = InspectDirectoryTree(directoryPath, CancellationToken.None);
            progress.SetInitialBytesIfUnset(
                FileSystemCacheStorageStatisticsService.SaturatingAdd(
                    inspection.TotalBytes,
                    journalState.InitialLength));
            RestoreInternalPurgeState(directoryPath, journalState.Journal);
        }

        EnsureTrashIdentity(
            directoryPath,
            avid,
            originalPath,
            allowPendingPurge: true);
        if (journalState is null)
        {
            var inspection = InspectDirectoryTree(directoryPath, CancellationToken.None);
            progress.SetInitialBytesIfUnset(inspection.TotalBytes);
        }

        var marker = EnsurePurgeMarker(directoryPath);
        progress.MarkPurgeStarted();
        var persistedJournalState = EnsurePurgeJournal(
            trashRoot,
            directoryPath,
            marker,
            physicalIdentity);
        EnsurePurgeMetadataFile(directoryPath);

        var metadataPath = Path.GetFullPath(Path.Combine(directoryPath, MetadataFileName));
        var markerPath = Path.GetFullPath(Path.Combine(directoryPath, PurgeMarkerFileName));
        var journalPath = GetPurgeJournalPath(trashRoot, marker.EntryId);
        var metadataJson = marker.MetadataJson;
        var markerJson = JsonSerializer.Serialize(marker, MetadataSerializerOptions);

        using var journalLease = OpenStateFileLease(
            journalPath,
            "Managed trash purge journal");
        var lockedJournalState = ReadPurgeJournalFile(
            journalLease,
            journalPath,
            marker.EntryId);
        EnsurePurgeJournalDirectoryName(
            lockedJournalState.Journal,
            Path.GetFileName(Path.TrimEndingDirectorySeparator(directoryPath)));
        EnsurePurgeJournalMatchesPhysicalEntry(
            lockedJournalState.Journal,
            directoryLease,
            "The managed trash entry");
        if (lockedJournalState.Journal != persistedJournalState.Journal)
        {
            throw new InvalidDataException(
                "永久清理日志在删除开始前发生变化，已拒绝删除任何内容。");
        }

        try
        {
            using (var metadataLease = OpenStateFileLease(
                       metadataPath,
                       "Managed trash metadata"))
            using (var markerLease = OpenStateFileLease(
                       markerPath,
                       "Managed purge state"))
            {
                var lockedMetadataJson = ReadLockedStateFile(
                    metadataLease,
                    MaximumMetadataByteCount,
                    "Managed trash metadata");
                var lockedMarkerJson = ReadLockedStateFile(
                    markerLease,
                    MaximumPurgeMarkerByteCount,
                    "Managed purge state");
                if (!string.Equals(
                        lockedMetadataJson,
                        metadataJson,
                        StringComparison.Ordinal) ||
                    !string.Equals(
                        lockedMarkerJson,
                        markerJson,
                        StringComparison.Ordinal))
                {
                    throw new InvalidDataException(
                        "回收站条目的锁定状态文件与永久清理日志不一致，已拒绝删除。");
                }

                foreach (var path in Directory.EnumerateFileSystemEntries(
                             directoryPath,
                             "*",
                             SearchOption.TopDirectoryOnly))
                {
                    var normalizedPath = Path.GetFullPath(path);
                    if (string.Equals(
                            normalizedPath,
                            metadataPath,
                            OperatingSystem.IsWindows()
                                ? StringComparison.OrdinalIgnoreCase
                                : StringComparison.Ordinal) ||
                        string.Equals(
                            normalizedPath,
                            markerPath,
                            OperatingSystem.IsWindows()
                                ? StringComparison.OrdinalIgnoreCase
                                : StringComparison.Ordinal))
                    {
                        continue;
                    }

                    DeleteFileSystemEntryByHandle(path, progress);
                }

                MarkHandleForDeletion(
                    metadataLease.SafeFileHandle,
                    "Managed trash metadata");
                progress.MarkMutation();
                MarkHandleForDeletion(
                    markerLease.SafeFileHandle,
                    "Managed purge state");
                progress.MarkMutation();
            }

            BeforeTrashEntryFinalDeleteForTesting?.Invoke(directoryPath);
            MarkHandleForDeletion(directoryLease, "The managed trash entry");
            progress.MarkMutation();
        }
        catch (Exception ex) when (IsPurgeFailure(ex))
        {
            try
            {
                RestoreReservedStateFile(
                    directoryPath,
                    PurgeMarkerFileName,
                    markerJson);
                RestoreReservedStateFile(
                    directoryPath,
                    MetadataFileName,
                    metadataJson);
            }
            catch (Exception recoveryException) when (IsPurgeFailure(recoveryException))
            {
                throw new IOException(
                    "The trash entry could not be deleted and its durable purge state could not be restored.",
                    new AggregateException(ex, recoveryException));
            }

            throw new IOException(
                "The trash entry could not be deleted; its durable purge state was restored for retry.",
                ex);
        }

        directoryLease.Dispose();
        BeforePurgeJournalDeleteForTesting?.Invoke(journalPath);
        MarkHandleForDeletion(
            journalLease.SafeFileHandle,
            "Managed trash purge journal");
        journalLease.Dispose();
        progress.CompleteDeletion();
    }

    private static FileStream OpenStateFileLease(string path, string description, bool requireDeleteAccess = true, int bufferSize = 4096)
    {
        if (!OperatingSystem.IsWindows())
        {
            var attributes = File.GetAttributes(path);
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidDataException(
                    $"{description} must be a physical file.");
            }

            return new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                bufferSize: bufferSize,
                FileOptions.SequentialScan);
        }

        var handle = OpenWindowsHandle(
            path,
            GenericRead | FileReadAttributes | (requireDeleteAccess ? DeleteAccess : 0),
            FileFlagOpenReparsePoint,
            description,
            FileShare.Read);
        try
        {
            var attributes = GetHandleAttributes(handle, description);
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidDataException(
                    $"{description} must be a physical file.");
            }

            return new FileStream(
                handle,
                FileAccess.Read,
                bufferSize: bufferSize,
                isAsync: false);
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    private static string ReadLockedStateFile(
        FileStream stream,
        int maximumByteCount,
        string description)
    {
        if (stream.Length <= 0 || stream.Length > maximumByteCount)
        {
            throw new InvalidDataException($"{description} has an invalid size.");
        }

        stream.Position = 0;
        using var reader = new StreamReader(
            stream,
            encoding: null,
            detectEncodingFromByteOrderMarks: true,
            bufferSize: 1024,
            leaveOpen: true);
        return reader.ReadToEnd();
    }

    private void DeleteFileSystemEntryByHandle(
        string path,
        PurgeDeletionProgress progress)
    {
        var attributes = File.GetAttributes(path);
        if (attributes.HasFlag(FileAttributes.ReparsePoint))
        {
            throw new InvalidOperationException(
                "Refusing to follow a symbolic link while purging the application trash.");
        }

        if (attributes.HasFlag(FileAttributes.Directory))
        {
            DeleteDirectoryTree(path, progress);
            return;
        }

        var freedBytes = DeletePhysicalFileByHandle(path, "A managed trash payload file");
        progress.AddDeletion(freedBytes);
    }

    private void DeleteDirectoryTree(
        string directoryPath,
        PurgeDeletionProgress progress,
        bool inspectBeforeDeletion = false)
    {
        using var directoryLease = OpenPhysicalDirectoryLease(
            directoryPath,
            "A managed trash payload directory",
            allowDelete: true);
        if (inspectBeforeDeletion)
        {
            // Preserve direct deletion's preflight rejection of an already-invalid tree.
            // The second traversal authorizes each mutation using a fresh physical handle.
            _ = GetPhysicalDirectoryIdentity(directoryLease, "The avid cache directory");
            InspectDirectoryTree(directoryPath, CancellationToken.None);
        }
        BeforeTrashDirectoryEnumerationForTesting?.Invoke(directoryPath);
        foreach (var path in Directory.EnumerateFileSystemEntries(
                     directoryPath,
                     "*",
                     SearchOption.TopDirectoryOnly))
        {
            DeleteFileSystemEntryByHandle(path, progress);
        }

        MarkHandleForDeletion(directoryLease, "A managed trash payload directory");
        progress.MarkMutation();
    }

    private static void RestoreReservedStateFile(
        string directoryPath,
        string fileName,
        string expectedContents)
    {
        var path = Path.Combine(directoryPath, fileName);
        if (TryGetExistingPathAttributes(path, out var attributes))
        {
            if (attributes.HasFlag(FileAttributes.Directory) ||
                attributes.HasFlag(FileAttributes.ReparsePoint))
            {
                throw new InvalidDataException(
                    $"The reserved trash state path is not a physical file: {path}");
            }

            var maximumByteCount = string.Equals(
                fileName,
                PurgeMarkerFileName,
                StringComparison.Ordinal)
                ? MaximumPurgeMarkerByteCount
                : MaximumMetadataByteCount;
            var actualContents = ReadPhysicalStateFile(
                path,
                maximumByteCount,
                "Reserved trash state");
            if (string.Equals(actualContents, expectedContents, StringComparison.Ordinal))
            {
                return;
            }

            throw new InvalidDataException(
                $"The reserved trash state changed while recovering: {path}");
        }

        WriteRawFileAtomically(directoryPath, fileName, expectedContents);
    }

    private static void EnsureDirectChild(string parentPath, string childPath)
    {
        var relative = Path.GetRelativePath(
            Path.GetFullPath(parentPath),
            Path.GetFullPath(childPath));
        if (string.IsNullOrWhiteSpace(relative) ||
            relative == "." ||
            relative == ".." ||
            relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal) ||
            Path.IsPathRooted(relative) ||
            relative.Contains(Path.DirectorySeparatorChar) ||
            relative.Contains(Path.AltDirectorySeparatorChar))
        {
            throw new InvalidOperationException(
                "The application trash path is not a direct child of its managed parent.");
        }
    }

    private static bool IsPurgeFailure(Exception ex)
    {
        return ex is IOException or
            InvalidDataException or
            UnauthorizedAccessException or
            PlatformNotSupportedException or
            InvalidOperationException or
            System.Security.SecurityException;
    }
    private static void ReconcilePurgeProgress(
        string trashRoot,
        string directoryPath,
        Guid entryId,
        PurgeDeletionProgress progress)
    {
        try
        {
            progress.ReconcileRemainingBytes(
                MeasureRemainingPurgeBytes(trashRoot, directoryPath, entryId));
        }
        catch (Exception ex) when (IsPurgeFailure(ex))
        {
            progress.ReconcileUnknown();
        }
    }


    private sealed class PurgeDeletionProgress
    {
        public bool PurgeStarted { get; private set; }

        public long FreedBytes { get; private set; }

        public long InitialBytes { get; private set; }

        public bool HasInitialBytes { get; private set; }

        public int MutationCount { get; private set; }

        public void MarkPurgeStarted()
        {
            PurgeStarted = true;
        }

        public void AddDeletion(long freedBytes)
        {
            _ = freedBytes;
            MarkMutation();
        }

        public void SetInitialBytesIfUnset(long initialBytes)
        {
            if (HasInitialBytes)
            {
                return;
            }

            InitialBytes = Math.Max(0, initialBytes);
            HasInitialBytes = true;
        }

        public void CompleteDeletion()
        {
            FreedBytes = HasInitialBytes ? InitialBytes : 0;
        }

        public void ReconcileRemainingBytes(long remainingBytes)
        {
            FreedBytes = HasInitialBytes
                ? Math.Max(0, InitialBytes - Math.Max(0, remainingBytes))
                : 0;
        }

        public void ReconcileUnknown()
        {
            FreedBytes = 0;
        }

        public void MarkMutation()
        {
            MutationCount = FileSystemCacheStorageStatisticsService.SaturatingAdd(
                MutationCount,
                1);
        }
    }

    private sealed record TrashEntryNameIdentity(
        int SchemaVersion,
        long Avid,
        string TimestampToken,
        DateTime DeletedAtUtc,
        Guid EntryId,
        string? PartIdentityHash = null);
}
