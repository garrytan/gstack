/**
 * Disposable clone isolation, scrubbed command execution, host-checkout
 * tamper guards, durable cross-process tamper holds, and pre-verify worktree
 * snapshot integrity checks for merge-queue pre-admission.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { changedCheckouts, closeLandProc, formatChangedGitPaths, guardLandGitDir, killStrays } from '../../lib/land-merged-checks';
import { spawnSync } from '../../lib/spawn-sync';
import { resolveStateRoot } from '../../lib/state-root';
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
const DEP_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces', 'overrides', 'patchedDependencies', 'resolutions'] as const;
const SAFE_VERIFY_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
] as const;
const MERGE_TREE_CONFIG_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ['merge.renormalize', 'false'], ['merge.default', ''],
  ['merge.conflictStyle', 'merge'], ['merge.directoryRenames', 'conflict'],
  ['merge.renameLimit', '0'], ['core.autocrlf', 'false'],
  ['core.attributesFile', '/dev/null'], ['diff.algorithm', 'myers'],
  ['diff.renames', 'true'], ['diff.renameLimit', '0'], ['diff.external', ''],
];
const HOST_GIT_STRIP_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SUPER_PREFIX',
] as const;

let lastGuardedPath: string | undefined;
let callerPathBeforeGuard: string | undefined;
let processHasSurvivingStrays = false;
let processHasGlobalTamper = false;

export interface GitResult { ok: boolean; out: string; rawOut: string; err: string; status: number | null }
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
  if (process.env.PATH !== lastGuardedPath) callerPathBeforeGuard = process.env.PATH;
  return callerPathBeforeGuard;
}

function realOrResolve(target: string): string {
  const abs = path.resolve(target);
  try { return fs.realpathSync(abs); } catch { return abs; }
}

function addWithReal(set: Set<string>, target: string): void {
  const abs = path.resolve(target);
  set.add(abs);
  try { set.add(fs.realpathSync(abs)); } catch { /* may not exist */ }
}

/** Matches lib/ship-queue-land-direct.ts warmTamperMarkerPath without pulling in queue runtime imports. */
export function checkoutTamperMarkerPath(root: string): string {
  const hash = crypto.createHash('sha256').update(realOrResolve(root)).digest('hex').slice(0, 32);
  return path.join(resolveStateRoot(), 'ship-queue', 'warm-tamper', `${hash}.json`);
}

function globalTamperMarkerPath(): string {
  return path.join(resolveStateRoot(), 'ship-queue', 'warm-tamper', 'global.json');
}

/** Discover ancestor paths plus pure-fs gitdir/commondir roots without spawning git. */
function discoverGitRoots(dir: string): string[] {
  const roots = new Set<string>();
  const seeds = new Set<string>();
  addWithReal(seeds, dir);
  for (const start of seeds) {
    for (let cur = start; ; cur = path.dirname(cur)) {
      roots.add(cur);
      const dotGit = path.join(cur, '.git');
      try {
        const st = fs.lstatSync(dotGit);
        if (st.isDirectory()) addWithReal(roots, dotGit);
        else if (st.isFile()) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
          if (m?.[1]) {
            const gitDir = path.resolve(cur, m[1]);
            addWithReal(roots, gitDir);
            const cd = (() => { try { return fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim(); } catch { return ''; } })();
            if (cd) {
              const commonDir = path.resolve(gitDir, cd);
              addWithReal(roots, commonDir);
              if (path.basename(commonDir) === '.git') addWithReal(roots, path.dirname(commonDir));
            }
          }
        }
      } catch { /* no .git at this ancestor */ }
      if (path.dirname(cur) === cur) break;
    }
  }
  return [...roots];
}

function readTamperMarker(file: string): string | null {
  let raw: string;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return `tamper hold marker ${file} is not a regular file`;
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : `cannot read tamper hold marker ${file}: ${(e as Error).message}`;
  }
  try {
    const parsed = JSON.parse(raw) as { reason?: unknown };
    if (typeof parsed.reason === 'string' && parsed.reason) return parsed.reason;
  } catch { /* corrupt hold file still fails closed */ }
  return `durable tamper hold active at ${file}`;
}

