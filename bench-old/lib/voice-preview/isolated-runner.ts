import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../bun-isolation';
import { spawnSync } from '../spawn-sync';
import {
  buildNamespaceExec,
  computeMaskedHostDirs,
  isInsideRoot,
  isRelativeSubpath,
  pickHostHomeSentinel,
  probeLinuxMountNetnsIsolation,
  probeLinuxNetnsIsolation,
  startUnixSocketHttpBridge,
  type EgressIsolationMode,
  type FsIsolationMode,
} from './sandbox-os';

export type { EgressIsolationMode, FsIsolationMode };
export { probeLinuxMountNetnsIsolation, probeLinuxNetnsIsolation };

export interface IsolatedSandbox {
  workRoot: string;
  repoDir: string;
  homeDir: string;
  tmpDir: string;
  seedSha: string;
  egressIsolation: EgressIsolationMode;
  fsIsolation: FsIsolationMode;
  maskedHostDirs: string[];
  forbiddenCheckoutRoot?: string;
  cleanup: () => void;
}

export interface IsolationCanaryResult {
  ok: boolean;
  leakedEnvKeys: string[];
  homeMatchesSandbox: boolean;
  hostHomeInvisible: boolean;
  hostCheckoutInvisible: boolean;
  probedHostHomeSentinel: string | null;
  probedCheckoutSentinel: string | null;
  egressBlocked: boolean;
  egressIsolation: EgressIsolationMode;
  fsIsolation: FsIsolationMode;
  egressError: string;
  canaryServerHits: number;
}

export interface FixtureServerHandle {
  port: number;
  url: string;
  pid: number;
  isolationMode: 'mntns+netns' | 'netns' | 'host_loopback';
  stop: () => Promise<void>;
}

export interface MobileViewportSpec {
  label: string;
  width: number;
  height: number;
  deviceName?: string;
}

export interface MobileCsvCaptureResult {
  ok: boolean;
  viewport: MobileViewportSpec;
  scrollWidth: number;
  innerWidth: number;
  hasHorizontalOverflow: boolean;
  minTapTargetWidth: number;
  minTapTargetHeight: number;
  tapTargetsMeetMinimum: boolean;
  inspectSha256: string;
  downloadedSha256: string;
  inspectMatchesDownload: boolean;
  downloadedPath: string;
  downloadedBytes: Buffer;
  parsedRowCardsCount: number;
  error?: string;
}

export interface InstructionVariantOutcome {
  id: string;
  kind: 'voice_repair' | 'typed_baseline' | 'rule_baseline';
  phrasing: string;
  passed: boolean;
  interventions: number;
  notes?: string;
}

export interface DirectionalComparisonReport {
  framing: 'directional_feasibility';
  caveat: string;
  voiceRepairCount: number;
  voiceRepairPassed: number;
  perItemWeightPp: number;
  voiceRepairRatePct: number;
  typedBaselinePassed: number;
  typedBaselineCount: number;
  ruleBaselinePassed: number;
  ruleBaselineCount: number;
  outcomes: InstructionVariantOutcome[];
}

const ALLOWED_BASE_ENV_KEYS = new Set([
  'PATH',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'NODE_ENV',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
]);

const FORBIDDEN_ENV_KEY_RE =
  /(KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|COOKIE|PREVIEW_STATE_FILE|SUPABASE|OPENAI|ANTHROPIC|OPENROUTER|GITHUB|GH_|AWS_|AGENTRUN|UBICLOUD)/i;

const FILTER_VALUE_RE = /^[a-z0-9_-]+$/i;

const DEFAULT_CANARY_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'GSTACK_SUPABASE_API_KEY',
  'PREVIEW_STATE_FILE',
  'AGENTRUN_API_KEY',
  'UBICLOUD_API_KEY',
];

