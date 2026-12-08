/**
 * review-built-cache — verdict cache storage, per-cache exclusive locking,
 * write-ahead quarantine recovery, PID-identity stale-lock reaping, and tamper
 * detection for deterministic built-artifact verification
 * (docs/ship-policy.md#review-built).
 *
 * Writers and offline readers serialize through an O_EXCL lockfile
 * (`.verify.lock`) outside `v1/` with race-free stale-lock reaping and
 * release (`.verify.lock.reap`), token+inode+directory-identity verification,
 * and write-ahead quarantine (`.quarantined`). Before a repo build starts, the
 * verifier writes `.quarantined` and lifts it only after the build exits, its
 * process group and stray children are dead, and lock+quarantine+cache integrity
 * all hold. Reaping a stale write/corrupt lock also quarantines the cache before
 * unlinking the lock. All quarantine and cleanup operations bind to the original
 * cache root's non-symlink `(dev, ino)` identity so a symlink swap can never
 * redirect permissions or deletion outside the cache.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const BUILT_CACHE_SCHEMA = 'gstack-built-cache/v1';
export const CACHE_LOCK_BUSY_MARKER = 'verdict cache is locked by an active verification';
const MAX_CACHE_FILE_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 900_000;
const LIVE_LOCAL_FALLBACK_STALE_MS = 3_600_000;
const LOCK_WRITE_GRACE_MS = 5_000;
const REAP_STALE_MS = 10_000;
const REAP_ACQUIRE_MS = 250;
const LOCK_POLL_MS = 25;
const DIR_META_KEY = '\0dir';
const QUARANTINE_FILE = '.quarantined';

export interface DirIdentity { dev: number; ino: number }
export interface BuildQuarantineGuard { ino: number; raw: string }

export interface CacheLockHandle {
  intact(): boolean;
  quarantine(reason: string): string | null;
  beginBuild(): { ok: true; guard: BuildQuarantineGuard } | { ok: false; error: string };
  endBuild(guard: BuildQuarantineGuard, clean: boolean, reason?: string): { ok: boolean; error?: string };
}

export interface CacheRecord {
  schema: typeof BUILT_CACHE_SCHEMA;
  key: string;
  artifact: string;
  artifact_blob_sha: string;
  artifact_sha256: string;
  inputs_tree_sha: string;
  manifest_blob_sha: string | null;
  policy_sha: string;
  runtime_version: string;
  verdict: 'verified';
  rebuilt_sha256: string;
  checked_at: number;
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export const builtCacheRoot = (stateRoot: string) => path.join(stateRoot, 'built-cache');

function cachePath(cacheRoot: string, key: string): string {
  return path.join(cacheRoot, 'v1', `${key}.json`);
}

function quarantinePath(cacheRoot: string): string {
  return path.join(cacheRoot, QUARANTINE_FILE);
}

/** Verify cacheRoot is a plain (non-symlink) directory matching expected (dev, ino) when bound. */
function isSameRootDir(cacheRoot: string, expected?: DirIdentity): boolean {
  try {
    const st = fs.lstatSync(cacheRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    if (expected && (st.dev !== expected.dev || st.ino !== expected.ino)) return false;
    return true;
  } catch { return false; }
}

/** Best-effort chmod 0700 bound to the original directory fd via O_NOFOLLOW + fstat + fchmod. */
function ensureRootWritable(cacheRoot: string, expected?: DirIdentity): boolean {
  if (!isSameRootDir(cacheRoot, expected)) return false;
  const noFollow = fs.constants.O_NOFOLLOW;
  if (typeof noFollow === 'number' && typeof fs.fchmodSync === 'function') {
    let fd = -1;
    try {
      fd = fs.openSync(cacheRoot, fs.constants.O_RDONLY | noFollow);
      const st = fs.fstatSync(fd);
      if (!st.isDirectory() || (expected && (st.dev !== expected.dev || st.ino !== expected.ino))) return false;
      try { fs.fchmodSync(fd, 0o700); } catch {}
      return true;
    } catch { return false; }
    finally { if (fd >= 0) try { fs.closeSync(fd); } catch {} }
  }
  try { fs.chmodSync(cacheRoot, 0o700); } catch {}
  return isSameRootDir(cacheRoot, expected);
}

/** True whenever the cache carries a quarantine marker (or its status cannot be proved absent). */
export function isCacheQuarantined(cacheRoot: string): boolean {
  try {
    fs.lstatSync(quarantinePath(cacheRoot));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/**
 * Mark a cache root quarantined. Bound to expectedRoot (dev, ino) so a symlink swap
 * on cacheRoot can never redirect chmod, marker writes, or deletion outside the cache.
 */
export function quarantineCache(cacheRoot: string, reason: string, expectedRoot?: DirIdentity): string | null {
  if (!expectedRoot) {
    try { fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 }); } catch {}
  }
  if (!ensureRootWritable(cacheRoot, expectedRoot)) {
    return 'verdict cache root changed or became a symlink; refused unsafe quarantine operation';
  }
  const qPath = quarantinePath(cacheRoot);
  const payload = JSON.stringify({ at: Date.now(), host: os.hostname(), pid: process.pid, nonce: randomBytes(8).toString('hex'), reason }) + '\n';
  let tmp = '';
  try {
    if (!isSameRootDir(cacheRoot, expectedRoot)) {
      return 'verdict cache root changed during quarantine';
    }
    try {
      const existing = fs.lstatSync(qPath);
      if (existing.isDirectory() && !existing.isSymbolicLink()) fs.rmSync(qPath, { recursive: true, force: true });
    } catch {}
    tmp = path.join(cacheRoot, `.tmp.q.${process.pid}.${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    if (!isSameRootDir(cacheRoot, expectedRoot)) {
      try { fs.unlinkSync(tmp); } catch {}
      return 'verdict cache root changed before quarantine commit';
    }
    fs.renameSync(tmp, qPath);
    tmp = '';
    return null;
  } catch (err) {
    if (tmp) try { fs.unlinkSync(tmp); } catch {}
    return err instanceof Error ? err.message.split('\n')[0] : String(err);
  }
}

function beginBuildQuarantine(cacheRoot: string, rootId: DirIdentity): { ok: true; guard: BuildQuarantineGuard } | { ok: false; error: string } {
  if (!isSameRootDir(cacheRoot, rootId)) return { ok: false, error: 'verdict cache root changed before build' };
  const qPath = quarantinePath(cacheRoot);
  const raw = JSON.stringify({ at: Date.now(), host: os.hostname(), pid: process.pid, nonce: randomBytes(8).toString('hex'), reason: 'build-in-progress' }) + '\n';
  let tmp = '';
  try {
    tmp = path.join(cacheRoot, `.tmp.q.${process.pid}.${randomBytes(6).toString('hex')}`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    let ino = 0;
    try {
      fs.writeSync(fd, raw);
      ino = fs.fstatSync(fd).ino;
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    if (!isSameRootDir(cacheRoot, rootId)) {
      try { fs.unlinkSync(tmp); } catch {}
      return { ok: false, error: 'verdict cache root changed before quarantine marker commit' };
    }
    fs.renameSync(tmp, qPath);
    tmp = '';
    return { ok: true, guard: { ino, raw } };
  } catch (err) {
    if (tmp) try { fs.unlinkSync(tmp); } catch {}
    return { ok: false, error: err instanceof Error ? err.message.split('\n')[0] : String(err) };
  }
}

function isBuildQuarantineIntact(cacheRoot: string, rootId: DirIdentity, guard: BuildQuarantineGuard): boolean {
  if (!isSameRootDir(cacheRoot, rootId)) return false;
  try {
    const qPath = quarantinePath(cacheRoot);
    const st = fs.lstatSync(qPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return false;
    if (guard.ino !== 0 && st.ino !== guard.ino) return false;
    return fs.readFileSync(qPath, 'utf8') === guard.raw;
  } catch { return false; }
}

function endBuildQuarantine(
  cacheRoot: string,
  rootId: DirIdentity,
  guard: BuildQuarantineGuard,
  clean: boolean,
  reason?: string,
): { ok: boolean; error?: string } {
  const intact = isBuildQuarantineIntact(cacheRoot, rootId, guard);
  if (clean && intact) {
    try {
      fs.unlinkSync(quarantinePath(cacheRoot));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message.split('\n')[0] : String(err) };
    }
  }
  const qErr = quarantineCache(cacheRoot, reason ?? (intact ? 'build tampered with verdict cache' : 'verdict cache quarantine marker modified during build'), rootId);
  return { ok: false, error: qErr ?? (!intact ? 'build command modified the verdict cache quarantine marker' : undefined) };
}

function chmodTreeWritable(target: string): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try { fs.chmodSync(target, 0o700); } catch {}
    let entries: string[] = [];
    try { entries = fs.readdirSync(target); } catch { return; }
    for (const name of entries) chmodTreeWritable(path.join(target, name));
  } else {
    try { fs.chmodSync(target, 0o600); } catch {}
  }
}

/** Called only while holding `.verify.lock` exclusively: wipes `v1/` safely (never following symlinks) and lifts `.quarantined`. */
function clearQuarantinedCache(cacheRoot: string, rootId: DirIdentity): string | null {
  if (!isCacheQuarantined(cacheRoot)) return null;
  if (!isSameRootDir(cacheRoot, rootId)) return `verdict cache root ${cacheRoot} changed; refused quarantine recovery`;
  const v1Dir = path.join(cacheRoot, 'v1');
  try {
    const v1St = fs.lstatSync(v1Dir);
    if (v1St.isSymbolicLink() || !v1St.isDirectory()) {
      fs.unlinkSync(v1Dir);
    } else {
      try { fs.rmSync(v1Dir, { recursive: true, force: true }); }
      catch {
        if (!isSameRootDir(cacheRoot, rootId)) return `verdict cache root ${cacheRoot} changed during recovery`;
        chmodTreeWritable(v1Dir);
        fs.rmSync(v1Dir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return `verdict cache at ${cacheRoot} is quarantined and v1/ could not be cleared`;
    }
  }
  try {
    fs.lstatSync(v1Dir);
    return `verdict cache at ${cacheRoot} is quarantined and v1/ could not be cleared`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return `verdict cache at ${cacheRoot} is quarantined and v1/ could not be verified clear`;
    }
  }
  if (!isSameRootDir(cacheRoot, rootId)) return `verdict cache root ${cacheRoot} changed before lifting quarantine`;
  const qPath = quarantinePath(cacheRoot);
  try {
    const st = fs.lstatSync(qPath);
    if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(qPath, { recursive: true, force: true });
    else fs.unlinkSync(qPath);
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    return `verdict cache at ${cacheRoot} could not clear quarantine marker: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`;
  }
}

export function readCache(
  cacheRoot: string,
  expect: Omit<CacheRecord, 'schema' | 'verdict' | 'rebuilt_sha256' | 'checked_at'>,
): CacheRecord | null {
  if (isCacheQuarantined(cacheRoot)) return null;
  const dir = path.join(cacheRoot, 'v1');
  try {
    const dirSt = fs.lstatSync(dir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return null;
  } catch { return null; }
  const file = cachePath(cacheRoot, expect.key);
  let raw: unknown;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_CACHE_FILE_BYTES) return null;
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const c = raw as Partial<CacheRecord>;
  if (
    c.schema !== BUILT_CACHE_SCHEMA ||
    c.key !== expect.key ||
    c.artifact !== expect.artifact ||
    c.artifact_blob_sha !== expect.artifact_blob_sha ||
    c.artifact_sha256 !== expect.artifact_sha256 ||
    c.inputs_tree_sha !== expect.inputs_tree_sha ||
    (c.manifest_blob_sha ?? null) !== expect.manifest_blob_sha ||
    c.policy_sha !== expect.policy_sha ||
    c.runtime_version !== expect.runtime_version ||
    c.verdict !== 'verified' ||
    c.rebuilt_sha256 !== expect.artifact_sha256
  ) return null;
  return c as CacheRecord;
}

export function writeCache(cacheRoot: string, record: CacheRecord): string | null {
  let tmp = '';
  try {
    const dir = path.join(cacheRoot, 'v1');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = fs.lstatSync(dir);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return `${dir} is not a plain directory`;
    const target = cachePath(cacheRoot, record.key);
    tmp = path.join(cacheRoot, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, target);
    tmp = '';
    return null;
  } catch (err) {
    if (tmp) try { fs.unlinkSync(tmp); } catch {}
    return err instanceof Error ? err.message.split('\n')[0] : String(err);
  }
}

export function snapshotCacheDir(cacheRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = path.join(cacheRoot, 'v1');
  let dirSt: fs.Stats;
  try { dirSt = fs.lstatSync(dir); } catch {
    out.set(DIR_META_KEY, 'absent');
    return out;
  }
  if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
    out.set(DIR_META_KEY, `other:${dirSt.mode}`);
    return out;
  }
  out.set(DIR_META_KEY, 'dir');
  try {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile()) {
          out.set(name, st.size > MAX_CACHE_FILE_BYTES ? `big:${st.size}` : `f:${st.size}:${sha256(fs.readFileSync(full))}`);
        } else {
          out.set(name, `o:${st.mode}`);
        }
      } catch { out.set(name, 'err'); }
    }
  } catch { out.set(DIR_META_KEY, 'unreadable'); }
  return out;
}

export function detectCacheTamper(cacheRoot: string, before: ReadonlyMap<string, string>): boolean {
  const after = snapshotCacheDir(cacheRoot);
  let tampered = after.size !== before.size || after.get(DIR_META_KEY) !== before.get(DIR_META_KEY);
  const dir = path.join(cacheRoot, 'v1');
  if (before.get(DIR_META_KEY) !== after.get(DIR_META_KEY) && (after.get(DIR_META_KEY) ?? '').startsWith('other:')) {
    try { fs.unlinkSync(dir); } catch {}
    return true;
  }
  for (const [name, sig] of after) {
    if (name === DIR_META_KEY) continue;
    if (!before.has(name) || before.get(name) !== sig) {
      tampered = true;
      try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch {}
    }
  }
  if (!tampered) {
    for (const name of before.keys()) if (!after.has(name)) tampered = true;
  }
  return tampered;
}

/** Read Linux (boot_id, /proc/<pid>/stat starttime) so recycled PIDs after crashes/reboots never look live. */
export function readLinuxProcIdentity(pid: number): { bootId: string; startTime: string } | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 2).split(' ');
    const state = fields[0];
    const startTime = fields[19];
    if (!bootId || !startTime || state === 'Z') return null;
    return { bootId, startTime };
  } catch { return null; }
}

/** Check whether pid is alive and owned by the current OS user (EPERM means another user reused the PID). */
function isOwnPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

function inspectStaleLock(lockPath: string, myToken: string): { stale: boolean; gone?: boolean; ino: number; raw: string; quarantineOnReap: boolean } {
  let st: fs.Stats;
  try { st = fs.lstatSync(lockPath); } catch (err) {
    return { stale: false, gone: (err as NodeJS.ErrnoException)?.code === 'ENOENT', ino: 0, raw: '', quarantineOnReap: false };
  }
  const ageMs = Date.now() - st.mtimeMs;
  if (st.isSymbolicLink() || !st.isFile()) return { stale: ageMs > LOCK_WRITE_GRACE_MS, ino: st.ino, raw: '', quarantineOnReap: true };
  let raw = '';
  try { if (st.size <= 4096) raw = fs.readFileSync(lockPath, 'utf8'); } catch (err) {
    return { stale: false, gone: (err as NodeJS.ErrnoException)?.code === 'ENOENT', ino: st.ino, raw: '', quarantineOnReap: false };
  }
  type LockPayload = { host?: unknown; pid?: unknown; nonce?: unknown; mode?: unknown; boot_id?: unknown; start_time?: unknown };
  let parsed: LockPayload | null = null;
  try { parsed = JSON.parse(raw) as LockPayload; } catch {}
  if (parsed && typeof parsed.host === 'string' && typeof parsed.pid === 'number' && typeof parsed.nonce === 'string') {
    const quarantineOnReap = parsed.mode !== 'read';
    if (parsed.host === os.hostname()) {
      if (!isOwnPidAlive(parsed.pid)) return { stale: true, ino: st.ino, raw, quarantineOnReap };
      if (parsed.pid === process.pid && raw.trim() !== myToken) return { stale: true, ino: st.ino, raw, quarantineOnReap };
      if (process.platform === 'linux' && typeof parsed.boot_id === 'string' && typeof parsed.start_time === 'string') {
        const cur = readLinuxProcIdentity(parsed.pid);
        const sameProc = !!cur && cur.bootId === parsed.boot_id && cur.startTime === parsed.start_time;
        return { stale: !sameProc, ino: st.ino, raw, quarantineOnReap };
      }
      return { stale: ageMs > LIVE_LOCAL_FALLBACK_STALE_MS, ino: st.ino, raw, quarantineOnReap };
    }
    return { stale: ageMs > LOCK_STALE_MS, ino: st.ino, raw, quarantineOnReap };
  }
  return { stale: ageMs > LOCK_WRITE_GRACE_MS, ino: st.ino, raw, quarantineOnReap: true };
}

function withReapMutex(reapPath: string, maxWaitMs: number, fn: () => boolean): boolean {
  const start = Date.now();
  let reapFd = -1;
  for (;;) {
    try { reapFd = fs.openSync(reapPath, 'wx', 0o600); break; }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      try { if (Date.now() - fs.lstatSync(reapPath).mtimeMs > REAP_STALE_MS) fs.unlinkSync(reapPath); } catch {}
      if (Date.now() - start >= maxWaitMs) return false;
      Bun.sleepSync(5);
    }
  }
  try { return fn(); }
  finally {
    try { fs.closeSync(reapFd); } catch {}
    try { fs.unlinkSync(reapPath); } catch {}
  }
}

function tryReapStaleLock(
  cacheRoot: string,
  rootId: DirIdentity,
  lockPath: string,
  reapPath: string,
  observedIno: number,
  observedRaw: string,
  quarantineOnReap: boolean,
): boolean {
  return withReapMutex(reapPath, 0, () => {
    try {
      if (!isSameRootDir(cacheRoot, rootId)) return false;
      const curSt = fs.lstatSync(lockPath);
      const curRaw = curSt.isFile() && !curSt.isSymbolicLink() && curSt.size <= 4096 ? fs.readFileSync(lockPath, 'utf8') : '';
      if (curRaw !== observedRaw || (observedIno !== 0 && curSt.ino !== observedIno)) return false;
      if (quarantineOnReap) {
        const qErr = quarantineCache(cacheRoot, 'stale write lock reaped after interrupted verification', rootId);
        if (qErr) return false;
      }
      if (curSt.isDirectory() && !curSt.isSymbolicLink()) fs.rmSync(lockPath, { recursive: true, force: true });
      else fs.unlinkSync(lockPath);
      return true;
    } catch { return false; }
  });
}

function releaseOwnedLock(cacheRoot: string, rootId: DirIdentity, lockPath: string, reapPath: string, lockIno: number, token: string): void {
  withReapMutex(reapPath, REAP_ACQUIRE_MS, () => {
    try {
      if (!isSameRootDir(cacheRoot, rootId)) return false;
      const curSt = fs.lstatSync(lockPath);
      if (curSt.isSymbolicLink() || !curSt.isFile() || curSt.size > 4096) return false;
      if (lockIno !== 0 && curSt.ino !== lockIno) return false;
      if (fs.readFileSync(lockPath, 'utf8').trim() !== token) return false;
      fs.unlinkSync(lockPath);
      return true;
    } catch { return false; }
  });
}

export function withCacheLock<T>(
  cacheRoot: string,
  waitMs: number,
  fn: (lock: CacheLockHandle) => T,
  opts?: { create?: boolean; recoverQuarantine?: boolean; mode?: 'read' | 'write' },
): { ok: true; value: T } | { ok: false; error: string } {
  let rootId: DirIdentity;
  try {
    if (opts?.create !== false) fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
    const rootSt = fs.lstatSync(cacheRoot);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) {
      return { ok: false, error: `verdict cache root ${cacheRoot} is not a plain directory` };
    }
    rootId = { dev: rootSt.dev, ino: rootSt.ino };
  } catch (err) {
    return { ok: false, error: `cannot prepare verdict cache ${cacheRoot}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` };
  }
  const lockPath = path.join(cacheRoot, '.verify.lock');
  const reapPath = path.join(cacheRoot, '.verify.lock.reap');
  const procId = readLinuxProcIdentity(process.pid);
  const token = JSON.stringify({
    host: os.hostname(),
    pid: process.pid,
    nonce: randomBytes(8).toString('hex'),
    mode: opts?.mode ?? 'write',
    ...(procId ? { boot_id: procId.bootId, start_time: procId.startTime } : {}),
  });
  const start = Date.now();
  let lockIno = 0;
  for (;;) {
    let fd = -1;
    try {
      if (!isSameRootDir(cacheRoot, rootId)) {
        return { ok: false, error: `verdict cache root ${cacheRoot} changed while acquiring lock` };
      }
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, token + '\n');
      lockIno = fs.fstatSync(fd).ino;
      fs.closeSync(fd);
      fd = -1;
      break;
    } catch (err) {
      if (fd >= 0) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lockPath); } catch {}
      }
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return { ok: false, error: `cannot lock verdict cache ${lockPath}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` };
      }
      const info = inspectStaleLock(lockPath, token);
      if (info.gone) continue;
      if (info.stale && tryReapStaleLock(cacheRoot, rootId, lockPath, reapPath, info.ino, info.raw, info.quarantineOnReap)) continue;
      if (Date.now() - start >= waitMs) {
        return { ok: false, error: `verdict cache lock at ${lockPath} stayed held for over ${waitMs}ms (if no gstack-built-verify process is running, remove ${lockPath} and rerun)` };
      }
      Bun.sleepSync(LOCK_POLL_MS);
    }
  }
  const handle: CacheLockHandle = {
    intact(): boolean {
      if (!isSameRootDir(cacheRoot, rootId)) return false;
      try {
        const st = fs.lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) return false;
        if (lockIno !== 0 && st.ino !== lockIno) return false;
        return fs.readFileSync(lockPath, 'utf8').trim() === token;
      } catch { return false; }
    },
    quarantine(reason: string): string | null {
      return quarantineCache(cacheRoot, reason, rootId);
    },
    beginBuild() {
      return beginBuildQuarantine(cacheRoot, rootId);
    },
    endBuild(guard: BuildQuarantineGuard, clean: boolean, reason?: string) {
      return endBuildQuarantine(cacheRoot, rootId, guard, clean, reason);
    },
  };
  try {
    if (opts?.recoverQuarantine) {
      const clearErr = clearQuarantinedCache(cacheRoot, rootId);
      if (clearErr) return { ok: false, error: clearErr };
    }
    return { ok: true, value: fn(handle) };
  } finally {
    releaseOwnedLock(cacheRoot, rootId, lockPath, reapPath, lockIno, token);
  }
}

/**
 * Offline transactional cache read: serializes with `.verify.lock` so no reader
 * can consume an unverified or tampered record written during an in-flight build.
 * Contention returns `ok: false, busy: true` so callers refuse/retry instead of
 * emitting a stale selection digest for a cache they never inspected.
 */
export function readCacheLocked(
  cacheRoot: string,
  expect: Omit<CacheRecord, 'schema' | 'verdict' | 'rebuilt_sha256' | 'checked_at'>,
  waitMs: number,
): { ok: true; record: CacheRecord | null; detail?: string } | { ok: false; busy: true; detail: string } {
  const quarantinedMsg = 'verdict cache is quarantined after lock loss or interrupted build; run gstack-built-verify --base <base> --allow-repo-commands to recover';
  if (isCacheQuarantined(cacheRoot)) return { ok: true, record: null, detail: quarantinedMsg };
  try {
    const dirSt = fs.lstatSync(path.join(cacheRoot, 'v1'));
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return { ok: true, record: null };
  } catch { return { ok: true, record: null }; }
  const locked = withCacheLock(cacheRoot, waitMs, (lock) => {
    if (isCacheQuarantined(cacheRoot)) return { record: null as CacheRecord | null, quarantined: true };
    const rec = readCache(cacheRoot, expect);
    return { record: lock.intact() ? rec : null, quarantined: false };
  }, { create: false, recoverQuarantine: false, mode: 'read' });
  if (!locked.ok) return { ok: false, busy: true, detail: `${CACHE_LOCK_BUSY_MARKER} (${locked.error}); retry once verification completes` };
  if (locked.value.quarantined) return { ok: true, record: null, detail: quarantinedMsg };
  return { ok: true, record: locked.value.record };
}
