using BiliBiliLocalCacheManager.Core.Infrastructure.Management;
using BiliBiliLocalCacheManager.Playback.Contracts;
using BiliBiliLocalCacheManager.Playback.Infrastructure.Playback;
using BiliBiliLocalCacheManager.Playback.Models;

namespace BiliBiliLocalCacheManager.Desktop.Host.Services;

internal sealed class ExportVerificationException(CachePlaybackPlan plan, Exception cause)
    : IOException(cause.Message, cause)
{
    public CachePlaybackPlan Plan { get; } = plan;
}

/// <summary>Owns one batch's staging directory until the final rename or rollback.</summary>
internal sealed class ExportBatchTransaction : IDisposable
{
    private sealed record StagedPart(CachePlaybackPlan Plan, PlaybackMaterializationResult Result, string Output)
    {
        public ExportDirectoryGuard.LinuxOutputVersion? LinuxVersion { get; set; }
    }

    private readonly string _parent;
    private readonly int _expectedParts;
    private readonly ExportDirectoryGuard _destinationGuard;
    private readonly List<StagedPart> _parts = [];
    private readonly List<FileStream> _outputLeases = [];
    private string _destination;
    private string? _stagingDirectory;
    private ExportDirectoryGuard? _stagingGuard;

    internal static IOException ProtectionFailure(Exception cause) =>
        new("Export preparation protection failed: " + cause.Message, cause);