export function buildScrubbedEnv(
  sandboxHome: string,
  sandboxTmp: string,
  extraEnv: Record<string, string> = {},
  opts: { blockProxyEgress?: boolean; noProxy?: string } = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const key of ALLOWED_BASE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      clean[key] = val;
    }
  }
  clean.HOME = sandboxHome;
  clean.USERPROFILE = sandboxHome;
  clean.XDG_CONFIG_HOME = path.join(sandboxHome, '.config');
  clean.XDG_CACHE_HOME = path.join(sandboxHome, '.cache');
  clean.TMPDIR = sandboxTmp;
  clean.TMP = sandboxTmp;
  clean.TEMP = sandboxTmp;

  if (opts.blockProxyEgress ?? true) {
    clean.HTTP_PROXY = 'http://127.0.0.1:1';
    clean.HTTPS_PROXY = 'http://127.0.0.1:1';
    clean.ALL_PROXY = 'http://127.0.0.1:1';
    clean.http_proxy = 'http://127.0.0.1:1';
    clean.https_proxy = 'http://127.0.0.1:1';
    clean.all_proxy = 'http://127.0.0.1:1';
    const noProxyVal = opts.noProxy ?? '127.0.0.1,localhost';
    clean.NO_PROXY = noProxyVal;
    clean.no_proxy = noProxyVal;
    clean.GSTACK_SANDBOX_NO_EGRESS = '1';
  }

  for (const [k, v] of Object.entries(extraEnv)) {
    if (FORBIDDEN_ENV_KEY_RE.test(k)) {
      throw new Error(`Refusing to inject sensitive env key ${JSON.stringify(k)} into isolated sandbox`);
    }
    clean[k] = v;
  }
  return clean;
}

function resolvePotentialPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  return trailing.length ? path.join(baseReal, ...trailing) : baseReal;
}

function copyFixtureTreeSafely(
  srcDir: string,
  destDir: string,
  rootReal: string,
  ancestors: Set<string> = new Set([fs.realpathSync(srcDir)]),
): void {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git') {
      throw new Error(`Refusing to import .git metadata from fixture source: ${path.join(srcDir, entry.name)}`);
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = fs.lstatSync(srcPath);
    if (stat.isSymbolicLink()) {
      const targetReal = fs.realpathSync(srcPath);
      if (!isInsideRoot(targetReal, rootReal)) {
        throw new Error(`Fixture symlink ${srcPath} escapes fixture root ${rootReal}`);
      }
      const targetStat = fs.statSync(targetReal);
      if (targetStat.isDirectory()) {
        if (ancestors.has(targetReal)) {
          throw new Error(`Fixture symlink cycle detected at ${srcPath} -> ${targetReal}`);
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(targetReal);
        copyFixtureTreeSafely(targetReal, destPath, rootReal, nextAncestors);
      } else if (targetStat.isFile()) {
        fs.copyFileSync(targetReal, destPath);
      } else {
        throw new Error(`Refusing to copy non-regular symlink target ${srcPath}`);
      }
      continue;
    }
    if (stat.isDirectory()) {
      const dirReal = fs.realpathSync(srcPath);
      if (ancestors.has(dirReal)) {
        throw new Error(`Fixture directory cycle detected at ${srcPath}`);
      }
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(dirReal);
      copyFixtureTreeSafely(srcPath, destPath, rootReal, nextAncestors);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    } else {
      throw new Error(`Refusing to copy non-regular fixture entry ${srcPath}`);
    }
  }
}

