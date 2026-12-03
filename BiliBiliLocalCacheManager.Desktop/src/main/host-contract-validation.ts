import path from 'node:path';
import type {
  AppSettings,
  ArtifactCleanupResult,
  CacheDetails,
  CacheEntry,
  CachePage,
  CacheSegment,
  DesktopCapabilities,
  HostHealth,
  InitialState,
  ScanResult,
  SettingsStateInfo,
  StorageArea,
  StorageSnapshot,
  TrashEntry,
  TrashMoveResult,
  TrashRestoreResult,
  TrashPurgeResult,
  MediaFailure,
  PlaybackBatchResult,
  ExportBatchResult,
  ExportTranscodeRequirement,
} from '../shared/contracts';
import {
  DESKTOP_HOST_PROTOCOL_VERSION,
  MAXIMUM_CACHE_PAGE_SIZE,
  MAXIMUM_SEARCH_KEYWORD_LENGTH,
} from '../shared/contracts';
import { isRecord } from './protocol';
import { boundedString, booleanValue, boundedInteger, pathValue } from './ipc-validation';

const maximumWireTextLength = 4096;

export function validateHostHealth(value: unknown): HostHealth {
  const source = record(value, 'health');
  assertProtocolVersion(source, 'health');
  const status = string(source.status, 'health.status');
  if (status !== 'ok' && status !== 'degraded') {
    invalid('health.status 必须是 ok 或 degraded');
  }
  if (source.warnings !== undefined) {
    stringArray(source.warnings, 'health.warnings', 1_000);
  }
  return source as unknown as HostHealth;
}

export function validateInitialState(value: unknown): InitialState {
  const source = record(value, 'initialState');
  assertProtocolVersion(source, 'initialState');
  return {
    protocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
    settings: validateAppSettings(source.settings, 'initialState.settings'),
    settingsState: settingsState(source.settingsState),
    items: array(source.items, 'initialState.items', MAXIMUM_CACHE_PAGE_SIZE).map((item, index) =>
      cacheEntry(item, `initialState.items[${index}]`)),
    storage: validateStorageSnapshot(source.storage, 'initialState.storage'),
    trash: array(source.trash, 'initialState.trash', 10_000).map((item, index) =>
      trashEntry(item, `initialState.trash[${index}]`)),
    capabilities: capabilities(source.capabilities),
  };
}

export function validateScanResult(value: unknown): ScanResult {
  const source = record(value, 'scan');
  const page = cachePage(source, 'scan');
  return {
    ...page,
    issues: array(source.issues, 'scan.issues', 100).map((value, index) => {
      const issue = record(value, 'scan.issues');
      const id = integer(issue.id, 'scan.issue.id', 0, 99);
      if (id !== index) invalid('scan.issue.id must match its position');
      return { id, kind: string(issue.kind, 'scan.issue.kind'), path: string(issue.path, 'scan.issue.path'), message: string(issue.message, 'scan.issue.message') };
    }),
    issuesTruncated: boolean(source.issuesTruncated, 'scan.issuesTruncated'),
    ...(source.rootPath === undefined ? {} : { rootPath: string(source.rootPath, 'scan.rootPath', 32_768) }),
    ...(source.includeIncomplete === undefined ? {} : { includeIncomplete: boolean(source.includeIncomplete, 'scan.includeIncomplete') }),
    ...(source.scannedAvidDirectories === undefined ? {} : { scannedAvidDirectories: integer(source.scannedAvidDirectories, 'scan.scannedAvidDirectories') }),
    ...(source.scannedSegmentDirectories === undefined ? {} : { scannedSegmentDirectories: integer(source.scannedSegmentDirectories, 'scan.scannedSegmentDirectories') }),
    ...(source.includedEntries === undefined ? {} : { includedEntries: integer(source.includedEntries, 'scan.includedEntries') }),
    ...(source.skippedIncompleteEntries === undefined ? {} : { skippedIncompleteEntries: integer(source.skippedIncompleteEntries, 'scan.skippedIncompleteEntries') }),
    ...(source.invalidEntries === undefined ? {} : { invalidEntries: integer(source.invalidEntries, 'scan.invalidEntries') }),
    ...(source.inaccessibleDirectories === undefined ? {} : { inaccessibleDirectories: integer(source.inaccessibleDirectories, 'scan.inaccessibleDirectories') }),
    ...(source.unavailablePartIdentities === undefined ? {} : { unavailablePartIdentities: integer(source.unavailablePartIdentities, 'scan.unavailablePartIdentities') }),
    ...(source.hasWarnings === undefined ? {} : { hasWarnings: boolean(source.hasWarnings, 'scan.hasWarnings') }),
    ...(source.completedAtUtc === undefined ? {} : { completedAtUtc: string(source.completedAtUtc, 'scan.completedAtUtc') }),
  };
}

