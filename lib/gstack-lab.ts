/**
 * gstack-lab — opt-in zero-eval experimental gstack switcher.
 *
 * Core invariant: rolling back the tool must NEVER roll back user work, git
 * history, or stable setup/review state. Each lab is a standalone git clone
 * (never a worktree) with fail-closed push locks, isolated ./setup --lab-mode
 * directories, zero background auto-updates, and zero automatic upstream
 * submission. Activation uses scoped child execution (`run <name> -- <cmd>`)
 * or mode-0600 dot-source launch/rollback files (`. <file>`) — never `eval`.
 *
 * Trust boundary: the local user owns `GSTACK_LABS_ROOT/<name>/`. Isolation
 * checks guard against accidental git worktrees, inherited `GIT_*` overrides,
 * global `core.hooksPath`, `core.worktree`, and symlinks on managed lab paths —
 * not a hostile local user mutating arbitrary `.git/*` internals inside their
 * own lab directory.
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from './headless-artifacts';
import { GIT_SHA40_RE, isValidLabName, LAB_ACTIVE_ENV, LAB_HEAD_ENV, resolveToolProvenance } from './lab-provenance';
import { runScriptSync } from './script-invocation';
import { spawnSync } from './spawn-sync';
import { readConfigKey, resolveStateRoot } from './state-root';

export const PUSH_LOCK_URL = 'https://disabled.invalid/private-lab.git';
export const LABS_ROOT_ENV = 'GSTACK_LABS_ROOT';
export const STABLE_ROOT_ENV = 'GSTACK_STABLE_ROOT';

const VALID_HOSTS = new Set(['claude', 'codex', 'auto']);
const SAFE_GIT_ARGS = ['-c', 'protocol.ext.allow=never', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main'];
const STRIP_GIT_ENV_KEYS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'GIT_SUPER_PREFIX'] as const;
const SELF_REPO_ROOT = path.resolve(import.meta.dir, '..');
const LOCK_UNREADABLE_GRACE_MS = 2000;
const SAFE_BUNDLE_REF_RE = /^refs\/[A-Za-z0-9._\/-]+$/;
const PREV_ENV_PAIRS = [
  ['GSTACK_CAPY_ROOT', 'GSTACK_LAB_PREV_CAPY_ROOT'],
  ['GSTACK_ROOT', 'GSTACK_LAB_PREV_ROOT'],
  ['GSTACK_CLAUDE_INSTALL_ROOT', 'GSTACK_LAB_PREV_CLAUDE_INSTALL_ROOT'],
  ['CODEX_HOME', 'GSTACK_LAB_PREV_CODEX_HOME'],
  ['CLAUDE_CONFIG_DIR', 'GSTACK_LAB_PREV_CLAUDE_CONFIG_DIR'],
  ['GSTACK_PIN_REASON', 'GSTACK_LAB_PREV_PIN_REASON'],
  ['GSTACK_CAPY_AUTO_UPGRADE', 'GSTACK_LAB_PREV_AUTO_UPGRADE'],
  ['GSTACK_CAPY_SELF_UPGRADE', 'GSTACK_LAB_PREV_SELF_UPGRADE'],
  ['PATH', 'GSTACK_LAB_PREV_PATH'],
] as const;

const LAB_PRE_PUSH_HOOK = [
  '#!/usr/bin/env bash',
  '# Installed by gstack-lab: experimental lab clones never push upstream.',
  'echo "gstack-lab: push blocked on lab checkout (package changes manually for upstream PRs)" >&2',
  'exit 1',
  '',
].join('\n');

export interface LabPaths {
  name: string;
  labsRoot: string;
  labDir: string;
  repoDir: string;
  setupStateDir: string;
  claudeDir: string;
  claudeSkillsDir: string;
  codexHomeDir: string;
  launchFile: string;
  rollbackFile: string;
}

export interface PushLockState {
  locked: boolean;
  remotes: Array<{ name: string; pushUrl: string; locked: boolean }>;
  prePushHook: boolean;
  hooksPathOverridden: boolean;
}

export class LabError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode: number = EXIT.fail) {
    super(message);
    this.name = 'LabError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export const shq = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const hasControlChars = (value: string): boolean => /[\x00-\x1f\x7f]/.test(value);

function cleanGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of STRIP_GIT_ENV_KEYS) delete cleaned[key];
  return cleaned;
}

function lstatOrNull(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); }
  catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new LabError('LAB_PATH_UNSAFE', `cannot inspect path ${p}: ${(e as Error).message}`, EXIT.refused);
  }
}

export function validateSafeAbsPath(raw: string, label: string): string {
  if (!raw || hasControlChars(raw)) throw new LabError('LAB_INVALID_PATH', `${label} must be a non-empty path without control characters`, EXIT.usage);
  if (!path.isAbsolute(raw)) throw new LabError('LAB_INVALID_PATH', `${label} must be an absolute path: ${raw}`, EXIT.usage);
  if (raw.split(/[\\/]/).includes('..')) throw new LabError('LAB_INVALID_PATH', `${label} must not contain '..' segments: ${raw}`, EXIT.usage);
  const normalized = path.posix.normalize(raw);
  if (normalized === '/') throw new LabError('LAB_INVALID_PATH', `${label} must not be filesystem root '/'`, EXIT.usage);
  return normalized.replace(/\/+$/, '');
}

function resolveEnvFileArg(raw: string): string {
  if (!raw || hasControlChars(raw) || raw.split(/[\\/]/).includes('..')) {
    throw new LabError('LAB_INVALID_PATH', `--env-file must not contain control characters or '..' segments: ${raw}`, EXIT.usage);
  }
  return validateSafeAbsPath(path.resolve(raw), '--env-file');
}

function resolveCanonicalPath(p: string, rejectDangling = false): string {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    if (lstatOrNull(cur)) {
      try { return path.join(fs.realpathSync(cur), ...tail); }
      catch {
        if (rejectDangling) throw new LabError('LAB_PATH_UNSAFE', `refusing dangling symlink: ${cur}`, EXIT.refused);
        return abs;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
}

function pathsOverlap(a: string, b: string, rejectDangling = false): boolean {
  const ca = resolveCanonicalPath(a, rejectDangling);
  const cb = resolveCanonicalPath(b, false);
  return ca === cb || ca === '/' || cb === '/' || ca.startsWith(cb + path.sep) || cb.startsWith(ca + path.sep);
}

const resolveHome = (env: NodeJS.ProcessEnv): string => validateSafeAbsPath(env.HOME || os.homedir(), 'HOME');

function assertNotProtectedPath(target: string, label: string, env: NodeJS.ProcessEnv, extraProtected: string[] = []): void {
  const home = resolveHome(env);
  const protectedDirs = new Set<string>([
    resolveStateRoot({ HOME: home }),
    resolveStateRoot(env),
    path.join(home, '.claude'),
    path.join(home, '.codex'),
    resolveStableRoot(env),
    ...extraProtected,
  ]);
  for (const prot of protectedDirs) {
    if (pathsOverlap(target, prot, true)) {
      throw new LabError('LAB_PATH_UNSAFE', `${label} (${target}) overlaps protected directory ${prot}`, EXIT.refused);
    }
  }
}

export function resolveStableRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHome(env);
  const raw = env[STABLE_ROOT_ENV]?.trim();
  return raw ? validateSafeAbsPath(raw, STABLE_ROOT_ENV) : path.join(home, '.local', 'share', 'gstack');
}

export function resolveLabsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHome(env);
  const raw = env[LABS_ROOT_ENV]?.trim();
  const root = raw ? validateSafeAbsPath(raw, LABS_ROOT_ENV) : path.join(home, '.local', 'share', 'gstack-labs');
  assertNotProtectedPath(root, LABS_ROOT_ENV, env);
  return root;
}

function assertContainedLabChild(childPath: string, expectedCanon: string, label: string, env: NodeJS.ProcessEnv): void {
  const st = lstatOrNull(childPath);
  if (st?.isSymbolicLink()) throw new LabError('LAB_PATH_UNSAFE', `refusing symlinked lab ${label}: ${childPath}`, EXIT.refused);
  const canonChild = resolveCanonicalPath(childPath, true);
  if (canonChild !== expectedCanon) {
    throw new LabError('LAB_PATH_UNSAFE', `lab ${label} escapes lab directory: ${childPath}`, EXIT.refused);
  }
  assertNotProtectedPath(childPath, `lab ${label}`, env);
}

export function buildLabPaths(name: string, env: NodeJS.ProcessEnv = process.env): LabPaths {
  if (!isValidLabName(name)) {
    throw new LabError('LAB_INVALID_NAME', `invalid lab name ${JSON.stringify(name)}; expected /^[a-z0-9][a-z0-9-]{0,39}$/`, EXIT.usage);
  }
  const labsRoot = resolveLabsRoot(env);
  const labDir = path.join(labsRoot, name);
  if (lstatOrNull(labDir)?.isSymbolicLink()) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing symlinked lab directory: ${labDir}`, EXIT.refused);
  }
  const canonRoot = resolveCanonicalPath(labsRoot, true);
  const canonLab = resolveCanonicalPath(labDir, true);
  if (path.dirname(canonLab) !== canonRoot || path.basename(canonLab) !== name) {
    throw new LabError('LAB_PATH_UNSAFE', `lab directory escapes labs root: ${labDir}`, EXIT.refused);
  }
  assertNotProtectedPath(labDir, 'lab directory', env);
  const paths: LabPaths = {
    name, labsRoot, labDir,
    repoDir: path.join(labDir, 'repo'),
    setupStateDir: path.join(labDir, 'setup-state'),
    claudeDir: path.join(labDir, 'claude'),
    claudeSkillsDir: path.join(labDir, 'claude', 'skills'),
    codexHomeDir: path.join(labDir, 'codex'),
    launchFile: path.join(labDir, 'launch.env'),
    rollbackFile: path.join(labDir, 'rollback.env'),
  };
  for (const [label, p, rel] of [
    ['repo', paths.repoDir, 'repo'],
    ['setup-state', paths.setupStateDir, 'setup-state'],
    ['claude', paths.claudeDir, 'claude'],
    ['claude skills', paths.claudeSkillsDir, path.join('claude', 'skills')],
    ['codex', paths.codexHomeDir, 'codex'],
    ['codex skills', path.join(paths.codexHomeDir, 'skills'), path.join('codex', 'skills')],
    ['codex gstack root', path.join(paths.codexHomeDir, 'skills', 'gstack'), path.join('codex', 'skills', 'gstack')],
    ['setup stamp', path.join(paths.setupStateDir, '.lab-setup-head'), path.join('setup-state', '.lab-setup-head')],
    ['launch file', paths.launchFile, 'launch.env'],
    ['rollback file', paths.rollbackFile, 'rollback.env'],
  ] as const) {
    assertContainedLabChild(p, path.join(canonLab, rel), label, env);
  }
  return paths;
}

function runGit(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  const res = spawnSync('git', args, {
    cwd: opts.cwd,
    env: cleanGitEnv(opts.env ?? process.env),
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
  });
  return { ok: res.status === 0, status: res.status ?? 1, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? (res.error ? res.error.message : '')).trim() };
}

function gitOrThrow(args: string[], code: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; exitCode?: number } = {}): string {
  const res = runGit(args, opts);
  if (!res.ok) throw new LabError(code, `git ${args[0] ?? ''} failed: ${res.stderr || res.stdout || `exit ${res.status}`}`, opts.exitCode ?? EXIT.fail);
  return res.stdout;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e: unknown) { return (e as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

const parsePositivePid = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0);

function acquireReapLock(reapPath: string): string | null {
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() }) + '\n';
  const tmpPath = `${reapPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, payload, { flag: 'wx', mode: 0o600 });
  try {
    for (let i = 0; i < 2; i += 1) {
      try {
        fs.linkSync(tmpPath, reapPath);
        return token;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
        try {
          const st = fs.lstatSync(reapPath);
          if (!st.isFile() || st.isSymbolicLink()) return null;
          const curRaw = fs.readFileSync(reapPath, 'utf8');
          let reapPid = 0;
          try { reapPid = parsePositivePid((JSON.parse(curRaw) as { pid?: unknown }).pid); } catch { reapPid = 0; }
          const staleByPid = reapPid > 0 && !isPidAlive(reapPid);
          const staleByAge = reapPid === 0 && Date.now() - st.mtimeMs >= LOCK_UNREADABLE_GRACE_MS;
          if (i === 0 && (staleByPid || staleByAge)) {
            const stNow = fs.lstatSync(reapPath);
            if (stNow.dev === st.dev && stNow.ino === st.ino && fs.readFileSync(reapPath, 'utf8') === curRaw) fs.unlinkSync(reapPath);
            continue;
          }
        } catch (inner: unknown) {
          if (i === 0 && (inner as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        }
        return null;
      }
    }
    return null;
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function tryReapStaleLock(lockPath: string, name: string): boolean {
  let st: fs.Stats;
  let raw = '';
  try {
    st = fs.lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LabError('LAB_PATH_UNSAFE', `refusing non-regular or symlinked lock file: ${lockPath}`, EXIT.refused);
    }
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (e: unknown) {
    if (e instanceof LabError) throw e;
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
  let holderPid = 0;
  try { holderPid = parsePositivePid((JSON.parse(raw) as { pid?: unknown }).pid); } catch { holderPid = 0; }
  if (holderPid > 0 && isPidAlive(holderPid)) {
    throw new LabError('LAB_LOCKED', `lab '${name}' is locked by active pid ${holderPid} (${lockPath})`, EXIT.refused);
  }
  if (holderPid === 0 && Date.now() - st.mtimeMs < LOCK_UNREADABLE_GRACE_MS) {
    throw new LabError('LAB_LOCKED', `lab '${name}' lock is initializing (${lockPath})`, EXIT.refused);
  }
  const reapPath = `${lockPath}.reap`;
  const reapToken = acquireReapLock(reapPath);
  if (!reapToken) return false;
  try {
    const st2 = fs.lstatSync(lockPath);
    if (st2.dev === st.dev && st2.ino === st.ino && fs.readFileSync(lockPath, 'utf8') === raw) {
      fs.unlinkSync(lockPath);
      return true;
    }
    return false;
  } catch (e: unknown) {
    return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
  } finally {
    try { if (fs.readFileSync(reapPath, 'utf8').includes(reapToken)) fs.unlinkSync(reapPath); } catch { /* removed */ }
  }
}

