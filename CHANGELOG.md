# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Changed

- Override the `glob` and `@electron/asar` versions used by the desktop packaging tools to resolve GHSA-c6wh-w8c3-cv3g.
- Keep the native packages uploaded by each CI run for 7 days instead of the 90-day default.

## [0.7.0] - 2026-12-12

### Added

- Storage shows available space on the original and transcode cache volumes. Before an MP4 export, the app checks the destination and transcode volumes and offers to cancel or continue if either has less than 1 GiB available.

### Fixed

- Keep concurrent reads of pending transcode confirmations consistent during cache eviction.
- Validate every entry in a confirmed Windows trash snapshot before permanent deletion. Restore videos and parts containing nested links without traversing those links.
- Preserve undo for entries that remain in the trash after a manual restore or purge.
- Verify each media fragment before joining it, preserve additional audio tracks, and exclude previous export batches from source discovery.
- Preserve trailing spaces in selected cache and export paths. Large Linux exports now recheck staged file identities before publication with a bounded number of open files.
- Load existing settings with an oversized search keyword and preserve the other preferences. Clear the storage measurement progress indicator when its request finishes.
- Validate the settings returned after saving, diagnostic export results, and scan issue locations before the desktop app uses them, as it already does at startup.
- Limit the pending export transcode confirmations kept in memory, including when no export completes. Earlier approvals remain valid.

### Changed

- The Desktop Host depends on the index builder and uses injected storage and trash statistics services. Permanent purge support is decided in one place.
- Default playback layout handlers and materializers are defined once. The development renderer URL is defined once for window loading and trusted IPC senders.
- The renderer recovery E2E fixture is type-checked against the desktop API, so a missing method fails type checking.
- Extract library search scheduling and export confirmation session management into dedicated renderer and main-process modules (`useLibrarySearch` and `ExportSessionStore`).
- Route playback artifact protection and playlist creation through `IPlaybackArtifactStore`, and decouple `JsonLineRpcServer` from `DesktopHostApplication` via `IJsonLineRpcHandler`.
- Isolate batch export publication and rollback, centralize index session state, and share part identity checks between the scanner and the trash service.
- Update the desktop build dependencies minimatch, cross-spawn and tar.

## [0.6.2] - 2026-11-29

### Added

- Check for new stable versions from Settings. The app checks only when requested.
- Signed Windows NSIS installations support downloading and restarting to install an update after user confirmation. Windows ZIP, Linux DEB and RPM, development builds, and unsigned installers use the official GitHub release page for manual updates.
- Release assets now include Windows update metadata and the installer blockmap. The acceptance workflow verifies both against the published release assets.
- Publish stable version tags directly as the latest GitHub release after automated build and asset checks. Tags with prerelease suffixes continue to publish as previews.

### Fixed

- Install the release validator's locked dependencies from the scripts directory before building Windows and Linux packages.

## [0.5.0] - 2026-11-29

This release is initially a public preview. Automated checks do not replace the real desktop acceptance matrix required before promotion.

### Runtime & Dependencies

- Move to .NET 11 and C# 15. Target `net11.0`, install the latest .NET 11 SDK (`11.0.x`) in CI and Release, and require SDK 11 or later in release builds. The self-contained Desktop Host now ships the .NET 11 runtime.
- Stop pinning the .NET SDK by removing `global.json`.
- Update Desktop dependencies including Electron 44.9.1, Vite 8.3.5, `minimatch` 11.0.8 overrides, and `joi` 18.3.2 security refresh.

### Added & Changed

- Reject incomplete numbered fragment sets when selecting export quality. Verify compressed audio tails in open-ended MP4s and losslessly remux compatible QuickTime material before publishing.
- Preserve explicit directory clears across restarts and session-only storage reads. Keep search text within the desktop protocol limit when editing or reading newer settings.
- Transfer oversized trash restore selections in bounded messages and restore the confirmed set in a single operation, including Ctrl+Z.
- Isolate per-part identity failures during scans, report ambiguous AV directory names, and support searching the displayed AV number.
- Select a playable candidate from the requested page, concatenate only one quality's fragments, and fall back to complete DASH media when legacy directories are empty. Validate single-file MP4 exports before publishing a batch.
- Preserve compatible fields from newer read-only settings and load UTF-8 BOM settings. Redact request-specific cache roots before retaining diagnostic events.
- Keep library edits when saving settings, refresh estimates when policies change, and handle pending searches and page loads across navigation. Allow an explicitly selected session directory with read-only settings.
- Restore long trash IDs from the UI and allow paged restoration above the whole-trash purge budget. Check restore names before moving parts and budget final export names by UTF-8 bytes.
- Compare stable release asset identities during promotion. Validate incremental benchmark samples against Host diagnostics and compare all pages.
- Optimize large-library scans, unify file snapshots for storage overview, and accelerate Linux incremental scans while supporting Windows long-path scanning and export.

