/**
 * pregate/isolation-scratch — temp-directory traversal checks and regen scratch
 * worktree ownership prep/restore for opt-in Linux test isolation.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot } from '../state-root';
import type { IsolationConfig } from './isolation';

/** True when every ancestor directory up to / grants other-execute (o+x). */
export function isTraversableByOther(dir: string): boolean {
  try {
    let cur = fs.realpathSync(dir);
    for (;;) {
      const st = fs.statSync(cur);
      if ((st.mode & 0o001) === 0) return false;
      const parent = path.dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
  } catch {
    return false;
  }
}

/** True when a file and every ancestor directory can be traversed, read, and executed by uid 65534. */
export function isExecutableByOther(filePath: string): boolean {
  try {
    const real = fs.realpathSync(filePath);
    const st = fs.statSync(real);
    if (!st.isFile() || (st.mode & 0o005) !== 0o005) return false;
    return isTraversableByOther(path.dirname(real));
  } catch {
    return false;
  }
}

/** Return a tmp parent traversable by uid 65534 (falls back to /tmp if host $TMPDIR is 0700). */
export function isolatedTmpParent(): string {
  const candidate = os.tmpdir();
  return isTraversableByOther(candidate) ? candidate : '/tmp';
}

function allowedTmpRoots(): Set<string> {
  const roots = new Set<string>();
  try { roots.add(fs.realpathSync(os.tmpdir())); } catch {}
  try { roots.add(fs.realpathSync('/tmp')); } catch {}
  return roots;
}

/** True when dir is a non-symlink directory directly under os.tmpdir() or /tmp with the given prefix. */
export function isSafeTmpChild(dir: string, prefix: string): boolean {
  if (!path.isAbsolute(dir) || dir.includes('..')) return false;
  try {
    const allowed = allowedTmpRoots();
    const parentReal = fs.realpathSync(path.dirname(dir));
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
 * owned by the host.
 */
export function prepareIsolatedScratchDir(
  dir: string,
  config: IsolationConfig,
): { origDotGit: Buffer | null } {
  if (!isSafeRegenDir(dir)) {
    throw new Error(`refusing to chown non-regen directory: ${dir}`);
  }
  const dotGitPath = path.join(dir, '.git');
  const dotGitStat = fs.existsSync(dotGitPath) ? fs.lstatSync(dotGitPath) : null;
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
  const topCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, `${config.uid}:${config.gid}`, '--', dir], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (topCh.status !== 0) throw new Error(`chown regen scratch failed: ${(topCh.stderr ?? '').trim()}`);
  if (targets.length > 1) {
    const childCh = spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${config.uid}:${config.gid}`, '--', ...targets.slice(1)], {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    if (childCh.status !== 0) throw new Error(`chown regen scratch children failed: ${(childCh.stderr ?? '').trim()}`);
  }
  return { origDotGit };
}

/**
 * Restore host uid:gid ownership on a temporary regen scratch worktree and
 * verify the scratch directory and .git were not tampered with. Fails closed
 * (dotGitTampered: true) on symlink swap, unsafe path, or failed chown.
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
  let dotGitTampered = false;
  if (opts.origDotGit !== null) {
    const dotGitPath = path.join(dir, '.git');
    try {
      const st = fs.lstatSync(dotGitPath);
      if (st.isSymbolicLink() || !st.isFile() || !fs.readFileSync(dotGitPath).equals(opts.origDotGit)) {
        dotGitTampered = true;
      }
    } catch {
      dotGitTampered = true;
    }
    if (dotGitTampered) {
      // Remove any tampered .git (including 0000 directories) via sudo rm -rf before restoring.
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

export const DEFAULT_SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function blockedPathPrefixes(hostEnv: NodeJS.ProcessEnv): string[] {
  const out = [resolveStateRoot(hostEnv)];
  if (hostEnv.HOME) out.push(path.join(hostEnv.HOME, '.capy'));
  return out.filter(Boolean);
}

export function isBlockedPath(p: string, prefixes: readonly string[]): boolean {
  const norm = path.posix.normalize(p);
  return prefixes.some(pref => norm === pref || norm.startsWith(`${pref}/`));
}

export function findFirstExecutable(name: string, rawPath: string | undefined): string | null {
  for (const dir of (rawPath ?? '').split(':').filter(e => e.startsWith('/'))) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) { fs.accessSync(full, fs.constants.X_OK); return full; }
    } catch { /* next */ }
  }
  return null;
}

export function sanitizePath(rawPath: string | undefined, hostEnv: NodeJS.ProcessEnv, sandboxBin?: string): string {
  const entries = (rawPath ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const prefixes = blockedPathPrefixes(hostEnv);
  const filtered: string[] = [];
  const seen = new Set<string>();
  if (sandboxBin) { seen.add(sandboxBin); filtered.push(sandboxBin); }
  for (const dir of entries) {
    const norm = path.posix.normalize(dir);
    if (seen.has(norm) || isBlockedPath(norm, prefixes)) continue;
    seen.add(norm);
    filtered.push(norm);
  }
  return filtered.length ? filtered.join(':') : DEFAULT_SAFE_PATH;
}

/** Effective env reflecting what an isolated uid-65534 child can resolve (including staged pinned bun). */
export function isolatedProbeEnv(hostEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const entries = (hostEnv.PATH ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const prefixes = blockedPathPrefixes(hostEnv);
  const pinnedBun = findFirstExecutable('bun', hostEnv.PATH);
  const pinnedBunDir = pinnedBun ? path.posix.normalize(path.dirname(pinnedBun)) : null;
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const dir of entries) {
    const norm = path.posix.normalize(dir);
    if (seen.has(norm)) continue;
    if (norm === pinnedBunDir) { seen.add(norm); kept.push(norm); continue; }
    if (isBlockedPath(norm, prefixes) || !isTraversableByOther(norm)) continue;
    seen.add(norm);
    kept.push(norm);
  }
  return { ...hostEnv, PATH: kept.length ? kept.join(':') : DEFAULT_SAFE_PATH };
}

/** Stage a read-only 0555 copy of a pinned bun binary when it lives under a blocked/untraversable dir. */
export function stagePinnedBun(binDir: string, hostEnv?: NodeJS.ProcessEnv): boolean {
  if (!hostEnv?.PATH) return false;
  const bunPath = findFirstExecutable('bun', hostEnv.PATH);
  if (!bunPath) return false;
  const prefixes = blockedPathPrefixes(hostEnv);
  if (!isBlockedPath(bunPath, prefixes) && isExecutableByOther(bunPath)) return false;
  try {
    const realBun = fs.realpathSync(bunPath);
    fs.mkdirSync(binDir, { mode: 0o755 });
    const dest = path.join(binDir, 'bun');
    fs.copyFileSync(realBun, dest);
    fs.chmodSync(dest, 0o555);
    return true;
  } catch {
    return false;
  }
}
