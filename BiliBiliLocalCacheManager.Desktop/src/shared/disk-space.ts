const lowSpaceThreshold = 1024 ** 3;
export const lowSpaceLabel = `${lowSpaceThreshold / 1024 ** 3} GB`;

export function isLowSpace(availableBytes: number | undefined): availableBytes is number {
  return availableBytes !== undefined && availableBytes < lowSpaceThreshold;
}

export function formatAvailableSpace(bytes: number): string {
  if (bytes === 0) return '0 MB';
  if (bytes < 1024 ** 2) return '不足 1 MB';
  if (bytes < 1024 ** 3) return Math.floor(bytes / 1024 ** 2) + ' MB';
  return (bytes / 1024 ** 3).toFixed(1) + ' GB';
}