    public ExportBatchTransaction(string parent, int expectedParts)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(expectedParts);
        _parent = parent;
        _expectedParts = expectedParts;
        _destinationGuard = new ExportDirectoryGuard(parent, allowRename: false);
        try { _destination = NextDestination(parent); }
        catch
        {
            _destinationGuard.Dispose();
            throw;
        }
    }

    public void Begin(Action<string>? afterCreation = null)
    {
        if (_stagingGuard is not null) throw new InvalidOperationException("This export batch has already started.");
        var stagingName = $".{Path.GetFileName(_destination)}.{Guid.NewGuid():N}.staging";
        _stagingGuard = _destinationGuard.CreateStagingDirectory(stagingName);
        _stagingDirectory = Path.Combine(_parent, stagingName);
        afterCreation?.Invoke(_stagingDirectory);
    }

    public void ValidateStaging()
    {
        if (_stagingDirectory is null || _stagingGuard is null)
            throw new InvalidOperationException("This export batch is not active.");
        _destinationGuard.Validate();
        _stagingGuard.Validate();
    }

    public async Task StageAsync(string videoTitle, CachePlaybackPagePlan page, PlaybackMaterializationResult materialization,
        CancellationToken cancellationToken, Action<long> reportCopyProgress)
    {
        ValidateStaging();
        var videoDirectory = Path.Combine(_stagingDirectory!, PortableFileNaming.BuildVideoDirectoryName(videoTitle, page.Avid));
        Directory.CreateDirectory(videoDirectory);
        using var videoGuard = new ExportDirectoryGuard(videoDirectory, allowRename: false);
        var output = Path.Combine(videoDirectory, PortableFileNaming.BuildPartFileName(page.PartName, page.Avid, page.PageIndex));
        await CopyAtomicallyAsync(materialization.OutputPath!, output, cancellationToken, reportCopyProgress);
        _parts.Add(new StagedPart(page.SelectedPlan, materialization, output));
    }

    public async Task<string> PublishAsync(ICacheExportMaterializationService exportService,
        PlaybackPreparationProtection protection, CancellationToken cancellationToken,
        Func<int, IProgress<PlaybackPreparationProgress>> verificationProgress)
    {
        ValidateStaging();
        if (_parts.Count != _expectedParts)
            throw new InvalidOperationException("Cannot publish an incomplete export batch.");

        for (var ordinal = 0; ordinal < _parts.Count; ordinal++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var part = _parts[ordinal];
            try
            {
                PlaybackBatchLauncher.ValidateLocalFile(part.Output);
                // Linux file sharing cannot prevent native writes. Compare versions again before
                // each rename attempt without holding a descriptor per part.
                if (OperatingSystem.IsLinux())
                    part.LinuxVersion = ExportDirectoryGuard.ReadLinuxOutputVersion(part.Output);
                else
                    _outputLeases.Add(new FileStream(part.Output, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete));

                await exportService.ValidatePreparedAsync(part.Plan, part.Result, verificationProgress(ordinal),
                    protection.Token, part.Output);
            }
            catch (Exception) when (protection.Failure is not null)
            {
                throw new ExportVerificationException(part.Plan, ProtectionFailure(protection.Failure));
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                throw new ExportVerificationException(part.Plan, exception);
            }
        }
        await protection.StopAsync();
        if (protection.Failure is not null)
            throw ProtectionFailure(protection.Failure);
        cancellationToken.ThrowIfCancellationRequested();
        // Windows can refuse a parent-directory rename while a child file is open.
        ReleaseOutputs();
        while (true)
        {
            ValidateStaging();
            RecheckOutputs(cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                Directory.Move(_stagingDirectory!, _destination);
                _stagingDirectory = null;
                return _destination;
            }
            catch (IOException) when (Directory.Exists(_destination) || File.Exists(_destination))
            {
                cancellationToken.ThrowIfCancellationRequested();
                _destination = NextDestination(_parent);
            }
        }
    }

    private void RecheckOutputs(CancellationToken cancellationToken)
    {
        foreach (var part in _parts)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                PlaybackBatchLauncher.ValidateLocalFile(part.Output);
                if (OperatingSystem.IsLinux() && part.LinuxVersion != ExportDirectoryGuard.ReadLinuxOutputVersion(part.Output))
                    throw new IOException("Staged export media changed before batch publication; retry the complete batch.");
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                throw new ExportVerificationException(part.Plan, exception);
            }
        }
    }

    private void ReleaseOutputs()
    {
        foreach (var lease in _outputLeases) lease.Dispose();
        _outputLeases.Clear();
    }

    public string? Rollback()
    {
        ReleaseOutputs();
        if (_stagingDirectory is not { } stagingDirectory) return null;
        _stagingDirectory = null;
        var location = ExportDirectoryGuard.FormatStagingLocation(stagingDirectory);
        if (_stagingGuard is null || !_destinationGuard.IsCurrent || !_stagingGuard.IsCurrent)
            return $"无法确认暂存目录的身份，已跳过清理。请核对：{location}";
        try { Directory.Delete(stagingDirectory, recursive: true); }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return $"导出暂存目录未能完全清理，请核对：{location}";
        }
        return null;
    }

    public void Dispose()
    {
        try { Rollback(); }
        finally
        {
            _stagingGuard?.Dispose();
            _destinationGuard.Dispose();
        }
    }

    private static string NextDestination(string parent)
    {
        const string baseName = CacheStorageLayout.ExportBatchDirectoryName;
        var candidate = Path.Combine(parent, baseName);
        for (var suffix = 2; File.Exists(candidate) || Directory.Exists(candidate); suffix++)
            candidate = Path.Combine(parent, $"{baseName} ({suffix})");
        return candidate;
    }

    private static async Task CopyAtomicallyAsync(
        string sourcePath,
        string destinationPath,
        CancellationToken cancellationToken,
        Action<long> reportProgress)
    {
        var source = Path.GetFullPath(sourcePath);
        var destination = Path.GetFullPath(destinationPath);
        if (string.Equals(source, destination, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal))
        {
            throw new IOException("The export source and destination are the same file.");
        }

        var parent = Path.GetDirectoryName(destination) ??
                     throw new IOException("The export destination has no parent directory.");
        var temporaryPath = Path.Combine(
            parent,
            $".{Guid.NewGuid():N}.writing");
        try
        {
            await using (var input = new FileStream(
                             source,
                             FileMode.Open,
                             FileAccess.Read,
                             FileShare.Read,
                             128 * 1024,
                             useAsync: true))
            await using (var output = new FileStream(
                             temporaryPath,
                             FileMode.CreateNew,
                             FileAccess.Write,
                             FileShare.None,
                             128 * 1024,
                             useAsync: true))
            {
                var buffer = new byte[128 * 1024];
                long copied = 0;
                var nextReport = Environment.TickCount64;
                int read;
                while ((read = await input.ReadAsync(buffer, cancellationToken)) > 0)
                {
                    await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
                    copied += read;
                    if (Environment.TickCount64 >= nextReport)
                    {
                        reportProgress(copied);
                        nextReport = Environment.TickCount64 + 250;
                    }
                }
                reportProgress(copied);
                await output.FlushAsync(cancellationToken);
            }

            cancellationToken.ThrowIfCancellationRequested();
            File.Move(temporaryPath, destination, overwrite: true);
        }
        finally
        {
            try { File.Delete(temporaryPath); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // Rollback owns any temporary file still inside the staging directory.
            }
        }
    }
}
