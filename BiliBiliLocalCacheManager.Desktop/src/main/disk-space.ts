import { statfs } from 'node:fs/promises';
import path from 'node:path';
import type { MessageBoxOptions } from 'electron';
import { formatAvailableSpace, isLowSpace, lowSpaceLabel } from '../shared/disk-space';

// Probe the directory itself so mounted volumes and per-user quotas are respected.
// A fresh installation may not have created the transcode cache directory yet.
async function probe(directory: string, allowMissingDirectory: boolean): Promise<number | undefined> {
  let current = directory;
  for (;;) {
    try {
      const { blocks, bavail, bsize } = await statfs(current, { bigint: true });
      if (blocks <= 0n || bsize <= 0n || bavail < 0n) return undefined;
      const available = bavail * bsize;
      return available > BigInt(Number.MAX_SAFE_INTEGER) ? undefined : Number(available);
    } catch (error) {
      const parent = path.dirname(current);
      if (!allowMissingDirectory || (error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current)
        return undefined;
      current = parent;
    }
  }
}

export async function availableSpace(directory?: string, allowMissingDirectory = false): Promise<number | undefined> {
  if (!directory || !path.isAbsolute(directory) || directory.includes('\0')) return undefined;
  // A disconnected volume must not indefinitely delay a storage refresh or export.
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      probe(directory, allowMissingDirectory),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function measureVolumes(directory?: string, transcodeDirectory?: string) {
  return Promise.all([availableSpace(directory), availableSpace(transcodeDirectory, true)]);
}

export function exportSpaceWarning(output: number | undefined, transcode: number | undefined): MessageBoxOptions | undefined {
  const details: string[] = [];
  if (isLowSpace(output)) details.push(`导出目录所在磁盘剩余 ${formatAvailableSpace(output)}`);
  if (isLowSpace(transcode)) details.push(`转码缓存所在磁盘剩余 ${formatAvailableSpace(transcode)}`);
  if (!details.length) return undefined;
  details.push('可以取消后释放空间，或在「存储概览」手动清理转码缓存。');
  return {
    type: 'warning',
    title: '磁盘空间不足',
    message: `可用空间不足 ${lowSpaceLabel}，导出可能失败。`,
    detail: details.join('\n'),
    buttons: ['继续导出', '取消'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}
