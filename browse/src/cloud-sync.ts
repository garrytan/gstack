/**
 * Cloud-synced directory detection and local state relocation (#5258).
 *
 * Writing Chromium profiles (60,000+ cache files/hour, multi-GB) and sensitive
 * browse state (cookies, tokens, network/audit logs) into cloud-synced folders
 * causes OS-freezing sync storms (e.g. macOS fileproviderd 300% CPU) and uploads
 * browser credentials to cloud storage.
 *
 * This module deterministically detects cloud-synced directories across macOS,
 * Windows, and Linux — including symlinks pointing into cloud roots — and maps
 * each cloud-synced project to an isolated, owner-only local directory under
 * resolveStateRoot()/browse-state/<slug>-<hash> (failing safe to os.tmpdir() if
 * the state root itself is cloud-synced).
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveStateRoot } from '../../lib/state-root';

export interface CloudSyncMatch {
  provider: string;
  root: string;
  viaSymlink: boolean;
}

export interface CloudSyncDetectOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  realpath?: (p: string) => string;
}

export interface RelocateStateOptions extends CloudSyncDetectOptions {
  tmpdir?: string;
}

const HOME_EXACT_PROVIDERS: ReadonlyArray<{ name: string; provider: string }> = [
  { name: 'Dropbox', provider: 'Dropbox' },
  { name: 'OneDrive', provider: 'OneDrive' },
  { name: 'Google Drive', provider: 'Google Drive' },
  { name: 'Box', provider: 'Box' },
  { name: 'Box Sync', provider: 'Box Sync' },
  { name: 'pCloud Drive', provider: 'pCloud Drive' },
  { name: 'pCloudDrive', provider: 'pCloud Drive' },
  { name: 'Nextcloud', provider: 'Nextcloud' },
  { name: 'ownCloud', provider: 'ownCloud' },
  { name: 'iCloudDrive', provider: 'iCloud Drive' },
  { name: 'iCloud Drive', provider: 'iCloud Drive' },
];

const HOME_PATTERN_PROVIDERS: ReadonlyArray<{
  sensitive: RegExp;
  insensitive: RegExp;
  provider: string;
}> = [
  { sensitive: /^OneDrive\s*-\s*\S/, insensitive: /^onedrive\s*-\s*\S/, provider: 'OneDrive' },
  { sensitive: /^Dropbox \(.+\)$/, insensitive: /^dropbox \(.+\)$/, provider: 'Dropbox' },
  { sensitive: /^Google Drive\s*-\s*\S/, insensitive: /^google drive\s*-\s*\S/, provider: 'Google Drive' },
];

const ONEDRIVE_ENV_KEY_RE = /^onedrive(?:commercial|consumer)?$/i;
const MACOS_CLOUDSTORAGE_SENSITIVE_RE = /^((?:\/System\/Volumes\/Data)?\/Users\/[^/]+\/Library\/CloudStorage)(?:\/|$)/;
const MACOS_CLOUDSTORAGE_INSENSITIVE_RE = /^((?:\/system\/volumes\/data)?\/users\/[^/]+\/library\/cloudstorage)(?:\/|$)/;
const MACOS_ICLOUD_SENSITIVE_RE = /^((?:\/System\/Volumes\/Data)?\/Users\/[^/]+\/Library\/Mobile Documents)(?:\/|$)/;
const MACOS_ICLOUD_INSENSITIVE_RE = /^((?:\/system\/volumes\/data)?\/users\/[^/]+\/library\/mobile documents)(?:\/|$)/;
const MACOS_GDRIVE_VOL_SENSITIVE_RE = /^(\/Volumes\/GoogleDrive)(?:\/|$)/;
const MACOS_GDRIVE_VOL_INSENSITIVE_RE = /^(\/volumes\/googledrive)(?:\/|$)/;

function getPathApi(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  if (platform === process.platform) return path;
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Resolve symlinks on an existing or partially non-existent path.
 * Walks up ancestors until an existing path is found, resolves its realpath,
 * and re-appends the non-existent tail segments. Never throws.
 */
export function safeRealpath(targetPath: string): string {
  if (!targetPath) return targetPath;
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...tail);
      } catch {
        // Keep walking up until an existing ancestor is found.
      }
    }
  }
}

function defaultRealpathForPlatform(platform: NodeJS.Platform): (p: string) => string {
  // Only hit host fs.realpathSync when target path semantics match the host OS.
  if ((platform === 'win32') === (process.platform === 'win32')) {
    return safeRealpath;
  }
  return (p: string) => p;
}

