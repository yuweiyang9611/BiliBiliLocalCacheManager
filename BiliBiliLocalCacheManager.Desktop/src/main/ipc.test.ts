import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings, type JsonObject } from '../shared/contracts';
import { channels } from '../shared/channels';
import type { DesktopHostBridge } from './host-bridge';
import { TaskHistoryStore } from './task-history';

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
    electronMocks.handlers.set(channel, listener);
  }),
  removeHandler: vi.fn((channel: string) => {
    electronMocks.handlers.delete(channel);
  }),
  fromWebContents: vi.fn(() => null),
  getPath: vi.fn(() => path.resolve('downloads')),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  showMessageBox: vi.fn(),
  openPath: vi.fn(),
  writeText: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: electronMocks.fromWebContents },
  app: {
    getPath: electronMocks.getPath,
    getVersion: () => '0.4.0',
  },
  dialog: {
    showOpenDialog: electronMocks.showOpenDialog,
    showSaveDialog: electronMocks.showSaveDialog,
    showMessageBox: electronMocks.showMessageBox,
  },
  ipcMain: {
    handle: electronMocks.handle,
    removeHandler: electronMocks.removeHandler,
  },
  shell: { openPath: electronMocks.openPath },
  clipboard: { writeText: electronMocks.writeText },
}));

import { registerIpc } from './ipc';
import * as diskSpace from './disk-space';
import { IpcError, unwrapIpcResult } from '../shared/ipc-result';

interface Deferred {
  promise: Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

let unregister: (() => void) | undefined;

beforeEach(() => {
  electronMocks.handlers.clear();
  vi.clearAllMocks();
  electronMocks.getPath.mockReturnValue(path.resolve('downloads'));
});

afterEach(() => {
  vi.restoreAllMocks();
  unregister?.();
  unregister = undefined;
});

describe('IPC cancellable request tracking', () => {
  it('round-trips a long paged trash identity through restore', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(319);
    const root = path.resolve('cache', ...Array<string>(10).fill('x'.repeat(100)));
    const id = path.join(root, '.BiliBiliLocalCacheManager-Trash', 'v2_100_20260101000000_' + '1'.repeat(32));
    const request = invoke(channels.trashPage, owner, root);
    fake.pending.get(fake.calls[0].id)!.resolve({
      snapshotToken: 'snapshot', offset: 0, pageSize: 100, totalItems: 1, totalSizeBytes: 1, hasMore: false,
      items: [{ id, avid: '100', title: 'video', sizeBytes: 1, deletedAt: null, isRestorable: true }],
    });
    const page = await request as { items: { id: string }[] };
    const restored = invoke(channels.trashRestore, owner, root, [page.items[0].id]);
    expect(fake.calls[1]).toMatchObject({ method: 'trash.restore', params: { entryIds: [id] } });
    fake.pending.get(fake.calls[1].id)!.resolve({ restored: [id], failed: [] });
    expect(await restored).toMatchObject({ restored: [id] });
    await expect(invoke(channels.trashRestore, owner, root, ['x'.repeat(4097)])).rejects.toThrow(/4096/);
    expect(fake.calls).toHaveLength(2);
  });

  it('returns a plain error envelope instead of relying on Electron Error properties', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const raw = electronMocks.handlers.get(channels.health)!(trustedEvent(300));
    fake.pending.get(fake.calls[0].id)!.reject(new IpcError('Different wording', 'OUTCOME_UNKNOWN'));
    expect(structuredClone(await raw)).toEqual({ ipcFailure: { code: 'OUTCOME_UNKNOWN', message: 'Different wording' } });
  });