export function validateScanIssueLocation(value: unknown) {
  const source = record(value, 'scan.issueLocation');
  return { path: absolutePath(source.path, 'scan.issueLocation.path') };
}

export function validateDiagnosticsExport(value: unknown) {
  const source = record(value, 'diagnostics.export');
  return { outputPath: absolutePath(source.outputPath, 'diagnostics.export.outputPath') };
}

function absolutePath(value: unknown, name: string): string {
  const result = pathValue(value, name, invalid);
  if (!isFullyQualifiedPath(result)) invalid(`${name} 必须是完整绝对路径`);
  return result;
}

function isFullyQualifiedPath(candidate: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  if (process.platform === 'win32') {
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(candidate);
  }
  return candidate.startsWith('/');
}

function mediaFailures(value: unknown): MediaFailure[] {
  return array(value, 'failures', 100_000).map((value) => {
    const failure = record(value, 'failure');
    return { avid: string(failure.avid, 'failure.avid', 64),
      pageIndex: failure.pageIndex === null || failure.pageIndex === undefined ? null : integer(failure.pageIndex, 'failure.pageIndex'),
      title: string(failure.title, 'failure.title'), message: string(failure.message, 'failure.message') };
  });
}

export function validatePlaybackBatchResult(value: unknown): PlaybackBatchResult {
  const source = record(value, 'play');
  return { queued: integer(source.queued, 'play.queued'), failures: mediaFailures(source.failures) };
}

export function validateExportBatchResult(value: unknown): ExportBatchResult {
  const source = record(value, 'export');
  const published = boolean(source.published, 'export.published');
  const outputPath = source.outputPath == null ? null : string(source.outputPath, 'export.outputPath', 32_768);
  const exportedCount = integer(source.exportedCount, 'export.exportedCount');
  const failures = mediaFailures(source.failures);
  const transcodeRequirements: ExportTranscodeRequirement[] = source.transcodeRequirements == null ? [] :
    array(source.transcodeRequirements, 'export.transcodeRequirements', 10_000).map(value => {
      const item = record(value, 'export.transcodeRequirement');
      const approvalToken = string(item.approvalToken, 'export.approvalToken', 64);
      if (!/^[0-9a-f]{64}$/.test(approvalToken) || item.processingKind !== 'audio-aac')
        invalid('export transcode approval or processing kind is invalid');
      return { avid: string(item.avid, 'export.avid', 64), pageIndex: integer(item.pageIndex, 'export.pageIndex'),
        title: string(item.title, 'export.title'), approvalToken, processingKind: 'audio-aac',
        reason: string(item.reason, 'export.reason'), impact: string(item.impact, 'export.impact') };
    });
  if (new Set(transcodeRequirements.map(item => item.approvalToken)).size !== transcodeRequirements.length)
    invalid('export transcode requirements are duplicated');
  if (published ? !outputPath || exportedCount === 0 || failures.length > 0 || transcodeRequirements.length > 0 : exportedCount !== 0 || outputPath !== null)
    invalid('export result is inconsistent');
  return { published, outputPath, exportedCount, failures, transcodeRequirements };
}

export function validateArtifactCleanupResult(value: unknown): ArtifactCleanupResult {
  const source = record(value, 'artifacts');
  return {
    deletedFileCount: integer(source.deletedFileCount, 'artifacts.deletedFileCount'),
    freedBytes: integer(source.freedBytes, 'artifacts.freedBytes', 0, Number.MAX_SAFE_INTEGER),
    failedFileCount: integer(source.failedFileCount, 'artifacts.failedFileCount'),
    remainingBytes: integer(source.remainingBytes, 'artifacts.remainingBytes', 0, Number.MAX_SAFE_INTEGER),
    ...(source.cancelled === undefined ? {} : { cancelled: boolean(source.cancelled, 'artifacts.cancelled') }),
    ...(source.unprocessedFileCount === undefined ? {} : { unprocessedFileCount: integer(source.unprocessedFileCount, 'artifacts.unprocessedFileCount') }),
    ...(source.remainingBytesEstimated === undefined ? {} : { remainingBytesEstimated: boolean(source.remainingBytesEstimated, 'artifacts.remainingBytesEstimated') }),
  };
}

