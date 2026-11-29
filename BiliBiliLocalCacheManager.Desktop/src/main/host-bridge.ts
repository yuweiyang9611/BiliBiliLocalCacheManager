import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { JsonObject, JsonValue, OperationState } from '../shared/contracts';
import { JsonLineDecoder, type HostMessage } from './protocol';

import { HostProgressTracker } from './host-progress';
import { isRecordedTask, type TaskHistoryStore } from './task-history';

interface HostContext {
  child: ChildProcessWithoutNullStreams;
  decoder: JsonLineDecoder;
  stderrTail: string;
  ended: boolean;
  draining: boolean;
  closed: Promise<void>;
  detach(): void;
}
interface PendingRequest {
  context: HostContext;
  resolve(value: JsonValue): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  method: string;
  cancelRequested: boolean;
  progress: HostProgressTracker;
  renew?: () => void;
}

export function hasSideEffects(method: string): boolean {
  return ['play', 'export', 'diagnostics.export', 'trash.move', 'trash.restore', 'trash.purge', 'trash.purgeSnapshot',
    'artifacts.cleanup', 'artifacts.clear'].includes(method);
}

export function hostTimeoutPolicy(method: string): { milliseconds: number; idle: boolean } {
  if (method === 'health') return { milliseconds: 15_000, idle: false };
  if (['initialState', 'settings.get', 'settings.update', 'search', 'cache.details', 'scan.issueLocation'].includes(method)) {
    return { milliseconds: 60_000, idle: false };
  }
  return { milliseconds: 10 * 60_000, idle: true };
}

const MAX_HOST_REQUEST_BYTES = 1024 * 1024;
const HOST_OUTPUT_DRAIN_TIMEOUT_MS = 5_000;
const HOST_SHUTDOWN_GRACE_MS = 1_500;
const HOST_SHUTDOWN_TIMEOUT_MS = 5_000;

const unsafePackagedHostEnvironmentVariables = new Set([
  'CACHE_MANAGER_HOST_PATH',
  'CACHE_MANAGER_DOTNET_PATH',
  'BILIBILI_LOCAL_CACHE_MANAGER_SETTINGS_PATH',
  'BILIBILI_LOCAL_CACHE_MANAGER_TRANSCODE_CACHE_ROOT',
  'BILIBILI_LOCAL_CACHE_MANAGER_FFMPEG_ARCHIVE_PATH',
  'BILIBILI_LOCAL_CACHE_MANAGER_FFMPEG_DOWNLOAD_URL',
  'BILIBILI_LOCAL_CACHE_MANAGER_USE_SYSTEM_FFMPEG',
  'BILIBILI_RUN_FFMPEG_INTEGRATION_TESTS',
  'FFMPEG_BUNDLE_TAG',
  'FFMPEG_BUNDLE_ASSET',
  'FFMPEG_BUNDLE_SHA256',
]);

// A packaged self-contained Host must not inherit runtime injection knobs from
// the shell that launched Electron. These prefixes cover startup hooks, custom
// GC/profiler libraries, additional dependency stores, diagnostic ports, and
// single-file extraction overrides. The bridge adds back only its own benign
// DOTNET_NOLOGO and telemetry settings at the spawn call site.
const unsafePackagedHostEnvironmentPrefixes = [
  'DOTNET_',
  'CORECLR_',
  'COMPLUS_',
  'COR_',
];

const trustedHostEnvironmentOverrideVariables = new Set([
  'BILIBILI_LOCAL_CACHE_MANAGER_SETTINGS_PATH',
  'BILIBILI_LOCAL_CACHE_MANAGER_TRANSCODE_CACHE_ROOT',
]);