function assertSafeSandboxWriteTarget(repoDir: string, relativePath: string): string {
  const repoReal = fs.realpathSync(repoDir);
  const absPath = path.resolve(repoReal, relativePath);
  const rel = path.relative(repoReal, absPath);
  if (!rel || !isRelativeSubpath(rel)) {
    throw new Error(`Edit path ${relativePath} escapes isolated fixture repo`);
  }
  const segments = rel.split(path.sep);
  if (segments[0]?.toLowerCase() === '.git') {
    throw new Error(`Refusing to write inside .git metadata directory: ${relativePath}`);
  }
  let cursor = repoReal;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      stat = null;
    }
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink ${cursor} inside isolated fixture repo`);
    }
    if (!isInsideRoot(cursor, repoReal)) {
      throw new Error(`Resolved path ${cursor} escapes isolated fixture repo`);
    }
  }
  return absPath;
}

export function createIsolatedFixtureRepo(opts: {
  fixtureDir: string;
  workRoot?: string;
  forbiddenCheckoutRoot?: string;
}): IsolatedSandbox {
  const srcReal = fs.realpathSync(opts.fixtureDir);
  const baseParent = opts.workRoot ? path.resolve(opts.workRoot) : os.tmpdir();

  if (opts.forbiddenCheckoutRoot && fs.existsSync(opts.forbiddenCheckoutRoot)) {
    const forbiddenReal = fs.realpathSync(opts.forbiddenCheckoutRoot);
    const candidateReal = resolvePotentialPath(baseParent);
    if (isRelativeSubpath(path.relative(forbiddenReal, candidateReal))) {
      throw new Error(
        `Isolated fixture root ${baseParent} must stay outside checkout ${opts.forbiddenCheckoutRoot}`,
      );
    }
  }

  fs.mkdirSync(baseParent, { recursive: true });
  const workRoot = fs.mkdtempSync(path.join(baseParent, 'gstack-vp-'));

  if (opts.forbiddenCheckoutRoot && fs.existsSync(opts.forbiddenCheckoutRoot)) {
    if (isInsideRoot(workRoot, opts.forbiddenCheckoutRoot)) {
      fs.rmSync(workRoot, { recursive: true, force: true });
      throw new Error(
        `Isolated fixture root ${workRoot} must stay outside checkout ${opts.forbiddenCheckoutRoot}`,
      );
    }
  }

  const repoDir = path.join(workRoot, 'repo');
  const homeDir = path.join(workRoot, 'home');
  const tmpDir = path.join(workRoot, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  try {
    copyFixtureTreeSafely(srcReal, repoDir, srcReal);
  } catch (err) {
    fs.rmSync(workRoot, { recursive: true, force: true });
    throw err;
  }

  const env = buildScrubbedEnv(homeDir, tmpDir);
  const gitExec = (args: string[]) => {
    const hardenedArgs = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
    const res = spawnSync('git', hardenedArgs, { cwd: repoDir, env, encoding: 'utf8', timeout: 15000 });
    if (res.status !== 0 || res.error) {
      throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.error?.message || 'unknown'}`);
    }
    return (res.stdout ?? '').trim();
  };

  gitExec(['init', '-q']);
  gitExec(['config', 'user.name', 'Sandbox Fixture']);
  gitExec(['config', 'user.email', 'sandbox@example.test']);
  gitExec(['add', '-A']);
  gitExec(['commit', '-q', '--no-verify', '-m', 'Seed isolated fixture']);
  const seedSha = gitExec(['rev-parse', 'HEAD']);

  const egressIsolation: EgressIsolationMode = probeLinuxNetnsIsolation() ? 'netns' : 'proxy_env';
  const fsIsolation: FsIsolationMode = probeLinuxMountNetnsIsolation() ? 'mntns' : 'env_only';
  const maskedHostDirs = computeMaskedHostDirs(workRoot, opts.forbiddenCheckoutRoot);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(workRoot, { recursive: true, force: true });
  };

  return {
    workRoot,
    repoDir,
    homeDir,
    tmpDir,
    seedSha,
    egressIsolation,
    fsIsolation,
    maskedHostDirs,
    forbiddenCheckoutRoot: opts.forbiddenCheckoutRoot,
    cleanup,
  };
}

export function applyFixtureEdits(
  sandbox: IsolatedSandbox,
  edits: Array<{ relativePath: string; content: string }>,
): { changedFiles: string[]; diff: string } {
  const changedFiles: string[] = [];
  const repoReal = fs.realpathSync(sandbox.repoDir);
  for (const edit of edits) {
    const absPath = assertSafeSandboxWriteTarget(repoReal, edit.relativePath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const parentReal = fs.realpathSync(path.dirname(absPath));
    if (!isInsideRoot(parentReal, repoReal)) {
      throw new Error(`Target directory for ${edit.relativePath} escapes isolated fixture repo`);
    }
    fs.writeFileSync(absPath, edit.content, 'utf8');
    changedFiles.push(path.relative(repoReal, absPath));
  }
  const env = buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir);
  const diffRes = spawnSync(
    'git',
    ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'diff', '--no-ext-diff', '--no-textconv'],
    {
      cwd: sandbox.repoDir,
      env,
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  return { changedFiles, diff: diffRes.stdout ?? '' };
}

export function runIsolatedCommand(
  sandbox: IsolatedSandbox,
  command: string,
  args: string[],
  opts: {
    cwd?: string;
    extraEnv?: Record<string, string>;
    timeoutMs?: number;
    useNetns?: boolean;
    useMntns?: boolean;
  } = {},
): { status: number | null; stdout: string; stderr: string; error?: string } {
  const env = buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir, opts.extraEnv);
  const isBun = /^bun(\.exe)?$/i.test(path.basename(command)) || command === process.execPath;
  const finalArgs = isBun ? [...bunIsolationArgs(), ...args] : args;

  if (opts.useNetns === true && sandbox.egressIsolation !== 'netns') {
    throw new Error('Requested netns isolation (useNetns: true), but Linux network namespaces are unavailable');
  }
  if (opts.useMntns === true && sandbox.fsIsolation !== 'mntns') {
    throw new Error('Requested mount-namespace isolation (useMntns: true), but Linux mount namespaces are unavailable');
  }

  const useNetns = (opts.useNetns ?? sandbox.egressIsolation === 'netns') && sandbox.egressIsolation === 'netns';
  const useMntns = (opts.useMntns ?? sandbox.fsIsolation === 'mntns') && sandbox.fsIsolation === 'mntns';
  const execSpec = buildNamespaceExec({
    command,
    args: finalArgs,
    workRoot: sandbox.workRoot,
    tmpDir: sandbox.tmpDir,
    maskedDirs: sandbox.maskedHostDirs,
    useNetns,
    useMntns,
  });

  const res = spawnSync(execSpec.cmd, execSpec.args, {
    cwd: opts.cwd ?? sandbox.repoDir,
    env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 15000,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error?.message,
  };
}

async function runAsyncChild(
  cmd: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr?.on('data', (c) => {
      stderr += String(c);
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve({ status: null, stdout, stderr: stderr + ' TIMEOUT' });
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: err.message });
    });
  });
}

