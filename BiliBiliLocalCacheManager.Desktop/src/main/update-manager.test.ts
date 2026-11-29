import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { UpdateManager, signatureArgs } from './update-manager';
import { installationMode, latestRelease, releases } from './update-release';
const mocks = vi.hoisted(() => ({ openExternal: vi.fn(), check: vi.fn(), download: vi.fn(), install: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getVersion: () => '1.9.0' }, shell: { openExternal: mocks.openExternal } }));
vi.mock('electron-updater', () => ({ autoUpdater: Object.assign(new EventEmitter(), {
  checkForUpdates: mocks.check, downloadUpdate: mocks.download, quitAndInstall: mocks.install,
}) }));
import { autoUpdater } from 'electron-updater';

const release = { draft: false, prerelease: false, tag_name: 'v1.10.0', html_url: releases + 'tag/v1.10.0', body: '修复播放' };
const idle = () => false;
const request = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.resetAllMocks();
  request.mockImplementation(async () => Response.json(release));
  mocks.check.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: '1.10.0' } });
  mocks.download.mockResolvedValue(['installer']);
});
afterEach(() => { autoUpdater.removeAllListeners(); vi.unstubAllGlobals(); });

it('requires both NSIS uninstaller and packaged updater configuration on Windows', () => {
  const files = ['Uninstall Example.exe'];
  expect(installationMode('win32', true, true, files)).toBe('auto');
  expect(installationMode('win32', true, true, [])).toBe('manual');
  expect(installationMode('win32', true, false, files)).toBe('manual');
  expect(installationMode('linux', true, true, files)).toBe('manual');
  expect(installationMode('win32', false, true, files)).toBe('manual');
});
it.each([{ draft: true }, { prerelease: true }, { tag_name: 'v1.10.0-beta.1' }, { tag_name: 'v01.10.0' },
  { html_url: releases + 'tag/../something' }, { html_url: 'https://example.org/' }, { body: {} }])('rejects invalid release %j', async patch => {
  request.mockResolvedValue(Response.json({ ...release, ...patch }));
  await expect(latestRelease(request)).rejects.toThrow();
});
it('bounds bytes even without content-length', async () => {
  request.mockResolvedValue(new Response(' '.repeat(262145)));
  await expect(latestRelease(request)).rejects.toThrow('过大');
});
it('remains offline until explicitly checked, and during isolated runs', async () => {
  const manager = new UpdateManager(vi.fn(), true, request, async () => {});
  await manager.act('state', idle);
  await expect(manager.act('check', idle)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});
it('compares stable versions numerically and opens only its release', async () => {
  const manager = new UpdateManager(vi.fn(), false, request, async () => {});
  expect(await manager.act('check', idle)).toMatchObject({ status: 'available', notes: '修复播放' });
  await manager.act('open', idle);
  expect(mocks.openExternal).toHaveBeenCalledWith(release.html_url);
  await expect(manager.act('download', idle)).rejects.toThrow();
  manager.state.currentVersion = '2.0.0';
  expect((await manager.act('check', idle)).status).toBe('current');
});
it('provides official fallback on network failure', async () => {
  request.mockRejectedValue(new Error('offline'));
  const manager = new UpdateManager(vi.fn(), false, request, async () => {});
  expect(await manager.act('check', idle)).toMatchObject({ status: 'error', releaseUrl: releases + 'latest' });
});
it('requires explicit download and idle install after signature verification', async () => {
  const changed = vi.fn();
  const manager = new UpdateManager(changed, false, request, async () => {}, async () => 'trusted publisher');
  manager.state.mode = 'auto';
  await manager.act('check', idle);
  expect(mocks.download).not.toHaveBeenCalled();
  mocks.download.mockImplementationOnce(async () => { autoUpdater.emit('download-progress', { percent: 42, total: 100, delta: 42, transferred: 42, bytesPerSecond: 42 }); return ['installer']; });
  expect((await manager.act('download', idle)).status).toBe('downloading');
  await vi.waitFor(() => expect(manager.state.status).toBe('downloaded'));
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({ progress: 42 }));
  expect(autoUpdater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false, allowDowngrade: false });
  await expect(manager.act('install', () => true)).rejects.toThrow();
  expect(mocks.install).not.toHaveBeenCalled();
  await manager.act('install', idle);
  expect(mocks.install).toHaveBeenCalledOnce();
});
it('allows retry after signature inspection times out', async () => {
  const verify = vi.fn().mockRejectedValueOnce(Error('timeout')).mockResolvedValue('publisher');
  const manager = new UpdateManager(vi.fn(), false, request, async () => {}, verify);
  manager.state.mode = 'auto';
  expect(await manager.act('check', idle)).toMatchObject({ mode: 'auto', status: 'error' });
  expect(await manager.act('check', idle)).toMatchObject({ mode: 'auto', status: 'available' });
});