export function withLabLock<T>(labsRoot: string, name: string, fn: () => T): T {
  fs.mkdirSync(labsRoot, { recursive: true });
  const lockPath = path.join(labsRoot, `.${name}.lock`);
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() }) + '\n';
  const tmpPath = `${lockPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, payload, { flag: 'wx', mode: 0o600 });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.linkSync(tmpPath, lockPath);
        acquired = true;
        break;
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw new LabError('LAB_LOCK_FAILED', `cannot acquire lock ${lockPath}: ${(e as Error).message}`);
        }
        if (attempt === 0 && tryReapStaleLock(lockPath, name)) continue;
        throw new LabError('LAB_LOCKED', `could not acquire lock for lab '${name}' (${lockPath}; reap=${lockPath}.reap)`, EXIT.refused);
      }
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  if (!acquired) throw new LabError('LAB_LOCKED', `could not acquire lock for lab '${name}' (${lockPath})`, EXIT.refused);
  try { return fn(); }
  finally { try { if (fs.readFileSync(lockPath, 'utf8').includes(token)) fs.unlinkSync(lockPath); } catch { /* removed */ } }
}

function assertStandaloneLabRepo(repoDir: string, env: NodeJS.ProcessEnv): string {
  const repoSt = lstatOrNull(repoDir);
  if (!repoSt || repoSt.isSymbolicLink() || !repoSt.isDirectory()) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing non-directory or symlinked lab repo: ${repoDir}`, EXIT.refused);
  }
  const dotGit = path.join(repoDir, '.git');
  const dotGitSt = lstatOrNull(dotGit);
  if (!dotGitSt || dotGitSt.isSymbolicLink() || !dotGitSt.isDirectory()) {
    throw new LabError('LAB_PATH_UNSAFE', `lab repo must have a standalone .git directory (worktrees/symlinks refused): ${dotGit}`, EXIT.refused);
  }
  const canonRepo = resolveCanonicalPath(repoDir, true);
  const expectedGit = path.join(canonRepo, '.git');
  const gitDir = gitOrThrow(['rev-parse', '--git-dir'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env, exitCode: EXIT.refused });
  const commonDir = gitOrThrow(['rev-parse', '--git-common-dir'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env, exitCode: EXIT.refused });
  const absGitDir = path.isAbsolute(gitDir) ? gitDir : path.resolve(repoDir, gitDir);
  const absCommonDir = path.isAbsolute(commonDir) ? commonDir : path.resolve(repoDir, commonDir);
  if (resolveCanonicalPath(absGitDir, true) !== expectedGit || resolveCanonicalPath(absCommonDir, true) !== expectedGit) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing lab repo whose gitdir/commondir escapes ${expectedGit}`, EXIT.refused);
  }
  const gitCfg = path.join(expectedGit, 'config');
  const gitCfgSt = lstatOrNull(gitCfg);
  if (gitCfgSt && (gitCfgSt.isSymbolicLink() || !gitCfgSt.isFile() || resolveCanonicalPath(gitCfg, true) !== gitCfg)) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing non-regular or symlinked git config: ${gitCfg}`, EXIT.refused);
  }
  const topLevel = gitOrThrow(['rev-parse', '--show-toplevel'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env, exitCode: EXIT.refused });
  if (resolveCanonicalPath(topLevel, true) !== canonRepo) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing lab repo whose worktree toplevel escapes ${canonRepo}`, EXIT.refused);
  }
  const absHooksDir = path.join(expectedGit, 'hooks');
  if (lstatOrNull(absHooksDir)?.isSymbolicLink() || !resolveCanonicalPath(absHooksDir, true).startsWith(canonRepo + path.sep)) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing hooks directory outside lab clone: ${absHooksDir}`, EXIT.refused);
  }
  return absHooksDir;
}