  it('preempts only details in the same window without a renderer cancel round trip', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const request = { indexToken: 'index-token-1', avid: '100' };
    const old = invoke(channels.cacheDetails, trustedEvent(301), request);
    const rejected = expect(old).rejects.toThrow();
    const other = invoke(channels.cacheDetails, trustedEvent(302), request);
    const next = invoke(channels.cacheDetails, trustedEvent(301), request);
    await rejected;
    expect(fake.cancelledIds).toEqual([fake.calls[0].id]);
    fake.pending.get(fake.calls[1].id)!.resolve(validCacheDetails());
    fake.pending.get(fake.calls[2].id)!.resolve(validCacheDetails());
    await Promise.all([other, next]);
  });

  it('refuses a browse-only trash snapshot before showing native permanent deletion confirmation', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const result = invoke(channels.trashPurgeSnapshot, trustedEvent(303), path.resolve('cache'), 'oversize', '永久删除');
    fake.pending.get(fake.calls[0].id)!.resolve({ snapshotToken: 'oversize', offset: 0, pageSize: 1, totalItems: 1000,
      totalSizeBytes: 1000, hasMore: true, canPurgeSnapshot: false,
      items: [{ id: 'entry', avid: '1', title: 'Video', sizeBytes: 1, deletedAt: null }] });
    await expect(result).rejects.toThrow(/分.*恢复/);
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled();
    expect(fake.calls.map(call => call.method)).toEqual(['trash.page']);
  });

  it('validates the complete trash snapshot before native confirmation and never accepts arbitrary ids', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    const result = invoke(channels.trashPurgeSnapshot, trustedEvent(303), path.resolve('cache'), 'snapshot-1', '永久删除');
    expect(fake.calls[0].method).toBe('trash.page');
    fake.pending.get(fake.calls[0].id)!.resolve({ snapshotToken: 'snapshot-1', offset: 0, pageSize: 1, totalItems: 11000, totalSizeBytes: 123, hasMore: true,
      items: [{ id: 'entry-1', avid: '1', title: 'First', sizeBytes: 1, deletedAt: null }] });
    await vi.waitFor(() => expect(fake.calls).toHaveLength(2));
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.stringContaining('11000') }));
    expect(fake.calls[1]).toMatchObject({ method: 'trash.purgeSnapshot', params: { rootPath: path.resolve('cache'), snapshotToken: 'snapshot-1', confirmed: true } });
    const ids = Array.from({ length: 11000 }, (_, index) => `entry-${index}`);
    fake.pending.get(fake.calls[1].id)!.resolve({ purged: ids, failed: [], unprocessed: [], cancelled: false });
    expect(await result).toEqual({ purged: ids, failed: [], unprocessed: [], cancelled: false });
  });
  it('preempts only searches belonging to the same sender', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const first = trustedEvent(100);
    const other = trustedEvent(101);
    const old = invoke(channels.search, first, validSearchRequest());
    const oldRejected = expect(old).rejects.toThrow('操作已取消');
    const otherSearch = invoke(channels.search, other, validSearchRequest());
    const details = invoke(channels.cacheDetails, first, { indexToken: 'index-token-1', avid: '100' });
    const next = invoke(channels.search, first, { ...validSearchRequest(), keyword: 'latest' });
    await oldRejected;
    expect(fake.cancelledIds).toEqual([fake.calls[0].id]);
    fake.pending.get(fake.calls[1].id)!.resolve(validScanResult());
    fake.pending.get(fake.calls[2].id)!.resolve(validCacheDetails());
    fake.pending.get(fake.calls[3].id)!.resolve(validScanResult());
    await Promise.all([otherSearch, details, next]);
    expect(await invoke(channels.searchCancel, first)).toBe(false);
  });

  it('routes operation state and acknowledgement only to the originating sender', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(102);
    const other = trustedEvent(103);
    const call = invoke(channels.play, owner, path.resolve('cache'), [{ avid: '100' }], 'system', false, 'index-1');
    const rejected = expect(call).rejects.toThrow('OUTCOME_UNKNOWN');
    const id = fake.calls[0].id;
    const payload = { requestId: id, operation: 'play', state: 'unknown', sideEffects: true };
    fake.bridge.emit('operation-state', payload);
    fake.pending.get(id)!.reject(new Error('OUTCOME_UNKNOWN'));
    await rejected;
    expect(owner.sender.send).toHaveBeenCalledWith(channels.operationState, payload);
    expect(other.sender.send).not.toHaveBeenCalled();
    expect(await invoke(channels.operationStates, owner)).toEqual([payload]);
    expect(await invoke(channels.operationStates, other)).toEqual([]);
    const snapshot = await invoke(channels.operationStates, owner) as Array<{ state: string }>;
    snapshot[0].state = 'settled';
    expect(await invoke(channels.operationStates, owner)).toEqual([payload]);
    const ack = vi.fn(() => {
      fake.bridge.emit('operation-state', { ...payload, state: 'settled' });
      return true;
    });
    fake.bridge.acknowledgeUncertain = ack;
    expect(await invoke(channels.acknowledgeUncertain, other, id)).toBe(false);
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled();
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    expect(await invoke(channels.acknowledgeUncertain, owner, id)).toBe(false);
    expect(ack).not.toHaveBeenCalled();
    electronMocks.showMessageBox.mockResolvedValue({ response: 1 });
    expect(await invoke(channels.acknowledgeUncertain, owner, id)).toBe(true);
    expect(ack).toHaveBeenCalledWith(id);
    expect(await invoke(channels.operationStates, owner)).toEqual([]);
  });

  it('restores pending states without a Host call and removes settled or destroyed state', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(104);
    const call = invoke(channels.play, owner, path.resolve('cache'), [{ avid: '100' }], 'system', false, 'index-1');
    const id = fake.calls[0].id;
    const payload = { requestId: id, operation: 'play', state: 'cancelling', sideEffects: true };
    fake.bridge.emit('operation-state', payload);
    expect(await invoke(channels.operationStates, owner)).toEqual([payload]);
    fake.bridge.emit('operation-state', { ...payload, state: 'unconfirmed' });
    expect(await invoke(channels.operationStates, owner)).toEqual([{ ...payload, state: 'unconfirmed' }]);
    expect(fake.calls).toHaveLength(1);
    fake.bridge.emit('operation-state', { ...payload, state: 'settled' });
    fake.pending.get(id)!.resolve({ queued: 1, failures: [] });
    await call;
    expect(await invoke(channels.operationStates, owner)).toEqual([]);

    const next = invoke(channels.play, owner, path.resolve('cache'), [{ avid: '100' }], 'system', false, 'index-1');
    const rejected = expect(next).rejects.toThrow();
    fake.bridge.emit('operation-state', { ...payload, requestId: fake.calls[1].id });
    owner.sender.emit('destroyed');
    await rejected;
    expect(await invoke(channels.operationStates, trustedEvent(105))).toEqual([]);
    const untrusted = trustedEvent(106);
    Object.assign(untrusted.senderFrame!, { url: 'https://untrusted.invalid/' });
    expect(() => invoke(channels.operationStates, untrusted)).toThrow();
  });
  it('cancels every concurrent request from the renderer, including search', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(7);

    const scan = invoke(channels.scan, event, { rootPath: path.resolve('cache'), includeIncomplete: false });
    const search = invoke(channels.search, event, validSearchRequest());
    const requestIds = fake.calls
      .filter((call) => call.method === 'scan' || call.method === 'search')
      .map((call) => call.id);

    expect(await invoke(channels.cancel, event)).toBe(true);
    expect(fake.cancelledIds).toEqual(requestIds);

    const results = await Promise.allSettled([scan, search]);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
  });

  it('does not let an earlier completion remove a later active request', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(11);

    const scan = invoke(channels.scan, event, { rootPath: path.resolve('cache'), includeIncomplete: false });
    const scanId = fake.calls.find((call) => call.method === 'scan')!.id;
    const search = invoke(channels.search, event, validSearchRequest());
    const searchId = fake.calls.find((call) => call.method === 'search')!.id;

    fake.pending.get(scanId)!.resolve(validScanResult());
    await scan;
    expect(await invoke(channels.cancel, event)).toBe(true);
    expect(fake.cancelledIds).toEqual([searchId]);

    await expect(search).rejects.toThrow('操作已取消');
    expect(await invoke(channels.cancel, event)).toBe(false);
  });

  it.each(['resolve', 'reject'] as const)('ends reported inspection progress on %s for the owning request', async outcome => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(901);
    const result = invoke(channels.storageGet, owner, '');
    const { id } = fake.calls[0];
    const progress = { requestId: id, operation: 'storage.get', stage: 'measuring' };
    fake.bridge.emit('event', 'progress', progress);
    expect(owner.sender.send).toHaveBeenCalledWith(channels.progress, progress);
    if (outcome === 'resolve') {
      fake.pending.get(id)!.resolve({
        originalCache: { bytes: 0, itemCount: 0 }, transcodeCache: { bytes: 0, itemCount: 0 },
        trash: { bytes: 0, itemCount: 0 }, totalBytes: 0,
      });
      await result;
    } else {
      const rejected = expect(result).rejects.toThrow('cancelled');
      fake.pending.get(id)!.reject(new Error('cancelled'));
      await rejected;
    }
    expect(owner.sender.send).toHaveBeenLastCalledWith(channels.progress, { requestId: id, finished: true });
  });

  it('cancels every tracked long-running Host call when webContents is destroyed', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(13);
    const cacheRoot = path.resolve('cache');
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.resolve('exports', 'result.bin') });
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path.resolve('exports')] });

    const operations = [
      invoke(channels.storageGet, event, cacheRoot),
      invoke(channels.artifactsCleanup, event),
      invoke(channels.artifactsClear, event),
      invoke(channels.artifactsOpen, event),
      invoke(channels.trashMove, event, cacheRoot, 'index-1', [{ avid: '100' }]),
      invoke(channels.trashList, event, cacheRoot),
      invoke(channels.trashRestore, event, cacheRoot, ['trash-100']),
      invoke(channels.trashPurge, event, cacheRoot, ['trash-100'], '永久删除'),
      invoke(channels.play, event, cacheRoot, [{ avid: '100' }], 'system', false, 'index-1'),
      invoke(channels.exportMedia, event, cacheRoot, [{ avid: '100', pageIndexes: [1] }], 'result.mp4', false, undefined, 'index-1'),
      invoke(channels.exportDiagnostics, event, 'diagnostics.zip', cacheRoot),
    ];
    const settled = Promise.allSettled(operations);
    await vi.waitFor(() => expect(fake.calls.map((call) => call.method)).toEqual(expect.arrayContaining([
      'storage.get',
      'artifacts.cleanup',
      'artifacts.clear',
      'trash.move',
      'trash.list',
      'trash.restore',
      'trash.purge',
      'play',
      'export',
      'diagnostics.export',
    ])));
    const activeIds = fake.calls.map((call) => call.id);

    event.sender.emit('destroyed');

    expect(fake.cancelledIds).toEqual(activeIds);
    expect((await settled).every((result) => result.status === 'rejected')).toBe(true);
  });

  it('preserves an explicitly cleared storage root through IPC', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(310);
    const response = invoke(channels.storageGet, event, '');
    fake.pending.get(fake.calls[0].id)!.resolve({
      originalCache: { bytes: 0, itemCount: 0 }, transcodeCache: { bytes: 0, itemCount: 0 },
      trash: { bytes: 0, itemCount: 0 }, totalBytes: 0,
    });
    await response;
    expect(fake.calls[0]).toMatchObject({ method: 'storage.get', params: { rootPath: '' } });
  });

  it('cancels only active cache.details work through the scoped channel', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(14);
    const details = invoke(channels.cacheDetails, event, {
      indexToken: 'index-token-1',
      avid: '100',
      offset: 0,
      pageSize: 100,
    });
    const storage = invoke(channels.storageGet, event, path.resolve('cache'));
    const detailsId = fake.calls.find((call) => call.method === 'cache.details')!.id;

    expect(await invoke(channels.cacheDetailsCancel, event)).toBe(true);
    expect(fake.cancelledIds).toEqual([detailsId]);
    await expect(details).rejects.toThrow('操作已取消');
    expect(await invoke(channels.cancel, event)).toBe(true);
    await expect(storage).rejects.toThrow('操作已取消');
  });
});