function writeTamperMarker(file: string, root: string, reason: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ root, reason, at: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  } catch { /* in-memory tamper flags still enforce fail-closed */ }
}

function isPathInside(target: string, parent: string): boolean {
  const rel = path.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function recordTamperHold(repoRoot: string, gitCommonDir: string | null, tamperedPaths: readonly string[], reason: string, straysRemaining: boolean): void {
  const holdRoots = new Set<string>();
  addWithReal(holdRoots, repoRoot);
  if (gitCommonDir) {
    addWithReal(holdRoots, gitCommonDir);
    if (path.basename(gitCommonDir) === '.git') addWithReal(holdRoots, path.dirname(gitCommonDir));
  }
  const written = new Set<string>();
  for (const r of holdRoots) {
    changedCheckouts.add(r);
    const marker = checkoutTamperMarkerPath(r);
    if (!written.has(marker)) { written.add(marker); writeTamperMarker(marker, r, reason); }
  }
  const repoReal = realOrResolve(repoRoot);
  const commonReal = gitCommonDir ? realOrResolve(gitCommonDir) : null;
  if (straysRemaining || tamperedPaths.some(p => { const pr = realOrResolve(p); return !isPathInside(pr, repoReal) && (!commonReal || !isPathInside(pr, commonReal)); })) {
    processHasGlobalTamper = true;
    writeTamperMarker(globalTamperMarkerPath(), repoReal, reason);
  }
}

/** Fail closed before any host git command if an in-memory or durable tamper hold is active. */
export function checkHostCheckoutBlocked(dir: string): string | null {
  if (processHasSurvivingStrays) return 'refusing to run git: an earlier verification left surviving stray child processes in this process';
  if (processHasGlobalTamper) return 'refusing to run git: an earlier verification tampered with host-global config or executables';
  const globalHold = readTamperMarker(globalTamperMarkerPath());
  if (globalHold) return `refusing to run git: durable global tamper hold is active (${globalHold}); inspect and restore host config/tools and remove ${globalTamperMarkerPath()}`;
  const roots = discoverGitRoots(dir);
  const rootSet = new Set(roots);
  for (const blocked of changedCheckouts) {
    if (rootSet.has(blocked) || rootSet.has(realOrResolve(blocked))) {
      return `refusing to run git: checkout ${blocked} was previously tampered with during verification; inspect and restore guarded paths before retrying`;
    }
  }
  const checked = new Set<string>();
  for (const r of roots) {
    const marker = checkoutTamperMarkerPath(r);
    if (checked.has(marker)) continue;
    checked.add(marker);
    const hold = readTamperMarker(marker);
    if (hold) return `refusing to run git: durable tamper hold is active for ${r} (${hold}); inspect and restore guarded paths and remove ${marker}`;
  }
  return null;
}

function buildHostCloneEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of HOST_GIT_STRIP_KEYS) delete env[key];
  return env;
}

export function gitRaw(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): GitResult {
  const useEnv: NodeJS.ProcessEnv = { ...(env ?? buildHostCloneEnv()), LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0' };
  const r = spawnSync(toolPath('git', useEnv.PATH), [...NO_HOOKS, ...args], {
    cwd, env: useEnv, encoding: 'utf8', timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER,
  });
  const rawOut = r.stdout ?? '';
  return {
    ok: r.status === 0 && !r.error, out: rawOut.replace(/\r?\n$/, ''), rawOut,
    err: (r.stderr || (r.error ? r.error.message : '')).trim(), status: r.status,
  };
}

function gitRawBuffer(cwd: string, args: string[], input?: string, timeoutMs = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): { ok: boolean; data: Buffer; err: string } {
  const useEnv: NodeJS.ProcessEnv = { ...(env ?? buildHostCloneEnv()), LC_ALL: 'C', LANG: 'C', GIT_TERMINAL_PROMPT: '0' };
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
  return populateSafeVerifyEnv({ HOME: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' });
}

function withGitConfigEnv(baseEnv: NodeJS.ProcessEnv, entries: ReadonlyArray<readonly [string, string]>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, val], idx) => { env[`GIT_CONFIG_KEY_${idx}`] = key; env[`GIT_CONFIG_VALUE_${idx}`] = val; });
  return env;
}

