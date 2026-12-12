export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type MatchMode = 'contains' | 'prefix' | 'exact';
export type PlayerPreference = 'system' | 'mpv' | 'vlc';

export const DESKTOP_HOST_PROTOCOL_VERSION = 3 as const;
export const DEFAULT_CACHE_PAGE_SIZE = 100;
export const MAXIMUM_CACHE_PAGE_SIZE = 200;
export const MAXIMUM_SEARCH_KEYWORD_LENGTH = 500;

export interface AppSettings {
  rootPath: string;
  rememberRootPath: boolean;
  scanOnStartup: boolean;
  includeIncomplete: boolean;
  keyword: string;
  splitKeywords: boolean;
  anyKeywords: boolean;
  includePartName: boolean;
  includeOwnerName: boolean;
  includeBvid: boolean;
  includeAvid: boolean;
  caseSensitive: boolean;
  matchMode: MatchMode;
  playerPreference: PlayerPreference;
  transcodeCacheRetentionDays: number;
  transcodeCacheMaxSizeGigabytes: number;
}

export interface SettingsStateInfo {
  canSave: boolean;
  sourceSchemaVersion: number | null;
  message?: string;
}

export interface CacheSegment {
  id: string;
  segmentKey: string;
  pageIndex: number;
  partName: string;
  structureKind: string;
  materialKind: string;
  sizeBytes: number;
  durationSeconds: number;
  isPlayable: boolean;
  directoryPath?: string;
}

export interface CacheEntry {
  id: string;
  avid: string;
  bvid: string;
  title: string;
  ownerName: string;
  durationSeconds: number;
  segmentCount: number;
  pageCount?: number;
  sizeBytes: number;
  isAllCompleted: boolean;
  lastUpdated: string | null;
}

export interface CachePage {
  indexToken: string;
  offset: number;
  pageSize: number;
  totalItems: number;
  hasMore: boolean;
  items: CacheEntry[];
}

export interface CacheDetails {
  indexToken: string;
  avid: string;
  item: CacheEntry;
  offset: number;
  pageSize: number;
  totalItems: number;
  hasMore: boolean;
  segments: CacheSegment[];
}

export interface StorageArea {
  bytes: number;
  itemCount: number;
  path?: string;
  availableBytes?: number;
}

export interface StorageSnapshot {
  originalCache: StorageArea;
  transcodeCache: StorageArea;
  trash: StorageArea;
  totalBytes: number;
  policyReclaimableBytes?: number;
  measurementWarning?: string;
  lastMaintenanceSummary?: string;
}

export interface ArtifactCleanupResult {
  deletedFileCount: number;
  freedBytes: number;
  failedFileCount: number;
  remainingBytes: number;
  cancelled?: boolean;
  unprocessedFileCount?: number;
  remainingBytesEstimated?: boolean;
}

export interface TrashMoveItem { avid: string; pageIndex?: number; succeeded: boolean; entryId?: string; error?: string }
export interface TrashMoveResult { moved: string[]; failed: string[]; cancelled?: boolean; unprocessed?: string[]; entryIds?: string[]; items?: TrashMoveItem[] }
export interface TrashRestoreItem { entryId: string; avid?: string; pageIndex?: number; succeeded: boolean; error?: string }
export interface TrashRestoreResult { restored: string[]; failed: string[]; cancelled?: boolean; unprocessed?: string[]; items?: TrashRestoreItem[] }
export interface TrashPurgeResult { purged: string[]; failed: string[]; cancelled?: boolean; unprocessed?: string[] }

export interface TrashEntry {
  id: string;
  avid: string;
  title: string;
  sizeBytes: number;
  deletedAt: string | null;
  originalPath?: string;
  pageIndex?: number | null;
  isRestorable?: boolean;
  unavailableReason?: string;
}

export interface HostHealth {
  protocolVersion: typeof DESKTOP_HOST_PROTOCOL_VERSION;
  status: 'ok' | 'degraded';
  version?: string;
  runtime?: string;
  platform?: string;
  ffmpeg?: string;
  warnings?: string[];
}

export interface DesktopCapabilities {
  playback: boolean;
  exportMedia: boolean;
  cacheDetails: boolean;
  trashPurge: boolean;
  nativeWayland: false;
}