describe('IPC Host contract wiring', () => {
  it('returns the full settings after a partial update', async () => {
    const response = { ...defaultSettings, includeIncomplete: true, rootPath: path.resolve('cache') };
    const fake = createImmediateBridge({ 'settings.update': response });
    unregister = registerIpc(fake.bridge, () => null);
    await expect(invoke(channels.settingsUpdate, trustedEvent(34), { includeIncomplete: true })).resolves.toEqual(response);
  });

  it('rejects malformed settings returned after a valid update', async () => {
    const fake = createImmediateBridge({ 'settings.update': { ...defaultSettings, includeIncomplete: 'yes' } });
    unregister = registerIpc(fake.bridge, () => null);
    await expect(invoke(channels.settingsUpdate, trustedEvent(34), { includeIncomplete: true }))
      .rejects.toThrow(/settings\.update\.includeIncomplete/);
  });

  it('returns the validated diagnostics output path', async () => {
    const outputPath = path.resolve('report.zip');
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: outputPath });
    const fake = createImmediateBridge({ 'diagnostics.export': { outputPath, sizeBytes: 120, eventCount: 3 } });
    unregister = registerIpc(fake.bridge, () => null);
    await expect(invoke(channels.exportDiagnostics, trustedEvent(34), 'report.zip')).resolves.toEqual({ outputPath });
  });

  it.each([
    { label: 'oversized', returned: 'x'.repeat(32_769) },
    { label: 'relative', returned: 'report.zip' },
    { label: 'mismatched', returned: path.resolve('other-report.zip') },
    ...(process.platform === 'win32' ? [{ label: 'drive-relative', returned: '\\report.zip' }] : []),
  ])('rejects invalid diagnostics output path ($label)', async ({ returned }) => {
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: path.resolve('report.zip') });
    const fake = createImmediateBridge({ 'diagnostics.export': { outputPath: returned } });
    unregister = registerIpc(fake.bridge, () => null);
    await expect(invoke(channels.exportDiagnostics, trustedEvent(34), 'report.zip'))
      .rejects.toThrow(/diagnostics\.export\.outputPath/);
  });

  it('opens the validated scan issue directory', async () => {
    const location = path.resolve('cache', 'issue');
    const fake = createImmediateBridge({ 'scan.issueLocation': { path: location } });
    unregister = registerIpc(fake.bridge, () => null);
    electronMocks.openPath.mockResolvedValue('');
    await expect(invoke(channels.scanIssueLocation, trustedEvent(34), 'index-1', 0)).resolves.toBe(true);
    expect(electronMocks.openPath).toHaveBeenCalledWith(location);
  });

  it.each([
    null,
    {},
    { path: 42 },
    { path: ' ' },
    { path: 'cache\0issue' },
    { path: 'cache/issue' },
    ...(process.platform === 'win32' ? [{ path: '\\cache\\issue' }, { path: 'C:cache\\issue' }] : []),
  ])(
    'rejects malformed scan issue locations before opening a directory (%j)', async response => {
      const fake = createImmediateBridge({ 'scan.issueLocation': response });
      unregister = registerIpc(fake.bridge, () => null);
      await expect(invoke(channels.scanIssueLocation, trustedEvent(34), 'index-1', 0)).rejects.toThrow(/scan\.issueLocation/);
      expect(electronMocks.openPath).not.toHaveBeenCalled();
    });

  it.each([
    { method: 'trash.move', channel: channels.trashMove, args: [path.resolve('cache'), 'index-1', [{ avid: '100' }]], result: { moved: ['100'], failed: [], cancelled: true, unprocessed: ['200'] } },
    { method: 'trash.restore', channel: channels.trashRestore, args: [path.resolve('cache'), ['entry-1']], result: { restored: ['entry-1'], failed: [], cancelled: true, unprocessed: ['entry-2'] } },
    { method: 'trash.purge', channel: channels.trashPurge, args: [path.resolve('cache'), ['entry-1'], '永久删除'], result: { purged: ['entry-1'], failed: [], cancelled: false, unprocessed: [] } },
    { method: 'artifacts.cleanup', channel: channels.artifactsCleanup, args: [], result: { deletedFileCount: 1, freedBytes: 42, failedFileCount: 0, remainingBytes: 123, cancelled: true, unprocessedFileCount: 2, remainingBytesEstimated: true } },
    { method: 'artifacts.clear', channel: channels.artifactsClear, args: [], result: { deletedFileCount: 1, freedBytes: 42, failedFileCount: 0, remainingBytes: 123, cancelled: true, unprocessedFileCount: 2, remainingBytesEstimated: true } },
  ])('validates and preserves $method cancellation outcomes', async ({ method, channel, args, result }) => {
    const fake = createImmediateBridge({ [method]: result });
    unregister = registerIpc(fake.bridge, () => null);
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    expect(await invoke(channel, trustedEvent(34), ...args)).toEqual(result);
  });

  it.each([
    { method: 'trash.move', channel: channels.trashMove, args: [path.resolve('cache'), 'index-1', [{ avid: '100' }]], result: { moved: [], failed: [], unprocessed: [1] } },
    { method: 'trash.restore', channel: channels.trashRestore, args: [path.resolve('cache'), ['entry-1']], result: { restored: [], failed: [], cancelled: 'true' } },
    { method: 'trash.purge', channel: channels.trashPurge, args: [path.resolve('cache'), ['entry-1'], '永久删除'], result: { purged: null, failed: [] } },
    { method: 'artifacts.cleanup', channel: channels.artifactsCleanup, args: [], result: { deletedFileCount: 1, freedBytes: 42, failedFileCount: 0, remainingBytes: 123, unprocessedFileCount: -1 } },
    { method: 'artifacts.clear', channel: channels.artifactsClear, args: [], result: { deletedFileCount: 1, freedBytes: 42, failedFileCount: 0, remainingBytes: 123, remainingBytesEstimated: 'true' } },
  ])('rejects malformed $method outcomes', async ({ method, channel, args, result }) => {
    const fake = createImmediateBridge({ [method]: result });
    unregister = registerIpc(fake.bridge, () => null);
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });
    await expect(invoke(channel, trustedEvent(35), ...args)).rejects.toThrow(/Desktop Host/);
  });

  it('rejects a malformed initialState response from the Host', async () => {
    const fake = createImmediateBridge({
      initialState: { protocolVersion: 3 },
    });
    unregister = registerIpc(fake.bridge, () => null);

    await expect(invoke(channels.initialState, trustedEvent(15))).rejects.toThrow(
      /initialState\.settings 必须是对象/,
    );
    expect(fake.calls).toEqual([expect.objectContaining({ method: 'initialState' })]);
  });

  it('forwards scan pagination and maps a validated page response', async () => {
    const response = validScanResult({ offset: 40, pageSize: 20, totalItems: 41 });
    const fake = createImmediateBridge({ scan: response });
    unregister = registerIpc(fake.bridge, () => null);
    const rootPath = path.resolve('paged-cache') + ' ';

    const result = await invoke(channels.scan, trustedEvent(16), {
      rootPath,
      includeIncomplete: true,
      persistSettings: false,
      offset: 40,
      pageSize: 20,
    });

    expect(fake.calls.find((call) => call.method === 'scan')?.params).toEqual({
      rootPath,
      includeIncomplete: true,
      persistSettings: false,
      offset: 40,
      pageSize: 20,
    });
    expect(result).toEqual(response);
  });

  it('rejects Host pages that do not match the request token or offset', async () => {
    const fake = createImmediateBridge({
      search: validScanResult({ indexToken: 'different-token' }),
      scan: validScanResult({ offset: 1, items: [] }),
    });
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(17);

    await expect(invoke(channels.search, event, validSearchRequest())).rejects.toThrow(/索引令牌与请求不一致/);
    await expect(invoke(channels.scan, event, {
      rootPath: path.resolve('cache'),
      includeIncomplete: false,
    })).rejects.toThrow(/分页位置与请求不一致/);
  });

  it('applies cache.details request defaults and maps the validated segment page', async () => {
    const response = validCacheDetails();
    const fake = createImmediateBridge({ 'cache.details': response });
    unregister = registerIpc(fake.bridge, () => null);

    const result = await invoke(channels.cacheDetails, trustedEvent(18), {
      indexToken: 'index-token-1',
      avid: '100',
    });

    expect(fake.calls.find((call) => call.method === 'cache.details')?.params).toEqual({
      indexToken: 'index-token-1',
      avid: '100',
      offset: 0,
      pageSize: 100,
    });
    expect(result).toEqual(response);
  });
});