/**
 * Run git merge-tree inside a throwaway bare git directory pointing at
 * repoRoot's objects via GIT_ALTERNATE_OBJECT_DIRECTORIES with scrubbed env and
 * disabled global/system config (copying shallow boundaries when present).
 */
export function runIsolatedMergeTree(repoRoot: string, baseSha: string, headSha: string): GitResult {
  const scrubbed = buildScrubbedGitEnv();
  const objRes = gitRaw(repoRoot, ['-c', 'safe.directory=*', 'rev-parse', '--path-format=absolute', '--git-path', 'objects'], GIT_TIMEOUT_MS, scrubbed);
  if (!objRes.ok || !objRes.out) return { ok: false, out: '', rawOut: '', err: objRes.err || 'failed resolving repository object directory', status: objRes.status };
  const fmtRes = gitRaw(repoRoot, ['-c', 'safe.directory=*', 'rev-parse', '--show-object-format'], GIT_TIMEOUT_MS, scrubbed);
  const objectFormat = fmtRes.ok && fmtRes.out ? fmtRes.out : 'sha1';
  const shallowRes = gitRaw(repoRoot, ['-c', 'safe.directory=*', 'rev-parse', '--path-format=absolute', '--git-path', 'shallow'], GIT_TIMEOUT_MS, scrubbed);

  let sandboxDir: string;
  try { sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-preadmit-mt-')); }
  catch (e) { return { ok: false, out: '', rawOut: '', err: `failed creating merge-tree sandbox: ${(e as Error).message}`, status: null }; }
  try {
    const init = gitRaw(sandboxDir, ['init', '--bare', '--template=', `--object-format=${objectFormat}`, '-q', sandboxDir], GIT_TIMEOUT_MS, scrubbed);
    if (!init.ok) return { ok: false, out: '', rawOut: '', err: init.err || 'failed initializing bare merge-tree sandbox', status: init.status };
    if (shallowRes.ok && shallowRes.out) {
      try {
        if (fs.lstatSync(shallowRes.out).isFile()) fs.copyFileSync(shallowRes.out, path.join(sandboxDir, 'shallow'));
      } catch { /* non-shallow repo */ }
    }
    const mtEnv = withGitConfigEnv({ ...scrubbed, GIT_DIR: sandboxDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: objRes.out }, MERGE_TREE_CONFIG_ENTRIES);
    return gitRaw(sandboxDir, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha], GIT_TIMEOUT_MS, mtEnv);
  } finally {
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function trimOutputTail(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  if (!combined) return '';
  const tail = combined.split(/\r?\n/).slice(-OUTPUT_TAIL_LINES).join('\n');
  return tail.length > OUTPUT_TAIL_CHARS ? tail.slice(-OUTPUT_TAIL_CHARS) : tail;
}

const isBunExecutable = (cmd: string) => { const b = path.basename(cmd).toLowerCase(); return b === 'bun' || b === 'bun.exe'; };
const isDisallowedBunWrapper = (cmd: string) => { const b = path.basename(cmd).toLowerCase(); return b === 'bunx' || b === 'bunx.exe'; };

export function overridesBunIsolation(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--config' || arg.startsWith('--config=') || arg === '--env-file' || arg.startsWith('--env-file=') || arg.startsWith('-c')) return true;
  }
  return false;
}

export function buildVerifyEnv(scratchDir: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const homeDir = path.join(scratchDir, 'home');
  const tmpDir = path.join(scratchDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const env = populateSafeVerifyEnv({
    HOME: homeDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    ...(process.platform === 'win32' ? { USERPROFILE: homeDir } : {}),
  });
  if (extraEnv) Object.assign(env, extraEnv);
  return env;
}

type FileReadResult = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'file'; data: Buffer };

function readRegularFileBytes(file: string): FileReadResult {
  let st: fs.Stats;
  try { st = fs.lstatSync(file); }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'invalid' }; }
  if (!st.isFile()) return { kind: 'invalid' };
  try { return { kind: 'file', data: fs.readFileSync(file) }; } catch { return { kind: 'invalid' }; }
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
  } catch { return { kind: 'invalid' }; }
}

