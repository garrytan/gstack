/**
 * pregate/isolation-scratch — temp-directory traversal checks, bun-shim
 * resolution, and regen scratch worktree ownership prep/restore for opt-in
 * Linux test isolation.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot } from '../state-root';
import type { IsolationConfig } from './isolation';

export const DEFAULT_SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const MAX_SYMLINK_DEPTH = 40;
const BUN_SHIM_MARKER = '# gstack-bun-shim';

/** Normalize a POSIX path and strip any trailing slash (preserving "/"). */
export function normalizePosixPath(p: string): string {
  const norm = path.posix.normalize(p);
  return norm.length > 1 && norm.endsWith('/') ? norm.replace(/\/+$/, '') : norm;
}

/**
 * Walk every unresolved logical ancestor and symlink target step-by-step,
 * matching Linux kernel path_lookup other-execute (o+x) checks. When
 * requireExecFile is true, the final target must be a regular file with o+rx.
 */
function checkOtherAccess(inputPath: string, requireExecFile: boolean, depth = 0): boolean {
  if (depth > MAX_SYMLINK_DEPTH) return false;
  const abs = normalizePosixPath(path.resolve(inputPath));
  try {
    const rootSt = fs.lstatSync('/');
    if (!rootSt.isDirectory() || (rootSt.mode & 0o001) === 0) return false;
  } catch {
    return false;
  }
  const parts = abs.split('/').filter(Boolean);
  let cur = '/';
  for (let i = 0; i < parts.length; i++) {
    const isLast = i === parts.length - 1;
    const next = cur === '/' ? `/${parts[i]}` : `${cur}/${parts[i]}`;
    let st: fs.Stats;
    try { st = fs.lstatSync(next); } catch { return false; }
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = fs.readlinkSync(next); } catch { return false; }
      const resolved = path.isAbsolute(target) ? target : path.resolve(cur, target);
      const remaining = parts.slice(i + 1);
      const nextPath = remaining.length ? path.join(resolved, ...remaining) : resolved;
      return checkOtherAccess(nextPath, requireExecFile, depth + 1);
    }
    if (isLast && requireExecFile) {
      return st.isFile() && (st.mode & 0o005) === 0o005;
    }
    if (!st.isDirectory() || (st.mode & 0o001) === 0) return false;
    cur = next;
  }
  return !requireExecFile;
}

/** True when every logical and symlink-resolved ancestor directory up to / grants o+x. */
export function isTraversableByOther(dir: string): boolean {
  return checkOtherAccess(dir, false);
}

/** True when a file and every logical/symlink-resolved ancestor can be traversed, read, and executed by uid 65534. */
export function isExecutableByOther(filePath: string): boolean {
  return checkOtherAccess(filePath, true);
}

/** Return a tmp parent traversable by uid 65534 (falls back to /tmp if host $TMPDIR is 0700). */
export function isolatedTmpParent(): string {
  const candidate = os.tmpdir();
  return isTraversableByOther(candidate) ? candidate : '/tmp';
}

function allowedTmpRoots(): Set<string> {
  const roots = new Set<string>();
  try { roots.add(normalizePosixPath(fs.realpathSync(os.tmpdir()))); } catch {}
  try { roots.add(normalizePosixPath(fs.realpathSync('/tmp'))); } catch {}
  return roots;
}