export function ensurePushLock(repoDir: string, env: NodeJS.ProcessEnv = process.env, hooksPathOverride?: string): void {
  const absHooksDir = assertStandaloneLabRepo(repoDir, env);
  const remotesOut = gitOrThrow(['remote'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
  for (const remote of remotesOut ? remotesOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []) {
    // diff-guard-ok: bounded by clone remotes (typically 1); git config --replace-all updates one remote key per call
    gitOrThrow(['config', '--local', '--replace-all', `remote.${remote}.pushurl`, PUSH_LOCK_URL], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
  }
  fs.mkdirSync(absHooksDir, { recursive: true });
  const hookPath = path.join(absHooksDir, 'pre-push');
  if (lstatOrNull(hookPath)?.isSymbolicLink()) fs.unlinkSync(hookPath);
  const tmpHook = `${hookPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpHook, LAB_PRE_PUSH_HOOK, { flag: 'wx', mode: 0o755 });
    fs.chmodSync(tmpHook, 0o755);
    fs.renameSync(tmpHook, hookPath);
  } catch (err) {
    fs.rmSync(tmpHook, { force: true });
    throw err;
  }
  gitOrThrow(['config', '--local', '--replace-all', 'core.hooksPath', hooksPathOverride ?? absHooksDir], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
}

export function checkPushLock(repoDir: string, env: NodeJS.ProcessEnv = process.env): PushLockState {
  const remotesRes = runGit(['remote', '-v'], { cwd: repoDir, env });
  const pushUrls = new Map<string, string[]>();
  const names = new Set<string>();
  if (remotesRes.ok && remotesRes.stdout) {
    for (const line of remotesRes.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\t(.*)\s+\((fetch|push)\)$/.exec(line);
      if (!m) continue;
      names.add(m[1]!);
      if (m[3] === 'push') (pushUrls.get(m[1]!) ?? (pushUrls.set(m[1]!, []), pushUrls.get(m[1]!)!)).push(m[2]!.trim());
    }
  }
  const remotes = [...names].map(name => {
    const urls = pushUrls.get(name) ?? [];
    return { name, pushUrl: urls[0] ?? '', locked: urls.length > 0 && urls.every(u => u === PUSH_LOCK_URL) };
  });
  let hooksPathOverridden = true;
  let prePushHook = false;
  try {
    const ownHooks = assertStandaloneLabRepo(repoDir, env);
    const activeHooksRes = runGit(['rev-parse', '--git-path', 'hooks'], { cwd: repoDir, env });
    if (activeHooksRes.ok && activeHooksRes.stdout) {
      const activeHooks = path.isAbsolute(activeHooksRes.stdout) ? activeHooksRes.stdout : path.resolve(repoDir, activeHooksRes.stdout);
      hooksPathOverridden = resolveCanonicalPath(activeHooks) !== resolveCanonicalPath(ownHooks);
      if (!hooksPathOverridden) {
        const hookPath = path.join(ownHooks, 'pre-push');
        const st = fs.lstatSync(hookPath);
        if (st.isFile() && !st.isSymbolicLink() && (st.mode & 0o111) !== 0) prePushHook = fs.readFileSync(hookPath, 'utf8').includes('gstack-lab');
      }
    }
  } catch { hooksPathOverridden = true; prePushHook = false; }
  return { locked: remotesRes.ok && prePushHook && !hooksPathOverridden && remotes.every(r => r.locked), remotes, prePushHook, hooksPathOverridden };
}

function validateEnvFileTarget(targetPath: string, env: NodeJS.ProcessEnv): string {
  const safePath = validateSafeAbsPath(path.resolve(targetPath), 'env-file');
  const st = lstatOrNull(safePath);
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing to write non-regular or symlinked env file: ${safePath}`, EXIT.refused);
  }
  assertNotProtectedPath(safePath, 'env-file', env);
  return safePath;
}

function writeMode0600Atomic(targetPath: string, content: string, env: NodeJS.ProcessEnv): void {
  const safePath = validateEnvFileTarget(targetPath, env);
  fs.mkdirSync(path.dirname(safePath), { recursive: true });
  const tmp = `${safePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, safePath);
  } catch (e: unknown) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function isDirSafe(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function resolveLabGstackRoot(paths: LabPaths, isolatedCodexHome: boolean): string {
  if (isolatedCodexHome) {
    const codexRoot = path.join(paths.codexHomeDir, 'skills', 'gstack');
    if (isDirSafe(path.join(codexRoot, 'bin')) && isDirSafe(path.join(codexRoot, 'lib'))) return codexRoot;
  }
  return paths.repoDir;
}

export function renderLaunchEnv(opts: {
  paths: LabPaths; headSha: string; launchFile: string; rollbackFile: string;
  isolatedClaudeConfig: boolean; isolatedCodexHome?: boolean;
}): string {
  const { paths, headSha, launchFile, rollbackFile, isolatedClaudeConfig, isolatedCodexHome = false } = opts;
  const binDir = path.join(paths.repoDir, 'bin');
  const gstackRoot = resolveLabGstackRoot(paths, isolatedCodexHome);
  const lines = [
    '# gstack-lab launch environment (mode 0600). Apply with: . <this file>',
    '# Rolling back restores prior variables without touching user work.',
    'if [ -z "${GSTACK_LAB_PREV_CAPTURED:-}" ]; then',
    '  export GSTACK_LAB_PREV_CAPTURED=1',
    ...PREV_ENV_PAIRS.map(([cur, prev]) => `  if [ "\${${cur}+x}" = x ]; then export ${prev}="$${cur}"; else unset ${prev}; fi`),
    'fi',
    `export ${LAB_ACTIVE_ENV}=${shq(paths.name)}`,
    `export ${LAB_HEAD_ENV}=${shq(headSha)}`,
    `export GSTACK_CAPY_ROOT=${shq(paths.repoDir)}`,
    `export GSTACK_ROOT=${shq(gstackRoot)}`,
    `export GSTACK_CLAUDE_INSTALL_ROOT=${shq(paths.claudeSkillsDir)}`,
    isolatedCodexHome
      ? `export CODEX_HOME=${shq(paths.codexHomeDir)}`
      : 'if [ "${GSTACK_LAB_PREV_CODEX_HOME+x}" = x ]; then export CODEX_HOME="$GSTACK_LAB_PREV_CODEX_HOME"; else unset CODEX_HOME; fi',
    `export GSTACK_PIN_REASON=${shq(`gstack-lab:${paths.name}`)}`,
    "export GSTACK_CAPY_AUTO_UPGRADE='0'",
    "export GSTACK_CAPY_SELF_UPGRADE='off'",
    `export GSTACK_LAB_LAUNCH_FILE=${shq(launchFile)}`,
    `export GSTACK_LAB_ROLLBACK_FILE=${shq(rollbackFile)}`,
    isolatedClaudeConfig
      ? `export CLAUDE_CONFIG_DIR=${shq(paths.claudeDir)}`
      : 'if [ "${GSTACK_LAB_PREV_CLAUDE_CONFIG_DIR+x}" = x ]; then export CLAUDE_CONFIG_DIR="$GSTACK_LAB_PREV_CLAUDE_CONFIG_DIR"; else unset CLAUDE_CONFIG_DIR; fi',
    '_gstack_base_path="${GSTACK_LAB_PREV_PATH:-$PATH}"',
    `case ":$_gstack_base_path:" in *:${shq(binDir)}:*) PATH="$_gstack_base_path" ;; *) PATH=${shq(binDir)}"\${_gstack_base_path:+:$_gstack_base_path}" ;; esac; export PATH; unset _gstack_base_path`,
  ];
  return lines.join('\n') + '\n';
}

export function renderRollbackEnv(labsRoot = ''): string {
  const prefix = labsRoot ? `${labsRoot.replace(/\/+$/, '')}/` : '';
  const fallback = prefix ? [
    'else',
    `  case "\${GSTACK_CAPY_ROOT:-}" in ${shq(prefix)}*) unset GSTACK_CAPY_ROOT ;; esac`,
    `  case "\${GSTACK_ROOT:-}" in ${shq(prefix)}*) unset GSTACK_ROOT ;; esac`,
    `  case "\${GSTACK_CLAUDE_INSTALL_ROOT:-}" in ${shq(prefix)}*) unset GSTACK_CLAUDE_INSTALL_ROOT ;; esac`,
    `  case "\${CODEX_HOME:-}" in ${shq(prefix)}*) unset CODEX_HOME ;; esac`,
    `  case "\${CLAUDE_CONFIG_DIR:-}" in ${shq(prefix)}*) unset CLAUDE_CONFIG_DIR ;; esac`,
    '  case "${GSTACK_PIN_REASON:-}" in gstack-lab:*) unset GSTACK_PIN_REASON ;; esac',
    '  [ "${GSTACK_CAPY_AUTO_UPGRADE:-}" = "0" ] && unset GSTACK_CAPY_AUTO_UPGRADE',
    '  [ "${GSTACK_CAPY_SELF_UPGRADE:-}" = "off" ] && unset GSTACK_CAPY_SELF_UPGRADE',
    '  _gstack_rem="${PATH:-}:"; _gstack_clean_path=""',
    '  while [ -n "$_gstack_rem" ]; do',
    '    _gstack_seg="${_gstack_rem%%:*}"; _gstack_rem="${_gstack_rem#*:}"',
    `    case "$_gstack_seg" in ${shq(prefix)}*/repo/bin|'') ;; *) _gstack_clean_path="\${_gstack_clean_path:+$_gstack_clean_path:}$_gstack_seg" ;; esac`,
    '  done',
    '  export PATH="$_gstack_clean_path"; unset _gstack_rem _gstack_clean_path _gstack_seg',
  ] : [];
  return [
    '# gstack-lab rollback environment (mode 0600). Apply with: . <this file>',
    '# Restores prior shell variables without touching user work, git history, or review state.',
    'if [ "${GSTACK_LAB_PREV_CAPTURED:-}" = 1 ]; then',
    ...PREV_ENV_PAIRS.map(([cur, prev]) => cur === 'PATH'
      ? `  if [ "\${${prev}+x}" = x ]; then export PATH="$${prev}"; fi`
      : `  if [ "\${${prev}+x}" = x ]; then export ${cur}="$${prev}"; else unset ${cur}; fi`),
    ...fallback,
    'fi',
    `unset ${LAB_ACTIVE_ENV} ${LAB_HEAD_ENV} GSTACK_LAB_LAUNCH_FILE GSTACK_LAB_ROLLBACK_FILE`,
    `unset GSTACK_LAB_PREV_CAPTURED ${PREV_ENV_PAIRS.map(([, prev]) => prev).join(' ')}`,
    '',
  ].join('\n');
}

function buildLabChildEnv(parentEnv: NodeJS.ProcessEnv, paths: LabPaths, headSha: string, isolatedClaude: boolean, isolatedCodex: boolean): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...parentEnv };
  if (next.GSTACK_LAB_PREV_CAPTURED !== '1') {
    next.GSTACK_LAB_PREV_CAPTURED = '1';
    for (const [cur, prev] of PREV_ENV_PAIRS) {
      if (parentEnv[cur] !== undefined) next[prev] = parentEnv[cur];
      else delete next[prev];
    }
  }
  const binDir = path.join(paths.repoDir, 'bin');
  const basePath = next.GSTACK_LAB_PREV_PATH ?? parentEnv.PATH ?? '';
  next.PATH = basePath.split(path.delimiter).includes(binDir) ? basePath : (basePath ? `${binDir}${path.delimiter}${basePath}` : binDir);
  next[LAB_ACTIVE_ENV] = paths.name;
  next[LAB_HEAD_ENV] = headSha;
  next.GSTACK_CAPY_ROOT = paths.repoDir;
  next.GSTACK_ROOT = resolveLabGstackRoot(paths, isolatedCodex);
  next.GSTACK_CLAUDE_INSTALL_ROOT = paths.claudeSkillsDir;
  next.GSTACK_PIN_REASON = `gstack-lab:${paths.name}`;
  next.GSTACK_CAPY_AUTO_UPGRADE = '0';
  next.GSTACK_CAPY_SELF_UPGRADE = 'off';
  next.GSTACK_LAB_LAUNCH_FILE = paths.launchFile;
  next.GSTACK_LAB_ROLLBACK_FILE = paths.rollbackFile;
  if (isolatedCodex) next.CODEX_HOME = paths.codexHomeDir;
  else if (next.GSTACK_LAB_PREV_CODEX_HOME !== undefined) next.CODEX_HOME = next.GSTACK_LAB_PREV_CODEX_HOME;
  else delete next.CODEX_HOME;
  if (isolatedClaude) next.CLAUDE_CONFIG_DIR = paths.claudeDir;
  else if (next.GSTACK_LAB_PREV_CLAUDE_CONFIG_DIR !== undefined) next.CLAUDE_CONFIG_DIR = next.GSTACK_LAB_PREV_CLAUDE_CONFIG_DIR;
  else delete next.CLAUDE_CONFIG_DIR;
  return next;
}

const shouldIsolateClaudeConfig = (explicit: boolean, env: NodeJS.ProcessEnv): boolean =>
  explicit || env.GSTACK_CAPY === '1' || env.GSTACK_SESSION_KIND === 'unattended' || env.GSTACK_SESSION_KIND === 'spawned' || env.GSTACK_SESSION_KIND === 'headless';

const shouldIsolateCodexHome = (paths: LabPaths, host: string): boolean =>
  host === 'codex' || host === 'auto' || fs.existsSync(path.join(paths.codexHomeDir, 'skills'));

const isGitBundleFile = (source: string): boolean => { try { return fs.statSync(source).isFile(); } catch { return false; } };

function isSafeBundleRef(ref: string): boolean {
  if (!ref || hasControlChars(ref) || ref.includes(':') || ref.includes('..') || /\s/.test(ref) || ref.startsWith('+') || ref.startsWith('-')) return false;
  return ref === 'HEAD' || SAFE_BUNDLE_REF_RE.test(ref);
}

function pickBundleHead(headsOut: string, source: string): { sha: string; ref: string } {
  const entries = headsOut.split(/\r?\n/).map(l => l.trim().split(/\s+/))
    .filter(p => p.length === 2 && GIT_SHA40_RE.test(p[0]!) && isSafeBundleRef(p[1]!));
  const pick = entries.find(([, r]) => r === 'HEAD')
    ?? entries.find(([, r]) => r === 'refs/heads/main')
    ?? entries.find(([, r]) => r === 'refs/heads/stable')
    ?? entries.find(([, r]) => r!.startsWith('refs/heads/'))
    ?? entries[0];
  if (!pick) throw new LabError('LAB_BUNDLE_INVALID', `bundle ${source} contains no valid safe refs`);
  return { sha: pick[0]!, ref: pick[1]! };
}

function resolveCloneSource(fromArg: string | undefined, env: NodeJS.ProcessEnv): { source: string; isBundle: boolean } {
  if (fromArg !== undefined) {
    if (!fromArg.trim() || hasControlChars(fromArg) || fromArg.startsWith('-')) {
      throw new LabError('LAB_INVALID_SOURCE', `invalid --from source: ${JSON.stringify(fromArg)}`, EXIT.usage);
    }
    const resolved = path.resolve(fromArg);
    return fs.existsSync(resolved) ? { source: resolved, isBundle: isGitBundleFile(resolved) } : { source: fromArg, isBundle: false };
  }
  const stableRoot = resolveStableRoot(env);
  if (fs.existsSync(path.join(stableRoot, '.git'))) return { source: stableRoot, isBundle: false };
  if (!env[STABLE_ROOT_ENV] && fs.existsSync(path.join(SELF_REPO_ROOT, '.git'))) return { source: SELF_REPO_ROOT, isBundle: false };
  throw new LabError('LAB_SOURCE_MISSING', `stable gstack git checkout not found at ${stableRoot}; install gstack or pass --from <checkout-or-bundle>`);
}

function resolveBaseChannel(env: NodeJS.ProcessEnv): 'main' | 'stable' {
  const raw = env.GSTACK_UPDATE_CHANNEL?.trim() || readConfigKey('update_channel', env)?.trim() || '';
  if (raw === 'stable' || raw === 'main') return raw;
  return readConfigKey('team_mode', env)?.trim() === 'true' ? 'stable' : 'main';
}

function runIsolatedLabSetup(paths: LabPaths, headSha: string, host: string, env: NodeJS.ProcessEnv): boolean {
  const stampFile = path.join(paths.setupStateDir, '.lab-setup-head');
  const wantStamp = `${headSha}:${host}`;
  const hasClaude = host === 'codex' || fs.existsSync(path.join(paths.claudeSkillsDir, 'gstack'));
  const hasCodex = host === 'claude' || fs.existsSync(path.join(paths.codexHomeDir, 'skills'));
  if (fs.existsSync(stampFile) && hasClaude && hasCodex) {
    try { if (fs.readFileSync(stampFile, 'utf8').trim() === wantStamp) return false; } catch { /* rerun */ }
  }
  const setupScript = path.join(paths.repoDir, 'setup');
  if (!fs.existsSync(setupScript)) throw new LabError('LAB_SETUP_MISSING', `lab checkout lacks ./setup at ${setupScript}`);
  for (const d of [paths.setupStateDir, paths.claudeDir, paths.codexHomeDir]) fs.mkdirSync(d, { recursive: true });
  const setupArgs = ['--lab-mode', '--host', host, '--no-prefix', '--no-team', '--no-browser', '--no-harness-auto', '--quiet'];
  if (host === 'claude' || host === 'auto') setupArgs.push('--claude-install-root', paths.claudeSkillsDir);
  const setupEnv: NodeJS.ProcessEnv = {
    ...cleanGitEnv(env), GSTACK_STATE_ROOT: paths.setupStateDir, CODEX_HOME: paths.codexHomeDir, GSTACK_LAB_SETUP: '1',
    [LAB_ACTIVE_ENV]: paths.name, [LAB_HEAD_ENV]: headSha, GSTACK_SKIP_COREUTILS: '1', GSTACK_SKIP_ASIDE: '1', GSTACK_SKIP_PLAYWRIGHT: '1', GSTACK_BUN_SHIM: '0',
  };
  if (host === 'claude' || host === 'auto') setupEnv.GSTACK_CLAUDE_INSTALL_ROOT = paths.claudeSkillsDir;
  else delete setupEnv.GSTACK_CLAUDE_INSTALL_ROOT;
  delete setupEnv.GSTACK_ROOT;
  delete setupEnv.GSTACK_SETTINGS_FILE;
  delete setupEnv.GSTACK_USER_RENDER_DIR;
  const res = runScriptSync(setupScript, setupArgs, { cwd: paths.repoDir, env: setupEnv, encoding: 'utf8', input: '', timeout: 180_000 });
  if (res.status !== 0) {
    const detail = [res.error?.message, res.signal ? `signal ${res.signal}` : '', res.stderr ?? '', res.stdout ?? '']
      .filter(Boolean).join('\n').trim().split(/\r?\n/).slice(-8).join(' | ');
    throw new LabError('LAB_SETUP_FAILED', `isolated ./setup --lab-mode failed (exit ${res.status ?? 1}): ${detail}`);
  }
  writeMode0600Atomic(stampFile, `${wantStamp}\n`, env);
  return true;
}

function initLabUnlocked(
  paths: LabPaths,
  opts: { from?: string; host: string; skipSetup: boolean; isolatedClaude: boolean; launchFile?: string },
  env: NodeJS.ProcessEnv,
): { headSha: string; branch: string; setupRan: boolean; isolatedCodex: boolean } {
  if (lstatOrNull(paths.labDir)) throw new LabError('LAB_ALREADY_EXISTS', `lab '${paths.name}' already exists at ${paths.labDir}`, EXIT.refused);
  const launchFile = validateEnvFileTarget(opts.launchFile ?? paths.launchFile, env);
  const { source, isBundle } = resolveCloneSource(opts.from, env);
  let bundleStartSha: string | null = null;
  if (isBundle) {
    const headsOut = gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'list-heads', '--', source], 'LAB_BUNDLE_INVALID', { env });
    bundleStartSha = pickBundleHead(headsOut, source).sha;
  }
  const stageDir = path.join(paths.labsRoot, `.${paths.name}.stage.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  const stageRepo = path.join(stageDir, 'repo');
  fs.mkdirSync(stageDir, { recursive: true });
  let moved = false;
  try {
    gitOrThrow([...SAFE_GIT_ARGS, 'clone', '-q', '--no-hardlinks', '--', source, stageRepo], 'LAB_CLONE_FAILED', { env, timeout: 120_000 });
    if (isBundle) gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'verify', '--', source], 'LAB_BUNDLE_INVALID', { cwd: stageRepo, env });
    const checkoutArgs = bundleStartSha
      ? [...SAFE_GIT_ARGS, 'checkout', '-q', '-B', `lab/${paths.name}`, bundleStartSha]
      : [...SAFE_GIT_ARGS, 'checkout', '-q', '-B', `lab/${paths.name}`];
    gitOrThrow(checkoutArgs, 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    gitOrThrow(['config', '--local', 'gstack.pinReason', `gstack-lab:${paths.name}`], 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    gitOrThrow(['config', '--local', 'gstack.labName', paths.name], 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    // Install push locks and final hooksPath inside stageRepo before rename so there is zero unlocked window
    ensurePushLock(stageRepo, env, path.join(paths.repoDir, '.git', 'hooks'));
    for (const sub of ['setup-state', 'claude', 'codex']) fs.mkdirSync(path.join(stageDir, sub), { recursive: true });
    fs.renameSync(stageDir, paths.labDir);
    moved = true;
    const headSha = gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
    const setupRan = opts.skipSetup ? false : runIsolatedLabSetup(paths, headSha, opts.host, env);
    const isolatedCodex = shouldIsolateCodexHome(paths, opts.host);
    writeMode0600Atomic(launchFile, renderLaunchEnv({ paths, headSha, launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: opts.isolatedClaude, isolatedCodexHome: isolatedCodex }), env);
    writeMode0600Atomic(paths.rollbackFile, renderRollbackEnv(paths.labsRoot), env);
    return { headSha, branch: `lab/${paths.name}`, setupRan, isolatedCodex };
  } catch (err) {
    fs.rmSync(moved ? paths.labDir : stageDir, { recursive: true, force: true });
    throw err;
  }
}

function reloadLabUnlocked(paths: LabPaths, fromArg: string | undefined, env: NodeJS.ProcessEnv): string {
  assertStandaloneLabRepo(paths.repoDir, env);
  if (gitOrThrow(['status', '--porcelain', '-unormal'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env })) {
    throw new LabError('LAB_RELOAD_DIRTY', `refusing reload: lab '${paths.name}' has uncommitted/untracked changes in ${paths.repoDir}; commit or stash them first`, EXIT.refused);
  }
  const prevHead = gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
  if (fromArg !== undefined) {
    if (!fromArg.trim() || hasControlChars(fromArg) || fromArg.startsWith('-')) {
      throw new LabError('LAB_INVALID_SOURCE', `invalid --from source: ${JSON.stringify(fromArg)}`, EXIT.usage);
    }
    const resolved = path.resolve(fromArg);
    if (fs.existsSync(resolved) && isGitBundleFile(resolved)) {
      gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'verify', '--', resolved], 'LAB_BUNDLE_INVALID', { cwd: paths.repoDir, env });
      const headsOut = gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'list-heads', '--', resolved], 'LAB_BUNDLE_INVALID', { cwd: paths.repoDir, env });
      const { ref } = pickBundleHead(headsOut, resolved);
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', '--', resolved, ref], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    } else {
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', '--', fs.existsSync(resolved) ? resolved : fromArg, 'HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    }
  } else {
    const channel = resolveBaseChannel(env);
    if (!runGit([...SAFE_GIT_ARGS, 'fetch', '-q', 'origin', channel], { cwd: paths.repoDir, env }).ok) {
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', 'origin', 'HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    }
  }
  if (!runGit(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'], { cwd: paths.repoDir, env }).ok) {
    throw new LabError('LAB_RELOAD_DIVERGED', `refusing reload: lab '${paths.name}' HEAD (${prevHead.slice(0, 12)}) is not an ancestor of fetched head; local lab commits are protected`, EXIT.refused);
  }
  gitOrThrow([...SAFE_GIT_ARGS, 'merge', '-q', '--ff-only', 'FETCH_HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
  ensurePushLock(paths.repoDir, env);
  return gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
}

function inspectLab(paths: LabPaths, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const head = runGit(['rev-parse', 'HEAD'], { cwd: paths.repoDir, env }).stdout;
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: paths.repoDir, env }).stdout;
  const porcelain = runGit(['status', '--porcelain', '-unormal'], { cwd: paths.repoDir, env }).stdout;
  const dirty_files = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
  const push_lock = checkPushLock(paths.repoDir, env);
  const base_channel = resolveBaseChannel(env);
  const base_ref = [`origin/${base_channel}`, 'origin/main', 'origin/stable', 'origin/HEAD']
    .find(ref => runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: paths.repoDir, env }).ok) ?? null;
  let ahead = 0, behind = 0, diff_stat = '';
  if (base_ref) {
    const counts = runGit(['rev-list', '--left-right', '--count', `${base_ref}...HEAD`], { cwd: paths.repoDir, env });
    if (counts.ok) { [behind, ahead] = counts.stdout.split(/\s+/).map(n => Number(n) || 0) as [number, number]; }
    diff_stat = runGit(['diff', '--shortstat', `${base_ref}...HEAD`], { cwd: paths.repoDir, env }).stdout;
  } else {
    const unbacked = runGit(['rev-list', '--count', '--all', '--not', '--remotes'], { cwd: paths.repoDir, env });
    if (unbacked.ok) ahead = Number(unbacked.stdout) || 0;
  }
  return {
    name: paths.name, repo: paths.repoDir, branch, head, dirty_files, push_locked: push_lock.locked, push_lock,
    base_channel, base_ref, ahead, behind, diff_stat, setup_state_root: paths.setupStateDir,
    claude_skills: paths.claudeSkillsDir, codex_home: paths.codexHomeDir, launch_file: paths.launchFile, rollback_file: paths.rollbackFile,
  };
}

