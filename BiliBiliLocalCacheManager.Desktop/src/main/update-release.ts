import { valid } from 'semver';

const repository = 'yuweiyang9611/BiliBiliLocalCacheManager';
export const releases = 'https://github.com/' + repository + '/releases/';
const limit = 256 * 1024;
export function installationMode(platform: string, packaged: boolean, config: boolean, files: string[]) {
  return platform === 'win32' && packaged && config && files.some(name => /^Uninstall .+\.exe$/i.test(name)) ? 'auto' : 'manual';
}

export async function latestRelease(request: (url: string, options: RequestInit) => Promise<Response>) {
  const response = await request('https://api.github.com/repos/' + repository + '/releases/latest', {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'BiliBiliLocalCacheManager' },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const reader = response.body?.getReader();
  if (!reader) throw Error('发布信息为空。');
  try {
    if (!response.ok || Number(response.headers.get('content-length')) > limit) throw Error('无法读取发布信息。');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw Error('发布信息过大。');
      chunks.push(value);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const tag = data?.tag_name;
    if (data?.draft !== false || data.prerelease !== false || typeof tag !== 'string' ||
        !/^v\d+\.\d+\.\d+$/.test(tag) || valid(tag.slice(1)) !== tag.slice(1) || data.html_url !== releases + 'tag/' + tag ||
        !(data.body === null || typeof data.body === 'string')) throw Error('发布信息无效。');
    return { availableVersion: tag.slice(1) as string, releaseUrl: String(data.html_url), notes: String(data.body ?? '').trim().slice(0, 500) };
  } finally { await reader.cancel().catch(() => {}); }
}