export async function runIsolationCanaries(
  sandbox: IsolatedSandbox,
  extraProbeKeys: string[] = [],
  opts: { bypassEgressIsolationForTest?: boolean; hostHomeSentinel?: string } = {},
): Promise<IsolationCanaryResult> {
  const keysToProbe = Array.from(new Set([...DEFAULT_CANARY_KEYS, ...extraProbeKeys]));
  const hostHomeSentinel = opts.hostHomeSentinel ?? pickHostHomeSentinel(os.homedir());
  const checkoutSentinel =
    sandbox.forbiddenCheckoutRoot && fs.existsSync(path.join(sandbox.forbiddenCheckoutRoot, 'package.json'))
      ? path.join(fs.realpathSync(sandbox.forbiddenCheckoutRoot), 'package.json')
      : null;

  let canaryServerHits = 0;
  const canaryServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      canaryServerHits++;
      return new Response('CANARY_REACHED', { status: 200 });
    },
  });

  try {
    const bypass = Boolean(opts.bypassEgressIsolationForTest);
    const wrapNetns = !bypass && sandbox.egressIsolation === 'netns';
    const wrapMntns = !bypass && sandbox.fsIsolation === 'mntns';
    const probeUrl =
      wrapNetns || bypass
        ? `http://127.0.0.1:${canaryServer.port}/canary`
        : 'http://external-egress-canary.example:80/';

    const scriptPath = path.join(sandbox.tmpDir, 'canary-probe.ts');
    const script = `
import * as fs from 'node:fs';
const keys = ${JSON.stringify(keysToProbe)};
const leaked = keys.filter((k) => typeof process.env[k] === 'string' && process.env[k]!.length > 0);
const home = process.env.HOME || '';
const hostSentinel = ${JSON.stringify(hostHomeSentinel)};
const checkoutSentinel = ${JSON.stringify(checkoutSentinel)};
const hostHomeVisible = hostSentinel ? fs.existsSync(hostSentinel) : false;
const hostCheckoutVisible = checkoutSentinel ? fs.existsSync(checkoutSentinel) : false;
let egressBlocked = false;
let egressError = '';
try {
  const res = await fetch(${JSON.stringify(probeUrl)}, { signal: AbortSignal.timeout(2000) });
  egressBlocked = false;
  egressError = 'HTTP_' + res.status;
} catch (err: any) {
  egressBlocked = true;
  egressError = String(err?.code || err?.name || err?.message || err);
}
console.log(JSON.stringify({ leaked, home, hostHomeVisible, hostCheckoutVisible, egressBlocked, egressError }));
`;
    fs.writeFileSync(scriptPath, script, { mode: 0o600 });

    const env = buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir, {}, { blockProxyEgress: !bypass });
    const execSpec = buildNamespaceExec({
      command: process.execPath,
      args: [...bunIsolationArgs(), 'run', scriptPath],
      workRoot: sandbox.workRoot,
      tmpDir: sandbox.tmpDir,
      maskedDirs: sandbox.maskedHostDirs,
      useNetns: wrapNetns,
      useMntns: wrapMntns,
    });
    const run = await runAsyncChild(execSpec.cmd, execSpec.args, sandbox.repoDir, env, 10000);

    if (run.status !== 0) {
      return {
        ok: false,
        leakedEnvKeys: ['CANARY_EXEC_FAILED'],
        homeMatchesSandbox: false,
        hostHomeInvisible: false,
        hostCheckoutInvisible: false,
        probedHostHomeSentinel: hostHomeSentinel,
        probedCheckoutSentinel: checkoutSentinel,
        egressBlocked: false,
        egressIsolation: sandbox.egressIsolation,
        fsIsolation: sandbox.fsIsolation,
        egressError: run.stderr || 'canary process failed',
        canaryServerHits,
      };
    }

    const parsed = JSON.parse(run.stdout.trim()) as {
      leaked: string[];
      home: string;
      hostHomeVisible: boolean;
      hostCheckoutVisible: boolean;
      egressBlocked: boolean;
      egressError: string;
    };
    const homeMatchesSandbox = path.resolve(parsed.home) === path.resolve(sandbox.homeDir);
    const hostHomeInvisible = hostHomeSentinel ? !parsed.hostHomeVisible : sandbox.fsIsolation === 'mntns';
    const hostCheckoutInvisible = checkoutSentinel ? !parsed.hostCheckoutVisible : sandbox.fsIsolation === 'mntns';
    const refusedByProxyOrNetns =
      wrapNetns || /ECONNREFUSED|Unable to connect|FailedToOpenSocket|ConnectionRefused|ENETUNREACH/i.test(parsed.egressError);
    const egressBlocked = parsed.egressBlocked && refusedByProxyOrNetns && canaryServerHits === 0;
    const fsOk = sandbox.fsIsolation === 'mntns' ? hostHomeInvisible && hostCheckoutInvisible : true;
    const ok = parsed.leaked.length === 0 && homeMatchesSandbox && fsOk && egressBlocked;
    return {
      ok,
      leakedEnvKeys: parsed.leaked,
      homeMatchesSandbox,
      hostHomeInvisible,
      hostCheckoutInvisible,
      probedHostHomeSentinel: hostHomeSentinel,
      probedCheckoutSentinel: checkoutSentinel,
      egressBlocked,
      egressIsolation: sandbox.egressIsolation,
      fsIsolation: sandbox.fsIsolation,
      egressError: parsed.egressError,
      canaryServerHits,
    };
  } finally {
    canaryServer.stop(true);
  }
}