function parseOpts(cmd: string, args: string[], spec: { valued: string[]; bare: string[]; maxPos: number }) {
  const pos: string[] = [], vals: Record<string, string> = {}, flags = new Set<string>();
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (spec.valued.includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith('-')) throw new LabError('LAB_USAGE', `${a} requires a value`, EXIT.usage);
      vals[a] = v;
    } else if (spec.bare.includes(a)) flags.add(a);
    else if (a.startsWith('-')) throw new LabError('LAB_USAGE', `unknown flag for ${cmd}: ${a}`, EXIT.usage);
    else if (pos.length < spec.maxPos) pos.push(a);
    else throw new LabError('LAB_USAGE', `unexpected argument for ${cmd}: ${a}`, EXIT.usage);
  }
  return { pos, vals, flags };
}

function validateHost(host: string): string {
  if (!VALID_HOSTS.has(host)) throw new LabError('LAB_USAGE', `--host must be claude, codex, or auto (got ${JSON.stringify(host)})`, EXIT.usage);
  return host;
}

const HELP = `gstack-lab — opt-in zero-eval experimental gstack switcher (docs/lab.md)

Usage:
  gstack-lab init <name> [--from <path-or-bundle>] [--host claude|codex|auto] [--skip-setup] [--json]
  gstack-lab on|use <name> [--from <path-or-bundle>] [--host claude|codex|auto] [--isolated-claude-config] [--env-file <path>] [--skip-setup] [--json]
  gstack-lab run <name> [--reload [--from <path-or-bundle>]] [--host claude|codex|auto] [--isolated-claude-config] [--skip-setup] -- <cmd...>
  gstack-lab off|rollback [<name>] [--env-file <path>] [--json]
  gstack-lab status [<name>] [--json]
  gstack-lab list [--json]
  gstack-lab remove <name> [--force] [--json]

Zero eval: run one command with \`gstack-lab run <name> -- <cmd>\`, or dot-source
the mode-0600 file printed by \`on\`/\`off\` (\`. <file>\`). Rolling back the tool
never deletes or resets user repositories, git history, or stable review state.
`;

