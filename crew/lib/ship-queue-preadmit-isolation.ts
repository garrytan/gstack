/**
 * Disposable clone isolation, scrubbed command execution, host-checkout
 * tamper guards, and trusted object-store worktree verification for
 * merge-queue pre-admission.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import {
  closeLandProc,
  formatChangedGitPaths,
  guardLandGitDir,
  killStrays,
} from '../../lib/land-merged-checks';
import { spawnSync } from '../../lib/spawn-sync';
import { toolPath } from '../../lib/tool-path';
import type { VerificationCommandResult, VerifyCommandSpec } from './ship-queue-preadmit';

export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;
export const GIT_TIMEOUT_MS = 60_000;
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const MAX_VERIFY_TIMEOUT_MS = 900_000;
const VERIFY_MAX_BUFFER = 16 * 1024 * 1024;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_CHARS = 2000;
const LOCKFILES = ['bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] as const;
const DEP_KEYS = [
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'workspaces', 'overrides', 'patchedDependencies', 'resolutions',
] as const;
const SAFE_VERIFY_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
] as const;

export interface GitResult {
  ok: boolean;
  out: string;
  rawOut: string;
  err: string;
  status: number | null;
}

export function clampTimeoutMs(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.max(Math.trunc(value), 100), MAX_VERIFY_TIMEOUT_MS)
    : DEFAULT_VERIFY_TIMEOUT_MS;
}

export function gitRaw(
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): GitResult {
  const useEnv: NodeJS.ProcessEnv = { ...(env ?? process.env), LC_ALL: 'C', LANG: 'C' };
  const r = spawnSync(toolPath('git', useEnv.PATH), [...NO_HOOKS, ...args], {
    cwd,
    env: useEnv,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
  });
  const rawOut = r.stdout ?? '';
  const err = (r.stderr || (r.error ? r.error.message : '')).trim();
  return {
    ok: r.status === 0 && !r.error,
    out: rawOut.replace(/\r?\n$/, ''),
    rawOut,
    err,
    status: r.status,
  };
}

function trimOutputTail(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  if (!combined) return '';
  const tail = combined.split(/\r?\n/).slice(-OUTPUT_TAIL_LINES).join('\n');
  return tail.length > OUTPUT_TAIL_CHARS ? tail.slice(-OUTPUT_TAIL_CHARS) : tail;
}

function isBunExecutable(cmd: string): boolean {
  const base = path.basename(cmd).toLowerCase();
  return base === 'bun' || base === 'bun.exe';
}

function isDisallowedBunWrapper(cmd: string): boolean {
  const base = path.basename(cmd).toLowerCase();
  return base === 'bunx' || base === 'bunx.exe';
}

export function overridesBunIsolation(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (
      arg === '--config' || arg.startsWith('--config=') ||
      arg === '--env-file' || arg.startsWith('--env-file=') ||
      arg.startsWith('-c')
    ) {
      return true;
    }
  }
  return false;
}

export function buildVerifyEnv(scratchDir: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const homeDir = path.join(scratchDir, 'home');
  const tmpDir = path.join(scratchDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    ...(process.platform === 'win32' ? { USERPROFILE: homeDir } : {}),
  };
  for (const key of SAFE_VERIFY_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (extraEnv) Object.assign(env, extraEnv);
  return env;
}

type FileReadResult = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'file'; data: Buffer };

function readRegularFileBytes(file: string): FileReadResult {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' };
  }
  if (!st.isFile()) return { kind: 'invalid' };
  try {
    return { kind: 'file', data: fs.readFileSync(file) };
  } catch {
    return { kind: 'invalid' };
  }
}

function parsePackageDeps(entry: FileReadResult): { kind: 'missing' } | { kind: 'invalid' } | { kind: 'ok'; sig: string } {
  if (entry.kind !== 'file') return entry;
  try {
    const parsed = JSON.parse(entry.data.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { kind: 'invalid' };
    const rec = parsed as Record<string, unknown>;
    return { kind: 'ok', sig: JSON.stringify(DEP_KEYS.map(k => rec[k] ?? null)) };
  } catch {
    return { kind: 'invalid' };
  }
}

export function copyIsolatedNodeModules(
  repoRoot: string,
  worktreeDir: string,
): { copied: boolean; drifted: string[]; error?: string } {
  const sourceModules = path.join(repoRoot, 'node_modules');
  const targetModules = path.join(worktreeDir, 'node_modules');
  if (!fs.existsSync(sourceModules)) return { copied: false, drifted: [] };
  try {
    fs.lstatSync(targetModules);
    return { copied: false, drifted: ['node_modules'] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { copied: false, drifted: [], error: (e as Error).message };
    }
  }

  const drifted: string[] = [];
  for (const lockfile of LOCKFILES) {
    const repoEntry = readRegularFileBytes(path.join(repoRoot, lockfile));
    const wtEntry = readRegularFileBytes(path.join(worktreeDir, lockfile));
    if (wtEntry.kind === 'invalid' || repoEntry.kind === 'invalid') {
      drifted.push(lockfile);
    } else if (repoEntry.kind !== wtEntry.kind || (repoEntry.kind === 'file' && wtEntry.kind === 'file' && !repoEntry.data.equals(wtEntry.data))) {
      drifted.push(lockfile);
    }
  }
  const repoPkg = parsePackageDeps(readRegularFileBytes(path.join(repoRoot, 'package.json')));
  const wtPkg = parsePackageDeps(readRegularFileBytes(path.join(worktreeDir, 'package.json')));
  if (wtPkg.kind === 'invalid' || repoPkg.kind === 'invalid' || repoPkg.kind !== wtPkg.kind || (repoPkg.kind === 'ok' && wtPkg.kind === 'ok' && repoPkg.sig !== wtPkg.sig)) {
    drifted.push('package.json dependencies');
  }
  if (drifted.length > 0) return { copied: false, drifted };

  try {
    fs.cpSync(fs.realpathSync(sourceModules), targetModules, { recursive: true, verbatimSymlinks: true });
    return { copied: true, drifted: [] };
  } catch (e) {
    return { copied: false, drifted: [], error: (e as Error).message };
  }
}

export function prepareIsolatedClone(
  repoRoot: string,
  scratchDir: string,
  worktreeDir: string,
  baseSha: string,
  headSha: string,
  mergedTreeSha: string,
  verifyEnv: NodeJS.ProcessEnv,
  normalizeSha: (v: string) => string | null,
): { ok: true; mergedCommitSha: string } | { ok: false; created: boolean; detail: string } {
  const clone = gitRaw(scratchDir, ['clone', '-q', '--no-checkout', '--no-hardlinks', '--', repoRoot, worktreeDir], GIT_TIMEOUT_MS, verifyEnv);
  if (!clone.ok) return { ok: false, created: false, detail: `failed to create disposable clone: ${clone.err || clone.out}` };

  const hasBase = gitRaw(worktreeDir, ['cat-file', '-e', `${baseSha}^{commit}`], GIT_TIMEOUT_MS, verifyEnv).ok;
  const hasHead = gitRaw(worktreeDir, ['cat-file', '-e', `${headSha}^{commit}`], GIT_TIMEOUT_MS, verifyEnv).ok;
  if (!hasBase || !hasHead) {
    const fetchRes = gitRaw(worktreeDir, ['fetch', '--no-tags', '-q', '--', repoRoot, baseSha, headSha], GIT_TIMEOUT_MS, verifyEnv);
    if (!fetchRes.ok) return { ok: false, created: true, detail: `failed to fetch pinned commits into disposable clone: ${fetchRes.err}` };
  }
  const rmOrigin = gitRaw(worktreeDir, ['remote', 'remove', 'origin'], GIT_TIMEOUT_MS, verifyEnv);
  if (!rmOrigin.ok) return { ok: false, created: true, detail: `failed to detach origin remote from disposable clone: ${rmOrigin.err}` };

  const mt = gitRaw(worktreeDir, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha], GIT_TIMEOUT_MS, verifyEnv);
  const cloneTree = normalizeSha((mt.rawOut.split('\0')[0] ?? '').trim());
  if (!mt.ok || cloneTree !== mergedTreeSha) {
    return { ok: false, created: true, detail: `disposable clone merged tree mismatch (expected ${mergedTreeSha.slice(0, 12)}, got ${cloneTree ?? 'none'})` };
  }

  fs.appendFileSync(path.join(worktreeDir, '.git', 'config'), '\n[user]\n\tname = gstack preadmit\n\temail = preadmit@gstack.invalid\n');
  const commit = gitRaw(worktreeDir, ['commit-tree', mergedTreeSha, '-p', baseSha, '-p', headSha, '-m', 'gstack preadmit: merged-tree check'], GIT_TIMEOUT_MS, verifyEnv);
  const mergedCommitSha = commit.ok ? normalizeSha(commit.out) : null;
  if (!mergedCommitSha) return { ok: false, created: true, detail: `failed to build throwaway merge commit: ${commit.err}` };

  const checkout = gitRaw(worktreeDir, ['-c', 'core.autocrlf=false', 'checkout', '-q', '--detach', mergedCommitSha], GIT_TIMEOUT_MS, verifyEnv);
  if (!checkout.ok) return { ok: false, created: true, detail: `failed to check out merged commit ${mergedCommitSha.slice(0, 12)}: ${checkout.err}` };

  const headCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS, verifyEnv);
  const treeCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD^{tree}'], GIT_TIMEOUT_MS, verifyEnv);
  const statusCheck = gitRaw(worktreeDir, ['status', '--porcelain'], GIT_TIMEOUT_MS, verifyEnv);
  if (!headCheck.ok || normalizeSha(headCheck.out) !== mergedCommitSha || !treeCheck.ok || normalizeSha(treeCheck.out) !== mergedTreeSha || !statusCheck.ok || statusCheck.out.length > 0) {
    return { ok: false, created: true, detail: `disposable clone integrity mismatch after checkout (head=${headCheck.out || 'none'})` };
  }
  return { ok: true, mergedCommitSha };
}

function runOneVerifyCommand(
  worktreeDir: string,
  spec: VerifyCommandSpec,
  env: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
): VerificationCommandResult {
  const timeoutMs = clampTimeoutMs(spec.timeoutMs ?? defaultTimeoutMs);
  const startedAt = Date.now();
  if (isDisallowedBunWrapper(spec.cmd)) {
    return {
      name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null,
      timed_out: false, ok: false, duration_ms: 0,
      output_tail: 'bunx is not permitted as a verification command; invoke bun directly',
    };
  }
  const useBun = isBunExecutable(spec.cmd);
  if (useBun && overridesBunIsolation(spec.args)) {
    return {
      name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null,
      timed_out: false, ok: false, duration_ms: 0,
      output_tail: 'verification command may not override bun isolation flags (--config/-c/--env-file)',
    };
  }
  const group = process.platform !== 'win32';
  const spawnOpts = {
    cwd: worktreeDir, env, encoding: 'utf8' as const, timeout: timeoutMs,
    killSignal: 'SIGKILL' as const, maxBuffer: VERIFY_MAX_BUFFER, detached: group,
  };
  const r = useBun
    ? spawnSync(process.execPath, [...bunIsolationArgs(), ...spec.args], spawnOpts)
    : spawnSync(spec.cmd, spec.args, spawnOpts);
  if (group && r.pid) {
    try { process.kill(-r.pid, 'SIGKILL'); } catch { /* group already exited */ }
  }
  const straysCleared = process.platform === 'linux' ? killStrays() : true;
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGKILL' && Date.now() - startedAt >= timeoutMs - 50);
  const ok = r.status === 0 && !r.error && !timedOut && straysCleared;
  const extraErr = [r.error ? `spawn error: ${r.error.message}` : '', straysCleared ? '' : 'verification command left stray child processes that could not be stopped'].filter(Boolean).join('\n');
  return {
    name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: r.status, signal: r.signal ?? null,
    timed_out: timedOut, ok, duration_ms: Date.now() - startedAt,
    output_tail: trimOutputTail(r.stdout ?? '', [r.stderr ?? '', extraErr].filter(Boolean).join('\n')),
  };
}