function readBaseManifestEntries(repoRoot: string, baseSha: string): { ok: true; map: Map<string, FileReadResult> } | { ok: false; error: string } {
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
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { copied: false, drifted: [], staleHost: [], error: (e as Error).message };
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
      else if (!lockfileEntriesMatch(m.file, m.wt, baseEntries.map.get(m.file) ?? { kind: 'missing' })) drifted.push(m.file);
      else staleHost.push(m.file);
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

export function prepareIsolatedClone(
  repoRoot: string, scratchDir: string, worktreeDir: string,
  baseSha: string, headSha: string, mergedTreeSha: string,
  cloneEnv: NodeJS.ProcessEnv, normalizeSha: (v: string) => string | null,
): { ok: true; mergedCommitSha: string } | { ok: false; created: boolean; detail: string } {
  const clone = gitRaw(scratchDir, ['-c', 'safe.directory=*', 'clone', '--template=', '--origin', 'origin', '-q', '--no-checkout', '--no-hardlinks', '--', repoRoot, worktreeDir], GIT_TIMEOUT_MS, cloneEnv);
  if (!clone.ok) return { ok: false, created: false, detail: `failed to create disposable clone: ${clone.err || clone.out}` };
  if (!gitRaw(worktreeDir, ['cat-file', '-e', `${baseSha}^{commit}`], GIT_TIMEOUT_MS, cloneEnv).ok || !gitRaw(worktreeDir, ['cat-file', '-e', `${headSha}^{commit}`], GIT_TIMEOUT_MS, cloneEnv).ok) {
    const fetchRes = gitRaw(worktreeDir, ['-c', 'safe.directory=*', 'fetch', '--no-tags', '-q', '--', repoRoot, baseSha, headSha], GIT_TIMEOUT_MS, cloneEnv);
    if (!fetchRes.ok) return { ok: false, created: true, detail: `failed to fetch pinned commits into disposable clone: ${fetchRes.err}` };
  }
  const rmOrigin = gitRaw(worktreeDir, ['remote', 'remove', 'origin'], GIT_TIMEOUT_MS, cloneEnv);
  if (!rmOrigin.ok) return { ok: false, created: true, detail: `failed to detach origin remote from disposable clone: ${rmOrigin.err}` };
  const mt = gitRaw(worktreeDir, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha], GIT_TIMEOUT_MS, withGitConfigEnv(cloneEnv, MERGE_TREE_CONFIG_ENTRIES));
  const cloneTree = normalizeSha((mt.rawOut.split('\0')[0] ?? '').trim());
  if (!mt.ok || cloneTree !== mergedTreeSha) return { ok: false, created: true, detail: `disposable clone merged tree mismatch (expected ${mergedTreeSha.slice(0, 12)}, got ${cloneTree ?? 'none'})` };
  fs.appendFileSync(path.join(worktreeDir, '.git', 'config'), '\n[user]\n\tname = gstack preadmit\n\temail = preadmit@gstack.invalid\n');
  const commit = gitRaw(worktreeDir, ['commit-tree', mergedTreeSha, '-p', baseSha, '-p', headSha, '-m', 'gstack preadmit: merged-tree check'], GIT_TIMEOUT_MS, cloneEnv);
  const mergedCommitSha = commit.ok ? normalizeSha(commit.out) : null;
  if (!mergedCommitSha) return { ok: false, created: true, detail: `failed to build throwaway merge commit: ${commit.err}` };
  const checkout = gitRaw(worktreeDir, ['-c', 'core.autocrlf=false', 'checkout', '-q', '--detach', mergedCommitSha], GIT_TIMEOUT_MS, cloneEnv);
  if (!checkout.ok) return { ok: false, created: true, detail: `failed to check out merged commit ${mergedCommitSha.slice(0, 12)}: ${checkout.err}` };
  const headCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD'], GIT_TIMEOUT_MS, cloneEnv);
  const treeCheck = gitRaw(worktreeDir, ['rev-parse', 'HEAD^{tree}'], GIT_TIMEOUT_MS, cloneEnv);
  const indexCheck = gitRaw(worktreeDir, ['diff-index', '--cached', '--quiet', 'HEAD'], GIT_TIMEOUT_MS, cloneEnv);
  const untrackedCheck = gitRaw(worktreeDir, ['ls-files', '--others', '--exclude-standard'], GIT_TIMEOUT_MS, cloneEnv);
  if (!headCheck.ok || normalizeSha(headCheck.out) !== mergedCommitSha || !treeCheck.ok || normalizeSha(treeCheck.out) !== mergedTreeSha || !indexCheck.ok || !untrackedCheck.ok || untrackedCheck.out.length > 0) {
    return { ok: false, created: true, detail: `disposable clone integrity mismatch after checkout (head=${headCheck.out || 'none'})` };
  }
  return { ok: true, mergedCommitSha };
}

