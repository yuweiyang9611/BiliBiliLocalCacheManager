import { autoUpdater } from 'electron-updater';
import { app, shell } from 'electron';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gt } from 'semver';
import type { UpdateState, UpdateAction } from '../shared/update';
import { installationMode, latestRelease, releases } from './update-release';

// Require a valid trusted signature on both files, including when the updater reuses a cached installer.
export const signatureArgs = ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $s=Get-AuthenticodeSignature -LiteralPath $env:BLCM_VERIFY_FILE -ErrorAction Stop; if ($s.Status -eq 'NotSigned') { exit 42 }; if ($s.Status -ne 'Valid') { exit 1 }; $s.SignerCertificate.Subject"];

async function signer(file: string) {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = await promisify(execFile)(powershell, signatureArgs,
    { env: { ...process.env, PSModulePath: '', BLCM_VERIFY_FILE: file }, windowsHide: true, timeout: 15000 });
  if (!result.stdout.trim()) throw Error();
  return result.stdout.trim();
}

export class UpdateManager {
  state: UpdateState;
  private updater?: import('electron-updater').AppUpdater;
  private installer?: string;
  constructor(private readonly notify: (state: UpdateState) => void, private readonly isolated: boolean,
    private readonly request: Parameters<typeof latestRelease>[0], private readonly prepareInstall: () => Promise<void>,
    private readonly verifySigner = signer) {
    const packagedWindows = process.platform === 'win32' && app.isPackaged;
    const mode = installationMode(process.platform, app.isPackaged,
      packagedWindows && existsSync(path.join(process.resourcesPath, 'app-update.yml')),
      packagedWindows ? readdirSync(path.dirname(process.execPath)) : []);
    this.state = { mode, currentVersion: app.getVersion(), status: 'idle' };
  }

  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    this.notify(this.state);
  }

  async act(action: UpdateAction, busy: () => boolean) {
    if (action === 'state') return this.state;
    if (this.isolated) throw Error('测试环境已禁用联网更新。');
    if (action === 'open' && this.state.releaseUrl && (this.state.releaseUrl === releases + 'latest' ||
        this.state.releaseUrl === releases + 'tag/v' + this.state.availableVersion)) {
      await shell.openExternal(this.state.releaseUrl);
      return this.state;
    }
    if (action === 'check' && ['idle', 'current', 'available', 'error'].includes(this.state.status)) {
      this.set({ status: 'checking', error: undefined, notes: undefined, progress: undefined, availableVersion: undefined, releaseUrl: undefined });
      try {
        const release = await latestRelease(this.request);
        if (this.state.mode === 'auto') {
          try { await this.verifySigner(process.execPath); }
          catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 42)) throw error;
            this.set({ mode: 'manual', manualReason: '当前程序缺少可信的 Windows 签名，请从官方 GitHub 发布页手动更新。' }); }
        }
        if (!gt(release.availableVersion, this.state.currentVersion)) this.set({ status: 'current' });
        else this.set({ ...release, status: 'available' });
      } catch { this.set({ status: 'error', error: '检查更新失败，请稍后重试或查看官方发布页。', releaseUrl: releases + 'latest' }); }
    } else if (action === 'download' && this.state.mode === 'auto' && this.state.status === 'available') {
      this.set({ status: 'downloading', progress: 0 });
      void this.download();
    } else if (action === 'install' && this.state.status === 'downloaded' && this.installer && this.updater) {
      if (busy()) throw Error('有任务或对话框正在处理，请稍后重试。');
      this.set({ status: 'installing' });
      try {
        if (await this.verifySigner(process.execPath) !== await this.verifySigner(this.installer)) throw Error();
      } catch {
        this.failed();
        return this.state;
      }
      if (busy()) {
        this.set({ status: 'downloaded' });
        throw Error('当前有任务正在处理。');
      }
      try { await this.prepareInstall(); this.updater.quitAndInstall(); } catch { this.installFailed(); }
    } else throw Error('当前无法执行此更新操作。');
    return this.state;
  }

  private async download() {
    try {
      if (!this.updater) {
        autoUpdater.autoDownload = false;
        autoUpdater.disableWebInstaller = true;
        autoUpdater.autoInstallOnAppQuit = false;
        autoUpdater.allowPrerelease = false;
        autoUpdater.allowDowngrade = false;
        autoUpdater.on('error', () => { if (this.state.status === 'installing') this.installFailed(); });
        autoUpdater.on('download-progress', p => this.set({ progress: Math.round(p.percent) }));
        this.updater = autoUpdater;
      }
      const result = await this.updater.checkForUpdates();
      if (!result?.isUpdateAvailable || result.updateInfo.version !== this.state.availableVersion) throw Error();
      const [file] = await this.updater.downloadUpdate();
      if (!file || await this.verifySigner(file) !== await this.verifySigner(process.execPath)) throw Error();
      this.installer = file;
      this.set({ status: 'downloaded', progress: 100 });
    } catch { this.failed(); }
  }

  private installFailed() {
    this.installer = undefined;
    this.set({ status: 'error', error: '准备重启安装失败，请稍后重试或前往官方发布页手动更新。' });
  }

  private failed() {
    this.installer = undefined;
    this.set({ status: 'error', error: '下载或签名验证失败。请从官方发布页手动更新。' });
  }
}
