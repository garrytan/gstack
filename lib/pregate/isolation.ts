/**
 * pregate/isolation — opt-in Linux unshare/setpriv isolated test launcher.
 *
 * When explicitly enabled (--isolate-tests or GSTACK_PREGATE_ISOLATE=1), every
 * untrusted repo test, guard, regen, inventory, selection-manifest, or evidence
 * command runs inside a fresh Linux mount + PID + network namespace as uid/gid
 * 65534 (nobody:nogroup) with empty supplementary groups, CapEff=0,
 * NoNewPrivs=1, loopback-only networking, private tmpfs /tmp, /run, /var/tmp,
 * and /dev/shm (eliminating host X11/D-Bus/daemon Unix sockets), a strict
 * environment allowlist, and a private 0700 65534:65534 synthetic HOME/TMPDIR/
 * GSTACK_STATE_ROOT inside PID 1's tmpfs.
 *
 * Cancellation uses a kernel-bound stdin control pipe to the root-owned PID 1
 * namespace init (TERM/KILL/EOF -> kill -KILL -1 inside the PID namespace),
 * eliminating root `sudo -n kill` and PID-reuse hazards by construction.
 *
 * Strictly opt-in (default OFF with zero behavior change) and strictly
 * fail-closed: unsupported OS, invalid env, --remote combination, in-place
 * mutating commands, missing privileges/binaries, or any failed kernel
 * self-proof refuses before running any repo code, with zero fallback.
 */
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../spawn-sync';
import { resolveStateRoot } from '../state-root';
import {
  collectTmpBindPaths,
  discoverHostSockets,
  PIPE_INIT_SCRIPT,
  PROOF_SAFE_PATH,
  PROOF_SCRIPT,
  readHostNamespaces,
  SANDBOX_ROOT_IN_NS,
  SYNC_INIT_SCRIPT,
} from './isolation-mount';
import {
  blockedPathPrefixes,
  DEFAULT_SAFE_PATH,
  isAllowedPrivateBun,
  isBlockedPathOrReal,
  isExecutableByOther,
  isGstackBunShim,
  isIsolatedBinaryAvailable,
  isolatedProbeEnv,
  isolatedTmpParent,
  isSafeTmpChild,
  isTraversableByOther,
  normalizePosixPath,
  prepareIsolatedScratchDir,
  resolveRealBun,
  restoreHostScratchDir,
  sanitizePath,
  stageSharedBunDir,
} from './isolation-scratch';

export {
  isAllowedPrivateBun,
  isExecutableByOther,
  isGstackBunShim,
  isIsolatedBinaryAvailable,
  isolatedProbeEnv,
  isolatedTmpParent,
  isSafeTmpChild,
  isTraversableByOther,
  normalizePosixPath,
  prepareIsolatedScratchDir,
  resolveRealBun,
  restoreHostScratchDir,
};

export const ISOLATION_ENV_VAR = 'GSTACK_PREGATE_ISOLATE';
export const ISOLATION_UID = 65534;
export const ISOLATION_GID = 65534;
export const ISOLATION_LABEL = 'linux-unshare-setpriv';

export type IsolationRefusalCode =
  | 'ISOLATION_UNSUPPORTED'
  | 'ISOLATION_UNAVAILABLE'
  | 'ISOLATION_PROOF'
  | 'ISOLATION_EXIT';

export interface IsolationRefusal {
  ok: false;
  code: IsolationRefusalCode;
  detail: string;
  fix: string;
}

/** Thrown on fail-closed mid-run isolation errors (e.g. regen scratch tampering) to abort immediately. */
export class IsolationAbortError extends Error {
  readonly code: IsolationRefusalCode;
  readonly detail: string;
  readonly fix: string;
  constructor(refusal: Omit<IsolationRefusal, 'ok'>) {
    super(`${refusal.code}: ${refusal.detail}`);
    this.name = 'IsolationAbortError';
    this.code = refusal.code;
    this.detail = refusal.detail;
    this.fix = refusal.fix;
  }
}

export interface IsolationBinaries {
  sudo: string;
  unshare: string;
  setpriv: string;
  ip: string;
  mount: string;
  find: string;
  timeout: string;
  chown: string;
  chmod: string;
  rm: string;
  env: string;
}

export interface IsolationProofReport {
  uid: number;
  gid: number;
  groups: string[];
  capEff: string;
  noNewPrivs: number;
  rootOwner: string;
  tmpOwner: string;
  netLinks: string[];
  pid: number;
  homeWritable: boolean;
  tmpWritable: boolean;
  sentinelAbsent: boolean;
  stateRootBlocked: boolean;
  driveBlocked: boolean;
  socketsBlocked: boolean;
}

