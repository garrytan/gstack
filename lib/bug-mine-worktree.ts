/**
 * Isolated scratch git worktree lifecycle and process-group command execution
 * for gstack-bug-mine verify.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyPath, normalizePosixPath } from './bug-mine-classify';
import { buildCleanGitEnv, runGit } from './bug-mine-git';
import { spawnSync } from './spawn-sync';

export const TEST_MAX_BUFFER = 16 * 1024 * 1024;
const OUTPUT_PREVIEW_LIMIT = 8_000;

export interface RawCommandExecution {
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  timedOut: boolean;
  spawnError: string | null;
  stdout: string;
  stderr: string;
  fullStdout: string;
  fullStderr: string;
}

export interface ScratchWorktreeHandle {
  repoRoot: string;
  tmpRoot: string;
  wtDir: string;
  wtGitDir: string | null;
  commonGitDir: string | null;
  headCacheDir: string;
  revertedCacheDir: string;
  symlinks: string[];
  linkedNmDirs: string[];
}

const CACHE_SKIP_ENTRIES = new Set(['.cache', '.vite', '.turbo', '.parcel-cache']);
const MAX_SYMLINK_DEPTH = 40;
const activeChildren = new Set<ChildProcess>();

function isOutsideRel(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function isInsideDir(parentReal: string, childReal: string): boolean {
  const rel = path.relative(parentReal, childReal);
  return rel !== '' && !isOutsideRel(rel);
}

export function realpathSyncSafe(targetPath: string): string {
  if (process.platform === 'win32' || !targetPath || targetPath.includes('\0')) {
    return fs.realpathSync(targetPath);
  }
  const startPath = targetPath.startsWith('/') ? targetPath : `${process.cwd()}/${targetPath}`;
  if (!startPath.includes('\\')) {
    return fs.realpathSync(targetPath);
  }

  let resolved = '/';
  const queue = startPath.split('/').filter((segment) => segment.length > 0);
  let mustBeDir = targetPath.endsWith('/');
  let symlinksFollowed = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === '.') continue;
    if (part === '..') {
      const slash = resolved.lastIndexOf('/');
      resolved = slash <= 0 ? '/' : resolved.slice(0, slash);
      continue;
    }
    const next = resolved === '/' ? `/${part}` : `${resolved}/${part}`;
    const st = fs.lstatSync(next);
    if (st.isSymbolicLink()) {
      symlinksFollowed += 1;
      if (symlinksFollowed > MAX_SYMLINK_DEPTH) {
        const err = new Error(
          `ELOOP: too many symbolic links encountered, realpath '${targetPath}'`,
        ) as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }
      const linkTarget = fs.readlinkSync(next);
      if (linkTarget.endsWith('/') && queue.length === 0) mustBeDir = true;
      const linkParts = linkTarget.split('/').filter((segment) => segment.length > 0);
      if (linkTarget.startsWith('/')) resolved = '/';
      queue.unshift(...linkParts);
    } else {
      if (queue.length > 0 && !st.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
        err.code = 'ENOTDIR';
        throw err;
      }
      resolved = next;
    }
  }

  if (mustBeDir && resolved !== '/' && !fs.lstatSync(resolved).isDirectory()) {
    const err = new Error(`ENOTDIR: not a directory, realpath '${targetPath}'`) as NodeJS.ErrnoException;
    err.code = 'ENOTDIR';
    throw err;
  }
  return resolved;
}

function safeSymlink(target: string, linkPath: string, isDir: boolean, symlinks: string[]): void {
  if (process.platform === 'win32' && !isDir) return;
  try {
    fs.symlinkSync(target, linkPath, isDir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file');
    symlinks.push(linkPath);
  } catch {
    // Skip non-linkable entries (e.g. restricted permissions) rather than failing worktree creation.
  }
}

function linkNodeModulesEntry(
  srcEntry: string,
  dstEntry: string,
  realRepoRoot: string,
  realSrcNm: string,
  wtDir: string,
  symlinks: string[],
  linkedNmDirs: string[],
  depth: number,
): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(srcEntry);
  } catch {
    return;
  }

  if (stat.isSymbolicLink()) {
    try {
      const targetReal = realpathSyncSafe(srcEntry);
      if (isInsideDir(realRepoRoot, targetReal) && !isInsideDir(realSrcNm, targetReal)) {
        const relInsideRepo = path.relative(realRepoRoot, targetReal);
        const remapped = path.join(wtDir, relInsideRepo);
        if (fs.existsSync(remapped)) {
          safeSymlink(remapped, dstEntry, true, symlinks);
          const pkgSrcNm = path.join(targetReal, 'node_modules');
          const pkgDstNm = path.join(remapped, 'node_modules');
          if (depth < 2 && fs.existsSync(pkgSrcNm) && !fs.existsSync(pkgDstNm)) {
            linkNodeModulesDir(pkgSrcNm, pkgDstNm, realRepoRoot, wtDir, symlinks, linkedNmDirs, depth + 1);
          }
        }
        return;
      }
    } catch {
      return;
    }
  }

  const isDir = stat.isDirectory() || (stat.isSymbolicLink() && (() => {
    try { return fs.statSync(srcEntry).isDirectory(); } catch { return false; }
  })());
  safeSymlink(srcEntry, dstEntry, isDir, symlinks);
}

function linkNodeModulesDir(
  srcNm: string,
  dstNm: string,
  realRepoRoot: string,
  wtDir: string,
  symlinks: string[],
  linkedNmDirs: string[],
  depth: number,
): void {
  if (!fs.existsSync(srcNm) || fs.existsSync(dstNm)) return;
  let realSrcNm: string;
  let entries: string[];
  try {
    realSrcNm = realpathSyncSafe(srcNm);
    entries = fs.readdirSync(srcNm);
  } catch {
    return;
  }

  fs.mkdirSync(dstNm, { recursive: true });
  const relNm = normalizePosixPath(path.relative(wtDir, dstNm));
  if (relNm && !relNm.startsWith('..')) linkedNmDirs.push(relNm);
  for (const entry of entries) {
    if (CACHE_SKIP_ENTRIES.has(entry)) continue;
    const srcEntry = path.join(srcNm, entry);
    const dstEntry = path.join(dstNm, entry);

    if (entry.startsWith('@')) {
      try {
        if (fs.lstatSync(srcEntry).isDirectory()) {
          fs.mkdirSync(dstEntry, { recursive: true });
          for (const scoped of fs.readdirSync(srcEntry)) {
            linkNodeModulesEntry(
              path.join(srcEntry, scoped),
              path.join(dstEntry, scoped),
              realRepoRoot,
              realSrcNm,
              wtDir,
              symlinks,
              linkedNmDirs,
              depth,
            );
          }
          continue;
        }
      } catch {
        continue;
      }
    }

    linkNodeModulesEntry(srcEntry, dstEntry, realRepoRoot, realSrcNm, wtDir, symlinks, linkedNmDirs, depth);
  }
}

export function createScratchWorktree(repoRoot: string): ScratchWorktreeHandle {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bm-'));
  const hooksDir = path.join(tmpRoot, 'hooks');
  const wtDir = path.join(tmpRoot, 'wt');
  const headCacheDir = path.join(tmpRoot, 'cache-head');
  const revertedCacheDir = path.join(tmpRoot, 'cache-rev');
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(headCacheDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(revertedCacheDir, { recursive: true, mode: 0o700 });

  const symlinks: string[] = [];
  const linkedNmDirs: string[] = [];
  const commonRun = runGit(repoRoot, ['rev-parse', '--git-common-dir']);
  const commonGitDir = commonRun.ok && commonRun.stdout.trim()
    ? path.resolve(repoRoot, commonRun.stdout.trim())
    : null;

  const addWt = runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'worktree', 'add', '--detach', wtDir, 'HEAD']);
  if (!addWt.ok) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    throw new Error(`Failed to create scratch worktree: ${addWt.stderr.trim()}`);
  }

  const wtGitRun = runGit(wtDir, ['rev-parse', '--git-dir']);
  const wtGitDir = wtGitRun.ok && wtGitRun.stdout.trim()
    ? path.resolve(wtDir, wtGitRun.stdout.trim())
    : null;

  const handle: ScratchWorktreeHandle = {
    repoRoot,
    tmpRoot,
    wtDir,
    wtGitDir,
    commonGitDir,
    headCacheDir,
    revertedCacheDir,
    symlinks,
    linkedNmDirs,
  };

  try {
    const realRepoRoot = realpathSyncSafe(repoRoot);
    linkNodeModulesDir(
      path.join(repoRoot, 'node_modules'),
      path.join(wtDir, 'node_modules'),
      realRepoRoot,
      wtDir,
      symlinks,
      linkedNmDirs,
      0,
    );
  } catch (err) {
    cleanupScratchWorktree(handle);
    throw err;
  }

  return handle;
}

function hasNoSymlinkAncestor(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || isOutsideRel(rel)) return false;
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = rootDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function cleanupScratchWorktree(handle: ScratchWorktreeHandle): boolean {
  let clean = true;
  let realTmpRoot: string | null = null;
  try {
    realTmpRoot = realpathSyncSafe(handle.tmpRoot);
  } catch {
    realTmpRoot = null;
  }

  if (realTmpRoot) {
    for (const link of [...handle.symlinks].reverse()) {
      try {
        const rel = path.relative(handle.tmpRoot, link);
        if (!rel || isOutsideRel(rel)) continue;
        const normalizedLink = path.join(realTmpRoot, rel);
        if (!hasNoSymlinkAncestor(realTmpRoot, normalizedLink)) continue;
        const parentReal = realpathSyncSafe(path.dirname(normalizedLink));
        if (parentReal !== realTmpRoot && !isInsideDir(realTmpRoot, parentReal)) continue;
        if (fs.lstatSync(normalizedLink).isSymbolicLink()) fs.unlinkSync(normalizedLink);
      } catch {
        // already removed or missing
      }
    }
  }

  const rm = runGit(handle.repoRoot, ['worktree', 'remove', '--force', handle.wtDir], { timeoutMs: 30_000 });
  if (!rm.ok && handle.wtGitDir && handle.commonGitDir) {
    const worktreesRoot = path.resolve(handle.commonGitDir, 'worktrees');
    const resolvedWtGit = path.resolve(handle.wtGitDir);
    if (isInsideDir(worktreesRoot, resolvedWtGit) && fs.existsSync(resolvedWtGit)) {
      try {
        fs.rmSync(resolvedWtGit, { recursive: true, force: true });
      } catch {
        clean = false;
      }
    }
  }

  try {
    fs.rmSync(handle.tmpRoot, { recursive: true, force: true });
  } catch {
    clean = false;
  }

  const wtAdminGone = !handle.wtGitDir || !fs.existsSync(handle.wtGitDir);
  return clean && wtAdminGone && !fs.existsSync(handle.tmpRoot);
}

function splitNativeRelativePath(relNative: string): string[] {
  if (!relNative || relNative.includes('\0') || path.isAbsolute(relNative)) {
    throw new Error(`Invalid candidate test path inside scratch worktree: ${relNative}`);
  }
  const parts = (process.platform === 'win32' ? relNative.split(/[\\/]+/) : relNative.split('/')).filter((p) => p.length > 0);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`Candidate test path escapes scratch worktree: ${relNative}`);
  }
  return parts;
}

function assertSafeWorktreeDestination(realWtRoot: string, relNative: string): string {
  const parts = splitNativeRelativePath(relNative);
  const resolvedTarget = path.resolve(realWtRoot, ...parts);
  if (!isInsideDir(realWtRoot, resolvedTarget)) {
    throw new Error(`Candidate test path escapes scratch worktree: ${relNative}`);
  }

  let cur = realWtRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error(
          `Refusing to write candidate test through symlinked directory "${parts.slice(0, i + 1).join(path.sep)}" in scratch worktree`,
        );
      }
      const realCur = realpathSyncSafe(cur);
      if (realCur !== realWtRoot && !isInsideDir(realWtRoot, realCur)) {
        throw new Error(`Candidate test destination escaped scratch worktree: ${relNative}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      break;
    }
  }

  const dst = path.join(realWtRoot, ...parts);
  const dstDir = path.dirname(dst);
  fs.mkdirSync(dstDir, { recursive: true });
  const realParent = realpathSyncSafe(dstDir);
  if (realParent !== realWtRoot && !isInsideDir(realWtRoot, realParent)) {
    throw new Error(`Candidate test destination escaped scratch worktree: ${relNative}`);
  }
  try {
    if (fs.lstatSync(dst).isSymbolicLink()) {
      fs.unlinkSync(dst);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return dst;
}

export function resetWorktreeBetweenRuns(handle: ScratchWorktreeHandle): void {
  const reset = runGit(handle.wtDir, ['reset', '--hard', 'HEAD'], { timeoutMs: 30_000 });
  if (!reset.ok) {
    throw new Error(`Failed to reset scratch worktree between runs: ${reset.stderr.trim() || 'git reset failed'}`);
  }
  const cleanArgs = ['clean', '-ffdx'];
  for (const nmRel of handle.linkedNmDirs) {
    cleanArgs.push('-e', `/${nmRel}`);
  }
  const clean = runGit(handle.wtDir, cleanArgs, { timeoutMs: 30_000 });
  if (!clean.ok) {
    throw new Error(`Failed to clean scratch worktree between runs: ${clean.stderr.trim() || 'git clean failed'}`);
  }
  for (const nmRel of handle.linkedNmDirs) {
    const nmAbs = path.join(handle.wtDir, nmRel);
    for (const cacheName of CACHE_SKIP_ENTRIES) {
      const cachePath = path.join(nmAbs, cacheName);
      try {
        if (!fs.lstatSync(cachePath).isSymbolicLink()) {
          fs.rmSync(cachePath, { recursive: true, force: true });
        }
      } catch {
        // not present
      }
    }
  }
}

export function syncCandidateTestsIntoWorktree(
  repoRoot: string,
  worktreeDir: string,
  explicitTestFileRel: string | null,
  command: readonly string[],
): string[] {
  const realRoot = realpathSyncSafe(repoRoot);
  const realWtRoot = realpathSyncSafe(worktreeDir);
  const toCheck = new Set<string>();
  if (explicitTestFileRel) toCheck.add(explicitTestFileRel);

  for (const arg of command.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    const rawCandidate = path.resolve(repoRoot, arg);
    const pytestFilePart = arg.includes('::') ? path.resolve(repoRoot, arg.slice(0, arg.indexOf('::'))) : null;
    const candidate = fs.existsSync(rawCandidate)
      ? rawCandidate
      : pytestFilePart && fs.existsSync(pytestFilePart)
        ? pytestFilePart
        : null;
    if (!candidate) continue;
    try {
      const real = realpathSyncSafe(candidate);
      if (!fs.statSync(real).isFile()) continue;
      const rel = path.relative(realRoot, real);
      if (!rel || isOutsideRel(rel)) continue;
      const classifyTarget = process.platform === 'win32' ? normalizePosixPath(rel) : rel;
      if (classifyPath(classifyTarget) === 'test') toCheck.add(rel);
    } catch {
      continue;
    }
  }

  const synced: string[] = [];
  for (const rel of toCheck) {
    const src = path.join(realRoot, rel);
    const dst = assertSafeWorktreeDestination(realWtRoot, rel);
    const srcBuf = fs.readFileSync(src);
    let same = false;
    try {
      const st = fs.lstatSync(dst);
      same = st.isFile() && !st.isSymbolicLink() && Buffer.compare(fs.readFileSync(dst), srcBuf) === 0;
    } catch {
      same = false;
    }
    if (!same) {
      fs.writeFileSync(dst, srcBuf);
      synced.push(process.platform === 'win32' ? normalizePosixPath(rel) : rel);
    }
  }
  return synced;
}

export function truncatePreview(text: string): string {
  if (text.length <= OUTPUT_PREVIEW_LIMIT) return text;
  const half = Math.floor(OUTPUT_PREVIEW_LIMIT / 2) - 32;
  return `${text.slice(0, half)}\n... [${text.length - half * 2} chars truncated] ...\n${text.slice(-half)}`;
}

function resolveExecutable(cmd: string): string {
  if (
    cmd === 'bun' &&
    typeof Bun !== 'undefined' &&
    !Bun.which('bun') &&
    path.basename(process.execPath).toLowerCase().startsWith('bun')
  ) {
    return process.execPath;
  }
  return cmd;
}

function killProcessTree(pid: number | undefined, child: ChildProcess): void {
  if (pid && process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeout: 5_000,
      windowsHide: true,
    });
  } else if (pid) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // fall through to direct child kill
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already exited
  }
}

export function killActiveTestProcesses(): void {
  for (const child of [...activeChildren]) {
    killProcessTree(child.pid, child);
  }
  activeChildren.clear();
}

function defaultGoCache(): string {
  if (process.env.GOCACHE) return process.env.GOCACHE;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'go-build');
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'go-build');
}

export function buildWorktreePythonPath(wtDir: string, existing?: string): string {
  const entries: string[] = [];
  const srcDir = path.join(wtDir, 'src');
  if (fs.existsSync(srcDir)) entries.push(srcDir);
  entries.push(wtDir);
  if (existing) entries.push(existing);
  return entries.join(path.delimiter);
}

export async function executeTestCommandAsync(
  cwd: string,
  argv: readonly string[],
  timeoutMs: number,
  runCacheDir: string,
): Promise<RawCommandExecution> {
  const start = Date.now();
  const executable = resolveExecutable(argv[0]!);
  const args = argv.slice(1);
  const env: NodeJS.ProcessEnv = {
    ...buildCleanGitEnv(),
    GOCACHE: defaultGoCache(),
    PYTHONPATH: buildWorktreePythonPath(cwd, process.env.PYTHONPATH),
    PYTHONDONTWRITEBYTECODE: '1',
    XDG_CACHE_HOME: runCacheDir,
    TMPDIR: runCacheDir,
  };

  return await new Promise<RawCommandExecution>((resolve) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    activeChildren.add(child);

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let overflowed = false;
    let spawnError: string | null = null;
    let settled = false;
    let exited = false;
    let forceFinishTimer: ReturnType<typeof setTimeout> | null = null;
    let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearTimeout(timer);
      if (forceFinishTimer) clearTimeout(forceFinishTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (process.platform !== 'win32' || timedOut || overflowed) {
        killProcessTree(child.pid, child);
      }
      const fullStdout = Buffer.concat(outChunks).toString('utf8');
      const fullStderr = Buffer.concat(errChunks).toString('utf8');
      resolve({
        exitCode: overflowed ? null : exitCode,
        signal,
        durationMs: Date.now() - start,
        timedOut,
        spawnError: overflowed
          ? `ENOBUFS: test output exceeded ${TEST_MAX_BUFFER} bytes (SPAWN_OUTPUT_INCOMPLETE)`
          : spawnError,
        stdout: truncatePreview(fullStdout),
        stderr: truncatePreview(fullStderr),
        fullStdout,
        fullStderr,
      });
    };

    const scheduleKill = () => {
      killProcessTree(child.pid, child);
      forceFinishTimer = setTimeout(() => finish(null, 'SIGKILL'), 2_000);
    };

    const onChunk = (target: Buffer[], chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > TEST_MAX_BUFFER) {
        if (!overflowed) {
          overflowed = true;
          scheduleKill();
        }
        return;
      }
      target.push(chunk);
    };

    child.stdout?.on('data', (c: Buffer) => onChunk(outChunks, c));
    child.stderr?.on('data', (c: Buffer) => onChunk(errChunks, c));

    const timer = setTimeout(() => {
      if (settled || overflowed || exited) return;
      timedOut = true;
      scheduleKill();
    }, timeoutMs);

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = `${err.code ?? 'ERROR'}: ${err.message}`;
      finish(null, null);
    });

    child.on('exit', (code, sig) => {
      if (settled) return;
      exited = true;
      clearTimeout(timer);
      exitGraceTimer = setTimeout(() => finish(code, sig), 250);
    });

    child.on('close', (code, sig) => {
      finish(code, sig);
    });
  });
}