const sha256Hex = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

function expandSymlinkHops(paths: readonly string[]): string[] {
  const out = [...paths];
  for (let p of [...out]) {
    for (let hop = 0; hop < 40; hop += 1) {
      try { p = path.resolve(fs.realpathSync(path.dirname(p)), fs.readlinkSync(p)); } catch { break; }
      out.push(p);
    }
  }
  return [...new Set(out)];
}

type GuardEntry = { mode: number; link?: string; sha256?: string };

function snapshotGuardPaths(tops: readonly string[]): Map<string, GuardEntry> {
  const state = new Map<string, GuardEntry>();
  const walk = (p: string) => {
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    const entry: GuardEntry = { mode: st.mode };
    state.set(p, entry);
    try {
      if (st.isSymbolicLink()) entry.link = fs.readlinkSync(p);
      else if (st.isFile()) entry.sha256 = sha256Hex(fs.readFileSync(p));
      else if (st.isDirectory()) for (const name of fs.readdirSync(p)) walk(path.join(p, name));
    } catch { /* unreadable/special file recorded by mode */ }
  };
  for (const top of tops) walk(top);
  return state;
}

function diffGuardMaps(before: Map<string, GuardEntry>, after: Map<string, GuardEntry>): string[] {
  const same = (a?: GuardEntry, b?: GuardEntry) => !!a && !!b && a.mode === b.mode && a.link === b.link && a.sha256 === b.sha256;
  return [...new Set([...before.keys(), ...after.keys()])].filter(p => !same(before.get(p), after.get(p))).sort();
}

/** Content-hash a directory tree (e.g. host node_modules) plus top-level symlink hops without following nested symlinks. */
function hashPathTree(target: string): string {
  const h = crypto.createHash('sha256');
  for (const hop of expandSymlinkHops([target])) {
    h.update(`hop:${hop}\0`);
    try {
      const st = fs.lstatSync(hop);
      h.update(`${st.mode}\0`);
      if (st.isSymbolicLink()) h.update(fs.readlinkSync(hop, { encoding: 'buffer' }));
    } catch (e) { h.update(`err:${(e as NodeJS.ErrnoException).code ?? 'ERR'}\0`); }
  }
  let root: string;
  try {
    const st = fs.lstatSync(target);
    if (!st.isDirectory() && !st.isSymbolicLink()) return h.digest('hex');
    root = fs.realpathSync(target);
    if (!fs.lstatSync(root).isDirectory()) return h.digest('hex');
  } catch { return h.digest('hex'); }
  const walk = (dir: string, relPrefix: string) => {
    let names: string[];
    try { names = fs.readdirSync(dir).sort(); } catch (e) { h.update(`derr:${relPrefix}:${(e as NodeJS.ErrnoException).code ?? 'ERR'}\0`); return; }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st: fs.Stats;
      try { st = fs.lstatSync(full); } catch (e) { h.update(`serr:${rel}:${(e as NodeJS.ErrnoException).code ?? 'ERR'}\0`); continue; }
      h.update(`e:${rel}:${st.mode}\0`);
      if (st.isSymbolicLink()) { try { h.update(fs.readlinkSync(full, { encoding: 'buffer' })); } catch { h.update('lerr'); } }
      else if (st.isFile()) { try { h.update(fs.readFileSync(full)); } catch { h.update('ferr'); } }
      else if (st.isDirectory()) walk(full, rel);
    }
  };
  walk(root, '');
  return h.digest('hex');
}