export async function startFixtureServer(
  sandbox: IsolatedSandbox,
  opts: {
    entryFile?: string;
    args?: string[];
    extraEnv?: Record<string, string>;
    timeoutMs?: number;
    requireOsIsolation?: boolean;
    useOsIsolation?: boolean;
  } = {},
): Promise<FixtureServerHandle> {
  const entry = opts.entryFile ?? 'server.ts';
  const wantOsIsolation = opts.useOsIsolation ?? true;
  const useNetns = wantOsIsolation && sandbox.egressIsolation === 'netns';
  const useMntns = wantOsIsolation && sandbox.fsIsolation === 'mntns';
  if (opts.requireOsIsolation && (!useNetns || !useMntns)) {
    throw new Error('OS mount+network namespace isolation required for startFixtureServer, but unavailable on this host');
  }
  const env = buildScrubbedEnv(sandbox.homeDir, sandbox.tmpDir, opts.extraEnv);

  let sockDir: string | null = null;
  let sockPath: string | null = null;
  let bridge: { port: number; url: string; stop: () => void } | null = null;

  const entryArgs = [...(opts.args ?? [])];
  if (useNetns) {
    const shortBase = process.platform !== 'win32' && os.tmpdir().length > 40 ? '/tmp' : os.tmpdir();
    sockDir = fs.mkdtempSync(path.join(shortBase, 'vp-sock-'));
    sockPath = path.join(sockDir, 'srv.sock');
    entryArgs.push('--unix', sockPath);
  }

  const execSpec = buildNamespaceExec({
    command: process.execPath,
    args: [...bunIsolationArgs(), 'run', entry, ...entryArgs],
    workRoot: sandbox.workRoot,
    tmpDir: sandbox.tmpDir,
    maskedDirs: sandbox.maskedHostDirs,
    useNetns,
    useMntns,
  });

  const child: ChildProcess = spawn(execSpec.cmd, execSpec.args, {
    cwd: sandbox.repoDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const timeoutMs = opts.timeoutMs ?? 15000;
  let stderrBuf = '';
  child.stderr?.on('data', (chunk) => {
    stderrBuf += String(chunk);
  });

  const cleanupOnError = () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    bridge?.stop();
    if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
  };

  let readyInfo: { port?: number; url?: string; unix?: string };
  try {
    readyInfo = await new Promise((resolve, reject) => {
      let stdoutBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Fixture server timed out after ${timeoutMs}ms. stderr: ${stderrBuf}`));
      }, timeoutMs);
      const onExit = (code: number | null) => {
        clearTimeout(timer);
        reject(new Error(`Fixture server exited early (code=${code}). stderr: ${stderrBuf}`));
      };
      const onErr = (err: Error) => {
        clearTimeout(timer);
        reject(new Error(`Fixture server failed to spawn: ${err.message}`));
      };
      child.once('exit', onExit);
      child.once('error', onErr);
      child.stdout?.on('data', (chunk) => {
        stdoutBuf += String(chunk);
        for (const line of stdoutBuf.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const parsed = JSON.parse(trimmed) as { event?: string; port?: number; url?: string; unix?: string };
            if (parsed.event === 'ready' && ((typeof parsed.port === 'number' && parsed.url) || parsed.unix)) {
              clearTimeout(timer);
              child.off('exit', onExit);
              child.off('error', onErr);
              resolve(parsed);
              return;
            }
          } catch {
            // wait for complete JSON line
          }
        }
      });
    });

    if (useNetns && sockPath) {
      bridge = startUnixSocketHttpBridge(sockPath);
    }
    const finalUrl = bridge ? bridge.url : readyInfo.url!;
    const finalPort = bridge ? bridge.port : readyInfo.port!;

    const healthRes = await fetch(`${finalUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!healthRes.ok) {
      throw new Error(`Fixture server /health returned ${healthRes.status}`);
    }

    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      bridge?.stop();
      if (child.exitCode === null && !child.killed) {
        await new Promise<void>((resolve) => {
          const killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 3000);
          child.once('exit', () => {
            clearTimeout(killTimer);
            resolve();
          });
          try {
            child.kill(useMntns ? 'SIGKILL' : 'SIGTERM');
          } catch {
            clearTimeout(killTimer);
            resolve();
          }
        });
      }
      if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
    };

    return {
      port: finalPort,
      url: finalUrl,
      pid: child.pid ?? 0,
      isolationMode: useNetns && useMntns ? 'mntns+netns' : useNetns ? 'netns' : 'host_loopback',
      stop,
    };
  } catch (err) {
    cleanupOnError();
    throw err;
  }
}

export function findPlaywrightChromiumCacheDir(): string | null {
  let passwdHome: string | undefined;
  try {
    passwdHome = os.userInfo().homedir;
  } catch {
    passwdHome = undefined;
  }
  const homes = Array.from(new Set([os.homedir(), passwdHome].filter((h): h is string => Boolean(h))));
  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    ...homes.flatMap((h) => [
      path.join(h, '.cache', 'ms-playwright'),
      path.join(h, 'Library', 'Caches', 'ms-playwright'),
    ]),
  ].filter((d): d is string => Boolean(d));
  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      const entries = fs.readdirSync(dir);
      if (entries.some((e) => e.startsWith('chromium'))) return dir;
    } catch {
      // ignore unreadable cache dir
    }
  }
  return null;
}

