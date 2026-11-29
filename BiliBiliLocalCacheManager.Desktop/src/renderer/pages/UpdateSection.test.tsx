// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { UpdateSection } from './UpdateSection';
afterEach(cleanup);

it.each(['auto', 'manual'])('shows applicable update actions for %s', async mode => {
  const update = vi.fn().mockResolvedValue({ currentVersion: '1.0.0', availableVersion: '1.1.0', mode,
    status: 'available', releaseUrl: 'https://github.com/yuweiyang9611/BiliBiliLocalCacheManager/releases/tag/v1.1.0' });
  Object.defineProperty(window, 'cacheManager', { configurable: true, value: { update, onUpdateChanged: () => () => {} } });
  render(<UpdateSection />);
  await screen.findByText('新版本 1.1.0');
  expect(update.mock.calls).toEqual([['state']]);
  const download = screen.queryByRole('button', { name: '下载更新' });
  if (mode === 'auto') { fireEvent.click(download!); expect(update).toHaveBeenCalledWith('download'); }
  else { expect(download).toBeNull(); fireEvent.click(screen.getByText('打开官方发布页')); expect(update).toHaveBeenCalledWith('open'); }
});

it.each(['请先保存设置。', '请先完成当前操作或确认。'])('blocks installation and explains %s', async installHint => {
  const update = vi.fn().mockResolvedValue({ currentVersion: '1', mode: 'auto', status: 'downloaded' });
  Object.defineProperty(window, 'cacheManager', { configurable: true, value: { update, onUpdateChanged: () => () => {} } });
  render(<UpdateSection installHint={installHint} />);
  await screen.findByText(installHint);
  expect((screen.getByRole('button', { name: '重启并安装' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/更新已下载/)).toBeTruthy();
});
it.each([['installing', '正在验证安装程序签名并准备重启…'], ['downloading', '正在下载 42%'], ['error', '网络错误']])(
  'shows %s feedback', async (status, message) => {
    const update = vi.fn().mockResolvedValue({ currentVersion: '1', mode: 'auto', status, progress: 42,
      error: status === 'error' ? message : undefined });
    Object.defineProperty(window, 'cacheManager', { configurable: true, value: { update, onUpdateChanged: () => () => {} } });
    render(<UpdateSection />);
    await screen.findByText(message);
  });