describe('IPC export destinations', () => {
  it.each([
    ['cancel', 'probe'], ['unavailable', 'probe'], ['cancel', 'warning'], ['unavailable', 'warning'],
  ])('does not dispatch an export after %s during the space %s', async (reason, stage) => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(913);
    const pending = deferred();
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path.resolve('output')] });
    const probe = vi.spyOn(diskSpace, 'measureVolumes').mockImplementation(async () => {
      if (stage === 'probe') await pending.promise;
      return [0, undefined];
    });
    if (stage === 'warning') electronMocks.showMessageBox.mockReturnValueOnce(pending.promise);
    const exporting = invoke(channels.exportMedia, event, path.resolve('cache'), [{ avid: '100' }], '', false, undefined, 'index-1');
    await vi.waitFor(() => expect(stage === 'probe' ? probe : electronMocks.showMessageBox).toHaveBeenCalled());
    if (reason === 'cancel') {
      expect(await invoke(channels.cancel, trustedEvent(914))).toBe(false);
      expect(await invoke(channels.cancel, event)).toBe(true);
      expect(await invoke(channels.cancel, event)).toBe(false);
      await expect(exporting).resolves.toBeNull();
      pending.resolve({ response: 0 });
    } else {
      fake.bridge.emit('unavailable', 'Host exited');
      pending.resolve({ response: 0 });
      await expect(exporting).rejects.toThrow(/导出未启动/);
    }
    expect(fake.calls).toHaveLength(0);
    expect(electronMocks.showMessageBox).toHaveBeenCalledTimes(stage === 'probe' ? 0 : 1);
  });

  it.each([0, 1])('checks both volumes before dispatching a low-space export (choice %i)', async response => {
    const output = path.resolve('output');
    const transcode = path.resolve('artifacts');
    const root = path.resolve('cache');
    const area = { bytes: 0, itemCount: 0 };
    const fake = createImmediateBridge({ 'storage.get': {
      originalCache: { ...area, path: root }, transcodeCache: { ...area, path: transcode }, trash: area, totalBytes: 0,
    } });
    const probe = vi.spyOn(diskSpace, 'measureVolumes').mockResolvedValue([2 ** 31, 0]);
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(907);
    await expect(invoke(channels.storageGet, event, root)).resolves.toMatchObject({
      originalCache: { availableBytes: 2 ** 31 }, transcodeCache: { availableBytes: 0 },
    });
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [output] });
    electronMocks.showMessageBox.mockResolvedValue({ response });
    const result = await invoke(channels.exportMedia, event, root, [{ avid: '100' }], '', false, undefined, 'index-1');
    expect(probe).toHaveBeenCalledWith(output, transcode);
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining('转码缓存所在磁盘剩余 0 MB'),
    }));
    expect(fake.calls.map(call => call.method)).toEqual(response === 0 ? ['storage.get', 'export'] : ['storage.get']);
    if (response === 1) expect(result).toBeNull();
  });

  it('opens the published batch by task ID without a history store and copies the original path after a move', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'blcm-export-actions-'));
    try {
      const batch = path.join(directory, '新批次');
      await mkdir(batch);
      const fake = createImmediateBridge({ export: { published: true, outputPath: batch, exportedCount: 2, failures: [] } });
      unregister = registerIpc(fake.bridge, () => null);
      const event = trustedEvent(911);
      electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] });
      electronMocks.openPath.mockResolvedValue('');
      const result = await invoke(channels.exportMedia, event, path.resolve('cache'), [{ avid: '100' }], '', false, undefined, 'index-1');
      const id = fake.calls[0].id;
      expect(result).toMatchObject({ taskId: id, outputPath: batch });
      await expect(invoke(channels.exportOutput, event, batch, 'open')).rejects.toThrow('发布记录');
      await expect(invoke(channels.exportOutput, trustedEvent(912), id, 'open')).rejects.toThrow('发布记录');
      await expect(invoke(channels.exportOutput, event, id, 'delete')).rejects.toThrow('操作无效');
      const untrusted = trustedEvent(913);
      Object.assign(untrusted.senderFrame!, { url: 'https://untrusted.invalid/' });
      await expect(invoke(channels.exportOutput, untrusted, id, 'open')).rejects.toThrow();
      expect(electronMocks.openPath).not.toHaveBeenCalled();
      await invoke(channels.exportOutput, event, id, 'open');
      expect(electronMocks.openPath).toHaveBeenCalledWith(batch + path.sep);
      await rename(batch, path.join(directory, 'moved'));
      await expect(invoke(channels.exportOutput, event, id, 'open')).rejects.toThrow('已移动或删除');
      await invoke(channels.exportOutput, event, id, 'copy');
      expect(electronMocks.writeText).toHaveBeenCalledWith(batch);
      await writeFile(batch, 'replacement');
      await expect(invoke(channels.exportOutput, event, id, 'open')).rejects.toThrow('已被替换');
      expect(electronMocks.openPath).toHaveBeenCalledTimes(1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('resolves a published export after reopening history, excluding unsuccessful and non-export tasks', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'blcm-export-history-'));
    try {
      const batch = path.join(directory, 'batch');
      await mkdir(batch);
      const file = path.join(directory, 'tasks.json');
      const store = new TaskHistoryStore(file);
      await store.start('done', 'export', {});
      await store.finish('done', 'export', { published: true, outputPath: batch, exportedCount: 2, failures: [] });
      await store.start('unfinished', 'export', {});
      await store.start('play', 'play', {});
      await store.finish('play', 'play', { queued: 1, failures: [] });
      const fake = createImmediateBridge();
      unregister = registerIpc(fake.bridge, () => null, new TaskHistoryStore(file));
      electronMocks.openPath.mockResolvedValue('');
      const event = trustedEvent(914);
      await invoke(channels.exportOutput, event, 'done', 'open');
      expect(electronMocks.openPath).toHaveBeenCalledWith(batch + path.sep);
      for (const id of ['unfinished', 'play', 'missing'])
        await expect(invoke(channels.exportOutput, event, id, 'copy')).rejects.toThrow('发布记录');
      expect(electronMocks.writeText).not.toHaveBeenCalled();
      expect(fake.calls).toHaveLength(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('rejects unbound media operations before opening dialogs or calling the Host', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(701);
    await expect(invoke(channels.play, event, path.resolve('cache'), [{ avid: '100' }], 'system', false)).rejects.toThrow(/indexToken/);
    await expect(invoke(channels.exportMedia, event, path.resolve('cache'), [{ avid: '100' }], '', false)).rejects.toThrow(/indexToken/);
    expect(fake.calls).toHaveLength(0);
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled();
  });

  it('binds transcode confirmation and its directory to the originating window and target snapshot', async () => {
    const requirement = { avid: '100', pageIndex: 1, title: 'P1', approvalToken: 'a'.repeat(64),
      processingKind: 'audio-aac', reason: 'Audio codec', impact: 'Audio quality may change' };
    const replies = { export: { published: false, outputPath: null, exportedCount: 0, failures: [], transcodeRequirements: [requirement] } };
    const fake = createImmediateBridge(replies);
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(401);
    const root = path.resolve('cache');
    const targets = [{ avid: '100', pageIndexes: [1] }];
    const directory = path.resolve('chosen-export');
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [directory] });
    const result = await invoke(channels.exportMedia, owner, root, targets, 'unused.mp4', false, undefined, 'index-1') as { confirmationId: string };
    expect(result.confirmationId).toMatch(/^[a-f0-9-]{36}$/);
    const confirmation = { id: result.confirmationId, approvals: [requirement.approvalToken] };
    await expect(invoke(channels.exportMedia, trustedEvent(402), root, targets, '', false, confirmation, 'index-1')).rejects.toThrow();
    await expect(invoke(channels.exportMedia, owner, root, [{ avid: '200' }], '', false, confirmation, 'index-1')).rejects.toThrow();
    await expect(invoke(channels.exportMedia, owner, root, targets, '', false, confirmation, 'new-index')).rejects.toThrow();
    await expect(invoke(channels.exportMedia, owner, root, targets, '', false, { ...confirmation, approvals: ['b'.repeat(64)] }, 'index-1')).rejects.toThrow();
    replies.export = { published: false, outputPath: null, exportedCount: 0, failures: [], transcodeRequirements: [{ ...requirement, approvalToken: 'b'.repeat(64) }] };
    await invoke(channels.exportMedia, owner, root, targets, '', false, confirmation, 'index-1');
    expect(fake.calls[1].params).toMatchObject({ outputPath: directory, transcodeApprovals: ['a'.repeat(64)] });
    await invoke(channels.exportMedia, owner, root, targets, '', false, { ...confirmation, approvals: ['b'.repeat(64)] }, 'index-1');
    expect(fake.calls[2].params.transcodeApprovals).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(1);
  });

  it.each(['destroyed', 'unavailable', 'new-request', 'published'] as const)('invalidates old export confirmation after %s', async reason => {
    const requirement = { avid: '100', pageIndex: 1, title: 'P1', approvalToken: 'a'.repeat(64),
      processingKind: 'audio-aac', reason: 'Audio codec', impact: 'Audio quality may change' };
    const replies: Record<string, unknown> = { export: { published: false, outputPath: null, exportedCount: 0, failures: [], transcodeRequirements: [requirement] } };
    const fake = createImmediateBridge(replies);
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(710);
    const root = path.resolve('cache');
    const targets = [{ avid: '100', pageIndexes: [1] }];
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path.resolve('exports')] });
    const initial = await invoke(channels.exportMedia, event, root, targets, '', false, undefined, 'index-1') as { confirmationId: string };
    const confirmation = { id: initial.confirmationId, approvals: [requirement.approvalToken] };
    if (reason === 'destroyed') event.sender.emit('destroyed');
    if (reason === 'unavailable') fake.bridge.emit('unavailable', 'Host exited');
    if (reason === 'new-request') await invoke(channels.exportMedia, event, root, targets, '', false, undefined, 'index-1');
    if (reason === 'published') {
      replies.export = { published: true, outputPath: path.resolve('exports', 'cache-export'), exportedCount: 1, failures: [] };
      await invoke(channels.exportMedia, event, root, targets, '', false, confirmation, 'index-1');
    }
    const count = fake.calls.length;
    await expect(invoke(channels.exportMedia, event, root, targets, '', false, confirmation, 'index-1')).rejects.toThrow(/确认/);
    expect(fake.calls).toHaveLength(count);
  });

  it('prevents duplicate export while preparing, but allows searches and retries after a failed batch', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(720);
    const root = path.resolve('cache');
    const targets = [{ avid: '100', pageIndexes: [1] }];
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [path.resolve('exports')] });
    const first = invoke(channels.exportMedia, event, root, targets, '', false, undefined, 'index-1');
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
    await expect(invoke(channels.exportMedia, event, root, targets, '', false, undefined, 'index-1')).rejects.toThrow(/尚未结束/);
    const search = invoke(channels.search, event, validSearchRequest());
    fake.pending.get(fake.calls[1].id)!.resolve(validScanResult());
    await search;
    fake.pending.get(fake.calls[0].id)!.resolve({ published: false, outputPath: null, exportedCount: 0,
      failures: [{ avid: '100', pageIndex: 1, title: 'P1', message: 'Disk full' }] });
    const failed = await first as { confirmationId: string };
    const retry = invoke(channels.exportMedia, event, root, targets, '', false, { id: failed.confirmationId, approvals: [] }, 'index-1');
    await vi.waitFor(() => expect(fake.calls).toHaveLength(3));
    fake.pending.get(fake.calls[2].id)!.resolve({ published: true, outputPath: path.resolve('exports', 'cache-export'), exportedCount: 1, failures: [] });
    await retry;
    expect(electronMocks.showOpenDialog).toHaveBeenCalledTimes(1);
  });

  it('uses a directory dialog even for one explicitly selected page', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(17);
    const selectedPath = path.resolve('exports');
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selectedPath] });

    await invoke(
      channels.exportMedia,
      event,
      path.resolve('cache'),
      [{ avid: '123', pageIndexes: [1] }],
      '../../renderer-controlled.mp4',
      false,
      undefined,
      'index-1',
    );

    expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: '选择 MP4 导出目录',
      defaultPath: path.resolve('downloads'),
    }));
    expect(electronMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(fake.calls.find((call) => call.method === 'export')?.params.outputPath).toBe(selectedPath);
  });

  it.each([
    ['multiple pages', [{ avid: '123', pageIndexes: [1, 2] }]],
    ['multiple caches', [{ avid: '123' }, { avid: '456' }]],
    ['a whole cache whose page count is resolved by the Host', [{ avid: '123' }]],
  ])('uses a directory dialog for %s', async (_label, targets) => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(23);
    const selectedDirectory = path.resolve('exports', 'batch');
    electronMocks.showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [selectedDirectory],
    });

    await invoke(channels.exportMedia, event, path.resolve('cache'), targets, 'batch.mp4', false, undefined, 'index-1');

    expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: '选择 MP4 导出目录',
      properties: ['openDirectory', 'createDirectory'],
    }));
    expect(electronMocks.showSaveDialog).not.toHaveBeenCalled();
    expect(fake.calls.find((call) => call.method === 'export')?.params.outputPath)
      .toBe(selectedDirectory);
  });
});

