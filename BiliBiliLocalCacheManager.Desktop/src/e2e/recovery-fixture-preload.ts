// Fault-injected preload for scripts/verify-renderer-recovery.cjs, which bundles
// it with esbuild. It is not part of the application build. Declaring the object
// as CacheManagerApi makes a newly added API method fail `npm run typecheck`
// here instead of timing out inside Electron.
import { contextBridge } from 'electron';
import type {
  AppSettings, CacheEntry, CacheManagerApi, DesktopCapabilities, DesktopInfo,
  HostHealth, InitialState, ScanResult, SettingsStateInfo,
} from '../shared/contracts';

// Replaced by esbuild `define` in the verification script.
declare const __FIXTURE_ROOT_PATH__: string;
declare const __FIXTURE_CURRENT_VERSION__: string;

const rootFault = process.argv.includes('--fixture-root-fault');

// Deliberate contract violations. `partial` omits fields the scenario does not
// supply, while still checking the ones it does; `invalid` is the injected fault.
const partial = <T>(value: Partial<T>) => value as T;
const invalid = <T>(value: unknown) => value as T;

// Only for methods this scenario never calls. Like an absent method it throws
// synchronously, but names the member. Implement the method instead if a page
// visited by the verification script starts calling it.
const unused = (name: keyof CacheManagerApi) => (): never => {
  throw new Error(`Recovery fixture does not implement cacheManager.${name}.`);
};

const settings: AppSettings = {
  rootPath: __FIXTURE_ROOT_PATH__,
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

// An object as the title makes the library page throw while rendering.
const item = partial<CacheEntry>({
  id: '100', avid: '100', title: invalid<string>({ invalid: 'injected-render-error' }), ownerName: 'Fixture',
  segmentCount: 1, sizeBytes: 16, durationSeconds: 1, isAllCompleted: true,
});

// With --fixture-root-fault, a non-array item list fails above the page boundary.
const items = (value: CacheEntry[]) => rootFault ? invalid<CacheEntry[]>({}) : value;

const page: ScanResult = {
  indexToken: 'fixture', offset: 0, pageSize: 100, totalItems: 1, hasMore: false,
  items: items([item]), issues: [], issuesTruncated: false,
};

const api: CacheManagerApi = {
  getOperationStates: async () => [],
  onOperationState: () => () => {},
  onHostUnavailable: () => () => {},
  onProgress: () => () => {},
  getInitialState: async () => partial<InitialState>({
    settings,
    settingsState: partial<SettingsStateInfo>({ sourceSchemaVersion: 2 }),
    items: items([]),
    capabilities: partial<DesktopCapabilities>({ trashPurge: false }),
  }),
  getDesktopInfo: async () => partial<DesktopInfo>({
    electronVersion: 'fixture', displayBackend: process.platform === 'linux' ? 'x11' : 'win32',
  }),
  health: async () => partial<HostHealth>({ status: 'ok' }),
  cancelSearch: async () => false,
  cancelCacheDetails: async () => false,
  scan: async () => page,
  update: async () => ({ mode: 'manual', currentVersion: __FIXTURE_CURRENT_VERSION__, status: 'idle' }),
  onUpdateChanged: () => () => {},
  reloadWhenIdle: async () => false,

  getTaskHistory: unused('getTaskHistory'),
  accessExportOutput: unused('accessExportOutput'),
  onTaskHistoryChanged: unused('onTaskHistoryChanged'),
  getTrashPage: unused('getTrashPage'),
  purgeTrashSnapshot: unused('purgeTrashSnapshot'),
  acknowledgeUncertain: unused('acknowledgeUncertain'),
  updateSettings: unused('updateSettings'),
  chooseRootDirectory: unused('chooseRootDirectory'),
  cancel: unused('cancel'),
  locateScanIssue: unused('locateScanIssue'),
  search: unused('search'),
  getCacheDetails: unused('getCacheDetails'),
  getStorage: unused('getStorage'),
  cleanupTranscodeCache: unused('cleanupTranscodeCache'),
  clearTranscodeCache: unused('clearTranscodeCache'),
  openTranscodeCache: unused('openTranscodeCache'),
  moveToTrash: unused('moveToTrash'),
  listTrash: unused('listTrash'),
  restoreTrash: unused('restoreTrash'),
  purgeTrash: unused('purgeTrash'),
  play: unused('play'),
  exportMedia: unused('exportMedia'),
  exportDiagnostics: unused('exportDiagnostics'),
};

contextBridge.exposeInMainWorld('cacheManager', api);
