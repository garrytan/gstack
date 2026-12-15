/**
 * pregate/isolation — opt-in Linux unshare/setpriv isolated test launcher.
 *
 * When explicitly enabled (--isolate-tests or GSTACK_PREGATE_ISOLATE=1), every
 * untrusted repo test, guard, regen, inventory, selection-manifest, or evidence
 * command runs inside a fresh Linux PID + network namespace as uid/gid 65534
 * (nobody:nogroup) with empty supplementary groups, CapEff=0, NoNewPrivs=1,
 * loopback-only networking, a strict environment allowlist, and a private 0700
 * 65534:65534 synthetic HOME/TMPDIR/GSTACK_STATE_ROOT cleaned up on exit.
 *
 * Strictly opt-in (default OFF with zero behavior change) and strictly
 * fail-closed: unsupported OS, invalid env, --remote combination, missing
 * privileges/binaries, or any failed kernel self-proof refuses before running
 * any repo code, with zero automatic unisolated fallback.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveStateRoot } from '../state-root';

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

export interface IsolationBinaries {
  sudo: string;
  unshare: string;
  setpriv: string;
  ip: string;
  timeout: string;
  kill: string;
  chown: string;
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
  home: string;
  tmp: string;
  xdgConfig: string;
  xdgCache: string;
  xdgState: string;
  gstackState: string;
  gitConfig: string;
  cleanup: () => void;
}

const REQUIRED_BINS = ['sudo', 'unshare', 'setpriv', 'ip', 'timeout', 'kill', 'chown', 'rm', 'env'] as const;
const SAFE_BIN_PATH = /^\/[A-Za-z0-9._\/+-]+$/;
const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_PASSTHROUGH_ENV = [
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'NO_COLOR', 'FORCE_COLOR',
  'CI', 'GITHUB_ACTIONS', 'GSTACK_BUN_CONFIG', 'PREGATE_FILES_FILE', 'GSTACK_REGEN_SCRATCH',
] as const;
const DEFAULT_SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const ACTIVE_SANDBOXES = new Map<string, IsolationBinaries>();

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

function isExecutableFile(p: string): boolean {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findHostBinary(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const dirs = [...pathDirs];
  if (pathDirs.some(d => d === '/usr/bin' || d === '/bin')) {
    for (const sbin of ['/usr/sbin', '/sbin']) {
      if (!dirs.includes(sbin)) dirs.push(sbin);
    }
  }
  for (const dir of dirs) {
    const full = path.join(dir, name);
    if (SAFE_BIN_PATH.test(full) && isExecutableFile(full)) return full;
  }
  return null;
}

function sanitizePath(rawPath: string | undefined, hostEnv: NodeJS.ProcessEnv): string {
  const entries = (rawPath ?? DEFAULT_SAFE_PATH).split(':').filter(e => e.startsWith('/'));
  const blockedPrefixes = [resolveStateRoot(hostEnv)];
  if (hostEnv.HOME) blockedPrefixes.push(path.join(hostEnv.HOME, '.capy'));
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const dir of entries) {
    const norm = path.posix.normalize(dir);
    if (seen.has(norm)) continue;
    if (blockedPrefixes.some(p => p && (norm === p || norm.startsWith(`${p}/`)))) continue;
    seen.add(norm);
    filtered.push(norm);
  }
  return filtered.length ? filtered.join(':') : DEFAULT_SAFE_PATH;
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
    PATH: sanitizePath(hostEnv.PATH, hostEnv),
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

function resolveIsolatedExecutable(cmd: string, hostEnv: NodeJS.ProcessEnv): string {
  if (!path.isAbsolute(cmd)) return cmd;
  const hostHome = hostEnv.HOME;
  if (hostHome && (cmd === hostHome || cmd.startsWith(`${hostHome}/`))) {
    try {
      const st = fs.statSync(hostHome);
      if ((st.mode & 0o001) === 0) return path.basename(cmd);
    } catch {
      return path.basename(cmd);
    }
  }
  return cmd;
}

/**
 * Build the sudo + unshare + setpriv + env -i argv array.
 * Every binary path, env assignment, target command, and target argument is
 * passed as a discrete argv slot with zero shell interpolation.
 */