export interface IsolationConfig {
  enabled: true;
  uid: number;
  gid: number;
  bins: IsolationBinaries;
  proof: IsolationProofReport;
}

export type IsolationModeResult =
  | { ok: true; enabled: false }
  | { ok: true; enabled: true }
  | IsolationRefusal;

export type PreflightResult =
  | { ok: true; config: IsolationConfig }
  | IsolationRefusal;

export type IsolationResolution =
  | { ok: true; enabled: false }
  | { ok: true; enabled: true; config: IsolationConfig }
  | IsolationRefusal;

export interface IsolationSandbox {
  root: string;
  stageRoot?: string;
  pinnedBinSource?: string | null;
  home: string;
  tmp: string;
  bin: string;
  hasPinnedBin: boolean;
  xdgConfig: string;
  xdgCache: string;
  xdgState: string;
  gstackState: string;
  gitConfig: string;
  cleanup: () => void;
}

export interface IsolatedChildHandle {
  readonly child: ChildProcess;
  signal: (sig: 'SIGTERM' | 'SIGKILL') => void;
  closePipe: () => void;
  alive: () => boolean;
  markExited: () => void;
  cleanup: () => void;
}

const REQUIRED_BINS = ['sudo', 'unshare', 'setpriv', 'ip', 'mount', 'find', 'timeout', 'chown', 'chmod', 'rm', 'env'] as const;
const SAFE_BIN_PATH = /^\/[A-Za-z0-9._\/+-]+$/;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_PASSTHROUGH_ENV = [
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'NO_COLOR', 'FORCE_COLOR',
  'CI', 'GITHUB_ACTIONS', 'GSTACK_BUN_CONFIG', 'PREGATE_FILES_FILE', 'GSTACK_REGEN_SCRATCH',
] as const;

const ACTIVE_SANDBOXES = new Set<string>();
const TRUSTED_SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'] as const;

function refuse(code: IsolationRefusalCode, detail: string, fix: string): IsolationRefusal {
  return { ok: false, code, detail, fix };
}

/**
 * Parse opt-in isolation mode from CLI flag + GSTACK_PREGATE_ISOLATE.
 * Default is strictly OFF; only explicit --isolate-tests or GSTACK_PREGATE_ISOLATE=1
 * turns it on. Any other non-empty env value fails closed with ISOLATION_UNSUPPORTED.
 */
export function resolveIsolationMode(
  cliFlag: boolean,
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: NodeJS.Platform; remote?: boolean } = {},
): IsolationModeResult {
  const raw = env[ISOLATION_ENV_VAR];
  if (raw !== undefined && raw !== '' && raw !== '0' && raw !== '1') {
    return refuse('ISOLATION_UNSUPPORTED',
      `${ISOLATION_ENV_VAR} must be "1", "0", or unset (got ${JSON.stringify(raw)})`,
      `set ${ISOLATION_ENV_VAR}=1 to enable isolated tests, or unset it / set 0 to disable`,
    );
  }
  const enabled = cliFlag || raw === '1';
  if (!enabled) return { ok: true, enabled: false };
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') {
    return refuse('ISOLATION_UNSUPPORTED',
      `isolated test execution requires Linux unshare/setpriv (current platform: ${platform})`,
      'run on a Linux host with non-interactive sudo + unshare/setpriv, or omit --isolate-tests and unset GSTACK_PREGATE_ISOLATE',
    );
  }
  if (opts.remote) {
    return refuse('ISOLATION_UNSUPPORTED',
      '--isolate-tests cannot be combined with --remote because the remote gate requires outbound network and cloud credentials',
      'run --remote without --isolate-tests, or run local lanes isolated without --remote',
    );
  }
  return { ok: true, enabled: true };
}