/** True when dir is a non-symlink directory directly under os.tmpdir() or /tmp with the given prefix. */
export function isSafeTmpChild(dir: string, prefix: string): boolean {
  if (!path.isAbsolute(dir) || dir.includes('..')) return false;
  try {
    const allowed = allowedTmpRoots();
    const parentReal = normalizePosixPath(fs.realpathSync(path.dirname(dir)));
    if (!allowed.has(parentReal)) return false;
    if (!path.basename(dir).startsWith(prefix)) return false;
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * True when dir is a non-symlink regen scratch worktree either nested under a
 * host-owned gstack-regen-* parent (<tmp>/gstack-regen-XXXX/work) or directly
 * named <tmp>/gstack-regen-XXXX.
 */
export function isSafeRegenDir(dir: string): boolean {
  if (!path.isAbsolute(dir) || dir.includes('..')) return false;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (isSafeTmpChild(dir, 'gstack-regen-')) return true;
    const parent = path.dirname(dir);
    return isSafeTmpChild(parent, 'gstack-regen-');
  } catch {
    return false;
  }
}

/**
 * Prepare a temporary regen scratch worktree so uid 65534 can read inputs and
 * write generated outputs while keeping .git (and any host-owned outer parent)
 * owned by the host. Rolls back to host ownership on any partial chown error.
 */
export function prepareIsolatedScratchDir(
  dir: string,
  config: IsolationConfig,
): { origDotGit: Buffer | null } {
  if (!isSafeRegenDir(dir)) {
    throw new Error(`refusing to chown non-regen directory: ${dir}`);
  }
  const dotGitPath = path.join(dir, '.git');
  const dotGitStat = (() => { try { return fs.lstatSync(dotGitPath); } catch { return null; } })();
  if (dotGitStat && (dotGitStat.isSymbolicLink() || !dotGitStat.isFile())) {
    throw new Error(`refusing to isolate regen scratch with non-file .git: ${dotGitPath}`);
  }
  const origDotGit = dotGitStat ? fs.readFileSync(dotGitPath) : null;
  fs.chmodSync(dir, 0o755);
  const targets = [dir];
  for (const entry of fs.readdirSync(dir)) {
    if (entry === '.git') continue;
    const full = path.join(dir, entry);
    if (fs.lstatSync(full).isSymbolicLink()) continue;
    targets.push(full);
  }
  let topOwned = false;
  try {
    const topCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, `${config.uid}:${config.gid}`, '--', dir], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (topCh.status !== 0) throw new Error(`chown regen scratch failed: ${(topCh.stderr ?? '').trim()}`);
    topOwned = true;
    if (targets.length > 1) {
      const childCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${config.uid}:${config.gid}`, '--', ...targets.slice(1)], {
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      if (childCh.status !== 0) throw new Error(`chown regen scratch children failed: ${(childCh.stderr ?? '').trim()}`);
    }
  } catch (e) {
    if (topOwned) restoreHostScratchDir(dir, config, { origDotGit });
    throw e;
  }
  return { origDotGit };
}

/**
 * Restore host uid:gid ownership AND owner u+rwX permissions on a temporary
 * regen scratch worktree, then verify the scratch directory and .git were not
 * tampered with. Fails closed (dotGitTampered: true) on symlink swap, unsafe
 * path, or failed chown/chmod.
 */
export function restoreHostScratchDir(
  dir: string,
  config: IsolationConfig,
  opts: { origDotGit: Buffer | null },
): { dotGitTampered: boolean } {
  if (!isSafeRegenDir(dir)) return { dotGitTampered: true };
  const hostUid = process.getuid ? process.getuid() : 0;
  const hostGid = process.getgid ? process.getgid() : 0;
  const ch = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${hostUid}:${hostGid}`, '--', dir], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (ch.status !== 0) return { dotGitTampered: true };
  // Restore owner read/write/traverse permissions without following symlinks so
  // chmod 0000 inside the sandbox cannot cause EACCES during host git/cleanup.
  const chm = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chmod, '-R', 'u+rwX', '--', dir], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (chm.status !== 0) return { dotGitTampered: true };
  let dotGitTampered = false;
  if (opts.origDotGit !== null) {
    const dotGitPath = path.join(dir, '.git');
    try {
      const st = fs.lstatSync(dotGitPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size !== opts.origDotGit.length || !fs.readFileSync(dotGitPath).equals(opts.origDotGit)) {
        dotGitTampered = true;
      }
    } catch {
      dotGitTampered = true;
    }
    if (dotGitTampered) {
      spawnSync(config.bins.sudo, ['-n', '--', config.bins.rm, '-rf', '--', dotGitPath], {
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      try { fs.writeFileSync(dotGitPath, opts.origDotGit); } catch { /* best-effort restore */ }
    }
  }
  return { dotGitTampered };
}

export function blockedPathPrefixes(hostEnv: NodeJS.ProcessEnv): string[] {
  const out = [resolveStateRoot(hostEnv)];
  if (hostEnv.HOME) out.push(path.join(hostEnv.HOME, '.capy'));
  return out.filter(Boolean).map(normalizePosixPath);
}

export function isBlockedPath(p: string, prefixes: readonly string[]): boolean {
  const norm = normalizePosixPath(p);
  return prefixes.some(rawPref => {
    const pref = normalizePosixPath(rawPref);
    return norm === pref || norm.startsWith(`${pref}/`);
  });
}

/** True when filePath is a gstack-owned bun wrapper script (# gstack-bun-shim). */
export function isGstackBunShim(filePath: string): boolean {
  let fd: number | undefined;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString('utf8').includes(BUN_SHIM_MARKER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

export function findFirstExecutable(
  name: string,
  rawPath: string | undefined,
  opts: { skip?: (full: string) => boolean } = {},
): string | null {
  for (const rawDir of (rawPath ?? '').split(':').filter(e => e.startsWith('/'))) {
    const dir = normalizePosixPath(rawDir);
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) {
        fs.accessSync(full, fs.constants.X_OK);
        if (opts.skip?.(full)) continue;
        return full;
      }
    } catch { /* next */ }
  }
  return null;
}

function isNonShimExecFile(p: string): string | null {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    fs.accessSync(p, fs.constants.X_OK);
    if (isGstackBunShim(p)) return null;
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function unquoteShellSingle(raw: string): string {
  return raw.replace(/'\\''/g, "'");
}

function readShimVar(text: string, name: string): string | null {
  const m = new RegExp(`^${name}='((?:[^'\\n]|'\\\\'')*)'`, 'm').exec(text);
  return m ? unquoteShellSingle(m[1]!) : null;
}

function resolveStoreBun(store: string, ver: string | null): string | null {
  if (!ver || !/^\d+\.\d+\.\d+$/.test(ver)) return null;
  const candidate = path.join(store, ver, 'bun');
  try {
    const st = fs.lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    fs.accessSync(candidate, fs.constants.X_OK);
    if (isGstackBunShim(candidate)) return null;
    const real = fs.realpathSync(candidate);
    const storeReal = normalizePosixPath(fs.realpathSync(store));
    if (!isBlockedPath(real, [storeReal])) return null;
    return real;
  } catch {
    return null;
  }
}

function readProjectBunPin(projectRoot: string): string | null {
  try {
    const bv = path.join(projectRoot, '.bun-version');
    if (fs.existsSync(bv)) {
      const pin = fs.readFileSync(bv, 'utf8').split('\n')[0]?.replace(/[\s\rv]/g, '') ?? '';
      if (/^\d+\.\d+\.\d+$/.test(pin)) return pin;
    }
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { packageManager?: unknown; engines?: { bun?: unknown } };
      const pm = typeof pkg.packageManager === 'string' ? /^bun@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager.trim())?.[1] : null;
      if (pm) return pm;
      const eng = typeof pkg.engines?.bun === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(pkg.engines.bun.trim())?.[1] : null;
      if (eng) return eng;
    }
  } catch { /* unreadable pin */ }
  return null;
}

/**
 * Pure static resolution of a gstack-bun-shim (zero subprocess execution).
 * Only accepts shim metadata pointing inside host resolveStateRoot() and never
 * parses shims living inside the repository working directory.
 */
function resolveGstackShimStatic(
  shimPath: string,
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
): string | null {
  let shimReal: string;
  try { shimReal = normalizePosixPath(fs.realpathSync(shimPath)); } catch { return null; }
  if (cwd) {
    try {
      const cwdReal = normalizePosixPath(fs.realpathSync(cwd));
      if (isBlockedPath(shimReal, [cwdReal])) return null;
    } catch { /* ignore */ }
  }
  let head = '';
  let fd: number | undefined;
  try {
    fd = fs.openSync(shimReal, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    head = buf.subarray(0, n).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
  const store = readShimVar(head, 'store');
  const verdicts = readShimVar(head, 'verdicts');
  const checkout = readShimVar(head, 'checkout');
  const defVer = readShimVar(head, 'default');
  if (!store || !verdicts) return null;

  const stateRoot = normalizePosixPath(resolveStateRoot(hostEnv));
  const expectedStore = normalizePosixPath(path.join(stateRoot, 'runtimes', 'bun'));
  const expectedVerdicts = normalizePosixPath(path.join(stateRoot, 'install-verdicts'));
  if (normalizePosixPath(store) !== expectedStore || !isBlockedPath(verdicts, [expectedVerdicts])) return null;

  let projectRoot = '';
  if (cwd && fs.existsSync(cwd)) {
    try {
      let cur = normalizePosixPath(fs.realpathSync(cwd));
      while (cur) {
        if (fs.existsSync(path.join(cur, '.git'))) { projectRoot = cur; break; }
        if (cur === '/') break;
        cur = path.posix.dirname(cur);
      }
    } catch { /* ignore */ }
  }
  const key = !projectRoot || (checkout && projectRoot === normalizePosixPath(checkout)) ? 'none' : projectRoot;
  const keyHash = createHash('sha256').update(key).digest('hex');
  try {
    const recPath = path.join(verdicts, `${keyHash}.json`);
    if (fs.existsSync(recPath)) {
      const parsed = JSON.parse(fs.readFileSync(recPath, 'utf8')) as { bun_path?: unknown };
      if (typeof parsed.bun_path === 'string' && path.basename(parsed.bun_path) === 'bun') {
        const real = isNonShimExecFile(parsed.bun_path);
        const prefixes = blockedPathPrefixes(hostEnv);
        if (real && (!isBlockedPath(real, prefixes) || isBlockedPath(real, [expectedStore]))) return real;
      }
    }
  } catch { /* fall through */ }

  if (projectRoot && key !== 'none') {
    const pinned = resolveStoreBun(store, readProjectBunPin(projectRoot));
    if (pinned) return pinned;
  }
  const defBun = resolveStoreBun(store, defVer);
  if (defBun) return defBun;
  if (hostEnv.BUN_INSTALL) {
    const bi = isNonShimExecFile(path.join(hostEnv.BUN_INSTALL, 'bin', 'bun'));
    if (bi) return bi;
  }
  if (hostEnv.HOME) {
    const hb = isNonShimExecFile(path.join(hostEnv.HOME, '.bun', 'bin', 'bun'));
    if (hb) return hb;
  }
  return null;
}

/**
 * Resolve the real non-shim bun binary corresponding to hostEnv.PATH without
 * executing any repository- or PATH-controlled binary on the host.
 */
export function resolveRealBun(
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
): { found: string; real: string; wasShim: boolean } | null {
  const found = findFirstExecutable('bun', hostEnv.PATH);
  if (!found) return null;
  if (!isGstackBunShim(found)) {
    try { return { found, real: fs.realpathSync(found), wasShim: false }; } catch { return null; }
  }
  const staticReal = resolveGstackShimStatic(found, hostEnv, cwd);
  if (staticReal) return { found, real: staticReal, wasShim: true };
  const next = findFirstExecutable('bun', hostEnv.PATH, { skip: isGstackBunShim });
  if (next) {
    try { return { found, real: fs.realpathSync(next), wasShim: true }; } catch {}
  }
  if (path.basename(process.execPath) === 'bun' && !isGstackBunShim(process.execPath)) {
    try { return { found, real: fs.realpathSync(process.execPath), wasShim: true }; } catch {}
  }
  return null;
}

/**
 * True when `bin` will resolve inside an isolated uid-65534 sandbox for `hostEnv`:
 * either it is reachable via `isolatedProbeEnv(hostEnv).PATH`, or it is `bun`
 * and `resolveRealBun(hostEnv, cwd)` succeeds (staged into `sandbox/bin/bun`).
 */
export function isIsolatedBinaryAvailable(
  bin: string,
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
): boolean {
  if (!bin) return false;
  if (bin === 'bun' || (path.isAbsolute(bin) && path.basename(bin) === 'bun' && fs.existsSync(bin))) {
    return !!resolveRealBun(hostEnv, cwd);
  }
  if (path.isAbsolute(bin)) {
    return !isBlockedPath(bin, blockedPathPrefixes(hostEnv)) && isExecutableByOther(bin);
  }
  return !!findFirstExecutable(bin, isolatedProbeEnv(hostEnv).PATH);
}

export function sanitizePath(rawPath: string | undefined, hostEnv: NodeJS.ProcessEnv, sandboxBin?: string): string {
  const entries = (rawPath ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const prefixes = blockedPathPrefixes(hostEnv);
  const filtered: string[] = [];
  const seen = new Set<string>();
  if (sandboxBin) {
    const normSb = normalizePosixPath(sandboxBin);
    seen.add(normSb);
    filtered.push(normSb);
  }
  for (const dir of entries) {
    const norm = normalizePosixPath(dir);
    if (seen.has(norm) || isBlockedPath(norm, prefixes)) continue;
    seen.add(norm);
    filtered.push(norm);
  }
  return filtered.length ? filtered.join(':') : DEFAULT_SAFE_PATH;
}

/**
 * Effective env reflecting ONLY directories an isolated uid-65534 child can
 * actually traverse and resolve (excludes blocked prefixes and 0700/0750 dirs).
 * Pinned bun resolution uses resolveRealBun() directly so unreachable sibling
 * binaries (node, python3) in private dirs are never exposed to probes.
 */
export function isolatedProbeEnv(hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = (hostEnv.PATH ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const prefixes = blockedPathPrefixes(hostEnv);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const dir of entries) {
    const norm = normalizePosixPath(dir);
    if (seen.has(norm) || isBlockedPath(norm, prefixes) || !isTraversableByOther(norm)) continue;
    seen.add(norm);
    kept.push(norm);
  }
  const out: NodeJS.ProcessEnv = { PATH: kept.length ? kept.join(':') : DEFAULT_SAFE_PATH };
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TERM'] as const) {
    if (hostEnv[key]) out[key] = hostEnv[key];
  }
  return out;
}

/**
 * Stage the real non-shim bun binary in sandbox/bin when host bun is either a
 * gstack-bun-shim or lives under a blocked/untraversable directory. Explicitly
 * sets 0755 on binDir (defeating restrictive umask) and throws on staging error
 * so callers fail closed rather than silently falling back.
 */
export function stagePinnedBun(binDir: string, hostEnv?: NodeJS.ProcessEnv, cwd?: string): boolean {
  if (!hostEnv?.PATH) return false;
  const first = findFirstExecutable('bun', hostEnv.PATH);
  if (!first) return false;
  const resolved = resolveRealBun(hostEnv, cwd);
  if (!resolved) {
    if (isGstackBunShim(first)) {
      throw new Error(`cannot resolve real non-shim bun binary behind ${first}`);
    }
    return false;
  }
  const prefixes = blockedPathPrefixes(hostEnv);
  const directlyUsable = !resolved.wasShim && !isBlockedPath(resolved.found, prefixes) && isExecutableByOther(resolved.found);
  if (directlyUsable) return false;

  fs.mkdirSync(binDir, { mode: 0o755 });
  fs.chmodSync(binDir, 0o755);
  const dest = path.join(binDir, 'bun');
  if (!isBlockedPath(resolved.real, prefixes) && isExecutableByOther(resolved.real)) {
    fs.symlinkSync(resolved.real, dest);
  } else {
    const allowedBlockedStore = normalizePosixPath(path.join(resolveStateRoot(hostEnv), 'runtimes', 'bun'));
    if (isBlockedPath(resolved.real, prefixes) && (!isBlockedPath(resolved.real, [allowedBlockedStore]) || path.basename(resolved.real) !== 'bun')) {
      throw new Error(`refusing to stage bun from blocked host path outside runtime store: ${resolved.real}`);
    }
    fs.copyFileSync(resolved.real, dest);
    fs.chmodSync(dest, 0o555);
  }
  return true;
}
