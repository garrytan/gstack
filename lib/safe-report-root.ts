/**
 * safe-report-root — shared root, symlink, ownership and git-exclude guards for
 * report and receipt tools (lib/qa-evidence.ts, lib/e2e-receipt.ts).
 *
 * Every path written or read beneath a report root must live on a real
 * directory owned by the current user with zero symlinks along its ancestor
 * chain and regular single-link files (nlink === 1), preventing symlink escape
 * and hardlink tampering. Temporary repo roots live under .gstack/tmp/ which
 * is pinned into .git/info/exclude and verified ignored via git check-ignore.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from './spawn-sync';

export class SafeReportRootError extends Error {}

function isWindows(): boolean {
  return process.platform === 'win32';
}

/** Validate an existing report/run directory: real path, directory, owned by uid, no symlinks in ancestor chain. */
export function assertSafeReportRoot(value: string): string {
  const root = path.resolve(value);
  if (
    !value
    || value.includes('\0')
    || value.split(/[\\/]/).includes('..')
    || root === path.parse(root).root
    || fs.realpathSync(root) !== root
    || !fs.lstatSync(root).isDirectory()
    || (process.getuid && fs.lstatSync(root).uid !== process.getuid())
  ) {
    throw new SafeReportRootError('Invalid report root');
  }
  let current = root;
  while (current !== path.parse(current).root) {
    if (fs.lstatSync(current).isSymbolicLink()) throw new SafeReportRootError('Linked report root');
    current = path.dirname(current);
  }
  return root;
}

/** Validate a relative path inside a validated report root: no escape, no symlinks, no hardlinked files, same uid. */
export function assertOwnedPath(root: string, value: string): string {
  const target = path.resolve(root, value);
  if (
    !value
    || value.includes('\0')
    || value.split(/[\\/]/).includes('..')
    || !target.startsWith(root + path.sep)
  ) {
    throw new SafeReportRootError('Source must be inside the report root');
  }
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)))) {
      throw new SafeReportRootError('Linked or nonregular evidence path');
    }
    if (stat && process.getuid && stat.uid !== process.getuid()) {
      throw new SafeReportRootError('Evidence path has a different owner');
    }
  }
  return target;
}

/** Open and read a regular single-link file under root without following symlinks. */
export function readOwnedRegularFile(root: string, relPath: string): Buffer {
  const target = assertOwnedPath(root, relPath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(target, flags);
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev) {
      throw new SafeReportRootError('Changed evidence source');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readFdBounded(fd: number, maxBytes: number): { oversize: true; bytes: number } | { oversize: false; data: Buffer } {
  const stat = fs.fstatSync(fd);
  if (stat.size > maxBytes) return { oversize: true, bytes: stat.size };
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1024, maxBytes + 1)));
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) return { oversize: true, bytes: total };
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return { oversize: false, data: Buffer.concat(chunks, total) };
}

/** Reject user-controlled symlinks along an output path (allowing macOS /tmp and /var system links for ancestors only). */
export function assertNoUserSymlinks(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.split(/[\\/]/).includes('..')) {
    throw new SafeReportRootError('Invalid report root');
  }
  const resolved = path.resolve(rawPath);
  const rootDir = path.parse(resolved).root;
  if (resolved === rootDir) throw new SafeReportRootError('Invalid report root');
  let cur = resolved;
  while (cur !== rootDir) {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) {
      const allowDarwinSys = process.platform === 'darwin' && cur !== resolved && (cur === '/tmp' || cur === '/var');
      if (!allowDarwinSys) throw new SafeReportRootError('Linked report root');
    }
    cur = path.dirname(cur);
  }
  return resolved;
}

/** Open and read a regular file up to maxBytes without loading oversize files into memory. */
export function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
): { oversize: true; bytes: number } | { oversize: false; data: Buffer } {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new SafeReportRootError(`Not a regular file: ${filePath}`);
    return readFdBounded(fd, maxBytes);
  } finally {
    fs.closeSync(fd);
  }
}

