import { BrowserWindow, app, clipboard, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron';
import { lstat, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  AppSettings,
  CacheDetails,
  CacheDetailsRequest,
  CachePage,
  DesktopInfo,
  HostProgress,
  OperationState,
  JsonObject,
  PlayerPreference,
  SearchRequest,
  SelectionTarget,
} from '../shared/contracts';
import { DEFAULT_CACHE_PAGE_SIZE, MAXIMUM_CACHE_PAGE_SIZE, MAXIMUM_SEARCH_KEYWORD_LENGTH } from '../shared/contracts';
import { channels } from '../shared/channels';
import { DesktopHostBridge, type HostCall } from './host-bridge';
import { isRecord } from './protocol';
import {
  validateAppSettings,
  validateDiagnosticsExport,
  validateScanIssueLocation,
  validateCacheDetails,
  validateCachePage,
  validateHostHealth,
  validateInitialState,
  validateScanResult,
  validatePlaybackBatchResult,
  validateExportBatchResult,
  validateArtifactCleanupResult,
  validateTrashMoveResult,
  validateTrashRestoreResult,
  validateTrashPurgeResult,
  validateTrashPage,
  validateStorageSnapshot,
  validateTrashList,
  validateTrashSnapshotPurgeResult,
} from './host-contract-validation';
import { developmentRendererUrl, packagedRendererUrl } from './renderer-protocol';
import { ipcFailure } from '../shared/ipc-result';
import type { TaskHistoryStore } from './task-history';
import { boundedString as assertString, pathValue as assertPath, booleanValue as assertBoolean, boundedInteger as assertInteger } from './ipc-validation';

const allowedSettingKeys = new Set<keyof AppSettings>([
  'rootPath', 'rememberRootPath', 'scanOnStartup', 'includeIncomplete', 'keyword', 'splitKeywords', 'anyKeywords',
  'includePartName', 'includeOwnerName', 'includeBvid', 'includeAvid',
  'caseSensitive', 'matchMode', 'playerPreference',
  'transcodeCacheRetentionDays', 'transcodeCacheMaxSizeGigabytes',
]);

import type { UpdateManager } from './update-manager';

export function registerIpc(bridge: DesktopHostBridge, getWindow: () => BrowserWindow | null, history?: TaskHistoryStore, updates?: Pick<UpdateManager, 'state' | 'act'>, shuttingDown = () => false): () => void {
  type SenderState = {
    sender: IpcMainInvokeEvent['sender'];
    calls: Map<string, HostCall<unknown>>;
    reportingProgress: Set<string>;
    detailCallIds: Set<string>;
    searchCallIds: Set<string>;
    uncertainIds: Set<string>;
    operationStates: Map<string, OperationState>;
    onDestroyed(): void;
  };
  const activeRequests = new Map<number, SenderState>();
  type ExportSession = {
    id: string;
    sender: IpcMainInvokeEvent['sender'];
    rootPath: string;
    targets: SelectionTarget[];
    indexToken: string;
    includeIncomplete: boolean;
    outputPath?: string;
    approved: Set<string>;
    requested: Set<string>;
    busy: boolean;
    onDestroyed(): void;
  };
  const exportSessions = new Map<number, ExportSession>();
  const latestPublishedExport = new WeakMap<IpcMainInvokeEvent['sender'], { id: string; path: string }>();
  const clearExportSession = (senderId: number) => {
    const session = exportSessions.get(senderId);
    if (!session) return;
    session.sender.removeListener('destroyed', session.onDestroyed);
    exportSessions.delete(senderId);
  };
  const handlers: Array<[string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown]> = [];
  // Include the entire IPC invocation, including native dialogs before a Host
  // call starts. Host-call tracking alone leaves a reload race in those gaps.
  const pendingInvocations = new Map<number, number>();
  const handle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
    handlers.push([channel, listener]);
    ipcMain.handle(channel, (event, ...args) => {
      if (updates?.state.status === 'installing') return ipcFailure(new Error('正在安装更新。'));
      const tracked = channel !== channels.reloadWhenIdle;
      if (tracked) pendingInvocations.set(event.sender.id, (pendingInvocations.get(event.sender.id) ?? 0) + 1);
      const finish = () => {
        if (!tracked) return;
        const remaining = (pendingInvocations.get(event.sender.id) ?? 1) - 1;
        if (remaining) pendingInvocations.set(event.sender.id, remaining);
        else pendingInvocations.delete(event.sender.id);
      };
      try {
        const result = listener(event, ...args);
        if (result instanceof Promise) return result.catch(ipcFailure).finally(finish);
        finish();
        return result;
      } catch (error) { finish(); return ipcFailure(error); }
    });
  };
  const host = (method: string, params: JsonObject = {}, timeoutMs?: number): HostCall<unknown> =>
    bridge.call<unknown>(method, params, timeoutMs);
  const track = async <T>(event: IpcMainInvokeEvent, call: HostCall<T>, kind?: 'cache-details' | 'search'): Promise<T> => {
    const sender = event.sender;
    const senderId = sender.id;
    if (sender.isDestroyed()) {
      call.cancel();
      return call.promise;
    }
    let state = activeRequests.get(senderId);
    if (!state) {
      const onDestroyed = () => {
        const current = activeRequests.get(senderId);
        if (!current) return;
        activeRequests.delete(senderId);
        for (const activeCall of current.calls.values()) activeCall.cancel();
      };
      state = { sender, calls: new Map<string, HostCall<unknown>>(), reportingProgress: new Set(), detailCallIds: new Set<string>(),
        searchCallIds: new Set<string>(), uncertainIds: new Set<string>(), operationStates: new Map(), onDestroyed };
      activeRequests.set(senderId, state);
      sender.once('destroyed', onDestroyed);
    }
    state.calls.set(call.id, call as HostCall<unknown>);
    if (kind === 'cache-details') state.detailCallIds.add(call.id);
    if (kind === 'search') state.searchCallIds.add(call.id);
    try {
      return await call.promise;
    } finally {
      const current = activeRequests.get(senderId);
      current?.calls.delete(call.id);
      if (current?.reportingProgress.delete(call.id) && !sender.isDestroyed())
        sender.send(channels.progress, { requestId: call.id, finished: true });
      current?.detailCallIds.delete(call.id);
      current?.searchCallIds.delete(call.id);
      if (current?.calls.size === 0 && current.uncertainIds.size === 0) {
        current.sender.removeListener('destroyed', current.onDestroyed);
        activeRequests.delete(senderId);
      }
    }
  };

  handle(channels.update, (event, action) => {
    assertTrusted(event);
    if (!updates || (action !== 'state' && action !== 'check' && action !== 'download' && action !== 'install' && action !== 'open')) throw Error('更新操作无效。');
    return updates.act(action, () => shuttingDown() || pendingInvocations.size > 1 || (pendingInvocations.get(event.sender.id) ?? 0) > 1 ||
      activeRequests.size > 0);
  });
  handle(channels.reloadWhenIdle, (event) => {
    assertTrusted(event);
    if (pendingInvocations.get(event.sender.id) || activeRequests.get(event.sender.id)?.calls.size) return false;
    // Unknown outcomes remain in activeRequests and are restored after reload.
    // Reload must never acknowledge them or replay the original operation.
    clearExportSession(event.sender.id);
    event.sender.reload();
    return true;
  });
  handle(channels.taskHistory, event => {
    assertTrusted(event);
    return history?.snapshot() ?? { entries: [] };
  });
  handle(channels.exportOutput, async (event, taskId, action) => {
    assertTrusted(event);
    const id = assertNonEmptyString(taskId, 'taskId', 128);
    if (action !== 'copy' && action !== 'open') throw new TypeError('导出目录操作无效。');
    const recent = latestPublishedExport.get(event.sender);
    const directory = recent?.id === id ? recent.path : await history?.publishedExportPath(id);
    if (!directory || !path.isAbsolute(directory) || directory.includes('\0')) throw new Error('无法找到这次导出的发布记录。');
    if (action === 'copy') {
      clipboard.writeText(directory);
      return;
    }
    const info = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new Error('导出目录已移动或删除。可复制原路径进行查找。');
      throw new Error('无法访问导出目录，请检查读取权限。');
    });
    if (!info.isDirectory()) throw new Error('原导出路径已被替换。可复制原路径进行查找。');
    // Keep directory semantics if the path is replaced after the check.
    const openError = await shell.openPath(path.join(directory, path.sep));
    if (openError) throw new Error('无法打开导出目录：' + openError);
  });
  handle(channels.health, async (event) => {
    assertTrusted(event);
    return validateHostHealth(await track(event, host('health', {}, 15_000)));
  });
  handle(channels.initialState, async (event) => {
    assertTrusted(event);
    return validateInitialState(await track(event, host('initialState')));
  });
  handle(channels.settingsUpdate, async (event, patch) => {
    assertTrusted(event);
    return validateAppSettings(await track(event, host('settings.update', validateSettingsPatch(patch))));
  });
  handle(channels.chooseRoot, async (event, defaultPath) => {
    assertTrusted(event);
    const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
    const options = {
      title: '选择 B 站缓存根目录',
      defaultPath: optionalPath(defaultPath),
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle(channels.scan, async (event, options) => {
    assertTrusted(event);
    if (!isRecord(options)) throw new TypeError('扫描参数必须是对象。');
    const request = {
      rootPath: assertPath(options.rootPath, 'rootPath'),
      includeIncomplete: assertBoolean(options.includeIncomplete, 'includeIncomplete'),
      ...(options.incremental === undefined ? {} : { incremental: assertBoolean(options.incremental, 'incremental') }),
      ...(options.persistSettings === undefined
        ? {}
        : { persistSettings: assertBoolean(options.persistSettings, 'persistSettings') }),
      offset: options.offset === undefined ? 0 : assertInteger(options.offset, 'offset', 0, 2_147_483_647),
      pageSize: options.pageSize === undefined ? DEFAULT_CACHE_PAGE_SIZE : assertInteger(options.pageSize, 'pageSize', 1, MAXIMUM_CACHE_PAGE_SIZE),
    };
    const result = validateScanResult(await track(event, host('scan', request)));
    assertPageMatchesRequest(result, request, 'scan');
    return result;
  });
  handle(channels.cancel, async (event) => {
    assertTrusted(event);
    const calls = [...(activeRequests.get(event.sender.id)?.calls.values() ?? [])];
    let cancelled = false;
    for (const call of calls) cancelled = call.cancel() || cancelled;
    return cancelled;
  });
  handle(channels.scanIssueLocation, async (event, indexToken, issueId) => {
    assertTrusted(event);
    const result = validateScanIssueLocation(await track(event, host('scan.issueLocation', {
      indexToken: assertString(indexToken, 'indexToken', 128), issueId: assertInteger(issueId, 'issueId', 0, 99),
    })));
    const error = await shell.openPath(result.path);
    if (error) throw new Error(error);
    return true;
  });
  handle(channels.search, async (event, request) => {
    assertTrusted(event);
    const validatedRequest = validateSearchRequest(request);
    const state = activeRequests.get(event.sender.id);
    for (const id of state?.searchCallIds ?? []) state?.calls.get(id)?.cancel();
    const result = validateCachePage(await track(event, host('search', validatedRequest as unknown as JsonObject), 'search'));
    assertPageMatchesRequest(result, validatedRequest, 'search', true);
    return result;
  });
  handle(channels.searchCancel, (event) => {
    assertTrusted(event);
    const state = activeRequests.get(event.sender.id);
    let requested = false;
    for (const id of state?.searchCallIds ?? []) requested = state?.calls.get(id)?.cancel() === true || requested;
    return requested;
  });
  handle(channels.operationStates, (event) => {
    assertTrusted(event);
    const state = activeRequests.get(event.sender.id);
    return [...(state?.operationStates.values() ?? [])].map(value => ({ ...value }));
  });
  handle(channels.acknowledgeUncertain, async (event, value) => {
    assertTrusted(event);
    const id = assertNonEmptyString(value, 'requestId', 128);
    const state = activeRequests.get(event.sender.id);
    if (!state?.uncertainIds.has(id)) return false;
    const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
    const options = { type: 'warning' as const, title: '确认操作结果',
      message: '是否已核对输出文件或缓存状态？',
      detail: '上次操作可能已经完成。解除限制不会撤销操作，请确认后再重试。',
      buttons: ['返回检查', '已核对，解除限制'], defaultId: 0, cancelId: 0, noLink: true };
    const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (answer.response !== 1 || event.sender.isDestroyed()) return false;
    return bridge.acknowledgeUncertain(id);
  });
  handle(channels.cacheDetails, async (event, request) => {
    assertTrusted(event);
    const validatedRequest = validateCacheDetailsRequest(request);
    const state = activeRequests.get(event.sender.id);
    for (const id of state?.detailCallIds ?? []) state?.calls.get(id)?.cancel();
    const result = validateCacheDetails(await track(
      event,
      host('cache.details', validatedRequest as unknown as JsonObject),
      'cache-details',
    ));
    assertPageMatchesRequest(result, validatedRequest, 'cache.details', true);
    if (result.avid !== validatedRequest.avid) throw new TypeError('Desktop Host 返回的 cache.details.avid 与请求不一致。');
    return result;
  });
  handle(channels.cacheDetailsCancel, async (event) => {
    assertTrusted(event);
    const state = activeRequests.get(event.sender.id);
    if (!state) return false;
    let cancelled = false;
    for (const requestId of [...state.detailCallIds]) {
      cancelled = state.calls.get(requestId)?.cancel() === true || cancelled;
    }
    return cancelled;
  });
  handle(channels.storageGet, async (event, rootPath) => {
    assertTrusted(event);
    return validateStorageSnapshot(await track(event, host(
      'storage.get',
      rootPath === undefined ? {} : { rootPath: rootPath === '' ? '' : assertPath(rootPath, 'rootPath') },
    )));
  });
  handle(channels.artifactsCleanup, async (event) => {
    assertTrusted(event);
    return validateArtifactCleanupResult(await track(event, host('artifacts.cleanup')));
  });
  handle(channels.artifactsClear, async (event) => {
    assertTrusted(event);
    const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
    const options = {
      type: 'warning' as const,
      title: '清空转码缓存',
      message: '确定要清空全部受管转码缓存吗？',
      detail: '此操作不会删除 B 站原始缓存；正在生成且被锁定的产物可能无法删除，结果会显示失败数量。',
      buttons: ['清空转码缓存', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const confirmation = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (confirmation.response !== 0) return null;
    return validateArtifactCleanupResult(await track(event, host('artifacts.clear', { confirmed: true })));
  });
  handle(channels.artifactsOpen, async (event) => {
    assertTrusted(event);
    const storage = validateStorageSnapshot(await track(event, host('storage.get', { rootPath: '' })));
    const managedPath = storage.transcodeCache.path;
    if (!managedPath || !path.isAbsolute(managedPath)) {
      throw new Error('Desktop Host 未返回有效的受管转码缓存目录。');
    }

    await mkdir(managedPath, { recursive: true });
    const openError = await shell.openPath(managedPath);
    if (openError) throw new Error(`无法打开转码缓存目录：${openError}`);
    return true;
  });
  handle(channels.trashMove, async (event, rootPath, indexToken, targets) => {
    assertTrusted(event);
    return validateTrashMoveResult(await track(event, host('trash.move', {
      rootPath: assertPath(rootPath, 'rootPath'),
      indexToken: assertNonEmptyString(indexToken, 'indexToken', 128),
      targets: validateTargets(targets).map(target => ({ avid: target.avid,
        ...(target.pageIndexes ? { pageIndexes: target.pageIndexes } : {}) })),
    })));
  });
  handle(channels.trashList, async (event, rootPath) => {
    assertTrusted(event);
    return validateTrashList(await track(event, host('trash.list', { rootPath: assertPath(rootPath, 'rootPath') })));
  });
  handle(channels.trashRestore, async (event, rootPath, entryIds) => {
    assertTrusted(event);
    return validateTrashRestoreResult(await track(event, host('trash.restore', {
      rootPath: assertPath(rootPath, 'rootPath'),
      entryIds: validateNonEmptyStringArray(entryIds, 'entryIds', 20_000),
    })));
  });
  handle(channels.trashPurge, async (event, rootPath, entryIds, confirmationText) => {
    assertTrusted(event);
    assertPurgeConfirmation(confirmationText);
    const validatedRoot = assertPath(rootPath, 'rootPath');
    const validatedIds = validateNonEmptyStringArray(entryIds, 'entryIds', 10_000);
    const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
    const options = {
      type: 'warning' as const,
      title: '永久清空应用回收站',
      message: '确定要永久删除应用回收站中的缓存吗？',
      detail: '此操作无法撤销。将清理 ' + validatedRoot + ' 中界面列出的 ' + validatedIds.length + ' 项；Host 会再次核对目录和完整条目集合。',
      buttons: ['永久删除', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const confirmation = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (confirmation.response !== 0) return { purged: [], failed: [], cancelled: true, unprocessed: validatedIds };
    return validateTrashPurgeResult(await track(event, host('trash.purge', {
      rootPath: validatedRoot,
      entryIds: validatedIds,
      confirmed: true,
      confirmationText,
    })));
  });
  handle(channels.trashPage, async (event, rootPath, options = {}) => {
    assertTrusted(event);
    if (!isRecord(options)) throw new TypeError('Invalid trash page options.');
    const request = { rootPath: assertPath(rootPath, 'rootPath'),
      offset: options.offset === undefined ? 0 : assertInteger(options.offset, 'offset', 0, 2_147_483_647),
      pageSize: options.pageSize === undefined ? 100 : assertInteger(options.pageSize, 'pageSize', 1, 200),
      ...(options.snapshotToken === undefined ? {} : { snapshotToken: assertNonEmptyString(options.snapshotToken, 'snapshotToken', 128) }) };
    const result = validateTrashPage(await track(event, host('trash.page', request)));
    if (result.offset !== request.offset || result.pageSize !== request.pageSize ||
      (request.snapshotToken !== undefined && result.snapshotToken !== request.snapshotToken)) throw new TypeError('Trash page does not match request.');
    return result;
  });
  handle(channels.trashPurgeSnapshot, async (event, rootPath, token, confirmationText) => {
    assertTrusted(event);
    assertPurgeConfirmation(confirmationText);
    const request = { rootPath: assertPath(rootPath, 'rootPath'), snapshotToken: assertNonEmptyString(token, 'snapshotToken', 128) };
    const snapshot = validateTrashPage(await track(event, host('trash.page', { ...request, offset: 0, pageSize: 1 })));
    if (snapshot.snapshotToken !== request.snapshotToken || snapshot.offset !== 0 || snapshot.pageSize !== 1) throw new TypeError('Trash snapshot mismatch.');
    if (snapshot.canPurgeSnapshot === false) throw new Error('回收站条目过多，无法一次永久清空。请先分页恢复所需内容。');
    const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
    const options = { type: 'warning' as const, title: '永久清空应用回收站', message: '确定要永久删除整个回收站快照吗？',
      detail: `${request.rootPath}：${snapshot.totalItems} 项，${snapshot.totalSizeBytes} 字节。此操作无法撤销，Host 将重新核对完整集合。`,
      buttons: ['永久删除', '取消'], defaultId: 1, cancelId: 1, noLink: true };
    const confirmation = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
    if (confirmation.response !== 0) return null;
    return validateTrashSnapshotPurgeResult(await track(event, host('trash.purgeSnapshot', { ...request, confirmed: true, confirmationText })));
  });
  handle(channels.play, async (event, rootPath, targets, playerPreference, includeIncomplete, indexToken) => {
    assertTrusted(event);
    const call = host('play', {
      indexToken: assertNonEmptyString(indexToken, 'indexToken', 128),
      rootPath: assertPath(rootPath, 'rootPath'),
      targets: validateTargets(targets).map(target => ({ avid: target.avid, ...(target.pageIndexes ? { pageIndexes: target.pageIndexes } : {}) })),
      playerPreference: validatePlayer(playerPreference),
      includeIncomplete: assertBoolean(includeIncomplete, 'includeIncomplete'),
    });
    return validatePlaybackBatchResult(await track(event, call));
  });
  handle(channels.exportMedia, async (event, rootPath, targets, suggestedName, includeIncomplete, confirmation, indexToken) => {
    assertTrusted(event);
    const validatedRoot = assertPath(rootPath, 'rootPath');
    const validatedTargets = validateTargets(targets);
    const incomplete = assertBoolean(includeIncomplete, 'includeIncomplete');
    const validatedToken = assertNonEmptyString(indexToken, 'indexToken', 128);
    const senderId = event.sender.id;
    let session = exportSessions.get(senderId);
    if (session?.busy) throw new Error('此窗口的导出尚未结束。');
    if (confirmation !== undefined) {
      if (!isRecord(confirmation) || !session || session.sender !== event.sender ||
          confirmation.id !== session.id || session.rootPath !== validatedRoot || session.indexToken !== validatedToken ||
          session.includeIncomplete !== incomplete || JSON.stringify(session.targets) !== JSON.stringify(validatedTargets))
        throw new TypeError('导出确认已失效或与原始目标不一致。');
      const approvals = validateStringArray(confirmation.approvals, 'approvals', 10_000, 64);
      if (approvals.some(token => !/^[0-9a-f]{64}$/.test(token) ||
          (!session!.requested.has(token) && !session!.approved.has(token))))
        throw new TypeError('导出确认包含未请求的转码许可。');
      if (new Set([...session.approved, ...approvals]).size > 10_000) throw new TypeError('转码许可数量超出限制。');
      for (const token of approvals) session.approved.add(token);
    } else {
      clearExportSession(senderId);
      const onDestroyed = () => clearExportSession(senderId);
      session = { id: randomUUID(), sender: event.sender, rootPath: validatedRoot, targets: validatedTargets,
        indexToken: validatedToken, includeIncomplete: incomplete, approved: new Set(), requested: new Set(), busy: false, onDestroyed };
      exportSessions.set(senderId, session);
      event.sender.once('destroyed', onDestroyed);
    }
    session.busy = true;
    try {
      if (!session.outputPath) {
        const outputPath = await chooseExportDestination(event, getWindow, suggestedName, 'media-directory');
        if (!outputPath || event.sender.isDestroyed() || exportSessions.get(senderId) !== session) {
          if (exportSessions.get(senderId) === session) clearExportSession(senderId);
          return null;
        }
        session.outputPath = outputPath;
      }
      const call = host('export', {
        rootPath: session.rootPath,
        indexToken: session.indexToken,
        targets: session.targets.map(target => ({ avid: target.avid, ...(target.pageIndexes ? { pageIndexes: target.pageIndexes } : {}) })),
        outputPath: session.outputPath,
        includeIncomplete: session.includeIncomplete,
        transcodeApprovals: [...session.approved],
      });
      const result = validateExportBatchResult(await track(event, call));
      if (exportSessions.get(senderId) !== session) return result;
      if (result.published && result.outputPath) {
        latestPublishedExport.set(event.sender, { id: call.id, path: result.outputPath });
        clearExportSession(senderId);
        return { ...result, taskId: call.id };
      }
      session.requested = new Set(result.transcodeRequirements?.map(item => item.approvalToken) ?? []);
      return { ...result, confirmationId: session.id };
    } finally {
      session.busy = false;
    }
  });
  handle(channels.exportDiagnostics, async (event, suggestedName, rootPath) => {
    assertTrusted(event);
    const outputPath = await chooseExportDestination(event, getWindow, suggestedName, 'diagnostics');
    if (!outputPath) return null;
    const call = host('diagnostics.export', {
      outputPath,
      ...(rootPath === undefined || rootPath === '' ? {} : { rootPath: assertPath(rootPath, 'rootPath') }),
    });
    const result = validateDiagnosticsExport(await track(event, call));
    const expected = path.resolve(outputPath);
    const actual = path.resolve(result.outputPath);
    const same = process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
    if (!same) throw new TypeError('diagnostics.export.outputPath 与所选导出位置不一致。');
    return result;
  });
  handle(channels.desktopInfo, (event): DesktopInfo => {
    assertTrusted(event);
    return {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron,
      chromiumVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform as DesktopInfo['platform'],
      arch: process.arch as DesktopInfo['arch'],
      displayBackend: process.platform === 'linux' ? 'x11' : 'win32',
    };
  });

  const onEvent = (name: string, payload: unknown) => {
    if (name !== 'progress' || !isRecord(payload)) return;
    for (const state of activeRequests.values()) {
      if (typeof payload.requestId === 'string' && state.calls.has(payload.requestId) && !state.sender.isDestroyed()) {
        state.reportingProgress.add(payload.requestId);
        state.sender.send(channels.progress, payload as unknown as HostProgress);
      }
    }
  };
  const onOperationState = (payload: OperationState) => {
    if (!isRecord(payload) || typeof payload.requestId !== 'string' || typeof payload.operation !== 'string' ||
        typeof payload.sideEffects !== 'boolean' || !['cancelling', 'unconfirmed', 'unknown', 'settled'].includes(payload.state)) return;
    for (const [senderId, state] of activeRequests) {
      if (!state.calls.has(payload.requestId) && !state.uncertainIds.has(payload.requestId)) continue;
      if (payload.state === 'settled') state.operationStates.delete(payload.requestId);
      else state.operationStates.set(payload.requestId, { ...payload });
      if (payload.state === 'unknown') state.uncertainIds.add(payload.requestId);
      if (payload.state === 'settled') state.uncertainIds.delete(payload.requestId);
      if (!state.sender.isDestroyed()) state.sender.send(channels.operationState, payload);
      if (state.calls.size === 0 && state.uncertainIds.size === 0) {
        state.sender.removeListener('destroyed', state.onDestroyed);
        activeRequests.delete(senderId);
      }
    }
  };
  const onUnavailable = (message: string) => {
    for (const senderId of exportSessions.keys()) clearExportSession(senderId);
    getWindow()?.webContents.send(channels.unavailable, message);
  };
  bridge.on('event', onEvent);
  bridge.on('unavailable', onUnavailable);
  bridge.on('operation-state', onOperationState);

  return () => {
    for (const [channel] of handlers) ipcMain.removeHandler(channel);
    for (const state of activeRequests.values()) {
      state.sender.removeListener('destroyed', state.onDestroyed);
      for (const call of state.calls.values()) call.cancel();
    }
    activeRequests.clear();
    for (const senderId of exportSessions.keys()) clearExportSession(senderId);
    bridge.off('event', onEvent);
    bridge.off('unavailable', onUnavailable);
    bridge.off('operation-state', onOperationState);
  };
}

async function chooseExportDestination(
  event: IpcMainInvokeEvent,
  getWindow: () => BrowserWindow | null,
  suggestedName: unknown,
  kind: 'media-directory' | 'diagnostics',
): Promise<string | null> {
  const safeName = safeFileName(assertString(suggestedName, 'suggestedName', 160));
  const parent = BrowserWindow.fromWebContents(event.sender) ?? getWindow() ?? undefined;
  if (kind === 'media-directory') {
    const options = {
      title: '选择 MP4 导出目录',
      defaultPath: app.getPath('downloads'),
      buttonLabel: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    };
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options);
    return result.canceled || !result.filePaths[0] ? null : path.resolve(result.filePaths[0]);
  }
  const options = {
    title: '导出诊断报告',
    defaultPath: path.join(app.getPath('downloads'), safeName),
    filters: [{ name: 'ZIP 诊断包', extensions: ['zip'] }],
  };
  const result = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  return result.canceled || !result.filePath ? null : path.resolve(result.filePath);
}

function assertTrusted(event: IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame !== frame.top) throw new Error('拒绝来自子框架的 IPC 调用。');
  const url = frame.url;
  const trusted = url === developmentRendererUrl || url === packagedRendererUrl;
  if (!trusted) throw new Error('拒绝来自非可信页面的 IPC 调用。');
}

function validateSettingsPatch(value: unknown): Partial<AppSettings> {
  if (!isRecord(value)) throw new TypeError('设置补丁必须是对象。');
  const patch: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!allowedSettingKeys.has(key as keyof AppSettings)) throw new TypeError(`不允许修改设置：${key}`);
    if (key === 'rootPath' || key === 'keyword') patch[key] = assertString(item, key, key === 'rootPath' ? 32_768 : MAXIMUM_SEARCH_KEYWORD_LENGTH);
    else if (key === 'matchMode') {
      if (item !== 'contains' && item !== 'prefix' && item !== 'exact') throw new TypeError('无效匹配模式。');
      patch[key] = item;
    } else if (key === 'playerPreference') patch[key] = validatePlayer(item);
    else if (key === 'transcodeCacheRetentionDays') patch[key] = assertInteger(item, key, 1, 1825);
    else if (key === 'transcodeCacheMaxSizeGigabytes') patch[key] = assertInteger(item, key, 1, 128);
    else patch[key] = assertBoolean(item, key);
  }
  return patch as Partial<AppSettings>;
}

function validateSearchRequest(value: unknown): SearchRequest {
  if (!isRecord(value)) throw new TypeError('搜索参数必须是对象。');
  const matchMode = value.matchMode;
  if (matchMode !== 'contains' && matchMode !== 'prefix' && matchMode !== 'exact') throw new TypeError('无效匹配模式。');
  return {
    indexToken: assertNonEmptyString(value.indexToken, 'indexToken', 128),
    offset: assertInteger(value.offset, 'offset', 0, 2_147_483_647),
    pageSize: assertInteger(value.pageSize, 'pageSize', 1, MAXIMUM_CACHE_PAGE_SIZE),
    keyword: assertString(value.keyword, 'keyword', MAXIMUM_SEARCH_KEYWORD_LENGTH),
    matchMode,
    splitKeywords: assertBoolean(value.splitKeywords, 'splitKeywords'),
    anyKeywords: assertBoolean(value.anyKeywords, 'anyKeywords'),
    includePartName: assertBoolean(value.includePartName, 'includePartName'),
    includeOwnerName: assertBoolean(value.includeOwnerName, 'includeOwnerName'),
    includeBvid: assertBoolean(value.includeBvid, 'includeBvid'),
    includeAvid: assertBoolean(value.includeAvid, 'includeAvid'),
    caseSensitive: assertBoolean(value.caseSensitive, 'caseSensitive'),
  };
}

function validateCacheDetailsRequest(value: unknown): CacheDetailsRequest {
  if (!isRecord(value)) throw new TypeError('缓存详情参数必须是对象。');
  return {
    indexToken: assertNonEmptyString(value.indexToken, 'indexToken', 128),
    avid: assertNonEmptyString(value.avid, 'avid', 64),
    offset: value.offset === undefined ? 0 : assertInteger(value.offset, 'offset', 0, 2_147_483_647),
    pageSize: value.pageSize === undefined
      ? DEFAULT_CACHE_PAGE_SIZE
      : assertInteger(value.pageSize, 'pageSize', 1, MAXIMUM_CACHE_PAGE_SIZE),
  };
}

function assertPageMatchesRequest(
  page: Pick<CachePage, 'indexToken' | 'offset' | 'pageSize'> | Pick<CacheDetails, 'indexToken' | 'offset' | 'pageSize'>,
  request: { indexToken?: string; offset: number; pageSize: number },
  label: string,
  compareToken = false,
): void {
  if (page.offset !== request.offset || page.pageSize !== request.pageSize) {
    throw new TypeError(`Desktop Host 返回的 ${label} 分页位置与请求不一致。`);
  }
  if (compareToken && page.indexToken !== request.indexToken) {
    throw new TypeError(`Desktop Host 返回的 ${label} 索引令牌与请求不一致。`);
  }
}

function validateTargets(value: unknown): SelectionTarget[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 1_000) throw new TypeError('目标列表必须包含 1–1000 项。');
  let totalPageIndexes = 0;
  return value.map((item, index) => {
    if (!isRecord(item)) throw new TypeError(`目标 ${index + 1} 无效。`);
    const avid = assertString(item.avid, 'avid', 64);
    let pageIndexes: number[] | undefined;
    if (item.pageIndexes !== undefined) {
      if (!Array.isArray(item.pageIndexes) || item.pageIndexes.length > 10_000) throw new TypeError('页面索引列表无效。');
      totalPageIndexes += item.pageIndexes.length;
      if (totalPageIndexes > 20_000) throw new TypeError('单次操作的页面索引总数不得超过 20000。');
      pageIndexes = item.pageIndexes.map((page) => assertInteger(page, 'pageIndex', 0, 1_000_000));
    }
    return { avid, pageIndexes };
  });
}

function validateStringArray(value: unknown, name: string, maximumCount: number, maximumLength: number): string[] {
  if (!Array.isArray(value) || value.length > maximumCount) {
    throw new TypeError(`${name} 必须是最多包含 ${maximumCount} 项的数组。`);
  }
  return value.map((item) => assertString(item, name, maximumLength));
}

function validateNonEmptyStringArray(value: unknown, name: string, maximumCount = 1_000): string[] {
  const result = validateStringArray(value, name, maximumCount, 4_096);
  if (result.length === 0) throw new TypeError(name + ' 必须至少包含 1 项。');
  return result;
}

function validatePlayer(value: unknown): PlayerPreference {
  if (value !== 'system' && value !== 'mpv' && value !== 'vlc') throw new TypeError('无效播放器偏好。');
  return value;
}

function assertPurgeConfirmation(value: unknown): asserts value is '永久删除' {
  if (value !== '永久删除') throw new TypeError('请输入“永久删除”以确认不可恢复的清空操作。');
}

function optionalPath(value: unknown): string | undefined {
  return value === undefined || value === '' ? undefined : assertPath(value, 'defaultPath');
}

function assertNonEmptyString(value: unknown, name: string, max: number): string {
  const result = assertString(value, name, max).trim();
  if (!result) throw new TypeError(`${name} 不能为空。`);
  return result;
}

function safeFileName(value: string): string {
  const name = path.basename(value).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim();
  return name || 'export';
}