### Reliability

- Harden export staging directory creation and identity guards on Windows (`NtCreateFile`) and Linux (`openat` / `mkdirat` / `inotify` / mount-ID checks), preserve staging directory names under long paths, and handle preparation-protection failures during final export validation.
- Fix Windows long-path scan omissions, multi-candidate part scan fallbacks, final export verification failure attribution, search retries, FFmpeg version-probe timeouts, and library empty-state / current-page selection handling.
- Keep modal focus contained, restore the invoking control, and suspend background shortcuts; expose keyboard navigation to part details across virtualized rows.
- Refresh only AVs changed by successful local trash operations when the prior scan is complete and clean, retaining original identities for unchanged parts and invalidating old tokens. Fall back to full scans for incomplete baselines; explicit refresh always scans the whole library.
- Validate and hash the same bounded metadata bytes in one read during part identity checks.
- Preserve UTF-8 BOM compatibility when parsing part metadata while hashing the complete original bytes; cover capture, move and restore with a BOM regression.
- Share operation result facts between live reports and persisted history while keeping retention limits and retry authorization separate.
- Run portable recovery, restart-history and keyboard Electron E2E tests from project-pinned dependencies in Windows/Ubuntu CI, with isolated fixtures and failure artifacts.
- Contain page rendering failures while preserving selections and in-flight task guards. Whole-renderer and initialization recovery now wait for main-process IPC calls and native dialogs to finish; unknown outcomes still require explicit verification after recovery.
- Isolate operation-state snapshot/event reconciliation from the application component without replaying completed or uncertain tasks.

### Diagnostics

- Preserve cancelled-export rollback inspection warnings in persisted task history (`needsInspection`), renderer toasts, and batch reports across restarts without misclassifying ordinary or structured cancellations.
- Fix diagnostic ZIP creation under long filenames and strengthen credential redaction for `Authorization`, `Cookie`, and quoted secrets; fix scan issue directory attribution.
- Preserve the latest 100 playback, export and application-trash task records for 30 days in the local profile. Show confirmed results, published output paths and bounded failure details after restart; interrupted records remain uncertain and never replay automatically. Preserve unreadable/future history files and report persistence failures without changing task results.
- Keep explicitly confirmed cancellation distinct from unknown outcomes in persisted task history.
- Preserve specific trash move/restore failure reasons and AV/part identities in task history across restarts, with bounded details and legacy-response fallbacks.
- Show readable scan and part-identity verification counts, with indeterminate progress when no percentage is available.
- Include scan gate wait, index construction, snapshot/identity capture, and first-page timings in diagnostic events. Add isolated renderer-recovery verification and a synthetic-fixture Host scan measurement script.

## [0.4.1] - 2026-09-24

This release is initially a public preview. Automated checks do not replace the real desktop acceptance matrix required before promotion.

### Reliability

- Isolate Host process callbacks and requests across restarts and shutdown.
- Confirm cancellation using terminal Host results; retain uncertain outcomes and guard against duplicate side effects.
- Renew playback preparation protection and use monotonic, phase-scoped progress for idle deadlines.
- Preempt superseded searches per renderer and ignore stale successes and failures.

### Added

- Preserve selections across pages and allow selecting parts across videos, with mutually exclusive video/part modes and a complete selection list.
- Move individual parts to the application trash, restore non-conflicting parts, and undo using the exact returned trash identities.
- Require source-bound consent before export audio transcoding, including cached artifacts and newly discovered fallback requirements.
- Verify actual staged export bytes and physical destination identities before publishing a complete batch.
- Add a real Electron/Host 10,000-video, 20,000-part verification fixture and documented local performance observations.
- Add Host protocol v3 scan issue details, root-bound location actions, structured playback/export outcomes and targeted retries.
- Add UTF-8 local playback playlists with persistent protection for every queue artifact, including queues larger than 64 items.
- Add release acceptance validation and a default-branch promotion workflow that checks the existing preview assets against recorded desktop results before promoting without a rebuild.

- Keep remembering the cache root and scanning on startup independently configurable; new configurations enable startup scanning, while existing settings retain their choices and legacy defaults. Schema-v1 users with a saved root still explicitly choose their migration behavior.
- Use opaque index tokens, bounded cache-summary pages, and lazily paged segment details in Host protocol v3; the renderer virtualizes cache rows and never materializes every segment during a scan.
- Add a stable `ci-required` summary job that fails unless privacy checks, the full build/test/package matrix, and Debian/Fedora installed-package smoke tests all succeed.

