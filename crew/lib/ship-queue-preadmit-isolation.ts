/**
 * Disposable clone isolation, scrubbed command execution, host-checkout
 * tamper guards, and pre-verify worktree snapshot integrity checks for
 * merge-queue pre-admission.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import {
  changedCheckouts,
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
const BINARY_LOCKFILES = new Set<string>(['bun.lockb']);
const DEP_KEYS = [
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'workspaces', 'overrides', 'patchedDependencies', 'resolutions',
] as const;
const SAFE_VERIFY_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
] as const;
const MERGE_TREE_CONFIG_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['merge.renormalize', 'false'],
  ['merge.default', ''],
  ['merge.conflictStyle', 'merge'],
  ['merge.directoryRenames', 'conflict'],
  ['merge.renameLimit', '0'],
  ['core.autocrlf', 'false'],
  ['core.attributesFile', '/dev/null'],
  ['diff.algorithm', 'myers'],
  ['diff.renames', 'true'],
  ['diff.renameLimit', '0'],
  ['diff.external', ''],
];
const HOST_GIT_STRIP_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SUPER_PREFIX',
] as const;

let lastGuardedPath: string | undefined;
let callerPathBeforeGuard: string | undefined;
let processHasSurvivingStrays = false;

export interface GitResult {
  ok: boolean;
  out: string;
  rawOut: string;
  err: string;
  status: number | null;
}

export type TrackedPathEntry =
  | { relPath: string; kind: 'gitlink' }
  | { relPath: string; kind: 'symlink'; isSymlink: boolean; sha256: string }
  | { relPath: string; kind: 'file'; execBit: boolean | null; sha256: string };

export function clampTimeoutMs(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.max(Math.trunc(value), 100), MAX_VERIFY_TIMEOUT_MS)
    : DEFAULT_VERIFY_TIMEOUT_MS;
}

/** Return the caller PATH before guardLandGitDir prepended pinned tool directories. */
export function getCallerPath(): string | undefined {
  if (process.env.PATH !== lastGuardedPath) {
    callerPathBeforeGuard = process.env.PATH;
  }
  return callerPathBeforeGuard;
}