export function buildIsolatedArgv(
  cmd: string,
  argv: readonly string[],
  sandbox: IsolationSandbox,
  hostEnv: NodeJS.ProcessEnv,
  config: IsolationConfig,
  opts: { timeoutSeconds?: number; extraAllowedEnv?: Record<string, string> } = {},
): { cmd: string; argv: string[]; outerEnv: NodeJS.ProcessEnv } {
  const isoEnv = buildIsolatedEnv(hostEnv, sandbox, opts.extraAllowedEnv);
  const envPairs = Object.entries(isoEnv).map(([k, v]) => `${k}=${v}`);
  const effectiveCmd = resolveIsolatedExecutable(cmd, hostEnv);
  const timeoutPrefix = opts.timeoutSeconds && opts.timeoutSeconds > 0
    ? [config.bins.timeout, '--signal=TERM', '--kill-after=1', String(Math.max(1, Math.ceil(opts.timeoutSeconds)))]
    : [];
  const fullArgv = [
    '-n', '--',
    ...timeoutPrefix,
    config.bins.unshare, '-n', '--pid', '--fork', '--mount-proc', '--kill-child=SIGKILL', '--',
    '/bin/sh', '-c',
    'ip_bin=$1; setpriv_bin=$2; env_bin=$3; uid=$4; gid=$5; shift 5; "$ip_bin" link set lo up && exec "$setpriv_bin" --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs -- "$env_bin" -i -- "$@"',
    '_',
    config.bins.ip, config.bins.setpriv, config.bins.env, String(config.uid), String(config.gid),
    ...envPairs,
    '/bin/sh', '-c', '"$@"; rc=$?; exit $rc',
    '_',
    effectiveCmd,
    ...argv,
  ];
  return {
    cmd: config.bins.sudo,
    argv: fullArgv,
    outerEnv: { PATH: hostEnv.PATH ?? DEFAULT_SAFE_PATH },
  };
}

