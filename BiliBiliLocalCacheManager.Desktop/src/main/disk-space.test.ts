import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { availableSpace, exportSpaceWarning } from './disk-space';

vi.mock('node:fs/promises', () => ({ statfs: vi.fn() }));
const read = vi.mocked(statfs);
const volume = { blocks: 2_000_000n, bsize: 4096n, bavail: 512n, bfree: 1024n, files: 0n, ffree: 0n, type: 1n };
const directory = path.resolve('cache ');
afterEach(() => { read.mockReset(); vi.useRealTimers(); });

it('uses blocks available to this user and preserves exact directory names', async () => {
  read.mockResolvedValueOnce(volume);
  expect(await availableSpace(directory)).toBe(2 * 1024 ** 2);
  expect(read).toHaveBeenCalledWith(directory, { bigint: true });
});

it('checks the nearest existing parent only for an uncreated cache', async () => {
  const missing = { code: 'ENOENT' };
  read.mockRejectedValueOnce(missing).mockRejectedValueOnce(missing).mockResolvedValueOnce(volume);
  expect(await availableSpace(directory)).toBeUndefined();
  expect(await availableSpace(directory, true)).toBe(2 * 1024 ** 2);
  expect(read).toHaveBeenLastCalledWith(path.dirname(directory), { bigint: true });
});

it('keeps zero free bytes distinct from inaccessible, invalid and timed-out measurements', async () => {
  read.mockResolvedValueOnce({ ...volume, bavail: 0n }).mockRejectedValueOnce({ code: 'EACCES' })
    .mockResolvedValueOnce({ ...volume, blocks: 0n });
  expect(await availableSpace(directory)).toBe(0);
  expect(await availableSpace(directory, true)).toBeUndefined();
  expect(await availableSpace(directory)).toBeUndefined();
  vi.useFakeTimers();
  read.mockReturnValueOnce(new Promise(() => {}));
  const pending = availableSpace(directory);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await pending).toBeUndefined();
});

it('warns only for low volumes and gives the user a safe default', () => {
  expect(exportSpaceWarning(1024 ** 3, undefined)).toBeUndefined();
  const warning = exportSpaceWarning(0, 1024 ** 3 - 1);
  expect(warning?.detail).toContain('导出目录所在磁盘剩余 0 MB');
  expect(warning?.detail).toContain('转码缓存所在磁盘剩余 1023 MB');
  expect(warning).toMatchObject({ defaultId: 1, cancelId: 1 });
});