describe('IPC trash root safety', () => {
  it('requires the typed irreversible confirmation before any purge lookup or dialog', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(601);
    await expect(invoke(channels.trashPurge, event, path.resolve('cache'), ['one'], '删除')).rejects.toThrow(/永久删除/);
    await expect(invoke(channels.trashPurgeSnapshot, event, path.resolve('cache'), 'snapshot')).rejects.toThrow(/永久删除/);
    expect(fake.calls).toHaveLength(0);
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled();
  });

  it('binds trash move targets to the current index and retains exact undo identities', async () => {
    const result = { moved: ['100:P2'], failed: [], entryIds: ['part-entry'] };
    const fake = createImmediateBridge({ 'trash.move': result });
    unregister = registerIpc(fake.bridge, () => null);
    const targets = [{ avid: '100', pageIndexes: [2] }];
    expect(await invoke(channels.trashMove, trustedEvent(602), path.resolve('cache'), 'index-1', targets)).toEqual(result);
    expect(fake.calls[0].params).toEqual({ rootPath: path.resolve('cache'), indexToken: 'index-1', targets });
  });

  it('reports the complete unprocessed snapshot when the native purge confirmation is cancelled', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    electronMocks.showMessageBox.mockResolvedValue({ response: 1 });

    expect(await invoke(channels.trashPurge, trustedEvent(36), path.resolve('cache'), ['entry-1', 'entry-2'], '永久删除'))
      .toEqual({ purged: [], failed: [], cancelled: true, unprocessed: ['entry-1', 'entry-2'] });
    expect(fake.calls).toHaveLength(0);
  });

  it('requires an explicit root and a non-empty entry snapshot before showing confirmation', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(29);

    await expect(invoke(channels.trashPurge, event, '', ['entry-1'], '永久删除')).rejects.toThrow('rootPath');
    await expect(invoke(channels.trashPurge, event, path.resolve('cache'), [], '永久删除')).rejects.toThrow('至少包含 1 项');

    expect(electronMocks.showMessageBox).not.toHaveBeenCalled();
    expect(fake.calls.some((call) => call.method === 'trash.purge')).toBe(false);
  });

  it('binds permanent purge to the displayed root and complete entry id snapshot', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(31);
    const rootPath = path.resolve('cache-b');
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });

    await invoke(channels.trashPurge, event, rootPath, ['entry-1', 'entry-2'], '永久删除');

    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      detail: expect.stringContaining(rootPath),
    }));
    expect(fake.calls.find((call) => call.method === 'trash.purge')?.params).toEqual({
      rootPath,
      entryIds: ['entry-1', 'entry-2'],
      confirmed: true,
      confirmationText: '永久删除',
    });
  });

  it('accepts a complete purge snapshot larger than the generic batch limit', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const event = trustedEvent(33);
    const rootPath = path.resolve('large-trash');
    const entryIds = Array.from({ length: 1_001 }, (_, index) => `entry-${index}`);
    electronMocks.showMessageBox.mockResolvedValue({ response: 0 });

    await invoke(channels.trashPurge, event, rootPath, entryIds, '永久删除');

    expect(fake.calls.find((call) => call.method === 'trash.purge')?.params).toEqual({
      rootPath,
      entryIds,
      confirmed: true,
      confirmationText: '永久删除',
    });
  });
});

