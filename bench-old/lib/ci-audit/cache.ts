import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { slugFromEnvironment } from '../bin-context';
import { atomicWriteSync } from '../fs-atomic';
import { assertNoUserSymlinks, ensurePrivateDirectory, readRegularFileBounded } from '../safe-report-root';
import { resolveStateRoot } from '../state-root';

const DEFAULT_CACHE_TTL_DAYS = 30;
export const MAX_CACHE_FILE_BYTES = 16 * 1024 * 1024;
const V2_KEY_PREFIX = 'jobs:v2:';
const V2_FILE_EXT = '.v2.json.gz';
const V1_FILE_EXT = '.json';

function isV2Key(key: string): boolean {
  return key.startsWith(V2_KEY_PREFIX);
}

function resolveCacheRoot(repoRoot: string, explicitStateRoot?: string): string {
  const stateRoot = explicitStateRoot ?? resolveStateRoot();
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const safeStateRoot = assertNoUserSymlinks(stateRoot);
  const slug = slugFromEnvironment(safeStateRoot, repoRoot) || 'unknown';
  const projectsDir = path.join(safeStateRoot, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
  const slugDir = path.join(projectsDir, slug);
  fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
  const ciAuditDir = ensurePrivateDirectory(slugDir, 'ci-audit');
  return ensurePrivateDirectory(ciAuditDir, 'cache');
}

function repoCacheSlug(repo: string): string {
  return repo.toLowerCase().replace(/[^a-z0-9._-]+/g, '__');
}

export interface CachePruneResult {
  cacheRoot: string;
  removedFiles: number;
  freedBytes: number;
  remainingFiles: number;
  remainingBytes: number;
}

/** Owner/repo-keyed bounded private disk cache (0700 dirs, 0600 files, 30d TTL, LRU cap). */
export class HistoryDiskCache {
  readonly cacheRoot: string;
  private readonly ttlMs: number;
  private readonly maxBytes: number;

  constructor(opts: { repoRoot: string; stateRoot?: string; ttlDays?: number; maxMb?: number }) {
    this.cacheRoot = resolveCacheRoot(opts.repoRoot, opts.stateRoot);
    this.ttlMs = (opts.ttlDays ?? DEFAULT_CACHE_TTL_DAYS) * 86_400_000;
    this.maxBytes = Math.max(1, opts.maxMb ?? 100) * 1024 * 1024;
  }

  private entryFileName(key: string): string {
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
    return `${hash}${isV2Key(key) ? V2_FILE_EXT : V1_FILE_EXT}`;
  }

  private entryPathReadOnly(repo: string, key: string): string {
    return path.join(this.cacheRoot, repoCacheSlug(repo), this.entryFileName(key));
  }

  private entryPath(repo: string, key: string): string {
    const dir = ensurePrivateDirectory(this.cacheRoot, repoCacheSlug(repo));
    return path.join(dir, this.entryFileName(key));
  }

  /** Fast stat-only freshness check for planning without reading/parsing JSON or mutating files. */
  has(repo: string, key: string, nowMs = Date.now()): boolean {
    try {
      const stat = fs.lstatSync(this.entryPathReadOnly(repo, key));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_FILE_BYTES) return false;
      return nowMs - stat.mtimeMs <= this.ttlMs;
    } catch {
      return false;
    }
  }

  get<T>(repo: string, key: string, nowMs = Date.now()): T | null {
    try {
      const file = this.entryPath(repo, key);
      if (!fs.existsSync(file)) return null;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      if (nowMs - stat.mtimeMs > this.ttlMs) {
        fs.rmSync(file, { force: true });
        return null;
      }
      const read = readRegularFileBounded(file, MAX_CACHE_FILE_BYTES);
      if (read.oversize) return null;
      const rawJson = file.endsWith(V2_FILE_EXT)
        ? zlib.gunzipSync(read.data, { maxOutputLength: MAX_CACHE_FILE_BYTES }).toString('utf8')
        : read.data.toString('utf8');
      const parsed = JSON.parse(rawJson) as { stored_at?: number; payload?: T };
      if (typeof parsed.stored_at === 'number' && nowMs - parsed.stored_at > this.ttlMs) {
        fs.rmSync(file, { force: true });
        return null;
      }
      return parsed.payload ?? null;
    } catch {
      return null;
    }
  }

  set<T>(repo: string, key: string, payload: T, nowMs = Date.now()): void {
    try {
      const file = this.entryPath(repo, key);
      const body = JSON.stringify({ stored_at: nowMs, key, payload });
      if (Buffer.byteLength(body, 'utf8') > MAX_CACHE_FILE_BYTES) return;
      const out = isV2Key(key) ? zlib.gzipSync(Buffer.from(body, 'utf8')) : body;
      atomicWriteSync(file, out, { mode: 0o600 });
    } catch {
      // Non-fatal: live data is already in memory
    }
  }

  prune(opts: { maxAgeDays?: number; maxMb?: number; all?: boolean; nowMs?: number } = {}): Omit<CachePruneResult, 'cacheRoot'> {
    const nowMs = opts.nowMs ?? Date.now();
    const ttlMs = (opts.maxAgeDays ?? DEFAULT_CACHE_TTL_DAYS) * 86_400_000;
    const maxBytes = opts.all ? 0 : Math.max(0, (opts.maxMb ?? (this.maxBytes / (1024 * 1024))) * 1024 * 1024);
    const files: Array<{ file: string; mtimeMs: number; size: number; isV2: boolean }> = [];

    if (fs.existsSync(this.cacheRoot)) {
      for (const sub of fs.readdirSync(this.cacheRoot, { withFileTypes: true })) {
        if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
        const subPath = path.join(this.cacheRoot, sub.name);
        for (const entry of fs.readdirSync(subPath, { withFileTypes: true })) {
          const isV2 = entry.name.endsWith(V2_FILE_EXT);
          const isV1 = !isV2 && entry.name.endsWith(V1_FILE_EXT);
          if (!entry.isFile() || entry.isSymbolicLink() || (!isV2 && !isV1)) continue;
          const full = path.join(subPath, entry.name);
          try {
            const st = fs.lstatSync(full);
            files.push({ file: full, mtimeMs: st.mtimeMs, size: st.size, isV2 });
          } catch {}
        }
      }
    }

    let removedFiles = 0;
    let freedBytes = 0;
    const kept: Array<{ file: string; mtimeMs: number; size: number; isV2: boolean }> = [];

    for (const f of files) {
      if (opts.all || nowMs - f.mtimeMs > ttlMs) {
        try { fs.rmSync(f.file, { force: true }); removedFiles++; freedBytes += f.size; } catch {}
      } else {
        kept.push(f);
      }
    }

    // Evict legacy v1 entries before compressed v2 entries when enforcing maxMb.
    kept.sort((a, b) => Number(a.isV2) - Number(b.isV2) || a.mtimeMs - b.mtimeMs);
    let totalBytes = kept.reduce((s, f) => s + f.size, 0);
    while (kept.length > 0 && totalBytes > maxBytes) {
      const oldest = kept.shift()!;
      try { fs.rmSync(oldest.file, { force: true }); removedFiles++; freedBytes += oldest.size; } catch {}
      totalBytes -= oldest.size;
    }

    return { removedFiles, freedBytes, remainingFiles: kept.length, remainingBytes: totalBytes };
  }
}

export function pruneHistoryCache(opts: {
  repoRoot: string;
  stateRoot?: string;
  maxAgeDays?: number;
  maxMb?: number;
  all?: boolean;
}): CachePruneResult {
  const cache = new HistoryDiskCache({ repoRoot: opts.repoRoot, stateRoot: opts.stateRoot, maxMb: opts.maxMb });
  return { cacheRoot: cache.cacheRoot, ...cache.prune(opts) };
}