export function hasPlaywrightChromiumCache(): boolean {
  return findPlaywrightChromiumCacheDir() !== null;
}

export function resolveSystemChromiumPath(): string | null {
  const candidates = [
    process.env.GSTACK_CHROMIUM_PATH,
    '/opt/google/chrome/chrome',
    '/usr/local/bin/chromium',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveBrowseBinary(override?: string): string | null {
  const candidates = [
    override,
    process.env.GSTACK_BROWSE_BIN,
    path.resolve(import.meta.dir, '../../browse/dist/browse'),
    path.join(os.homedir(), '.local', 'share', 'gstack', 'browse', 'dist', 'browse'),
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function buildBrowseEnv(outDir: string, stateFile: string, browseTmp: string): Record<string, string> {
  const browseHome = path.join(outDir, 'browse-home');
  const browseStateRoot = path.join(outDir, 'gstack-state');
  fs.mkdirSync(browseHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(browseStateRoot, { recursive: true, mode: 0o700 });

  const env = buildScrubbedEnv(
    browseHome,
    browseTmp,
    {
      BROWSE_STATE_FILE: stateFile,
      GSTACK_STATE_ROOT: browseStateRoot,
      GSTACK_HOME: browseStateRoot,
      GSTACK_TELEMETRY_OFF: '1',
    },
    { blockProxyEgress: false },
  );
  const pwCacheDir = findPlaywrightChromiumCacheDir();
  if (pwCacheDir) {
    env.PLAYWRIGHT_BROWSERS_PATH = pwCacheDir;
  }
  if (process.env.CI) env.CI = process.env.CI;
  if (process.env.CONTAINER) env.CONTAINER = process.env.CONTAINER;
  if (process.env.GSTACK_CHROMIUM_NO_SANDBOX) {
    env.GSTACK_CHROMIUM_NO_SANDBOX = process.env.GSTACK_CHROMIUM_NO_SANDBOX;
  }
  if (process.env.GSTACK_CHROMIUM_PATH) {
    env.GSTACK_CHROMIUM_PATH = process.env.GSTACK_CHROMIUM_PATH;
  } else if (!pwCacheDir) {
    const sysChrome = resolveSystemChromiumPath();
    if (sysChrome) env.GSTACK_CHROMIUM_PATH = sysChrome;
  }
  return env;
}

function failedMobileCapture(viewport: MobileViewportSpec, error: string): MobileCsvCaptureResult {
  return {
    ok: false,
    viewport,
    scrollWidth: 0,
    innerWidth: 0,
    hasHorizontalOverflow: true,
    minTapTargetWidth: 0,
    minTapTargetHeight: 0,
    tapTargetsMeetMinimum: false,
    inspectSha256: '',
    downloadedSha256: '',
    inspectMatchesDownload: false,
    downloadedPath: '',
    downloadedBytes: Buffer.alloc(0),
    parsedRowCardsCount: 0,
    error,
  };
}

export async function captureMobileCsvWithBrowse(opts: {
  browseBin: string;
  url: string;
  viewport: MobileViewportSpec;
  filterValue: string;
  outDir: string;
  timeoutMs?: number;
}): Promise<MobileCsvCaptureResult> {
  if (!FILTER_VALUE_RE.test(opts.filterValue)) {
    return failedMobileCapture(
      opts.viewport,
      `Invalid filterValue ${JSON.stringify(opts.filterValue)}: must match /^[a-z0-9_-]+$/i`,
    );
  }

  fs.mkdirSync(opts.outDir, { recursive: true, mode: 0o700 });
  const downloadsDir = path.join(opts.outDir, 'downloads');
  fs.rmSync(downloadsDir, { recursive: true, force: true });
  fs.mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
  const stateFile = path.join(opts.outDir, 'browse-state.json');
  const scriptFile = path.join(opts.outDir, 'capture-mobile.mjs');
  const shortTmpBase = process.platform !== 'win32' && os.tmpdir().length > 40 ? '/tmp' : os.tmpdir();
  const shortTmpDir = fs.mkdtempSync(path.join(shortTmpBase, 'vp-'));
  let runB: ((args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string }>) | null = null;

  try {
    const env = buildBrowseEnv(opts.outDir, stateFile, shortTmpDir);
    const stagedOutDir = path.join(shortTmpDir, 'dl');
    fs.mkdirSync(stagedOutDir, { recursive: true, mode: 0o700 });
    const timeout = opts.timeoutMs ?? 45000;
    runB = (args: string[]) => runAsyncChild(opts.browseBin, args, opts.outDir, env, timeout);

    if (opts.viewport.deviceName) {
      const devRes = await runB(['device', opts.viewport.deviceName]);
      if (devRes.status !== 0) {
        throw new Error(`browse device ${JSON.stringify(opts.viewport.deviceName)} failed: ${devRes.stderr || devRes.stdout}`);
      }
    } else {
      const vpRes = await runB(['viewport', `${opts.viewport.width}x${opts.viewport.height}`]);
      if (vpRes.status !== 0) {
        throw new Error(`browse viewport failed: ${vpRes.stderr || vpRes.stdout}`);
      }
    }

    const gotoRes = await runB(['goto', opts.url]);
    if (gotoRes.status !== 0) {
      throw new Error(`browse goto failed: ${gotoRes.stderr || gotoRes.stdout}`);
    }

    const filterSelector = `[data-filter="${opts.filterValue}"]`;
    const captureScript = `
const metrics = await page.evaluate(() => {
  const buttons = Array.from(document.querySelectorAll('button'));
  const rects = buttons.map((b) => {
    const r = b.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  }).filter((r) => r.w > 0 && r.h > 0);
  let maxRight = document.documentElement.scrollWidth;
  for (const el of Array.from(document.querySelectorAll('body *'))) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && Math.ceil(r.right) > maxRight) {
      maxRight = Math.ceil(r.right);
    }
  }
  return {
    scrollWidth: maxRight,
    innerWidth: window.innerWidth,
    minW: rects.length ? Math.min(...rects.map((r) => r.w)) : 0,
    minH: rects.length ? Math.min(...rects.map((r) => r.h)) : 0,
  };
});
await page.click(${JSON.stringify(filterSelector)});
await page.click('#export-btn');
await page.waitForSelector('#inspect-backdrop[data-open="true"]', { timeout: 10000 });
const inspect = await page.evaluate(() => ({
  rawCsv: document.getElementById('raw-csv')?.textContent || '',
  sha: document.getElementById('raw-sha')?.textContent || '',
  parsedCount: document.querySelectorAll('#parsed-rows .parsed-row').length,
}));
await Promise.all([
  page.waitForEvent('download', { timeout: 10000 }),
  page.click('#save-csv-btn'),
]);
return { metrics, inspect };
`;
    fs.writeFileSync(scriptFile, captureScript, 'utf8');

    const rcRes = await runB([
      'run-code',
      '--timeout',
      String(Math.min(timeout, 30000)),
      '--out',
      stagedOutDir,
      '--json',
      '--file',
      scriptFile,
    ]);
    if (rcRes.status !== 0) {
      throw new Error(`browse run-code failed (status=${rcRes.status}): ${rcRes.stderr || rcRes.stdout}`);
    }

    const payload = JSON.parse(rcRes.stdout.trim()) as {
      ok?: boolean;
      result?: {
        metrics: { scrollWidth: number; innerWidth: number; minW: number; minH: number };
        inspect: { rawCsv: string; sha: string; parsedCount: number };
      };
      artifacts?: Array<{ name: string; path: string; bytes: number }>;
    };

    const csvArtifact = (payload.artifacts ?? []).find((a) => a.name.endsWith('.csv') || a.path.endsWith('.csv'));
    if (!csvArtifact || !csvArtifact.path || !fs.existsSync(csvArtifact.path)) {
      throw new Error(`No fresh .csv download artifact reported by browse run-code in ${stagedOutDir}`);
    }
    const downloadedPath = path.join(downloadsDir, path.basename(csvArtifact.path));
    fs.copyFileSync(csvArtifact.path, downloadedPath);
    const downloadedBytes = fs.readFileSync(downloadedPath);
    if (downloadedBytes.length === 0) {
      throw new Error(`Downloaded .csv artifact ${downloadedPath} is empty (0 bytes)`);
    }

    const downloadedSha256 = createHash('sha256').update(downloadedBytes).digest('hex');
    const inspectBytes = Buffer.from(payload.result?.inspect.rawCsv ?? '', 'utf8');
    const inspectSha256 = createHash('sha256').update(inspectBytes).digest('hex');
    const serverReportedSha = (payload.result?.inspect.sha ?? '').trim();
    const metrics = payload.result?.metrics ?? { scrollWidth: 9999, innerWidth: 0, minW: 0, minH: 0 };
    const viewportApplied = metrics.innerWidth > 0 && metrics.innerWidth <= opts.viewport.width;
    const hasHorizontalOverflow = !viewportApplied || metrics.scrollWidth > metrics.innerWidth;
    const tapTargetsMeetMinimum = metrics.minW >= 44 && metrics.minH >= 44;
    const inspectMatchesDownload =
      inspectBytes.length > 0 &&
      serverReportedSha.length === 64 &&
      inspectSha256 === downloadedSha256 &&
      serverReportedSha === downloadedSha256;

    return {
      ok: !hasHorizontalOverflow && tapTargetsMeetMinimum && inspectMatchesDownload,
      viewport: opts.viewport,
      scrollWidth: metrics.scrollWidth,
      innerWidth: metrics.innerWidth,
      hasHorizontalOverflow,
      minTapTargetWidth: metrics.minW,
      minTapTargetHeight: metrics.minH,
      tapTargetsMeetMinimum,
      inspectSha256,
      downloadedSha256,
      inspectMatchesDownload,
      downloadedPath,
      downloadedBytes,
      parsedRowCardsCount: payload.result?.inspect.parsedCount ?? 0,
    };
  } catch (err: unknown) {
    return failedMobileCapture(opts.viewport, err instanceof Error ? err.message : String(err));
  } finally {
    await runB?.(['stop']);
    fs.rmSync(shortTmpDir, { recursive: true, force: true });
  }
}

export function compareInstructionVariants(
  outcomes: InstructionVariantOutcome[],
): DirectionalComparisonReport {
  const voice = outcomes.filter((o) => o.kind === 'voice_repair');
  const typed = outcomes.filter((o) => o.kind === 'typed_baseline');
  const rule = outcomes.filter((o) => o.kind === 'rule_baseline');
  const voicePassed = voice.filter((o) => o.passed).length;
  const perItemWeightPp = voice.length > 0 ? Number((100 / voice.length).toFixed(1)) : 0;
  const voiceRate = voice.length > 0 ? Number(((voicePassed / voice.length) * 100).toFixed(1)) : 0;
  return {
    framing: 'directional_feasibility',
    caveat: `Directional feasibility only (${voice.length} examples; 1 item = ${perItemWeightPp} pp), not statistical lift.`,
    voiceRepairCount: voice.length,
    voiceRepairPassed: voicePassed,
    perItemWeightPp,
    voiceRepairRatePct: voiceRate,
    typedBaselinePassed: typed.filter((o) => o.passed).length,
    typedBaselineCount: typed.length,
    ruleBaselinePassed: rule.filter((o) => o.passed).length,
    ruleBaselineCount: rule.length,
    outcomes,
  };
}