export function runGuardedVerifyCommands(
  repoRoot: string,
  worktreeDir: string,
  verifyCommands: readonly VerifyCommandSpec[],
  verifyEnv: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
  extraEnv?: Record<string, string>,
): {
  runs: VerificationCommandResult[];
  failedRun: VerificationCommandResult | null;
  setupError: string | null;
  tamperedPaths: string[];
} {
  if (process.platform === 'linux') {
    const procErr = closeLandProc();
    if (procErr) {
      return { runs: [], failedRun: null, setupError: `cannot close parent /proc environment before verification (${procErr})`, tamperedPaths: [] };
    }
  }
  const guarded = guardLandGitDir(repoRoot);
  if (!guarded.ok) {
    return { runs: [], failedRun: null, setupError: `${guarded.detail}; verification did not run`, tamperedPaths: [] };
  }
  if (!extraEnv?.PATH && process.env.PATH !== undefined) verifyEnv.PATH = process.env.PATH;

  const runs: VerificationCommandResult[] = [];
  let failedRun: VerificationCommandResult | null = null;
  let tamperedPaths: string[] = [];
  try {
    for (const cmd of verifyCommands) {
      const run = runOneVerifyCommand(worktreeDir, cmd, verifyEnv, defaultTimeoutMs);
      runs.push(run);
      if (!run.ok) { failedRun = run; break; }
    }
  } finally {
    tamperedPaths = guarded.guard.changed();
  }
  return { runs, failedRun, setupError: null, tamperedPaths };
}

