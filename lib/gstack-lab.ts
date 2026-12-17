/**
 * gstack-lab — opt-in zero-eval experimental gstack switcher.
 *
 * Core invariant: rolling back the tool must NEVER roll back user work, git
 * history, or stable setup/review state. Each lab is a standalone git clone
 * (never a worktree) with fail-closed push locks, isolated ./setup --lab-mode
 * directories, zero background auto-updates, and zero automatic upstream
 * submission. Activation uses scoped child execution (`run <name> -- <cmd>`)
 * or mode-0600 dot-source launch/rollback files (`. <file>`) — never `eval`.
 */
import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from './headless-artifacts';
import { GIT_SHA40_RE, isValidLabName, LAB_ACTIVE_ENV, LAB_HEAD_ENV, resolveToolProvenance } from './lab-provenance';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const PUSH_LOCK_URL = 'https://disabled.invalid/private-lab.git';
export const LABS_ROOT_ENV = 'GSTACK_LABS_ROOT';
export const STABLE_ROOT_ENV = 'GSTACK_STABLE_ROOT';

const VALID_HOSTS = new Set(['claude', 'codex', 'auto']);
const SAFE_GIT_ARGS = ['-c', 'protocol.ext.allow=never', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main'];
const SELF_REPO_ROOT = path.resolve(import.meta.dir, '..');
const PREV_ENV_PAIRS = [
  ['GSTACK_CAPY_ROOT', 'GSTACK_LAB_PREV_CAPY_ROOT'],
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

function assertNotProtectedPath(target: string, label: string, home: string, extraProtected: string[] = []): void {
  for (const prot of [resolveStateRoot({ HOME: home }), path.join(home, '.claude'), path.join(home, '.codex'), ...extraProtected]) {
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
  assertNotProtectedPath(root, LABS_ROOT_ENV, home, [resolveStableRoot(env)]);
  return root;
}

export function buildLabPaths(name: string, env: NodeJS.ProcessEnv = process.env): LabPaths {
  if (!isValidLabName(name)) {
    throw new LabError('LAB_INVALID_NAME', `invalid lab name ${JSON.stringify(name)}; expected /^[a-z0-9][a-z0-9-]{0,39}$/`, EXIT.usage);
  }
  const home = resolveHome(env);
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
  assertNotProtectedPath(labDir, 'lab directory', home, [resolveStableRoot(env)]);
  return {
    name, labsRoot, labDir,
    repoDir: path.join(labDir, 'repo'),
    setupStateDir: path.join(labDir, 'setup-state'),
    claudeDir: path.join(labDir, 'claude'),
    claudeSkillsDir: path.join(labDir, 'claude', 'skills'),
    codexHomeDir: path.join(labDir, 'codex'),
    launchFile: path.join(labDir, 'launch.env'),
    rollbackFile: path.join(labDir, 'rollback.env'),
  };
}

function runGit(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  const res = spawnSync('git', args, {
    cwd: opts.cwd,
    env: { ...(opts.env ?? process.env), GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8',
    timeout: opts.timeout ?? 60_000,
  });
  return { ok: res.status === 0, status: res.status ?? 1, stdout: (res.stdout ?? '').trim(), stderr: (res.stderr ?? (res.error ? res.error.message : '')).trim() };
}

function gitOrThrow(args: string[], code: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): string {
  const res = runGit(args, opts);
  if (!res.ok) throw new LabError(code, `git ${args[0] ?? ''} failed: ${res.stderr || res.stdout || `exit ${res.status}`}`);
  return res.stdout;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e: unknown) { return (e as NodeJS.ErrnoException)?.code === 'EPERM'; }
}

export function withLabLock<T>(labsRoot: string, name: string, fn: () => T): T {
  fs.mkdirSync(labsRoot, { recursive: true });
  const lockPath = path.join(labsRoot, `.${name}.lock`);
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, token, created_at: new Date().toISOString() }) + '\n';
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, payload, 'utf8'); } finally { fs.closeSync(fd); }
      acquired = true;
      break;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw new LabError('LAB_LOCK_FAILED', `cannot acquire lock ${lockPath}: ${(e as Error).message}`);
      let holderPid = 0;
      try { holderPid = Number((JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown }).pid) || 0; } catch { holderPid = 0; }
      if (holderPid > 0 && isPidAlive(holderPid)) throw new LabError('LAB_LOCKED', `lab '${name}' is locked by active pid ${holderPid} (${lockPath})`, EXIT.refused);
      try { fs.unlinkSync(lockPath); } catch { /* retry once */ }
    }
  }
  if (!acquired) throw new LabError('LAB_LOCKED', `could not acquire lock for lab '${name}' (${lockPath})`, EXIT.refused);
  try { return fn(); }
  finally { try { if (fs.readFileSync(lockPath, 'utf8').includes(token)) fs.unlinkSync(lockPath); } catch { /* removed */ } }
}