function guardExtraPreadmitSurfaces(
  repoRoot: string,
  worktreeDir: string,
  verifyCommands: readonly VerifyCommandSpec[],
  verifyEnv: NodeJS.ProcessEnv,
): { ok: true; gitCommonDir: string; changed: () => string[] } | { ok: false; detail: string } {
  const dirsRes = gitRaw(repoRoot, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  const [gitDir, gitCommonDir] = dirsRes.ok ? dirsRes.out.split('\n').filter(Boolean) : [];
  if (!gitDir || !gitCommonDir) return { ok: false, detail: 'cannot resolve repository git-dir/git-common-dir for tamper guard' };

  const execPaths: string[] = [process.execPath];
  for (const spec of verifyCommands) {
    if (isBunExecutable(spec.cmd) || isDisallowedBunWrapper(spec.cmd)) continue;
    const resolved = spec.cmd.includes('/') || spec.cmd.includes('\\')
      ? path.resolve(worktreeDir, spec.cmd)
      : Bun.which(spec.cmd, { PATH: verifyEnv.PATH ?? '' });
    if (resolved) execPaths.push(resolved);
  }
  const refTargets = [
    path.join(gitDir, 'HEAD'), path.join(gitCommonDir, 'HEAD'),
    path.join(gitCommonDir, 'packed-refs'), path.join(gitCommonDir, 'info', 'attributes'),
    path.join(gitCommonDir, 'info', 'exclude'), path.join(gitCommonDir, 'refs'),
    ...(gitDir !== gitCommonDir ? [path.join(gitDir, 'refs'), path.join(gitDir, 'info', 'attributes'), path.join(gitDir, 'info', 'exclude')] : []),
  ];
  const tops = expandSymlinkHops([...execPaths, ...refTargets]);
  const savedMap = snapshotGuardPaths(tops);
  const hostModules = path.join(repoRoot, 'node_modules');
  const savedModulesHash = hashPathTree(hostModules);
  return {
    ok: true,
    gitCommonDir,
    changed() {
      const diffs = diffGuardMaps(savedMap, snapshotGuardPaths(tops));
      if (hashPathTree(hostModules) !== savedModulesHash) diffs.push(hostModules);
      return diffs;
    },
  };
}

function callGuardLandGitDirSafely(repoRoot: string): ReturnType<typeof guardLandGitDir> {
  const callerPath = getCallerPath();
  if (lastGuardedPath !== undefined && process.env.PATH === lastGuardedPath && callerPath !== undefined) process.env.PATH = callerPath;
  const savedEnv: Array<[string, string | undefined]> = HOST_GIT_STRIP_KEYS.map(k => [k, process.env[k]]);
  for (const key of HOST_GIT_STRIP_KEYS) delete process.env[key];
  try { return guardLandGitDir(repoRoot); }
  finally {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function runOneVerifyCommand(
  worktreeDir: string,
  spec: VerifyCommandSpec,
  env: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
): { run: VerificationCommandResult; straysRemaining: boolean } {
  const timeoutMs = clampTimeoutMs(spec.timeoutMs ?? defaultTimeoutMs);
  const startedAt = Date.now();
  const reject = (msg: string) => ({
    straysRemaining: false,
    run: { name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null, timed_out: false, ok: false, duration_ms: 0, output_tail: msg },
  });
  if (isDisallowedBunWrapper(spec.cmd)) return reject('bunx is not permitted as a verification command; invoke bun directly');
  const useBun = isBunExecutable(spec.cmd);
  if (useBun && overridesBunIsolation(spec.args)) return reject('verification command may not override bun isolation flags (--config/-c/--env-file)');
  const group = process.platform !== 'win32';
  const spawnOpts = {
    cwd: worktreeDir, env, encoding: 'utf8' as const, timeout: timeoutMs,
    killSignal: 'SIGKILL' as const, maxBuffer: VERIFY_MAX_BUFFER, detached: group,
  };
  const r = useBun ? spawnSync(process.execPath, [...bunIsolationArgs(), ...spec.args], spawnOpts) : spawnSync(spec.cmd, spec.args, spawnOpts);
  if (group && r.pid) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* group already exited */ } }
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
): { runs: VerificationCommandResult[]; failedRun: VerificationCommandResult | null; setupError: string | null; tamperedPaths: string[]; straysRemaining: boolean } {
  const setupFail = (msg: string) => ({ runs: [], failedRun: null, setupError: msg, tamperedPaths: [], straysRemaining: false });
  if (process.platform === 'linux') {
    const procErr = closeLandProc();
    if (procErr) return setupFail(`cannot close parent /proc environment before verification (${procErr})`);
  }
  const guarded = callGuardLandGitDirSafely(repoRoot);
  if (!guarded.ok) return setupFail(`${guarded.detail}; verification did not run`);
  lastGuardedPath = process.env.PATH;

  const extraGuard = guardExtraPreadmitSurfaces(repoRoot, worktreeDir, verifyCommands, verifyEnv);
  if (!extraGuard.ok) return setupFail(`${extraGuard.detail}; verification did not run`);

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
        failedRun = outcome.run;
        break;
      }
      if (!outcome.run.ok) { failedRun = outcome.run; break; }
    }
  } finally {
    tamperedPaths = [...new Set([...guarded.guard.changed(), ...extraGuard.changed()])].sort();
    if (tamperedPaths.length > 0 || straysRemaining) {
      const reason = [
        tamperedPaths.length > 0 ? formatTamperedDetail(repoRoot, tamperedPaths) : '',
        straysRemaining ? 'surviving stray child processes could not be stopped' : '',
      ].filter(Boolean).join('; ');
      recordTamperHold(repoRoot, extraGuard.gitCommonDir, tamperedPaths, reason, straysRemaining);
    }
  }
  return { runs, failedRun, setupError: null, tamperedPaths, straysRemaining };
}