export function formatTamperedDetail(repoRoot: string, tamperedPaths: readonly string[]): string {
  return `verification tampered with guarded host checkout paths: ${formatChangedGitPaths(repoRoot, tamperedPaths)}`;
}

function hashGitBlob(data: Buffer, oidLen: number): string {
  const alg = oidLen === 64 ? 'sha256' : 'sha1';
  const h = crypto.createHash(alg);
  h.update(`blob ${data.length}\0`);
  h.update(data);
  return h.digest('hex');
}

function failIntegrity(detail: string): VerificationCommandResult {
  return {
    name: 'worktree-integrity', cmd: 'git', args: ['ls-tree', '-r', '-z'], exit_code: 1,
    signal: null, timed_out: false, ok: false, duration_ms: 0, output_tail: detail,
  };
}

function verifyAncestorDirsReal(worktreeDir: string, relPath: string, checkedDirs: Set<string>): string | null {
  const parts = relPath.split('/');
  let cur = worktreeDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]!);
    if (checkedDirs.has(cur)) continue;
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch (e) { return `unreadable directory ${parts.slice(0, i + 1).join('/')}: ${(e as Error).message}`; }
    if (!st.isDirectory()) return `tracked directory replaced by non-directory: ${parts.slice(0, i + 1).join('/')}`;
    checkedDirs.add(cur);
  }
  return null;
}

