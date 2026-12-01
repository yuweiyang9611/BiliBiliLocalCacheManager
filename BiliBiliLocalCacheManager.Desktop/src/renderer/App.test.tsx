// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CacheDetails,
  CacheEntry,
  CacheManagerApi,
  CachePage,
  CacheSegment,
  InitialState,
  ScanResult,
} from '../shared/contracts';
import { defaultSettings, emptyStorage } from '../shared/contracts';
import { App } from './App';
import { IpcError } from '../shared/ipc-result';
import type { LibraryProps } from './pages/LibraryPage';

const renderFault = vi.hoisted(() => ({ library: false }));
vi.mock('./pages/LibraryPage', async importOriginal => {
  const original = await importOriginal<typeof import('./pages/LibraryPage')>();
  return { ...original, LibraryPage: (props: LibraryProps) => {
    if (renderFault.library) throw new Error('Injected page render failure');
    return <original.LibraryPage {...props} />;
  } };
});

const indexToken = 'index-token';
const longTrashId = 'D:/' + ('cache/'.repeat(180)) + '.BiliBiliLocalCacheManager-Trash/v2_100_example';
const initialSegments: CacheSegment[] = [{
  id: '100:1',
  segmentKey: '1',
  pageIndex: 1,
  partName: '第一集',
  structureKind: 'Dash',
  materialKind: 'AudioVideo',
  sizeBytes: 32 * 1024 * 1024,
  durationSeconds: 125,
  isPlayable: true,
}];
const initialItem: CacheEntry = {
  id: '100',
  avid: '100',
  bvid: 'BV1demo',
  title: '测试缓存',
  ownerName: '测试 UP',
  durationSeconds: 125,
  segmentCount: 1,
  sizeBytes: 32 * 1024 * 1024,
  isAllCompleted: true,
  lastUpdated: '2026-08-26T00:00:00Z',
};
const initial: InitialState = {
  protocolVersion: 3,
  settings: { ...defaultSettings, rootPath: 'D:\\Bilibili\\download', scanOnStartup: false },
  settingsState: { canSave: true, sourceSchemaVersion: 2 },
  items: [initialItem],
  storage: emptyStorage,
  trash: [],
  capabilities: { playback: true, exportMedia: true, cacheDetails: true, trashPurge: false, nativeWayland: false },
};

function createCachePage(
  items: CacheEntry[] = initial.items,
  overrides: Partial<ScanResult> = {},
): ScanResult {
  return {
    indexToken,
    issues: [],
    issuesTruncated: false,
    offset: 0,
    pageSize: 100,
    totalItems: items.length,
    hasMore: false,
    items,
    ...overrides,
  };
}

function createCacheDetails(
  segments: CacheSegment[] = initialSegments,
  overrides: Partial<CacheDetails> = {},
): CacheDetails {
  return {
    indexToken,
    avid: initialItem.avid,
    item: initialItem,
    offset: 0,
    pageSize: 100,
    totalItems: segments.length,
    hasMore: false,
    segments,
    ...overrides,
  };
}