export function formatTamperedDetail(repoRoot: string, tamperedPaths: readonly string[]): string {
  return `verification tampered with guarded host checkout paths: ${formatChangedGitPaths(repoRoot, tamperedPaths)}`;
}

function hashGitBlob(data: Buffer, oidLen: number): string {
  const h = crypto.createHash(oidLen === 64 ? 'sha256' : 'sha1');
  h.update(`blob ${data.length}\0`);
  h.update(data);
  return h.digest('hex');
}

function failIntegrity(detail: string): VerificationCommandResult {
  return { name: 'worktree-integrity', cmd: 'git', args: ['ls-tree', '-r', '-z'], exit_code: 1, signal: null, timed_out: false, ok: false, duration_ms: 0, output_tail: detail };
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

function readSymlinkRaw(fullPath: string, st: fs.Stats, allowWinFile: boolean): { ok: true; raw: Buffer } | { ok: false; err: string } {
  try {
    if (st.isSymbolicLink()) return { ok: true, raw: fs.readlinkSync(fullPath, { encoding: 'buffer' }) };
    if (allowWinFile && st.isFile()) return { ok: true, raw: fs.readFileSync(fullPath) };
    return { ok: false, err: 'not a symlink' };
  } catch (e) { return { ok: false, err: (e as Error).message }; }
}

/** Snapshot trusted on-disk (type, execBit, sha256) of every tracked entry in mergedTreeSha right after checkout. */
export function snapshotWorktreeTrackedState(worktreeDir: string, mergedTreeSha: string, cloneEnv: NodeJS.ProcessEnv): { ok: true; entries: TrackedPathEntry[] } | { ok: false; detail: string } {
  const ls = gitRaw(worktreeDir, ['ls-tree', '-r', '-z', mergedTreeSha], GIT_TIMEOUT_MS, cloneEnv);
  if (!ls.ok) return { ok: false, detail: `failed to read merged tree ${mergedTreeSha.slice(0, 12)}: ${ls.err}` };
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
    } else if (mode === '120000') {
      const sym = readSymlinkRaw(fullPath, st, process.platform === 'win32');
      if (!sym.ok) return { ok: false, detail: `tracked symlink invalid after checkout (${relPath}): ${sym.err}` };
      if (hashGitBlob(sym.raw, oid.length) !== oid) return { ok: false, detail: `tracked symlink blob mismatch after checkout: ${relPath}` };
      entries.push({ relPath, kind: 'symlink', isSymlink: st.isSymbolicLink(), sha256: sha256Hex(sym.raw) });
    } else {
      if (!st.isFile()) return { ok: false, detail: `tracked file is not a regular file after checkout: ${relPath}` };
      const execBit = process.platform !== 'win32' ? (st.mode & 0o111) !== 0 : null;
      if (execBit !== null && execBit !== (mode === '100755')) return { ok: false, detail: `tracked file mode mismatch after checkout: ${relPath}` };
      try { entries.push({ relPath, kind: 'file', execBit, sha256: sha256Hex(fs.readFileSync(fullPath)) }); }
      catch (e) { return { ok: false, detail: `tracked file unreadable after checkout (${relPath}): ${(e as Error).message}` }; }
    }
  }
  return { ok: true, entries };
}