export function validateTrashMoveResult(value: unknown): TrashMoveResult {
  const source = record(value, 'trash.move');
  const moved = diskIds(source.moved, 'trash.move.moved', 20_000);
  const entryIds = source.entryIds === undefined ? undefined : diskIds(source.entryIds, 'trash.move.entryIds', 20_000);
  const committedIds = new Set(entryIds);
  if (entryIds && (entryIds.length !== moved.length || committedIds.size !== entryIds.length))
    invalid('trash.move entry identities do not match moved items');
  const items = source.items === undefined ? undefined : array(source.items, 'trash.move.items', 20_000).map(value => {
    const item = record(value, 'trash.move.item');
    const succeeded = boolean(item.succeeded, 'trash.move.item.succeeded');
    const entryId = item.entryId == null ? undefined : diskIds([item.entryId], 'trash.move.item.entryId', 1)[0];
    if (succeeded && (!entryId || !committedIds.has(entryId))) invalid('trash.move item has no committed entry identity');
    if (!succeeded && entryId) invalid('trash.move failed item has an entry identity');
    return { avid: string(item.avid, 'trash.move.item.avid', 64), succeeded,
      ...(item.pageIndex == null ? {} : { pageIndex: integer(item.pageIndex, 'trash.move.item.pageIndex') }),
      ...(entryId === undefined ? {} : { entryId }),
      ...(item.error == null ? {} : { error: string(item.error, 'trash.move.item.error') }) };
  });
  if (items && entryIds && (items.filter(item => item.succeeded).length !== entryIds.length ||
      new Set(items.filter(item => item.succeeded).map(item => item.entryId)).size !== entryIds.length))
    invalid('trash.move item identities are inconsistent');
  return { moved, ...trashOutcome(source, 'trash.move', 20_000),
    ...(entryIds === undefined ? {} : { entryIds }), ...(items === undefined ? {} : { items }) };
}

export function validateTrashRestoreResult(value: unknown): TrashRestoreResult {
  const source = record(value, 'trash.restore');
  const items = source.items === undefined ? undefined : array(source.items, 'trash.restore.items', 20_000).map(value => {
    const item = record(value, 'trash.restore.item');
    return { entryId: diskIds([item.entryId], 'trash.restore.item.entryId', 1)[0],
      succeeded: boolean(item.succeeded, 'trash.restore.item.succeeded'),
      ...(item.avid == null ? {} : { avid: string(item.avid, 'trash.restore.item.avid', 64) }),
      ...(item.pageIndex == null ? {} : { pageIndex: integer(item.pageIndex, 'trash.restore.item.pageIndex') }),
      ...(item.error == null ? {} : { error: string(item.error, 'trash.restore.item.error') }) };
  });
  return { restored: diskIds(source.restored, 'trash.restore.restored', 20_000), ...trashOutcome(source, 'trash.restore', 20_000),
    ...(items === undefined ? {} : { items }) };
}

export function validateTrashPurgeResult(value: unknown): TrashPurgeResult {
  const source = record(value, 'trash.purge');
  return { purged: diskIds(source.purged, 'trash.purge.purged', 10_000), ...trashOutcome(source, 'trash.purge', 10_000) };
}

function trashOutcome(source: Record<string, unknown>, label: string, maximum: number) {
  return {
    failed: diskIds(source.failed, `${label}.failed`, maximum),
    ...(source.cancelled === undefined ? {} : { cancelled: boolean(source.cancelled, `${label}.cancelled`) }),
    ...(source.unprocessed === undefined ? {} : { unprocessed: diskIds(source.unprocessed, `${label}.unprocessed`, maximum) }),
  };
}

function diskIds(value: unknown, label: string, maximum: number): string[] {
  return array(value, label, maximum).map((value, index) => {
    const id = string(value, `${label}[${index}]`, 32_768);
    if (!id.trim() || id.includes('\0')) invalid(`${label}[${index}] must be a non-empty identifier`);
    return id;
  });
}

export function validateCachePage(value: unknown): CachePage {
  return cachePage(record(value, 'search'), 'search');
}