describe('renderer recovery', () => {
  it('waits for Host calls to settle before reloading', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(901);
    const call = invoke(channels.play, owner, path.resolve('cache'), [{ avid: '100' }], 'system', false, 'index-1');
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(false);
    expect(owner.sender.reload).not.toHaveBeenCalled();
    fake.pending.get(fake.calls[0].id)!.resolve({ queued: 1, failures: [] });
    await call;
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(true);
    expect(owner.sender.reload).toHaveBeenCalledOnce();
    expect(fake.calls).toHaveLength(1);
  });

  it('includes native dialog waits before a Host request exists', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(902);
    const dialog = deferred();
    electronMocks.showOpenDialog.mockReturnValue(dialog.promise);
    const exporting = invoke(channels.exportMedia, owner, path.resolve('cache'), [{ avid: '100' }], 'batch', false, undefined, 'index-1');
    expect(fake.calls).toHaveLength(0);
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(false);
    dialog.resolve({ canceled: true, filePaths: [] });
    await exporting;
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(true);
  });

  it('preserves unknown outcomes for the recovered renderer to acknowledge', async () => {
    const fake = createDeferredBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const owner = trustedEvent(903);
    const call = invoke(channels.play, owner, path.resolve('cache'), [{ avid: '100' }], 'system', false, 'index-1');
    const rejected = expect(call).rejects.toThrow('Host exited');
    const id = fake.calls[0].id;
    const state = { requestId: id, operation: 'play', state: 'unknown', sideEffects: true };
    fake.bridge.emit('operation-state', state);
    fake.pending.get(id)!.reject(new Error('Host exited'));
    await rejected;
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(true);
    expect(await invoke(channels.operationStates, owner)).toEqual([state]);
  });

  it('rejects directory selection during update installation', () => {
    const updates = { state: { status: 'installing', currentVersion: '1.0.0', mode: 'auto' } as const, act: vi.fn() };
    unregister = registerIpc(createDeferredBridge().bridge, () => null, undefined, updates);
    expect(() => invoke(channels.chooseRoot, trustedEvent(906))).toThrow('正在安装更新');
  });

  it('counts an open native directory picker when checking whether update installation can start', async () => {
    const fake = createDeferredBridge();
    const state = { status: 'downloaded', currentVersion: '1.0.0', mode: 'auto' } as const;
    const updates = { state, act: vi.fn(async (_action: unknown, busy: () => boolean) => {
      if (busy()) throw Error('busy');
      return state;
    }) };
    unregister = registerIpc(fake.bridge, () => null, undefined, updates);
    const owner = trustedEvent(906);
    let close!: () => void;
    electronMocks.showOpenDialog.mockImplementationOnce(() => new Promise(resolve => {
      close = () => resolve({ canceled: true, filePaths: [] });
    }));
    const picker = invoke(channels.chooseRoot, owner);
    await expect(invoke(channels.update, owner, 'install')).rejects.toThrow('busy');
    close();
    await picker;
    expect(await invoke(channels.update, owner, 'install')).toEqual(state);
  });

  it('rejects untrusted recovery requests and releases failed invocation guards', async () => {
    const fake = createImmediateBridge();
    unregister = registerIpc(fake.bridge, () => null);
    const untrusted = trustedEvent(904);
    Object.assign(untrusted.senderFrame!, { url: 'https://untrusted.invalid/' });
    expect(() => invoke(channels.reloadWhenIdle, untrusted)).toThrow();
    for (const action of ['state', 'check', 'download', 'install', 'open']) {
      expect(() => invoke(channels.update, untrusted, action)).toThrow(/非可信/);
    }
    expect(untrusted.sender.reload).not.toHaveBeenCalled();
    const owner = trustedEvent(905);
    electronMocks.showOpenDialog.mockRejectedValue(new Error('dialog failed'));
    await expect(invoke(channels.chooseRoot, owner)).rejects.toThrow('dialog failed');
    expect(await invoke(channels.reloadWhenIdle, owner)).toBe(true);
  });
});