export function createHostEnvironment(
  source: NodeJS.ProcessEnv,
  isPackaged: boolean,
  trustedOverrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const environment = { ...source };
  if (isPackaged) {
    for (const name of Object.keys(environment)) {
      const normalizedName = name.toUpperCase();
      if (unsafePackagedHostEnvironmentVariables.has(normalizedName) ||
          unsafePackagedHostEnvironmentPrefixes.some((prefix) => normalizedName.startsWith(prefix))) {
        delete environment[name];
      }
    }
  }

  for (const [name, value] of Object.entries(trustedOverrides)) {
    const normalizedName = name.toUpperCase();
    if (!trustedHostEnvironmentOverrideVariables.has(normalizedName)) {
      throw new Error(`不允许向 Desktop Host 注入可信环境变量：${name}`);
    }
    if (value !== undefined) environment[normalizedName] = value;
  }
  return environment;
}

export interface DesktopHostBridgeOptions {
  trustedEnvOverrides?: NodeJS.ProcessEnv;
  taskHistory?: TaskHistoryStore;
}

export interface HostCall<T> {
  id: string;
  promise: Promise<T>;
  cancel(): boolean;
}

export class DesktopHostError extends Error {
  constructor(
    message: string,
    readonly code = 'HOST_ERROR',
    readonly details?: JsonValue,
  ) {
    super(message);
    this.name = 'DesktopHostError';
  }
}

export class DesktopHostBridge extends EventEmitter {
  #context: HostContext | null = null;
  #contexts = new Set<HostContext>();
  #pending = new Map<string, PendingRequest>();
  #starting: Promise<HostContext> | null = null;
  #stopping = false;
  #disposal: Promise<void> | null = null;
  #states = new Map<string, OperationState>();
  readonly #trustedEnvOverrides: NodeJS.ProcessEnv;
  readonly #taskHistory?: TaskHistoryStore;

  constructor(options: DesktopHostBridgeOptions = {}) {
    super();
    this.#trustedEnvOverrides = { ...(options.trustedEnvOverrides ?? {}) };
    this.#taskHistory = options.taskHistory;
  }

  acknowledgeUncertain(id: string): boolean {
    const state = this.#states.get(id);
    if (state?.state !== 'unknown') return false;
    this.#state(id, state.operation, 'settled');
    return true;
  }

