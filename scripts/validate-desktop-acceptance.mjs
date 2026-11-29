import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { load, JSON_SCHEMA } from 'js-yaml';
import { pathToFileURL } from 'node:url';

export function expectedAssets(version, schemaVersion = 2) {
  requireValue([1, 2, 3].includes(schemaVersion), 'Unsupported acceptance schema.');
  return [
    ...(schemaVersion === 3 ? ['latest.yml', `BiliBiliLocalCacheManager-${version}-windows-x64.exe.blockmap`] : []),
    ...(schemaVersion === 1 ? [
      `BiliBiliLocalCacheManager-cli-v${version}-linux-x64.tar.gz`,
      `BiliBiliLocalCacheManager-cli-v${version}-win-x64.zip`,
    ] : []),
    `BiliBiliLocalCacheManager-${version}-linux-x64.deb`,
    `BiliBiliLocalCacheManager-${version}-linux-x64.rpm`,
    `BiliBiliLocalCacheManager-${version}-windows-x64.exe`,
    `BiliBiliLocalCacheManager-${version}-windows-x64.zip`,
  ].sort();
}

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}
function nonempty(value) { return typeof value === 'string' && value.trim().length > 0; }
export function validateReleaseIdentity(before, after) {
  function identity(release) {
    requireValue(release.isDraft === false && release.isPrerelease === true && nonempty(release.tagName)
      && Array.isArray(release.assets) && release.assets.length > 0, 'Expected a published preview with assets.');
    const assets = release.assets.map(({ id, name, size, state, digest, updatedAt }) => {
      requireValue(nonempty(id) && nonempty(name) && Number.isSafeInteger(size) && size >= 0 &&
        state === 'uploaded' && nonempty(updatedAt), 'Incomplete release asset identity.');
      return { id, name, size, state, digest: digest ?? null, updatedAt };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return { tag: release.tagName, assets };
  }
  requireValue(JSON.stringify(identity(before)) === JSON.stringify(identity(after)), 'Release changed during validation.');
}
function sameSet(left, right) {
  return left.length === right.length && new Set(left).size === left.length &&
    [...left].sort().every((value, index) => value === [...right].sort()[index]);
}

async function validateUpdateMetadata(directory, version) {
  const name = 'BiliBiliLocalCacheManager-' + version + '-windows-x64.exe';
  const hash = createHash('sha512');
  let size = 0;
  for await (const chunk of createReadStream(path.join(directory, name))) {
    hash.update(chunk);
    size += chunk.length;
  }
  const digest = hash.digest('base64');
  const metadata = load(await readFile(path.join(directory, 'latest.yml'), 'utf8'), { schema: JSON_SCHEMA });
  const installer = metadata?.files?.[0];
  requireValue(metadata?.version === version && metadata.path === name && metadata.sha512 === digest &&
    Array.isArray(metadata.files) && metadata.files.length === 1 && installer?.url === name &&
    installer.size === size && installer.sha512 === digest,
    'latest.yml does not match the Windows installer.');
}

export async function validateAcceptance({ record, assetsDirectory, tag, commit }) {
  requireValue(/^v\d+\.\d+\.\d+$/.test(tag), 'Only stable version tags may be promoted.');
  requireValue(([1, 2, 3].includes(record.schemaVersion)) && record.tag === tag,
    'Acceptance schema or tag does not match.');
  requireValue(/^[0-9a-f]{40}$/.test(commit) && record.commit === commit, 'Acceptance commit does not match the tag.');
  const expected = expectedAssets(tag.slice(1), record.schemaVersion);
  requireValue(Array.isArray(record.assets) && sameSet(record.assets.map(value => value.name), expected), 'Acceptance asset set is incomplete or duplicated.');
  const files = await readdir(assetsDirectory);
  requireValue(sameSet(files.filter(name => name !== 'desktop-acceptance.json'), [...expected, 'SHA256SUMS.txt']), 'Release asset set does not match.');
  if (record.schemaVersion === 3) await validateUpdateMetadata(assetsDirectory, tag.slice(1));
  const sums = (await readFile(path.join(assetsDirectory, 'SHA256SUMS.txt'), 'utf8')).replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const parsedSums = sums.map(line => /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line));
  requireValue(parsedSums.every(Boolean) && sameSet(parsedSums.map(match => match?.[2]), expected), 'SHA256SUMS.txt is invalid.');
  for (const asset of record.assets) {
    requireValue(/^[0-9a-f]{64}$/.test(asset.sha256), 'Invalid recorded SHA-256.');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path.join(assetsDirectory, asset.name))) hash.update(chunk);
    const actual = hash.digest('hex');
    requireValue(actual === asset.sha256 && parsedSums.find(match => match[2] === asset.name)[1].toLowerCase() === actual,
      `Asset hash mismatch: ${asset.name}`);
  }
  requireValue(Array.isArray(record.environments), 'Environment results are required.');
  const ids = record.environments.map(environment => environment.id);
  const required = ['windows-10', 'windows-11', 'ubuntu-gnome', 'debian-gnome', 'debian-kde'];
  requireValue(new Set(ids).size === ids.length && required.every(id => ids.includes(id)) &&
    ids.some(id => id === 'fedora-gnome' || id === 'fedora-kde') &&
    ids.every(id => [...required, 'fedora-gnome', 'fedora-kde'].includes(id)), 'Desktop matrix is incomplete or duplicated.');
  for (const environment of record.environments) {
    requireValue(['systemVersion', 'desktopVersion', 'tester'].every(key => nonempty(environment[key])), 'Environment identity is incomplete.');
    const date = Date.parse(environment.testedAt);
    requireValue(typeof environment.testedAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(environment.testedAt) &&
      Number.isFinite(date) && date <= Date.now(), 'A valid, non-future test date is required.');
    const windows = environment.id.startsWith('windows');
    requireValue(environment.sessionType === (windows ? 'native' : 'xwayland'), 'A real supported desktop session is required.');
    const suffixes = windows ? ['windows-x64.exe', 'windows-x64.zip'] :
      [environment.id.startsWith('fedora') ? 'linux-x64.rpm' : 'linux-x64.deb'];
    const packages = expected.filter(name => !name.includes('-cli-') && suffixes.some(suffix => name.endsWith(suffix)));
    requireValue(Array.isArray(environment.results) && sameSet(environment.results.map(result => result.asset), packages), 'Package coverage is incomplete.');
    for (const result of environment.results) {
      requireValue(Array.isArray(result.checks) && sameSet(result.checks.map(check => check.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]),
        'All nine desktop checks must be recorded exactly once.');
      requireValue(result.checks.every(check => check.status === 'passed' &&
        (check.defectUrl === null || (typeof check.defectUrl === 'string' && /^https:\/\/[^\s]+$/.test(check.defectUrl)))),
        'Every check must pass and include a defectUrl or explicit null.');
    }
  }
  return { tag, commit, assets: expected.length, environments: ids.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] === '--check-update-metadata') {
      await validateUpdateMetadata(process.argv[3], process.argv[4]);
    } else if (process.argv[2] === '--check-release-state') {
      const snapshots = await Promise.all(process.argv.slice(3).map(async file => JSON.parse(await readFile(file, 'utf8'))));
      requireValue(snapshots.length === 2, 'Two release snapshots are required.');
      validateReleaseIdentity(...snapshots);
    } else {
      const [recordPath, assetsDirectory, tag, commit] = process.argv.slice(2);
      console.log(JSON.stringify(await validateAcceptance({
        record: JSON.parse(await readFile(recordPath, 'utf8')), assetsDirectory, tag, commit,
      })));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