function createDeferredBridge(): {
  bridge: DesktopHostBridge;
  calls: Array<{ id: string; method: string; params: JsonObject }>;
  pending: Map<string, Deferred>;
  cancelledIds: string[];
} {
  const calls: Array<{ id: string; method: string; params: JsonObject }> = [];
  const pending = new Map<string, Deferred>();
  const cancelledIds: string[] = [];
  let sequence = 0;
  const emitter = new EventEmitter() as EventEmitter & {
    call<T>(method: string, params?: JsonObject): { id: string; promise: Promise<T>; cancel(): boolean };
  };
  emitter.call = <T>(method: string, params: JsonObject = {}) => {
    const id = `${method}-${++sequence}`;
    calls.push({ id, method, params });
    const operation = deferred();
    pending.set(id, operation);
    let active = true;
    operation.promise.then(
      () => { active = false; },
      () => { active = false; },
    );
    return {
      id,
      promise: operation.promise as Promise<T>,
      cancel: () => {
        if (!active) return false;
        active = false;
        cancelledIds.push(id);
        operation.reject(new Error('操作已取消。'));
        return true;
      },
    };
  };
  return { bridge: emitter as unknown as DesktopHostBridge, calls, pending, cancelledIds };
}

function createImmediateBridge(results: Record<string, unknown> = {}): {
  bridge: DesktopHostBridge;
  calls: Array<{ id: string; method: string; params: JsonObject }>;
} {
  const calls: Array<{ id: string; method: string; params: JsonObject }> = [];
  let sequence = 0;
  const emitter = new EventEmitter() as EventEmitter & {
    call<T>(method: string, params?: JsonObject): { id: string; promise: Promise<T>; cancel(): boolean };
  };
  emitter.call = <T>(method: string, params: JsonObject = {}) => {
    const id = `${method}-${++sequence}`;
    calls.push({ id, method, params });
    return {
      id,
      promise: Promise.resolve((Object.hasOwn(results, method)
        ? results[method]
        : method === 'trash.purge'
          ? { purged: params.entryIds, failed: [] }
          : { outputPath: params.outputPath, published: true, exportedCount: 1, failures: [] }) as T),
      cancel: () => false,
    };
  };
  return { bridge: emitter as unknown as DesktopHostBridge, calls };
}

