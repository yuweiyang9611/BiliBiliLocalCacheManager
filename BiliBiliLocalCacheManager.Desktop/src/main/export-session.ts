import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import type { ExportBatchResult, SelectionTarget } from '../shared/contracts';
import { validateStringArray } from './ipc-validation';
import { isRecord } from './protocol';

type Sender = IpcMainInvokeEvent['sender'];
type ExportRequest = {
  rootPath: string;
  targets: SelectionTarget[];
  indexToken: string;
  includeIncomplete: boolean;
};
type ExportSession = ExportRequest & {
  id: string;
  sender: Sender;
  outputPath?: string;
  approved: Set<string>;
  requested: Set<string>;
  busy: boolean;
  cancelPreparation?: () => void;
  onDestroyed(): void;
};

export class ExportSessionStore {
  private readonly sessions = new Map<number, ExportSession>();
  private readonly published = new WeakMap<Sender, { id: string; path: string }>();

  begin(sender: Sender, request: ExportRequest, confirmation?: unknown): ExportSession {
    const senderId = sender.id;
    let session = this.sessions.get(senderId);
    if (session?.busy) throw new Error('此窗口的导出尚未结束。');
    if (confirmation !== undefined) {
      if (!isRecord(confirmation) || !session || session.sender !== sender ||
          confirmation.id !== session.id || session.rootPath !== request.rootPath || session.indexToken !== request.indexToken ||
          session.includeIncomplete !== request.includeIncomplete || JSON.stringify(session.targets) !== JSON.stringify(request.targets))
        throw new TypeError('导出确认已失效或与原始目标不一致。');
      const approvals = validateStringArray(confirmation.approvals, 'approvals', 10_000, 64);
      if (approvals.some(token => !/^[0-9a-f]{64}$/.test(token) ||
          (!session!.requested.has(token) && !session!.approved.has(token))))
        throw new TypeError('导出确认包含未请求的转码许可。');
      if (new Set([...session.approved, ...approvals]).size > 10_000) throw new TypeError('转码许可数量超出限制。');
      for (const token of approvals) session.approved.add(token);
    } else {
      this.clear(senderId);
      const onDestroyed = () => this.clear(senderId);
      session = { id: randomUUID(), sender, ...request, approved: new Set(), requested: new Set(), busy: false, onDestroyed };
      this.sessions.set(senderId, session);
      sender.once('destroyed', onDestroyed);
    }
    session.busy = true;
    return session;
  }

  isCurrent(senderId: number, session: ExportSession): boolean {
    return this.sessions.get(senderId) === session;
  }

  // A disk check can run before there is a cancellable Host call. Once dispatched,
  // cancellation must go through the Host so a committed result still reaches the UI.
  async prepare<T>(session: ExportSession, operation: Promise<T>): Promise<T | null> {
    const cancelled = new Promise<null>(resolve => { session.cancelPreparation = () => resolve(null); });
    try {
      const result = await Promise.race([operation, cancelled]);
      if (session.sender.isDestroyed()) return null;
      if (!this.isCurrent(session.sender.id, session))
        throw new Error('导出未启动，导出会话已失效。请重新扫描后重试。');
      if (result === null) this.clear(session.sender.id);
      return result;
    } finally {
      delete session.cancelPreparation;
    }
  }

  cancelPreparation(sender: Sender): boolean {
    const session = this.sessions.get(sender.id);
    if (!session?.cancelPreparation || session.sender !== sender) return false;
    session.cancelPreparation();
    delete session.cancelPreparation;
    return true;
  }

  setDestination(session: ExportSession, outputPath: string | null): string | null {
    const sender = session.sender;
    if (!this.isCurrent(sender.id, session)) return null;
    if (!outputPath || sender.isDestroyed()) {
      this.clear(sender.id);
      return null;
    }
    session.outputPath = outputPath;
    return outputPath;
  }

  complete(sender: Sender, session: ExportSession, taskId: string, result: ExportBatchResult): ExportBatchResult {
    if (!this.isCurrent(sender.id, session)) return result;
    if (result.published && result.outputPath) {
      this.published.set(sender, { id: taskId, path: result.outputPath });
      this.clear(sender.id);
      return { ...result, taskId };
    }
    session.requested = new Set(result.transcodeRequirements?.map(item => item.approvalToken) ?? []);
    return { ...result, confirmationId: session.id };
  }

  latestPublishedPath(sender: Sender, taskId: string): string | undefined {
    const recent = this.published.get(sender);
    return recent?.id === taskId ? recent.path : undefined;
  }

  finish(session: ExportSession): void {
    session.busy = false;
  }

  clear(senderId: number): void {
    const session = this.sessions.get(senderId);
    if (!session) return;
    session.sender.removeListener('destroyed', session.onDestroyed);
    this.sessions.delete(senderId);
  }

  clearAll(): void {
    for (const senderId of this.sessions.keys()) this.clear(senderId);
  }
}