async function spawnUserCommand(cmd: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise<number>((resolve) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: 'inherit', env });
    const onInt = () => { try { child.kill('SIGINT'); } catch { /* exited */ } };
    const onTerm = () => { try { child.kill('SIGTERM'); } catch { /* exited */ } };
    const cleanup = () => { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); };
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    child.on('error', (err) => { cleanup(); process.stderr.write(`gstack-lab run: failed to launch ${cmd[0]}: ${err.message}\n`); resolve(127); });
    child.on('exit', (code, signal) => { cleanup(); resolve(typeof code === 'number' ? code : signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1); });
  });
}

function listLabNames(labsRoot: string): string[] {
  if (!fs.existsSync(labsRoot)) return [];
  return fs.readdirSync(labsRoot, { withFileTypes: true })
    .filter(e => {
      if (!e.isDirectory() || e.isSymbolicLink() || !isValidLabName(e.name)) return false;
      try {
        const repoPath = path.join(labsRoot, e.name, 'repo');
        const repoSt = lstatOrNull(repoPath);
        if (!repoSt || repoSt.isSymbolicLink() || !repoSt.isDirectory()) return false;
        const gitSt = lstatOrNull(path.join(repoPath, '.git'));
        return Boolean(gitSt && !gitSt.isSymbolicLink() && gitSt.isDirectory());
      } catch {
        return false;
      }
    })
    .map(e => e.name).sort();
}

