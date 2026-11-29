import { contextBridge, ipcRenderer } from 'electron';
import type { AppSettings, CacheDetailsRequest, CacheManagerApi, HostProgress, SearchRequest } from '../shared/contracts';
import { channels } from '../shared/channels';

const api: CacheManagerApi = {
  update: action => ipcRenderer.invoke(channels.update, action),
  onUpdateChanged: listener => subscribe(channels.updateChanged, listener),
  getTaskHistory: () => ipcRenderer.invoke(channels.taskHistory),
  accessExportOutput: (taskId, action) => ipcRenderer.invoke(channels.exportOutput, taskId, action),
  onTaskHistoryChanged: (listener) => subscribe(channels.taskHistoryChanged, listener),
  reloadWhenIdle: () => ipcRenderer.invoke(channels.reloadWhenIdle),
  getTrashPage: (rootPath, options) => ipcRenderer.invoke(channels.trashPage, rootPath, options),
  purgeTrashSnapshot: (rootPath, token, confirmationText) => ipcRenderer.invoke(channels.trashPurgeSnapshot, rootPath, token, confirmationText),
  health: () => ipcRenderer.invoke(channels.health),
  getInitialState: () => ipcRenderer.invoke(channels.initialState),
  updateSettings: (patch: Partial<AppSettings>) => ipcRenderer.invoke(channels.settingsUpdate, patch),
  chooseRootDirectory: (defaultPath?: string) => ipcRenderer.invoke(channels.chooseRoot, defaultPath),
  scan: (options: { rootPath: string; includeIncomplete: boolean; persistSettings?: boolean; offset?: number; pageSize?: number }) => ipcRenderer.invoke(channels.scan, options),
  cancel: () => ipcRenderer.invoke(channels.cancel),
  cancelSearch: () => ipcRenderer.invoke(channels.searchCancel),
  acknowledgeUncertain: (id) => ipcRenderer.invoke(channels.acknowledgeUncertain, id),
  onOperationState: (listener) => subscribe(channels.operationState, listener),
  getOperationStates: () => ipcRenderer.invoke(channels.operationStates),
  locateScanIssue: (indexToken: string, issueId: number) => ipcRenderer.invoke(channels.scanIssueLocation, indexToken, issueId),
  search: (request: SearchRequest) => ipcRenderer.invoke(channels.search, request),
  getCacheDetails: (request: CacheDetailsRequest) => ipcRenderer.invoke(channels.cacheDetails, request),
  cancelCacheDetails: () => ipcRenderer.invoke(channels.cacheDetailsCancel),
  getStorage: (rootPath?: string) => ipcRenderer.invoke(channels.storageGet, rootPath),
  cleanupTranscodeCache: () => ipcRenderer.invoke(channels.artifactsCleanup),
  clearTranscodeCache: () => ipcRenderer.invoke(channels.artifactsClear),
  openTranscodeCache: () => ipcRenderer.invoke(channels.artifactsOpen),
  moveToTrash: (rootPath, indexToken, targets) => ipcRenderer.invoke(channels.trashMove, rootPath, indexToken, targets),
  listTrash: (rootPath: string) => ipcRenderer.invoke(channels.trashList, rootPath),
  restoreTrash: (rootPath: string, entryIds: string[]) => ipcRenderer.invoke(channels.trashRestore, rootPath, entryIds),
  purgeTrash: (rootPath, entryIds, confirmationText) => ipcRenderer.invoke(channels.trashPurge, rootPath, entryIds, confirmationText),
  play: (rootPath, targets, playerPreference, includeIncomplete, indexToken) =>
    ipcRenderer.invoke(channels.play, rootPath, targets, playerPreference, includeIncomplete, indexToken),
  exportMedia: (rootPath, targets, suggestedName, includeIncomplete, confirmation, indexToken) =>
    ipcRenderer.invoke(channels.exportMedia, rootPath, targets, suggestedName, includeIncomplete, confirmation, indexToken),
  exportDiagnostics: (suggestedName: string, rootPath?: string) => ipcRenderer.invoke(channels.exportDiagnostics, suggestedName, rootPath),
  getDesktopInfo: () => ipcRenderer.invoke(channels.desktopInfo),
  onProgress: (listener: (progress: HostProgress) => void) => subscribe<HostProgress>(channels.progress, listener),
  onHostUnavailable: (listener: (message: string) => void) => subscribe<string>(channels.unavailable, listener),
};

function subscribe<T>(channel: string, listener: (value: T) => void): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('cacheManager', Object.freeze(api));
