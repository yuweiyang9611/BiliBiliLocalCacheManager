import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AppSettings, CacheDetails, CacheEntry, DesktopCapabilities, DesktopInfo, HostHealth, OperationState, PlayerPreference, SearchRequest, SelectionTarget, StorageSnapshot, TrashEntry, TrashPage as TrashPageResult, ScanResult, MediaFailure, ExportConfirmation, ExportTranscodeRequirement } from '../shared/contracts';
import { DEFAULT_CACHE_PAGE_SIZE, defaultSettings, emptyStorage } from '../shared/contracts';
import { Icon, type IconName } from './components/Icon';
import { buildPlaybackRetryTargets } from './playback-retry-targets';
import { cacheManager } from './cache-manager';
import { errorCode } from '../shared/ipc-result';
import { cancellationWarning, isCancellationCode } from '../shared/cancellation';
import { OperationProgress } from './components/OperationProgress';
import { FailureList } from './components/FailureList';
import { ExportOutputActions } from './components/ExportOutputActions';
import { SelectionList } from './components/SelectionList';
import { ConfirmationDialog, type Confirmation } from './components/ConfirmationDialog';
import { useShortcuts } from './hooks/useShortcuts';
import { useLibrarySelection } from './hooks/useLibrarySelection';
import type { Page, Notice, Activity, CachePageState } from './ui-types';
import { safeName, dateStamp, formatBytes, diskOutcomeKind, diskOutcomeMessage, artifactCleanupMessage } from './display';
import { Modal } from './components/Common';
import { LibraryPage, type InterruptedSearch } from './pages/LibraryPage';
import { StoragePage } from './pages/StoragePage';
import { TrashPage } from './pages/TrashPage';
import { SettingsPage } from './pages/SettingsPage';
import { DiagnosticsPage } from './pages/DiagnosticsPage';
import { RenderBoundary, RendererRecovery } from './components/RenderBoundary';
import { observeOperationStates } from './operation-state-observer';
import { projectOperationResult } from '../shared/operation-result';
import type { TrashMoveResult, TrashRestoreResult, TrashPurgeResult } from '../shared/contracts';

type UndoDeleteBatch = { rootPath: string; entryIds: string[] };
type RootBoundState<T> = { rootPath: string | null; value: T; failed?: boolean };
type StorageState = { key: string; value: StorageSnapshot | null };
type LegacySettingsMigration = { rootPath: string };
type IndexBinding = { rootPath: string; includeIncomplete: boolean; indexToken: string };
type QueuedSearch = { revision: number; request: SearchRequest };
type BootstrapStatus = 'loading' | 'ready' | 'failed';
type StartupScanStatus = 'not-required' | 'running' | 'completed' | 'failed' | 'cancelled';
type BatchReport = {
  kind: 'play' | 'export'; rootPath: string; targets: SelectionTarget[];
  includeIncomplete: boolean; playerPreference: PlayerPreference;
  status: 'success' | 'partial' | 'failed' | 'cancelled' | 'unknown' | 'confirmation'; succeeded: number; failures: MediaFailure[];
  indexToken?: string;
  confirmationId?: string;
  transcodeRequirements?: ExportTranscodeRequirement[];
  outputPath?: string;
  taskId?: string;
  retryUnavailable?: string;
};

const initialCachePage: CachePageState = {
  offset: 0,
  pageSize: DEFAULT_CACHE_PAGE_SIZE,
  totalItems: 0,
  hasMore: false,
};

const navigation: Array<{ id: Page; label: string; icon: IconName }> = [
  { id: 'library', label: '缓存库', icon: 'library' },
  { id: 'storage', label: '存储概览', icon: 'storage' },
  { id: 'trash', label: '回收站', icon: 'trash' },
  { id: 'settings', label: '设置', icon: 'settings' },
  { id: 'diagnostics', label: '诊断', icon: 'diagnostics' },
];