export function validateCacheDetails(value: unknown): CacheDetails {
  const source = record(value, 'cache.details');
  const indexToken = token(source.indexToken, 'cache.details.indexToken');
  const avid = string(source.avid, 'cache.details.avid', 64);
  const item = cacheEntry(source.item, 'cache.details.item');
  const pagination = paginationFields(source, 'cache.details');
  const segments = array(source.segments, 'cache.details.segments', MAXIMUM_CACHE_PAGE_SIZE)
    .map((segment, index) => cacheSegment(segment, `cache.details.segments[${index}]`));
  if (segments.length > pagination.pageSize || item.avid !== avid) {
    invalid('cache.details 的分段页或 avid 与摘要不一致');
  }
  assertPaginationInvariants(pagination, segments.length, 'cache.details');
  return { indexToken, avid, item, ...pagination, segments };
}

function cachePage(source: Record<string, unknown>, label: string): CachePage {
  const indexToken = token(source.indexToken, `${label}.indexToken`);
  const pagination = paginationFields(source, label);
  const items = array(source.items, `${label}.items`, MAXIMUM_CACHE_PAGE_SIZE)
    .map((item, index) => cacheEntry(item, `${label}.items[${index}]`));
  assertPaginationInvariants(pagination, items.length, label);
  return { indexToken, ...pagination, items };
}

function paginationFields(source: Record<string, unknown>, label: string) {
  const offset = integer(source.offset, `${label}.offset`);
  const pageSize = integer(source.pageSize, `${label}.pageSize`, 1, MAXIMUM_CACHE_PAGE_SIZE);
  const totalItems = integer(source.totalItems, `${label}.totalItems`);
  const hasMore = boolean(source.hasMore, `${label}.hasMore`);
  return { offset, pageSize, totalItems, hasMore };
}

function cacheEntry(value: unknown, label: string): CacheEntry {
  const source = record(value, label);
  if ('segments' in source) invalid(`${label} 不得携带 segments；请使用 cache.details`);
  return {
    id: string(source.id, `${label}.id`, 64),
    avid: string(source.avid, `${label}.avid`, 64),
    bvid: string(source.bvid, `${label}.bvid`),
    title: string(source.title, `${label}.title`),
    ownerName: string(source.ownerName, `${label}.ownerName`),
    durationSeconds: number(source.durationSeconds, `${label}.durationSeconds`),
    segmentCount: integer(source.segmentCount, `${label}.segmentCount`),
    ...(source.pageCount == null ? {} : { pageCount: integer(source.pageCount, `${label}.pageCount`, 0, integer(source.segmentCount, `${label}.segmentCount`)) }),
    sizeBytes: integer(source.sizeBytes, `${label}.sizeBytes`, 0, Number.MAX_SAFE_INTEGER),
    isAllCompleted: boolean(source.isAllCompleted, `${label}.isAllCompleted`),
    lastUpdated: nullableString(source.lastUpdated, `${label}.lastUpdated`),
  };
}

function cacheSegment(value: unknown, label: string): CacheSegment {
  const source = record(value, label);
  return {
    id: string(source.id, `${label}.id`),
    segmentKey: string(source.segmentKey, `${label}.segmentKey`),
    pageIndex: integer(source.pageIndex, `${label}.pageIndex`),
    partName: string(source.partName, `${label}.partName`),
    structureKind: string(source.structureKind, `${label}.structureKind`),
    materialKind: string(source.materialKind, `${label}.materialKind`),
    sizeBytes: integer(source.sizeBytes, `${label}.sizeBytes`, 0, Number.MAX_SAFE_INTEGER),
    durationSeconds: number(source.durationSeconds, `${label}.durationSeconds`),
    isPlayable: boolean(source.isPlayable, `${label}.isPlayable`),
    ...(source.directoryPath === undefined || source.directoryPath === null
      ? {}
      : { directoryPath: string(source.directoryPath, `${label}.directoryPath`, 32_768) }),
  };
}