### Changed

- Remove the standalone CLI and CLI-only tests, documentation entry points, and release archives; retain the internal Desktop Host and shared processing/safety code.
- Publish four desktop packages: Windows NSIS and ZIP, Linux DEB and RPM. Acceptance schema v2 validates these assets separately from historical six-package schema v1 records.
- Export every selection, including one part, into a new batch/video/part directory hierarchy without overwriting earlier batches.
- Keep the selected system/mpv/VLC player instead of silently switching after a launch failure, and order playback by library order and part number.
- Allow read-only browsing and search during media preparation/export while preserving the submitted selection snapshot and guarding side effects.
- Require typed confirmation for Windows permanent trash cleanup; keep irreversible deletion disabled on Linux.
- Cache sorted index summaries and the eight most recently used search results; run cancellable searches outside the RPC reader.
- Use progress-based idle deadlines for media and disk work, with copy-byte and unknown-duration FFmpeg progress; keep short absolute deadlines for queries.
- Initially publish all release tags as previews, including stable-version tags.

- Keep startup lightweight by loading storage statistics and application-trash entries only when their pages are opened, instead of traversing those directories while the window connects.
- Validate a newly selected cache root with a non-persisting scan before committing the settings change, and retain that validated index instead of traversing the directory again; disabling root persistence now forgets it on the next launch while retaining the validated root for the current session.
- Publish multi-item media exports only after every item succeeds by staging the directory beside its destination and atomically moving it into place.

### Fixed

- Bind every Electron trash mutation to an explicit cache root, and require permanent cleanup to carry the complete non-empty entry snapshot shown by the UI; Core now validates that snapshot after acquiring the per-root cross-process mutation lock and deletes nothing when it is stale, cross-root, or incomplete.
- Prevent a persisted search keyword or an unbound process-local index from bypassing the startup-scan choice or exposing another root's cache rows after a renderer reload.
- Strip development, test, Host-path, FFmpeg, and .NET runtime injection variables before launching a packaged Desktop Host, while preserving only explicitly trusted smoke-test data paths.
- Require a locally overridden Windows FFmpeg archive to match the SHA-256 pinned in the bundled manifest before it can be extracted or executed.
- Make desktop search strictly latest-write-wins, keep domain and cancellation errors distinct from Host transport failure, and propagate cancellation for timeouts, renderer destruction, and every long-running Host IPC operation.
- Reject malformed or mismatched Host v3 initialization data, expose an explicit renderer bootstrap failure state, and make source/packaged smoke tests prove settings loading, startup scanning of a real fixture, and Host IPC end to end.
- Make Electron smoke tests fail closed on premature window shutdown, and exercise installed Debian/Fedora packages as an unprivileged user with a verified Chromium SUID or user-namespace sandbox.

## [0.4.0-rc.1] - 2026-08-27

### Added

- Add the MIT License and include it in CI and release artifacts.
- Export cached videos to ordinary MP4 files named after the video title, for a single page or a whole multi-selection, reusing the transcode cache so already-generated artifacts export instantly.
- Add a `trash` command group to the CLI (`list`, `restore`, `stats`, `purge`) backed by a new trash-entry enumeration API in Core.
- Add an Electron 44 desktop client with its embedded Chromium runtime, a React/TypeScript renderer, and a self-contained .NET 10 JSON-lines host.
- Harden packaged Electron binaries with a traversal-safe custom renderer protocol and fuses that disable file-protocol privileges, run-as-Node, `NODE_OPTIONS`, and main-process inspector arguments, require ASAR loading, and enable ASAR integrity where supported.
- Ship an application icon and show the product version on the Diagnostics page.
- Add empty-state guidance when the cache list has no rows.
- Scan automatically on startup when a cache directory is remembered, and right after one is picked.
- Filter the list as you type, submit with Enter, and treat an empty keyword as "show everything".
- Add keyboard shortcuts (F5 scan, Ctrl+F search, Delete, Ctrl+Z undo, Ctrl+E export, Esc cancel) and double-click-to-play on both desktop data tables.
- Show UP owner, BV id, and duration columns in the cache list.
- Warm up FFmpeg in the background at startup to reduce first-playback preparation latency.
- Suggest the intended command when an unknown command or `trash` sub-command is typed.
- Persist generated playback artifacts under LocalAppData and reuse them across application restarts.
- Add desktop transcode-cache statistics plus open, cleanup, and confirmed clear actions.
- Serialize same-artifact generation across processes and make lock waiting cancellable.
- Report progress for first-run FFmpeg download, verification, and extraction, with cancellation and safe retry support.
- Add desktop settings for transcode-cache retention days and capacity limits.
- Add confirmed permanent cleanup for application-managed trash entries on Windows.
- Add versioned v1 trash identity metadata and separate capacity statistics for metadata-verified entries and legacy entries without metadata.
- Add a second explicit confirmation before adopting and permanently deleting legacy name-only trash entries on Windows.
- Add a unified desktop storage overview for original cache, transcode artifacts, application trash, and reclaimable space.
- Add non-blocking startup and post-playback transcode-cache maintenance with session protection for launched artifacts.
- Add versioned settings loading and migration, corrupt-file backup, and read-only handling when a newer schema is already present at load time.
- Add diagnostic ZIP export with runtime, settings, FFmpeg, transcode-cache, session, and bounded recent-event snapshots; redact known roots, user-home paths, URLs, and named credentials in event messages.
- Add opt-in real FFmpeg integration tests for stream copy, AAC fallback, cancellation, cache reuse, and source invalidation.
- Add a manual release compatibility checklist for real Windows and GNOME/KDE XWayland sessions, including mandatory Fedora 43 coverage on at least one supported desktop.
- Add optional CI Authenticode signing inputs for the Electron executable, embedded .NET Host, and NSIS installer, and fail the Windows build when configured signing cannot complete.
- Extract and smoke the final Windows zip, then silently install, smoke, and uninstall the final NSIS package before CI or Release accepts it.