export interface InitialState {
  protocolVersion: typeof DESKTOP_HOST_PROTOCOL_VERSION;
  settings: AppSettings;
  settingsState: SettingsStateInfo;
  items: CacheEntry[];
  storage: StorageSnapshot;
  trash: TrashEntry[];
  capabilities: DesktopCapabilities;
}

export interface ScanResult extends CachePage {
  issues: ScanIssue[];
  issuesTruncated: boolean;
  rootPath?: string;
  includeIncomplete?: boolean;
  scannedAvidDirectories?: number;
  scannedSegmentDirectories?: number;
  includedEntries?: number;
  skippedIncompleteEntries?: number;
  invalidEntries?: number;
  inaccessibleDirectories?: number;
  unavailablePartIdentities?: number;
  hasWarnings?: boolean;
  completedAtUtc?: string;
}

export interface ScanIssue { id: number; kind: string; path: string; message: string }
export interface MediaFailure { avid: string; pageIndex: number | null; title: string; message: string }
export interface PlaybackBatchResult { queued: number; failures: MediaFailure[] }
export interface ExportTranscodeRequirement {
  avid: string;
  pageIndex: number;
  title: string;
  approvalToken: string;
  processingKind: 'audio-aac';
  reason: string;
  impact: string;
}
export interface ExportConfirmation { id: string; approvals: string[] }
export interface ExportBatchResult {
  outputPath: string | null;
  taskId?: string;
  exportedCount: number;
  failures: MediaFailure[];
  published: boolean;
  transcodeRequirements?: ExportTranscodeRequirement[];
  confirmationId?: string;
}

export interface SearchRequest {
  indexToken: string;
  offset: number;
  pageSize: number;
  keyword: string;
  matchMode: MatchMode;
  splitKeywords: boolean;
  anyKeywords: boolean;
  includePartName: boolean;
  includeOwnerName: boolean;
  includeBvid: boolean;
  includeAvid: boolean;
  caseSensitive: boolean;
}

export interface CacheDetailsRequest {
  indexToken: string;
  avid: string;
  offset: number;
  pageSize: number;
}

export interface SelectionTarget {
  avid: string;
  pageIndexes?: number[];
}

export interface HostProgress {
  phase?: 'scan' | 'copy' | 'measure' | 'prepare' | 'probe' | 'concat' | 'mux' | 'fallback' | 'download' | 'verify' | 'extract'
    | 'source-hash' | 'source-verify' | 'artifact-verify' | 'export-copy' | 'final-source-verify' | 'final-artifact-verify' | 'final-output-verify';
  requestId: string;
  operation: string;
  stage: string;
  percentage?: number;
  current?: number;
  total?: number;
  message?: string;
}

export type ProgressEvent = HostProgress | { requestId: string; finished: true };

export interface DesktopInfo {
  appVersion: string;
  electronVersion: string;
  chromiumVersion: string;
  nodeVersion: string;
  platform: 'win32' | 'linux';
  arch: 'x64';
  displayBackend: 'win32' | 'x11';
}

import type { UpdateAction, UpdateState } from './update';