function isTraversableByOther(dir: string): boolean {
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

/** Return a tmp parent traversable by uid 65534 (falls back to /tmp if host $TMPDIR is 0700). */
export function isolatedTmpParent(): string {
  const candidate = os.tmpdir();
  return isTraversableByOther(candidate) ? candidate : '/tmp';
}

function isSafeTmpChild(dir: string, prefix: string): boolean {
  if (!path.isAbsolute(dir) || dir.includes('..')) return false;
  try {
    const allowedParents = new Set<string>([fs.realpathSync(os.tmpdir())]);
    try { allowedParents.add(fs.realpathSync('/tmp')); } catch {}
    const parentReal = fs.realpathSync(path.dirname(dir));
    if (!allowedParents.has(parentReal)) return false;
    if (!path.basename(dir).startsWith(prefix)) return false;
    const st = fs.lstatSync(dir);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function removeSandboxDir(root: string, bins: IsolationBinaries): void {
  if (!isSafeTmpChild(root, 'gstack-iso-')) return;
  const r = spawnSync(bins.sudo, ['-n', '--', bins.rm, '-rf', '--', root], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  if (r.status !== 0 && fs.existsSync(root)) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best-effort fallback */ }
  }
}

/** Create a private 0700 65534:65534 synthetic HOME/TMPDIR/GSTACK_STATE_ROOT sandbox. */
export function createSandbox(config: IsolationConfig): IsolationSandbox {
  const root = fs.mkdtempSync(path.join(isolatedTmpParent(), 'gstack-iso-'));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const xdgConfig = path.join(root, 'xdg-config');
  const xdgCache = path.join(root, 'xdg-cache');
  const xdgState = path.join(root, 'xdg-state');
  const gstackState = path.join(root, 'gstack');
  const gitConfig = path.join(home, '.gitconfig');
  try {
    for (const d of [home, tmp, xdgConfig, xdgCache, xdgState, gstackState]) {
      fs.mkdirSync(d, { mode: 0o700 });
    }
    fs.writeFileSync(gitConfig, '[safe]\n\tdirectory = *\n', { mode: 0o600 });
    fs.chmodSync(root, 0o700);
    const ch = spawnSync(
      config.bins.sudo,
      ['-n', '--', config.bins.chown, '-R', `${config.uid}:${config.gid}`, '--', root],
      { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (ch.status !== 0) {
      throw new Error(`chown sandbox failed (exit ${ch.status}): ${(ch.stderr ?? '').trim()}`);
    }
  } catch (e) {
    removeSandboxDir(root, config.bins);
    throw e;
  }
  ACTIVE_SANDBOXES.set(root, config.bins);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    ACTIVE_SANDBOXES.delete(root);
    removeSandboxDir(root, config.bins);
  };
  return { root, home, tmp, xdgConfig, xdgCache, xdgState, gstackState, gitConfig, cleanup };
}

/** Deterministically clean up any active synthetic sandboxes on signal/shutdown. */
export function cleanupActiveSandboxes(): void {
  for (const [root, bins] of [...ACTIVE_SANDBOXES.entries()]) {
    ACTIVE_SANDBOXES.delete(root);
    removeSandboxDir(root, bins);
  }
}

/** Signal a root/65534-owned isolated process group via sudo -n kill. */
export function killIsolatedGroup(pgid: number, signal: NodeJS.Signals, config?: IsolationConfig): boolean {
  if (process.platform !== 'linux' || !Number.isInteger(pgid) || pgid <= 1) return false;
  const sudoBin = config?.bins.sudo ?? findHostBinary('sudo', process.env) ?? '/usr/bin/sudo';
  const killBin = config?.bins.kill ?? findHostBinary('kill', process.env) ?? '/usr/bin/kill';
  const sigName = signal.replace(/^SIG/, '');
  const r = spawnSync(sudoBin, ['-n', '--', killBin, `-${sigName}`, '--', `-${pgid}`], {
    encoding: 'utf8',
    timeout: 5_000,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return r.status === 0;
}

/** Validate the structured self-proof emitted from inside the isolated child. */
export function parseAndValidateProof(
  stdout: string,
  opts: { expectedSentinel: string },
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
    'verify sudoers permits unshare/setpriv without user-namespace uid remapping and host state/drive directories stay 0700/0750',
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
  const netLinks = netRaw
    .map(l => /^\d+:\s*([^:@\s]+)/.exec(l)?.[1] ?? '')
    .filter(Boolean);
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
  const sentinelVal = fields.get('sentinelValue') ?? '';
  if (sentinelVal !== '' || (opts.expectedSentinel && stdout.includes(opts.expectedSentinel))) {
    return fail('host sentinel env var leaked into isolated environment');
  }
  const stateRootBlocked = fields.get('stateRootBlocked')?.trim() === '1';
  const driveBlocked = fields.get('driveBlocked')?.trim() === '1';
  if (!stateRootBlocked) return fail('host GSTACK_STATE_ROOT is readable by uid 65534 (expected 0700/0750 protection)');
  if (!driveBlocked) return fail('host ~/.capy/drive is readable by uid 65534 (expected 0700/0750 protection)');
  return {
    ok: true,
    proof: {
      uid: ISOLATION_UID,
      gid: ISOLATION_GID,
      groups,
      capEff,
      noNewPrivs,
      rootOwner,
      tmpOwner,
      netLinks,
      pid,
      homeWritable,
      tmpWritable,
      sentinelAbsent: true,
      stateRootBlocked,
      driveBlocked,
    },
  };
}

const PROOF_SCRIPT = `
ip_bin=$1
state_dir=$2
drive_dir=$3
repo_dir=$4
uid_val=$(awk '/^Uid:/ {print $2"\t"$3"\t"$4"\t"$5}' /proc/self/status)
gid_val=$(awk '/^Gid:/ {print $2"\t"$3"\t"$4"\t"$5}' /proc/self/status)
grp_val=$(awk '/^Groups:/ {$1=""; sub(/^\t|^ /, ""); print}' /proc/self/status)
cap_val=$(awk '/^CapEff:/ {print $2}' /proc/self/status)
nnp_val=$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)
root_own=$(stat -c '%u:%g' /)
tmp_own=$(stat -c '%u:%g' /tmp)
hw=0; ( : > "$HOME/.probe" && rm -f "$HOME/.probe" ) 2>/dev/null && hw=1
tw=0; ( : > "$TMPDIR/.probe" && rm -f "$TMPDIR/.probe" ) 2>/dev/null && tw=1
sb=1; if [ -n "$state_dir" ] && ls "$state_dir" >/dev/null 2>&1; then sb=0; fi
db=1; if [ -n "$drive_dir" ] && ls "$drive_dir" >/dev/null 2>&1; then db=0; fi
ro=1; if [ -n "$repo_dir" ] && ! ( [ -r "$repo_dir" ] && [ -x "$repo_dir" ] ); then ro=0; fi
printf 'uid=%s\n' "$uid_val"
printf 'gid=%s\n' "$gid_val"
printf 'groups=%s\n' "$grp_val"
printf 'capEff=%s\n' "$cap_val"
printf 'noNewPrivs=%s\n' "$nnp_val"
printf 'rootOwner=%s\n' "$root_own"
printf 'tmpOwner=%s\n' "$tmp_own"
printf 'pid=%s\n' "$$"
printf 'homeWritable=%s\n' "$hw"
printf 'tmpWritable=%s\n' "$tw"
printf 'sentinelValue=%s\n' "$GSTACK_ISOLATION_SENTINEL"
printf 'stateRootBlocked=%s\n' "$sb"
printf 'driveBlocked=%s\n' "$db"
printf 'repoReadable=%s\n' "$ro"
printf 'netLinks='
"$ip_bin" -o link show
`;

/**
 * Preflight and prove Linux unshare/setpriv isolation on this host before any
 * repo test or command runs. Fails closed with ISOLATION_UNSUPPORTED,
 * ISOLATION_UNAVAILABLE, or ISOLATION_PROOF.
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
      'install util-linux (unshare, setpriv), iproute2 (ip), coreutils, and sudo, or run without --isolate-tests',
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
      homeWritable: true, tmpWritable: true, sentinelAbsent: true, stateRootBlocked: true, driveBlocked: true,
    },
  };

  let sandbox: IsolationSandbox;
  if (opts.execProbe) {
    sandbox = {
      root: '/tmp/gstack-iso-probe', home: '/tmp/gstack-iso-probe/home', tmp: '/tmp/gstack-iso-probe/tmp',
      xdgConfig: '/tmp/gstack-iso-probe/xdg-config', xdgCache: '/tmp/gstack-iso-probe/xdg-cache',
      xdgState: '/tmp/gstack-iso-probe/xdg-state', gstackState: '/tmp/gstack-iso-probe/gstack',
      gitConfig: '/tmp/gstack-iso-probe/home/.gitconfig', cleanup: () => {},
    };
  } else {
    try {
      sandbox = createSandbox(draftConfig);
    } catch (e: any) {
      return refuse('ISOLATION_UNAVAILABLE',
        `cannot prepare isolated sandbox directory via sudo -n: ${e?.message ?? e}`,
        'ensure non-interactive sudo (sudo -n) is available on this Linux host, or run without --isolate-tests',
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
    const probeEnv = { ...hostEnv, GSTACK_ISOLATION_SENTINEL: sentinel };
    const built = buildIsolatedArgv(
      '/bin/sh',
      ['-c', PROOF_SCRIPT, '_', bins.ip, stateCheck, driveCheck, repoCheck],
      sandbox,
      probeEnv,
      draftConfig,
      { timeoutSeconds: 10 },
    );
    const probeCwd = isolatedTmpParent();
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
        'verify non-interactive sudo permits unshare -n --pid --fork --mount-proc and setpriv on this host, or run without --isolate-tests',
      );
    }
    if (/^repoReadable=0$/m.test(run.stdout)) {
      return refuse('ISOLATION_UNAVAILABLE',
        `uid ${ISOLATION_UID} cannot traverse or read repository ${repoCheck}`,
        'ensure the checkout directory and its ancestors are readable/traversable (0755) for uid 65534 (outside 0700/0750 home directories)',
      );
    }
    const verified = parseAndValidateProof(run.stdout, { expectedSentinel: sentinel });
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
  let sandbox: IsolationSandbox;
  try {
    sandbox = createSandbox(opts.isolation);
  } catch (e: any) {
    const isolationError = refuse('ISOLATION_EXIT', `failed to create isolated sandbox: ${e?.message ?? e}`, 'verify sudo -n chown/rm remain available on this Linux host');
    return { status: null, signal: null, stdout: '', stderr: isolationError.detail, error: e instanceof Error ? e : new Error(isolationError.detail), timedOut: false, isolationError };
  }
  try {
    const timeoutSeconds = Math.max(1, Math.ceil(opts.timeoutMs / 1000));
    const built = buildIsolatedArgv(cmd, argv, sandbox, opts.env ?? process.env, opts.isolation, {
      timeoutSeconds,
      extraAllowedEnv: opts.extraAllowedEnv,
    });
    const r = spawnSync(built.cmd, built.argv, {
      cwd: opts.cwd,
      encoding: 'utf8',
      timeout: opts.timeoutMs + 5_000,
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      env: built.outerEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || r.status === 124;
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

/**
 * Prepare a temporary regen scratch worktree under os.tmpdir() (prefix gstack-regen-)
 * so uid 65534 can read inputs and write generated outputs while keeping .git owned by the host.
 */
export function prepareIsolatedScratchDir(
  dir: string,
  config: IsolationConfig,
): { origDotGit: Buffer | null } {
  if (!isSafeTmpChild(dir, 'gstack-regen-')) {
    throw new Error(`refusing to chown non-regen directory: ${dir}`);
  }
  const dotGitPath = path.join(dir, '.git');
  const origDotGit = fs.existsSync(dotGitPath) && !fs.lstatSync(dotGitPath).isSymbolicLink()
    ? fs.readFileSync(dotGitPath)
    : null;
  fs.chmodSync(dir, 0o755);
  const targets = [dir];
  for (const entry of fs.readdirSync(dir)) {
    if (entry === '.git') continue;
    const full = path.join(dir, entry);
    if (fs.lstatSync(full).isSymbolicLink()) continue;
    targets.push(full);
  }
  // Own top dir (non-recursively) and each non-.git non-symlink child recursively to 65534:65534.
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

/** Restore host uid:gid ownership on a temporary regen scratch worktree and verify .git was not tampered with. */
export function restoreHostScratchDir(
  dir: string,
  config: IsolationConfig,
  opts: { origDotGit: Buffer | null },
): { dotGitTampered: boolean } {
  if (!isSafeTmpChild(dir, 'gstack-regen-')) return { dotGitTampered: false };
  const hostUid = process.getuid ? process.getuid() : 0;
  const hostGid = process.getgid ? process.getgid() : 0;
  spawnSync(config.bins.sudo, ['-n', '--', config.bins.chown, '-hR', `${hostUid}:${hostGid}`, '--', dir], {
    encoding: 'utf8',
    timeout: 30_000,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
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
      try { fs.rmSync(dotGitPath, { recursive: true, force: true }); } catch {}
      fs.writeFileSync(dotGitPath, opts.origDotGit);
    }
  }
  return { dotGitTampered };
}