function isTrustedRootExecutable(p: string): boolean {
  try {
    const real = fs.realpathSync(p);
    const st = fs.statSync(real);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
    const dirSt = fs.statSync(path.dirname(real));
    if (dirSt.uid !== 0 || (dirSt.mode & 0o022) !== 0) return false;
    fs.accessSync(real, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a privileged host helper binary ONLY from fixed trusted root-owned
 * system directories present on env.PATH (never repo-local node_modules/.bin
 * or user-writable PATH entries).
 */
export function findHostBinary(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean).map(normalizePosixPath);
  const allowed = new Set<string>();
  for (const d of pathDirs) {
    if ((TRUSTED_SYSTEM_DIRS as readonly string[]).includes(d)) allowed.add(d);
  }
  if (allowed.has('/usr/bin') || allowed.has('/bin')) {
    allowed.add('/usr/sbin');
    allowed.add('/sbin');
  }
  for (const dir of TRUSTED_SYSTEM_DIRS) {
    if (!allowed.has(dir)) continue;
    const full = path.join(dir, name);
    if (SAFE_BIN_PATH.test(full) && isTrustedRootExecutable(full)) return full;
  }
  return null;
}

/**
 * Construct the strict allowlisted environment passed into the isolated child.
 * Host secrets, tokens, credentials, and host state/home paths are never forwarded.
 */
export function buildIsolatedEnv(
  hostEnv: NodeJS.ProcessEnv,
  sandbox: IsolationSandbox,
  extraAllowed?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {
    PATH: sanitizePath(hostEnv.PATH, hostEnv, sandbox.hasPinnedBin ? sandbox.bin : undefined),
    HOME: sandbox.home,
    TMPDIR: sandbox.tmp,
    TEMP: sandbox.tmp,
    TMP: sandbox.tmp,
    XDG_CONFIG_HOME: sandbox.xdgConfig,
    XDG_CACHE_HOME: sandbox.xdgCache,
    XDG_STATE_HOME: sandbox.xdgState,
    GSTACK_STATE_ROOT: sandbox.gstackState,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: sandbox.gitConfig,
    USER: 'nobody',
    LOGNAME: 'nobody',
    GSTACK_ISOLATED_TEST: '1',
  };
  for (const key of ALLOWED_PASSTHROUGH_ENV) {
    const val = hostEnv[key];
    if (typeof val === 'string' && val.length > 0) out[key] = val;
  }
  if (extraAllowed) {
    for (const [k, v] of Object.entries(extraAllowed)) {
      if (SAFE_ENV_KEY.test(k) && typeof v === 'string') out[k] = v;
    }
  }
  return out;
}

function resolveIsolatedExecutable(cmd: string, hostEnv: NodeJS.ProcessEnv, sandbox?: IsolationSandbox): string {
  if (!path.isAbsolute(cmd)) return cmd;
  const prefixes = blockedPathPrefixes(hostEnv);
  if (!isGstackBunShim(cmd) && !isBlockedPathOrReal(cmd, prefixes) && isExecutableByOther(cmd)) return cmd;
  const base = path.basename(cmd);
  if (sandbox?.hasPinnedBin && base === 'bun') {
    const hostDir = sandbox.pinnedBinSource ?? sandbox.bin;
    if (fs.existsSync(path.join(hostDir, base))) return path.join(sandbox.bin, base);
  }
  return base;
}

/**
 * Build the sudo + unshare (-m -n --pid --fork --mount-proc) + setpriv + env -i
 * argv array. Every binary path, env assignment, target command, and argument
 * is passed as a discrete argv slot with zero shell interpolation.
 */
export function buildIsolatedArgv(
  cmd: string,
  argv: readonly string[],
  sandbox: IsolationSandbox,
  hostEnv: NodeJS.ProcessEnv,
  config: IsolationConfig,
  opts: {
    timeoutSeconds?: number;
    extraAllowedEnv?: Record<string, string>;
    controlPipe?: boolean;
    cwd?: string;
    repoRoot?: string;
    proofReadOnlyPaths?: string[];
  } = {},
): { cmd: string; argv: string[]; outerEnv: NodeJS.ProcessEnv } {
  const isoEnv = buildIsolatedEnv(hostEnv, sandbox, opts.extraAllowedEnv);
  const envPairs = Object.entries(isoEnv).map(([k, v]) => `${k}=${v}`);
  const effectiveCmd = resolveIsolatedExecutable(cmd, hostEnv, sandbox);
  const binds = collectTmpBindPaths({
    cwd: opts.cwd,
    repoRoot: opts.repoRoot,
    env: hostEnv,
    extraAllowedEnv: opts.extraAllowedEnv,
    cmd: effectiveCmd,
    proofReadOnlyPaths: opts.proofReadOnlyPaths,
  });
  const timeoutPrefix = opts.timeoutSeconds && opts.timeoutSeconds > 0
    ? [config.bins.timeout, '--signal=TERM', '--kill-after=1', String(Math.max(1, Math.ceil(opts.timeoutSeconds)))]
    : [];
  const initScript = opts.controlPipe ? PIPE_INIT_SCRIPT : SYNC_INIT_SCRIPT;
  const stageRoot = sandbox.stageRoot ?? sandbox.root;
  const pinnedSource = sandbox.hasPinnedBin ? (sandbox.pinnedBinSource ?? '') : '';
  const targetCwd = opts.cwd ? normalizePosixPath(opts.cwd) : '';
  const fullArgv = [
    '-n', '--',
    ...timeoutPrefix,
    config.bins.unshare, '-m', '-n', '-i', '--pid', '--fork', '--mount-proc', '--kill-child=SIGKILL', '--',
    '/bin/sh', '-c', initScript, '_',
    config.bins.ip, config.bins.setpriv, config.bins.env, config.bins.mount, config.bins.chown, config.bins.chmod,
    String(config.uid), String(config.gid),
    stageRoot, pinnedSource, binds.rw.join('\n'), binds.ro.join('\n'), targetCwd,
    ...envPairs,
    '/bin/sh', '-c', 'exec "$@"', '_',
    effectiveCmd,
    ...argv,
  ];
  return {
    cmd: config.bins.sudo,
    argv: fullArgv,
    outerEnv: { PATH: DEFAULT_SAFE_PATH },
  };
}

/** Wrap an async pipe-controlled isolated ChildProcess with PID-reuse-safe signaling and cleanup. */
export function createIsolatedChildHandle(child: ChildProcess, sandbox: IsolationSandbox): IsolatedChildHandle {
  let exited = false;
  child.stdin?.on('error', () => { /* ignore EPIPE after child exit */ });
  const markExited = () => { exited = true; };
  child.once('exit', markExited);
  child.once('close', markExited);
  child.once('error', markExited);
  const alive = () => !exited && child.exitCode === null && child.signalCode === null;
  const closePipe = () => {
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.destroy();
    } catch { /* best effort */ }
  };
  const signal = (sig: 'SIGTERM' | 'SIGKILL') => {
    if (!alive()) { closePipe(); return; }
    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(sig === 'SIGTERM' ? 'TERM\n' : 'KILL\n');
        if (sig === 'SIGKILL') child.stdin.end();
      } else if (sig === 'SIGKILL') {
        closePipe();
      }
    } catch {
      if (sig === 'SIGKILL') closePipe();
    }
  };
  return { child, signal, closePipe, alive, markExited, cleanup: () => sandbox.cleanup() };
}

