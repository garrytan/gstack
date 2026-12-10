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
 * resolveStateRoot()/browse-state/<slug>-<hash>. If the state root itself is
 * cloud-synced, relative, or inside the project, it fails closed instead of
 * writing secrets into shared temp directories.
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
  if ((platform === 'win32') === (process.platform === 'win32')) {
    return safeRealpath;
  }
  return (p: string) => p;
}

/** Normalize a path for cloud-sync root comparison. */
export function normalizeCloudPath(inputPath: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = getPathApi(platform);
  let normalized = pathApi.normalize(inputPath);
  if (platform === 'win32') {
    normalized = normalized.replace(/\\/g, '/').normalize('NFC');
  } else if (platform === 'darwin') {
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

/**
 * Lossless canonical key input for hashing a project directory.
 * Preserves exact POSIX path identity (case, Unicode bytes, literal backslashes);
 * applies separator/case folding only on win32 where the OS path model is
 * case- and separator-insensitive.
 */
function canonicalHashInput(canonicalPath: string, platform: NodeJS.Platform): string {
  const pathApi = getPathApi(platform);
  let normalized = pathApi.normalize(canonicalPath);
  if (platform === 'win32') {
    normalized = normalized.replace(/\\/g, '/').normalize('NFC').toLowerCase();
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    if (platform === 'win32' && /^[a-z]:\/$/.test(normalized)) break;
    normalized = normalized.slice(0, -1);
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
  const hashInput = canonicalHashInput(canonical, platform);
  const baseSource = platform === 'win32' ? hashInput : canonical;
  const rawBase = pathApi
    .basename(baseSource)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const safeBase = !rawBase || rawBase === '.' || rawBase === '..' ? 'project' : rawBase;
  const hash = crypto.createHash('sha256').update(hashInput).digest('hex').slice(0, 12);
  return `${safeBase}-${hash}`;
}

/**
 * Resolve a strictly local per-project stateDir under <resolveStateRoot()>/browse-state/<key>.
 * Fails closed with an actionable error if the state root (or final destination)
 * is relative, inside projectDir, or itself cloud-synced — never writes daemon
 * tokens or browser profiles into shared temp directories.
 */
export function resolveRelocatedBrowseStateDir(
  projectDir: string,
  env: Record<string, string | undefined> = process.env,
  opts: CloudSyncDetectOptions = {},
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

  if (isAbsoluteForPlatform(candidateRoot, platform)) {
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

  throw new Error(
    `Cannot store browse state safely: "${projectDir}" is inside a cloud-synced folder, ` +
    `and the gstack state root "${candidateRoot}" is also cloud-synced, relative, or inside the project. ` +
    `Set GSTACK_STATE_ROOT or BROWSE_STATE_FILE to a local non-cloud-synced directory.`,
  );
}