export function App() {
  const [page, setPage] = useState<Page>('library');
  const [settings, setSettings] = useState<AppSettings>(defaultSettings);
  const [draftEdits, setDraftEdits] = useState<Partial<AppSettings>>({});
  const libraryEdits = useRef<Partial<AppSettings>>({});
  const draftSettings = { ...settings, ...draftEdits };
  const [canSaveSettings, setCanSaveSettings] = useState(true);
  const [items, setItems] = useState<CacheEntry[]>([]);
  const [cachePage, setCachePage] = useState<CachePageState>(initialCachePage);
  const [indexBinding, setIndexBinding] = useState<IndexBinding | null>(null);
  const [scanReport, setScanReport] = useState<ScanResult | null>(null);
  const [batchReport, setBatchReport] = useState<BatchReport | null>(null);
  const [diskReport, setDiskReport] = useState<{ rootPath: string; title: string; failures: MediaFailure[] } | null>(null);
  const [focusedDetails, setFocusedDetails] = useState<CacheDetails | null>(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [detailsOffset, setDetailsOffset] = useState(0);
  const [storageState, setStorageState] = useState<StorageState | null>(null);
  const [trashState, setTrashState] = useState<RootBoundState<TrashEntry[]>>({ rootPath: null, value: [] });
  const [trashSnapshot, setTrashSnapshot] = useState<TrashPageResult | null>(null);
  const [health, setHealth] = useState<HostHealth | null>(null);
  const [capabilities, setCapabilities] = useState<DesktopCapabilities>({ playback: true, exportMedia: true, cacheDetails: true, trashPurge: false, nativeWayland: false });
  const [desktop, setDesktop] = useState<DesktopInfo | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const selection = useLibrarySelection(items, focusedDetails);
  const { selectedIds, setSelectedIds, selectedSegmentIds, setSelectedSegmentIds, clearSelection, targets } = selection;
  const [selectionVisible, setSelectionVisible] = useState(false);
  const selectionItems = useMemo(() => selection.parts.length
    ? selection.parts.map(({ video, segment }) => ({ id: `${video.avid}:${segment.pageIndex}`, title: video.title,
      detail: `av${video.avid} · P${segment.pageIndex} ${segment.partName}` }))
    : selection.videos.map(video => ({ id: video.id, title: video.title, detail: `av${video.avid} · 索引中 ${video.pageCount ?? video.segmentCount} 个分 P` })),
  [selection.parts, selection.videos]);
  const [selectedTrashIds, setSelectedTrashIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>('正在连接 Desktop Host…');
  const [inspectionBusy, setInspectionBusy] = useState<string | null>(null);
  const inspectionInFlight = useRef(false);
  const [searching, setSearching] = useState(false);
  const [libraryQueryState, setLibraryQueryState] = useState<'idle' | 'pending' | InterruptedSearch>('idle');
  const [libraryResultsCleared, setLibraryResultsCleared] = useState(false);
  const [operationStates, setOperationStates] = useState<Record<string, OperationState>>({});
  const blockedOperations = useRef(false);
  const unresolved = Object.values(operationStates);
  const operationsBlocked = unresolved.some(state => state.sideEffects);
  const cancelling = unresolved.some(state => state.state === 'cancelling' || state.state === 'unconfirmed');
  const [initialized, setInitialized] = useState(false);
  const [bootstrapStatus, setBootstrapStatus] = useState<BootstrapStatus>('loading');
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [startupScanStatus, setStartupScanStatus] = useState<StartupScanStatus>('not-required');
  const [startupScanCount, setStartupScanCount] = useState(0);
  const [bootstrapError, setBootstrapError] = useState('');
  const [progressRevision, resetProgress] = useState(0);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [legacySettingsMigration, setLegacySettingsMigration] = useState<LegacySettingsMigration | null>(null);
  const [undoDeleteBatch, setUndoDeleteBatch] = useState<UndoDeleteBatch | null>(null);
  const noticeId = useRef(0);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchWasActive = useRef(false);
  const searchTimer = useRef<number | undefined>(undefined);
  const pendingSearch = useRef<QueuedSearch | null>(null);
  const latestSearchRevision = useRef(0);
  const displayedSearch = useRef<SearchRequest | null>(null);
  const activeSearch = useRef<SearchRequest | null>(null);
  const resumePendingSearch = useRef<() => void>(() => undefined);
  const operationInFlight = useRef(true);
  const allowReadOnly = useRef(false);
  const detailsRevision = useRef(0);
  const activeRootPath = settings.rootPath.trim();
  const storageKey = JSON.stringify([activeRootPath, settings.transcodeCacheRetentionDays, settings.transcodeCacheMaxSizeGigabytes]);
  const activeStorageKey = useRef(storageKey);
  useLayoutEffect(() => { activeStorageKey.current = storageKey; }, [storageKey]);
  const activeRootPathRef = useRef(activeRootPath);
  useLayoutEffect(() => { activeRootPathRef.current = activeRootPath; }, [activeRootPath]);
  const currentStorage = storageState?.key === storageKey ? storageState : null;
  const trash = trashState.rootPath === activeRootPath ? trashState.value : [];
  const hasActiveIndex = indexBinding?.rootPath === activeRootPath &&
    indexBinding.includeIncomplete === settings.includeIncomplete &&
    Boolean(indexBinding.indexToken);
  const currentIndexToken = hasActiveIndex ? indexBinding.indexToken : null;
  const reportHasCurrentIndex = batchReport?.indexToken === currentIndexToken;
  const currentSearchRequest: SearchRequest = {
    indexToken: indexBinding?.indexToken ?? '',
    offset: 0,
    pageSize: cachePage.pageSize,
    keyword: settings.keyword.trim(),
    matchMode: settings.matchMode,
    splitKeywords: settings.splitKeywords,
    anyKeywords: settings.anyKeywords,
    includePartName: settings.includePartName,
    includeOwnerName: settings.includeOwnerName,
    includeBvid: settings.includeBvid,
    includeAvid: settings.includeAvid,
    caseSensitive: settings.caseSensitive,
  };
  const searchContextRef = useRef({ hasActiveIndex, request: currentSearchRequest });
  useLayoutEffect(() => { searchContextRef.current = { hasActiveIndex, request: currentSearchRequest }; });

  const notify = useCallback((kind: Notice['kind'], message: string) => {
    const id = ++noticeId.current;
    setNotices((current) => [...current.slice(-3), { id, kind, message }]);
    setActivities((current) => [{ time: new Date(), kind, message }, ...current].slice(0, 50));
    window.setTimeout(() => setNotices((current) => current.filter((item) => item.id !== id)), 4_500);
  }, []);

  const replaceLibraryItems = useCallback((nextItems: CacheEntry[] = [], page?: CachePageState, preserveSelection = false) => {
    void cacheManager.cancelCacheDetails().catch(() => undefined);
    setItems(nextItems);
    setCachePage(page ?? { ...initialCachePage, totalItems: nextItems.length });
    setLibraryQueryState('idle');
    setLibraryResultsCleared(false);
    if (!preserveSelection) { clearSelection(); displayedSearch.current = null; }
    setFocusedId(null);
    setFocusedDetails(null);
    setDetailsOffset(0);
    detailsRevision.current += 1;
    setDetailsLoading(false);
  }, [clearSelection]);

  const discardSearch = useCallback(() => {
    window.clearTimeout(searchTimer.current);
    void cacheManager.cancelSearch().catch(() => undefined);
    activeSearch.current = null;
    setSearching(false);
    setLibraryQueryState('idle');
    latestSearchRevision.current += 1;
    pendingSearch.current = null;
  }, []);

  const invalidateIndex = useCallback(() => {
    discardSearch();
    setScanReport(null);
    searchWasActive.current = false;
    setIndexBinding(null);
    replaceLibraryItems();
  }, [discardSearch, replaceLibraryItems]);

  const clearLibrary = useCallback(() => {
    discardSearch();
    searchWasActive.current = Boolean(searchContextRef.current.request.keyword);
    replaceLibraryItems();
    setLibraryResultsCleared(true);
  }, [discardSearch, replaceLibraryItems]);

  const invalidateRootViews = useCallback(() => {
    setTrashSnapshot(null);
    setStorageState(null);
    setTrashState({ rootPath: null, value: [] });
    setSelectedTrashIds(new Set());
  }, []);

  const invalidateStorage = useCallback(() => {
    setStorageState(null);
  }, []);

  const bindStorage = useCallback((key: string, value: StorageSnapshot | null) => {
    if (activeStorageKey.current === key) setStorageState({ key, value });
  }, []);

  const bindTrash = useCallback((rootPath: string, value: TrashPageResult) => {
    if (activeRootPathRef.current === rootPath) {
      setTrashState({ rootPath, value: value.items });
      setTrashSnapshot(value);
    }
  }, []);

  const run = useCallback(async <T,>(label: string, operation: () => Promise<T>, browsing = false): Promise<T | undefined> => {
    if (blockedOperations.current) { notify('info', '上次操作结果尚未确认，请先核对结果。'); return undefined; }
    if (operationInFlight.current || inspectionInFlight.current) return undefined;
    operationInFlight.current = true;
    allowReadOnly.current = browsing;
    setBusy(label);
    try {
      return await operation();
    } catch (error) {
      if (isStaleIndexError(error)) {
        invalidateIndex();
        notify('info', '缓存索引已失效，请重新扫描。');
      } else if (errorCode(error) === 'stale_trash') {
        setTrashSnapshot(null);
        notify('info', '回收站快照已失效，请刷新后重试。');
      } else {
        notify(...errorNotice(error, '操作已取消。'));
      }
      return undefined;
    } finally {
      operationInFlight.current = false;
      allowReadOnly.current = false;
      setBusy(null);
      resetProgress(value => value + 1);
      resumePendingSearch.current();
    }
  }, [invalidateIndex, notify]);

  const inspect = useCallback(async <T,>(label: string, operation: () => Promise<T>): Promise<T | undefined> => {
    if (inspectionInFlight.current || (operationInFlight.current && !blockedOperations.current)) return undefined;
    inspectionInFlight.current = true;
    setInspectionBusy(label);
    try {
      return await operation();
    } catch (error) {
      if (errorCode(error) === 'stale_trash') setTrashSnapshot(null);
      notify(...errorNotice(error, '核对操作已取消。'));
      return undefined;
    } finally {
      inspectionInFlight.current = false;
      setInspectionBusy(null);
    }
  }, [notify]);

  const refreshAfterMutation = useCallback(async <T,>(operation: () => Promise<T>): Promise<T | null> => {
    try { return await operation(); }
    catch (error) {
      notify('info', '文件操作结果已保留，但刷新失败，请稍后重新核对：' + describeError(error));
      return null;
    }
  }, [notify]);

  const reportScan = useCallback((result: ScanResult, prefix = '') => {
    setScanReport(result);
    const errors = (result.invalidEntries ?? 0) + (result.inaccessibleDirectories ?? 0);
    notify(errors > 0 ? 'error' : result.hasWarnings ? 'info' : 'success',
      `${prefix}扫描完成，共发现 ${result.totalItems} 条缓存；损坏 ${result.invalidEntries ?? 0} 条，无法访问 ${result.inaccessibleDirectories ?? 0} 处，跳过未完成 ${result.skippedIncompleteEntries ?? 0} 条。`);
  }, [notify]);

  const applyScanResult = useCallback((rootPath: string, includeIncomplete: boolean, result: ScanResult, prefix = '') => {
    setIndexBinding({ rootPath, includeIncomplete, indexToken: result.indexToken });
    replaceLibraryItems(result.items, result);
    invalidateStorage();
    reportScan(result, prefix);
  }, [invalidateStorage, replaceLibraryItems, reportScan]);

  const restoreAndRescan = useCallback(async (rootPath: string, entryIds: string[], includeIncomplete: boolean) => {
    const result = entryIds.length ? await cacheManager.restoreTrash(rootPath, entryIds)
      : { restored: [], failed: [], cancelled: false, unprocessed: [] };
    if (result.restored.length > 0) invalidateIndex();
    const scanResult = result.restored.length && !result.cancelled
      ? await refreshAfterMutation(() => cacheManager.scan({ rootPath, includeIncomplete, persistSettings: false, incremental: true, offset: 0, pageSize: DEFAULT_CACHE_PAGE_SIZE }))
      : null;
    return { result, scanResult };
  }, [invalidateIndex, refreshAfterMutation]);

  useEffect(() => {
    let disposed = false;
    const observedStates = observeOperationStates(next => {
      blockedOperations.current = Object.values(next).some(state => state.sideEffects);
      setOperationStates(next);
    });
    const unsubscribeUnavailable = cacheManager.onHostUnavailable((message) => {
      setHealth(null);
      invalidateIndex();
      notify('error', message);
    });
    void (async () => {
      try {
        await observedStates.ready;
        if (disposed) return;
        const [initial, info] = await Promise.all([
          cacheManager.getInitialState(),
          cacheManager.getDesktopInfo(),
        ]);
        if (disposed) return;
        // Health is advisory and starts after the Host has completed cold startup.
        void cacheManager.health().then(value => { if (!disposed) setHealth(value); })
          .catch(error => { if (!disposed) notify('info', `运行环境检查暂不可用：${describeError(error)}`); });
        const loadedSettings = initial.settings;
        setSettings(loadedSettings);
        setCanSaveSettings(initial.settingsState.canSave);
        setSettingsLoaded(true);
        replaceLibraryItems(initial.items);
        setIndexBinding(null);
        setStorageState(null);
        setTrashState({ rootPath: null, value: [] });
        setCapabilities(initial.capabilities);
        setDesktop(info);
        notify('success', 'Desktop Host 已连接。');

        const legacyRootPath = loadedSettings.rootPath.trim();
        const requiresLegacyChoice = legacyRootPath.length > 0
          && typeof initial.settingsState.sourceSchemaVersion === 'number'
          && initial.settingsState.sourceSchemaVersion < 2;
        if (requiresLegacyChoice) {
          replaceLibraryItems();
          setLegacySettingsMigration({ rootPath: legacyRootPath });
        } else if (loadedSettings.scanOnStartup && legacyRootPath) {
          setStartupScanStatus('running');
          setBusy('正在自动扫描缓存…');
          try {
            const result = await cacheManager.scan({
              rootPath: legacyRootPath,
              includeIncomplete: loadedSettings.includeIncomplete,
              persistSettings: false,
              offset: 0,
              pageSize: DEFAULT_CACHE_PAGE_SIZE,
            });
            if (disposed) return;
            applyScanResult(legacyRootPath, loadedSettings.includeIncomplete, result);
            setStartupScanCount(result.totalItems);
            setStartupScanStatus('completed');
          } catch (error) {
            if (disposed) return;
            invalidateIndex();
            const cancelled = isCancellationError(error);
            setStartupScanStatus(cancelled ? 'cancelled' : 'failed');
            if (cancelled) notify(...errorNotice(error, '启动扫描已取消。'));
            else notify('error', `启动扫描失败：${describeError(error)}`);
          }
        }
        if (disposed) return;
        setBootstrapStatus('ready');
      } catch (error) {
        if (disposed) return;
        const [kind, message] = errorNotice(error, '初始化已取消。');
        setStartupScanStatus((current) => current === 'running' ? 'failed' : current);
        setBootstrapError(safeBootstrapError(message));
        setBootstrapStatus('failed');
        notify(kind, message);
      } finally {
        if (disposed) return;
        operationInFlight.current = false;
        setBusy(null);
        resetProgress(value => value + 1);
        setInitialized(true);
        resumePendingSearch.current();
      }
    })();
    return () => {
      disposed = true; unsubscribeUnavailable(); observedStates.dispose();
      void cacheManager.cancelSearch().catch(() => undefined);
    };
  }, [applyScanResult, invalidateIndex, notify, replaceLibraryItems]);

  const focusedItem = useMemo(
    () => items.find((item) => item.id === focusedId || item.avid === focusedId) ?? null,
    [focusedId, items],
  );
  useEffect(() => {
    if (!focusedItem || !indexBinding?.indexToken) {
      setFocusedDetails(null);
      setDetailsLoading(false);
      return;
    }
    const revision = ++detailsRevision.current;
    setFocusedDetails(null);
    setDetailsLoading(true);
    void (async () => {
      try {
        const result = await cacheManager.getCacheDetails({
          indexToken: indexBinding.indexToken,
          avid: focusedItem.avid,
          offset: detailsOffset,
          pageSize: DEFAULT_CACHE_PAGE_SIZE,
        });
        if (detailsRevision.current !== revision) return;
        setFocusedDetails(result);
      } catch (error) {
        if (detailsRevision.current !== revision) return;
        if (isStaleIndexError(error)) {
          invalidateIndex();
          notify('info', '缓存索引已失效，请重新扫描。');
        } else {
          notify(...errorNotice(error, '分段加载已取消。'));
        }
      } finally {
        if (detailsRevision.current === revision) setDetailsLoading(false);
      }
    })();
    return () => {
      detailsRevision.current += 1;
      void cacheManager.cancelCacheDetails().catch(() => undefined);
    };
  }, [detailsOffset, focusedItem, indexBinding?.indexToken, invalidateIndex, notify]);

  const persistSettings = useCallback(async (patch: Partial<AppSettings>) => {
    if (!canSaveSettings) return null;
    if (!Object.keys(patch).length) return settings;
    try {
      return await cacheManager.updateSettings(patch);
    } catch (error) {
      if (errorCode(error) !== 'settings_read_only') throw error;
      setCanSaveSettings(false);
      return null;
    }
  }, [canSaveSettings, settings]);

  const browse = useCallback(async () => {
    const completed = await run('正在验证缓存目录…', async () => {
      const rootPath = await cacheManager.chooseRootDirectory(settings.rootPath);
      if (!rootPath) return null;
      const normalizedRootPath = rootPath.trim();
      const result = await cacheManager.scan({
        rootPath: normalizedRootPath,
        includeIncomplete: settings.includeIncomplete,
        persistSettings: false,
        offset: 0,
        pageSize: DEFAULT_CACHE_PAGE_SIZE,
      });
      invalidateIndex();
      const saved = await persistSettings({ rootPath: normalizedRootPath, includeIncomplete: settings.includeIncomplete });
      return { result, rootPath: saved?.rememberRootPath ? saved.rootPath : normalizedRootPath, saved };
    });
    if (!completed) return;
    setSettings(current => ({ ...(completed.saved ?? current), ...libraryEdits.current, rootPath: completed.rootPath }));
    setDraftEdits(({ rootPath: _previousRoot, ...rest }) => rest);
    setUndoDeleteBatch(null);
    invalidateRootViews();
    const prefix = completed.saved ? '' : '设置文件只读，所选目录仅在本次会话使用。';
    applyScanResult(completed.rootPath, settings.includeIncomplete, completed.result, prefix);
  }, [applyScanResult, invalidateIndex, invalidateRootViews, persistSettings, run, settings.includeIncomplete, settings.rootPath]);

  const scan = useCallback(async (includeIncomplete = settings.includeIncomplete) => {
    if (!settings.rootPath.trim()) { notify('error', '请先选择 B 站缓存根目录。'); return; }
    const result = await run('正在扫描缓存…', async () => {
      const next = await cacheManager.scan({
        rootPath: activeRootPath,
        includeIncomplete,
        persistSettings: canSaveSettings,
        offset: 0,
        pageSize: DEFAULT_CACHE_PAGE_SIZE,
      });
      invalidateIndex();
      return next;
    });
    if (!result) return;
    if (includeIncomplete !== settings.includeIncomplete) {
      libraryEdits.current = { ...libraryEdits.current, includeIncomplete };
      setSettings(current => ({ ...current, includeIncomplete }));
      setDraftEdits(({ includeIncomplete: _previousMode, ...rest }) => rest);
    }
    applyScanResult(activeRootPath, includeIncomplete, result);
  }, [applyScanResult, activeRootPath, canSaveSettings, invalidateIndex, notify, run, settings.includeIncomplete]);

  const drainSearchQueue = useCallback(async () => {
    if ((operationInFlight.current && !allowReadOnly.current) || !pendingSearch.current) return;
    const queued = pendingSearch.current;
    pendingSearch.current = null;
    activeSearch.current = queued.request;
    setSearching(true);
    try {
      const result = await cacheManager.search(queued.request);
      const context = searchContextRef.current;
      if (queued.revision === latestSearchRevision.current && context.hasActiveIndex &&
          sameSearchRequest(context.request, queued.request)) {
        const sameDisplayedQuery = displayedSearch.current
          ? sameSearchRequest(displayedSearch.current, queued.request) : queued.request.keyword === '';
        replaceLibraryItems(result.items, result, sameDisplayedQuery);
        displayedSearch.current = queued.request;
      }
    } catch (error) {
      if (queued.revision !== latestSearchRevision.current || !searchContextRef.current.hasActiveIndex ||
          !sameSearchRequest(searchContextRef.current.request, queued.request)) return;
      if (isStaleIndexError(error)) {
        invalidateIndex();
        notify('info', '缓存索引已失效，请重新扫描。');
      } else {
        setLibraryQueryState({ status: isCancellationError(error) ? 'cancelled' : 'failed',
          displayedKeyword: displayedSearch.current?.keyword ?? '', offset: queued.request.offset });
        if (!isCancellationError(error)) notify('error', describeError(error));
      }
    } finally {
      if (queued.revision === latestSearchRevision.current) {
        activeSearch.current = null;
        setSearching(false);
      }
    }
  }, [invalidateIndex, notify, replaceLibraryItems]);
  useLayoutEffect(() => { resumePendingSearch.current = () => { void drainSearchQueue(); }; }, [drainSearchQueue]);

  const search = useCallback(async (offset = 0) => {
    if (!hasActiveIndex) {
      notify('info', '请先扫描当前缓存目录，再进行搜索。');
      return;
    }
    const request = { ...searchContextRef.current.request, offset };
    window.clearTimeout(searchTimer.current);
    searchWasActive.current = Boolean(request.keyword);
    const revision = ++latestSearchRevision.current;
    pendingSearch.current = { revision, request };
    setLibraryQueryState('pending');
    resumePendingSearch.current();
  }, [hasActiveIndex, notify]);

  useEffect(() => {
    if (!initialized || legacySettingsMigration || !hasActiveIndex) return;
    const hasKeyword = Boolean(settings.keyword.trim());
    if (!hasKeyword && !searchWasActive.current) return;
    const timer = window.setTimeout(() => { void search(); }, 350);
    searchTimer.current = timer;
    return () => window.clearTimeout(timer);
  }, [
    hasActiveIndex,
    indexBinding?.indexToken,
    initialized,
    legacySettingsMigration,
    search,
    settings.anyKeywords,
    settings.caseSensitive,
    settings.includeAvid,
    settings.includeBvid,
    settings.includeOwnerName,
    settings.includePartName,
    settings.keyword,
    settings.matchMode,
    settings.splitKeywords,
  ]);

  useEffect(() => {
    if (hasActiveIndex) return;
    if (indexBinding) {
      invalidateIndex();
      return;
    }
    latestSearchRevision.current += 1;
    pendingSearch.current = null;
    searchWasActive.current = false;
  }, [activeRootPath, hasActiveIndex, indexBinding, invalidateIndex, settings.includeIncomplete]);

  const cancelCurrentOperation = useCallback(async () => {
    if (activeSearch.current && !operationInFlight.current) {
      const offset = sameSearchRequest(activeSearch.current, searchContextRef.current.request) ? activeSearch.current.offset : 0;
      window.clearTimeout(searchTimer.current);
      latestSearchRevision.current += 1;
      pendingSearch.current = null;
      activeSearch.current = null;
      setSearching(false);
      setLibraryQueryState({ status: 'cancelled', displayedKeyword: displayedSearch.current?.keyword ?? '', offset });
      await cacheManager.cancelSearch().catch(error => notify('error', describeError(error)));
      return;
    }
    if (detailsLoading) {
      detailsRevision.current += 1;
      setDetailsLoading(false);
    }
    try {
      await cacheManager.cancel();
    } catch (error) {
      notify('error', describeError(error));
    }
  }, [detailsLoading, notify]);

  const updateSetting = useCallback(<K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    clearSelection();
    if (hasActiveIndex && key !== 'includeIncomplete' && (key === 'keyword' ? String(value).trim() || searchWasActive.current : settings.keyword.trim())) {
      setLibraryQueryState('pending');
    } else if (key === 'keyword' && !String(value).trim()) {
      setLibraryQueryState('idle');
    }
    libraryEdits.current = { ...libraryEdits.current, [key]: value };
    setSettings((current) => ({ ...current, [key]: value }));
    setDraftEdits(current => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, [clearSelection, hasActiveIndex, settings.keyword]);

  const play = useCallback(async (explicitTargets?: SelectionTarget[], retry?: BatchReport) => {
    if (retry && retry.indexToken !== currentIndexToken) return;
    const requestedTargets = explicitTargets ?? targets;
    if (requestedTargets.length === 0) { notify('info', '请先选择缓存或分段。'); return; }
    if (!activeRootPath) { notify('error', '当前没有有效的缓存根目录。'); return; }
    const context = { kind: 'play' as const, rootPath: retry?.rootPath ?? activeRootPath, targets: requestedTargets, indexToken: currentIndexToken ?? undefined,
      playerPreference: retry?.playerPreference ?? settings.playerPreference, includeIncomplete: retry?.includeIncomplete ?? settings.includeIncomplete };
    setBatchReport(null);
    const result = await run('正在准备播放…', async () => {
      try { return context.indexToken
        ? await cacheManager.play(context.rootPath, requestedTargets, context.playerPreference, context.includeIncomplete, context.indexToken)
        : await cacheManager.play(context.rootPath, requestedTargets, context.playerPreference, context.includeIncomplete); }
      catch (error) {
        setBatchReport({ ...context, ...thrownBatchOutcome(error) });
        throw error;
      }
    }, true);
    if (result) {
      const facts = projectOperationResult(result);
      const failures = facts.failures;
      let retryTargets: SelectionTarget[] = [];
      let retryUnavailable: string | undefined;
      try { retryTargets = buildPlaybackRetryTargets(failures); }
      catch (error) { retryUnavailable = describeError(error); }
      setBatchReport({ ...context, targets: retryTargets, retryUnavailable,
        status: facts.status === 'succeeded' ? 'success' : facts.status, succeeded: facts.succeeded, failures });
      notify(facts.status === 'failed' ? 'error' : facts.status === 'partial' ? 'info' : 'success', `已将 ${facts.succeeded} 个页面交给播放器，失败 ${facts.failed} 项。`);
    }
  }, [activeRootPath, currentIndexToken, notify, run, settings.includeIncomplete, settings.playerPreference, targets]);

  const exportMedia = useCallback(async (explicitTargets?: SelectionTarget[], retry?: BatchReport, confirmation?: ExportConfirmation) => {
    if (retry && retry.indexToken !== currentIndexToken) return;
    const requestedTargets = explicitTargets ?? targets;
    if (requestedTargets.length === 0) { notify('info', '请先选择要导出的缓存或分段。'); return; }
    if (!activeRootPath) { notify('error', '当前没有有效的缓存根目录。'); return; }
    const title = targets.length === 1 && focusedItem ? safeName(focusedItem.title) : `缓存导出-${dateStamp()}`;
    const context = { kind: 'export' as const, rootPath: retry?.rootPath ?? activeRootPath, targets: requestedTargets, indexToken: currentIndexToken ?? undefined,
      includeIncomplete: retry?.includeIncomplete ?? settings.includeIncomplete, playerPreference: settings.playerPreference };
    setBatchReport(null);
    const result = await run('正在导出 MP4…', async () => {
      try { return context.indexToken
        ? await cacheManager.exportMedia(context.rootPath, requestedTargets, `${title}.mp4`, context.includeIncomplete, confirmation, context.indexToken)
        : confirmation ? await cacheManager.exportMedia(context.rootPath, requestedTargets, `${title}.mp4`, context.includeIncomplete, confirmation)
        : await cacheManager.exportMedia(context.rootPath, requestedTargets, `${title}.mp4`, context.includeIncomplete); }
      catch (error) {
        setBatchReport({ ...context, ...thrownBatchOutcome(error) });
        throw error;
      }
    }, true);
    if (result) {
      const facts = projectOperationResult(result);
      const needsConfirmation = Boolean(result.confirmationId && result.transcodeRequirements?.length);
      const status = facts.status === 'confirmation' && !needsConfirmation ? 'failed' : facts.status;
      setBatchReport({ ...context, status: status === 'succeeded' ? 'success' : status,
        confirmationId: result.confirmationId, transcodeRequirements: result.transcodeRequirements,
        outputPath: facts.outputPath, taskId: result.taskId,
        succeeded: facts.succeeded, failures: facts.failures });
      notify(status === 'succeeded' ? 'success' : needsConfirmation || status === 'cancelled' ? 'info' : 'error', status === 'succeeded' ? `已导出：${facts.outputPath}`
        : needsConfirmation ? '本批尚未发布，需要确认转码。' : status === 'cancelled' ? '本批导出已取消。' : '本批导出未发布，请查看失败明细。');
    } else if (result === null) {
      setBatchReport({ ...context, status: 'cancelled', succeeded: 0, failures: [] });
    }
  }, [activeRootPath, currentIndexToken, focusedItem, notify, run, settings.includeIncomplete, targets]);

  const moveToTrash = useCallback(() => {
    const requestedTargets = targets.map(target => ({ ...target, ...(target.pageIndexes ? { pageIndexes: [...target.pageIndexes] } : {}) }));
    if (!requestedTargets.length) { notify('info', '请先选择要删除的缓存。'); return; }
    const rootPath = activeRootPath;
    if (!rootPath) { notify('error', '当前没有有效的缓存根目录。'); return; }
    const indexToken = indexBinding?.indexToken;
    if (!hasActiveIndex || !indexToken) { notify('info', '请先扫描当前缓存目录，再删除。'); return; }
    setConfirm({
      title: `移入回收站（${selection.videoCount} 个视频）`,
      body: `${selection.label}。${selectedSegmentIds.size ? '仅所选分 P 将移入回收站。' : '将移动整个视频目录，包括未完成或未被索引的内容。'}之后仍可恢复。`,
      items: selectionItems,
      destructive: true,
      action: () => { void (async () => {
        if (activeRootPathRef.current !== rootPath) {
          notify('error', '缓存根目录已变化，已取消移动到回收站。');
          return;
        }
        const completed = await run('正在移动到回收站…', async () => {
          const result = await cacheManager.moveToTrash(rootPath, indexToken, requestedTargets);
          if (result.moved.length > 0) invalidateIndex();
          const scanResult = result.moved.length > 0 && !result.cancelled
            ? await refreshAfterMutation(() => cacheManager.scan({ rootPath, includeIncomplete: settings.includeIncomplete, persistSettings: false, incremental: true, offset: 0, pageSize: DEFAULT_CACHE_PAGE_SIZE }))
            : null;
          return { result, scanResult };
        });
        if (!completed) return;
        clearSelection();
        invalidateRootViews();
        if (completed.scanResult) applyScanResult(rootPath, settings.includeIncomplete, completed.scanResult);
        if (completed.result.moved.length > 0) setUndoDeleteBatch(completed.result.entryIds?.length
          ? { rootPath, entryIds: completed.result.entryIds } : null);
        setDiskReport({ rootPath, title: '移入回收站', failures: diskFailureDetails(completed.result) });
        notify(diskOutcomeKind(completed.result), diskOutcomeMessage('移动', completed.result.moved.length, completed.result) + (completed.result.moved.length ? '可按 Ctrl+Z 撤销。' : ''));
      })(); },
    });
  }, [activeRootPath, applyScanResult, clearSelection, hasActiveIndex, indexBinding?.indexToken, invalidateIndex, invalidateRootViews, notify, refreshAfterMutation, run, selectedSegmentIds.size, selection.label, selection.videoCount, selectionItems, settings.includeIncomplete, targets]);

  useEffect(() => {
    invalidateRootViews();
    setUndoDeleteBatch((current) => current && current.rootPath !== activeRootPath ? null : current);
  }, [activeRootPath, invalidateRootViews]);

  const undoLastDelete = useCallback(async () => {
    const batch = undoDeleteBatch;
    if (!batch) { notify('info', '没有可撤销的删除操作。'); return; }
    if (batch.rootPath !== activeRootPath) {
      setUndoDeleteBatch(null);
      notify('info', '缓存根目录已变化，不能撤销之前目录中的删除。');
      return;
    }
    const rootPath = batch.rootPath;

    const completed = await run('正在撤销删除…', async () => {
      const { result: restoreResult, scanResult } = await restoreAndRescan(rootPath, batch.entryIds, settings.includeIncomplete);
      const restored = new Set(restoreResult.restored);
      return {
        restoreResult,
        scanResult,
        remainingEntryIds: batch.entryIds.filter(id => !restored.has(id)),
      };
    });
    if (!completed) return;
    setUndoDeleteBatch(completed.remainingEntryIds.length ? { rootPath, entryIds: completed.remainingEntryIds } : null);
    invalidateRootViews();
    if (completed.scanResult) {
      applyScanResult(rootPath, settings.includeIncomplete, completed.scanResult);
    }
    setDiskReport({ rootPath, title: '撤销删除', failures: diskFailureDetails(completed.restoreResult) });
    notify(diskOutcomeKind(completed.restoreResult), diskOutcomeMessage('撤销删除', completed.restoreResult.restored.length, completed.restoreResult));
  }, [applyScanResult, restoreAndRescan, activeRootPath, invalidateIndex, invalidateRootViews, notify, refreshAfterMutation, replaceLibraryItems, reportScan, run, settings.includeIncomplete, undoDeleteBatch]);

  const refreshStorage = useCallback(async (announce = true) => {
    await inspect('正在统计存储…', async () => {
      try {
        const value = await cacheManager.getStorage(activeRootPath);
        bindStorage(storageKey, value);
        if (announce) notify('success', '存储统计已刷新。');
      } catch (error) {
        bindStorage(storageKey, null);
        throw error;
      }
    });
  }, [activeRootPath, bindStorage, storageKey, notify, inspect]);

  const refreshTrash = useCallback(async (announce = true, offset = 0, snapshotToken?: string) => {
    const rootPath = activeRootPath;
    if (!rootPath) {
      setTrashState({ rootPath, value: [] });
      return;
    }
    await inspect('正在读取回收站…', async () => {
      try {
        const value = await cacheManager.getTrashPage(rootPath, { offset, pageSize: 100, snapshotToken });
        bindTrash(rootPath, value);
        setSelectedTrashIds(new Set());
        if (announce) notify('success', '回收站已刷新。');
      } catch (error) {
        if (rootPath === activeRootPathRef.current) {
          setTrashState({ rootPath, value: [], failed: true });
          setTrashSnapshot(null);
          setSelectedTrashIds(new Set());
        }
        throw error;
      }
    });
  }, [activeRootPath, bindTrash, notify, inspect]);

  useEffect(() => {
    if (!initialized || inspectionBusy || (busy && !operationsBlocked) || legacySettingsMigration) return;
    if (page === 'storage' && !currentStorage) void refreshStorage(false);
    if (page === 'trash' && trashState.rootPath !== activeRootPath) void refreshTrash(false);
  }, [activeRootPath, busy, currentStorage, initialized, inspectionBusy, legacySettingsMigration, operationsBlocked, page, refreshStorage, refreshTrash, trashState.rootPath]);

  const cleanupTranscodeCache = useCallback(async () => {
    const rootPath = activeRootPath;
    const completed = await run('正在按策略清理转码缓存…', async () => {
      const result = await cacheManager.cleanupTranscodeCache();
      return { result, snapshot: result.cancelled ? null : await refreshAfterMutation(() => cacheManager.getStorage(rootPath)) };
    });
    if (!completed) return;
    if (completed.snapshot) bindStorage(storageKey, completed.snapshot);
    else invalidateStorage();
    notify(completed.result.failedFileCount ? 'error' : completed.result.cancelled ? 'info' : 'success', artifactCleanupMessage('清理完成', completed.result));
  }, [activeRootPath, bindStorage, storageKey, invalidateStorage, notify, refreshAfterMutation, run]);

  const openTranscodeCache = useCallback(async () => {
    const opened = await inspect('正在打开转码缓存目录…', () => cacheManager.openTranscodeCache());
    if (opened) notify('success', '已打开受管转码缓存目录。');
  }, [notify, inspect]);

  const requestClearTranscodeCache = useCallback(() => {
    const rootPath = activeRootPath;
    setConfirm({
      title: '清空转码缓存',
      body: '将清空应用管理的转码产物，不会删除 B 站原始缓存。确认后系统还会再询问一次。',
      destructive: true,
      action: () => { void (async () => {
        const completed = await run('正在清空转码缓存…', async () => {
          const result = await cacheManager.clearTranscodeCache();
          if (!result) return null;
          return { result, snapshot: result.cancelled ? null : await refreshAfterMutation(() => cacheManager.getStorage(rootPath)) };
        });
        if (!completed) return;
        if (completed.snapshot) bindStorage(storageKey, completed.snapshot);
        else invalidateStorage();
        notify(completed.result.failedFileCount ? 'error' : completed.result.cancelled ? 'info' : 'success', artifactCleanupMessage('清空完成', completed.result));
      })(); },
    });
  }, [activeRootPath, bindStorage, storageKey, invalidateStorage, notify, refreshAfterMutation, run]);

  const resolveLegacySettingsMigration = useCallback(async (choice: 'scan' | 'remember' | 'forget') => {
    const migration = legacySettingsMigration;
    if (!migration) return;
    const patch: Partial<AppSettings> = choice === 'forget'
      ? { rootPath: '', rememberRootPath: false, scanOnStartup: false }
      : { rootPath: migration.rootPath, rememberRootPath: true, scanOnStartup: choice === 'scan' };
    const saved = await run('正在保存启动扫描选择…', async () => {
      const next = await cacheManager.updateSettings(patch);
      invalidateIndex();
      return next;
    });
    if (!saved) return;

    const sessionSettings = choice === 'forget' ? saved : { ...saved, rootPath: migration.rootPath };
    setSettings(sessionSettings);
    setDraftEdits({});
    setLegacySettingsMigration(null);
    setUndoDeleteBatch(null);
    invalidateRootViews();
    replaceLibraryItems();
    if (choice === 'forget') {
      setIndexBinding(null);
      notify('success', '已忘记旧缓存目录，启动时不会扫描。');
      return;
    }
    if (choice === 'remember') {
      notify('success', '已记住缓存目录；启动时不会自动扫描。');
      return;
    }

    const result = await run('正在扫描旧缓存目录…', () => cacheManager.scan({
      rootPath: migration.rootPath,
      includeIncomplete: sessionSettings.includeIncomplete,
      persistSettings: false,
      offset: 0,
      pageSize: DEFAULT_CACHE_PAGE_SIZE,
    }));
    if (!result) return;
    applyScanResult(migration.rootPath, sessionSettings.includeIncomplete, result, '已启用启动扫描。');
  }, [applyScanResult, restoreAndRescan, invalidateIndex, invalidateRootViews, invalidateStorage, legacySettingsMigration, notify, replaceLibraryItems, reportScan, run]);

  useShortcuts((event) => {
    if (event.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const uiBusy = Boolean(busy) || Boolean(inspectionBusy) || detailsLoading || searching || operationsBlocked;
      if (event.key === 'F5') { event.preventDefault(); if (!uiBusy) void scan(); }
      if (event.key === 'Escape' && uiBusy) { event.preventDefault(); void cancelCurrentOperation(); }
      if (event.ctrlKey && event.key.toLowerCase() === 'f') { event.preventDefault(); setPage('library'); window.setTimeout(() => searchInput.current?.focus(), 0); }
      if (event.ctrlKey && event.key.toLowerCase() === 'e') { event.preventDefault(); if (!uiBusy) void exportMedia(); }
      if (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'z' && !isEditable(event.target)) { event.preventDefault(); if (!uiBusy) void undoLastDelete(); }
      if (event.key === 'Delete' && page === 'library' && !isEditable(event.target) && !uiBusy) moveToTrash();
  });

  const uiBusy = Boolean(busy) || Boolean(inspectionBusy) || detailsLoading || searching || operationsBlocked;
  const focusCache = useCallback((item: CacheEntry) => {
    setDetailsOffset(0); setFocusedId(item.id);
  }, []);
  const inspectionDisabled = !initialized || Boolean(inspectionBusy) || (Boolean(busy) && !operationsBlocked);

  if (bootstrapStatus === 'failed') {
    return <div
      className="bootstrap-failure"
      data-renderer-ready="false"
      data-renderer-bootstrap="failed"
      data-settings-loaded={settingsLoaded ? 'true' : 'false'}
      data-startup-scan={startupScanStatus}
      data-startup-scan-count={startupScanCount}
      data-host-status={health?.status ?? 'unavailable'}
      data-bootstrap-error={bootstrapError}
    >
      <div className="bootstrap-failure-card" role="alert">
        <Icon name="warning" />
        <h1>桌面端初始化失败</h1>
        <p>{bootstrapError || 'Desktop Host 返回了无法使用的初始化数据。'}</p>
        <RendererRecovery label="重试初始化" />
      </div>
    </div>;
  }

  return (
    <div
      className="app-shell"
      data-renderer-ready={bootstrapStatus === 'ready' ? 'true' : 'false'}
      data-renderer-bootstrap={bootstrapStatus}
      data-settings-loaded={settingsLoaded ? 'true' : 'false'}
      data-startup-scan={startupScanStatus}
      data-startup-scan-count={startupScanCount}
      data-host-status={health?.status ?? 'unavailable'}
      data-bootstrap-error={bootstrapError}
    >
      <aside className="sidebar">
        <div className="brand"><div className="brand-mark"><Icon name="film" /></div><div><strong>缓存管理器</strong><span>Desktop</span></div></div>
        <nav aria-label="主导航">
          {navigation.map((item) => (
            <button key={item.id} className={page === item.id ? 'nav-item active' : 'nav-item'} onClick={() => setPage(item.id)}>
              <Icon name={item.icon} /><span>{item.label}</span>
              {item.id === 'trash' && (trashSnapshot?.totalItems ?? trash.length) > 0 && <b>{trashSnapshot?.totalItems ?? trash.length}</b>}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className={health?.status === 'ok' ? 'connection online' : health?.status === 'degraded' ? 'connection degraded' : 'connection offline'} />
          <div><strong>{health?.status === 'ok' ? '服务正常' : health?.status === 'degraded' ? '服务可用，环境待检查' : '服务未连接'}</strong><small>{desktop ? `Electron ${desktop.electronVersion} · ${desktop.displayBackend}` : '等待运行时信息'}</small></div>
        </div>
      </aside>

      <main className="workspace">
        <header className="topbar">
          <div><h1>{navigation.find((item) => item.id === page)?.label}</h1><p>{pageSubtitle(page)}</p></div>
          <div className="top-actions">
            {undoDeleteBatch && <button className="button secondary" onClick={() => void undoLastDelete()} disabled={uiBusy}><Icon name="restore" />撤销删除 <kbd>Ctrl+Z</kbd></button>}
            {(busy || inspectionBusy || searching || detailsLoading) && <button className="button ghost" disabled={cancelling} onClick={() => void cancelCurrentOperation()}><Icon name="stop" />{cancelling ? '正在取消' : '取消'}</button>}
            <button className="button primary" onClick={() => void scan()} disabled={uiBusy}><Icon name="scan" />扫描缓存 <kbd>F5</kbd></button>
          </div>
        </header>
        {unresolved.map(state => <section className="result-panel operation-state" role="status" key={state.requestId}>
          <h2>{state.state === 'unknown' ? '结果无法确认' : state.state === 'unconfirmed' ? '结果待确认' : '正在取消'}</h2>
          <p>{state.state === 'unknown' ? 'Host 已退出，操作可能已完成。请核对输出文件或缓存状态。'
            : state.state === 'unconfirmed' ? 'Host 尚未返回最终结果，仍在等待确认。请勿重复执行该操作。'
            : '已发送取消请求，正在等待 Host 的最终结果。'}</p>
          {state.state === 'unknown' && <button className="button secondary" onClick={() =>
            void cacheManager.acknowledgeUncertain(state.requestId).catch(error => notify('error', describeError(error)))}>
            <Icon name="check" />已核对结果</button>}
        </section>)}

        <OperationProgress revision={progressRevision} />

        <section className="page-content">
          <RenderBoundary scope="page" key={page}>
          {(page === 'library' || page === 'settings') && scanReport && <section className="result-panel" aria-label="扫描结果">
            <div className="panel-heading"><h2>扫描结果</h2><span>损坏 {scanReport.invalidEntries ?? 0} · 无法访问 {scanReport.inaccessibleDirectories ?? 0} · 跳过未完成 {scanReport.skippedIncompleteEntries ?? 0}
              {Boolean(scanReport.unavailablePartIdentities) && ` · 无法核验身份的分 P ${scanReport.unavailablePartIdentities}`}</span></div>
            {scanReport.issues.length > 0 && <details><summary>问题明细（{scanReport.issues.length}）</summary><ul className="result-list">
              {scanReport.issues.map((issue) => <li key={issue.id}><div><strong>{issue.kind}</strong><p>{issue.message}</p><code>{issue.path}</code></div>
                <button className="icon-button" title="打开所在目录" aria-label={`定位问题 ${issue.id + 1}`} disabled={uiBusy || indexBinding?.indexToken !== scanReport.indexToken}
                  onClick={() => void run('正在定位…', () => cacheManager.locateScanIssue(scanReport.indexToken, issue.id))}><Icon name="folder" /></button></li>)}
            </ul></details>}
            {scanReport.issuesTruncated && <p>仅展示前 100 条问题，汇总计数包含全部条目。</p>}
          </section>}
          {batchReport && batchReport.rootPath === activeRootPath && <section className="result-panel" aria-label="操作结果">
            <div className="panel-heading"><h2>{batchReport.kind === 'play' ? '播放' : '导出'}结果：{{ success: '全部成功', partial: '部分失败', failed: '失败', cancelled: '已取消', unknown: '结果无法确认', confirmation: '待确认转码' }[batchReport.status]}</h2>
              <button className="icon-button" title="关闭结果" aria-label="关闭操作结果" onClick={() => setBatchReport(null)}><Icon name="close" /></button></div>
            <p>{batchReport.kind === 'play' ? `已交给播放器 ${batchReport.succeeded} 项` : `已发布 ${batchReport.succeeded} 项`}，失败 {batchReport.failures.length} 项。</p>
            {batchReport.kind === 'export' && batchReport.status === 'success' && batchReport.outputPath &&
              <ExportOutputActions key={batchReport.taskId ?? batchReport.outputPath} taskId={batchReport.taskId} outputPath={batchReport.outputPath} />}
            {!reportHasCurrentIndex && batchReport.status !== 'success' && batchReport.targets.length > 0 &&
              <p>此报告对应的缓存索引已失效。请在当前缓存库重新选择目标。</p>}
            {reportHasCurrentIndex && batchReport.kind === 'export' && batchReport.status !== 'success' && batchReport.status !== 'unknown' && <p>本批导出未发布。重试将重新执行完整批次，并复用已生成的转码缓存。</p>}
            {batchReport.status === 'unknown' && <p>操作可能已经完成，请先核对输出文件或缓存状态。</p>}
            {batchReport.retryUnavailable && <p>{batchReport.retryUnavailable}</p>}
            {batchReport.failures.length > 0 && <FailureList failures={batchReport.failures} />}
            {batchReport.status === 'confirmation' && <>
              <SelectionList label="转码需求" items={(batchReport.transcodeRequirements ?? []).map(item => ({ id: item.approvalToken,
                title: `${item.title} · av${item.avid} P${item.pageIndex}`, detail: `${item.reason}；${item.impact}` }))} />
              <button className="button primary" disabled={uiBusy || !reportHasCurrentIndex} onClick={() => void exportMedia(batchReport.targets, batchReport,
                { id: batchReport.confirmationId!, approvals: batchReport.transcodeRequirements!.map(item => item.approvalToken) })}><Icon name="check" />确认转码并重试整批</button>
            </>}
            {batchReport.status !== 'success' && batchReport.status !== 'confirmation' && batchReport.targets.length > 0 && <button className="button secondary" disabled={uiBusy || !reportHasCurrentIndex}
              onClick={() => void (batchReport.kind === 'play' ? play(batchReport.targets, batchReport) : exportMedia(batchReport.targets, batchReport))}><Icon name="refresh" />{batchReport.kind === 'play' ? '重试未成功项目' : '重试完整批次'}</button>}
          </section>}
          {diskReport?.rootPath === activeRootPath && diskReport.failures.length > 0 && <section className="result-panel" aria-label="磁盘操作问题">
            <div className="panel-heading"><h2>{diskReport.title}问题</h2><button className="icon-button" title="关闭问题" aria-label="关闭磁盘问题" onClick={() => setDiskReport(null)}><Icon name="close" /></button></div>
            <FailureList failures={diskReport.failures} />
          </section>}
          {page === 'library' && targets.length > 0 && <section className="result-panel" aria-label="当前选择">
            <div className="panel-heading"><strong>{selection.label}</strong><div className="toolbar">
              <button className="button ghost" onClick={() => setSelectionVisible(true)}><Icon name="check" />查看已选清单</button>
              <button className="button ghost" onClick={clearSelection}><Icon name="close" />清空选择</button>
            </div></div>
          </section>}
          {page === 'library' && <LibraryPage
            settings={settings} updateSetting={updateSetting} browse={browse} search={search} searchInput={searchInput}
            items={items} selectedIds={selectedIds} setSelectedIds={setSelectedIds} focusedId={focusedId}
            focus={focusCache} focusedItem={focusedItem}
            focusedDetails={focusedDetails} detailsLoading={detailsLoading} detailsOffset={detailsOffset} setDetailsOffset={setDetailsOffset}
            selectedSegmentIds={selectedSegmentIds} setSelectedSegmentIds={setSelectedSegmentIds}
            cachePage={cachePage} pageTo={search} busy={uiBusy}
            readBusy={!initialized || Boolean(inspectionBusy) || (Boolean(busy) && !allowReadOnly.current)}
            play={play} exportMedia={exportMedia} moveToTrash={moveToTrash}
            clear={clearLibrary}
            resultState={!hasActiveIndex ? 'unscanned' : libraryQueryState !== 'idle' ? libraryQueryState
              : libraryResultsCleared ? 'cleared' : scanReport?.totalItems === 0 ? 'empty' : 'no-matches'}
            skippedIncomplete={scanReport?.indexToken === currentIndexToken ? scanReport.skippedIncompleteEntries ?? 0 : 0}
            scan={scan}
          />}
          {page === 'storage' && <StoragePage
            storage={currentStorage?.value ?? emptyStorage}
            status={!currentStorage ? 'waiting' : currentStorage.value ? 'ready' : 'failed'}
            settings={settings}
            busy={uiBusy}
            inspectionDisabled={inspectionDisabled}
            refresh={refreshStorage}
            cleanup={cleanupTranscodeCache}
            clear={requestClearTranscodeCache}
            open={openTranscodeCache}
          />}
          {page === 'trash' && <TrashPage entries={trash} snapshot={trashSnapshot}
            status={!activeRootPath ? 'no-root' : trashState.rootPath !== activeRootPath ? 'waiting' : trashState.failed ? 'failed' : 'ready'}
            pageTo={offset => void refreshTrash(false, offset, trashSnapshot?.snapshotToken)} selected={selectedTrashIds} setSelected={setSelectedTrashIds} busy={uiBusy || !trashSnapshot} inspectionDisabled={inspectionDisabled} canPurge={capabilities.trashPurge} refresh={refreshTrash} restore={() => {
            if (!selectedTrashIds.size) return notify('info', '请选择要恢复的条目。');
            const rootPath = trashState.rootPath;
            if (!rootPath || rootPath !== activeRootPath) return notify('error', '回收站内容与当前缓存目录不一致，请刷新后重试。');
            const entryIds = trash.filter((entry) => entry.isRestorable !== false && selectedTrashIds.has(entry.id)).map((entry) => entry.id);
            if (!entryIds.length) return notify('info', '请选择要恢复的条目。');
            void (async () => {
              const completed = await run('正在恢复缓存…', () => restoreAndRescan(rootPath, entryIds, settings.includeIncomplete));
              if (!completed) return;
              const restored = new Set(completed.result.restored);
              setDiskReport({ rootPath, title: '恢复', failures: diskFailureDetails(completed.result) });
              if (activeRootPathRef.current === rootPath) {
                setTrashState((current) => current.rootPath === rootPath
                  ? { rootPath, value: current.value.filter((entry) => !restored.has(entry.id)) }
                  : current);
              }
              invalidateStorage(); setSelectedTrashIds(new Set()); setUndoDeleteBatch(null);
              setTrashSnapshot(null);
              setTrashState({ rootPath: null, value: [] });
              if (completed.scanResult) {
                applyScanResult(rootPath, settings.includeIncomplete, completed.scanResult);
              }
              notify(diskOutcomeKind(completed.result), diskOutcomeMessage('恢复', completed.result.restored.length, completed.result));
            })();
          }} purge={(all) => setConfirm({
            title: (() => {
              const count = all ? (trashSnapshot?.totalItems ?? trash.length) : selectedTrashIds.size;
              return all ? `彻底清空回收站（${count} 项）` : `永久删除（${count} 项）`;
            })(),
            body: (() => {
              const chosen = all ? trash : trash.filter((entry) => selectedTrashIds.has(entry.id));
              return `缓存目录：${trashState.rootPath ?? '未加载'}；永久删除 ${all ? trashSnapshot?.totalItems ?? chosen.length : chosen.length} 项，共 ${formatBytes(all ? trashSnapshot?.totalSizeBytes ?? 0 : chosen.reduce((sum, entry) => sum + entry.sizeBytes, 0))}。此操作无法撤销。`;
            })(), destructive: true, requiredText: '永久删除',
            action: (confirmationText) => { void (async () => {
              const rootPath = trashState.rootPath;
              const chosen = all ? trash : trash.filter((entry) => selectedTrashIds.has(entry.id));
              const ids = chosen.map((entry) => entry.id);
              if (!rootPath || rootPath !== activeRootPathRef.current) { notify('error', '缓存根目录已变化，已取消永久删除。'); return; }
              if (!ids.length) { notify('info', '没有可永久删除的条目。'); return; }
              const completed = await run('正在永久删除…', async () => {
                const result = all && trashSnapshot
                  ? await cacheManager.purgeTrashSnapshot(rootPath, trashSnapshot.snapshotToken, confirmationText)
                  : await cacheManager.purgeTrash(rootPath, ids, confirmationText);
                if (!result) return null;
                return { result };
              });
              if (!completed) return;
              const purged = new Set(completed.result.purged);
              if (activeRootPathRef.current === rootPath) {
                setTrashState((current) => current.rootPath === rootPath
                  ? { rootPath, value: current.value.filter((entry) => !purged.has(entry.id)) }
                  : current);
              }
              invalidateStorage(); setSelectedTrashIds(new Set());
              setTrashSnapshot(null);
              setTrashState({ rootPath: null, value: [] });
              notify(diskOutcomeKind(completed.result), diskOutcomeMessage('永久删除', completed.result.purged.length, completed.result));
            })(); },
          })} />}
          {page === 'settings' && <SettingsPage installHint={(Object.keys(draftEdits) as (keyof AppSettings)[]).some(key => draftEdits[key] !== settings[key])
            ? '请先保存设置。' : confirm || batchReport?.status === 'confirmation' || blockedOperations.current || operationInFlight.current
              ? '请先完成当前操作或确认。' : ''} value={draftSettings} canSave={canSaveSettings}
            edit={patch => setDraftEdits(current => ({ ...current, ...patch }))} browse={async () => {
            const value = await run('正在选择缓存目录…', () => cacheManager.chooseRootDirectory(draftSettings.rootPath));
            if (value) setDraftEdits(current => ({ ...current, rootPath: value }));
          }} save={async () => {
            const candidate = { ...draftSettings, rootPath: draftSettings.rootPath.trim() };
            const submittedLibraryEdits = libraryEdits.current;
            const patch = { ...submittedLibraryEdits, ...draftEdits };
            if ('rootPath' in patch || patch.rememberRootPath) patch.rootPath = candidate.rootPath;
            const rootChanged = candidate.rootPath !== activeRootPath;
            const scanBehaviorChanged = candidate.includeIncomplete !== settings.includeIncomplete;
            const completed = await run(rootChanged ? '正在验证并切换缓存目录…' : '正在保存设置…', async () => {
              const scanResult = candidate.rootPath && (rootChanged || scanBehaviorChanged)
                ? await cacheManager.scan({
                  rootPath: candidate.rootPath,
                  includeIncomplete: candidate.includeIncomplete,
                  persistSettings: false,
                  offset: 0,
                  pageSize: DEFAULT_CACHE_PAGE_SIZE,
                })
                : null;
              if (scanResult) invalidateIndex();
              const saved = await persistSettings(patch);
              if ((rootChanged || scanBehaviorChanged) && !scanResult) invalidateIndex();
              const rootPath = saved?.rememberRootPath ? saved.rootPath : candidate.rootPath;
              const changes = saved ? { ...saved, rootPath } : { rootPath, includeIncomplete: candidate.includeIncomplete };
              return { changes, scanResult, sessionOnly: !saved };
            });
            if (!completed) return;
            // The library's search fields remain editable during a settings write.
            const newerEdits = { ...libraryEdits.current };
            for (const key of Object.keys(submittedLibraryEdits) as (keyof AppSettings)[]) {
              if (newerEdits[key] === submittedLibraryEdits[key]) delete newerEdits[key];
            }
            libraryEdits.current = newerEdits;
            setSettings(current => ({ ...current, ...completed.changes, ...newerEdits }));
            setDraftEdits({});
            if (completed.changes.rootPath !== activeRootPath) {
              setUndoDeleteBatch(null);
              invalidateRootViews();
            }
            const message = completed.sessionOnly ? '设置文件只读，目录和扫描选项仅在本次会话使用。' : '设置已保存。';
            if (completed.scanResult) {
              applyScanResult(completed.changes.rootPath, completed.changes.includeIncomplete, completed.scanResult, message);
            }
            if (!completed.changes.rootPath) {
              setIndexBinding(null);
              replaceLibraryItems();
              notify('success', message + '缓存根目录为空，列表已清空。');
              return;
            }
            if (!completed.scanResult) {
              notify('success', message);
            }
          }} busy={uiBusy} />}
          {page === 'diagnostics' && <DiagnosticsPage health={health} desktop={desktop} activities={activities} refresh={async () => {
            const value = await run('正在检查运行环境…', () => cacheManager.health());
            if (value) { setHealth(value); notify(value.status === 'ok' ? 'success' : 'error', '运行环境检查完成。'); }
          }} exportReport={async () => {
            const value = await run('正在导出诊断报告…', () => cacheManager.exportDiagnostics(`BLCM-diagnostics-${dateStamp()}.zip`, activeRootPath || undefined));
            if (value) notify('success', `诊断报告已导出：${value.outputPath}`);
          }} busy={uiBusy} />}
          </RenderBoundary>
        </section>

        <footer className="statusbar"><span>{inspectionBusy ?? busy ?? (detailsLoading ? '正在加载分段详情…' : items.length ? `当前显示 ${cachePage.offset + 1}–${cachePage.offset + items.length} / ${cachePage.totalItems} 条缓存，${selection.label} · ${formatBytes(selection.bytes)}` : '就绪')}</span><span>F5 扫描 · Ctrl+F 搜索 · Ctrl+Z 撤销 · Ctrl+E 导出 · Esc 取消</span></footer>
      </main>

      <div className="toast-stack" aria-live="polite">{notices.map((notice) => <div key={notice.id} className={`toast ${notice.kind}`}><Icon name={notice.kind === 'error' ? 'warning' : 'check'} /><span>{notice.message}</span></div>)}</div>
      {selectionVisible && <Modal title={selection.label} onClose={() => setSelectionVisible(false)}><SelectionList items={selectionItems} /></Modal>}
      {confirm && <ConfirmationDialog value={confirm} close={() => setConfirm(null)} />}
      {legacySettingsMigration && <Modal title="确认旧版缓存目录" onClose={() => undefined} closable={false}><p>旧版本记住了以下目录：</p><p className="migration-path">{legacySettingsMigration.rootPath}</p><p>请选择今后的启动行为。本次选择会保存，也可以稍后在“设置”中更改。</p><div className="modal-actions migration-actions"><button className="button ghost" disabled={Boolean(busy)} onClick={() => void resolveLegacySettingsMigration('forget')}>忘记目录</button><button className="button secondary" disabled={Boolean(busy)} onClick={() => void resolveLegacySettingsMigration('remember')}>仅记住，不扫描</button><button className="button primary" disabled={Boolean(busy)} onClick={() => void resolveLegacySettingsMigration('scan')}>启用并立即扫描</button></div></Modal>}
    </div>
  );
}


function isUnknownOutcome(error: unknown): boolean {
  return errorCode(error) === 'OUTCOME_UNKNOWN';
}
function diskFailureDetails(result: TrashMoveResult | TrashRestoreResult | TrashPurgeResult): MediaFailure[] {
  return projectOperationResult(result).failures;
}

// A request that threw has no per-item results. A cancellation lists a failure row only
// when the Host reported an explicit export rollback warning; an ordinary cancellation,
// plain or Electron-prefixed, is a confirmed outcome with nothing to inspect.
function thrownBatchOutcome(error: unknown): Pick<BatchReport, 'status' | 'succeeded' | 'failures'> {
  const failure = (message: string): MediaFailure[] => [{ avid: '', pageIndex: null, title: '', message }];
  if (isUnknownOutcome(error)) return { status: 'unknown', succeeded: 0, failures: failure(describeError(error)) };
  if (!isCancellationError(error)) return { status: 'failed', succeeded: 0, failures: failure(describeError(error)) };
  const warning = cancellationWarning(error);
  return { status: 'cancelled', succeeded: 0, failures: warning ? failure(warning) : [] };
}
function isCancellationError(error: unknown): boolean {
  return isCancellationCode(errorCode(error));
}
// Only the Host's explicit export rollback warning (a staging directory left for
// inspection) elevates a cancellation to an error with its own text; any other
// cancellation, prefixed or not, stays an informational notice.
function errorNotice(error: unknown, cancelledMessage: string): readonly [Notice['kind'], string] {
  if (!isCancellationError(error)) return ['error', describeError(error)];
  const warning = cancellationWarning(error);
  return warning ? ['error', warning] : ['info', cancelledMessage];
}
function isStaleIndexError(error: unknown): boolean {
  return errorCode(error) === 'stale_index';
}
function sameSearchRequest(left: SearchRequest, right: SearchRequest): boolean {
  return left.indexToken === right.indexToken &&
    left.pageSize === right.pageSize &&
    left.keyword === right.keyword &&
    left.matchMode === right.matchMode &&
    left.splitKeywords === right.splitKeywords &&
    left.anyKeywords === right.anyKeywords &&
    left.includePartName === right.includePartName &&
    left.includeOwnerName === right.includeOwnerName &&
    left.includeBvid === right.includeBvid &&
    left.includeAvid === right.includeAvid &&
    left.caseSensitive === right.caseSensitive;
}
function safeBootstrapError(error: string): string {
  return error
    .replace(/[A-Za-z]:\\[^\r\n]*/g, '[路径]')
    .replace(/\/(?:home|Users)\/[^\r\n]*/g, '[路径]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 300);
}
function describeError(error: unknown): string { if (error instanceof Error) return error.message; if (typeof error === 'string') return error; return '操作失败，请导出诊断报告查看详情。'; }
function pageSubtitle(page: Page): string { return ({ library: '扫描、查找和管理本地 B 站缓存', storage: '了解原始缓存、转码产物与回收站占用', trash: '恢复误删条目或安全地永久清理', settings: '调整扫描、播放和缓存维护偏好', diagnostics: '检查桌面运行时、媒体工具链和最近操作' })[page]; }
function isEditable(target: EventTarget | null): boolean { return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable); }