function removeStageDir(stageRoot: string): void {
  if (!isSafeTmpChild(stageRoot, 'gstack-iso-stage-')) return;
  try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch { /* best effort */ }
}

/**
 * Prepare a host-owned 0755 staging directory (never chowned to uid 65534)
 * for PID 1's private tmpfs mount and reuse/populate any shared read-only bun
 * binary directory. All 65534-owned sandbox dirs live strictly inside PID 1's
 * private mount-namespace tmpfs (/tmp/.gstack-sb/*).
 */
export function createSandbox(
  _config: IsolationConfig,
  hostEnv?: NodeJS.ProcessEnv,
  cwd?: string,
  explicitBun?: string,
): IsolationSandbox {
  const stageRoot = fs.mkdtempSync(path.join(isolatedTmpParent(), 'gstack-iso-stage-'));
  let pinnedBinSource: string | null = null;
  try {
    fs.chmodSync(stageRoot, 0o755);
    fs.mkdirSync(path.join(stageRoot, 'newtmp'), { mode: 0o755 });
    pinnedBinSource = stageSharedBunDir(hostEnv, cwd, explicitBun);
  } catch (e) {
    removeStageDir(stageRoot);
    throw e;
  }
  ACTIVE_SANDBOXES.add(stageRoot);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    ACTIVE_SANDBOXES.delete(stageRoot);
    removeStageDir(stageRoot);
  };
  return {
    root: SANDBOX_ROOT_IN_NS,
    stageRoot,
    pinnedBinSource,
    home: `${SANDBOX_ROOT_IN_NS}/home`,
    tmp: `${SANDBOX_ROOT_IN_NS}/tmp`,
    bin: `${SANDBOX_ROOT_IN_NS}/bin`,
    hasPinnedBin: pinnedBinSource !== null,
    xdgConfig: `${SANDBOX_ROOT_IN_NS}/xdg-config`,
    xdgCache: `${SANDBOX_ROOT_IN_NS}/xdg-cache`,
    xdgState: `${SANDBOX_ROOT_IN_NS}/xdg-state`,
    gstackState: `${SANDBOX_ROOT_IN_NS}/gstack`,
    gitConfig: `${SANDBOX_ROOT_IN_NS}/home/.gitconfig`,
    cleanup,
  };
}