  #assertCanCall(method: string): void {
    if (this.#stopping) throw new DesktopHostError('桌面应用正在关闭。', 'APP_CLOSING');
    if (hasSideEffects(method) && [...this.#states.values()].some(state => state.sideEffects))
      throw new DesktopHostError('上次操作结果尚未确认，请先核对结果。', 'OUTCOME_UNCONFIRMED');
  }

  call<T>(method: string, params: JsonObject = {}, timeoutMs?: number): HostCall<T> {
    const id = randomUUID();
    let settled = false;
    let cancelRequested = false;
    let preparation: HostCall<unknown> | undefined;
    const recordedOperation = isRecordedTask(method) ? method : undefined;
    let recording = false;
    const response = (async () => {
      this.#assertCanCall(method);
      let request: string;
      try { request = JSON.stringify({ id, method, params }); }
      catch { throw new DesktopHostError('无法序列化 Desktop Host 请求。', 'INVALID_REQUEST'); }
      if (Buffer.byteLength(request, 'utf8') > MAX_HOST_REQUEST_BYTES) {
        if (method !== 'trash.restore' || typeof params.rootPath !== 'string' || !Array.isArray(params.entryIds) ||
            params.entryIds.length === 0 || params.entryIds.length > 20_000 ||
            !params.entryIds.every((item): item is string => typeof item === 'string'))
          throw requestTooLarge();
        const rootPath = params.rootPath;
        const ids = params.entryIds;
        for (const chunk of restoreRequestChunks(id, rootPath, ids)) {
          const call = this.call<{ receivedCount: number }>('trash.prepareRestore', chunk, timeoutMs);
          preparation = call;
          const ack = await call.promise;
          preparation = undefined;
          if (cancelRequested) throw new DesktopHostError('操作已取消。', 'CANCELLED');
          if (ack?.receivedCount !== chunk.offset + chunk.entryIds.length)
            throw new DesktopHostError('Host 未确认完整的恢复清单。', 'INVALID_RESPONSE');
        }
        request = JSON.stringify({ id, method, params: { rootPath, preparedCount: ids.length } });
      }
      if (recordedOperation && this.#taskHistory) {
        await this.#taskHistory.start(id, recordedOperation, params);
        recording = true;
      }
      const context = await this.#start();
      if (cancelRequested) throw new DesktopHostError('操作已取消。', 'CANCELLED');
      this.#assertCanCall(method);
      if (context.ended || context.draining) throw new DesktopHostError('Desktop Host 已退出。', 'HOST_EXITED');
      const policy = hostTimeoutPolicy(method);
      const duration = timeoutMs ?? policy.milliseconds;
      return new Promise<T>((resolve, reject) => {
        const expire = () => {
          if (!this.#pending.has(id)) return;
          if (hasSideEffects(method)) this.#requestCancellation(id);
          else {
            this.#sendCancellation(context, id);
            this.#finish(id, new DesktopHostError('Desktop Host 调用超时：' + method, 'HOST_TIMEOUT'));
          }
        };
        const pending: PendingRequest = {
          context, method, cancelRequested: false, progress: new HostProgressTracker(),
          resolve: value => resolve(value as T), reject,
          timer: setTimeout(expire, duration),
          renew: policy.idle && timeoutMs === undefined ? () => {
            if (pending.cancelRequested || context.draining) return;
            clearTimeout(pending.timer);
            pending.timer = setTimeout(expire, duration);
          } : undefined,
        };
        this.#pending.set(id, pending);
        context.child.stdin.write(request + '\n', 'utf8', error => {
          if (!error || context.ended || context.draining) return;
          this.#endContext(context, new DesktopHostError('无法向 Desktop Host 写入请求：' + error.message, 'HOST_WRITE_FAILED'), true);
        });
      });
    })();
    const promise = this.#taskHistory && recordedOperation ? response.then(async result => {
      if (recording) await this.#taskHistory!.finish(id, recordedOperation, result);
      return result;
    }, async error => {
      if (recording) await this.#taskHistory!.finish(id, recordedOperation, undefined, error);
      throw error;
    }) : response;
    promise.then(() => { settled = true; }, () => { settled = true; });
    return {
      id, promise,
      cancel: () => {
        if (settled || cancelRequested) return false;
        cancelRequested = true;
        preparation?.cancel();
        if (this.#pending.has(id)) return this.#requestCancellation(id);
        return true;
      },
    };
  }

  #state(id: string, operation: string, state: OperationState['state']): void {
    const value: OperationState = { requestId: id, operation, state, sideEffects: hasSideEffects(operation) };
    if (state === 'settled') this.#states.delete(id);
    else this.#states.set(id, value);
    this.emit('operation-state', value);
  }

  #requestCancellation(id: string): boolean {
    const pending = this.#pending.get(id);
    if (!pending || pending.cancelRequested) return false;
    pending.cancelRequested = true;
    clearTimeout(pending.timer);
    this.#state(id, pending.method, 'cancelling');
    pending.timer = setTimeout(() => {
      if (this.#pending.has(id)) this.#state(id, pending.method, 'unconfirmed');
    }, 30_000);
    this.#sendCancellation(pending.context, id);
    return true;
  }

  async prepareForInstall(): Promise<void> {
    // IPC blocks new Host calls while installing. Resume on demand if installation fails.
    try { await (this.#disposal ??= this.#dispose()); }
    finally { if (!this.#stopping) this.#disposal = null; }
  }

  dispose(): Promise<void> {
    this.#stopping = true;
    return this.#disposal ??= this.#dispose();
  }

  async #dispose(): Promise<void> {
    await this.#starting?.catch(() => undefined);
    const results = await Promise.allSettled([...this.#contexts].map(async context => {
      this.#endContext(context, new DesktopHostError('桌面应用正在关闭。', 'APP_CLOSING'));
      const force = setTimeout(() => {
        if (!context.draining) {
          try { context.child.kill('SIGKILL'); } catch { /* The final deadline also covers failed kills. */ }
        }
      }, HOST_SHUTDOWN_GRACE_MS);
      let deadline: NodeJS.Timeout | undefined;
      const timeout = new Promise<false>(resolve => {
        deadline = setTimeout(() => resolve(false), HOST_SHUTDOWN_TIMEOUT_MS);
      });
      try {
        if (!context.draining) {
          try { context.child.stdin.end(); } catch { /* Continue to the forced shutdown deadline. */ }
        }
        if (!await Promise.race([context.closed.then(() => true), timeout])) {
          throw new DesktopHostError('Desktop Host 未在关闭期限内退出。', 'HOST_SHUTDOWN_TIMEOUT');
        }
      } finally {
        clearTimeout(force);
        clearTimeout(deadline);
        // Also release inherited pipes when the output-drain deadline wins.
        context.child.stdin.destroy();
        context.child.stdout.destroy();
        context.child.stderr.destroy();
        context.child.unref();
        context.detach();
      }
    }));
    this.#states.clear();
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  #start(): Promise<HostContext> {
    if (this.#stopping) return Promise.reject(new DesktopHostError('桌面应用正在关闭。', 'APP_CLOSING'));
    if (this.#context && !this.#context.ended) {
      if (this.#context.draining) return this.#context.closed.then(() => this.#start());
      return Promise.resolve(this.#context);
    }
    if (this.#starting) return this.#starting;
    this.#starting = Promise.resolve().then(() => {
      if (this.#stopping) throw new DesktopHostError('桌面应用正在关闭。', 'APP_CLOSING');
      return this.#spawnHost();
    }).catch((error: unknown) => {
      const normalized = error instanceof DesktopHostError ? error
        : new DesktopHostError(error instanceof Error ? error.message : String(error), 'HOST_START_FAILED');
      if (!this.#stopping) this.emit('unavailable', normalized.message);
      throw normalized;
    }).finally(() => { this.#starting = null; });
    return this.#starting;
  }

  #spawnHost(): HostContext {
    if (process.arch !== 'x64' || (process.platform !== 'win32' && process.platform !== 'linux'))
      throw new DesktopHostError('当前版本不支持 ' + process.platform + '/' + process.arch, 'UNSUPPORTED_PLATFORM');
    const launch = resolveHostLaunch();
    const child = spawn(launch.command, launch.args, {
      cwd: path.dirname(launch.hostPath),
      env: {
        ...createHostEnvironment(process.env, app.isPackaged, this.#trustedEnvOverrides),
        DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      },
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let closed!: () => void;
    let outputClosed = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const context: HostContext = {
      child, decoder: new JsonLineDecoder(), stderrTail: '', ended: false, draining: false,
      closed: new Promise<void>(resolve => { closed = resolve; }), detach: () => {},
    };
    this.#context = context;
    this.#contexts.add(context);
    const data = (chunk: string) => {
      if (context.ended || this.#context !== context) return;
      try {
        for (const message of context.decoder.push(chunk)) this.#handleMessage(context, message);
      } catch (error) {
        this.#endContext(context, new DesktopHostError(error instanceof Error ? error.message : String(error), 'HOST_PROTOCOL_ERROR'), true);
      }
    };
    const stderr = (chunk: string) => {
      if (!context.ended) context.stderrTail = (context.stderrTail + chunk).slice(-4_096);
    };
    const error = (value: Error) => {
      if (context.draining || outputClosed) return;
      this.#endContext(context, new DesktopHostError('Desktop Host 进程错误：' + value.message, 'HOST_START_FAILED'), true);
    };
    const stopInputErrors = watchInputErrors(child.stdin, value => {
      if (context.ended || context.draining || outputClosed) return;
      this.#endContext(context, new DesktopHostError('Desktop Host 输入管道错误：' + value.message, 'HOST_WRITE_FAILED'), true);
    });
    const close = (code: number | null, signal: string | null, outputComplete = true) => {
      if (outputClosed) return;
      outputClosed = true;
      if (!context.ended && outputComplete) {
        try {
          for (const message of context.decoder.finish()) this.#handleMessage(context, message);
        } catch (error) {
          this.#endContext(context, new DesktopHostError(error instanceof Error ? error.message : String(error), 'HOST_PROTOCOL_ERROR'));
        }
      }
      this.#endContext(context, new DesktopHostError(
        'Desktop Host 意外退出（code=' + code + ', signal=' + signal + '）。' + context.stderrTail.trim(), 'HOST_EXITED'));
      context.detach();
      closed();
    };
    const exit = (code: number | null, signal: string | null) => {
      if (outputClosed || context.draining) return;
      context.draining = true;
      // exit can precede the last stdout data. Keep this instance attached
      // until close, but bound the wait for inherited or stalled pipes.
      for (const pending of this.#pending.values())
        if (pending.context === context) clearTimeout(pending.timer);
      drainTimer = setTimeout(() => close(code, signal, false), HOST_OUTPUT_DRAIN_TIMEOUT_MS);
    };
    context.detach = () => {
      clearTimeout(drainTimer);
      stopInputErrors();
      child.stdout.removeListener('data', data);
      child.stderr.removeListener('data', stderr);
      child.removeListener('exit', exit);
      child.removeListener('close', close);
      child.removeListener('error', error);
      this.#contexts.delete(context);
      closed();
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', data);
    child.stderr.on('data', stderr);
    child.on('error', error);
    child.once('exit', exit);
    child.once('close', close);
    return context;
  }

  #handleMessage(context: HostContext, message: HostMessage): void {
    if (context.ended) return;
    if ('event' in message) {
      if (message.event === 'progress' && message.payload && typeof message.payload === 'object' && !Array.isArray(message.payload)) {
        const id = message.payload.requestId;
        const pending = typeof id === 'string' ? this.#pending.get(id) : undefined;
        if (pending?.context === context && pending.progress.advance(message.payload, pending.method)) pending.renew?.();
      }
      this.emit('event', message.event, message.payload);
      return;
    }
    if (this.#pending.get(message.id)?.context !== context) return;
    if ('error' in message) this.#finish(message.id, new DesktopHostError(message.error.message, message.error.code, message.error.details));
    else this.#finish(message.id, undefined, message.result);
  }

  #finish(id: string, error?: Error, value?: JsonValue): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    if (this.#states.has(id)) this.#state(id, pending.method, 'settled');
    if (error) pending.reject(error);
    else pending.resolve(value ?? null);
  }

  #sendCancellation(context: HostContext, requestId: string): void {
    if (context.ended || context.draining) return;
    const request = JSON.stringify({ id: randomUUID(), method: 'cancel', params: { requestId } });
    context.child.stdin.write(request + '\n', 'utf8', error => {
      if (error && !context.ended && !context.draining)
        this.#endContext(context, new DesktopHostError('无法发送取消请求：' + error.message, 'HOST_WRITE_FAILED'), true);
    });
  }

  #endContext(context: HostContext, error: DesktopHostError, kill = false): void {
    if (context.ended) return;
    context.ended = true;
    if (this.#context === context) this.#context = null;
    for (const [id, pending] of this.#pending) {
      if (pending.context !== context) continue;
      clearTimeout(pending.timer);
      this.#pending.delete(id);
      if (hasSideEffects(pending.method) && !this.#stopping) {
        this.#state(id, pending.method, 'unknown');
        pending.reject(new DesktopHostError('操作结果无法确认，请核对输出或操作结果后再继续。', 'OUTCOME_UNKNOWN'));
      } else {
        if (this.#states.has(id)) this.#state(id, pending.method, 'settled');
        pending.reject(error);
      }
    }
    if (kill) context.child.kill();
    if (!this.#stopping && error.code !== 'APP_CLOSING') this.emit('unavailable', error.message);
  }
}

function requestTooLarge(): DesktopHostError {
  return new DesktopHostError('Desktop Host 请求超过 1 MiB 安全上限。请减少一次操作中的项目或分段数量。', 'REQUEST_TOO_LARGE');
}

function* restoreRequestChunks(id: string, rootPath: string, ids: string[]) {
  let offset = 0;
  while (offset < ids.length) {
    const header = { rootPath, restoreRequestId: id, offset, total: ids.length };
    // A preparation request has a UUID of the same serialized size as the final restore ID.
    const empty = JSON.stringify({ id, method: 'trash.prepareRestore', params: { ...header, entryIds: [] } });
    let bytes = Buffer.byteLength(empty);
    let end = offset;
    while (end < ids.length) {
      const size = Buffer.byteLength(JSON.stringify(ids[end])) + (end === offset ? 0 : 1);
      if (bytes + size > MAX_HOST_REQUEST_BYTES) break;
      bytes += size;
      end++;
    }
    if (end === offset) throw requestTooLarge();
    yield { ...header, entryIds: ids.slice(offset, end) };
    offset = end;
  }
}

function watchInputErrors(input: Writable, listener: ((error: Error) => void) | undefined): () => void {
  const onError = (error: Error) => listener?.(error);
  input.on('error', onError);
  input.once('close', () => {
    listener = undefined;
    input.removeListener('error', onError);
  });
  // Child close and even input.closed can precede a queued stream error.
  // Drop the instance callback at detach, but guard errors until stream close.
  return () => { listener = undefined; };
}

function resolveHostLaunch(): { command: string; args: string[]; hostPath: string } {
  // A packaged renderer and its ASAR are a single trust boundary. Never let
  // inherited environment variables replace the self-contained Host with an
  // arbitrary executable. Overrides remain available only for local development.
  const configuredPath = app.isPackaged ? undefined : process.env.CACHE_MANAGER_HOST_PATH?.trim();
  const candidates = app.isPackaged
    ? [path.join(
        process.resourcesPath,
        'host',
        process.platform === 'win32'
          ? 'BiliBiliLocalCacheManager.Desktop.Host.exe'
          : 'BiliBiliLocalCacheManager.Desktop.Host',
      )]
    : configuredPath
      ? [path.resolve(configuredPath)]
      : [
          path.resolve(app.getAppPath(), '..', 'BiliBiliLocalCacheManager.Desktop.Host', 'bin', 'Debug', 'net11.0', 'BiliBiliLocalCacheManager.Desktop.Host.dll'),
          path.resolve(app.getAppPath(), '..', 'BiliBiliLocalCacheManager.Desktop.Host', 'bin', 'Release', 'net11.0', 'publish', 'BiliBiliLocalCacheManager.Desktop.Host.dll'),
        ];
  const hostPath = candidates.find(existsSync);
  if (!hostPath) {
    throw new DesktopHostError(
      app.isPackaged
        ? `打包的 .NET Desktop Host 缺失：${candidates.join(', ')}。请重新安装应用。`
        : `找不到 .NET Desktop Host。已检查：${candidates.join(', ')}。可通过 CACHE_MANAGER_HOST_PATH 指定。`,
      'HOST_NOT_FOUND',
    );
  }
  if (hostPath.toLowerCase().endsWith('.dll')) {
    return {
      command: app.isPackaged ? 'dotnet' : process.env.CACHE_MANAGER_DOTNET_PATH?.trim() || 'dotnet',
      args: [hostPath, '--json-lines'],
      hostPath,
    };
  }
  return { command: hostPath, args: ['--json-lines'], hostPath };
}