export interface CacheManagerApi {
  update(action: UpdateAction): Promise<UpdateState>;
  onUpdateChanged(listener: (state: UpdateState) => void): () => void;
  getTaskHistory(): Promise<TaskHistorySnapshot>;
  accessExportOutput(taskId: string, action: 'open' | 'copy'): Promise<void>;
  onTaskHistoryChanged(listener: () => void): () => void;
  reloadWhenIdle(): Promise<boolean>;
  getTrashPage(rootPath: string, options?: { snapshotToken?: string; offset?: number; pageSize?: number }): Promise<TrashPage>;
  purgeTrashSnapshot(rootPath: string, snapshotToken: string, confirmationText: string): Promise<TrashPurgeResult | null>;
  cancelSearch(): Promise<boolean>;
  acknowledgeUncertain(requestId: string): Promise<boolean>;
  onOperationState(listener: (state: OperationState) => void): () => void;
  getOperationStates(): Promise<OperationState[]>;
  health(): Promise<HostHealth>;
  getInitialState(): Promise<InitialState>;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  chooseRootDirectory(defaultPath?: string): Promise<string | null>;
  scan(options: { rootPath: string; includeIncomplete: boolean; persistSettings?: boolean; incremental?: boolean; offset?: number; pageSize?: number }): Promise<ScanResult>;
  cancel(): Promise<boolean>;
  locateScanIssue(indexToken: string, issueId: number): Promise<boolean>;
  search(request: SearchRequest): Promise<CachePage>;
  getCacheDetails(request: CacheDetailsRequest): Promise<CacheDetails>;
  cancelCacheDetails(): Promise<boolean>;
  /** An empty root measures only global artifacts. Omitting the root uses the saved directory. */
  getStorage(rootPath?: string): Promise<StorageSnapshot>;
  cleanupTranscodeCache(): Promise<ArtifactCleanupResult>;
  clearTranscodeCache(): Promise<ArtifactCleanupResult | null>;
  openTranscodeCache(): Promise<boolean>;
  moveToTrash(rootPath: string, indexToken: string, targets: SelectionTarget[]): Promise<TrashMoveResult>;
  listTrash(rootPath: string): Promise<TrashEntry[]>;
  restoreTrash(rootPath: string, entryIds: string[]): Promise<TrashRestoreResult>;
  purgeTrash(rootPath: string, entryIds: string[], confirmationText: string): Promise<TrashPurgeResult>;
  play(rootPath: string, targets: SelectionTarget[], playerPreference: PlayerPreference, includeIncomplete: boolean, indexToken?: string): Promise<PlaybackBatchResult>;
  exportMedia(rootPath: string, targets: SelectionTarget[], suggestedName: string, includeIncomplete: boolean, confirmation?: ExportConfirmation, indexToken?: string): Promise<ExportBatchResult | null>;
  exportDiagnostics(suggestedName: string, rootPath?: string): Promise<{ outputPath: string } | null>;
  getDesktopInfo(): Promise<DesktopInfo>;
  onProgress(listener: (progress: ProgressEvent) => void): () => void;
  onHostUnavailable(listener: (message: string) => void): () => void;
}

export interface OperationState {
  requestId: string;
  operation: string;
  state: 'cancelling' | 'unconfirmed' | 'unknown' | 'settled';
  sideEffects: boolean;
}

export type TaskOperation = 'play' | 'export' | 'trash.move' | 'trash.restore' | 'trash.purge' | 'trash.purgeSnapshot';
export type TaskOutcome = 'running' | 'succeeded' | 'partial' | 'failed' | 'cancelled' | 'confirmation' | 'unknown';
export interface TaskHistoryEntry {
  id: string;
  operation: TaskOperation;
  status: TaskOutcome;
  startedAt: string;
  recordedAt?: string;
  rootPath?: string;
  outputPath?: string;
  summary: string;
  /** Set only when the summary is an actionable warning the user must inspect (an export staging directory left behind). */
  needsInspection?: true;
  succeeded: number;
  failed: number;
  unprocessed: number;
  failures: MediaFailure[];
}
export interface TaskHistorySnapshot { entries: TaskHistoryEntry[]; warning?: string }

export interface TrashPage {
  snapshotToken: string;
  canPurgeSnapshot?: boolean;
  offset: number;
  pageSize: number;
  totalItems: number;
  hasMore: boolean;
  totalSizeBytes: number;
  items: TrashEntry[];
}

export const defaultSettings: AppSettings = {
  rootPath: '',
  rememberRootPath: true,
  scanOnStartup: true,
  includeIncomplete: false,
  keyword: '',
  splitKeywords: true,
  anyKeywords: false,
  includePartName: false,
  includeOwnerName: true,
  includeBvid: true,
  includeAvid: true,
  caseSensitive: false,
  matchMode: 'contains',
  playerPreference: 'system',
  transcodeCacheRetentionDays: 30,
  transcodeCacheMaxSizeGigabytes: 10,
};

export const emptyStorage: StorageSnapshot = {
  originalCache: { bytes: 0, itemCount: 0 },
  transcodeCache: { bytes: 0, itemCount: 0 },
  trash: { bytes: 0, itemCount: 0 },
  totalBytes: 0,
};