/** Deterministically clean up any active host staging directories on signal/shutdown. */
export function cleanupActiveSandboxes(): void {
  for (const stageRoot of [...ACTIVE_SANDBOXES]) {
    ACTIVE_SANDBOXES.delete(stageRoot);
    removeStageDir(stageRoot);
  }
}

/** Validate the structured self-proof emitted from inside the isolated child. */
export function parseAndValidateProof(
  stdout: string,
  opts: { expectedSentinel: string; hostNamespaces?: { pid: string; net: string; mnt: string; ipc?: string } },
): { ok: true; proof: IsolationProofReport } | IsolationRefusal {
  const fields = new Map<string, string>();
  const netRaw: string[] = [];
  let inNet = false;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('netLinks=')) {
      inNet = true;
      const v = line.slice('netLinks='.length).trim();
      if (v) netRaw.push(v);
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0 && /^[A-Za-z][A-Za-z0-9_]*$/.test(line.slice(0, eq))) {
      inNet = false;
      fields.set(line.slice(0, eq), line.slice(eq + 1));
    } else if (inNet && line.trim()) {
      netRaw.push(line.trim());
    }
  }
  const fail = (why: string) => refuse('ISOLATION_PROOF',
    `isolated sandbox self-proof failed: ${why}`,
    'verify sudoers permits unshare -m -n --pid --fork --mount-proc and setpriv without user-namespace uid remapping, host sockets are isolated, and host state/drive directories stay 0700/0750',
  );
  const uidParts = (fields.get('uid') ?? '').trim().split(/\s+/).filter(Boolean);
  const gidParts = (fields.get('gid') ?? '').trim().split(/\s+/).filter(Boolean);
  if (uidParts.length !== 4 || !uidParts.every(u => u === String(ISOLATION_UID))) {
    return fail(`expected all Uid fields to be ${ISOLATION_UID}, got ${JSON.stringify(fields.get('uid') ?? '')}`);
  }
  if (gidParts.length !== 4 || !gidParts.every(g => g === String(ISOLATION_GID))) {
    return fail(`expected all Gid fields to be ${ISOLATION_GID}, got ${JSON.stringify(fields.get('gid') ?? '')}`);
  }
  const groups = (fields.get('groups') ?? '').trim().split(/\s+/).filter(Boolean);
  if (groups.length > 0) return fail(`expected empty supplementary Groups, got ${groups.join(',')}`);
  const capEff = (fields.get('capEff') ?? '').trim();
  if (capEff !== '0000000000000000') return fail(`expected CapEff=0000000000000000, got ${JSON.stringify(capEff)}`);
  const noNewPrivs = Number((fields.get('noNewPrivs') ?? '').trim());
  if (noNewPrivs !== 1) return fail(`expected NoNewPrivs=1, got ${JSON.stringify(fields.get('noNewPrivs') ?? '')}`);
  const rootOwner = (fields.get('rootOwner') ?? '').trim();
  const tmpOwner = (fields.get('tmpOwner') ?? '').trim();
  if (rootOwner !== '0:0') return fail(`expected / owner 0:0 (not userns remapped), got ${JSON.stringify(rootOwner)}`);
  if (tmpOwner !== '0:0') return fail(`expected /tmp owner 0:0 (not userns remapped), got ${JSON.stringify(tmpOwner)}`);
  const netLinks = netRaw.map(l => /^\d+:\s*([^:@\s]+)/.exec(l)?.[1] ?? '').filter(Boolean);
  const upLinks = netRaw
    .filter(l => /<[^>]*\bUP\b[^>]*>/.test(l))
    .map(l => /^\d+:\s*([^:@\s]+)/.exec(l)?.[1] ?? '')
    .filter(Boolean);
  if (!upLinks.includes('lo') || upLinks.some(n => n !== 'lo')) {
    return fail(`expected lo-only UP network namespace, got UP links: ${upLinks.join(',') || '(none)'}`);
  }
  const pid = Number((fields.get('pid') ?? '').trim());
  if (!Number.isInteger(pid) || pid <= 1) return fail(`expected target PID > 1 inside PID namespace, got ${JSON.stringify(fields.get('pid') ?? '')}`);
  const homeWritable = fields.get('homeWritable')?.trim() === '1';
  const tmpWritable = fields.get('tmpWritable')?.trim() === '1';
  if (!homeWritable || !tmpWritable) return fail(`synthetic HOME/TMPDIR not writable (home=${homeWritable}, tmp=${tmpWritable})`);
  if (!fields.has('sentinelValue')) return fail('self-proof output missing sentinelValue field');
  const sentinelVal = fields.get('sentinelValue') ?? '';
  if (sentinelVal !== '' || (opts.expectedSentinel && stdout.includes(opts.expectedSentinel))) {
    return fail('host sentinel env var leaked into isolated environment');
  }
  const stateRootBlocked = fields.get('stateRootBlocked')?.trim() === '1';
  const driveBlocked = fields.get('driveBlocked')?.trim() === '1';
  const socketsBlocked = fields.get('socketsBlocked')?.trim() === '1';
  if (!stateRootBlocked) return fail('host GSTACK_STATE_ROOT is readable by uid 65534 (expected 0700/0750 protection)');
  if (!driveBlocked) return fail('host ~/.capy/drive is readable by uid 65534 (expected 0700/0750 protection)');
  if (!socketsBlocked) return fail('host Unix domain sockets remain reachable under /tmp, /run, /var/tmp, or /dev/shm');
  if (opts.hostNamespaces) {
    const nsPid = (fields.get('nsPid') ?? '').trim();
    const nsNet = (fields.get('nsNet') ?? '').trim();
    const nsMnt = (fields.get('nsMnt') ?? '').trim();
    const nsIpc = (fields.get('nsIpc') ?? '').trim();
    if (!nsPid || nsPid === opts.hostNamespaces.pid) return fail('PID namespace inode matches host');
    if (!nsNet || nsNet === opts.hostNamespaces.net) return fail('network namespace inode matches host');
    if (!nsMnt || nsMnt === opts.hostNamespaces.mnt) return fail('mount namespace inode matches host');
    if (opts.hostNamespaces.ipc && (!nsIpc || nsIpc === opts.hostNamespaces.ipc)) return fail('IPC namespace inode matches host');
  }
  return {
    ok: true,
    proof: {
      uid: ISOLATION_UID, gid: ISOLATION_GID, groups, capEff, noNewPrivs, rootOwner, tmpOwner,
      netLinks, pid, homeWritable, tmpWritable, sentinelAbsent: true, stateRootBlocked, driveBlocked, socketsBlocked,
    },
  };
}