/**
 * Verify HEAD and every tracked working-tree path directly against
 * mergedTreeSha read from the trusted repoRoot object store (never trusting
 * the isolated clone's mutable .git/index or .git/config).
 */
export function verifyWorktreeUnmutated(
  repoRoot: string,
  worktreeDir: string,
  mergedCommitSha: string,
  mergedTreeSha: string,
): VerificationCommandResult | null {
  try {
    const gitDirStat = fs.lstatSync(path.join(worktreeDir, '.git'));
    if (!gitDirStat.isDirectory()) return failIntegrity('isolated .git directory was replaced');
    const headPath = path.join(worktreeDir, '.git', 'HEAD');
    const headStat = fs.lstatSync(headPath);
    if (!headStat.isFile()) return failIntegrity('isolated .git/HEAD is not a regular file');
    const headText = fs.readFileSync(headPath, 'utf8').trim().toLowerCase();
    if (headText !== mergedCommitSha) return failIntegrity(`HEAD moved from ${mergedCommitSha.slice(0, 12)} to ${headText || 'empty'}`);
  } catch (e) {
    return failIntegrity(`failed reading isolated HEAD: ${(e as Error).message}`);
  }

  const ls = gitRaw(repoRoot, ['ls-tree', '-r', '-z', mergedTreeSha]);
  if (!ls.ok) return failIntegrity(`failed to read trusted merged tree ${mergedTreeSha.slice(0, 12)}: ${ls.err}`);

  const checkedDirs = new Set<string>();
  const entries = ls.rawOut.split('\0').filter(Boolean);
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    if (tab < 0) return failIntegrity(`malformed ls-tree entry: ${entry}`);
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    const relPath = entry.slice(tab + 1);
    if (!mode || !type || !oid || !relPath) return failIntegrity(`incomplete ls-tree entry: ${entry}`);
    const dirErr = verifyAncestorDirsReal(worktreeDir, relPath, checkedDirs);
    if (dirErr) return failIntegrity(dirErr);

    const fullPath = path.join(worktreeDir, ...relPath.split('/'));
    let st: fs.Stats;
    try { st = fs.lstatSync(fullPath); } catch (e) { return failIntegrity(`tracked path unreadable or missing (${relPath}): ${(e as Error).message}`); }

    if (mode === '160000') {
      if (!st.isDirectory()) return failIntegrity(`gitlink path is not a directory: ${relPath}`);
      continue;
    }
    if (mode === '120000') {
      let raw: Buffer;
      try {
        if (st.isSymbolicLink()) raw = fs.readlinkSync(fullPath, { encoding: 'buffer' });
        else if (process.platform === 'win32' && st.isFile()) raw = fs.readFileSync(fullPath);
        else return failIntegrity(`tracked symlink replaced: ${relPath}`);
      } catch (e) {
        return failIntegrity(`tracked symlink unreadable (${relPath}): ${(e as Error).message}`);
      }
      if (hashGitBlob(raw, oid.length) !== oid) return failIntegrity(`tracked symlink modified: ${relPath}`);
      continue;
    }
    if (!st.isFile()) return failIntegrity(`tracked file replaced by non-file: ${relPath}`);
    if (process.platform !== 'win32') {
      const isExec = (st.mode & 0o111) !== 0;
      if (isExec !== (mode === '100755')) return failIntegrity(`tracked file mode changed: ${relPath}`);
    }
    let data: Buffer;
    try { data = fs.readFileSync(fullPath); } catch (e) { return failIntegrity(`tracked file unreadable (${relPath}): ${(e as Error).message}`); }
    if (hashGitBlob(data, oid.length) !== oid) return failIntegrity(`tracked file modified: ${relPath}`);
  }
  return null;
}

/** Recursively restore owner rwx/rw permissions without following symlinks so cleanup never leaks chmod-000 subtrees. */
export function restorePermissionsRecursive(target: string): void {
  let st: fs.Stats;
  try { st = fs.lstatSync(target); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try { fs.chmodSync(target, 0o700); } catch { /* best effort */ }
    let names: string[];
    try { names = fs.readdirSync(target); } catch { return; }
    for (const name of names) restorePermissionsRecursive(path.join(target, name));
  } else if (st.isFile()) {
    try { fs.chmodSync(target, 0o600); } catch { /* best effort */ }
  }
}