### Changed

- Replace the previous desktop front end with Electron 44 and its embedded Chromium runtime, keeping cache and media operations in a separately spawned, self-contained .NET 10 host.
- Publish native `win-x64` and `linux-x64` desktop packages: an NSIS installer for Windows and deb/rpm packages for Linux, alongside self-contained CLI archives.
- Define the 0.4.0 release target scope as Windows 10/11 x64 and XWayland sessions on Ubuntu 24.04+, Debian 13, and Fedora 43; native Wayland, Alpine, NixOS, Flatpak, Linux ARM64, and macOS are outside that scope.
- Require system `ffmpeg` and `ffprobe` on Linux, declare `ffmpeg`/`ffmpeg-free` package dependencies for deb/rpm, and disable irreversible deletion there until Unix physical-directory identity checks provide the same safety guarantee as Windows.
- **CLI `delete` now moves the cache to the application trash by default instead of deleting it permanently.** Permanent deletion requires the new `--permanent` flag, both paths ask for confirmation unless `--yes` is passed, and a non-interactive shell without `--yes` refuses to act. This closes the gap where the GUI deleted safely but one CLI command destroyed data with no confirmation.
- Accept `av`-prefixed ids (for example `av170001`) wherever the CLI takes an avid.
- Size buttons to their content so Chinese labels are never clipped when font metrics change.
- Copy both DASH streams when audio is AAC; for other codecs, copy video and convert only audio to AAC for player compatibility.
- Skip redundant video-duration probing when reliable duration metadata is already available.
- Set desktop playback-artifact retention to 30 days and the default size limit to 10 GB.
- Limit configurable playback-artifact retention to five years and capacity to 128 GB.
- Keep valid metadata-backed legacy trash entries manageable after the cache root is relocated; missing-metadata legacy entries remain excluded from normal cleanup.
- Keep v1 trash entries untouched in older builds that do not understand their identity format; use a v1-aware build to restore or purge them.
- Run startup cleanup after the renderer mounts, and refresh storage statistics after scans and trash mutations.
- Use one checked-in FFmpeg manifest for Windows runtime, CI, and Release, pinning the exact BtbN tag, asset, URL, and SHA-256 instead of a mutable latest download; Linux uses system `ffmpeg` and `ffprobe`.
- Prefer the verified bundle on Windows; Linux requires FFmpeg from the system `PATH`.

### Fixed