function ancestorPaths(target: string): string[] {
  const roots = [path.resolve(target)];
  try {
    const real = fs.realpathSync(target);
    if (!roots.includes(real)) roots.push(real);
  } catch { /* path may not exist yet */ }
  const out = new Set<string>();
  for (const start of roots) {
    let cur = start;
    while (true) {
      out.add(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return [...out];
}

function markCheckoutTampered(repoRoot: string): void {
  changedCheckouts.add(path.resolve(repoRoot));
  try {
    changedCheckouts.add(fs.realpathSync(repoRoot));
  } catch { /* best effort */ }
}

/** Fail closed before running any host git command if this checkout was tampered or strays survive. */
export function checkHostCheckoutBlocked(dir: string): string | null {
  if (processHasSurvivingStrays) {
    return 'refusing to run git: an earlier verification left surviving stray child processes in this process';
  }
  if (changedCheckouts.size === 0) return null;
  const candidates = new Set(ancestorPaths(dir));
  for (const blocked of changedCheckouts) {
    if (candidates.has(blocked)) {
      return `refusing to run git: checkout ${blocked} was previously tampered with during verification; inspect and restore guarded paths before retrying`;
    }
    try {
      const realBlocked = fs.realpathSync(blocked);
      if (candidates.has(realBlocked)) {
        return `refusing to run git: checkout ${realBlocked} was previously tampered with during verification; inspect and restore guarded paths before retrying`;
      }
    } catch { /* best effort */ }
  }
  return null;
}

export function gitRaw(
  cwd: string,
  args: string[],
  timeoutMs = GIT_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): GitResult {
  const useEnv: NodeJS.ProcessEnv = {
    ...(env ?? process.env),
    LC_ALL: 'C',
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
  };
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

function gitRawBuffer(
  cwd: string,
  args: string[],
  input?: string,
  timeoutMs = GIT_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): { ok: boolean; data: Buffer; err: string } {
  const useEnv: NodeJS.ProcessEnv = { ...(env ?? process.env), LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0' };
  const r = spawnSync(toolPath('git', useEnv.PATH), [...NO_HOOKS, ...args], {
    cwd, env: useEnv, input, timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER,
  });
  const data = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? '');
  const errText = Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : (r.stderr ?? '');
  return { ok: r.status === 0 && !r.error, data, err: (errText || (r.error ? r.error.message : '')).trim() };
}

function populateSafeVerifyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const callerPath = getCallerPath();
  for (const key of SAFE_VERIFY_ENV_KEYS) {
    if (key === 'PATH') { if (callerPath !== undefined) env.PATH = callerPath; }
    else if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function buildScrubbedGitEnv(): NodeJS.ProcessEnv {
  return populateSafeVerifyEnv({
    HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
  });
}

function withGitConfigEnv(
  baseEnv: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, val], idx) => {
    env[`GIT_CONFIG_KEY_${idx}`] = key;
    env[`GIT_CONFIG_VALUE_${idx}`] = val;
  });
  return env;
}

/**
 * Run git merge-tree with a scrubbed environment, global/system config disabled,
 * and every repo-local merge driver or filter key cleared so untrusted repo
 * config cannot execute host commands or diverge from the isolated clone.
 */
export function runIsolatedMergeTree(repoRoot: string, baseSha: string, headSha: string): GitResult {
  const scrubbed = buildScrubbedGitEnv();
  const cfg = gitRaw(
    repoRoot,
    [
      '-c', 'safe.directory=*',
      'config', '--null', '--name-only', '--get-regexp',
      '^(merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process)|diff\\..*\\.(textconv|command))$',
    ],
    GIT_TIMEOUT_MS,
    scrubbed,
  );
  if (!cfg.ok && cfg.status !== 1) {
    return {
      ok: false,
      out: '',
      rawOut: '',
      err: cfg.err || `failed reading git config before merge-tree (exit ${cfg.status ?? 'error'})`,
      status: cfg.status,
    };
  }
  const disabledKeys = [...new Set(cfg.rawOut.split('\0').filter(Boolean))];
  const entries: Array<readonly [string, string]> = [
    ...MERGE_TREE_CONFIG_ENTRIES,
    ...disabledKeys.map(k => [k, ''] as const),
  ];
  const mtEnv = withGitConfigEnv(scrubbed, entries);
  return gitRaw(
    repoRoot,
    ['-c', 'safe.directory=*', 'merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha],
    GIT_TIMEOUT_MS,
    mtEnv,
  );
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
  populateSafeVerifyEnv(env);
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

/** Normalize CRLF (0x0d 0x0a) to LF (0x0a) on raw bytes without mangling non-UTF-8 bytes. */
function normalizeCrlfBytes(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[w++] = buf[i]!;
  }
  return w === buf.length ? buf : out.subarray(0, w);
}

function lockfileEntriesMatch(lockfile: string, a: FileReadResult, b: FileReadResult): boolean {
  if (a.kind === 'invalid' || b.kind === 'invalid' || a.kind !== b.kind) return false;
  if (a.kind === 'missing') return true;
  if (BINARY_LOCKFILES.has(lockfile)) return a.data.equals((b as { kind: 'file'; data: Buffer }).data);
  return normalizeCrlfBytes(a.data).equals(normalizeCrlfBytes((b as { kind: 'file'; data: Buffer }).data));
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

function readBaseManifestEntries(
  repoRoot: string,
  baseSha: string,
): { ok: true; map: Map<string, FileReadResult> } | { ok: false; error: string } {
  const ls = gitRaw(repoRoot, ['ls-tree', '-z', baseSha, '--', ...LOCKFILES, 'package.json']);
  if (!ls.ok) return { ok: false, error: `failed reading base manifests at ${baseSha.slice(0, 12)}: ${ls.err}` };
  const map = new Map<string, FileReadResult>();
  const blobsToRead: Array<{ name: string; oid: string }> = [];
  for (const entry of ls.rawOut.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, , oid] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (!mode || !oid || !name) continue;
    if (mode !== '100644' && mode !== '100755') map.set(name, { kind: 'invalid' });
    else blobsToRead.push({ name, oid });
  }
  if (blobsToRead.length === 0) return { ok: true, map };
  const batch = gitRawBuffer(repoRoot, ['cat-file', '--batch'], blobsToRead.map(b => b.oid).join('\n') + '\n');
  if (!batch.ok) return { ok: false, error: `failed reading base manifests: ${batch.err}` };
  let offset = 0;
  for (const { name } of blobsToRead) {
    const nl = batch.data.indexOf(0x0a, offset);
    if (nl < 0) return { ok: false, error: `truncated cat-file header for ${name}` };
    const parts = batch.data.subarray(offset, nl).toString('utf8').split(' ');
    const size = Number(parts[2]);
    if (parts[1] !== 'blob' || !Number.isInteger(size) || size < 0 || nl + 1 + size > batch.data.length) {
      return { ok: false, error: `unexpected cat-file header for ${name}` };
    }
    map.set(name, { kind: 'file', data: Buffer.from(batch.data.subarray(nl + 1, nl + 1 + size)) });
    offset = nl + 1 + size + 1;
  }
  return { ok: true, map };
}

export function copyIsolatedNodeModules(
  repoRoot: string,
  worktreeDir: string,
  baseSha: string,
): { copied: boolean; drifted: string[]; staleHost: string[]; error?: string } {
  const sourceModules = path.join(repoRoot, 'node_modules');
  const targetModules = path.join(worktreeDir, 'node_modules');
  if (!fs.existsSync(sourceModules)) return { copied: false, drifted: [], staleHost: [] };
  try {
    fs.lstatSync(targetModules);
    return { copied: false, drifted: ['node_modules'], staleHost: [] };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { copied: false, drifted: [], staleHost: [], error: (e as Error).message };
    }
  }

  const mismatchedLocks: Array<{ file: string; repo: FileReadResult; wt: FileReadResult }> = [];
  for (const lockfile of LOCKFILES) {
    const repo = readRegularFileBytes(path.join(repoRoot, lockfile));
    const wt = readRegularFileBytes(path.join(worktreeDir, lockfile));
    if (!lockfileEntriesMatch(lockfile, repo, wt)) mismatchedLocks.push({ file: lockfile, repo, wt });
  }
  const repoPkg = parsePackageDeps(readRegularFileBytes(path.join(repoRoot, 'package.json')));
  const wtPkg = parsePackageDeps(readRegularFileBytes(path.join(worktreeDir, 'package.json')));
  const pkgMismatch = repoPkg.kind === 'invalid' || wtPkg.kind === 'invalid' ||
    repoPkg.kind !== wtPkg.kind || (repoPkg.kind === 'ok' && wtPkg.kind === 'ok' && repoPkg.sig !== wtPkg.sig);

  if (mismatchedLocks.length > 0 || pkgMismatch) {
    const baseEntries = readBaseManifestEntries(repoRoot, baseSha);
    if (!baseEntries.ok) return { copied: false, drifted: [], staleHost: [], error: baseEntries.error };
    const drifted: string[] = [];
    const staleHost: string[] = [];
    for (const m of mismatchedLocks) {
      if (m.wt.kind === 'invalid') drifted.push(m.file);
      else if (m.repo.kind === 'invalid') staleHost.push(m.file);
      else {
        const base = baseEntries.map.get(m.file) ?? { kind: 'missing' };
        if (!lockfileEntriesMatch(m.file, m.wt, base)) drifted.push(m.file);
        else staleHost.push(m.file);
      }
    }
    if (pkgMismatch) {
      if (wtPkg.kind === 'invalid') drifted.push('package.json dependencies');
      else if (repoPkg.kind === 'invalid') staleHost.push('package.json dependencies');
      else {
        const basePkg = parsePackageDeps(baseEntries.map.get('package.json') ?? { kind: 'missing' });
        const matchesBase = basePkg.kind !== 'invalid' && wtPkg.kind === basePkg.kind &&
          (wtPkg.kind !== 'ok' || (basePkg.kind === 'ok' && wtPkg.sig === basePkg.sig));
        if (!matchesBase) drifted.push('package.json dependencies');
        else staleHost.push('package.json dependencies');
      }
    }
    return { copied: false, drifted, staleHost };
  }

  try {
    fs.cpSync(fs.realpathSync(sourceModules), targetModules, { recursive: true, verbatimSymlinks: true });
    return { copied: true, drifted: [], staleHost: [] };
  } catch (e) {
    return { copied: false, drifted: [], staleHost: [], error: (e as Error).message };
  }
}

function buildHostCloneEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_GIT_STRIP_KEYS) delete env[key];
  return env;
}