/** Verify HEAD and every tracked working-tree entry against the pre-verify snapshot without spawning git. */
export function verifyWorktreeUnmutated(worktreeDir: string, mergedCommitSha: string, snapshot: readonly TrackedPathEntry[]): VerificationCommandResult | null {
  try {
    if (!fs.lstatSync(path.join(worktreeDir, '.git')).isDirectory()) return failIntegrity('isolated .git directory was replaced');
    const headPath = path.join(worktreeDir, '.git', 'HEAD');
    if (!fs.lstatSync(headPath).isFile()) return failIntegrity('isolated .git/HEAD is not a regular file');
    const headText = fs.readFileSync(headPath, 'utf8').trim().toLowerCase();
    if (headText !== mergedCommitSha) return failIntegrity(`HEAD moved from ${mergedCommitSha.slice(0, 12)} to ${headText || 'empty'}`);
  } catch (e) { return failIntegrity(`failed reading isolated HEAD: ${(e as Error).message}`); }

  const checkedDirs = new Set<string>();
  for (const entry of snapshot) {
    const dirErr = verifyAncestorDirsReal(worktreeDir, entry.relPath, checkedDirs);
    if (dirErr) return failIntegrity(dirErr);
    const fullPath = path.join(worktreeDir, ...entry.relPath.split('/'));
    let st: fs.Stats;
    try { st = fs.lstatSync(fullPath); } catch (e) { return failIntegrity(`tracked path unreadable or missing (${entry.relPath}): ${(e as Error).message}`); }
    if (entry.kind === 'gitlink') {
      if (!st.isDirectory()) return failIntegrity(`gitlink path is not a directory: ${entry.relPath}`);
    } else if (entry.kind === 'symlink') {
      const sym = readSymlinkRaw(fullPath, st, !entry.isSymlink);
      if (!sym.ok || (entry.isSymlink && !st.isSymbolicLink())) return failIntegrity(`tracked symlink replaced or unreadable (${entry.relPath}): ${sym.ok ? 'replaced' : sym.err}`);
      if (sha256Hex(sym.raw) !== entry.sha256) return failIntegrity(`tracked symlink modified: ${entry.relPath}`);
    } else {
      if (!st.isFile()) return failIntegrity(`tracked file replaced by non-file: ${entry.relPath}`);
      if (entry.execBit !== null && ((st.mode & 0o111) !== 0) !== entry.execBit) return failIntegrity(`tracked file mode changed: ${entry.relPath}`);
      try { if (sha256Hex(fs.readFileSync(fullPath)) !== entry.sha256) return failIntegrity(`tracked file modified: ${entry.relPath}`); }
      catch (e) { return failIntegrity(`tracked file unreadable (${entry.relPath}): ${(e as Error).message}`); }
    }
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
