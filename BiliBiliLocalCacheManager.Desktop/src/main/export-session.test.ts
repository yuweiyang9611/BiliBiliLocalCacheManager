import { EventEmitter } from 'node:events';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, it } from 'vitest';
import type { ExportBatchResult } from '../shared/contracts';
import { ExportSessionStore } from './export-session';

function sender(id = 1, destroyed = false) {
  return Object.assign(new EventEmitter(), { id, isDestroyed: () => destroyed }) as IpcMainInvokeEvent['sender'];
}

const request = { rootPath: 'cache', indexToken: 'index', includeIncomplete: false, targets: [{ avid: '1' }] };
const published = { published: true, outputPath: 'out/batch', exportedCount: 1, failures: [] };
function pending(tokens: string[] = []): ExportBatchResult {
  return { published: false, outputPath: null, exportedCount: 0, failures: [],
    transcodeRequirements: tokens.map(approvalToken => ({
      avid: '1', pageIndex: 1, title: '', approvalToken, processingKind: 'audio-aac', reason: '', impact: '',
    })) };
}

describe('ExportSessionStore', () => {
  it('retains the directory and earlier approvals through confirmation and records publication for the owner', () => {
    const store = new ExportSessionStore();
    const owner = sender();
    const first = store.begin(owner, request);
    const token = 'a'.repeat(64);
    expect(store.setDestination(first, 'out')).toBe('out');
    expect(store.complete(owner, first, 'one', pending([token])).confirmationId).toBe(first.id);
    store.finish(first);
    const confirmation = { id: first.id, approvals: [token] };
    const second = store.begin(owner, request, confirmation);
    expect(second.outputPath).toBe('out');
    expect([...second.approved]).toEqual([token]);
    store.complete(owner, second, 'two', pending());
    store.finish(second);
    const third = store.begin(owner, request, confirmation);
    expect(store.complete(owner, third, 'three', published)).toEqual({ ...published, taskId: 'three' });
    expect(store.latestPublishedPath(owner, 'three')).toBe(published.outputPath);
    expect(store.latestPublishedPath(owner, 'two')).toBeUndefined();
    expect(store.latestPublishedPath(sender(), 'three')).toBeUndefined();
    expect(store.isCurrent(owner.id, third)).toBe(false);
    expect(owner.listenerCount('destroyed')).toBe(0);
  });

  it('rejects both new and continuing invocations while busy', () => {
    const store = new ExportSessionStore();
    const owner = sender();
    store.begin(owner, request);
    for (const confirmation of [undefined, null]) {
      expect(() => store.begin(owner, request, confirmation)).toThrow(new Error('此窗口的导出尚未结束。'));
    }
  });

  it.each(['record', 'missing', 'id', 'sender', 'rootPath', 'indexToken', 'includeIncomplete', 'targets'])(
    'rejects a confirmation with mismatched %s', field => {
      const store = new ExportSessionStore();
      const owner = sender();
      const session = store.begin(owner, request);
      store.finish(session);
      if (field === 'missing') store.clear(owner.id);
      const changed = { ...request };
      if (field === 'rootPath' || field === 'indexToken') changed[field] = 'other';
      if (field === 'includeIncomplete') changed.includeIncomplete = true;
      if (field === 'targets') changed.targets = [{ avid: '2' }];
      const confirmation = field === 'record' ? null : { id: field === 'id' ? 'other' : session.id, approvals: [] };
      expect(() => store.begin(field === 'sender' ? sender() : owner, changed, confirmation))
        .toThrow(new TypeError('导出确认已失效或与原始目标不一致。'));
    });

  it('validates the approval array, token format, membership and cumulative limit before merging', () => {
    const store = new ExportSessionStore();
    const owner = sender();
    const session = store.begin(owner, request);
    const tokens = Array.from({ length: 10_000 }, (_, i) => i.toString(16).padStart(64, '0'));
    const uppercase = 'A'.repeat(64);
    store.complete(owner, session, 'one', pending([...tokens, uppercase]));
    store.finish(session);
    const confirm = (approvals: unknown) => store.begin(owner, request, { id: session.id, approvals });
    for (const invalid of [null, [...tokens, tokens[0]]])
      expect(() => confirm(invalid)).toThrow(new TypeError('approvals 必须是最多包含 10000 项的数组。'));
    expect(() => confirm(['a'.repeat(65)])).toThrow(new TypeError('approvals 必须是长度不超过 64 的字符串。'));
    for (const invalid of [uppercase, 'a'.repeat(64)])
      expect(() => confirm([tokens[0], invalid])).toThrow(new TypeError('导出确认包含未请求的转码许可。'));
    expect(session.approved.size).toBe(0);
    confirm(tokens);
    const extra = 'f'.repeat(64);
    store.complete(owner, session, 'two', pending([extra]));
    store.finish(session);
    expect(() => confirm([extra])).toThrow(new TypeError('转码许可数量超出限制。'));
    expect(session.approved.has(extra)).toBe(false);
  });

  it.each(['destroyed', 'clear', 'clearAll', 'cancel', 'destroyed during picker'])('cleans up after %s', reason => {
    const store = new ExportSessionStore();
    const owner = sender(1, reason === 'destroyed during picker');
    const other = sender(2);
    const session = store.begin(owner, request);
    const independent = store.begin(other, request);
    if (reason === 'destroyed') owner.emit('destroyed');
    if (reason === 'clear') store.clear(owner.id);
    if (reason === 'clearAll') store.clearAll();
    if (reason === 'cancel' || reason === 'destroyed during picker')
      expect(store.setDestination(session, reason === 'cancel' ? null : 'out')).toBeNull();
    expect(store.isCurrent(owner.id, session)).toBe(false);
    expect(owner.listenerCount('destroyed')).toBe(0);
    expect(store.isCurrent(other.id, independent)).toBe(reason !== 'clearAll');
    expect(other.listenerCount('destroyed')).toBe(reason === 'clearAll' ? 0 : 1);
  });

  it('ignores stale picker and host results after a session is superseded', () => {
    const store = new ExportSessionStore();
    const owner = sender();
    const stale = store.begin(owner, request);
    store.clearAll();
    const current = store.begin(owner, request);
    expect(current.id).not.toBe(stale.id);
    expect(store.setDestination(stale, null)).toBeNull();
    expect(store.setDestination(stale, 'old')).toBeNull();
    expect(store.complete(owner, stale, 'old', published)).toBe(published);
    store.finish(stale);
    expect(store.latestPublishedPath(owner, 'old')).toBeUndefined();
    expect(store.isCurrent(owner.id, current)).toBe(true);
    expect(current.busy).toBe(true);
  });
});