function deferred(): Deferred {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function trustedEvent(senderId: number): IpcMainInvokeEvent {
  const frame = { url: 'blcm://app/index.html', top: null as unknown };
  frame.top = frame;
  const sender = Object.assign(new EventEmitter(), {
    id: senderId,
    send: vi.fn(),
    reload: vi.fn(),
    isDestroyed: () => false,
  });
  return {
    sender,
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]): Promise<unknown> {
  const handler = electronMocks.handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
  const result = handler(event, ...args);
  return result instanceof Promise ? result.then(unwrapIpcResult) : Promise.resolve(unwrapIpcResult(result));
}

function validSearchRequest(): JsonObject {
  return {
    indexToken: 'index-token-1',
    offset: 0,
    pageSize: 100,
    keyword: 'demo',
    matchMode: 'contains',
    splitKeywords: true,
    anyKeywords: false,
    includePartName: true,
    includeOwnerName: true,
    includeBvid: true,
    includeAvid: true,
    caseSensitive: false,
  };
}

function validCacheEntry(): JsonObject {
  return {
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
}

function validScanResult(overrides: JsonObject = {}): JsonObject {
  const result: JsonObject = {
    issues: [],
    issuesTruncated: false,
    rootPath: path.resolve('paged-cache'),
    indexToken: 'index-token-1',
    offset: 0,
    pageSize: 100,
    totalItems: 1,
    hasMore: false,
    items: [validCacheEntry()],
    includedEntries: 1,
    skippedIncompleteEntries: 2,
    invalidEntries: 1,
    inaccessibleDirectories: 0,
  };
  return { ...result, ...overrides };
}

function validCacheDetails(): JsonObject {
  return {
    indexToken: 'index-token-1',
    avid: '100',
    item: validCacheEntry(),
    offset: 0,
    pageSize: 100,
    totalItems: 1,
    hasMore: false,
    segments: [{
      id: '100:1',
      segmentKey: '1',
      pageIndex: 1,
      partName: '第一集',
      structureKind: 'Dash',
      materialKind: 'AudioVideo',
      sizeBytes: 32 * 1024 * 1024,
      durationSeconds: 125,
      isPlayable: true,
      directoryPath: path.resolve('cache', '100', '1'),
    }],
  };
}