export function validateAppSettings(value: unknown, label = 'settings.update'): AppSettings {
  const source = record(value, label);
  const matchMode = string(source.matchMode, `${label}.matchMode`);
  if (matchMode !== 'contains' && matchMode !== 'prefix' && matchMode !== 'exact') invalid(`${label}.matchMode 无效`);
  const playerPreference = string(source.playerPreference, `${label}.playerPreference`);
  if (playerPreference !== 'system' && playerPreference !== 'mpv' && playerPreference !== 'vlc') invalid(`${label}.playerPreference 无效`);
  return {
    rootPath: string(source.rootPath, `${label}.rootPath`, 32_768),
    rememberRootPath: boolean(source.rememberRootPath, `${label}.rememberRootPath`),
    scanOnStartup: boolean(source.scanOnStartup, `${label}.scanOnStartup`),
    includeIncomplete: boolean(source.includeIncomplete, `${label}.includeIncomplete`),
    keyword: string(source.keyword, `${label}.keyword`, MAXIMUM_SEARCH_KEYWORD_LENGTH),
    splitKeywords: boolean(source.splitKeywords, `${label}.splitKeywords`),
    anyKeywords: boolean(source.anyKeywords, `${label}.anyKeywords`),
    includePartName: boolean(source.includePartName, `${label}.includePartName`),
    includeOwnerName: boolean(source.includeOwnerName, `${label}.includeOwnerName`),
    includeBvid: boolean(source.includeBvid, `${label}.includeBvid`),
    includeAvid: boolean(source.includeAvid, `${label}.includeAvid`),
    caseSensitive: boolean(source.caseSensitive, `${label}.caseSensitive`),
    matchMode,
    playerPreference,
    transcodeCacheRetentionDays: integer(source.transcodeCacheRetentionDays, `${label}.transcodeCacheRetentionDays`, 1, 1_825),
    transcodeCacheMaxSizeGigabytes: integer(source.transcodeCacheMaxSizeGigabytes, `${label}.transcodeCacheMaxSizeGigabytes`, 1, 128),
  };
}

function settingsState(value: unknown): SettingsStateInfo {
  const source = record(value, 'initialState.settingsState');
  const schema = source.sourceSchemaVersion;
  if (schema !== null && schema !== undefined) integer(schema, 'initialState.settingsState.sourceSchemaVersion');
  return {
    canSave: boolean(source.canSave, 'initialState.settingsState.canSave'),
    sourceSchemaVersion: schema === undefined ? null : schema as number | null,
    ...(source.message === undefined || source.message === null
      ? {}
      : { message: string(source.message, 'initialState.settingsState.message') }),
  };
}

function capabilities(value: unknown): DesktopCapabilities {
  const source = record(value, 'initialState.capabilities');
  const nativeWayland = boolean(source.nativeWayland, 'initialState.capabilities.nativeWayland');
  if (nativeWayland !== false) invalid('initialState.capabilities.nativeWayland 必须为 false');
  return {
    playback: boolean(source.playback, 'initialState.capabilities.playback'),
    exportMedia: boolean(source.exportMedia, 'initialState.capabilities.exportMedia'),
    cacheDetails: boolean(source.cacheDetails, 'initialState.capabilities.cacheDetails'),
    trashPurge: boolean(source.trashPurge, 'initialState.capabilities.trashPurge'),
    nativeWayland,
  };
}

function assertPaginationInvariants(
  page: { offset: number; pageSize: number; totalItems: number; hasMore: boolean },
  itemCount: number,
  label: string,
): void {
  const remaining = Math.max(page.totalItems - page.offset, 0);
  const expectedItemCount = Math.min(page.pageSize, remaining);
  const expectedHasMore = page.offset < page.totalItems && page.pageSize < remaining;
  if (itemCount !== expectedItemCount) {
    invalid(`${label} 项数 ${itemCount} 与 offset/pageSize/totalItems 不一致`);
  }
  if (page.hasMore !== expectedHasMore) {
    invalid(`${label}.hasMore 与 offset/pageSize/totalItems 不一致`);
  }
}

export function validateStorageSnapshot(value: unknown, label = 'storage.get'): StorageSnapshot {
  const source = record(value, label);
  return {
    originalCache: storageArea(source.originalCache, `${label}.originalCache`),
    transcodeCache: storageArea(source.transcodeCache, `${label}.transcodeCache`),
    trash: storageArea(source.trash, `${label}.trash`),
    totalBytes: integer(source.totalBytes, `${label}.totalBytes`, 0, Number.MAX_SAFE_INTEGER),
    ...(source.policyReclaimableBytes == null ? {} : {
      policyReclaimableBytes: integer(source.policyReclaimableBytes, `${label}.policyReclaimableBytes`, 0, Number.MAX_SAFE_INTEGER),
    }),
    ...(source.measurementWarning == null ? {} : { measurementWarning: string(source.measurementWarning, `${label}.measurementWarning`) }),
    ...(source.lastMaintenanceSummary === undefined || source.lastMaintenanceSummary === null
      ? {}
      : { lastMaintenanceSummary: string(source.lastMaintenanceSummary, `${label}.lastMaintenanceSummary`) }),
  };
}

function storageArea(value: unknown, label: string): StorageArea {
  const source = record(value, label);
  return {
    bytes: integer(source.bytes, `${label}.bytes`, 0, Number.MAX_SAFE_INTEGER),
    itemCount: integer(source.itemCount, `${label}.itemCount`),
    ...(source.path === undefined || source.path === null ? {} : { path: string(source.path, `${label}.path`, 32_768) }),
  };
}