function handleInit(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, vals, flags } = parseOpts('init', args, { valued: ['--from', '--host'], bare: ['--skip-setup', '--json'], maxPos: 1 });
  const name = pos[0];
  if (!name) throw new LabError('LAB_USAGE', 'usage: gstack-lab init <name> [--from <path-or-bundle>] [--host claude|codex|auto] [--skip-setup]', EXIT.usage);
  const paths = buildLabPaths(name, env);
  const created = withLabLock(paths.labsRoot, paths.name, () =>
    initLabUnlocked(paths, { from: vals['--from'], host: validateHost(vals['--host'] ?? 'claude'), skipSetup: flags.has('--skip-setup'), isolatedClaude: shouldIsolateClaudeConfig(false, env) }, env));
  const payload = { ok: true, action: 'init', name: paths.name, repo: paths.repoDir, branch: created.branch, head: created.headSha, setup_ran: created.setupRan, push_locked: true, launch_file: paths.launchFile, rollback_file: paths.rollbackFile };
  process.stdout.write(flags.has('--json') ? JSON.stringify(payload, null, 2) + '\n' : [
    `LAB_INIT: ok name=${paths.name} head=${created.headSha}`, `LAB_ROOT: ${paths.repoDir}`, `LAB_BRANCH: ${created.branch}`,
    `LAB_PUSH_LOCK: locked (${PUSH_LOCK_URL} + pre-push hook)`, `LAB_LAUNCH_FILE: ${paths.launchFile}`, `LAB_ROLLBACK_FILE: ${paths.rollbackFile}`,
    `NEXT: gstack-lab run ${paths.name} -- <command>`, `NEXT: . ${shq(paths.launchFile)}   # apply in current shell (no eval)`,
  ].join('\n') + '\n');
  return EXIT.ok;
}