export function prepareIsolatedClone(
  repoRoot: string,
  scratchDir: string,
  worktreeDir: string,
  baseSha: string,
  headSha: string,
  mergedTreeSha: string,
  cloneEnv: NodeJS.ProcessEnv,
  normalizeSha: (v: string) => string | null,
): { ok: true; mergedCommitSha: string } | { ok: false; created: boolean; detail: string } {
  // Keep host process.env for host-side clone/fetch so container safe.directory config applies,
  // while disabling init templates and stripping ambient GIT_DIR/GIT_WORK_TREE overrides.
  const hostEnv = buildHostCloneEnv();
  const clone = gitRaw(scratchDir, ['clone', '--template=', '-q', '--no-checkout', '--no-hardlinks', '--', repoRoot, worktreeDir], GIT_TIMEOUT_MS, hostEnv);
  if (!clone.ok) return { ok: false, created: false, detail: `failed to create disposable clone: ${clone.err || clone.out}` };

  const hasBase = gitRaw(worktreeDir, ['cat-file', '-e', `${baseSha}^{commit}`], GIT_TIMEOUT_MS, cloneEnv).ok;
  const hasHead = gitRaw(worktreeDir, ['cat-file', '-e', `${headSha}^{commit}`], GIT_TIMEOUT_MS, cloneEnv).ok;
  if (!hasBase || !hasHead) {
    const fetchRes = gitRaw(worktreeDir, ['fetch', '--no-tags', '-q', '--', repoRoot, baseSha, headSha], GIT_TIMEOUT_MS, hostEnv);
    if (!fetchRes.ok) return { ok: false, created: true, detail: `failed to fetch pinned commits into disposable clone: ${fetchRes.err}` };
  }
  const rmOrigin = gitRaw(worktreeDir, ['remote', 'remove', 'origin'], GIT_TIMEOUT_MS, cloneEnv);
  if (!rmOrigin.ok) return { ok: false, created: true, detail: `failed to detach origin remote from disposable clone: ${rmOrigin.err}` };

  const cloneMtEnv = withGitConfigEnv(cloneEnv, MERGE_TREE_CONFIG_ENTRIES);
  const mt = gitRaw(worktreeDir, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha], GIT_TIMEOUT_MS, cloneMtEnv);
  const cloneTree = normalizeSha((mt.rawOut.split('\0')[0] ?? '').trim());
  if (!mt.ok || cloneTree !== mergedTreeSha) {
    return { ok: false, created: true, detail: `disposable clone merged tree mismatch (expected ${mergedTreeSha.slice(0, 12)}, got ${cloneTree ?? 'none'})` };
  }

  fs.appendFileSync(path.join(worktreeDir, '.git', 'config'), '\n[user]\n\tname = gstack preadmit\n\temail = preadmit@gstack.invalid\n');
  const commit = gitRaw(worktreeDir, ['commit-tree', mergedTreeSha, '-p', baseSha, '-p', headSha, '-m', 'gstack preadmit: merged-tree check'], GIT_TIMEOUT_MS, cloneEnv);
  const mergedCommitSha = commit.ok ? normalizeSha(commit.out) : null;
  if (!mergedCommitSha) return { ok: false, created: true, detail: `failed to build throwaway merge commit: ${commit.err}` };

  const checkout = gitRaw(worktreeDir, ['-c', 'core.autocrlf=false', 'checkout', '-q', '--detach', mergedCommitSha], GIT_TIMEOUT_MS, cloneEnv);
  if (!checkout.ok) return { ok: false, created: true, detail: `failed to check out merged commit ${mergedCommitSha.slice(0, 12)}: ${checkout.err}` };

  const headCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS, cloneEnv);
  const treeCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD^{tree}'], GIT_TIMEOUT_MS, cloneEnv);
  const statusCheck = gitRaw(worktreeDir, ['-c', 'core.autocrlf=false', 'status', '--porcelain'], GIT_TIMEOUT_MS, cloneEnv);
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
): { run: VerificationCommandResult; straysRemaining: boolean } {
  const timeoutMs = clampTimeoutMs(spec.timeoutMs ?? defaultTimeoutMs);
  const startedAt = Date.now();
  if (isDisallowedBunWrapper(spec.cmd)) {
    return {
      straysRemaining: false,
      run: {
        name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null,
        timed_out: false, ok: false, duration_ms: 0,
        output_tail: 'bunx is not permitted as a verification command; invoke bun directly',
      },
    };
  }
  const useBun = isBunExecutable(spec.cmd);
  if (useBun && overridesBunIsolation(spec.args)) {
    return {
      straysRemaining: false,
      run: {
        name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null,
        timed_out: false, ok: false, duration_ms: 0,
        output_tail: 'verification command may not override bun isolation flags (--config/-c/--env-file)',
      },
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
    straysRemaining: !straysCleared,
    run: {
      name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: r.status, signal: r.signal ?? null,
      timed_out: timedOut, ok, duration_ms: Date.now() - startedAt,
      output_tail: trimOutputTail(r.stdout ?? '', [r.stderr ?? '', extraErr].filter(Boolean).join('\n')),
    },
  };
}

export function runGuardedVerifyCommands(
  repoRoot: string,
  worktreeDir: string,
  verifyCommands: readonly VerifyCommandSpec[],
  verifyEnv: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
): {
  runs: VerificationCommandResult[];
  failedRun: VerificationCommandResult | null;
  setupError: string | null;
  tamperedPaths: string[];
  straysRemaining: boolean;
} {
  if (process.platform === 'linux') {
    const procErr = closeLandProc();
    if (procErr) {
      return {
        runs: [], failedRun: null,
        setupError: `cannot close parent /proc environment before verification (${procErr})`,
        tamperedPaths: [], straysRemaining: false,
      };
    }
  }
  // Ensure callerPathBeforeGuard is captured before guardLandGitDir rewrites process.env.PATH.
  getCallerPath();
  const guarded = guardLandGitDir(repoRoot);
  if (!guarded.ok) {
    return {
      runs: [], failedRun: null,
      setupError: `${guarded.detail}; verification did not run`,
      tamperedPaths: [], straysRemaining: false,
    };
  }
  lastGuardedPath = process.env.PATH;

  const runs: VerificationCommandResult[] = [];
  let failedRun: VerificationCommandResult | null = null;
  let tamperedPaths: string[] = [];
  let straysRemaining = false;
  try {
    for (const cmd of verifyCommands) {
      const outcome = runOneVerifyCommand(worktreeDir, cmd, verifyEnv, defaultTimeoutMs);
      runs.push(outcome.run);
      if (outcome.straysRemaining) {
        straysRemaining = true;
        processHasSurvivingStrays = true;
        markCheckoutTampered(repoRoot);
        failedRun = outcome.run;
        break;
      }
      if (!outcome.run.ok) { failedRun = outcome.run; break; }
    }
  } finally {
    tamperedPaths = guarded.guard.changed();
    if (tamperedPaths.length > 0) markCheckoutTampered(repoRoot);
  }
  return { runs, failedRun, setupError: null, tamperedPaths, straysRemaining };
}

export function formatTamperedDetail(repoRoot: string, tamperedPaths: readonly string[]): string {
  return `verification tampered with guarded host checkout paths: ${formatChangedGitPaths(repoRoot, tamperedPaths)}`;
}

function sha256Hex(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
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
 * Snapshot the trusted on-disk (type, execBit, sha256) of every tracked entry
 * in mergedTreeSha right after checkout, before any untrusted verify command
 * runs. Handles .gitattributes checkout transforms (eol=crlf, ident,
 * working-tree-encoding) without false failures while catching any mutation.
 */
export function snapshotWorktreeTrackedState(
  repoRoot: string,
  worktreeDir: string,
  mergedTreeSha: string,
): { ok: true; entries: TrackedPathEntry[] } | { ok: false; detail: string } {
  const ls = gitRaw(repoRoot, ['ls-tree', '-r', '-z', mergedTreeSha]);
  if (!ls.ok) return { ok: false, detail: `failed to read trusted merged tree ${mergedTreeSha.slice(0, 12)}: ${ls.err}` };

  const checkedDirs = new Set<string>();
  const entries: TrackedPathEntry[] = [];
  for (const rawEntry of ls.rawOut.split('\0').filter(Boolean)) {
    const tab = rawEntry.indexOf('\t');
    if (tab < 0) return { ok: false, detail: `malformed ls-tree entry: ${rawEntry}` };
    const [mode, type, oid] = rawEntry.slice(0, tab).split(' ');
    const relPath = rawEntry.slice(tab + 1);
    if (!mode || !type || !oid || !relPath) return { ok: false, detail: `incomplete ls-tree entry: ${rawEntry}` };
    const dirErr = verifyAncestorDirsReal(worktreeDir, relPath, checkedDirs);
    if (dirErr) return { ok: false, detail: dirErr };

    const fullPath = path.join(worktreeDir, ...relPath.split('/'));
    let st: fs.Stats;
    try { st = fs.lstatSync(fullPath); } catch (e) { return { ok: false, detail: `tracked path unreadable after checkout (${relPath}): ${(e as Error).message}` }; }

    if (mode === '160000') {
      if (!st.isDirectory()) return { ok: false, detail: `gitlink path is not a directory: ${relPath}` };
      entries.push({ relPath, kind: 'gitlink' });
      continue;
    }
    if (mode === '120000') {
      let raw: Buffer;
      try {
        if (st.isSymbolicLink()) raw = fs.readlinkSync(fullPath, { encoding: 'buffer' });
        else if (process.platform === 'win32' && st.isFile()) raw = fs.readFileSync(fullPath);
        else return { ok: false, detail: `tracked symlink invalid after checkout: ${relPath}` };
      } catch (e) {
        return { ok: false, detail: `tracked symlink unreadable after checkout (${relPath}): ${(e as Error).message}` };
      }
      if (hashGitBlob(raw, oid.length) !== oid) return { ok: false, detail: `tracked symlink blob mismatch after checkout: ${relPath}` };
      entries.push({ relPath, kind: 'symlink', isSymlink: st.isSymbolicLink(), sha256: sha256Hex(raw) });
      continue;
    }
    if (!st.isFile()) return { ok: false, detail: `tracked file is not a regular file after checkout: ${relPath}` };
    const execBit = process.platform !== 'win32' ? (st.mode & 0o111) !== 0 : null;
    if (execBit !== null && execBit !== (mode === '100755')) {
      return { ok: false, detail: `tracked file mode mismatch after checkout: ${relPath}` };
    }
    let data: Buffer;
    try { data = fs.readFileSync(fullPath); } catch (e) { return { ok: false, detail: `tracked file unreadable after checkout (${relPath}): ${(e as Error).message}` }; }
    entries.push({ relPath, kind: 'file', execBit, sha256: sha256Hex(data) });
  }
  return { ok: true, entries };
}

/**
 * Verify HEAD and every tracked working-tree entry against the trusted
 * pre-verify snapshot without spawning git or trusting the clone's mutable index.
 */
export function verifyWorktreeUnmutated(
  worktreeDir: string,
  mergedCommitSha: string,
  snapshot: readonly TrackedPathEntry[],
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

  const checkedDirs = new Set<string>();
  for (const entry of snapshot) {
    const dirErr = verifyAncestorDirsReal(worktreeDir, entry.relPath, checkedDirs);
    if (dirErr) return failIntegrity(dirErr);

    const fullPath = path.join(worktreeDir, ...entry.relPath.split('/'));
    let st: fs.Stats;
    try { st = fs.lstatSync(fullPath); } catch (e) { return failIntegrity(`tracked path unreadable or missing (${entry.relPath}): ${(e as Error).message}`); }

    if (entry.kind === 'gitlink') {
      if (!st.isDirectory()) return failIntegrity(`gitlink path is not a directory: ${entry.relPath}`);
      continue;
    }
    if (entry.kind === 'symlink') {
      let raw: Buffer;
      try {
        if (entry.isSymlink && st.isSymbolicLink()) raw = fs.readlinkSync(fullPath, { encoding: 'buffer' });
        else if (!entry.isSymlink && st.isFile()) raw = fs.readFileSync(fullPath);
        else return failIntegrity(`tracked symlink replaced: ${entry.relPath}`);
      } catch (e) {
        return failIntegrity(`tracked symlink unreadable (${entry.relPath}): ${(e as Error).message}`);
      }
      if (sha256Hex(raw) !== entry.sha256) return failIntegrity(`tracked symlink modified: ${entry.relPath}`);
      continue;
    }
    if (!st.isFile()) return failIntegrity(`tracked file replaced by non-file: ${entry.relPath}`);
    if (entry.execBit !== null && ((st.mode & 0o111) !== 0) !== entry.execBit) {
      return failIntegrity(`tracked file mode changed: ${entry.relPath}`);
    }
    let data: Buffer;
    try { data = fs.readFileSync(fullPath); } catch (e) { return failIntegrity(`tracked file unreadable (${entry.relPath}): ${(e as Error).message}`); }
    if (sha256Hex(data) !== entry.sha256) return failIntegrity(`tracked file modified: ${entry.relPath}`);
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