function createApi(): CacheManagerApi {
  const api: CacheManagerApi = {
    update: async () => ({ status: 'idle', mode: 'manual', currentVersion: '1.0.0' }),
    onUpdateChanged: () => () => {},
    getTaskHistory: vi.fn().mockResolvedValue({ entries: [] }),
    accessExportOutput: vi.fn().mockResolvedValue(undefined),
    onTaskHistoryChanged: vi.fn().mockReturnValue(() => undefined),
    reloadWhenIdle: vi.fn().mockResolvedValue(true),
    getTrashPage: vi.fn().mockImplementation(async (rootPath, options) => {
      const items = await api.listTrash(rootPath);
      const offset = options?.offset ?? 0;
      const pageSize = options?.pageSize ?? 100;
      return { snapshotToken: 'trash-snapshot', offset, pageSize, totalItems: items.length, totalSizeBytes: items.reduce((n, x) => n + x.sizeBytes, 0), hasMore: offset + pageSize < items.length, items: items.slice(offset, offset + pageSize) };
    }),
    purgeTrashSnapshot: vi.fn().mockImplementation(async (rootPath, _snapshotToken, confirmationText) => api.purgeTrash(rootPath, (await api.listTrash(rootPath)).map(x => x.id), confirmationText)),
    health: vi.fn().mockResolvedValue({ protocolVersion: 3, status: 'ok', version: '1.0.0' }),
    getInitialState: vi.fn().mockResolvedValue(initial),
    updateSettings: vi.fn().mockImplementation(async (patch) => ({ ...initial.settings, ...patch })),
    chooseRootDirectory: vi.fn().mockResolvedValue(null),
    scan: vi.fn().mockResolvedValue(createCachePage()),
    locateScanIssue: vi.fn().mockResolvedValue(true),
    cancel: vi.fn().mockResolvedValue(true),
    cancelSearch: vi.fn().mockResolvedValue(true),
    acknowledgeUncertain: vi.fn().mockResolvedValue(true),
    onOperationState: vi.fn().mockReturnValue(() => undefined),
    getOperationStates: vi.fn().mockResolvedValue([]),
    search: vi.fn().mockResolvedValue(createCachePage()),
    getCacheDetails: vi.fn().mockResolvedValue(createCacheDetails()),
    cancelCacheDetails: vi.fn().mockResolvedValue(false),
    getStorage: vi.fn().mockResolvedValue(emptyStorage),
    cleanupTranscodeCache: vi.fn().mockResolvedValue({ deletedFileCount: 1, freedBytes: 1024, failedFileCount: 0, remainingBytes: 0 }),
    clearTranscodeCache: vi.fn().mockResolvedValue({ deletedFileCount: 1, freedBytes: 1024, failedFileCount: 0, remainingBytes: 0 }),
    openTranscodeCache: vi.fn().mockResolvedValue(true),
    moveToTrash: vi.fn().mockResolvedValue({ moved: [], failed: [] }),
    listTrash: vi.fn().mockResolvedValue([]),
    restoreTrash: vi.fn().mockResolvedValue({ restored: [], failed: [] }),
    purgeTrash: vi.fn().mockResolvedValue({ purged: [], failed: [] }),
    play: vi.fn().mockResolvedValue({ queued: 1, failures: [] }),
    exportMedia: vi.fn().mockResolvedValue(null),
    exportDiagnostics: vi.fn().mockResolvedValue(null),
    getDesktopInfo: vi.fn().mockResolvedValue({
      appVersion: '0.4.0',
      electronVersion: '44.0.0',
      chromiumVersion: '140.0.0',
      nodeVersion: '24.0.0',
      platform: 'linux',
      arch: 'x64',
      displayBackend: 'x11',
    }),
    onProgress: vi.fn().mockReturnValue(() => undefined),
    onHostUnavailable: vi.fn().mockReturnValue(() => undefined),
  };
  return api;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('desktop renderer', () => {
  async function renderScannedLibrary() {
    render(<App />);
    const scan = screen.getByRole('button', { name: /扫描缓存/ });
    await waitFor(() => expect(scan).not.toBeDisabled());
    fireEvent.click(scan);
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    await waitFor(() => expect(scan).not.toBeDisabled());
  }

  it.each(['play', 'export', 'confirmation'] as const)('keeps a %s report read-only after F5 publishes another index', async kind => {
    const failure = { avid: '100', pageIndex: 1, title: '失败分 P', message: '原媒体不可读' };
    vi.mocked(api.play).mockResolvedValue({ queued: 0, failures: [failure] });
    vi.mocked(api.exportMedia).mockResolvedValue(kind === 'confirmation' ? {
      published: false, outputPath: null, exportedCount: 0, failures: [], confirmationId: 'old-session',
      transcodeRequirements: [{ avid: '100', pageIndex: 1, title: '测试缓存', approvalToken: 'a'.repeat(64),
        processingKind: 'audio-aac', reason: '旧音轨需要转换', impact: '音频将重新编码' }],
    } : { published: false, outputPath: null, exportedCount: 0, failures: [failure] });
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: kind === 'play' ? '播放' : '导出' }));
    const action = await screen.findByRole('button', { name: kind === 'play' ? '重试未成功项目'
      : kind === 'confirmation' ? '确认转码并重试整批' : '重试完整批次' });
    expect(action).toBeEnabled();

    vi.mocked(api.scan).mockResolvedValue(createCachePage([{ ...initialItem, title: '刷新后的缓存' }], { indexToken: 'new-token' }));
    fireEvent.keyDown(window, { key: 'F5' });
    await screen.findByRole('checkbox', { name: '选择 刷新后的缓存' });
    expect(action).toBeDisabled();
    expect(screen.getByRole('region', { name: '操作结果' })).toHaveTextContent(kind === 'confirmation' ? '旧音轨需要转换' : '原媒体不可读');
    fireEvent.click(action);
    expect(kind === 'play' ? api.play : api.exportMedia).toHaveBeenCalledOnce();
    expect(screen.getByRole('checkbox', { name: '选择 刷新后的缓存' })).toBeInTheDocument();
  });

  it('keeps global action shortcuts behind an open confirmation and restores them after closing', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('选择 测试缓存'));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    vi.mocked(api.scan).mockClear();
    fireEvent.keyDown(window, { key: 'F5' });
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    await act(async () => {});
    expect(api.scan).not.toHaveBeenCalled();
    expect(api.exportMedia).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'F5' });
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
  });

  it('keeps bootstrap usable when advisory health times out', async () => {
    vi.mocked(api.health).mockRejectedValue(new IpcError('slow health', 'HOST_TIMEOUT'));
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector('[data-renderer-bootstrap]')).toHaveAttribute('data-renderer-bootstrap', 'ready'));
    expect(screen.queryByText('桌面端初始化失败')).not.toBeInTheDocument();
    expect(screen.getByText('运行环境检查暂不可用：slow health')).toBeInTheDocument();
  });

  it('does not wait for a pending health reply before allowing scans', async () => {
    const health = deferred<Awaited<ReturnType<CacheManagerApi['health']>>>();
    vi.mocked(api.health).mockReturnValue(health.promise);
    const { container } = render(<App />);
    await waitFor(() => expect(container.querySelector('[data-renderer-bootstrap]')).toHaveAttribute('data-renderer-bootstrap', 'ready'));
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    await act(async () => health.resolve({ protocolVersion: 3, status: 'ok', version: 'test' }));
  });

  it('pages trash by snapshot and confirms the full snapshot from a later page', async () => {
    const entries = Array.from({ length: 205 }, (_, n) => ({ id: `trash-${n}`, avid: String(n + 1), title: `Trash ${n}`, sizeBytes: 1, deletedAt: null }));
    vi.mocked(api.listTrash).mockResolvedValue(entries);
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, capabilities: { ...initial.capabilities, trashPurge: true } });
    vi.mocked(api.purgeTrashSnapshot).mockResolvedValue(null);
    render(<App />);
    await screen.findByText('服务正常');
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('Trash 0');
    expect(screen.queryByText('Trash 100')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByLabelText('回收站分页')).getByRole('button', { name: '下一页' }));
    await screen.findByText('Trash 100');
    expect(api.getTrashPage).toHaveBeenLastCalledWith(initial.settings.rootPath, { offset: 100, pageSize: 100, snapshotToken: 'trash-snapshot' });
    fireEvent.click(screen.getByRole('button', { name: '清空回收站' }));
    expect(screen.getByText('彻底清空回收站（205 项）')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '确认' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('输入确认文字'), { target: { value: '永久删除' } });
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(api.purgeTrashSnapshot).toHaveBeenCalledWith(initial.settings.rootPath, 'trash-snapshot', '永久删除'));
    expect(api.purgeTrash).not.toHaveBeenCalled();
  });
  let api: CacheManagerApi;
  let hostUnavailableListener: ((message: string) => void) | null;

  beforeEach(() => {
    renderFault.library = false;
    api = createApi();
    hostUnavailableListener = null;
    vi.mocked(api.onHostUnavailable).mockImplementation((listener) => {
      hostUnavailableListener = listener;
      return () => undefined;
    });
    Object.defineProperty(window, 'cacheManager', { configurable: true, value: api });
  });

  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('distinguishes an unscanned directory from an empty scan and can include skipped incomplete caches', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, items: [] });
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage([], { skippedIncompleteEntries: 3 }))
      .mockResolvedValueOnce(createCachePage([{ ...initialItem, isAllCompleted: false }]));
    render(<App />);
    const scan = await screen.findByRole('button', { name: '扫描当前目录' });
    await waitFor(() => expect(scan).toBeEnabled());
    expect(screen.getByRole('heading', { name: '尚未加载缓存' })).toBeInTheDocument();
    fireEvent.click(scan);
    expect(await screen.findByRole('heading', { name: '当前目录没有可显示的缓存' })).toBeInTheDocument();
    expect(screen.getByText(/本次扫描跳过了 3 条未完成缓存/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '未找到匹配缓存' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '包含未完成并扫描' }));
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(api.scan).toHaveBeenLastCalledWith(expect.objectContaining({ includeIncomplete: true }));
    expect(screen.getByLabelText('包含未完成缓存')).toBeChecked();
  });

  it.each([['failed', new Error('Scan failed')], ['cancelled', new IpcError('Cancelled', 'cancelled')]] as const)
  ('keeps the previous empty index and scan mode when including incomplete caches is %s', async (_kind, error) => {
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage([], { skippedIncompleteEntries: 3 }));
    vi.mocked(api.search).mockResolvedValue(createCachePage([]));
    await renderScannedLibrary();
    const pending = deferred<ScanResult>();
    vi.mocked(api.scan).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '包含未完成并扫描' }));
    expect(screen.getByLabelText('包含未完成缓存')).not.toBeChecked();
    expect(screen.getByRole('heading', { name: '当前目录没有可显示的缓存' })).toBeInTheDocument();
    await act(async () => pending.reject(error));
    expect(screen.getByRole('button', { name: '包含未完成并扫描' })).toBeEnabled();
    expect(screen.getByLabelText('包含未完成缓存')).not.toBeChecked();
    expect(screen.getByText(/本次扫描跳过了 3 条未完成缓存/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ indexToken })));
    expect(api.scan).toHaveBeenCalledTimes(2);
  });

  it('shows query progress before empty search results and clears the keyword without rescanning', async () => {
    await renderScannedLibrary();
    const pending = deferred<CachePage>();
    vi.mocked(api.search).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(createCachePage());
    const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.getByText('正在更新结果，当前显示上次查询内容。')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '未找到匹配缓存' })).not.toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => pending.resolve(createCachePage([])));
    expect(await screen.findByRole('heading', { name: '未找到匹配缓存' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除搜索词' }));
    expect(input).toHaveValue('');
    expect(input).toHaveFocus();
    expect(screen.getByRole('heading', { name: '正在查找缓存' })).toBeInTheDocument();
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(api.search).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: '', indexToken }));
    expect(api.scan).toHaveBeenCalledOnce();
  });

  it('restores the cleared-state action when a query is erased before its debounce starts', async () => {
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('button', { name: '清空结果' }));
    const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.change(input, { target: { value: 'short lived' } });
    expect(screen.getByRole('heading', { name: '正在查找缓存' })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.getByRole('heading', { name: '已清空显示结果' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新显示结果' }));
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(api.scan).toHaveBeenCalledOnce();
    expect(api.search).toHaveBeenCalledOnce();
  });

  it.each([['failed', new Error('Read failed'), '查询未完成', '重试查询'],
    ['cancelled', new IpcError('Cancelled', 'cancelled'), '查询已取消', '重新显示结果']] as const)
  ('offers recovery after an empty %s query without calling scan', async (_kind, error, heading, action) => {
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('button', { name: '清空结果' }));
    vi.mocked(api.search).mockRejectedValueOnce(error).mockResolvedValueOnce(createCachePage());
    fireEvent.click(screen.getByRole('button', { name: '重新显示结果' }));
    expect(await screen.findByRole('heading', { name: heading })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(api.scan).toHaveBeenCalledOnce();
  });

  it.each(['failure', 'host cancellation', 'user cancellation'] as const)(
    'identifies the displayed search after %s and retries the submitted filters', async mode => {
      const first = { ...initialItem, id: '101', avid: '101', title: '海洋纪录片' };
      const second = { ...initialItem, id: '202', avid: '202', title: '森林纪录片' };
      const interrupted = deferred<CachePage>();
      const resumed = deferred<CachePage>();
      vi.mocked(api.search).mockResolvedValueOnce(createCachePage([first]))
        .mockReturnValueOnce(interrupted.promise).mockReturnValueOnce(resumed.promise);
      await renderScannedLibrary();
      const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
      fireEvent.change(input, { target: { value: '海洋' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(await screen.findByLabelText('选择 海洋纪录片')).toBeVisible();

      fireEvent.change(input, { target: { value: '森林' } });
      fireEvent.change(screen.getByRole('combobox', { name: '匹配方式' }), { target: { value: 'prefix' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      const submitted = vi.mocked(api.search).mock.calls[1][0];
      expect(submitted).toMatchObject({ keyword: '森林', matchMode: 'prefix', indexToken, offset: 0 });
      if (mode === 'user cancellation') {
        fireEvent.click(screen.getByRole('button', { name: '取消' }));
      } else {
        await act(async () => interrupted.reject(mode === 'failure' ? new Error('读取失败') : new IpcError('Cancelled', 'cancelled')));
      }
      const reason = mode === 'failure' ? '查询失败' : '查询已取消';
      const message = `${reason}，当前仍显示上次搜索“海洋”的结果。`;
      expect(await screen.findByText(message)).toBeVisible();
      expect(input).toHaveValue('森林');
      expect(screen.getByLabelText('选择 海洋纪录片')).toBeVisible();

      fireEvent.click(screen.getByRole('button', { name: '重试查询' }));
      expect(api.search).toHaveBeenNthCalledWith(3, submitted);
      await act(async () => resumed.resolve(createCachePage([second])));
      if (mode === 'user cancellation') {
        await act(async () => interrupted.resolve(createCachePage([first])));
      }
      expect(screen.getByLabelText('选择 森林纪录片')).toBeVisible();
      expect(screen.queryByLabelText('选择 海洋纪录片')).not.toBeInTheDocument();
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '重试查询' })).not.toBeInTheDocument();
      expect(api.scan).toHaveBeenCalledOnce();
    },
  );

  it.each([['failed', new Error('Read failed')], ['cancelled', new IpcError('Cancelled', 'cancelled')]] as const)(
    'identifies a previous search with no matches after the next search is %s', async (kind, error) => {
      vi.mocked(api.search).mockResolvedValueOnce(createCachePage([])).mockRejectedValueOnce(error)
        .mockResolvedValueOnce(createCachePage([{ ...initialItem, title: '森林纪录片' }])).mockRejectedValueOnce(error);
      await renderScannedLibrary();
      const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
      fireEvent.change(input, { target: { value: '海洋' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      await screen.findByRole('heading', { name: '未找到匹配缓存' });
      fireEvent.change(input, { target: { value: '森林' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(await screen.findByText(/上次搜索“海洋”没有匹配缓存/)).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: '重试查询' }));
      expect(api.search).toHaveBeenNthCalledWith(3, expect.objectContaining({ keyword: '森林', offset: 0, indexToken }));
      expect(await screen.findByLabelText('选择 森林纪录片')).toBeVisible();

      fireEvent.click(screen.getByRole('button', { name: '清空结果' }));
      fireEvent.click(screen.getByRole('button', { name: '重新显示结果' }));
      expect(await screen.findByRole('heading', { name: kind === 'failed' ? '查询未完成' : '查询已取消' })).toBeVisible();
      expect(screen.queryByText(/上次搜索/)).not.toBeInTheDocument();
    },
  );

  it.each(['failed', 'cancelled'] as const)('retries the interrupted page after a %s page change', async mode => {
    const nextPage = { ...initialItem, id: '203', avid: '203', title: '第二页的视频' };
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage([initialItem], { pageSize: 1, totalItems: 2, hasMore: true }));
    const pending = deferred<CachePage>();
    vi.mocked(api.search).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(createCachePage([nextPage], { pageSize: 1, totalItems: 2, offset: 1 }));
    await renderScannedLibrary();
    const pager = screen.getByLabelText('缓存分页');
    fireEvent.click(within(pager).getByRole('button', { name: '下一页' }));
    if (mode === 'failed') await act(async () => pending.reject(new Error('翻页失败')));
    else fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(await screen.findByText(/当前仍显示未筛选的缓存列表/)).toBeVisible();
    expect(screen.getByLabelText('选择 测试缓存')).toBeVisible();
    expect(pager).toHaveTextContent('1–1 / 2');

    fireEvent.click(screen.getByRole('button', { name: '重试查询' }));
    expect(api.search).toHaveBeenNthCalledWith(2, expect.objectContaining({ keyword: '', offset: 1, pageSize: 1, indexToken }));
    if (mode === 'cancelled') await act(async () => pending.reject(new IpcError('Cancelled', 'cancelled')));
    expect(await screen.findByLabelText('选择 第二页的视频')).toBeVisible();
    expect(pager).toHaveTextContent('2–2 / 2');
    expect(screen.queryByRole('button', { name: '重试查询' })).not.toBeInTheDocument();
  });

  it('cancels a pending edit along with its old page request and retries the new search from page one', async () => {
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage([initialItem], { pageSize: 1, totalItems: 2, hasMore: true }));
    const oldPage = deferred<CachePage>();
    const edited = { ...initialItem, id: '302', avid: '302', title: '森林特辑' };
    vi.mocked(api.search).mockReturnValueOnce(oldPage.promise).mockResolvedValueOnce(createCachePage([edited]));
    await renderScannedLibrary();
    fireEvent.click(within(screen.getByLabelText('缓存分页')).getByRole('button', { name: '下一页' }));
    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: '森林' } });
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await act(async () => {
      oldPage.resolve(createCachePage([{ ...initialItem, title: '过期分页内容' }]));
      await new Promise(resolve => window.setTimeout(resolve, 400));
    });
    expect(api.search).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('选择 过期分页内容')).not.toBeInTheDocument();
    expect(screen.getByText('查询已取消，当前仍显示未筛选的缓存列表。')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重试查询' }));
    expect(api.search).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: '森林', offset: 0, indexToken }));
    expect(await screen.findByLabelText('选择 森林特辑')).toBeVisible();
  });

  it('keeps cleared results empty after both a pending search and its debounce deadline', async () => {
    await renderScannedLibrary();
    const delayed = deferred<CachePage>();
    vi.mocked(api.search).mockReturnValue(delayed.promise);
    const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.change(input, { target: { value: '测试' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.search).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: '清空结果' }));
    await act(async () => {
      delayed.resolve(createCachePage());
      await new Promise(resolve => window.setTimeout(resolve, 400));
    });
    expect(api.search).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText('选择 测试缓存')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '已清空显示结果' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新显示结果' }));
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(api.scan).toHaveBeenCalledOnce();
  });

  it('restores all rows when an Enter-submitted filter is cleared before the debounce deadline', async () => {
    const all = [initialItem, { ...initialItem, id: '101', avid: '101', title: '另一条' }];
    vi.mocked(api.scan).mockResolvedValue(createCachePage(all));
    vi.mocked(api.search).mockImplementation(async request => createCachePage(request.keyword ? [initialItem] : all));
    await renderScannedLibrary();
    const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.change(input, { target: { value: '测试' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByLabelText('选择 另一条')).not.toBeInTheDocument());
    fireEvent.change(input, { target: { value: '' } });
    expect(await screen.findByLabelText('选择 另一条')).toBeVisible();
    expect(api.search).toHaveBeenCalledTimes(2);
  });

  it('preserves the active library query and scan mode when saving an unrelated preference', async () => {
    api.update = vi.fn().mockResolvedValue({ status: 'downloaded', mode: 'auto', currentVersion: '1.0.0' });
    await renderScannedLibrary();
    fireEvent.click(screen.getByLabelText('包含未完成缓存'));
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledTimes(2));
    const query = '测试';
    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: query } });
    await waitFor(() => expect(api.search).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByLabelText('扫描时包含下载未完成的缓存')).toBeChecked();
    const install = await screen.findByRole('button', { name: '重启并安装' });
    expect(install).toBeEnabled();
    fireEvent.change(screen.getByRole('spinbutton', { name: /保留天数/ }), { target: { value: '1' } });
    expect(install).toBeDisabled();
    expect(screen.getByText('请先保存设置。')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({
      transcodeCacheRetentionDays: 1, includeIncomplete: true, keyword: query,
    }));
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号')).toHaveValue(query);
    expect(screen.getByLabelText('包含未完成缓存')).toBeChecked();
    expect(api.scan).toHaveBeenCalledTimes(2);
  });

  it('limits a pasted library query before searching or saving another preference', async () => {
    await renderScannedLibrary();
    const input = screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    const valid = '字'.repeat(500);
    fireEvent.change(input, { target: { value: valid + '尾' } });
    expect(input).toHaveValue(valid);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: valid })));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /保留天数/ }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('设置已保存。');
    expect(api.updateSettings).toHaveBeenCalledWith({ keyword: valid, transcodeCacheRetentionDays: 1 });
  });

  it('replaces the storage estimate after saving a new policy on the same root', async () => {
    vi.mocked(api.getStorage).mockResolvedValueOnce({ ...emptyStorage, policyReclaimableBytes: 1024 ** 3 })
      .mockResolvedValue({ ...emptyStorage, policyReclaimableBytes: 0 });
    render(<App />);
    await screen.findByLabelText('选择 测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await screen.findByText('按策略清理预计释放 1.00 GB');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: /保留天数/ }), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    expect(screen.queryByText('按策略清理预计释放 1.00 GB')).not.toBeInTheDocument();
    expect(await screen.findByText('按策略清理预计释放 0 MB')).toBeVisible();
    expect(api.getStorage).toHaveBeenCalledTimes(2);
  });

  it('preserves library input typed while a settings write is in flight for the next save', async () => {
    await renderScannedLibrary();
    const input = () => screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.change(input(), { target: { value: '旧词' } });
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const pending = deferred<InitialState['settings']>();
    vi.mocked(api.updateSettings).mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith({ keyword: '旧词' }));
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    fireEvent.change(input(), { target: { value: '新词' } });
    await act(async () => pending.resolve({ ...initial.settings, keyword: '旧词' }));
    expect(input()).toHaveValue('新词');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenLastCalledWith({ keyword: '新词' }));
  });

  it('applies the settings returned by the Host after a successful write', async () => {
    await renderScannedLibrary();
    vi.mocked(api.updateSettings).mockImplementationOnce(async patch => ({
      ...initial.settings, ...patch, transcodeCacheRetentionDays: 7,
    }));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const retention = screen.getByRole('spinbutton', { name: /保留天数/ });
    fireEvent.change(retention, { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await screen.findByText('设置已保存。');
    expect(retention).toHaveValue(7);
  });

  it('waits for an active inspection before loading trash, and retries a failed load only on request', async () => {
    render(<App />);
    await screen.findByLabelText('选择 测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await waitFor(() => expect(api.getStorage).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新统计' })).toBeEnabled());
    const delayed = deferred<typeof emptyStorage>();
    vi.mocked(api.getStorage).mockReturnValue(delayed.promise);
    vi.mocked(api.getTrashPage).mockRejectedValueOnce(new Error('读取失败'));
    fireEvent.click(screen.getByRole('button', { name: '刷新统计' }));
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    expect(screen.queryByText('回收站为空')).not.toBeInTheDocument();
    await act(async () => delayed.resolve(emptyStorage));
    expect(await screen.findByText('回收站读取失败')).toBeVisible();
    expect(screen.queryByText('回收站为空')).not.toBeInTheDocument();
    expect(api.getTrashPage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('回收站为空')).toBeVisible();
    expect(api.getTrashPage).toHaveBeenCalledTimes(2);
  });

  it('uses a validated root for this session when Host settings are read-only', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial, items: [], settings: { ...initial.settings, rootPath: '' },
      settingsState: { canSave: false, sourceSchemaVersion: 3 },
    });
    const rootPath = '/data/download ';
    vi.mocked(api.chooseRootDirectory).mockResolvedValue(rootPath);
    vi.mocked(api.updateSettings).mockRejectedValue(new IpcError('future schema', 'settings_read_only'));
    render(<App />);
    const browse = screen.getByRole('button', { name: '浏览缓存目录' });
    await waitFor(() => expect(browse).toBeEnabled());
    fireEvent.click(browse);
    expect(await screen.findByLabelText('选择 测试缓存')).toBeVisible();
    expect(screen.getByLabelText('缓存根目录')).toHaveValue(rootPath);
    expect(api.updateSettings).not.toHaveBeenCalled();
    expect(screen.getByText(/仅在本次会话使用/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.scan).mock.calls.every(([request]) => request.rootPath === rootPath && request.persistSettings === false)).toBe(true);
  });

  it('keeps storage scoped to a cleared read-only session root after cleanup', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial, settingsState: { canSave: false, sourceSchemaVersion: 3 },
    });
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue(initial.settings.rootPath), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '应用到本次会话' }));
    await screen.findByText(/缓存根目录为空，列表已清空/);
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await screen.findByText('合计占用');
    expect(api.getStorage).toHaveBeenCalledWith('');
    fireEvent.click(screen.getByRole('button', { name: '按策略清理' }));
    await waitFor(() => expect(api.getStorage).toHaveBeenCalledTimes(2));
    expect(api.getStorage).toHaveBeenLastCalledWith('');
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it('recovers a failed page during export without replaying the task or losing its guard', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exporting = deferred<Awaited<ReturnType<CacheManagerApi['exportMedia']>>>();
    vi.mocked(api.exportMedia).mockReturnValue(exporting.promise);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择 测试缓存' }));
    renderFault.library = true;
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByRole('heading', { name: '当前页面显示异常' })).toBeInTheDocument();
    expect(api.exportMedia).toHaveBeenCalledOnce();
    renderFault.library = false;
    fireEvent.click(screen.getByRole('button', { name: '重试显示此页' }));
    expect(screen.getByRole('checkbox', { name: '选择 测试缓存' })).toBeChecked();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(api.getInitialState).toHaveBeenCalledOnce();
    expect(api.reloadWhenIdle).not.toHaveBeenCalled();
    await act(async () => exporting.resolve({ published: true, outputPath: 'batch', exportedCount: 1, failures: [] }));
    expect(await screen.findByText('导出结果：全部成功')).toBeInTheDocument();
    expect(api.exportMedia).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: '导出' })).not.toBeDisabled();
  });

  it('keeps selected videos when paging and submits the complete selection', async () => {
    const second = { ...initialItem, id: '200', avid: '200', title: 'Second page video' };
    vi.mocked(api.scan).mockResolvedValue(createCachePage([initialItem], { totalItems: 101, hasMore: true }));
    vi.mocked(api.search).mockImplementation(async request => createCachePage(
      request.offset ? [second] : [initialItem], { offset: request.offset, totalItems: 101, hasMore: !request.offset }));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(within(screen.getByLabelText('缓存分页')).getByRole('button', { name: '下一页' }));
    await screen.findByText('Second page video');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 Second page video' }));
    fireEvent.click(screen.getByRole('button', { name: '查看已选清单' }));
    expect(within(screen.getByRole('dialog')).getByText('测试缓存')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByText('Second page video')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledWith(initial.settings.rootPath,
      [{ avid: '100' }, { avid: '200' }], 'system', false, indexToken));
  });

  it('selects logical parts across videos without losing them when inspecting another video', async () => {
    const second = { ...initialItem, id: '200', avid: '200', title: 'Second video' };
    vi.mocked(api.scan).mockResolvedValue(createCachePage([initialItem, second]));
    vi.mocked(api.getCacheDetails).mockImplementation(async request => request.avid === '100'
      ? createCacheDetails([{ ...initialSegments[0], id: '100:source-a' }])
      : createCacheDetails([{ ...initialSegments[0], id: '200:source-b', pageIndex: 3, partName: 'Third part' }], { avid: '200', item: second }));
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await screen.findByText('Second video');
    fireEvent.click(screen.getByText('测试缓存'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择分段 第一集' }));
    fireEvent.click(screen.getByText('Second video'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择分段 Third part' }));
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledWith(initial.settings.rootPath,
      [{ avid: '100', pageIndexes: [1] }, { avid: '200', pageIndexes: [3] }], 'system', false, indexToken));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 Second video' }));
    expect(screen.getByRole('checkbox', { name: '选择分段 Third part' })).not.toBeChecked();
  });

  it('selects and clears only current-page videos with a native mixed header', async () => {
    const videos = [initialItem, ...['101', '200', '201'].map(id => ({ ...initialItem, id, avid: id, title: `Video ${id}` }))];
    vi.mocked(api.scan).mockResolvedValue(createCachePage(videos.slice(0, 2), { pageSize: 2, totalItems: 4, hasMore: true }));
    vi.mocked(api.search).mockImplementation(async request => createCachePage(videos.slice(request.offset, request.offset + 2),
      { pageSize: 2, totalItems: 4, offset: request.offset, hasMore: request.offset === 0 }));
    await renderScannedLibrary();
    const header = () => screen.getByRole('checkbox', { name: '选择当前页视频' });
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    expect(header()).toBePartiallyChecked();
    expect(header()).toHaveAttribute('title', '选择当前页视频');
    fireEvent.click(header());
    expect(header()).toBeChecked();
    expect(header()).not.toBePartiallyChecked();
    fireEvent.click(within(screen.getByLabelText('缓存分页')).getByRole('button', { name: '下一页' }));
    await screen.findByLabelText('选择 Video 200');
    expect(header()).not.toBeChecked();
    expect(header()).not.toBePartiallyChecked();
    fireEvent.click(screen.getByLabelText('选择 Video 200'));
    expect(header()).toBePartiallyChecked();
    fireEvent.click(header());
    expect(screen.getByLabelText('选择 Video 201')).toBeChecked();
    fireEvent.click(header());
    expect(screen.getByLabelText('选择 Video 200')).not.toBeChecked();
    fireEvent.click(within(screen.getByLabelText('缓存分页')).getByRole('button', { name: '上一页' }));
    await screen.findByLabelText('选择 测试缓存');
    expect(header()).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledWith(initial.settings.rootPath,
      [{ avid: '100' }, { avid: '101' }], 'system', false, indexToken));
  });

  it('preserves other detail pages when toggling the mixed current-page part header', async () => {
    const parts = [1, 2, 3].map(pageIndex => ({ ...initialSegments[0], id: `100:${pageIndex}`, pageIndex, partName: `Part ${pageIndex}` }));
    vi.mocked(api.getCacheDetails).mockImplementation(async request => createCacheDetails(parts.slice(request.offset, request.offset + 2),
      { offset: request.offset, pageSize: 2, totalItems: 3, hasMore: request.offset === 0 }));
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('button', { name: '查看 测试缓存 的分 P' }));
    fireEvent.click(await screen.findByLabelText('选择分段 Part 1'));
    const header = () => screen.getByRole('checkbox', { name: '选择当前页分 P' });
    expect(header()).toBePartiallyChecked();
    expect(header()).toHaveAttribute('title', '选择当前页分 P');
    fireEvent.click(header());
    expect(header()).toBeChecked();
    fireEvent.click(within(screen.getByLabelText('分段分页')).getByRole('button', { name: '下一页' }));
    await screen.findByLabelText('选择分段 Part 3');
    expect(header()).not.toBeChecked();
    expect(header()).not.toBePartiallyChecked();
    fireEvent.click(header());
    fireEvent.click(within(screen.getByLabelText('分段分页')).getByRole('button', { name: '上一页' }));
    await screen.findByLabelText('选择分段 Part 1');
    expect(header()).toBeChecked();
    fireEvent.click(header());
    expect(screen.getByLabelText('选择分段 Part 1')).not.toBeChecked();
    expect(screen.getByLabelText('选择分段 Part 2')).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledWith(initial.settings.rootPath,
      [{ avid: '100', pageIndexes: [3] }], 'system', false, indexToken));
  });

  it('searches during export without changing the submitted targets', async () => {
    const exporting = deferred<Awaited<ReturnType<CacheManagerApi['exportMedia']>>>();
    vi.mocked(api.exportMedia).mockReturnValue(exporting.promise);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    await waitFor(() => expect(api.exportMedia).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: 'other' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: 'other' })));
    expect(screen.getByRole('button', { name: '浏览缓存目录' })).toBeDisabled();
    expect(vi.mocked(api.exportMedia).mock.calls[0][1]).toEqual([{ avid: '100' }]);
    await act(async () => exporting.resolve({ published: true, outputPath: 'batch', exportedCount: 1, failures: [] }));
  });

  it('clears old-page selections made while a different query is still pending', async () => {
    const pending = deferred<CachePage>();
    vi.mocked(api.search).mockReturnValue(pending.promise);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: 'new' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    await act(async () => pending.resolve(createCachePage([{ ...initialItem, id: '200', avid: '200', title: 'New result' }])));
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '查看已选清单' })).not.toBeInTheDocument();
  });

  it('requires explicit transcode consent and retries the original export snapshot', async () => {
    const approvalToken = 'a'.repeat(64);
    vi.mocked(api.exportMedia).mockResolvedValueOnce({ published: false, outputPath: null, exportedCount: 0, failures: [],
      confirmationId: 'confirmation-1', transcodeRequirements: [{ avid: '100', pageIndex: 1, title: '测试缓存',
        approvalToken, processingKind: 'audio-aac', reason: 'Unsupported audio', impact: 'Audio will be re-encoded' }] })
      .mockResolvedValueOnce({ published: true, outputPath: 'batch', exportedCount: 1, failures: [] });
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByText('导出结果：待确认转码')).toBeInTheDocument();
    expect(api.exportMedia).toHaveBeenCalledOnce();
    expect(screen.getByText(/Audio will be re-encoded/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清空选择' }));
    fireEvent.click(screen.getByRole('button', { name: '确认转码并重试整批' }));
    await waitFor(() => expect(api.exportMedia).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.exportMedia).mock.calls[1][1]).toEqual([{ avid: '100' }]);
    expect(vi.mocked(api.exportMedia).mock.calls[1][4]).toEqual({ id: 'confirmation-1', approvals: [approvalToken] });
  });

  it('deletes only selected parts and undoes the exact returned trash identities', async () => {
    vi.mocked(api.moveToTrash).mockResolvedValue({ moved: ['100'], failed: [], entryIds: ['this-part-entry'] });
    vi.mocked(api.restoreTrash).mockResolvedValue({ restored: ['this-part-entry'], failed: [] });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByText('测试缓存'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择分段 第一集' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('1 个视频中的 1 个分 P');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(api.moveToTrash).toHaveBeenCalledWith(initial.settings.rootPath, indexToken,
      [{ avid: '100', pageIndexes: [1] }]));
    await waitFor(() => expect(screen.getByRole('button', { name: /撤销删除/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /撤销删除/ }));
    await waitFor(() => expect(api.restoreTrash).toHaveBeenCalledWith(initial.settings.rootPath, ['this-part-entry']));
    expect(api.getTrashPage).not.toHaveBeenCalled();
  });

  it('shows damaged scan entries and locates an issue using its index token', async () => {
    vi.mocked(api.scan).mockResolvedValue({ ...createCachePage(), invalidEntries: 2, hasWarnings: true, unavailablePartIdentities: 5,
      issues: [{ id: 0, kind: 'InvalidEntry', path: 'damaged/entry.json', message: 'Invalid JSON' }], issuesTruncated: true });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    expect(await screen.findByText('Invalid JSON')).toBeInTheDocument();
    expect(screen.getByText(/无法核验身份的分 P 5/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '定位问题 1', hidden: true }));
    await waitFor(() => expect(api.locateScanIssue).toHaveBeenCalledWith(indexToken, 0));
  });

  it('shows all-failed playback as failure and retries only the failed page', async () => {
    vi.mocked(api.play).mockResolvedValueOnce({ queued: 0, failures: [{ avid: '100', pageIndex: 1, title: 'Failed page', message: 'Missing media' }] })
      .mockResolvedValueOnce({ queued: 1, failures: [] });
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    expect(await screen.findByText('播放结果：失败')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试未成功项目' }));
    await waitFor(() => expect(api.play).toHaveBeenLastCalledWith(initial.settings.rootPath, [{ avid: '100', pageIndexes: [1] }], 'system', false, indexToken));
    expect(await screen.findByText('播放结果：全部成功')).toBeInTheDocument();
  });

  it('shows the published batch directory in the live report and copies it via the recorded task', async () => {
    vi.mocked(api.exportMedia).mockResolvedValue({ published: true, taskId: 'published-task', outputPath: '/exports/batch',
      exportedCount: 1, failures: [] });
    render(<App />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    const report = await screen.findByRole('region', { name: '操作结果' });
    expect(within(report).getByText('/exports/batch')).toBeInTheDocument();
    fireEvent.click(within(report).getByRole('button', { name: '复制路径' }));
    await waitFor(() => expect(within(report).getByRole('status')).toHaveTextContent('已复制导出路径'));
    expect(api.accessExportOutput).toHaveBeenCalledWith('published-task', 'copy');
  });

  it('keeps failed exports unpublished and retries the original batch', async () => {
    vi.mocked(api.exportMedia).mockResolvedValue({ published: false, outputPath: null, exportedCount: 0,
      failures: [{ avid: '100', pageIndex: 1, title: 'Failed page', message: 'Missing media' }] });
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByText('导出结果：失败')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试完整批次' }));
    await waitFor(() => expect(api.exportMedia).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.exportMedia).mock.calls[1][1]).toEqual([{ avid: '100' }]);
  });

  it('surfaces a staging rollback warning carried by an export cancellation', async () => {
    const warning = '导出已取消。导出暂存目录未能完全清理，请核对：D:\\exports\\.blcm-staging-1';
    vi.mocked(api.exportMedia).mockRejectedValue(new IpcError(warning, 'cancelled'));
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByText('导出结果：已取消')).toBeInTheDocument();
    const report = screen.getByRole('region', { name: '操作结果' });
    expect(within(report).getByText('已发布 0 项，失败 1 项。')).toBeInTheDocument();
    expect(within(report).getByText(warning)).toBeInTheDocument();
    const toast = document.querySelector('.toast-stack')!;
    expect(within(toast as HTMLElement).getByText(warning).closest('.toast')).toHaveClass('error');
    expect(screen.queryByText('操作已取消。')).not.toBeInTheDocument();
  });

  it.each(['The operation was cancelled.', "Error invoking remote method 'cache:export': The request was cancelled.",
    '诊断信息：D:\\private\\host.log'])('keeps a coded export cancellation without a rollback warning informational (%s)', async message => {
    vi.mocked(api.exportMedia).mockRejectedValue(new IpcError(message, 'cancelled'));
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    expect(await screen.findByText('导出结果：已取消')).toBeInTheDocument();
    expect((await screen.findByText('操作已取消。')).closest('.toast')).toHaveClass('info');
    const report = screen.getByRole('region', { name: '操作结果' });
    expect(within(report).getByText('已发布 0 项，失败 0 项。')).toBeInTheDocument();
    expect(within(report).queryByText(message)).not.toBeInTheDocument();
    expect(within(report).queryByText('失败明细')).not.toBeInTheDocument();
  });

  it.each(['The operation was cancelled.', "Error invoking remote method 'cache:play': The request was cancelled."])(
    'reports a coded playback cancellation without a failure row (%s)', async message => {
      vi.mocked(api.play).mockRejectedValue(new IpcError(message, 'cancelled'));
      await renderScannedLibrary();
      fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
      fireEvent.click(screen.getByRole('button', { name: '播放' }));
      expect(await screen.findByText('播放结果：已取消')).toBeInTheDocument();
      const report = screen.getByRole('region', { name: '操作结果' });
      expect(within(report).getByText('已交给播放器 0 项，失败 0 项。')).toBeInTheDocument();
      expect(within(report).queryByText(message)).not.toBeInTheDocument();
      expect(within(report).queryByText('失败明细')).not.toBeInTheDocument();
    });

  it('groups more than 1000 failed playback pages into one bounded retry request', async () => {
    const pages = Array.from({ length: 1001 }, (_, index) => index + 2);
    vi.mocked(api.play).mockResolvedValueOnce({ queued: 1, failures: pages.map(pageIndex => ({
      avid: '100', pageIndex, title: 'Failed page', message: 'Missing media',
    })) }).mockResolvedValueOnce({ queued: pages.length, failures: [] });
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    expect(await screen.findByText('播放结果：部分失败')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试未成功项目' }));
    await waitFor(() => expect(api.play).toHaveBeenLastCalledWith(initial.settings.rootPath,
      [{ avid: '100', pageIndexes: pages }], 'system', false, indexToken));
    expect(api.play).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('播放结果：全部成功')).toBeInTheDocument();
  });

  it('shows pending cancellation and then the actual successful export result', async () => {
    const pending = deferred<Awaited<ReturnType<CacheManagerApi['exportMedia']>>>();
    vi.mocked(api.exportMedia).mockReturnValue(pending.promise);
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    const state = vi.mocked(api.onOperationState).mock.calls[0][0];
    await act(async () => state({ requestId: 'export-1', operation: 'export', state: 'cancelling', sideEffects: true }));
    expect(screen.getByRole('button', { name: '正在取消' })).toBeDisabled();
    await act(async () => state({ requestId: 'export-1', operation: 'export', state: 'unconfirmed', sideEffects: true }));
    expect(screen.getByText('结果待确认')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(screen.queryByText('导出结果：已取消')).not.toBeInTheDocument();
    await act(async () => {
      state({ requestId: 'export-1', operation: 'export', state: 'settled', sideEffects: true });
      pending.resolve({ published: true, exportedCount: 1, outputPath: 'result.mp4', failures: [] });
    });
    expect(await screen.findByText('导出结果：全部成功')).toBeInTheDocument();
    expect(screen.queryByText('结果待确认')).not.toBeInTheDocument();
  });

  it('does not claim an unknown export is unpublished and requires acknowledgement before retry', async () => {
    const pending = deferred<Awaited<ReturnType<CacheManagerApi['exportMedia']>>>();
    vi.mocked(api.exportMedia).mockReturnValue(pending.promise);
    await renderScannedLibrary();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    const state = vi.mocked(api.onOperationState).mock.calls[0][0];
    await act(async () => {
      state({ requestId: 'export-1', operation: 'export', state: 'unknown', sideEffects: true });
      pending.reject(new IpcError('操作结果无法确认', 'OUTCOME_UNKNOWN'));
    });
    expect(await screen.findByText('导出结果：结果无法确认')).toBeInTheDocument();
    expect(screen.queryByText(/本批导出未发布/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试完整批次' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '已核对结果' }));
    await waitFor(() => expect(api.acknowledgeUncertain).toHaveBeenCalledWith('export-1'));
    expect(screen.getByRole('button', { name: '重试完整批次' })).toBeDisabled();
    await act(async () => state({ requestId: 'export-1', operation: 'export', state: 'settled', sideEffects: true }));
    expect(screen.getByRole('button', { name: '重试完整批次' })).not.toBeDisabled();
  });

  it('restores the acknowledgement entry and restrictions after a renderer remount', async () => {
    const unknown = { requestId: 'old-export', operation: 'export', state: 'unknown' as const, sideEffects: true };
    const first = render(<App />);
    await screen.findByText('测试缓存');
    first.unmount();
    vi.mocked(api.getOperationStates).mockResolvedValue([unknown]);
    render(<App />);
    expect(await screen.findByText('结果无法确认')).toBeInTheDocument();
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '已核对结果' }));
    await waitFor(() => expect(api.acknowledgeUncertain).toHaveBeenCalledWith('old-export'));
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    const listener = vi.mocked(api.onOperationState).mock.calls.at(-1)![0];
    await act(async () => listener({ ...unknown, state: 'settled' }));
    expect(screen.queryByText('结果无法确认')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '导出' })).not.toBeDisabled();
  });

  it.each(['settled', 'unconfirmed'] as const)('keeps a live %s event ahead of an older snapshot', async state => {
    const pending = deferred<Awaited<ReturnType<CacheManagerApi['getOperationStates']>>>();
    vi.mocked(api.getOperationStates).mockReturnValue(pending.promise);
    render(<App />);
    const value = { requestId: 'old-play', operation: 'play', sideEffects: true };
    const listener = vi.mocked(api.onOperationState).mock.calls[0][0];
    await act(async () => listener({ ...value, state }));
    await act(async () => pending.resolve([{ ...value, state: 'cancelling' }]));
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    if (state === 'settled') {
      expect(screen.queryByText('结果待确认')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '播放' })).not.toBeDisabled();
    } else {
      expect(screen.getByText('结果待确认')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    }
  });

  it.each(['unknown', 'unconfirmed'] as const)('allows inspection while %s but keeps mutations blocked', async state => {
    const pending = deferred<Awaited<ReturnType<CacheManagerApi['exportMedia']>>>();
    vi.mocked(api.exportMedia).mockReturnValue(pending.promise);
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, capabilities: { ...initial.capabilities, trashPurge: true } });
    vi.mocked(api.listTrash).mockResolvedValue([{ id: 'trash-100', avid: '100', title: '待核对缓存', sizeBytes: 1, deletedAt: null }]);
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '导出' }));
    const listener = vi.mocked(api.onOperationState).mock.calls[0][0];
    await act(async () => {
      listener({ requestId: 'export-inspect', operation: 'export', state, sideEffects: true });
      if (state === 'unknown') pending.reject(new IpcError('结果尚未返回', 'OUTCOME_UNKNOWN'));
    });
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新统计' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '刷新统计' }));
    await waitFor(() => expect(api.getStorage).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: '打开转码缓存目录' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '打开转码缓存目录' }));
    await waitFor(() => expect(api.openTranscodeCache).toHaveBeenCalledOnce());
    expect(screen.getByRole('button', { name: '按策略清理' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '清空转码缓存' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('待核对缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: '刷新' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(api.listTrash).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 待核对缓存' }));
    expect(screen.getByRole('button', { name: '恢复所选' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '清空回收站' })).toBeDisabled();
    expect(api.acknowledgeUncertain).not.toHaveBeenCalled();
    expect(api.cleanupTranscodeCache).not.toHaveBeenCalled();
    if (state === 'unconfirmed') await act(async () => {
      listener({ requestId: 'export-inspect', operation: 'export', state: 'settled', sideEffects: true });
      pending.resolve({ published: true, exportedCount: 1, outputPath: 'result.mp4', failures: [] });
    });
  });

  it('loads settings and cache rows from Desktop Host', async () => {
    render(<App />);
    expect(await screen.findByDisplayValue('D:\\Bilibili\\download')).toBeInTheDocument();
    expect(screen.getByText('测试缓存')).toBeInTheDocument();
    expect(screen.getByText('测试 UP')).toBeInTheDocument();
    await waitFor(() => expect(api.health).toHaveBeenCalledOnce());
  });

  it('runs a scan through the allowlisted API', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledWith({
      rootPath: 'D:\\Bilibili\\download',
      includeIncomplete: false,
      persistSettings: true,
      offset: 0,
      pageSize: 100,
    }));
  });

  it('does not automatically scan a remembered root unless startup scanning is enabled', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    expect(api.scan).not.toHaveBeenCalled();
  });

  it('does not turn a persisted keyword into an implicit startup scan', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial,
      settings: { ...initial.settings, keyword: '上次搜索' },
      items: [],
    });

    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 450)); });
    expect(api.scan).not.toHaveBeenCalled();
    expect(api.search).not.toHaveBeenCalled();
  });

  it('automatically scans only when startup scanning is enabled', async () => {
    const pendingStartupScan = deferred<ScanResult>();
    const rootPath = '/data/download ';
    vi.mocked(api.scan).mockImplementationOnce(() => pendingStartupScan.promise);
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial,
      settings: { ...initial.settings, rootPath, scanOnStartup: true },
      items: [],
    });
    const { container } = render(<App />);
    await waitFor(() => expect(api.scan).toHaveBeenCalledWith({
      rootPath,
      includeIncomplete: false,
      persistSettings: false,
      offset: 0,
      pageSize: 100,
    }));
    const shell = container.querySelector('[data-renderer-bootstrap]');
    expect(shell).toHaveAttribute('data-renderer-bootstrap', 'loading');
    expect(shell).toHaveAttribute('data-settings-loaded', 'true');
    expect(shell).toHaveAttribute('data-startup-scan', 'running');
    expect(shell).not.toHaveAttribute('data-renderer-ready', 'true');

    await act(async () => {
      pendingStartupScan.resolve(createCachePage(initial.items, { totalItems: 7 }));
    });
    await waitFor(() => expect(shell).toHaveAttribute('data-renderer-bootstrap', 'ready'));
    expect(shell).toHaveAttribute('data-renderer-ready', 'true');
    expect(shell).toHaveAttribute('data-settings-loaded', 'true');
    expect(shell).toHaveAttribute('data-startup-scan', 'completed');
    expect(shell).toHaveAttribute('data-startup-scan-count', '7');
  });

  it('marks bootstrap as failed when initialState is rejected', async () => {
    vi.mocked(api.getInitialState).mockRejectedValueOnce(
      new Error('Desktop Host initialState 格式无效。'),
    );
    const { container } = render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Desktop Host initialState 格式无效。',
    );
    const shell = container.querySelector('[data-renderer-bootstrap]');
    expect(shell).toHaveAttribute('data-renderer-bootstrap', 'failed');
    expect(shell).toHaveAttribute('data-renderer-ready', 'false');
    expect(shell).toHaveAttribute('data-settings-loaded', 'false');
    expect(api.scan).not.toHaveBeenCalled();
  });

  it.each(['Root directory does not exist', 'Access denied'])('allows changing the root after startup scan fails: %s', async (message) => {
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial,
      settings: { ...initial.settings, scanOnStartup: true } });
    vi.mocked(api.scan).mockRejectedValueOnce(new Error(message));
    const { container } = render(<App />);
    expect(await screen.findByText(`启动扫描失败：${message}`)).toBeInTheDocument();
    const shell = container.querySelector('[data-renderer-bootstrap]');
    expect(shell).toHaveAttribute('data-renderer-bootstrap', 'ready');
    expect(shell).toHaveAttribute('data-renderer-ready', 'true');
    expect(shell).toHaveAttribute('data-settings-loaded', 'true');
    expect(shell).toHaveAttribute('data-startup-scan', 'failed');
    expect(shell).toHaveAttribute('data-startup-scan-count', '0');
    expect(shell).toHaveAttribute('data-bootstrap-error', '');
    expect(screen.queryByText('桌面端初始化失败')).not.toBeInTheDocument();
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const rootPath = '/data/recovered ';
    fireEvent.change(screen.getByDisplayValue(initial.settings.rootPath), { target: { value: rootPath } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledWith(expect.objectContaining({ rootPath })));
    expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ rootPath }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.getByText('测试缓存')).toBeInTheDocument();
    expect(screen.getByLabelText('缓存根目录')).toHaveValue(rootPath);
  });

  it('keeps the application usable after cancelling the startup scan', async () => {
    const pending = deferred<ScanResult>();
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial,
      settings: { ...initial.settings, scanOnStartup: true } });
    vi.mocked(api.scan).mockImplementationOnce(() => pending.promise);
    const { container } = render(<App />);
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    act(() => vi.mocked(api.onProgress).mock.calls[0][0]({
      requestId: 'startup', operation: 'scan', stage: 'scanning', message: 'Startup progress',
    }));
    expect(screen.getByRole('progressbar', { name: '正在扫描缓存' })).toBeInTheDocument();
    expect(screen.getByTitle('Startup progress')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledOnce());
    await act(async () => {
      vi.mocked(api.onProgress).mock.calls[0][0]({ requestId: 'startup', finished: true });
      pending.reject(new IpcError('cancelled', 'cancelled'));
    });
    expect(screen.getByText('启动扫描已取消。')).toBeInTheDocument();
    const shell = container.querySelector('[data-renderer-bootstrap]');
    expect(shell).toHaveAttribute('data-renderer-bootstrap', 'ready');
    expect(shell).toHaveAttribute('data-startup-scan', 'cancelled');
    expect(shell).toHaveAttribute('data-bootstrap-error', '');
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    expect(await screen.findByText('测试缓存')).toBeInTheDocument();
    expect(api.scan).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['忘记目录', { rootPath: '', rememberRootPath: false, scanOnStartup: false }, false],
    ['仅记住，不扫描', { rootPath: 'D:\\Bilibili\\download', rememberRootPath: true, scanOnStartup: false }, false],
    ['启用并立即扫描', { rootPath: 'D:\\Bilibili\\download', rememberRootPath: true, scanOnStartup: true }, true],
  ] as const)('saves the legacy-root migration choice: %s', async (buttonName, expectedPatch, scans) => {
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial,
      settingsState: { canSave: true, sourceSchemaVersion: 1 },
      items: [],
    });

    render(<App />);
    expect(await screen.findByRole('dialog', { name: '确认旧版缓存目录' })).toHaveTextContent('D:\\Bilibili\\download');
    fireEvent.click(screen.getByRole('button', { name: buttonName }));

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(expectedPatch));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认旧版缓存目录' })).not.toBeInTheDocument());
    if (scans) {
      await waitFor(() => expect(api.scan).toHaveBeenCalledWith({
        rootPath: 'D:\\Bilibili\\download',
        includeIncomplete: false,
        persistSettings: false,
        offset: 0,
        pageSize: 100,
      }));
    } else {
      expect(api.scan).not.toHaveBeenCalled();
    }
  });

  it('does not scan behind the legacy settings decision when a keyword was persisted', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial,
      settings: { ...initial.settings, keyword: '旧搜索词' },
      settingsState: { canSave: true, sourceSchemaVersion: 1 },
      items: [],
    });

    render(<App />);
    expect(await screen.findByRole('dialog', { name: '确认旧版缓存目录' })).toBeInTheDocument();
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 450)); });
    expect(api.scan).not.toHaveBeenCalled();
    expect(api.search).not.toHaveBeenCalled();
  });

  it('clears stale rows and selections, then scans with saved root settings', async () => {
    const nextItem = { ...initial.items[0], id: '200', avid: '200', title: '新目录缓存' };
    vi.mocked(api.scan).mockImplementation(async (request) =>
      createCachePage(request.rootPath === 'E:\\NewCache' ? [nextItem] : initial.items));

    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue('D:\\Bilibili\\download'), { target: { value: 'E:\\NewCache' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '扫描时包含下载未完成的缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => expect(api.scan).toHaveBeenCalledWith({
      rootPath: 'E:\\NewCache',
      includeIncomplete: true,
      persistSettings: false,
      offset: 0,
      pageSize: 100,
    }));
    expect(vi.mocked(api.scan).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.updateSettings).mock.invocationCallOrder[0]);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(await screen.findByText('新目录缓存')).toBeInTheDocument();
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();
  });

  it.each(['root', 'includeIncomplete'] as const)('shows scan issues after changing settings: %s', async (change) => {
    vi.mocked(api.scan).mockResolvedValue({ ...createCachePage(), invalidEntries: 2, inaccessibleDirectories: 1,
      hasWarnings: true, issuesTruncated: true,
      issues: [{ id: 0, kind: 'InvalidEntry', path: 'damaged/entry.json', message: 'Settings scan damage' }] });
    render(<App />);
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    if (change === 'root') fireEvent.change(screen.getByDisplayValue(initial.settings.rootPath), { target: { value: 'E:\\NewCache' } });
    else fireEvent.click(screen.getByRole('checkbox', { name: '扫描时包含下载未完成的缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    const notice = await screen.findByText(/设置已保存。扫描完成.*损坏 2 条，无法访问 1 处/);
    expect(notice.closest('.toast')).toHaveClass('error');
    expect(screen.getByLabelText('扫描结果')).toHaveTextContent('Settings scan damage');
    expect(screen.getByText('仅展示前 100 条问题，汇总计数包含全部条目。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '定位问题 1', hidden: true }));
    await waitFor(() => expect(api.locateScanIssue).toHaveBeenCalledWith(indexToken, 0));
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.getByLabelText('扫描结果')).toHaveTextContent('Settings scan damage');
  });

  it('shows scan issues after enabling startup scan for legacy settings', async () => {
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial,
      settingsState: { canSave: true, sourceSchemaVersion: 1 }, items: [] });
    vi.mocked(api.scan).mockResolvedValue({ ...createCachePage(), invalidEntries: 1, hasWarnings: true,
      issues: [{ id: 0, kind: 'InvalidEntry', path: 'damaged/entry.json', message: 'Legacy scan damage' }] });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '启用并立即扫描' }));
    expect(await screen.findByText('Legacy scan damage')).toBeInTheDocument();
    expect(screen.getByText(/已启用启动扫描。扫描完成.*损坏 1 条/).closest('.toast')).toHaveClass('error');
  });

  it('keeps the library empty and does not scan when a saved root is blank', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.scan).mockClear();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue('D:\\Bilibili\\download'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ rootPath: '' })));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存设置' })).not.toBeDisabled());
    expect(api.scan).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    expect(screen.getByText('尚未加载缓存')).toBeInTheDocument();
  });

  it('keeps the old root and rows when validating a replacement root fails', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    vi.mocked(api.scan).mockRejectedValueOnce(new Error('不是有效的 B 站缓存目录'));

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue('D:\\Bilibili\\download'), { target: { value: 'E:\\Invalid' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    expect(await screen.findByText('不是有效的 B 站缓存目录')).toBeInTheDocument();
    expect(api.updateSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.getByDisplayValue('D:\\Bilibili\\download')).toBeInTheDocument();
    expect(screen.getByText('测试缓存')).toBeInTheDocument();
  });

  it('drops the old index when a replacement scan succeeds but settings persistence fails', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.updateSettings).mockRejectedValueOnce(new Error('设置写入失败'));

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue('D:\\Bilibili\\download'), { target: { value: 'E:\\Replacement' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('设置写入失败')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));

    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    expect(screen.getByText('尚未加载缓存')).toBeInTheDocument();
  });

  it('keeps a validated root for this session when remembering it is disabled', async () => {
    const nextItem = { ...initial.items[0], id: '200', avid: '200', title: '临时目录缓存' };
    vi.mocked(api.scan).mockResolvedValue(createCachePage([nextItem]));
    vi.mocked(api.updateSettings).mockImplementation(async (patch) => ({
      ...initial.settings,
      ...patch,
      rootPath: patch.rememberRootPath === false ? '' : String(patch.rootPath ?? initial.settings.rootPath),
    }));

    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.change(screen.getByDisplayValue('D:\\Bilibili\\download'), { target: { value: 'E:\\Temporary' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '记住缓存目录' }));
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(expect.objectContaining({
      rootPath: 'E:\\Temporary',
      rememberRootPath: false,
      scanOnStartup: false,
    })));
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(await screen.findByDisplayValue('E:\\Temporary')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 临时目录缓存' }));
    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledWith(
      'E:\\Temporary',
      [{ avid: '200' }],
      'system',
      false,
      indexToken,
    ));
  });

  it('restores the complete list when a search keyword is cleared', async () => {
    vi.mocked(api.search).mockImplementation(async (request) =>
      createCachePage(request.keyword ? [] : initial.items));
    render(<App />);
    const input = await screen.findByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByText('测试缓存'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择分段 第一集' }));
    expect(screen.getByRole('button', { name: '播放' })).not.toBeDisabled();

    fireEvent.change(input, { target: { value: '没有结果' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({
      indexToken,
      offset: 0,
      pageSize: 100,
      keyword: '没有结果',
    })));
    await waitFor(() => expect(screen.queryByText('测试缓存')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();

    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({
      indexToken,
      offset: 0,
      pageSize: 100,
      keyword: '',
    })));
    expect(await screen.findByText('测试缓存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
  });

  it('uses last-write-wins search and always sends the latest input after an older request', async () => {
    const oldResult = createCachePage([{ ...initial.items[0], id: 'old', avid: '101', title: '旧搜索结果' }]);
    const latestResult = createCachePage([{ ...initial.items[0], id: 'latest', avid: '102', title: '最新搜索结果' }]);
    const oldSearch = deferred<CachePage>();
    const latestSearch = deferred<CachePage>();
    vi.mocked(api.search)
      .mockImplementationOnce(() => oldSearch.promise)
      .mockImplementationOnce(() => latestSearch.promise);

    render(<App />);
    const input = await screen.findByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());

    fireEvent.change(input, { target: { value: '旧条件' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({
      indexToken,
      offset: 0,
      pageSize: 100,
      keyword: '旧条件',
    })));
    fireEvent.change(input, { target: { value: '最新条件' } });
    expect(api.search).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(api.search).toHaveBeenCalledTimes(2));
    expect(api.search).toHaveBeenLastCalledWith(expect.objectContaining({
      indexToken,
      offset: 0,
      pageSize: 100,
      keyword: '最新条件',
    }));
    expect(screen.queryByText('旧搜索结果')).not.toBeInTheDocument();

    await act(async () => { latestSearch.resolve(latestResult); });
    await act(async () => { oldSearch.resolve(oldResult); });
    expect(await screen.findByText('最新搜索结果')).toBeInTheDocument();
    expect(screen.queryByText('旧搜索结果')).not.toBeInTheDocument();
  });

  it('drops a queued old-token search when a rescan publishes a new index', async () => {
    render(<App />);
    const input = await screen.findByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号');
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.search).mockClear();
    const replacementScan = deferred<ScanResult>();
    vi.mocked(api.scan).mockImplementationOnce(() => replacementScan.promise);

    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    fireEvent.change(input, { target: { value: '扫描期间输入' } });
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 400)); });
    expect(api.search).not.toHaveBeenCalled();

    await act(async () => {
      replacementScan.resolve(createCachePage(initial.items, { indexToken: 'replacement-token' }));
    });
    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({
      indexToken: 'replacement-token',
      keyword: '扫描期间输入',
    })));
    expect(vi.mocked(api.search).mock.calls.every(([request]) => request.indexToken === 'replacement-token')).toBe(true);
  });

  it('loads cache details only after focus and supports the next details page', async () => {
    const laterSegment: CacheSegment = {
      ...initialSegments[0],
      id: '100:101',
      segmentKey: '101',
      pageIndex: 101,
      partName: '第一百零一集',
    };
    vi.mocked(api.getCacheDetails).mockImplementation(async (request) =>
      request.offset === 0
        ? createCacheDetails(initialSegments, { totalItems: 101, hasMore: true })
        : createCacheDetails([laterSegment], {
            offset: 100,
            totalItems: 101,
            hasMore: false,
          }));

    render(<App />);
    await screen.findByText('测试缓存');
    expect(api.getCacheDetails).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    expect(api.getCacheDetails).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('测试缓存'));
    await waitFor(() => expect(api.getCacheDetails).toHaveBeenCalledWith({
      indexToken,
      avid: '100',
      offset: 0,
      pageSize: 100,
    }));
    expect(await screen.findByText('第一集')).toBeInTheDocument();

    vi.mocked(api.cancelCacheDetails).mockClear();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(api.cancelCacheDetails).toHaveBeenCalled());
    await waitFor(() => expect(api.getCacheDetails).toHaveBeenLastCalledWith({
      indexToken,
      avid: '100',
      offset: 100,
      pageSize: 100,
    }));
    expect(await screen.findByText('第一百零一集')).toBeInTheDocument();
  });

  it('requests the next cache page with the active index token and offset', async () => {
    const nextItem = {
      ...initialItem,
      id: '200',
      avid: '200',
      title: '第二页缓存',
    };
    vi.mocked(api.scan).mockResolvedValue(
      createCachePage(initial.items, { totalItems: 150, hasMore: true }),
    );
    vi.mocked(api.search).mockImplementation(async (request) =>
      createCachePage([nextItem], {
        offset: request.offset,
        totalItems: 150,
        hasMore: false,
      }));

    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    expect(await screen.findByLabelText('缓存分页')).toHaveTextContent('1–100 / 150');
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));

    await waitFor(() => expect(api.search).toHaveBeenCalledWith(expect.objectContaining({
      indexToken,
      offset: 100,
      pageSize: 100,
      keyword: '',
    })));
    expect(await screen.findByText('第二页缓存')).toBeInTheDocument();
  });

  it('virtualizes a 200-item cache page instead of rendering every row', async () => {
    const items = Array.from({ length: 200 }, (_, itemIndex) => ({
      ...initialItem,
      id: String(itemIndex + 1),
      avid: String(itemIndex + 1),
      title: '缓存 ' + String(itemIndex + 1),
    }));
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, items });
    const { container } = render(<App />);

    await screen.findByText('缓存 1');
    const viewport = container.querySelector('[data-virtualized="true"]');
    expect(viewport).toBeInTheDocument();
    const rows = container.querySelectorAll('[data-cache-row="true"]');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(50);
    expect(rows.length).toBeLessThan(items.length / 4);
  });

  it('clears focused segment selection when results are cleared', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByText('测试缓存'));
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择分段 第一集' }));
    expect(screen.getByRole('button', { name: '播放' })).not.toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '清空结果' }));
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    expect(screen.getByText('没有选择缓存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
  });

  it('prevents toolbar, shortcut, and double-click reentry while an operation is busy', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    const scanCalls = vi.mocked(api.scan).mock.calls.length;
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    const pendingPlay = deferred<{ queued: number; failures: [] }>();
    vi.mocked(api.play).mockImplementation(() => pendingPlay.promise);

    fireEvent.click(screen.getByRole('button', { name: '播放' }));
    await waitFor(() => expect(api.play).toHaveBeenCalledOnce());
    expect(screen.getByRole('button', { name: '播放' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '导出' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /扫描缓存/ })).toBeDisabled();

    fireEvent.doubleClick(screen.getByText('测试缓存').closest('tr')!);
    fireEvent.keyDown(window, { key: 'F5' });
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(api.play).toHaveBeenCalledOnce();
    expect(api.scan).toHaveBeenCalledTimes(scanCalls);
    expect(api.exportMedia).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => { pendingPlay.resolve({ queued: 1, failures: [] }); });
    await waitFor(() => expect(screen.getByRole('button', { name: '播放' })).not.toBeDisabled());
  });

  it('exposes transcode-cache open, policy cleanup, and renderer-confirmed clear actions', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    expect(api.getStorage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await waitFor(() => expect(api.getStorage).toHaveBeenCalledWith('D:\\Bilibili\\download'));
    await waitFor(() => expect(screen.getByRole('button', { name: /打开转码缓存目录/ })).not.toBeDisabled());

    fireEvent.click(screen.getByRole('button', { name: /打开转码缓存目录/ }));
    await waitFor(() => expect(api.openTranscodeCache).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /按策略清理/ }));
    await waitFor(() => expect(api.cleanupTranscodeCache).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /清空转码缓存/ }));
    expect(screen.getByRole('dialog', { name: '清空转码缓存' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(api.clearTranscodeCache).toHaveBeenCalledOnce());
  });

  it('keeps completed moves and undo after cancellation of the remaining batch', async () => {
    vi.mocked(api.scan).mockResolvedValue(createCachePage([...initial.items, { ...initialItem, id: '101', avid: '101', title: '第二项' }]));
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial,
      items: [...initial.items, { ...initial.items[0], id: '101', avid: '101', title: '第二项' }] });
    vi.mocked(api.moveToTrash).mockResolvedValue({ moved: ['100'], failed: [], cancelled: true, unprocessed: ['101'], entryIds: ['trash-100'] });
    render(<App />);
    await screen.findByText('第二项');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 第二项' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    expect(await screen.findByText(/已移动 1 项，失败 0 项，未执行 1 项/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /撤销删除/ })).toBeInTheDocument();
    expect(screen.queryByText('操作已取消。')).not.toBeInTheDocument();
  });

  it('keeps partially restored results and does not start a new scan after cancellation', async () => {
    vi.mocked(api.listTrash).mockResolvedValueOnce([
      { id: longTrashId, avid: '100', title: '已恢复条目', sizeBytes: 1, deletedAt: null },
      { id: 'trash-101', avid: '101', title: '未恢复条目', sizeBytes: 1, deletedAt: null },
    ]).mockResolvedValue([{ id: 'trash-101', avid: '101', title: '未恢复条目', sizeBytes: 1, deletedAt: null }]);
    vi.mocked(api.restoreTrash).mockResolvedValue({ restored: [longTrashId], failed: [], cancelled: true, unprocessed: ['trash-101'] });
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('已恢复条目');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择本页可恢复条目' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复所选' }));
    expect(await screen.findByText(/已恢复 1 项，失败 0 项，未执行 1 项/)).toBeInTheDocument();
    expect(api.restoreTrash).toHaveBeenCalledWith(initial.settings.rootPath, [longTrashId, 'trash-101']);
    expect(await screen.findByText('未恢复条目')).toBeInTheDocument();
    expect(screen.queryByText('已恢复条目')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 未恢复条目' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '恢复所选' })).not.toBeDisabled());
    expect(api.scan).not.toHaveBeenCalled();
  });

  it('preserves undo for committed moves when a later item fails', async () => {
    const remaining = { ...initialItem, id: '101', avid: '101', title: 'Failed move' };
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage([...initial.items, remaining]))
      .mockResolvedValue(createCachePage([remaining]));
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial,
      items: [...initial.items, { ...initialItem, id: '101', avid: '101', title: 'Failed move' }] });
    vi.mocked(api.moveToTrash).mockResolvedValue({ moved: ['100'], failed: ['101'], cancelled: false, unprocessed: [], entryIds: ['trash-100'] });
    render(<App />);
    await screen.findByText('Failed move');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 测试缓存' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择 Failed move' }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    const notice = await screen.findByText(/已移动 1 项，失败 1 项/);
    expect(notice.closest('.toast')).toHaveClass('error');
    expect(screen.getByRole('button', { name: /撤销删除/ })).not.toBeDisabled();
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();
    expect(screen.queryByText(/已取消剩余操作/)).not.toBeInTheDocument();
  });

  it('keeps partial restore results and reports damage from the follow-up scan', async () => {
    vi.mocked(api.listTrash).mockResolvedValueOnce([
      { id: 'trash-100', avid: '100', title: 'Restored entry', sizeBytes: 1, deletedAt: null },
      { id: 'trash-101', avid: '101', title: 'Failed restore', sizeBytes: 1, deletedAt: null },
    ]).mockResolvedValue([{ id: 'trash-101', avid: '101', title: 'Failed restore', sizeBytes: 1, deletedAt: null }]);
    vi.mocked(api.restoreTrash).mockResolvedValue({ restored: ['trash-100'], failed: ['trash-101'], cancelled: false, unprocessed: [] });
    vi.mocked(api.scan).mockResolvedValue({ ...createCachePage(), invalidEntries: 1, hasWarnings: true,
      issues: [{ id: 0, kind: 'InvalidEntry', path: 'damaged/entry.json', message: 'Restore scan damage' }] });
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('Restored entry');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择本页可恢复条目' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复所选' }));
    expect(await screen.findByText(/已恢复 1 项，失败 1 项/)).toBeInTheDocument();
    expect(await screen.findByText('Failed restore')).toBeInTheDocument();
    expect(screen.queryByText('Restored entry')).not.toBeInTheDocument();
    expect(screen.getByText(/扫描完成.*损坏 1 条/).closest('.toast')).toHaveClass('error');
    fireEvent.click(screen.getByRole('button', { name: '缓存库' }));
    expect(screen.getByLabelText('扫描结果')).toHaveTextContent('Restore scan damage');
  });

  it('submits all 100 exact IDs selected on a long-path trash page', async () => {
    const rootPath = 'D:/' + ('缓存目录'.repeat(45) + '/').repeat(20);
    const entries = Array.from({ length: 100 }, (_, i) => ({
      id: rootPath + '.BiliBiliLocalCacheManager-Trash/v1_' + i, avid: String(i + 1),
      title: 'Trash row ' + i, sizeBytes: 1, deletedAt: null,
    }));
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, settings: { ...initial.settings, rootPath } });
    vi.mocked(api.listTrash).mockResolvedValueOnce(entries).mockResolvedValue([]);
    const ids = entries.map(entry => entry.id);
    vi.mocked(api.restoreTrash).mockResolvedValue({ restored: ids, failed: [] });
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('Trash row 99');
    fireEvent.click(screen.getByRole('checkbox', { name: '选择本页可恢复条目' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复所选' }));
    await waitFor(() => expect(api.restoreTrash).toHaveBeenCalledWith(rootPath, ids));
    expect(await screen.findByText(/已恢复 100 项/)).toBeInTheDocument();
  });

  it('preserves completed cleanup counts when the follow-up storage refresh fails', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '按策略清理' })).not.toBeDisabled());
    vi.mocked(api.getStorage).mockRejectedValue(new Error('storage unavailable'));
    fireEvent.click(screen.getByRole('button', { name: '按策略清理' }));
    expect(await screen.findByText(/清理完成：删除 1 个文件/)).toBeInTheDocument();
    expect(screen.getByText(/文件操作结果已保留，但刷新失败/)).toBeInTheDocument();
  });

  it('shows partial cleanup cancellation with actual counts and an estimated remainder', async () => {
    vi.mocked(api.cleanupTranscodeCache).mockResolvedValue({ deletedFileCount: 2, freedBytes: 1024,
      failedFileCount: 0, remainingBytes: 2048, cancelled: true, unprocessedFileCount: 3, remainingBytesEstimated: true });
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '存储概览' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '按策略清理' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: '按策略清理' }));
    expect(await screen.findByText(/清理已停止：删除 2 个文件.*未执行 3 个.*剩余约/)).toBeInTheDocument();
    expect(screen.queryByText(/清理完成：/)).not.toBeInTheDocument();
  });

  it('retries only the failed and unprocessed long IDs after a partial Ctrl+Z', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => ({ ...initialItem, id: String(100 + i), avid: String(100 + i), title: 'Video ' + i }));
    const ids = rows.map(row => longTrashId + '_' + row.avid);
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage(rows)).mockResolvedValue(createCachePage([]));
    vi.mocked(api.moveToTrash).mockResolvedValue({ moved: rows.map(row => row.avid), failed: [], entryIds: ids });
    vi.mocked(api.restoreTrash).mockResolvedValueOnce({
      restored: [ids[0], ids[2]], failed: [ids[1]], unprocessed: [ids[3]], cancelled: true,
    }).mockResolvedValueOnce({ restored: [ids[1], ids[3]], failed: [] });

    render(<App />);
    await screen.findByText('测试缓存');
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    for (const row of rows) fireEvent.click(await screen.findByRole('checkbox', { name: '选择 ' + row.title }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('包括未完成或未被索引的内容');
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(api.moveToTrash).toHaveBeenCalledWith(initial.settings.rootPath, indexToken, rows.map(row => ({ avid: row.avid }))));
    await screen.findByText(/可按 Ctrl\+Z 撤销/);
    expect(screen.getByRole('button', { name: /撤销删除/ })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(api.restoreTrash).toHaveBeenNthCalledWith(1, initial.settings.rootPath, ids));
    await waitFor(() => expect(screen.getByRole('button', { name: /撤销删除/ })).not.toBeDisabled());
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(api.restoreTrash).toHaveBeenNthCalledWith(2, initial.settings.rootPath, [ids[1], ids[3]]));
    await waitFor(() => expect(screen.queryByRole('button', { name: /撤销删除/ })).not.toBeInTheDocument());
  });

  it.each(['restore', 'purge'] as const)('keeps undo only for entries left in the trash after a partial manual %s', async action => {
    const rows = [initialItem, { ...initialItem, id: '101', avid: '101', title: '第二项' }];
    const entries = rows.map(row => ({ id: 'trash-' + row.avid, avid: row.avid, title: row.title, sizeBytes: 1, deletedAt: null }));
    vi.mocked(api.getInitialState).mockResolvedValue({ ...initial, capabilities: { ...initial.capabilities, trashPurge: true } });
    vi.mocked(api.scan).mockResolvedValueOnce(createCachePage(rows)).mockResolvedValue(createCachePage([]));
    vi.mocked(api.moveToTrash).mockResolvedValue({ moved: rows.map(row => row.avid), failed: [], entryIds: entries.map(entry => entry.id) });
    vi.mocked(api.listTrash).mockResolvedValue(entries);
    await renderScannedLibrary();
    for (const row of rows) fireEvent.click(screen.getByRole('checkbox', { name: '选择 ' + row.title }));
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await screen.findByText(/可按 Ctrl\+Z 撤销/);
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await screen.findByText('第二项');

    if (action === 'restore') {
      vi.mocked(api.restoreTrash).mockResolvedValueOnce({ restored: [entries[0].id], failed: [entries[1].id] });
      fireEvent.click(screen.getByRole('checkbox', { name: '选择本页可恢复条目' }));
      fireEvent.click(screen.getByRole('button', { name: '恢复所选' }));
      await screen.findByText(/已恢复 1 项，失败 1 项/);
    } else {
      vi.mocked(api.purgeTrashSnapshot).mockResolvedValueOnce({ purged: [entries[0].id], failed: [entries[1].id] });
      fireEvent.click(screen.getByRole('button', { name: '清空回收站' }));
      fireEvent.change(screen.getByLabelText('输入确认文字'), { target: { value: '永久删除' } });
      fireEvent.click(screen.getByRole('button', { name: '确认' }));
      await screen.findByText(/已永久删除 1 项，失败 1 项/);
    }

    await waitFor(() => expect(screen.getByRole('button', { name: /撤销删除/ })).toBeEnabled());
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(api.restoreTrash).toHaveBeenLastCalledWith(initial.settings.rootPath, [entries[1].id]));
  });

  it('does not expose permanent purge when the host capability is unavailable', async () => {
    render(<App />);
    await screen.findByText('测试缓存');
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    expect(screen.queryByRole('button', { name: '清空回收站' })).not.toBeInTheDocument();
    expect(screen.getByText(/当前平台暂不支持永久清理/)).toBeInTheDocument();
  });

  it('binds trash to the active root and purges the complete displayed id list', async () => {
    const entries = [
      {
        id: 'trash-entry-100', avid: '100', title: '旧缓存一', sizeBytes: 32 * 1024 * 1024,
        deletedAt: '2026-08-26T01:00:00Z', originalPath: 'D:\\Bilibili\\download\\100',
      },
      {
        id: 'trash-entry-101', avid: '101', title: '旧缓存二', sizeBytes: 16 * 1024 * 1024,
        deletedAt: '2026-08-26T02:00:00Z', originalPath: 'D:\\Bilibili\\download\\101',
      },
    ];
    vi.mocked(api.getInitialState).mockResolvedValue({
      ...initial,
      capabilities: { ...initial.capabilities, trashPurge: true },
      trash: [{ ...entries[0], title: '不应采用 InitialState 中的旧条目' }],
    });
    vi.mocked(api.listTrash).mockResolvedValue(entries);
    vi.mocked(api.purgeTrash).mockResolvedValue({ purged: entries.map((entry) => entry.id), failed: [] });

    render(<App />);
    await screen.findByText('测试缓存');
    expect(api.listTrash).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await waitFor(() => expect(api.listTrash).toHaveBeenCalledWith('D:\\Bilibili\\download'));
    expect(await screen.findByText('旧缓存一')).toBeInTheDocument();
    expect(screen.queryByText('不应采用 InitialState 中的旧条目')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '清空回收站' }));
    const dialog = screen.getByRole('dialog', { name: '彻底清空回收站（2 项）' });
    expect(dialog).toHaveTextContent('D:\\Bilibili\\download');
    expect(dialog).toHaveTextContent('48.0 MB');
    fireEvent.change(screen.getByLabelText('输入确认文字'), { target: { value: '永久删除' } });
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(api.purgeTrash).toHaveBeenCalledWith(
      'D:\\Bilibili\\download',
      ['trash-entry-100', 'trash-entry-101'],
      '永久删除',
    ));
  });

  it('marks the host offline when the bridge reports it unavailable', async () => {
    render(<App />);
    expect(await screen.findByText('服务正常')).toBeInTheDocument();
    expect(hostUnavailableListener).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.search).mockClear();

    act(() => { hostUnavailableListener?.('Desktop Host 已退出。'); });
    expect(await screen.findByText('服务未连接')).toBeInTheDocument();
    expect(screen.getByText('Desktop Host 已退出。')).toBeInTheDocument();
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: '旧索引不得重发' } });
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 450)); });
    expect(api.search).not.toHaveBeenCalled();
  });

  it('drops the old index when Host rejects a search with stale_index', async () => {
    render(<App />);
    expect(await screen.findByText('测试缓存')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(api.scan).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.search).mockRejectedValueOnce(new IpcError('The cache index token is missing or no longer current. Run scan again.', 'stale_index'));

    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: '触发过期索引' } });
    await waitFor(() => expect(api.search).toHaveBeenCalledOnce());
    expect(await screen.findByText('缓存索引已失效，请重新扫描。')).toBeInTheDocument();
    expect(screen.queryByText('测试缓存')).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText('搜索标题、UP 主、BV 号或 AV 号'), { target: { value: '不得重用旧索引' } });
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 450)); });
    expect(api.search).toHaveBeenCalledOnce();
  });

  it('keeps the Host online when a domain operation fails', async () => {
    render(<App />);
    expect(await screen.findByText('服务正常')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());
    vi.mocked(api.scan).mockRejectedValueOnce(new Error('缓存目录格式无效'));

    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    expect(await screen.findByText('缓存目录格式无效')).toBeInTheDocument();
    expect(screen.getByText('服务正常')).toBeInTheDocument();
    expect(screen.queryByText('服务未连接')).not.toBeInTheDocument();
  });

  it('treats cancellation as informational and keeps the Host online', async () => {
    const pendingScan = deferred<ScanResult>();
    vi.mocked(api.scan).mockImplementationOnce(() => pendingScan.promise);
    render(<App />);
    expect(await screen.findByText('服务正常')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /扫描缓存/ })).not.toBeDisabled());

    fireEvent.click(screen.getByRole('button', { name: /扫描缓存/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledOnce());
    await act(async () => { pendingScan.reject(new IpcError('The operation was cancelled.', 'cancelled')); });

    expect(await screen.findByText('操作已取消。')).toBeInTheDocument();
    expect(screen.getByText('服务正常')).toBeInTheDocument();
    expect(screen.queryByText('服务未连接')).not.toBeInTheDocument();
  });
});