/**
 * Preflight and prove Linux mount+PID+net unshare/setpriv isolation on this
 * host before any repo test or command runs. Fails closed with
 * ISOLATION_UNSUPPORTED, ISOLATION_UNAVAILABLE, or ISOLATION_PROOF.
 */
export function preflightIsolation(opts: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repoRoot?: string;
  remote?: boolean;
  findBinary?: (name: string) => string | null;
  execProbe?: (cmd: string, argv: string[], o: { cwd?: string; env: NodeJS.ProcessEnv; timeout: number }) => { status: number | null; stdout: string; stderr: string; error?: Error };
} = {}): PreflightResult {
  const hostEnv = opts.env ?? process.env;
  const mode = resolveIsolationMode(true, hostEnv, { platform: opts.platform, remote: opts.remote });
  if (!mode.ok) return mode;

  const lookup = opts.findBinary ?? ((name: string) => findHostBinary(name, hostEnv));
  const resolved: Partial<IsolationBinaries> = {};
  const missing: string[] = [];
  for (const name of REQUIRED_BINS) {
    const found = lookup(name);
    if (!found || !SAFE_BIN_PATH.test(found)) missing.push(name);
    else resolved[name] = found;
  }
  if (missing.length) {
    return refuse('ISOLATION_UNAVAILABLE',
      `required Linux isolation binaries missing from PATH: ${missing.join(', ')}`,
      'install util-linux (unshare, setpriv, mount), iproute2 (ip), findutils (find), coreutils, and sudo, or run without --isolate-tests',
    );
  }
  const bins = resolved as IsolationBinaries;
  const draftConfig: IsolationConfig = {
    enabled: true,
    uid: ISOLATION_UID,
    gid: ISOLATION_GID,
    bins,
    proof: {
      uid: ISOLATION_UID, gid: ISOLATION_GID, groups: [], capEff: '0000000000000000',
      noNewPrivs: 1, rootOwner: '0:0', tmpOwner: '0:0', netLinks: ['lo'], pid: 2,
      homeWritable: true, tmpWritable: true, sentinelAbsent: true, stateRootBlocked: true, driveBlocked: true, socketsBlocked: true,
    },
  };

  let sandbox: IsolationSandbox;
  if (opts.execProbe) {
    sandbox = {
      root: SANDBOX_ROOT_IN_NS, stageRoot: '/tmp/gstack-iso-probe', pinnedBinSource: null,
      home: `${SANDBOX_ROOT_IN_NS}/home`, tmp: `${SANDBOX_ROOT_IN_NS}/tmp`,
      bin: `${SANDBOX_ROOT_IN_NS}/bin`, hasPinnedBin: false,
      xdgConfig: `${SANDBOX_ROOT_IN_NS}/xdg-config`, xdgCache: `${SANDBOX_ROOT_IN_NS}/xdg-cache`,
      xdgState: `${SANDBOX_ROOT_IN_NS}/xdg-state`, gstackState: `${SANDBOX_ROOT_IN_NS}/gstack`,
      gitConfig: `${SANDBOX_ROOT_IN_NS}/home/.gitconfig`, cleanup: () => {},
    };
  } else {
    try {
      sandbox = createSandbox(draftConfig, hostEnv, opts.repoRoot);
    } catch (e: any) {
      return refuse('ISOLATION_UNAVAILABLE',
        `cannot prepare isolated sandbox staging directory: ${e?.message ?? e}`,
        'verify /tmp is writable and any pinned bun path is allowlisted, or run without --isolate-tests',
      );
    }
  }

  try {
    const sentinel = `gstack-iso-sentinel-${randomBytes(8).toString('hex')}`;
    const hostStateRoot = resolveStateRoot(hostEnv);
    const stateCheck = hostStateRoot && fs.existsSync(hostStateRoot) ? hostStateRoot : '';
    const drivePath = hostEnv.HOME ? path.join(hostEnv.HOME, '.capy', 'drive') : '';
    const driveCheck = drivePath && fs.existsSync(drivePath) ? drivePath : '';
    const repoCheck = opts.repoRoot && fs.existsSync(opts.repoRoot) ? opts.repoRoot : '';
    const hostSockets = opts.execProbe ? [] : discoverHostSockets();
    const hostNamespaces = opts.execProbe ? undefined : readHostNamespaces();
    const probeEnv = { ...hostEnv, GSTACK_ISOLATION_SENTINEL: sentinel };
    const probeCwd = isolatedTmpParent();
    const built = buildIsolatedArgv(
      '/bin/sh',
      ['-c', PROOF_SCRIPT, '_', bins.ip, bins.find, stateCheck, driveCheck, repoCheck, ...hostSockets],
      sandbox,
      probeEnv,
      draftConfig,
      {
        timeoutSeconds: 10,
        extraAllowedEnv: { PATH: PROOF_SAFE_PATH },
        cwd: probeCwd,
        repoRoot: repoCheck || undefined,
        proofReadOnlyPaths: [stateCheck, driveCheck].filter(Boolean),
      },
    );
    const run = opts.execProbe
      ? opts.execProbe(built.cmd, built.argv, { cwd: probeCwd, env: { ...built.outerEnv, GSTACK_ISOLATION_SENTINEL: sentinel }, timeout: 15_000 })
      : spawnSync(built.cmd, built.argv, {
          cwd: probeCwd,
          encoding: 'utf8',
          timeout: 15_000,
          env: { ...built.outerEnv, GSTACK_ISOLATION_SENTINEL: sentinel },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    if (run.error || run.status !== 0) {
      const errText = (run.stderr || run.error?.message || `exit ${run.status}`).trim().slice(0, 300);
      return refuse('ISOLATION_UNAVAILABLE',
        `sudo -n unshare/setpriv preflight failed: ${errText}`,
        'verify non-interactive sudo permits unshare -m -n --pid --fork --mount-proc and setpriv on this host, or run without --isolate-tests',
      );
    }
    if (/^repoReadable=0$/m.test(run.stdout)) {
      return refuse('ISOLATION_UNAVAILABLE',
        `uid ${ISOLATION_UID} cannot traverse or read repository ${repoCheck}`,
        'ensure the checkout directory and its ancestors are readable/traversable (0755) for uid 65534 (outside 0700/0750 home directories)',
      );
    }
    const verified = parseAndValidateProof(run.stdout, { expectedSentinel: sentinel, hostNamespaces });
    if (!verified.ok) return verified;
    return { ok: true, config: { ...draftConfig, proof: verified.proof } };
  } finally {
    sandbox.cleanup();
  }
}

/** Resolve opt-in mode and, when enabled, run host preflight self-proof (fail-closed). */
export function resolveAndPreflightIsolation(
  cliFlag: boolean,
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: NodeJS.Platform; repoRoot?: string; remote?: boolean } = {},
): IsolationResolution {
  const mode = resolveIsolationMode(cliFlag, env, opts);
  if (!mode.ok) return mode;
  if (!mode.enabled) return { ok: true, enabled: false };
  const pre = preflightIsolation({ env, platform: opts.platform, repoRoot: opts.repoRoot, remote: opts.remote });
  if (!pre.ok) return pre;
  return { ok: true, enabled: true, config: pre.config };
}

/** Run one synchronous command inside a fresh isolated sandbox with hard timeout + deterministic cleanup. */
export function runIsolatedCommandSync(
  cmd: string,
  argv: readonly string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer?: number;
    isolation: IsolationConfig;
    extraAllowedEnv?: Record<string, string>;
  },
): {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
  timedOut: boolean;
  isolationError?: IsolationRefusal;
} {
  const effectiveEnv = opts.env ?? process.env;
  const explicitBun = path.isAbsolute(cmd) && path.basename(cmd) === 'bun' ? cmd : undefined;
  let sandbox: IsolationSandbox;
  try {
    sandbox = createSandbox(opts.isolation, effectiveEnv, opts.cwd, explicitBun);
  } catch (e: any) {
    const isolationError = refuse('ISOLATION_EXIT', `failed to create isolated sandbox: ${e?.message ?? e}`, 'verify /tmp staging and allowlisted bun paths remain available on this Linux host');
    return { status: null, signal: null, stdout: '', stderr: isolationError.detail, error: e instanceof Error ? e : new Error(isolationError.detail), timedOut: false, isolationError };
  }
  try {
    const timeoutSeconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    const built = buildIsolatedArgv(cmd, argv, sandbox, effectiveEnv, opts.isolation, {
      timeoutSeconds,
      extraAllowedEnv: opts.extraAllowedEnv,
      cwd: opts.cwd,
    });
    const startedAt = Date.now();
    const r = spawnSync(built.cmd, built.argv, {
      cwd: opts.cwd,
      encoding: 'utf8',
      timeout: opts.timeoutMs + 5_000,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      env: built.outerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const elapsed = Date.now() - startedAt;
    const killedAtLimit = (r.signal === 'SIGKILL' || r.status === 137) && elapsed >= Math.max(0, opts.timeoutMs - 500);
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || r.status === 124 || killedAtLimit;
    return {
      status: timedOut ? null : r.status,
      signal: r.signal,
      stdout: String(r.stdout ?? ''),
      stderr: String(r.stderr ?? ''),
      error: r.error,
      timedOut,
    };
  } finally {
    sandbox.cleanup();
  }
}

/** Run one bash -c script synchronously inside a fresh isolated sandbox. */
export function runIsolatedBashSync(
  script: string,
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer?: number;
    isolation: IsolationConfig;
    extraAllowedEnv?: Record<string, string>;
  },
): ReturnType<typeof runIsolatedCommandSync> {
  return runIsolatedCommandSync('bash', ['-c', script], opts);
}

/** Probe bun and node versions strictly inside the isolated sandbox (never as host). */
export function probeIsolatedRuntimeVersions(
  isolation: IsolationConfig,
  hostEnv: NodeJS.ProcessEnv,
  cwd: string,
): { ok: true; bun: string | null; node: string | null } | { ok: false } {
  const probeScript = 'bv=$(bun --version 2>/dev/null) && bv=$(printf "%s\n" "$bv" | head -n 1) || bv=""; nv=$(node --version 2>/dev/null) && nv=$(printf "%s\n" "$nv" | head -n 1) || nv=""; printf "bun=%s\nnode=%s\n" "$bv" "$nv"';
  const r = runIsolatedCommandSync('/bin/sh', ['-c', probeScript], { cwd, env: hostEnv, isolation, timeoutMs: 15_000 });
  if (r.isolationError || r.timedOut || r.status !== 0) return { ok: false };
  const clean = (k: string) => { const m = new RegExp(`^${k}=(.*)$`, 'm').exec(r.stdout); return m?.[1]?.trim().replace(/^v/, '') || null; };
  return { ok: true, bun: clean('bun'), node: clean('node') };
}