function handleOn(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, vals, flags } = parseOpts('on', args, { valued: ['--from', '--host', '--env-file'], bare: ['--isolated-claude-config', '--skip-setup', '--json'], maxPos: 1 });
  const name = pos[0];
  if (!name) throw new LabError('LAB_USAGE', 'usage: gstack-lab on <name> [--from <path-or-bundle>] [--host claude|codex|auto] [--isolated-claude-config] [--env-file <path>]', EXIT.usage);
  const host = validateHost(vals['--host'] ?? 'claude');
  const paths = buildLabPaths(name, env);
  const launchFile = vals['--env-file'] ? resolveEnvFileArg(vals['--env-file']) : paths.launchFile;
  const isoClaude = shouldIsolateClaudeConfig(flags.has('--isolated-claude-config'), env);
  const skipSetup = flags.has('--skip-setup');
  const info = withLabLock(paths.labsRoot, paths.name, () => {
    if (!lstatOrNull(paths.labDir)) {
      const created = initLabUnlocked(paths, { from: vals['--from'], host, skipSetup, isolatedClaude: isoClaude, launchFile }, env);
      return { headSha: created.headSha, initialized: true, setupRan: created.setupRan, isolatedCodex: created.isolatedCodex };
    }
    if (vals['--from'] !== undefined) throw new LabError('LAB_ALREADY_EXISTS', `lab '${paths.name}' already exists; omit --from to activate or use 'gstack-lab run ${paths.name} --reload --from <src> -- <cmd>'`, EXIT.refused);
    assertStandaloneLabRepo(paths.repoDir, env);
    ensurePushLock(paths.repoDir, env);
    const headSha = gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
    const setupRan = skipSetup ? false : runIsolatedLabSetup(paths, headSha, host, env);
    const isolatedCodex = shouldIsolateCodexHome(paths, host);
    writeMode0600Atomic(launchFile, renderLaunchEnv({ paths, headSha, launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: isoClaude, isolatedCodexHome: isolatedCodex }), env);
    writeMode0600Atomic(paths.rollbackFile, renderRollbackEnv(paths.labsRoot), env);
    return { headSha, initialized: false, setupRan, isolatedCodex };
  });
  const workStateRoot = resolveStateRoot(env);
  const payload = { ok: true, mode: 'on', name: paths.name, initialized: info.initialized, setup_ran: info.setupRan, repo: paths.repoDir, head: info.headSha, work_state_root: workStateRoot, setup_state_root: paths.setupStateDir, claude_skills: paths.claudeSkillsDir, claude_config_isolated: isoClaude, codex_home: paths.codexHomeDir, codex_home_isolated: info.isolatedCodex, launch_file: launchFile, rollback_file: paths.rollbackFile };
  process.stdout.write(flags.has('--json') ? JSON.stringify(payload, null, 2) + '\n' : [
    'LAB_MODE: on', `LAB_NAME: ${paths.name}`, `LAB_ROOT: ${paths.repoDir}`, `LAB_HEAD: ${info.headSha}`,
    `LAB_CLAUDE_SKILLS: ${paths.claudeSkillsDir}`,
    isoClaude ? `LAB_CLAUDE_CONFIG: isolated (${paths.claudeDir})` : 'LAB_CLAUDE_CONFIG: inherited (pass --isolated-claude-config to load lab Claude Code skills)',
    `LAB_CODEX_HOME: ${info.isolatedCodex ? paths.codexHomeDir : 'inherited (Claude-only lab)'}`,
    `WORK_STATE_ROOT: ${workStateRoot} (shared work history preserved; writes tagged channel=lab)`,
    `LAB_LAUNCH_FILE: ${launchFile}`, `LAB_ROLLBACK_FILE: ${paths.rollbackFile}`,
    `NEXT: . ${shq(launchFile)}   # activate in this shell (no eval)`,
    `NEXT: gstack-lab run ${paths.name} -- <command>   # run one scoped command`,
    `ROLLBACK: . ${shq(paths.rollbackFile)}   # or: gstack-lab off`,
  ].join('\n') + '\n');
  return EXIT.ok;
}

async function handleRun(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const sepIdx = args.indexOf('--');
  if (sepIdx < 0 || sepIdx === args.length - 1) throw new LabError('LAB_USAGE', 'usage: gstack-lab run <name> [--reload [--from <src>]] [--isolated-claude-config] [--skip-setup] -- <cmd...>', EXIT.usage);
  const { pos, vals, flags } = parseOpts('run', args.slice(0, sepIdx), { valued: ['--from', '--host'], bare: ['--reload', '--isolated-claude-config', '--skip-setup'], maxPos: 1 });
  const name = pos[0];
  if (!name) throw new LabError('LAB_USAGE', 'gstack-lab run requires a lab <name>', EXIT.usage);
  if (vals['--from'] !== undefined && !flags.has('--reload')) throw new LabError('LAB_USAGE', '--from on run requires --reload', EXIT.usage);
  const host = validateHost(vals['--host'] ?? 'claude');
  const paths = buildLabPaths(name, env);
  if (!lstatOrNull(paths.labDir)) throw new LabError('LAB_NOT_FOUND', `lab '${paths.name}' not found at ${paths.labDir}; run 'gstack-lab init ${paths.name}' first`);
  const isoClaude = shouldIsolateClaudeConfig(flags.has('--isolated-claude-config'), env);
  const { headSha, isolatedCodex } = withLabLock(paths.labsRoot, paths.name, () => {
    assertStandaloneLabRepo(paths.repoDir, env);
    const sha = flags.has('--reload') ? reloadLabUnlocked(paths, vals['--from'], env) : (ensurePushLock(paths.repoDir, env), gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env }));
    if (!flags.has('--skip-setup')) runIsolatedLabSetup(paths, sha, host, env);
    const isoCodex = shouldIsolateCodexHome(paths, host);
    if (flags.has('--reload')) {
      writeMode0600Atomic(paths.launchFile, renderLaunchEnv({ paths, headSha: sha, launchFile: paths.launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: isoClaude, isolatedCodexHome: isoCodex }), env);
    }
    return { headSha: sha, isolatedCodex: isoCodex };
  });
  return spawnUserCommand(args.slice(sepIdx + 1), buildLabChildEnv(env, paths, headSha, isoClaude, isolatedCodex));
}

function handleOff(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, vals, flags } = parseOpts('off', args, { valued: ['--env-file'], bare: ['--json'], maxPos: 1 });
  const labsRoot = resolveLabsRoot(env);
  const prov = resolveToolProvenance(env);
  const targetName = pos[0] || (prov.channel === 'lab' && prov.lab_name && prov.lab_name !== 'invalid' ? prov.lab_name : '');
  const rollbackPath = vals['--env-file']
    ? resolveEnvFileArg(vals['--env-file'])
    : (targetName && fs.existsSync(buildLabPaths(targetName, env).labDir) ? buildLabPaths(targetName, env).rollbackFile : path.join(labsRoot, 'rollback.env'));
  writeMode0600Atomic(rollbackPath, renderRollbackEnv(labsRoot), env);
  const workStateRoot = resolveStateRoot(env), stableRoot = resolveStableRoot(env);
  const payload = { ok: true, mode: 'off', was_active: prov.channel === 'lab', previous_lab: prov.lab_name ?? null, rollback_file: rollbackPath, stable_root: stableRoot, work_state_root: workStateRoot, work_protected: true };
  process.stdout.write(flags.has('--json') ? JSON.stringify(payload, null, 2) + '\n' : [
    'LAB_MODE: off', `STABLE_ROOT: ${stableRoot}`, `WORK_STATE_ROOT: ${workStateRoot}`, `LAB_ROLLBACK_FILE: ${rollbackPath}`,
    `NEXT: . ${shq(rollbackPath)}   # restore prior shell variables (no eval)`,
    'WORK_PROTECTED: user repository, git history, approvals, and review history are untouched',
    'ACTIVE_SESSIONS_NOTE: already-running shells stay pinned to their env until restarted or rolled back',
  ].join('\n') + '\n');
  return EXIT.ok;
}