it('offers the release page without downloading from an unsigned build', async () => {
  const manager = new UpdateManager(vi.fn(), false, request, async () => {}, async () => { throw Object.assign(Error('unsigned'), { code: 42 }); });
  manager.state.mode = 'auto';
  await manager.act('check', idle);
  expect(manager.state.mode).toBe('manual');
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.download).not.toHaveBeenCalled();
});

it('fails closed on signature mismatch', async () => {
  const manager = new UpdateManager(vi.fn(), false, request, async () => {}, async file => file);
  manager.state.mode = 'auto';
  await manager.act('check', idle);
  await manager.act('download', idle);
  await vi.waitFor(() => expect(manager.state.status).toBe('error'));
  await expect(manager.act('install', idle)).rejects.toThrow();
  expect(mocks.install).not.toHaveBeenCalled();
});

it('uses UTF-8 output and a literal path supplied via the environment', () => {
  expect(signatureArgs.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
  expect(signatureArgs[3]).toMatch(/^\[Console\]::OutputEncoding = \[System.Text.UTF8Encoding\]::new\(\$false\);/);
  expect(signatureArgs[3]).toContain('Get-AuthenticodeSignature -LiteralPath $env:BLCM_VERIFY_FILE');
});

it.each(['version', 'download'])('reports a background %s failure', async kind => {
  const manager = new UpdateManager(vi.fn(), false, request, async () => {}, async () => 'trusted');
  manager.state.mode = 'auto';
  await manager.act('check', idle);
  if (kind === 'version') mocks.check.mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: '9.0.0' } });
  else mocks.download.mockRejectedValueOnce(Error('network'));
  const downloading = manager.act('download', idle);
  await expect(manager.act('download', idle)).rejects.toThrow();
  expect((await downloading).status).toBe('downloading');
  await vi.waitFor(() => expect(manager.state.status).toBe('error'));
});

it.each(['race', 'prepare', 'throw', 'event'])('handles installation %s', async kind => {
  const order: string[] = [];
  const manager = new UpdateManager(vi.fn(), false, request, async () => {
    order.push('cleanup');
    if (kind === 'prepare') throw Error();
  }, async () => 'trusted');
  manager.state.mode = 'auto';
  await manager.act('check', idle);
  await manager.act('download', idle);
  await vi.waitFor(() => expect(manager.state.status).toBe('downloaded'));
  if (kind === 'race') {
    await expect(manager.act('install', vi.fn().mockReturnValueOnce(false).mockReturnValue(true))).rejects.toThrow();
    expect(manager.state.status).toBe('downloaded');
    expect(order).toEqual([]);
    return;
  }
  mocks.install.mockImplementationOnce(() => {
    order.push('install');
    if (kind === 'throw') throw Error();
    autoUpdater.emit('error', Error('install'), 'install');
  });
  expect(await manager.act('install', idle)).toMatchObject({ status: 'error', error: expect.stringContaining('准备重启安装失败') });
  expect(order).toEqual(kind === 'prepare' ? ['cleanup'] : ['cleanup', 'install']);
});