export function ensurePushLock(repoDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const remotesOut = gitOrThrow(['remote'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
  for (const remote of remotesOut ? remotesOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : []) {
    // diff-guard-ok: bounded by clone remotes (typically 1); git remote set-url accepts one remote per call
    gitOrThrow(['remote', 'set-url', '--push', '--', remote, PUSH_LOCK_URL], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
  }
  runGit(['config', '--local', '--unset-all', 'core.hooksPath'], { cwd: repoDir, env });
  const hooksDir = gitOrThrow(['rev-parse', '--git-path', 'hooks'], 'LAB_PUSH_LOCK_FAILED', { cwd: repoDir, env });
  const absHooksDir = path.isAbsolute(hooksDir) ? hooksDir : path.resolve(repoDir, hooksDir);
  fs.mkdirSync(absHooksDir, { recursive: true });
  const hookPath = path.join(absHooksDir, 'pre-push');
  if (lstatOrNull(hookPath)?.isSymbolicLink()) fs.unlinkSync(hookPath);
  const tmpHook = `${hookPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpHook, LAB_PRE_PUSH_HOOK, { mode: 0o755 });
  fs.chmodSync(tmpHook, 0o755);
  fs.renameSync(tmpHook, hookPath);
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
    const pushUrl = urls[0] ?? '';
    return { name, pushUrl, locked: urls.length > 0 && urls.every(u => u === PUSH_LOCK_URL) };
  });
  const hooksPathRes = runGit(['config', '--local', '--get', 'core.hooksPath'], { cwd: repoDir, env });
  const hooksPathOverridden = hooksPathRes.ok && hooksPathRes.stdout.length > 0;
  const hooksDirRes = runGit(['rev-parse', '--git-path', 'hooks'], { cwd: repoDir, env });
  let prePushHook = false;
  if (hooksDirRes.ok && hooksDirRes.stdout) {
    const absHooksDir = path.isAbsolute(hooksDirRes.stdout) ? hooksDirRes.stdout : path.resolve(repoDir, hooksDirRes.stdout);
    const hookPath = path.join(absHooksDir, 'pre-push');
    try {
      const st = fs.lstatSync(hookPath);
      if (st.isFile() && !st.isSymbolicLink() && (st.mode & 0o111) !== 0) prePushHook = fs.readFileSync(hookPath, 'utf8').includes('gstack-lab');
    } catch { prePushHook = false; }
  }
  return { locked: prePushHook && !hooksPathOverridden && remotes.every(r => r.locked), remotes, prePushHook, hooksPathOverridden };
}

function writeMode0600Atomic(targetPath: string, content: string, home: string): void {
  const safePath = validateSafeAbsPath(path.resolve(targetPath), 'env-file');
  const st = lstatOrNull(safePath);
  if (st && (st.isSymbolicLink() || !st.isFile())) {
    throw new LabError('LAB_PATH_UNSAFE', `refusing to write non-regular or symlinked env file: ${safePath}`, EXIT.refused);
  }
  assertNotProtectedPath(safePath, 'env-file', home);
  fs.mkdirSync(path.dirname(safePath), { recursive: true });
  const tmp = `${safePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, safePath);
  } catch (e: unknown) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function renderLaunchEnv(opts: { paths: LabPaths; headSha: string; launchFile: string; rollbackFile: string; isolatedClaudeConfig: boolean }): string {
  const { paths, headSha, launchFile, rollbackFile, isolatedClaudeConfig } = opts;
  const binDir = path.join(paths.repoDir, 'bin');
  const lines = [
    '# gstack-lab launch environment (mode 0600). Apply with: . <this file>',
    '# Zero eval required; rolling back restores prior variables without touching user work.',
    'if [ -z "${GSTACK_LAB_PREV_CAPTURED:-}" ]; then',
    '  export GSTACK_LAB_PREV_CAPTURED=1',
    ...PREV_ENV_PAIRS.map(([cur, prev]) => `  if [ "\${${cur}+x}" = x ]; then export ${prev}="$${cur}"; else unset ${prev}; fi`),
    'fi',
    `export ${LAB_ACTIVE_ENV}=${shq(paths.name)}`,
    `export ${LAB_HEAD_ENV}=${shq(headSha)}`,
    `export GSTACK_CAPY_ROOT=${shq(paths.repoDir)}`,
    `export GSTACK_CLAUDE_INSTALL_ROOT=${shq(paths.claudeSkillsDir)}`,
    `export CODEX_HOME=${shq(paths.codexHomeDir)}`,
    `export GSTACK_PIN_REASON=${shq(`gstack-lab:${paths.name}`)}`,
    "export GSTACK_CAPY_AUTO_UPGRADE='0'",
    "export GSTACK_CAPY_SELF_UPGRADE='off'",
    `export GSTACK_LAB_LAUNCH_FILE=${shq(launchFile)}`,
    `export GSTACK_LAB_ROLLBACK_FILE=${shq(rollbackFile)}`,
  ];
  if (isolatedClaudeConfig) lines.push(`export CLAUDE_CONFIG_DIR=${shq(paths.claudeDir)}`);
  lines.push(`case ":$PATH:" in *:${shq(binDir)}:*) ;; *) PATH=${shq(binDir)}"\${PATH:+:$PATH}" ;; esac; export PATH`);
  return lines.join('\n') + '\n';
}

export function renderRollbackEnv(): string {
  return [
    '# gstack-lab rollback environment (mode 0600). Apply with: . <this file>',
    '# Restores prior shell variables without touching user work, git history, or review state.',
    'if [ "${GSTACK_LAB_PREV_CAPTURED:-}" = 1 ]; then',
    ...PREV_ENV_PAIRS.map(([cur, prev]) => cur === 'PATH'
      ? `  if [ "\${${prev}+x}" = x ]; then export PATH="$${prev}"; fi`
      : `  if [ "\${${prev}+x}" = x ]; then export ${cur}="$${prev}"; else unset ${cur}; fi`),
    'fi',
    `unset ${LAB_ACTIVE_ENV} ${LAB_HEAD_ENV} GSTACK_LAB_LAUNCH_FILE GSTACK_LAB_ROLLBACK_FILE`,
    `unset GSTACK_LAB_PREV_CAPTURED ${PREV_ENV_PAIRS.map(([, prev]) => prev).join(' ')}`,
    '',
  ].join('\n');
}

function buildLabChildEnv(parentEnv: NodeJS.ProcessEnv, paths: LabPaths, headSha: string, isolatedClaude: boolean): NodeJS.ProcessEnv {
  const binDir = path.join(paths.repoDir, 'bin');
  const curPath = parentEnv.PATH ?? '';
  const nextPath = curPath.split(path.delimiter).includes(binDir) ? curPath : (curPath ? `${binDir}${path.delimiter}${curPath}` : binDir);
  return {
    ...parentEnv,
    [LAB_ACTIVE_ENV]: paths.name,
    [LAB_HEAD_ENV]: headSha,
    GSTACK_CAPY_ROOT: paths.repoDir,
    GSTACK_CLAUDE_INSTALL_ROOT: paths.claudeSkillsDir,
    CODEX_HOME: paths.codexHomeDir,
    GSTACK_PIN_REASON: `gstack-lab:${paths.name}`,
    GSTACK_CAPY_AUTO_UPGRADE: '0',
    GSTACK_CAPY_SELF_UPGRADE: 'off',
    GSTACK_LAB_LAUNCH_FILE: paths.launchFile,
    GSTACK_LAB_ROLLBACK_FILE: paths.rollbackFile,
    PATH: nextPath,
    ...(isolatedClaude ? { CLAUDE_CONFIG_DIR: paths.claudeDir } : {}),
  };
}

const shouldIsolateClaudeConfig = (explicit: boolean, env: NodeJS.ProcessEnv): boolean =>
  explicit || env.GSTACK_CAPY === '1' || env.GSTACK_SESSION_KIND === 'unattended' || env.GSTACK_SESSION_KIND === 'spawned' || env.GSTACK_SESSION_KIND === 'headless';

const isGitBundleFile = (source: string): boolean => { try { return fs.statSync(source).isFile(); } catch { return false; } };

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

function resolveBaseChannel(repoDir: string, env: NodeJS.ProcessEnv): string {
  const helper = path.join(repoDir, 'bin', 'gstack-update-channel.sh');
  if (!fs.existsSync(helper)) return 'main';
  const res = spawnSync('bash', [helper, repoDir], { cwd: repoDir, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', timeout: 15_000 });
  const out = (res.stdout ?? '').trim();
  return res.status === 0 && (out === 'main' || out === 'stable') ? out : 'main';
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
  const setupArgs = [setupScript, '--lab-mode', '--host', host, '--no-prefix', '--no-team', '--no-browser', '--no-harness-auto', '--quiet'];
  if (host === 'claude' || host === 'auto') setupArgs.push('--claude-install-root', paths.claudeSkillsDir);
  const setupEnv: NodeJS.ProcessEnv = {
    ...env, GSTACK_STATE_ROOT: paths.setupStateDir, CODEX_HOME: paths.codexHomeDir, GSTACK_LAB_SETUP: '1',
    [LAB_ACTIVE_ENV]: paths.name, [LAB_HEAD_ENV]: headSha, GSTACK_SKIP_COREUTILS: '1', GSTACK_SKIP_ASIDE: '1', GSTACK_SKIP_PLAYWRIGHT: '1', GSTACK_BUN_SHIM: '0', GIT_TERMINAL_PROMPT: '0',
  };
  if (host === 'claude' || host === 'auto') setupEnv.GSTACK_CLAUDE_INSTALL_ROOT = paths.claudeSkillsDir;
  else delete setupEnv.GSTACK_CLAUDE_INSTALL_ROOT;
  delete setupEnv.GSTACK_SETTINGS_FILE;
  delete setupEnv.GSTACK_USER_RENDER_DIR;
  const res = spawnSync('bash', setupArgs, { cwd: paths.repoDir, env: setupEnv, encoding: 'utf8', input: '', timeout: 180_000 });
  if (res.status !== 0) {
    const detail = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim().split(/\r?\n/).slice(-8).join(' | ');
    throw new LabError('LAB_SETUP_FAILED', `isolated ./setup --lab-mode failed (exit ${res.status ?? 1}): ${detail}`);
  }
  fs.writeFileSync(stampFile, `${wantStamp}\n`, { mode: 0o600 });
  return true;
}

function initLabUnlocked(
  paths: LabPaths,
  opts: { from?: string; host: string; skipSetup: boolean; isolatedClaude: boolean; launchFile?: string },
  env: NodeJS.ProcessEnv,
): { headSha: string; branch: string; setupRan: boolean } {
  if (lstatOrNull(paths.labDir)) throw new LabError('LAB_ALREADY_EXISTS', `lab '${paths.name}' already exists at ${paths.labDir}`, EXIT.refused);
  const home = resolveHome(env);
  const { source, isBundle } = resolveCloneSource(opts.from, env);
  let bundleStartSha: string | null = null;
  if (isBundle) {
    const headsOut = gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'list-heads', '--', source], 'LAB_BUNDLE_INVALID', { env });
    const entries = headsOut.split(/\r?\n/).map(l => l.trim().split(/\s+/)).filter(p => p.length >= 2 && GIT_SHA40_RE.test(p[0]!));
    const pick = entries.find(([, r]) => r === 'HEAD') ?? entries.find(([, r]) => r === 'refs/heads/main') ?? entries.find(([, r]) => r === 'refs/heads/stable') ?? entries[0];
    if (!pick) throw new LabError('LAB_BUNDLE_INVALID', `bundle ${source} contains no valid refs`);
    bundleStartSha = pick[0]!;
  }
  const stageDir = path.join(paths.labsRoot, `.${paths.name}.stage.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
  const stageRepo = path.join(stageDir, 'repo');
  fs.mkdirSync(stageDir, { recursive: true });
  try {
    gitOrThrow([...SAFE_GIT_ARGS, 'clone', '-q', '--no-hardlinks', '--', source, stageRepo], 'LAB_CLONE_FAILED', { env, timeout: 120_000 });
    if (isBundle) gitOrThrow([...SAFE_GIT_ARGS, 'bundle', 'verify', '--', source], 'LAB_BUNDLE_INVALID', { cwd: stageRepo, env });
    const checkoutArgs = bundleStartSha ? ['checkout', '-q', '-B', `lab/${paths.name}`, bundleStartSha] : ['checkout', '-q', '-B', `lab/${paths.name}`];
    gitOrThrow(checkoutArgs, 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    gitOrThrow(['config', '--local', 'gstack.pinReason', `gstack-lab:${paths.name}`], 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    gitOrThrow(['config', '--local', 'gstack.labName', paths.name], 'LAB_CLONE_FAILED', { cwd: stageRepo, env });
    ensurePushLock(stageRepo, env);
    for (const sub of ['setup-state', 'claude', 'codex']) fs.mkdirSync(path.join(stageDir, sub), { recursive: true });
    fs.renameSync(stageDir, paths.labDir);
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
  const headSha = gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
  const setupRan = opts.skipSetup ? false : runIsolatedLabSetup(paths, headSha, opts.host, env);
  const launchFile = opts.launchFile ?? paths.launchFile;
  writeMode0600Atomic(launchFile, renderLaunchEnv({ paths, headSha, launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: opts.isolatedClaude }), home);
  writeMode0600Atomic(paths.rollbackFile, renderRollbackEnv(), home);
  return { headSha, branch: `lab/${paths.name}`, setupRan };
}

function reloadLabUnlocked(paths: LabPaths, fromArg: string | undefined, env: NodeJS.ProcessEnv): string {
  if (gitOrThrow(['status', '--porcelain'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env })) {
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
      const ref = headsOut.split(/\r?\n/).map(l => l.trim().split(/\s+/)[1]).find(Boolean);
      if (!ref) throw new LabError('LAB_BUNDLE_INVALID', `bundle ${resolved} contains no refs`);
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', '--', resolved, ref], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    } else {
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', '--', fs.existsSync(resolved) ? resolved : fromArg, 'HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    }
  } else {
    const channel = resolveBaseChannel(paths.repoDir, env);
    if (!runGit([...SAFE_GIT_ARGS, 'fetch', '-q', 'origin', channel], { cwd: paths.repoDir, env }).ok) {
      gitOrThrow([...SAFE_GIT_ARGS, 'fetch', '-q', 'origin', 'HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
    }
  }
  if (!runGit(['merge-base', '--is-ancestor', 'HEAD', 'FETCH_HEAD'], { cwd: paths.repoDir, env }).ok) {
    throw new LabError('LAB_RELOAD_DIVERGED', `refusing reload: lab '${paths.name}' HEAD (${prevHead.slice(0, 12)}) is not an ancestor of fetched head; local lab commits are protected`, EXIT.refused);
  }
  gitOrThrow(['merge', '-q', '--ff-only', 'FETCH_HEAD'], 'LAB_RELOAD_FAILED', { cwd: paths.repoDir, env });
  ensurePushLock(paths.repoDir, env);
  return gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
}

function inspectLab(paths: LabPaths, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const head = runGit(['rev-parse', 'HEAD'], { cwd: paths.repoDir, env }).stdout;
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: paths.repoDir, env }).stdout;
  const porcelain = runGit(['status', '--porcelain'], { cwd: paths.repoDir, env }).stdout;
  const dirty_files = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;
  const push_lock = checkPushLock(paths.repoDir, env);
  const base_channel = resolveBaseChannel(paths.repoDir, env);
  const base_ref = [`origin/${base_channel}`, 'origin/main', 'origin/stable', 'origin/HEAD']
    .find(ref => runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: paths.repoDir, env }).ok) ?? null;
  let ahead = 0, behind = 0, diff_stat = '';
  if (base_ref) {
    const counts = runGit(['rev-list', '--left-right', '--count', `${base_ref}...HEAD`], { cwd: paths.repoDir, env });
    if (counts.ok) { [behind, ahead] = counts.stdout.split(/\s+/).map(n => Number(n) || 0) as [number, number]; }
    diff_stat = runGit(['diff', '--shortstat', `${base_ref}...HEAD`], { cwd: paths.repoDir, env }).stdout;
  } else {
    const unbacked = runGit(['rev-list', '--count', 'HEAD', '--not', '--remotes'], { cwd: paths.repoDir, env });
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
    .filter(e => e.isDirectory() && !e.isSymbolicLink() && isValidLabName(e.name) && fs.existsSync(path.join(labsRoot, e.name, 'repo', '.git')))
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
  const home = resolveHome(env);
  const paths = buildLabPaths(name, env);
  const launchFile = vals['--env-file'] ? resolveEnvFileArg(vals['--env-file']) : paths.launchFile;
  const isoClaude = shouldIsolateClaudeConfig(flags.has('--isolated-claude-config'), env);
  const skipSetup = flags.has('--skip-setup');
  const info = withLabLock(paths.labsRoot, paths.name, () => {
    if (!fs.existsSync(paths.repoDir)) {
      const created = initLabUnlocked(paths, { from: vals['--from'], host, skipSetup, isolatedClaude: isoClaude, launchFile }, env);
      return { headSha: created.headSha, initialized: true, setupRan: created.setupRan };
    }
    if (vals['--from'] !== undefined) throw new LabError('LAB_ALREADY_EXISTS', `lab '${paths.name}' already exists; omit --from to activate or use 'gstack-lab run ${paths.name} --reload --from <src> -- <cmd>'`, EXIT.refused);
    ensurePushLock(paths.repoDir, env);
    const headSha = gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env });
    const setupRan = skipSetup ? false : runIsolatedLabSetup(paths, headSha, host, env);
    writeMode0600Atomic(launchFile, renderLaunchEnv({ paths, headSha, launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: isoClaude }), home);
    writeMode0600Atomic(paths.rollbackFile, renderRollbackEnv(), home);
    return { headSha, initialized: false, setupRan };
  });
  const workStateRoot = resolveStateRoot(env);
  const payload = { ok: true, mode: 'on', name: paths.name, initialized: info.initialized, setup_ran: info.setupRan, repo: paths.repoDir, head: info.headSha, work_state_root: workStateRoot, setup_state_root: paths.setupStateDir, claude_skills: paths.claudeSkillsDir, claude_config_isolated: isoClaude, codex_home: paths.codexHomeDir, launch_file: launchFile, rollback_file: paths.rollbackFile };
  process.stdout.write(flags.has('--json') ? JSON.stringify(payload, null, 2) + '\n' : [
    'LAB_MODE: on', `LAB_NAME: ${paths.name}`, `LAB_ROOT: ${paths.repoDir}`, `LAB_HEAD: ${info.headSha}`,
    `LAB_CLAUDE_SKILLS: ${paths.claudeSkillsDir}`, `LAB_CODEX_HOME: ${paths.codexHomeDir}`,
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
  if (!fs.existsSync(path.join(paths.repoDir, '.git'))) throw new LabError('LAB_NOT_FOUND', `lab '${paths.name}' not found at ${paths.labDir}; run 'gstack-lab init ${paths.name}' first`);
  const isoClaude = shouldIsolateClaudeConfig(flags.has('--isolated-claude-config'), env);
  const home = resolveHome(env);
  const headSha = withLabLock(paths.labsRoot, paths.name, () => {
    const sha = flags.has('--reload') ? reloadLabUnlocked(paths, vals['--from'], env) : (ensurePushLock(paths.repoDir, env), gitOrThrow(['rev-parse', 'HEAD'], 'LAB_GIT_FAILED', { cwd: paths.repoDir, env }));
    if (!flags.has('--skip-setup')) runIsolatedLabSetup(paths, sha, host, env);
    if (flags.has('--reload')) {
      writeMode0600Atomic(paths.launchFile, renderLaunchEnv({ paths, headSha: sha, launchFile: paths.launchFile, rollbackFile: paths.rollbackFile, isolatedClaudeConfig: isoClaude }), home);
    }
    return sha;
  });
  return spawnUserCommand(args.slice(sepIdx + 1), buildLabChildEnv(env, paths, headSha, isoClaude));
}

function handleOff(args: string[], env: NodeJS.ProcessEnv): number {
  const { pos, vals, flags } = parseOpts('off', args, { valued: ['--env-file'], bare: ['--json'], maxPos: 1 });
  const home = resolveHome(env);
  const labsRoot = resolveLabsRoot(env);
  const prov = resolveToolProvenance(env);
  const targetName = pos[0] || (prov.channel === 'lab' && prov.lab_name && prov.lab_name !== 'invalid' ? prov.lab_name : '');
  const rollbackPath = vals['--env-file']
    ? resolveEnvFileArg(vals['--env-file'])
    : (targetName && fs.existsSync(buildLabPaths(targetName, env).labDir) ? buildLabPaths(targetName, env).rollbackFile : path.join(labsRoot, 'rollback.env'));
  writeMode0600Atomic(rollbackPath, renderRollbackEnv(), home);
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
    if (!fs.existsSync(path.join(paths.repoDir, '.git'))) throw new LabError('LAB_NOT_FOUND', `lab '${focusName}' not found at ${paths.labDir}`);
    focused = inspectLab(paths, env);
  }
  const available = listLabNames(labsRoot);
  const payload = { ok: true, channel: prov.channel, active_lab: prov.lab_name ?? null, active_head: prov.tool_sha ?? (GIT_SHA40_RE.test(env[LAB_HEAD_ENV] ?? '') ? env[LAB_HEAD_ENV] : null), stable_root: stableRoot, stable_head: stableHead, work_state_root: workStateRoot, labs_root: labsRoot, labs: available, lab: focused };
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
    if (fs.existsSync(path.join(paths.repoDir, '.git')) && !flags.has('--force')) {
      const info = inspectLab(paths, env);
      if (Number(info.dirty_files) > 0 || Number(info.ahead) > 0) {
        throw new LabError('LAB_UNCOMMITTED_OR_AHEAD', `refusing to remove lab '${name}' (dirty_files=${info.dirty_files}, commits_ahead=${info.ahead}); export patches first or pass --force`, EXIT.refused);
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