export function normalizeCloudPath(inputPath: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = getPathApi(platform);
  let normalized = pathApi.normalize(inputPath).replace(/\\/g, '/');
  if (platform === 'darwin' || platform === 'win32') {
    normalized = normalized.normalize('NFC');
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (platform === 'win32' && /^[A-Za-z]:\/$/.test(normalized)) break;
    normalized = normalized.slice(0, -1);
  }
  if (platform === 'darwin' || platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

function isFilesystemRoot(normPath: string, platform: NodeJS.Platform): boolean {
  if (!normPath || normPath === '/') return true;
  if (platform === 'win32' && /^[a-z]:\/?$/i.test(normPath)) return true;
  return false;
}

function isAbsoluteForPlatform(p: string, platform: NodeJS.Platform): boolean {
  return getPathApi(platform).isAbsolute(p);
}

function isPathInside(candidateNorm: string, rootNorm: string, platform: NodeJS.Platform): boolean {
  if (isFilesystemRoot(rootNorm, platform)) return false;
  return candidateNorm === rootNorm || candidateNorm.startsWith(`${rootNorm}/`);
}

function resolveCandidateHome(
  opts: CloudSyncDetectOptions,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string {
  if (opts.home !== undefined) return opts.home;
  if (env.HOME) return env.HOME;
  if (platform === 'win32' && env.USERPROFILE) return env.USERPROFILE;
  if (platform === process.platform) return os.homedir();
  return '';
}

function matchHomeRelative(
  candNorm: string,
  homeRaw: string,
  homeNorm: string,
  platform: NodeJS.Platform,
  viaSymlink: boolean,
): CloudSyncMatch | null {
  if (isFilesystemRoot(homeNorm, platform)) return null;
  if (!candNorm.startsWith(`${homeNorm}/`)) return null;

  const pathApi = getPathApi(platform);
  const ci = platform === 'darwin' || platform === 'win32';
  const rel = candNorm.slice(homeNorm.length + 1);
  const parts = rel.split('/');
  const seg0 = parts[0] || '';
  const seg1 = parts[1];

  const eq = (actual: string, expected: string) =>
    ci ? actual === expected.toLowerCase() : actual === expected;

  if (eq(seg0, 'Library') && seg1 !== undefined) {
    if (eq(seg1, 'CloudStorage')) {
      return {
        provider: 'macOS CloudStorage',
        root: pathApi.join(homeRaw, 'Library', 'CloudStorage'),
        viaSymlink,
      };
    }
    if (eq(seg1, 'Mobile Documents')) {
      return {
        provider: 'iCloud Drive',
        root: pathApi.join(homeRaw, 'Library', 'Mobile Documents'),
        viaSymlink,
      };
    }
  }

  for (const entry of HOME_EXACT_PROVIDERS) {
    if (eq(seg0, entry.name)) {
      return {
        provider: entry.provider,
        root: pathApi.join(homeRaw, entry.name),
        viaSymlink,
      };
    }
  }

  for (const entry of HOME_PATTERN_PROVIDERS) {
    const re = ci ? entry.insensitive : entry.sensitive;
    if (re.test(seg0)) {
      return {
        provider: entry.provider,
        root: pathApi.join(homeRaw, seg0),
        viaSymlink,
      };
    }
  }

  return null;
}

function matchMacSystemCloudRoot(
  candNorm: string,
  platform: NodeJS.Platform,
  viaSymlink: boolean,
): CloudSyncMatch | null {
  const ci = platform === 'darwin';
  const csMatch = candNorm.match(ci ? MACOS_CLOUDSTORAGE_INSENSITIVE_RE : MACOS_CLOUDSTORAGE_SENSITIVE_RE);
  if (csMatch) {
    return { provider: 'macOS CloudStorage', root: csMatch[1], viaSymlink };
  }
  const icloudMatch = candNorm.match(ci ? MACOS_ICLOUD_INSENSITIVE_RE : MACOS_ICLOUD_SENSITIVE_RE);
  if (icloudMatch) {
    return { provider: 'iCloud Drive', root: icloudMatch[1], viaSymlink };
  }
  const gdriveVolMatch = candNorm.match(ci ? MACOS_GDRIVE_VOL_INSENSITIVE_RE : MACOS_GDRIVE_VOL_SENSITIVE_RE);
  if (gdriveVolMatch) {
    return { provider: 'Google Drive', root: gdriveVolMatch[1], viaSymlink };
  }
  return null;
}

/**
 * Detect whether `targetPath` (or its canonical symlink target) resides inside
 * a cloud-synced folder. Returns match metadata, or null when local.
 */
export function detectCloudSyncDir(
  targetPath: string,
  opts: CloudSyncDetectOptions = {},
): CloudSyncMatch | null {
  if (!targetPath) return null;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const pathApi = getPathApi(platform);
  const resolveReal = opts.realpath ?? defaultRealpathForPlatform(platform);

  const absTarget = isAbsoluteForPlatform(targetPath, platform)
    ? targetPath
    : ((platform === 'win32') === (process.platform === 'win32') ? pathApi.resolve(targetPath) : targetPath);

  const rawNorm = normalizeCloudPath(absTarget, platform);
  const realTarget = resolveReal(absTarget);
  const realNorm = normalizeCloudPath(realTarget, platform);

  const candidates: Array<{ norm: string; viaSymlink: boolean }> = [{ norm: rawNorm, viaSymlink: false }];
  if (realNorm !== rawNorm) {
    candidates.push({ norm: realNorm, viaSymlink: true });
  }

  // Collect explicit Windows/env OneDrive roots (raw + canonicalized).
  const envRoots: Array<{ raw: string; norm: string; provider: string }> = [];
  const seenEnvNorms = new Set<string>();
  for (const [key, rawVal] of Object.entries(env)) {
    const val = rawVal?.trim();
    if (!val || !ONEDRIVE_ENV_KEY_RE.test(key)) continue;
    if (!isAbsoluteForPlatform(val, platform)) continue;
    for (const variant of [val, resolveReal(val)]) {
      const norm = normalizeCloudPath(variant, platform);
      if (isFilesystemRoot(norm, platform) || seenEnvNorms.has(norm)) continue;
      seenEnvNorms.add(norm);
      envRoots.push({ raw: variant, norm, provider: 'OneDrive' });
    }
  }

  // Collect home roots (raw + canonicalized, e.g. /tmp -> /private/tmp on macOS).
  const homes: Array<{ raw: string; norm: string }> = [];
  const rawHome = resolveCandidateHome(opts, env, platform);
  if (rawHome && isAbsoluteForPlatform(rawHome, platform)) {
    const seenHomes = new Set<string>();
    for (const h of [rawHome, resolveReal(rawHome)]) {
      const norm = normalizeCloudPath(h, platform);
      if (isFilesystemRoot(norm, platform) || seenHomes.has(norm)) continue;
      seenHomes.add(norm);
      homes.push({ raw: h, norm });
    }
  }

  // Collect canonical targets of symlinked provider directories under home
  // (e.g. ~/Dropbox -> /mnt/data/Dropbox where cwd/git reports the physical path).
  const canonicalProviderRoots: Array<{ raw: string; norm: string; provider: string }> = [];
  const seenProvNorms = new Set<string>();
  const canInspectHostFs = (platform === 'win32') === (process.platform === 'win32');
  const addProviderAlias = (provPath: string, provider: string) => {
    const provNorm = normalizeCloudPath(provPath, platform);
    const realProv = resolveReal(provPath);
    const realProvNorm = normalizeCloudPath(realProv, platform);
    if (realProvNorm === provNorm || isFilesystemRoot(realProvNorm, platform) || seenProvNorms.has(realProvNorm)) {
      return;
    }
    seenProvNorms.add(realProvNorm);
    canonicalProviderRoots.push({ raw: realProv, norm: realProvNorm, provider });
  };
  const ci = platform === 'darwin' || platform === 'win32';
  for (const home of homes) {
    addProviderAlias(pathApi.join(home.raw, 'Library', 'CloudStorage'), 'macOS CloudStorage');
    addProviderAlias(pathApi.join(home.raw, 'Library', 'Mobile Documents'), 'iCloud Drive');
    for (const entry of HOME_EXACT_PROVIDERS) {
      addProviderAlias(pathApi.join(home.raw, entry.name), entry.provider);
    }
    if (canInspectHostFs) {
      try {
        for (const dirent of fs.readdirSync(home.raw)) {
          const nameCmp = ci ? dirent.normalize('NFC').toLowerCase() : dirent;
          for (const pat of HOME_PATTERN_PROVIDERS) {
            if ((ci ? pat.insensitive : pat.sensitive).test(nameCmp)) {
              addProviderAlias(pathApi.join(home.raw, dirent), pat.provider);
              break;
            }
          }
        }
      } catch {
        // Home directory may not exist in synthetic unit tests.
      }
    }
  }

  for (const cand of candidates) {
    for (const root of envRoots) {
      if (isPathInside(cand.norm, root.norm, platform)) {
        return { provider: root.provider, root: root.raw, viaSymlink: cand.viaSymlink };
      }
    }
    for (const home of homes) {
      const hit = matchHomeRelative(cand.norm, home.raw, home.norm, platform, cand.viaSymlink);
      if (hit) return hit;
    }
    for (const root of canonicalProviderRoots) {
      if (isPathInside(cand.norm, root.norm, platform)) {
        return { provider: root.provider, root: root.raw, viaSymlink: true };
      }
    }
    const sysHit = matchMacSystemCloudRoot(cand.norm, platform, cand.viaSymlink);
    if (sysHit) return sysHit;
  }

  return null;
}

/**
 * Deterministic, collision-resistant, path-length-safe per-project key derived
 * from the canonical project path. Two different folders with the same basename
 * get distinct hashes; symlinks to the same folder share one key.
 */
export function computeRelocatedProjectKey(
  projectDir: string,
  platform: NodeJS.Platform = process.platform,
  realpathFn?: (p: string) => string,
): string {
  const pathApi = getPathApi(platform);
  const resolveReal = realpathFn ?? defaultRealpathForPlatform(platform);
  const canonical = resolveReal(projectDir);
  const normalized = normalizeCloudPath(canonical, platform);
  const rawBase = pathApi
    .basename(canonical)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const safeBase = !rawBase || rawBase === '.' || rawBase === '..' ? 'project' : rawBase;
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `${safeBase}-${hash}`;
}

function currentUserDirTag(): string {
  if (typeof process.getuid === 'function') {
    return String(process.getuid());
  }
  try {
    const name = os.userInfo().username.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 24);
    if (name && name !== '.' && name !== '..') return name;
  } catch {
    // Fall back to generic tag when userInfo is unavailable.
  }
  return 'user';
}

/**
 * Resolve a strictly local per-project stateDir for a cloud-synced projectDir.
 * Prefers <resolveStateRoot()>/browse-state/<projectKey>; fails safe to
 * <os.tmpdir()>/gstack-browse-state-<uid>/<projectKey> if the state root is
 * relative, inside projectDir, or itself cloud-synced (never loops).
 */
export function resolveRelocatedBrowseStateDir(
  projectDir: string,
  env: Record<string, string | undefined> = process.env,
  opts: RelocateStateOptions = {},
): string {
  const platform = opts.platform ?? process.platform;
  const pathApi = getPathApi(platform);
  const detectOpts: CloudSyncDetectOptions = {
    home: opts.home,
    env,
    platform,
    realpath: opts.realpath,
  };
  const projectKey = computeRelocatedProjectKey(projectDir, platform, opts.realpath);

  const candidateRoot = resolveStateRoot(env, platform);
  const isAbs = isAbsoluteForPlatform(candidateRoot, platform);
  if (isAbs) {
    const candidateDest = pathApi.join(candidateRoot, 'browse-state', projectKey);
    const stateRootCloud =
      detectCloudSyncDir(candidateRoot, detectOpts) ??
      detectCloudSyncDir(candidateDest, detectOpts);
    const insideProject = isPathInside(
      normalizeCloudPath(candidateRoot, platform),
      normalizeCloudPath(projectDir, platform),
      platform,
    );
    if (!stateRootCloud && !insideProject) {
      return candidateDest;
    }
  }

  const uidTag = currentUserDirTag();
  const tmpBases = [opts.tmpdir ?? os.tmpdir()];
  const sysFallbackTmp = platform === 'win32'
    ? pathApi.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'Temp')
    : '/tmp';
  if (!tmpBases.includes(sysFallbackTmp)) {
    tmpBases.push(sysFallbackTmp);
  }
  for (const tmpBase of tmpBases) {
    if (!tmpBase || !isAbsoluteForPlatform(tmpBase, platform)) continue;
    const tmpDest = pathApi.join(tmpBase, `gstack-browse-state-${uidTag}`, projectKey);
    if (!detectCloudSyncDir(tmpBase, detectOpts) && !detectCloudSyncDir(tmpDest, detectOpts)) {
      return tmpDest;
    }
  }

  throw new Error(
    'Cannot locate a non-cloud-synced local directory for browse state; set BROWSE_STATE_FILE to a local path.',
  );
}
