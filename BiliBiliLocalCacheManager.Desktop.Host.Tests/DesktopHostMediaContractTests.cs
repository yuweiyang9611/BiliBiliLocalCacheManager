using System.Text.Json;
using System.Text;
using System.Text.Json.Nodes;
using BiliBiliLocalCacheManager.Core.Infrastructure.Scanning;
using BiliBiliLocalCacheManager.Desktop.Host.Services;
using BiliBiliLocalCacheManager.Playback.Contracts;
using BiliBiliLocalCacheManager.Playback.Infrastructure.Playback;
using BiliBiliLocalCacheManager.Playback.Models;
using BiliBiliLocalCacheManager.Playback.Services;

namespace BiliBiliLocalCacheManager.Desktop.Host.Tests;

public sealed partial class DesktopHostContractTests
{
    [Theory]
    [InlineData("play")]
    [InlineData("export")]
    public async Task MediaRequest_RejectsStaleIndexWithoutRescanning(string method)
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "First");
        var launcher = new QueueRecorder();
        var application = new DesktopHostApplication(launcher);
        var scanRequest = JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot });
        var scan = await DispatchAsync(application, "scan", scanRequest);
        await DispatchAsync(application, "scan", scanRequest);
        var exception = await Assert.ThrowsAsync<BiliBiliLocalCacheManager.Desktop.Host.Rpc.RpcException>(() =>
            DispatchAsync(application, method, JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
                outputPath = workspace.Root, indexToken = scan.GetProperty("indexToken").GetString(),
                targets = new[] { new { avid = "101" } } })));
        Assert.Equal("stale_index", exception.Code);
        Assert.Equal(0, launcher.Calls);
        Assert.False(Directory.Exists(Path.Combine(workspace.Root, "cache-export")));
    }

    [Fact]
    public async Task SingleExport_AlwaysUsesNumberedBatchVideoAndPartDirectories()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Title: invalid/characters");
        var application = workspace.CreateCopyExportApplication();
        var request = JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, outputPath = workspace.Root,
            targets = new[] { new { avid = "101", pageIndexes = new[] { 1 } } } });
        var first = await DispatchAsync(application, "export", request);
        var second = await DispatchAsync(application, "export", request);
        Assert.True(first.GetProperty("published").GetBoolean(), first.GetRawText());
        Assert.True(second.GetProperty("published").GetBoolean(), second.GetRawText());
        Assert.Equal(Path.Combine(workspace.Root, "cache-export"), first.GetProperty("outputPath").GetString());
        Assert.Equal(Path.Combine(workspace.Root, "cache-export (2)"), second.GetProperty("outputPath").GetString());
        foreach (var batch in new[] { "cache-export", "cache-export (2)" })
            Assert.Equal("media-101-1", File.ReadAllText(Path.Combine(workspace.Root, batch,
                "Title invalid characters_AV101", "P001_Part 1.mp4")));
    }

    [Fact]
    public async Task SingleExport_RejectsLegacyFileDestinationWithoutOverwriting()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Title");
        var path = Path.Combine(workspace.Root, "existing.mp4");
        File.WriteAllText(path, "keep");
        await Assert.ThrowsAsync<DirectoryNotFoundException>(() => DispatchAsync(workspace.CreateApplication(), "export",
            JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, outputPath = path,
                targets = new[] { new { avid = "101" } } })));
        Assert.Equal("keep", File.ReadAllText(path));
    }

    [Fact]
    public async Task ExportTranscodeConsent_PublishesNothingUntilWholeBatchIsApproved()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "First", 2);
        var destination = Path.Combine(workspace.Root, "exports");
        Directory.CreateDirectory(destination);
        var processor = new ExportProcessor();
        var service = new CacheExportService(new PlaybackArtifactStore(workspace.TranscodeRoot), processor);
        var application = new DesktopHostApplication(exportService: service);
        string Request(string[] approvals) => JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101" } }, transcodeApprovals = approvals });
        var result = await DispatchAsync(application, "export", Request([]));
        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(2, result.GetProperty("transcodeRequirements").GetArrayLength());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
        Assert.Empty(processor.Encoded);
        var approvals = result.GetProperty("transcodeRequirements").EnumerateArray()
            .Select(item => item.GetProperty("approvalToken").GetString()!).ToArray();
        var retry = await DispatchAsync(application, "export", Request(approvals));
        Assert.True(retry.GetProperty("published").GetBoolean());
        Assert.Equal(2, retry.GetProperty("exportedCount").GetInt32());
        Assert.Equal(new[] { 1, 2 }, processor.Encoded);
        var unapprovedReuse = await DispatchAsync(application, "export", Request([]));
        Assert.False(unapprovedReuse.GetProperty("published").GetBoolean());
        Assert.Equal(2, unapprovedReuse.GetProperty("transcodeRequirements").GetArrayLength());
        Assert.Single(Directory.EnumerateDirectories(destination));
    }

    [Fact]
    public async Task Export_SourceChangedDuringLaterPartPreventsWholeBatchPublication()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "First", 2);
        var destination = Path.Combine(workspace.Root, "exports");
        Directory.CreateDirectory(destination);
        var processor = new ExportProcessor { NeedsTranscode = false, AfterProcess = plan =>
        {
            if (plan.PageIndex == 2) File.WriteAllText(Path.Combine(workspace.CacheRoot, "101", "c_1", "lua.flv.bb2api.80", "0.mp4"), "replaced");
        } };
        var service = new CacheExportService(new PlaybackArtifactStore(workspace.TranscodeRoot), processor);
        var result = await DispatchAsync(new DesktopHostApplication(exportService: service), "export",
            JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, outputPath = destination,
                targets = new[] { new { avid = "101" } } }));
        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(0, result.GetProperty("exportedCount").GetInt32());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal("101", failure.GetProperty("avid").GetString());
        Assert.Equal(1, failure.GetProperty("pageIndex").GetInt32());
        Assert.Equal("First", failure.GetProperty("title").GetString());
        Assert.Equal("Source media or its prepared export changed before batch publication; retry the complete batch.",
            failure.GetProperty("message").GetString());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }

    [Fact]
    public async Task Export_DestinationCreatedDuringPreparationIsNeverOverwritten()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "First");
        var application = workspace.CreateCopyExportApplication();
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Stage == "copying")
            {
                Directory.CreateDirectory(Path.Combine(workspace.Root, "cache-export"));
                File.WriteAllText(Path.Combine(workspace.Root, "cache-export", "keep.txt"), "keep");
            }
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = workspace.Root, targets = new[] { new { avid = "101" } } }));
        Assert.True(result.GetProperty("published").GetBoolean());
        Assert.Equal(Path.Combine(workspace.Root, "cache-export (2)"), result.GetProperty("outputPath").GetString());
        Assert.Equal("keep", File.ReadAllText(Path.Combine(workspace.Root, "cache-export", "keep.txt")));
    }

    [Fact]
    public async Task Export_FinalVerificationIdentifiesTheFailedPartAndRollsBackBothVideos()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Same title", timestampOverride: 2_000_000);
        workspace.CreateCache(202, "Same title", segmentCount: 2, timestampOverride: 1_000_000);
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Current == 3 && progress.Phase == "final-output-verify")
            {
                // Both items have been copied. The first video is being checked; change only AV202 P2.
                var staged = Directory.EnumerateFiles(destination, "P002_*.mp4", SearchOption.AllDirectories).Single();
                File.WriteAllText(staged, "changed after copy");
            }
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101", pageIndexes = new[] { 1 } },
                new { avid = "202", pageIndexes = new[] { 2 } } } }));
        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(0, result.GetProperty("exportedCount").GetInt32());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal("202", failure.GetProperty("avid").GetString());
        Assert.Equal(2, failure.GetProperty("pageIndex").GetInt32());
        Assert.Equal("Same title", failure.GetProperty("title").GetString());
        Assert.Equal("Staged export media changed before batch publication; retry the complete batch.",
            failure.GetProperty("message").GetString());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }

    [Fact]
    public async Task LinuxExportKeepsStagedFileDescriptorsBounded()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var workspace = new HostTestWorkspace();
        const int parts = 272;
        workspace.CreateCache(101, "Clip", parts);
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        var openOutputs = -1;
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Current != parts * 2 || progress.Phase != "final-output-verify") return;
            openOutputs = Directory.EnumerateFiles("/proc/self/fd").Select(fd => new FileInfo(fd).LinkTarget)
                .Count(path => path is not null && path.StartsWith(destination + "/", StringComparison.Ordinal) &&
                    path.EndsWith(".mp4", StringComparison.Ordinal));
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101" } } }));
        Assert.Equal(parts, result.GetProperty("exportedCount").GetInt32());
        Assert.InRange(openOutputs, 1, 3);
    }

    [Fact]
    public async Task LinuxExportDetectsChangesToPreviouslyVerifiedParts()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Clip", 2);
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Current != 4 || progress.Phase != "final-output-verify") return;
            var first = Directory.EnumerateFiles(destination, "P001_*.mp4", SearchOption.AllDirectories).Single();
            File.AppendAllText(first, "changed");
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101" } } }));
        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(1, Assert.Single(result.GetProperty("failures").EnumerateArray()).GetProperty("pageIndex").GetInt32());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }

    [Fact]
    public async Task LinuxExportPreservesSpacesInSelectedRootAndDestination()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Selected");
        var selectedRoot = workspace.CacheRoot + " ";
        Directory.Move(workspace.CacheRoot, selectedRoot);
        workspace.CreateCache(202, "Other");
        var other = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var selected = Directory.CreateDirectory(other + " ").FullName;
        var result = await DispatchAsync(workspace.CreateCopyExportApplication(), "export",
            JsonSerializer.Serialize(new { rootPath = selectedRoot, outputPath = selected, targets = new[] { new { avid = "101" } } }));
        Assert.True(result.GetProperty("published").GetBoolean(), result.ToString());
        Assert.Equal(Path.Combine(selected, "cache-export"), result.GetProperty("outputPath").GetString());
        Assert.Empty(Directory.EnumerateFileSystemEntries(other));
    }

    [Fact]
    public async Task Export_CancellationAfterStagingCleansOnlyTheNewBatch()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Clip");
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var previous = Directory.CreateDirectory(Path.Combine(destination, "cache-export")).FullName;
        var previousFile = Path.Combine(previous, "previous.mp4");
        File.WriteAllText(previousFile, "previous export");
        using var cancellation = new CancellationTokenSource();
        var application = workspace.CreateCopyExportApplication();
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Stage == "copying") cancellation.Cancel();
        };

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => DispatchAsync(application, "export",
            JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, outputPath = destination,
                targets = new[] { new { avid = "101" } } }), cancellation.Token));

        Assert.True(cancellation.IsCancellationRequested);
        Assert.Equal(previous, Assert.Single(Directory.EnumerateFileSystemEntries(destination)));
        Assert.Equal("previous export", File.ReadAllText(previousFile));
    }

    [Fact]
    public async Task Export_SetupFailureCleansTheNewStagingDirectory()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Clip");
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        application.AfterExportStagingCreatedForTesting = _ => throw new IOException("Export setup interrupted.");

        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new
        {
            rootPath = workspace.CacheRoot, outputPath = destination, targets = new[] { new { avid = "101" } }
        }));

        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(0, result.GetProperty("exportedCount").GetInt32());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal("Export setup interrupted.", failure.GetProperty("message").GetString());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }

    [Fact]
    public void CreateStagingDirectoryRefusesAnExistingFileOrDirectory()
    {
        using var workspace = new HostTestWorkspace();
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var existingDirectory = Directory.CreateDirectory(Path.Combine(destination, "existing.staging")).FullName;
        var existingMedia = Path.Combine(existingDirectory, "previous.mp4");
        var existingFile = Path.Combine(destination, "existing.file");
        File.WriteAllText(existingMedia, "prior batch");
        File.WriteAllText(existingFile, "existing file");
        using var parent = new ExportDirectoryGuard(destination, allowRename: false);

        Assert.ThrowsAny<IOException>(() => parent.CreateStagingDirectory(Path.GetFileName(existingDirectory)));
        Assert.ThrowsAny<IOException>(() => parent.CreateStagingDirectory(Path.GetFileName(existingFile)));

        Assert.Equal("prior batch", File.ReadAllText(existingMedia));
        Assert.Equal("existing file", File.ReadAllText(existingFile));
        Assert.Equal(2, Directory.GetFileSystemEntries(destination).Length);
    }

    [Fact]
    public async Task Export_ReportsUnconfirmedStagingDuringSetupAndLeavesReplacementAlone()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Setup failure");
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        string? replaced = null;
        application.AfterExportStagingCreatedForTesting = path =>
        {
            replaced = path;
            Directory.Move(path, path + ".original");
            File.WriteAllText(path, "replacement");
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101" } } }));

        Assert.NotNull(replaced);
        Assert.False(result.GetProperty("published").GetBoolean());
        Assert.Equal(0, result.GetProperty("exportedCount").GetInt32());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal("", failure.GetProperty("avid").GetString());
        Assert.Contains(replaced, failure.GetProperty("message").GetString());
        Assert.Equal("replacement", File.ReadAllText(replaced));
        Assert.False(Directory.Exists(Path.Combine(destination, "cache-export")));
    }

    [Fact]
    public async Task Export_ReplacedStagingDirectoryIsNeitherWrittenNorCleaned()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "First", 2);
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        string? replaced = null;
        application.ProgressReported += (_, progress) =>
        {
            if (replaced is null && progress.Current == 2 && progress.Phase == "source-hash")
            {
                replaced = Directory.EnumerateDirectories(destination, "*.staging").Single();
                Directory.Move(replaced, replaced + ".original");
                Directory.CreateDirectory(replaced);
                File.WriteAllText(Path.Combine(replaced, "keep.txt"), "keep");
            }
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot,
            outputPath = destination, targets = new[] { new { avid = "101" } } }));
        Assert.NotNull(replaced);
        Assert.False(result.GetProperty("published").GetBoolean());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal("101", failure.GetProperty("avid").GetString());
        Assert.Equal(2, failure.GetProperty("pageIndex").GetInt32());
        Assert.Contains(replaced, failure.GetProperty("message").GetString());
        Assert.Equal("keep", File.ReadAllText(Path.Combine(replaced, "keep.txt")));
        Assert.Empty(Directory.EnumerateFiles(replaced, "*.mp4", SearchOption.AllDirectories));
    }

    [Theory]
    [Trait("Category", "WindowsOnly")]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Export_LockedStagingReportsRecoveryLocationOnFailureOrCancellation(bool cancel)
    {
        if (!OperatingSystem.IsWindows()) return; // Open files can be unlinked on Linux.
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Clip", segmentCount: 2);
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        using var cancellation = new CancellationTokenSource();
        string? staging = null;
        FileStream? reader = null;
        application.ProgressReported += (_, progress) =>
        {
            if (reader is not null || progress.Current != 2 || progress.Phase != "source-hash") return;
            staging = Directory.EnumerateDirectories(destination, "*.staging").Single();
            var copiedPart = Directory.EnumerateFiles(staging, "*.mp4", SearchOption.AllDirectories).Single();
            reader = File.Open(copiedPart, FileMode.Open, FileAccess.Read, FileShare.None);
            if (cancel) cancellation.Cancel();
        };
        try
        {
            var export = DispatchAsync(application, "export", JsonSerializer.Serialize(new
            {
                rootPath = workspace.CacheRoot, outputPath = destination, targets = new[] { new { avid = "101" } }
            }), cancellation.Token);
            string? message;
            if (cancel)
            {
                var error = await Assert.ThrowsAsync<Rpc.RpcException>(() => export);
                Assert.Equal("cancelled", error.Code);
                message = error.Message;
            }
            else
            {
                var result = await export;
                Assert.False(result.GetProperty("published").GetBoolean());
                Assert.Equal(0, result.GetProperty("exportedCount").GetInt32());
                var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
                Assert.Equal("101", failure.GetProperty("avid").GetString());
                Assert.Equal(1, failure.GetProperty("pageIndex").GetInt32());
                message = failure.GetProperty("message").GetString();
            }
            Assert.NotNull(staging);
            Assert.Contains(staging, message);
            Assert.True(Directory.Exists(staging));
            Assert.False(Directory.Exists(Path.Combine(destination, "cache-export")));
        }
        finally { reader?.Dispose(); }
    }

    [Fact]
    [Trait("Category", "WindowsOnly")]
    public async Task Export_RollbackFailureDefersTranscodeConsentUntilANewBatch()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Clip");
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var service = new CacheExportService(new PlaybackArtifactStore(workspace.TranscodeRoot), new ExportProcessor());
        var application = new DesktopHostApplication(exportService: service);
        FileStream? held = null;
        application.AfterExportStagingCreatedForTesting = path =>
            held = File.Open(Path.Combine(path, "open-file"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
        var request = JsonSerializer.Serialize(new
        {
            rootPath = workspace.CacheRoot, outputPath = destination, targets = new[] { new { avid = "101" } }
        });
        try
        {
            var result = await DispatchAsync(application, "export", request);
            var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
            Assert.Contains(Directory.EnumerateDirectories(destination, "*.staging").Single(), failure.GetProperty("message").GetString());
            Assert.Empty(result.GetProperty("transcodeRequirements").EnumerateArray());
            Assert.False(result.GetProperty("published").GetBoolean());
        }
        finally { held?.Dispose(); }
        application.AfterExportStagingCreatedForTesting = null;
        var retry = await DispatchAsync(application, "export", request);
        Assert.Empty(retry.GetProperty("failures").EnumerateArray());
        Assert.Single(retry.GetProperty("transcodeRequirements").EnumerateArray());
    }

    [Theory]
    [InlineData(70)]
    [InlineData(81)]
    public async Task Export_LongChineseNamesFitUtf8BudgetDuringCopyAndAfterPublication(int partLength)
    {
        using var workspace = new HostTestWorkspace();
        var title = new string('题', 82) + "🎵" + new string('题', 20);
        var part = partLength == 70 ? new string('集', 70) : new string('集', partLength) + "🎬" + new string('集', 20);
        workspace.CreateCache(101, title);
        var entry = Path.Combine(workspace.CacheRoot, "101", "c_1", "entry.json");
        var metadata = JsonNode.Parse(await File.ReadAllTextAsync(entry))!;
        metadata["page_data"]!["part"] = part;
        await File.WriteAllTextAsync(entry, metadata.ToJsonString());
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var application = workspace.CreateCopyExportApplication();
        string? temporaryName = null;
        application.ProgressReported += (_, progress) =>
        {
            if (progress.Stage == "copying")
                temporaryName ??= Path.GetFileName(Directory.EnumerateFiles(destination, "*.writing", SearchOption.AllDirectories).Single());
        };
        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new
        {
            rootPath = workspace.CacheRoot, outputPath = destination, targets = new[] { new { avid = "101" } }
        }));
        Assert.True(result.GetProperty("published").GetBoolean(), result.ToString());
        var directory = Assert.Single(Directory.EnumerateDirectories(result.GetProperty("outputPath").GetString()!));
        var file = Assert.Single(Directory.EnumerateFiles(directory));
        Assert.EndsWith("_AV101", Path.GetFileName(directory));
        Assert.StartsWith("P001_", Path.GetFileName(file));
        Assert.EndsWith(".mp4", file);
        Assert.NotNull(temporaryName);
        foreach (var name in new[] { temporaryName!, Path.GetFileName(directory), Path.GetFileName(file) })
            Assert.InRange(new UTF8Encoding(false, true).GetByteCount(name), 1, 255);
    }

    [Fact]
    public async Task PlaybackProtectionFailure_PreservesOneFailurePerRequestedPage()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Fixture", 2);
        string Media(int page) => Path.Combine(workspace.CacheRoot, "101", $"c_{page}", "lua.flv.bb2api.80", "0.mp4");
        File.Delete(Media(1));
        File.Move(Media(2), Path.ChangeExtension(Media(2), ".blv"));
        var cache = Assert.Single(new FileSystemCacheIndexBuilder().BuildIndex(workspace.CacheRoot).VideoCaches);
        var plan = new CachePlaybackService().CreatePagePlan(cache, 2).SelectedPlan;
        var store = new PlaybackArtifactStore(workspace.TranscodeRoot);
        var cached = store.GetOrCreate(plan, ".mp4", path => File.WriteAllText(path, "prepared"));
        Directory.CreateDirectory(cached.OutputPath + ".protected-until");
        var launcher = new QueueRecorder();
        var result = await DispatchAsync(new DesktopHostApplication(launcher), "play",
            JsonSerializer.Serialize(new { rootPath = workspace.CacheRoot, targets = new[] { new { avid = "101" } } }));
        Assert.Equal(0, launcher.Calls);
        var failures = result.GetProperty("failures").EnumerateArray().ToArray();
        Assert.Equal(new[] { 1, 2 }, failures.Select(failure => failure.GetProperty("pageIndex").GetInt32()));
        Assert.DoesNotContain("protection failed", failures[0].GetProperty("message").GetString());
        Assert.Contains("protection failed", failures[1].GetProperty("message").GetString());
    }

    [Fact]
    public async Task ExportProtectionFailure_DuringFinalValidationReturnsFailureAndRollsBack()
    {
        using var workspace = new HostTestWorkspace();
        workspace.CreateCache(101, "Fixture");
        var destination = Directory.CreateDirectory(Path.Combine(workspace.Root, "exports")).FullName;
        var clock = new ExportProtectionClock();
        var application = workspace.CreateCopyExportApplication();
        application.ExportProtectionTimeProviderForTesting = clock;
        var renewalTriggered = false;
        application.ProgressReported += (_, progress) =>
        {
            if (renewalTriggered || progress.Phase != "final-source-verify") return;
            var metadata = Directory.EnumerateFiles(workspace.TranscodeRoot, "*.protected-until", SearchOption.AllDirectories).Single();
            File.Delete(metadata);
            Directory.CreateDirectory(metadata);
            renewalTriggered = true;
            clock.Tick();
        };

        var result = await DispatchAsync(application, "export", JsonSerializer.Serialize(new
        {
            rootPath = workspace.CacheRoot, outputPath = destination, targets = new[] { new { avid = "101" } }
        }));

        Assert.True(renewalTriggered);
        Assert.False(result.GetProperty("published").GetBoolean());
        var failure = Assert.Single(result.GetProperty("failures").EnumerateArray());
        Assert.Equal(1, failure.GetProperty("pageIndex").GetInt32());
        Assert.StartsWith("Export preparation protection failed: ", failure.GetProperty("message").GetString());
        Assert.Empty(Directory.EnumerateFileSystemEntries(destination));
    }

    private sealed class ExportProtectionClock : TimeProvider
    {
        private Action? _tick;

        public void Tick() => _tick!();

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            _tick = () => callback(state);
            return base.CreateTimer(callback, state, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }
    }

    // Host publication tests use labelled bytes so they can assert which page was copied without FFmpeg.
    internal sealed class FixtureCopyProcessor : IExportMediaProcessor
    {
        public Task ProcessAsync(CachePlaybackPlan plan, string outputPath, Action<string> requireAudioTranscode,
            IProgress<PlaybackPreparationProgress>? progress, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            File.Copy(Assert.Single(plan.MediaFiles), outputPath);
            return Task.CompletedTask;
        }
    }

    private sealed class ExportProcessor : IExportMediaProcessor
    {
        public List<int> Encoded { get; } = [];
        public bool NeedsTranscode { get; init; } = true;
        public Action<CachePlaybackPlan>? AfterProcess { get; init; }
        public async Task ProcessAsync(CachePlaybackPlan plan, string outputPath, Action<string> requireAudioTranscode,
            IProgress<PlaybackPreparationProgress>? progress, CancellationToken cancellationToken)
        {
            if (NeedsTranscode) requireAudioTranscode("Audio codec requires AAC conversion.");
            Encoded.Add(plan.PageIndex);
            await File.WriteAllTextAsync(outputPath, "processed media", cancellationToken);
            AfterProcess?.Invoke(plan);
        }
    }
}