export function validateTrashPage(value: unknown): import('../shared/contracts').TrashPage {
  const source = record(value, 'trash.page');
  const offset = integer(source.offset, 'trash.page.offset');
  const pageSize = integer(source.pageSize, 'trash.page.pageSize', 1, 200);
  const totalItems = integer(source.totalItems, 'trash.page.totalItems', 0, 200_000);
  const items = array(source.items, 'trash.page.items', pageSize).map((item, index) => trashEntry(item, `trash.page.items[${index}]`));
  const hasMore = boolean(source.hasMore, 'trash.page.hasMore');
  if (items.length !== Math.min(pageSize, Math.max(0, totalItems - offset)) || hasMore !== (offset + items.length < totalItems))
    invalid('trash.page pagination mismatch');
  const snapshotToken = string(source.snapshotToken, 'trash.page.snapshotToken', 128);
  if (!snapshotToken) invalid('trash.page.snapshotToken is empty');
  return { snapshotToken, offset, pageSize, totalItems, hasMore, items,
    ...(source.canPurgeSnapshot === undefined ? {} : { canPurgeSnapshot: boolean(source.canPurgeSnapshot, 'trash.page.canPurgeSnapshot') }),
    totalSizeBytes: integer(source.totalSizeBytes, 'trash.page.totalSizeBytes', 0, Number.MAX_SAFE_INTEGER) };
}

export function validateTrashSnapshotPurgeResult(value: unknown): import('../shared/contracts').TrashPurgeResult {
  const source = record(value, 'trash.purgeSnapshot');
  return { purged: diskIds(source.purged, 'trash.purgeSnapshot.purged', 200_000), ...trashOutcome(source, 'trash.purgeSnapshot', 200_000) };
}

export function validateTrashList(value: unknown): TrashEntry[] {
  return array(value, 'trash.list', 1000).map((item, index) => trashEntry(item, `trash.list[${index}]`));
}

function trashEntry(value: unknown, label: string): TrashEntry {
  const source = record(value, label);
  return {
    id: string(source.id, `${label}.id`),
    avid: string(source.avid, `${label}.avid`, 64),
    title: string(source.title, `${label}.title`),
    sizeBytes: integer(source.sizeBytes, `${label}.sizeBytes`, 0, Number.MAX_SAFE_INTEGER),
    deletedAt: nullableString(source.deletedAt, `${label}.deletedAt`),
    ...(source.isRestorable === undefined ? {} : { isRestorable: boolean(source.isRestorable, `${label}.isRestorable`) }),
    ...(source.unavailableReason == null ? {} : { unavailableReason: string(source.unavailableReason, `${label}.unavailableReason`) }),
    ...(source.pageIndex == null ? {} : { pageIndex: integer(source.pageIndex, `${label}.pageIndex`) }),
    ...(source.originalPath === undefined || source.originalPath === null
      ? {}
      : { originalPath: string(source.originalPath, `${label}.originalPath`, 32_768) }),
  };
}

function assertProtocolVersion(source: Record<string, unknown>, label: string): void {
  if (source.protocolVersion !== DESKTOP_HOST_PROTOCOL_VERSION) {
    invalid(`${label}.protocolVersion 必须为 ${DESKTOP_HOST_PROTOCOL_VERSION}`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(`${label} 必须是对象`);
  return value;
}

function array(value: unknown, label: string, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid(`${label} 必须是最多 ${maximum} 项的数组`);
  return value;
}

function stringArray(value: unknown, label: string, maximum: number): string[] {
  return array(value, label, maximum).map((item, index) => string(item, `${label}[${index}]`));
}

function string(value: unknown, label: string, maximum = maximumWireTextLength): string {
  return boundedString(value, label, maximum, invalid);
}

function token(value: unknown, label: string): string {
  const result = string(value, label, 128);
  if (!result) invalid(`${label} 不能为空`);
  return result;
}

function nullableString(value: unknown, label: string): string | null {
  return value === null ? null : string(value, label);
}

function boolean(value: unknown, label: string): boolean {
  return booleanValue(value, label, invalid);
}

function number(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalid(`${label} 必须是非负有限数字`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0, maximum = 2_147_483_647): number {
  return boundedInteger(value, label, minimum, maximum, invalid);
}

function invalid(message: string): never {
  throw new TypeError(`Desktop Host 返回的数据无效：${message}。`);
}
