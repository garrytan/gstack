/**
 * pregate/isolation-scratch — temp-directory traversal checks, bun-shim
 * resolution, shared read-only bun staging, mount-namespace bind discovery,
 * and regen scratch worktree ownership prep/restore for opt-in Linux test isolation.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot } from '../state-root';
import type { IsolationConfig } from './isolation';

export const DEFAULT_SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const MAX_SYMLINK_DEPTH = 40;
const MAX_PIN_FILE_BYTES = 64 * 1024;
const BUN_SHIM_MARKER = '# gstack-bun-shim';
const SEMVER_DIR_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;

/** Normalize a POSIX path and strip any trailing slash (preserving "/"). */
export function normalizePosixPath(p: string): string {
  const norm = path.posix.normalize(p);
  return norm.length > 1 && norm.endsWith('/') ? norm.replace(/\/+$/, '') : norm;
}

/** Return deduplicated normalized logical + realpath variants of an existing or logical path. */
export function canonicalPathVariants(p: string): string[] {
  if (!p) return [];
  const out = new Set<string>();
  out.add(normalizePosixPath(p));
  try { out.add(normalizePosixPath(fs.realpathSync(p))); } catch { /* nonexistent or inaccessible */ }
  return [...out];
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

/** Return /tmp on Linux (matching MOUNT_PREAMBLE /tmp tmpfs and /tmp/ bind prefix) or a traversable tmpdir elsewhere. */
export function isolatedTmpParent(): string {
  if (process.platform === 'linux') return '/tmp';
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
 * True ONLY when dir is a non-symlink regen scratch worktree nested directly
 * under a host-owned, non-group/world-writable gstack-regen-* parent
 * (<tmp>/gstack-regen-XXXX/<child>). Un-nested <tmp>/gstack-regen-XXXX is
 * refused so uid 65534 can never rename the target inside sticky /tmp.
 */
export function isSafeRegenDir(dir: string): boolean {
  if (!path.isAbsolute(dir) || dir.includes('..')) return false;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const parent = path.dirname(dir);
    if (!isSafeTmpChild(parent, 'gstack-regen-')) return false;
    const parentSt = fs.lstatSync(parent);
    const myUid = process.getuid ? process.getuid() : parentSt.uid;
    if (parentSt.uid !== myUid || (parentSt.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Prepare a temporary regen scratch worktree so uid 65534 can read inputs and
 * write generated outputs while keeping .git and the outer gstack-regen-*
 * parent host-owned. Chowns children BEFORE chowning dir so uid 65534 has zero
 * TOCTOU window to swap entries before recursive chown.
 */
export function prepareIsolatedScratchDir(
  dir: string,
  config: IsolationConfig,
): { origDotGit: Buffer | null } {
  if (!isSafeRegenDir(dir)) {
    throw new Error(`refusing to chown non-regen directory: ${dir}`);
  }
  const dirSt = fs.lstatSync(dir);
  const myUid = process.getuid ? process.getuid() : dirSt.uid;
  if (dirSt.uid !== myUid) {
    throw new Error(`refusing to prepare regen scratch not owned by host uid ${myUid}: ${dir}`);
  }
  const dotGitPath = path.join(dir, '.git');
  const dotGitStat = (() => { try { return fs.lstatSync(dotGitPath); } catch { return null; } })();
  if (dotGitStat && (dotGitStat.isSymbolicLink() || !dotGitStat.isFile())) {
    throw new Error(`refusing to isolate regen scratch with non-file .git: ${dotGitPath}`);
  }
  const origDotGit = dotGitStat ? fs.readFileSync(dotGitPath) : null;
  fs.chmodSync(dir, 0o755);
  const children: string[] = [];
  for (const entry of fs.readdirSync(dir)) {
    if (entry === '.git') continue;
    const full = path.join(dir, entry);
    if (fs.lstatSync(full).isSymbolicLink()) continue;
    children.push(full);
  }
  let touchedChildren = false;
  try {
    if (children.length > 0) {
      touchedChildren = true;
      const childCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${config.uid}:${config.gid}`, '--', ...children], {
        encoding: 'utf8',
        timeout: 30_000,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      if (childCh.status !== 0) throw new Error(`chown regen scratch children failed: ${(childCh.stderr ?? '').trim()}`);
    }
    const topCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-h', `${config.uid}:${config.gid}`, '--', dir], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (topCh.status !== 0) throw new Error(`chown regen scratch failed: ${(topCh.stderr ?? '').trim()}`);
  } catch (e) {
    if (touchedChildren) restoreHostScratchDir(dir, config, { origDotGit });
    throw e;
  }
  return { origDotGit };
}

/**
 * Restore host uid:gid ownership AND owner u+rwX permissions (without following
 * any symlinks at any depth via find ! -type l) on a temporary regen scratch
 * worktree, then verify .git was not tampered with.
 */
export function restoreHostScratchDir(
  dir: string,
  config: IsolationConfig,
  opts: { origDotGit: Buffer | null },
): { dotGitTampered: boolean } {
  if (!isSafeRegenDir(dir)) return { dotGitTampered: true };
  const hostUid = process.getuid ? process.getuid() : 0;
  const hostGid = process.getgid ? process.getgid() : 0;
  const topCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-h', `${hostUid}:${hostGid}`, '--', dir], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (topCh.status !== 0) return { dotGitTampered: true };
  const ch = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${hostUid}:${hostGid}`, '--', dir], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (ch.status !== 0) return { dotGitTampered: true };
  const chm = spawnSync(config.bins.sudo, ['-n', '--', config.bins.find, '--', dir, '!', '-type', 'l', '-exec', config.bins.chmod, 'u+rwX', '--', '{}', '+'], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (chm.status !== 0) return { dotGitTampered: true };
  let dotGitTampered = hasNestedDotGit(dir);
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

function hasNestedDotGit(rootDir: string): boolean {
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries: string[];
    try { entries = fs.readdirSync(cur.dir); } catch { return true; }
    for (const name of entries) {
      if (name === '.git') {
        if (cur.depth > 0) return true;
        continue;
      }
      const full = path.join(cur.dir, name);
      let st: fs.Stats;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isDirectory() && !st.isSymbolicLink()) stack.push({ dir: full, depth: cur.depth + 1 });
    }
  }
  return false;
}

export function blockedPathPrefixes(hostEnv: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const v of canonicalPathVariants(resolveStateRoot(hostEnv))) out.add(v);
  if (hostEnv.HOME) {
    for (const v of canonicalPathVariants(path.join(hostEnv.HOME, '.capy'))) out.add(v);
  }
  return [...out];
}

export function isBlockedPath(p: string, prefixes: readonly string[]): boolean {
  const norm = normalizePosixPath(p);
  return prefixes.some(rawPref => {
    const pref = normalizePosixPath(rawPref);
    return norm === pref || norm.startsWith(`${pref}/`);
  });
}

export function isBlockedPathOrReal(p: string, prefixes: readonly string[]): boolean {
  if (isBlockedPath(p, prefixes)) return true;
  try {
    return isBlockedPath(fs.realpathSync(p), prefixes);
  } catch {
    return false;
  }
}

/** Walk up from cwd to locate the enclosing git repository root (canonicalized), or empty string if none. */
export function findProjectRoot(cwd?: string): string {
  if (!cwd || !fs.existsSync(cwd)) return '';
  try {
    let cur = normalizePosixPath(fs.realpathSync(cwd));
    while (cur) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      if (cur === '/') break;
      cur = path.posix.dirname(cur);
    }
  } catch { /* ignore */ }
  return '';
}

function repoExclusionRoots(cwd?: string): string[] {
  const out = new Set<string>();
  const proj = findProjectRoot(cwd);
  if (proj) {
    for (const v of canonicalPathVariants(proj)) out.add(v);
    if (cwd) for (const v of canonicalPathVariants(cwd)) out.add(v);
  }
  return [...out];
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
  if (!ver || !SEMVER_DIR_RE.test(ver)) return null;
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

function readBoundedRegularFile(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_PIN_FILE_BYTES) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readProjectBunPin(projectRoot: string): string | null {
  const bvText = readBoundedRegularFile(path.join(projectRoot, '.bun-version'));
  if (bvText !== null) {
    const pin = bvText.split('\n')[0]?.replace(/[\s\rv]/g, '') ?? '';
    if (SEMVER_DIR_RE.test(pin)) return pin;
  }
  const pkgText = readBoundedRegularFile(path.join(projectRoot, 'package.json'));
  if (pkgText !== null) {
    try {
      const pkg = JSON.parse(pkgText) as { packageManager?: unknown; engines?: { bun?: unknown } };
      const pm = typeof pkg.packageManager === 'string' ? /^bun@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager.trim())?.[1] : null;
      if (pm) return pm;
      const eng = typeof pkg.engines?.bun === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(pkg.engines.bun.trim())?.[1] : null;
      if (eng) return eng;
    } catch { /* unreadable pin */ }
  }
  return null;
}

/**
 * Strict 4-entry allowlist for staging a private (non-world-executable or
 * blocked-prefix) bun binary into a world-readable read-only sandbox bind mount.
 * Prevents a repo-supplied symlink from exfiltrating arbitrary 0700 host files.
 */
export function isAllowedPrivateBun(real: string, hostEnv: NodeJS.ProcessEnv, cwd?: string): boolean {
  if (!real || path.basename(real) !== 'bun') return false;
  let realCanon: string;
  try {
    const st = fs.lstatSync(real);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    fs.accessSync(real, fs.constants.X_OK);
    if (isGstackBunShim(real)) return false;
    realCanon = normalizePosixPath(fs.realpathSync(real));
  } catch {
    return false;
  }
  const excluded = repoExclusionRoots(cwd);
  if (excluded.length && isBlockedPath(realCanon, excluded)) return false;
  if (cwd) {
    for (const cv of canonicalPathVariants(cwd)) {
      if (isBlockedPath(realCanon, [cv])) return false;
    }
  }
  for (const sr of canonicalPathVariants(resolveStateRoot(hostEnv))) {
    const storePrefix = normalizePosixPath(path.join(sr, 'runtimes', 'bun'));
    if (realCanon.startsWith(`${storePrefix}/`)) {
      const rest = realCanon.slice(storePrefix.length + 1).split('/');
      if (rest.length === 2 && SEMVER_DIR_RE.test(rest[0]!) && rest[1] === 'bun') return true;
    }
  }
  const singletons: string[] = [];
  if (hostEnv.BUN_INSTALL) singletons.push(path.join(hostEnv.BUN_INSTALL, 'bin', 'bun'));
  if (hostEnv.HOME) singletons.push(path.join(hostEnv.HOME, '.bun', 'bin', 'bun'));
  if (path.basename(process.execPath) === 'bun' && !isGstackBunShim(process.execPath)) singletons.push(process.execPath);
  for (const cand of singletons) {
    try {
      const candReal = normalizePosixPath(fs.realpathSync(cand));
      if (candReal === realCanon && (!excluded.length || !isBlockedPath(cand, excluded))) return true;
    } catch { /* ignore */ }
  }
  return false;
}

/**
 * Pure static resolution of a gstack-bun-shim (zero subprocess execution).
 * Resolves projectRoot first, rejects any shim inside projectRoot/cwd, and
 * canonicalizes stateRoot/store/verdicts paths.
 */
function resolveGstackShimStatic(
  shimPath: string,
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
): string | null {
  let shimReal: string;
  try { shimReal = normalizePosixPath(fs.realpathSync(shimPath)); } catch { return null; }
  const projectRoot = findProjectRoot(cwd);
  const rejectRoots = [...new Set([
    ...(projectRoot ? canonicalPathVariants(projectRoot) : []),
    ...(cwd ? canonicalPathVariants(cwd) : []),
  ])];
  if (rejectRoots.length && (isBlockedPath(shimPath, rejectRoots) || isBlockedPath(shimReal, rejectRoots))) return null;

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

  const stateRoots = canonicalPathVariants(resolveStateRoot(hostEnv));
  const expectedStores = [...new Set(stateRoots.flatMap(sr => canonicalPathVariants(path.join(sr, 'runtimes', 'bun'))))];
  const expectedVerdicts = [...new Set(stateRoots.flatMap(sr => canonicalPathVariants(path.join(sr, 'install-verdicts'))))];
  const storeVariants = canonicalPathVariants(store);
  const verdictVariants = canonicalPathVariants(verdicts);
  if (!storeVariants.some(sv => expectedStores.includes(sv))) return null;
  if (!verdictVariants.some(vv => isBlockedPath(vv, expectedVerdicts))) return null;

  const checkoutVariants = checkout ? canonicalPathVariants(checkout) : [];
  const key = !projectRoot || checkoutVariants.includes(projectRoot) ? 'none' : projectRoot;
  const keyHash = createHash('sha256').update(key).digest('hex');
  try {
    const recText = readBoundedRegularFile(path.join(verdicts, `${keyHash}.json`));
    if (recText !== null) {
      const parsed = JSON.parse(recText) as { bun_path?: unknown };
      if (typeof parsed.bun_path === 'string' && path.basename(parsed.bun_path) === 'bun') {
        const real = isNonShimExecFile(parsed.bun_path);
        const prefixes = blockedPathPrefixes(hostEnv);
        if (real && ((!isBlockedPathOrReal(real, prefixes) && isExecutableByOther(real)) || isAllowedPrivateBun(real, hostEnv, cwd))) {
          return real;
        }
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
 * Resolve the real non-shim bun binary corresponding to explicitBun or
 * hostEnv.PATH without executing any repository- or PATH-controlled binary on
 * the host. Skips candidates inside a git project root.
 */
export function resolveRealBun(
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
  explicitBun?: string,
): { found: string; real: string; wasShim: boolean } | null {
  const excluded = repoExclusionRoots(cwd);
  const skipRepo = (p: string) => excluded.length > 0 && isBlockedPathOrReal(p, excluded);

  if (explicitBun && path.isAbsolute(explicitBun) && path.basename(explicitBun) === 'bun') {
    if (!skipRepo(explicitBun)) {
      if (!isGstackBunShim(explicitBun)) {
        const real = isNonShimExecFile(explicitBun);
        if (real && !skipRepo(real)) return { found: explicitBun, real, wasShim: false };
      } else {
        const staticReal = resolveGstackShimStatic(explicitBun, hostEnv, cwd);
        if (staticReal) return { found: explicitBun, real: staticReal, wasShim: true };
      }
    }
  }

  const found = findFirstExecutable('bun', hostEnv.PATH, { skip: skipRepo });
  if (!found) return null;
  if (!isGstackBunShim(found)) {
    try {
      const real = fs.realpathSync(found);
      if (skipRepo(real)) return null;
      return { found, real, wasShim: false };
    } catch { return null; }
  }
  const staticReal = resolveGstackShimStatic(found, hostEnv, cwd);
  if (staticReal) return { found, real: staticReal, wasShim: true };
  const next = findFirstExecutable('bun', hostEnv.PATH, { skip: p => isGstackBunShim(p) || skipRepo(p) });
  if (next) {
    try {
      const real = fs.realpathSync(next);
      if (!skipRepo(real)) return { found, real, wasShim: true };
    } catch {}
  }
  if (path.basename(process.execPath) === 'bun' && !isGstackBunShim(process.execPath)) {
    try { return { found, real: fs.realpathSync(process.execPath), wasShim: true }; } catch {}
  }
  return null;
}

/**
 * True when `bin` will resolve and execute inside an isolated uid-65534
 * sandbox for `hostEnv`. Checks o+rx traversal and blocked prefixes on both
 * bare PATH commands and relative/absolute paths (never host X_OK alone).
 */
export function isIsolatedBinaryAvailable(
  bin: string,
  hostEnv: NodeJS.ProcessEnv,
  cwd?: string,
): boolean {
  if (!bin) return false;
  const prefixes = blockedPathPrefixes(hostEnv);
  if (bin === 'bun') {
    const r = resolveRealBun(hostEnv, cwd);
    if (!r) return false;
    return (!isBlockedPathOrReal(r.real, prefixes) && isExecutableByOther(r.real)) || isAllowedPrivateBun(r.real, hostEnv, cwd);
  }
  if (bin.includes('/')) {
    const resolved = path.isAbsolute(bin) ? bin : path.resolve(cwd ?? process.cwd(), bin);
    if (path.basename(resolved) === 'bun' && fs.existsSync(resolved)) {
      if (isGstackBunShim(resolved)) {
        const staticReal = resolveGstackShimStatic(resolved, hostEnv, cwd);
        if (!staticReal) return false;
        return (!isBlockedPathOrReal(staticReal, prefixes) && isExecutableByOther(staticReal)) || isAllowedPrivateBun(staticReal, hostEnv, cwd);
      }
      let real: string;
      try { real = fs.realpathSync(resolved); } catch { return false; }
      return (!isBlockedPathOrReal(resolved, prefixes) && !isBlockedPathOrReal(real, prefixes) && isExecutableByOther(resolved)) || isAllowedPrivateBun(real, hostEnv, cwd);
    }
    return !isBlockedPathOrReal(resolved, prefixes) && isExecutableByOther(resolved);
  }
  const probePath = isolatedProbeEnv(hostEnv).PATH ?? '';
  for (const rawDir of probePath.split(':').filter(e => e.startsWith('/'))) {
    const full = path.join(normalizePosixPath(rawDir), bin);
    if (!isBlockedPathOrReal(full, prefixes) && isExecutableByOther(full)) return true;
  }
  return false;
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
    if (seen.has(norm) || isBlockedPathOrReal(norm, prefixes)) continue;
    seen.add(norm);
    filtered.push(norm);
  }
  return filtered.length ? filtered.join(':') : DEFAULT_SAFE_PATH;
}

/**
 * Effective env reflecting ONLY directories an isolated uid-65534 child can
 * actually traverse and resolve (excludes blocked prefixes and 0700/0750 dirs).
 */
export function isolatedProbeEnv(hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = (hostEnv.PATH ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const prefixes = blockedPathPrefixes(hostEnv);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const dir of entries) {
    const norm = normalizePosixPath(dir);
    if (seen.has(norm) || isBlockedPathOrReal(norm, prefixes) || !isTraversableByOther(norm)) continue;
    seen.add(norm);
    kept.push(norm);
  }
  const out: NodeJS.ProcessEnv = { PATH: kept.length ? kept.join(':') : DEFAULT_SAFE_PATH };
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE', 'TERM'] as const) {
    if (hostEnv[key]) out[key] = hostEnv[key];
  }
  return out;
}

function resolveStageableBun(
  hostEnv?: NodeJS.ProcessEnv,
  cwd?: string,
  explicitBun?: string,
): { real: string; copyNeeded: boolean } | null {
  if (!hostEnv) return null;
  if (!explicitBun && !hostEnv.PATH) return null;
  const prefixes = blockedPathPrefixes(hostEnv);
  const excluded = repoExclusionRoots(cwd);
  const first = explicitBun ?? findFirstExecutable('bun', hostEnv.PATH, { skip: p => excluded.length > 0 && isBlockedPathOrReal(p, excluded) });
  if (!first) return null;
  const resolved = resolveRealBun(hostEnv, cwd, explicitBun);
  if (!resolved) {
    if (isGstackBunShim(first)) {
      throw new Error(`cannot resolve real non-shim bun binary behind ${first}`);
    }
    return null;
  }
  const directlyUsable = !resolved.wasShim && !isBlockedPathOrReal(resolved.found, prefixes) && isExecutableByOther(resolved.found);
  if (directlyUsable) return null;
  if (!isBlockedPathOrReal(resolved.real, prefixes) && isExecutableByOther(resolved.real)) {
    return { real: resolved.real, copyNeeded: false };
  }
  if (!isAllowedPrivateBun(resolved.real, hostEnv, cwd)) {
    throw new Error(`refusing to stage bun from non-allowlisted private host path: ${resolved.real}`);
  }
  return { real: resolved.real, copyNeeded: true };
}

/**
 * Stage the real non-shim bun binary in binDir when host bun is either a
 * gstack-bun-shim or lives under an allowlisted private directory.
 */
export function stagePinnedBun(binDir: string, hostEnv?: NodeJS.ProcessEnv, cwd?: string, explicitBun?: string): boolean {
  const plan = resolveStageableBun(hostEnv, cwd, explicitBun);
  if (!plan) return false;
  fs.mkdirSync(binDir, { mode: 0o755 });
  fs.chmodSync(binDir, 0o755);
  const dest = path.join(binDir, 'bun');
  if (!plan.copyNeeded) {
    fs.symlinkSync(plan.real, dest);
  } else {
    fs.copyFileSync(plan.real, dest);
    fs.chmodSync(dest, 0o555);
  }
  return true;
}

/**
 * Atomically populate/reuse a host-owned read-only bun stage directory under
 * /tmp/gstack-bun-stage-<uid>/<key>/bun (mode 0555) so PID 1 can bind-mount it
 * read-only into /tmp/.gstack-sb/bin without recopying ~103 MB per sandbox.
 */
export function stageSharedBunDir(hostEnv?: NodeJS.ProcessEnv, cwd?: string, explicitBun?: string): string | null {
  const plan = resolveStageableBun(hostEnv, cwd, explicitBun);
  if (!plan) return null;
  const st = fs.statSync(plan.real);
  const key = createHash('sha256')
    .update(`${plan.copyNeeded ? 'copy' : 'link'}\0${plan.real}\0${st.size}\0${st.mtimeMs}`)
    .digest('hex')
    .slice(0, 24);
  const uid = process.getuid ? process.getuid() : 0;
  const ensureHostOwnedDir = (dirPath: string) => {
    try { fs.mkdirSync(dirPath, { mode: 0o755 }); } catch (e: any) { if (e?.code !== 'EEXIST') throw e; }
    const dirSt = fs.lstatSync(dirPath);
    if (!dirSt.isDirectory() || dirSt.isSymbolicLink() || dirSt.uid !== uid) {
      throw new Error(`refusing to use untrusted bun stage directory: ${dirPath}`);
    }
    fs.chmodSync(dirPath, 0o755);
  };
  const baseDir = path.join(isolatedTmpParent(), `gstack-bun-stage-${uid}`);
  const slotDir = path.join(baseDir, key);
  const dest = path.join(slotDir, 'bun');
  ensureHostOwnedDir(baseDir);
  ensureHostOwnedDir(slotDir);
  try {
    const destSt = fs.lstatSync(dest);
    const validType = plan.copyNeeded ? (destSt.isFile() && !destSt.isSymbolicLink()) : destSt.isSymbolicLink();
    if (destSt.uid !== uid || !validType) {
      throw new Error(`refusing to reuse untrusted staged bun entry: ${dest}`);
    }
    return slotDir;
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e;
  }
  const tmpDest = path.join(slotDir, `.bun.${process.pid}.${randomBytes(4).toString('hex')}`);
  try {
    if (!plan.copyNeeded) {
      fs.symlinkSync(plan.real, tmpDest);
    } else {
      fs.copyFileSync(plan.real, tmpDest);
      fs.chmodSync(tmpDest, 0o555);
    }
    fs.renameSync(tmpDest, dest);
  } catch (e) {
    try { fs.rmSync(tmpDest, { force: true }); } catch {}
    if (!fs.existsSync(dest)) throw e;
  }
  return slotDir;
}