- Keep entries that survived a trash purge undoable; previously purging the trash cleared the entire undo list even for entries that were skipped or failed before deletion started.
- Reject cache entries whose JSON avid does not match their parent cache directory before any delete operation can target them.
- Avoid cache misses caused only by title or other display-metadata changes.
- Discard generated artifacts when their source media changes during FFmpeg processing.
- Prevent cleanup from deleting unmanaged files, reparse-point targets, or another process's active build artifact.
- Tolerate artifacts disappearing while another application instance is concurrently inspecting or clearing the cache.
- Reject incomplete FFmpeg downloads and extractions instead of reusing partial installations.
- Treat missing required metadata and out-of-range timestamps as invalid entries without aborting the full scan.
- Keep desktop delete and undo state serialized and bind undo batches to their original cache root.
- Prevent the desktop playback queue from advancing more than one item concurrently.
- Clear the Host's cached index after the persisted cache root or incomplete-cache setting changes.
- Reject zero-byte playback streams and serialize FFmpeg bootstrap across application processes.
- Validate persisted enum settings and return failure exit codes when CLI targets do not exist.
- Release per-artifact synchronization objects after playback materialization completes.
- Reject release versions that do not match the repository version metadata.
- Revalidate cleanup candidates after acquiring their artifact lock so a concurrently reused file is not deleted.
- Include managed build artifacts consistently in statistics, cleanup previews, cleanup results, and confirmed clear operations while preserving active builds.
- Tolerate concurrent transcode artifact build-to-final promotion during storage statistics.
- Prevent optional FFmpeg version metadata failures from breaking an otherwise successful initialization.
- Show cancellable preparation progress while waiting for another process to generate the same playback artifact, without showing it for an uncontended cache hit.
- Serialize trash move, restore, statistics, and purge operations per normalized cache root across application processes.
- Make trash moves, restores, and permanent deletion handle-bound on Windows, with atomic metadata precommit and repeated identity validation.
- Keep a root-level purge journal bound to the physical directory volume/file ID until entry deletion commits, so missing internal state, process interruption, same-name replacement, and late journal cleanup all fail closed or retry safely.
- Report permanently freed trash capacity as the actual net byte reduction, excluding temporary marker, metadata-recovery, and journal overhead.
- Write settings through unique temporary files, flush them to disk, and replace the target file afterward.
- Bound post-playback artifact protection by count, age, and configured capacity so a long session cannot indefinitely defeat cleanup.
- Report incomplete transcode-cache clearing when locked artifacts remain instead of showing a false success.
- Reject reparse-point cache, trash, and media paths before scanning, moving, restoring, purging, or probing them.
- Bound Host diagnostic history to 100 events and each recorded field to 4,096 characters.
- Keep first-run FFmpeg preparation compatible with stock Windows PowerShell 5.1 by using its basic web-request parser.
- Keep CI and Release on the SDK feature band required by `global.json` instead of floating to an incompatible future band.
- Pin FFmpeg to a month-end build covered by the provider's long-retention policy instead of an expiring daily build.
- Skip entries with negative sizes or out-of-range durations without aborting the scan, and saturate aggregate size/duration totals.
- Add CI smoke coverage for the self-contained CLI and .NET Host, Electron on Ubuntu 24.04 Xvfb, and installed deb/rpm packages in Debian 13/Fedora 43 Xvfb containers; validate native release payloads and checksums before publishing them.
- Keep native save-dialog selection and Host export in one main-process IPC operation so the renderer cannot submit an unapproved overwrite path.
- Bound renderer-to-Host requests to 1 MiB and return a structured error before any Host response exceeds the aligned 64 MiB protocol ceiling.
- Preserve bounded session-protected playback artifacts during confirmed transcode-cache clearing.
- Tolerate managed artifact directories disappearing or becoming briefly inaccessible during concurrent statistics, cleanup, and clear operations.
- Reject a cache root that is itself a symbolic link or directory junction before scanning, measuring, trashing, purging, or permanently deleting data.
- Refuse permanent deletion when an avid cache tree contains a symbolic link or directory junction.

## [0.3.0] - 2026-07-11

### Added

- Observable cache scan reports with invalid-entry and inaccessible-directory statistics.
- Cancellation and progress feedback for desktop scanning and search-index creation.
- Page-level playback queue with explicit next-item and clear-queue actions.
- Managed playback artifacts with deterministic reuse, atomic generation, and bounded cleanup.
- Desktop application trash with batch safe deletion and undo support.
- Persistent cache path, search, and player preferences.
- Storage-size and last-updated summaries in the desktop cache list.
- Independent playback regression test project and Windows CI workflow.
- Self-contained Windows release packaging with SHA256 checksums.

### Changed

- FFmpeg initialization is delayed until media processing is actually required.
- Desktop batch playback no longer launches all selected pages at once.
- Desktop deletion moves caches to the application trash; CLI deletion was permanent in this historical release.

[Unreleased]: https://github.com/yuweiyang9611/BiliBiliLocalCacheManager/compare/v0.4.0-rc.1...HEAD
[0.4.0-rc.1]: https://github.com/yuweiyang9611/BiliBiliLocalCacheManager/releases/tag/v0.4.0-rc.1
[0.3.0]: https://github.com/yuweiyang9611/BiliBiliLocalCacheManager/releases/tag/v0.3.0