function handleStatus(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, flags } = parseOpts('status', args, { valued: [], bare: ['--json'], maxPos: 1 });
  const prov = resolveToolProvenance(env), labsRoot = resolveLabsRoot(env), stableRoot = resolveStableRoot(env), workStateRoot = resolveStateRoot(env);
  const stableHead = fs.existsSync(path.join(stableRoot, '.git')) ? runGit(['rev-parse', 'HEAD'], { cwd: stableRoot, env }).stdout || null : null;
  const focusName = pos[0] || (prov.channel === 'lab' && prov.lab_name && prov.lab_name !== 'invalid' ? prov.lab_name : '');
  let focused: Record<string, unknown> | null = null;
  if (focusName) {
    const paths = buildLabPaths(focusName, env);
    if (!lstatOrNull(path.join(paths.repoDir, '.git'))?.isDirectory()) throw new LabError('LAB_NOT_FOUND', `lab '${focusName}' not found at ${paths.labDir}`);
    focused = inspectLab(paths, env);
  }
  const available = listLabNames(labsRoot);
  const payload = { ok: true, channel: prov.channel, active_lab: prov.lab_name ?? null, active_head: prov.tool_sha ?? null, stable_root: stableRoot, stable_head: stableHead, work_state_root: workStateRoot, labs_root: labsRoot, labs: available, lab: focused };
  if (flags.has('--json')) { process.stdout.write(JSON.stringify(payload, null, 2) + '\n'); return EXIT.ok; }
  const lines = [
    `CHANNEL: ${prov.channel}`, `ACTIVE_LAB: ${prov.lab_name ?? 'none'}`,
    `STABLE_ROOT: ${stableRoot}${stableHead ? ` (${stableHead.slice(0, 12)})` : ' (not cloned)'}`,
    `WORK_STATE_ROOT: ${workStateRoot}`, `LABS_ROOT: ${labsRoot} (${available.length} lab${available.length === 1 ? '' : 's'})`,
  ];
  if (focused) {
    lines.push(`LAB_NAME: ${focused.name}`, `LAB_ROOT: ${focused.repo}`, `LAB_BRANCH: ${focused.branch}`, `LAB_HEAD: ${focused.head}`, `LAB_DIRTY_FILES: ${focused.dirty_files}`, `LAB_PUSH_LOCK: ${focused.push_locked ? 'locked' : 'UNLOCKED'}`, `LAB_BASE: ${focused.base_ref ?? focused.base_channel} (ahead=${focused.ahead} behind=${focused.behind})`, `LAB_SETUP_STATE: ${focused.setup_state_root}`);
    if (focused.diff_stat) lines.push(`LAB_DIFF_STAT: ${focused.diff_stat}`);
  } else if (available.length > 0) lines.push(`LABS: ${available.join(', ')}`);
  process.stdout.write(lines.join('\n') + '\n');
  return EXIT.ok;
}

function handleList(args: string[], env: NodeJS.ProcessEnv): number {
  const { flags } = parseOpts('list', args, { valued: [], bare: ['--json'], maxPos: 0 });
  const labsRoot = resolveLabsRoot(env), prov = resolveToolProvenance(env);
  // diff-guard-ok: bounded by distinct standalone lab repositories under GSTACK_LABS_ROOT
  const items = listLabNames(labsRoot).map(n => inspectLab(buildLabPaths(n, env), env));
  if (flags.has('--json')) process.stdout.write(JSON.stringify({ ok: true, labs_root: labsRoot, active_lab: prov.lab_name ?? null, labs: items }, null, 2) + '\n');
  else if (items.length === 0) process.stdout.write(`LABS: none (${labsRoot})\n`);
  else for (const item of items) {
    const mark = prov.channel === 'lab' && prov.lab_name === item.name ? '*' : ' ';
    process.stdout.write(`${mark} ${item.name}  head=${String(item.head).slice(0, 12)}  dirty=${item.dirty_files}  push_lock=${item.push_locked ? 'locked' : 'UNLOCKED'}  ahead=${item.ahead}  behind=${item.behind}\n`);
  }
  return EXIT.ok;
}

function handleRemove(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, flags } = parseOpts('remove', args, { valued: [], bare: ['--force', '--json'], maxPos: 1 });
  const name = pos[0];
  if (!name) throw new LabError('LAB_USAGE', 'usage: gstack-lab remove <name> [--force] [--json]', EXIT.usage);
  const paths = buildLabPaths(name, env);
  if (!fs.existsSync(paths.labDir)) throw new LabError('LAB_NOT_FOUND', `lab '${name}' does not exist at ${paths.labDir}`);
  withLabLock(paths.labsRoot, paths.name, () => {
    if (lstatOrNull(paths.repoDir) && !flags.has('--force')) {
      assertStandaloneLabRepo(paths.repoDir, env);
      const dirty = gitOrThrow(['status', '--porcelain', '-unormal'], 'LAB_REMOVE_INSPECT_FAILED', { cwd: paths.repoDir, env, exitCode: EXIT.refused });
      const dirtyFiles = dirty ? dirty.split(/\r?\n/).filter(Boolean).length : 0;
      const unbackedOut = gitOrThrow(['rev-list', '--count', '--all', '--not', '--remotes'], 'LAB_REMOVE_INSPECT_FAILED', { cwd: paths.repoDir, env, exitCode: EXIT.refused });
      const unbacked = Number(unbackedOut);
      if (!Number.isFinite(unbacked)) throw new LabError('LAB_REMOVE_INSPECT_FAILED', `unexpected git rev-list output for lab '${name}'`, EXIT.refused);
      const stashes = gitOrThrow(['stash', 'list'], 'LAB_REMOVE_INSPECT_FAILED', { cwd: paths.repoDir, env, exitCode: EXIT.refused });
      const stashCount = stashes ? stashes.split(/\r?\n/).filter(Boolean).length : 0;
      const wts = gitOrThrow(['worktree', 'list', '--porcelain'], 'LAB_REMOVE_INSPECT_FAILED', { cwd: paths.repoDir, env, exitCode: EXIT.refused });
      const linkedWorktrees = Math.max(0, wts.split(/\r?\n/).filter(l => l.startsWith('worktree ')).length - 1);
      if (dirtyFiles > 0 || unbacked > 0 || stashCount > 0 || linkedWorktrees > 0) {
        throw new LabError('LAB_UNCOMMITTED_OR_AHEAD', `refusing to remove lab '${name}' (dirty_files=${dirtyFiles}, unbacked_commits=${unbacked}, stashes=${stashCount}, linked_worktrees=${linkedWorktrees}); export patches first or pass --force`, EXIT.refused);
      }
    }
    fs.rmSync(paths.labDir, { recursive: true, force: true });
  });
  process.stdout.write(flags.has('--json')
    ? JSON.stringify({ ok: true, action: 'remove', name, removed: paths.labDir, work_protected: true }, null, 2) + '\n'
    : `LAB_REMOVE: ok name=${name} removed=${paths.labDir} (user work and stable state untouched)\n`);
  return EXIT.ok;
}

export async function gstackLabMain(argv: string[], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(HELP); return cmd ? EXIT.ok : EXIT.usage; }
  if (platform === 'win32') {
    process.stderr.write('gstack-lab: LAB_UNSUPPORTED_PLATFORM: gstack-lab currently supports macOS and Linux only (see docs/support-tiers.md)\n');
    return EXIT.refused;
  }
  try {
    switch (cmd) {
      case 'init': return handleInit(rest, env);
      case 'on': case 'use': return handleOn(rest, env);
      case 'run': return await handleRun(rest, env);
      case 'off': case 'rollback': return handleOff(rest, env);
      case 'status': return handleStatus(rest, env);
      case 'list': return handleList(rest, env);
      case 'remove': return handleRemove(rest, env);
      default: throw new LabError('LAB_USAGE', `unknown subcommand ${JSON.stringify(cmd)}; run 'gstack-lab --help'`, EXIT.usage);
    }
  } catch (err: unknown) {
    if (err instanceof LabError) { process.stderr.write(`gstack-lab ${cmd}: ${err.code}: ${err.message}\n`); return err.exitCode; }
    process.stderr.write(`gstack-lab ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.fail;
  }
}