/** Open and read a regular single-link file under root up to maxBytes without following symlinks. */
export function readOwnedRegularFileBounded(
  root: string,
  relPath: string,
  maxBytes: number,
): { oversize: true; bytes: number } | { oversize: false; data: Buffer } {
  const target = assertOwnedPath(root, relPath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(target, flags);
  try {
    const stat = fs.fstatSync(fd);
    const current = fs.lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== current.ino || stat.dev !== current.dev) {
      throw new SafeReportRootError('Changed evidence source');
    }
    return readFdBounded(fd, maxBytes);
  } finally {
    fs.closeSync(fd);
  }
}

/** Create or validate a private 0o700 subdirectory inside root. */
export function ensurePrivateDirectory(root: string, relPath: string, exclusive = false): string {
  const target = assertOwnedPath(root, relPath);
  try {
    fs.mkdirSync(target, { mode: 0o700 });
  } catch (error) {
    if (exclusive || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || (!isWindows() && (stat.mode & 0o777) !== 0o700)) {
    throw new SafeReportRootError('Evidence directory must be private');
  }
  return target;
}

/** Ensure <repo>/.gstack/tmp/<subdir> exists, is non-symlinked, 0o700, and git-ignored via .git/info/exclude. */
export function ensureGitExcludedTmpSubdir(
  subdir: string,
  cwd: string = process.cwd(),
): { repoRoot: string; parent: string } {
  if (!subdir || subdir.includes('\0') || /[\\/]/.test(subdir) || subdir === '.' || subdir === '..') {
    throw new SafeReportRootError('Invalid git-excluded subdirectory name');
  }
  const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 5000, env: gitEnv });
  if (top.status !== 0 || !top.stdout.trim()) throw new SafeReportRootError('report-dir needs a git work tree');
  const repoRoot = fs.realpathSync(top.stdout.trim());
  const exclude = spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: repoRoot, encoding: 'utf8', timeout: 5000, env: gitEnv });
  if (exclude.status !== 0 || !exclude.stdout.trim()) throw new SafeReportRootError('report-dir cannot locate the git exclude file');
  const excludeFile = path.resolve(repoRoot, exclude.stdout.trim());
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const excluded = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  if (!excluded.split(/\r?\n/).includes('/.gstack/tmp/')) {
    fs.appendFileSync(excludeFile, `${excluded && !excluded.endsWith('\n') ? '\n' : ''}/.gstack/tmp/\n`);
  }
  const parent = path.join(repoRoot, '.gstack', 'tmp', subdir);
  for (const dir of [path.join(repoRoot, '.gstack'), path.dirname(parent), parent]) {
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) {
        throw new SafeReportRootError(`report-dir refuses the linked ${path.relative(repoRoot, dir)}`);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      fs.mkdirSync(dir, { mode: 0o700 });
    }
  }
  const ignored = spawnSync('git', ['check-ignore', '-q', path.join(parent, 'report.md')], { cwd: repoRoot, encoding: 'utf8', timeout: 5000, env: gitEnv });
  if (ignored.status !== 0) {
    throw new SafeReportRootError('report-dir: .gstack/tmp is not git-ignored here (a .gitignore rule overrides info/exclude)');
  }
  return { repoRoot, parent };
}

/** Allocate an exclusive 0o700 run directory under parent, safe against concurrent same-second collisions. */
export function allocateExclusiveRunDir(
  parent: string,
  prefix: string,
  runId: string = randomBytes(4).toString('hex'),
): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9._-]/g, '-') || 'run';
  const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, '') || randomBytes(4).toString('hex');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const realParent = assertSafeReportRoot(parent);
  for (let n = 0; n < 100; n++) {
    const suffix = n === 0 ? safeId : `${safeId}-${n}`;
    const dir = path.join(realParent, `${safePrefix}-${stamp}-${suffix}`);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return assertSafeReportRoot(dir);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new SafeReportRootError('Could not allocate an exclusive run directory');
}
