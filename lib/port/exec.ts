import * as path from 'node:path';
import { bunIsolationArgs, emptyBunConfig } from '../bun-isolation';
import { expandSpecEnv } from './cmd-vars';
import { redactFindingSpans } from '../redact-engine';
import { SafeReportRootError, assertOwnedPath } from '../safe-report-root';
import { spawnSync } from '../spawn-sync';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  HARD_MAX_OUTPUT_BYTES,
  PortError,
  type CommandSpec,
  type ConfigProvenance,
} from './types';

export const REDACTED_WITHHELD = '[REDACTED: output incomplete or unredacted]';
export const DEFAULT_TAIL_CHARS = 4096;

const POSIX_ENV_ALLOWLIST = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TMPDIR',
  'TZ',
  'SHELL',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOMODCACHE',
  'GOCACHE',
  'BUN_INSTALL',
  'NVM_DIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'CI',
  'NO_COLOR',
]);

const WINDOWS_ENV_ALLOWLIST = new Set([
  'SystemRoot',
  'SYSTEMROOT',
  'PATHEXT',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'NUMBER_OF_PROCESSORS',
  'OS',
]);

const UNSAFE_CI_EVENTS = new Set(['pull_request_target', 'workflow_run']);

interface ActiveProcessEntry {
  pid: number;
  detached: boolean;
}

const activeProcesses = new Set<ActiveProcessEntry>();
const cleanupCallbacks = new Set<() => void>();
let signalHandlersInstalled = false;

export function registerCleanupHook(fn: () => void): () => void {
  ensureSignalHandlers();
  cleanupCallbacks.add(fn);
  return () => {
    cleanupCallbacks.delete(fn);
  };
}

export function killProcessGroup(pid: number, detached: boolean, force = false): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return;
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(detached ? -pid : pid, sig);
  } catch {
    // Process group (or non-detached process) already exited; never fall back to bare pid when detached.
  }
}

function handleTerminationSignal(signal: NodeJS.Signals): void {
  for (const entry of activeProcesses) {
    killProcessGroup(entry.pid, entry.detached, true);
  }
  activeProcesses.clear();
  for (const fn of [...cleanupCallbacks]) {
    try {
      fn();
    } catch {
      // Best-effort cleanup during signal shutdown.
    }
  }
  cleanupCallbacks.clear();
  process.exit(signal === 'SIGINT' ? 130 : 143);
}

function ensureSignalHandlers(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on('SIGINT', () => handleTerminationSignal('SIGINT'));
  process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
}

/**
 * Unconditionally redact the COMPLETE bounded output buffer BEFORE any clipping,
 * tail extraction, or diagnostic formatting. Withholds the entire payload if the
 * buffer was truncated or if redactFindingSpans returns null (marker-only secrets
 * like PEM private keys or unlocatable spans).
 */
export function redactCompleteOutput(
  raw: Buffer | string,
  truncated: boolean,
): string {
  if (truncated) return REDACTED_WITHHELD;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
  if (!text) return '';
  const byteLen = Buffer.byteLength(text, 'utf8');
  const scrubbed = redactFindingSpans(text, {
    repoVisibility: 'public',
    maxBytes: Math.max(1024 * 1024, byteLen + 4096),
  });
  if (scrubbed === null) return REDACTED_WITHHELD;
  return scrubbed;
}

/** Clip text ONLY after full-buffer redaction has already succeeded. */
export function clipRedactedTail(redacted: string, maxChars = DEFAULT_TAIL_CHARS): string {
  if (redacted === REDACTED_WITHHELD) return redacted;
  if (redacted.length <= maxChars) return redacted;
  return `...[clipped ${redacted.length - maxChars} chars]...\n${redacted.slice(-maxChars)}`;
}

export function formatRedactedArgv(argv: readonly string[]): string {
  const joined = argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
  return redactCompleteOutput(joined, false);
}

export function assertSafeCandidateCiEvent(env: NodeJS.ProcessEnv = process.env): void {
  const events = [env.GSTACK_PORT_CI_EVENT, env.GITHUB_EVENT_NAME]
    .map((v) => (v ?? '').trim().toLowerCase())
    .filter(Boolean);
  const unsafe = events.find((e) => UNSAFE_CI_EVENTS.has(e));
  if (unsafe) {
    throw new PortError(
      'PORT_UNSAFE_CI_EVENT',
      `GITHUB_EVENT_NAME=${unsafe} is not permitted for candidate-code commands`,
    );
  }
}

export function resolveMaxOutputBytes(
  cliMax?: number,
  configMax?: number,
): number {
  const raw = cliMax ?? configMax ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isInteger(raw) || raw < 1024 || raw > HARD_MAX_OUTPUT_BYTES) {
    throw new PortError(
      'PORT_USAGE',
      `max_output_bytes must be an integer between 1024 and ${HARD_MAX_OUTPUT_BYTES} (got ${raw})`,
    );
  }
  return raw;
}

function isBunExecutable(bin: string): boolean {
  const base = path.basename(bin).toLowerCase();
  return base === 'bun' || base === 'bun.exe';
}

/**
 * Enforce Bun isolation on every spawned Bun adapter:
 * - ALWAYS pass --no-env-file (never load candidate .env files).
 * - When configProvenance === 'base' and a base-declared --config=... or spec.bun_config
 *   is present, preserve that explicit base --config while STILL passing --no-env-file.
 * - Otherwise inject bunIsolationArgs() (--no-env-file + --config=<empty>).
 */
function isBunConfigFlag(arg: string): 'exact' | 'eq' | null {
  if (arg === '--config' || arg === '-c') return 'exact';
  if (arg.startsWith('--config=') || arg.startsWith('-c=')) return 'eq';
  return null;
}

function isBunEnvFileFlag(arg: string): 'exact' | 'eq' | null {
  if (arg === '--env-file') return 'exact';
  if (arg.startsWith('--env-file=')) return 'eq';
  return null;
}

const BUN_FLAGS_WITH_VALUE = new Set([
  '-c', '--config', '--env-file', '--cwd',
  '-r', '--preload', '--require', '--import',
  '-F', '--filter', '--shell', '--elide-lines',
  '--watch-kill-signal', '--inspect', '--inspect-wait', '--inspect-brk',
  '--cpu-prof-name', '--cpu-prof-dir', '--cpu-prof-interval',
  '--heap-prof-name', '--heap-prof-dir', '--heap-prof-interval',
  '--install', '--unhandled-rejections', '--console-depth', '--user-agent',
  '--cron-title', '--cron-period', '--main-fields', '--extension-order',
  '--tsconfig-override', '-d', '--define', '--drop', '--feature',
  '-l', '--loader', '--jsx-factory', '--jsx-fragment',
  '--jsx-import-source', '--jsx-runtime', '-e', '--eval', '-p', '--print',
  '--conditions', '--port', '--target',
]);

function findBunSubcommandIndex(rest: readonly string[]): number {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--' || a === '-' || !a.startsWith('-')) return i;
    if (BUN_FLAGS_WITH_VALUE.has(a) && i + 1 < rest.length) i++;
  }
  return rest.length;
}

function specDeclaresBunConfig(specArgv: readonly string[]): boolean {
  const rest = specArgv.slice(1);
  const stop = findBunSubcommandIndex(rest);
  for (let i = 0; i < stop; i++) {
    const a = rest[i]!;
    if (isBunConfigFlag(a)) return true;
    if (BUN_FLAGS_WITH_VALUE.has(a)) i++;
  }
  return false;
}

export function enforceBunIsolation(
  argv: readonly string[],
  spec: CommandSpec,
  configProvenance: ConfigProvenance,
): string[] {
  if (argv.length === 0 || !isBunExecutable(argv[0]!)) return [...argv];
  const [bin, ...rest] = argv;
  const iso = bunIsolationArgs();
  const stop = findBunSubcommandIndex(rest);
  const subcmd = stop < rest.length ? rest[stop] : undefined;
  let flagLimit = stop;
  if (subcmd === 'run') {
    flagLimit = stop + 1 + findBunSubcommandIndex(rest.slice(stop + 1));
  } else if (subcmd === 'test') {
    const dd = rest.indexOf('--', stop + 1);
    flagLimit = dd >= 0 ? dd : rest.length;
  }

  const cleaned: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (i < flagLimit && i !== stop) {
      const envFlag = isBunEnvFileFlag(a);
      if (envFlag) {
        if (envFlag === 'exact' && i + 1 < flagLimit) i++;
        continue;
      }
      if (configProvenance !== 'base' || i > stop) {
        const cfgFlag = isBunConfigFlag(a);
        if (cfgFlag) {
          if (cfgFlag === 'exact' && i + 1 < flagLimit) i++;
          continue;
        }
      }
      if (i < stop && a === '--no-env-file') {
        continue;
      }
      if (BUN_FLAGS_WITH_VALUE.has(a) && i + 1 < flagLimit) {
        cleaned.push(a, rest[i + 1]!);
        i++;
        continue;
      }
    }
    cleaned.push(a);
  }

  const baseDeclaredConfig = configProvenance === 'base' && specDeclaresBunConfig(spec.argv);
  const hasBaseConfig = configProvenance === 'base' && (Boolean(spec.bun_config) || baseDeclaredConfig);

  const prefix: string[] = [iso[0]!];
  if (hasBaseConfig) {
    if (spec.bun_config && !baseDeclaredConfig) {
      prefix.push(`--config=${spec.bun_config}`);
    }
  } else {
    prefix.push(`--config=${emptyBunConfig()}`);
  }
  return [bin!, ...prefix, ...cleaned];
}

export function expandCommandArgv(
  argv: readonly string[],
  vars: Record<string, string | string[] | undefined>,
): string[] {
  const out: string[] = [];
  for (const token of argv) {
    const exactMatch = /^\{([a-zA-Z0-9_]+)\}$/.exec(token);
    if (exactMatch) {
      const key = exactMatch[1]!;
      const val = vars[key];
      const safeFile = (s: string) =>
        (key === 'file' || key === 'files') && s.startsWith('-') ? `./${s}` : s;
      if (Array.isArray(val)) {
        out.push(...val.map(safeFile));
        continue;
      }
      if (typeof val === 'string') {
        out.push(safeFile(val));
        continue;
      }
    }
    const replaced = token.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, key: string) => {
      const val = vars[key];
      if (typeof val === 'string') return val;
      if (Array.isArray(val)) return val.join(' ');
      return m;
    });
    out.push(replaced);
  }
  return out;
}

export function buildAllowlistedEnv(
  spec: CommandSpec,
  opts: {
    envPassthrough?: readonly string[];
    extraEnv?: Record<string, string>;
    vars?: Record<string, string | string[] | undefined>;
    baseEnv?: NodeJS.ProcessEnv;
  } = {},
): Record<string, string> {
  const src = opts.baseEnv ?? process.env;
  const allow = new Set<string>(POSIX_ENV_ALLOWLIST);
  if (process.platform === 'win32') {
    for (const k of WINDOWS_ENV_ALLOWLIST) allow.add(k);
  }
  for (const k of opts.envPassthrough ?? []) allow.add(k);

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v !== undefined && allow.has(k)) {
      out[k] = v;
    }
  }
  if (spec.env) {
    const strVars: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.vars ?? {})) {
      if (typeof v === 'string') strVars[k] = v;
    }
    const expandedEnv = Object.keys(strVars).length > 0 ? expandSpecEnv(spec, strVars) : spec.env;
    for (const [k, v] of Object.entries(expandedEnv)) out[k] = v;
  }
  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) out[k] = v;
  }
  return out;
}

export async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onExceed: () => void,
  registerCancel?: (cancelFn: () => void) => void,
): Promise<{ buf: Buffer; truncated: boolean; exceeded: boolean; totalBytes: number }> {
  if (!stream) return { buf: Buffer.alloc(0), truncated: false, exceeded: false, totalBytes: 0 };
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;
  let cancelled = false;
  let reachedEof = false;
  let doneStream = false;
  if (registerCancel) {
    registerCancel(() => {
      if (doneStream) return;
      cancelled = true;
      chunks.length = 0;
      void reader.cancel().catch(() => {});
    });
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        if (!cancelled && !exceeded) reachedEof = true;
        doneStream = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        onExceed();
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancel errors after kill.
        }
        break;
      }
      if (!cancelled) chunks.push(Buffer.from(value));
    }
  } catch {
    chunks.length = 0;
  } finally {
    doneStream = true;
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  const truncated = exceeded || cancelled || !reachedEof;
  return {
    buf: truncated ? Buffer.alloc(0) : Buffer.concat(chunks),
    truncated,
    exceeded,
    totalBytes,
  };
}

export interface RunAdapterOpts {
  name: string;
  spec: CommandSpec;
  cwd: string;
  allowRepoCommands: boolean;
  configProvenance: ConfigProvenance;
  vars?: Record<string, string | string[] | undefined>;
  envPassthrough?: readonly string[];
  extraEnv?: Record<string, string>;
  timeoutOverrideMs?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  skipCiEventCheck?: boolean;
}

export interface AdapterRunResult {
  argv: string[];
  exitCode: number | null;
  signalCode: string | null;
  timedOut: boolean;
  outputCapExceeded: boolean;
  durationMs: number;
  stdoutRaw: Buffer;
  stderrRaw: Buffer;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutRedacted: string;
  stderrRedacted: string;
}

export function assertRepoCommandsAllowed(
  name: string,
  spec: CommandSpec,
  allowRepoCommands: boolean,
  configProvenance: ConfigProvenance,
  vars: Record<string, string | string[] | undefined> = {},
): void {
  if (allowRepoCommands) return;
  const expanded = expandCommandArgv(spec.argv, vars);
  const argv = enforceBunIsolation(expanded, spec, configProvenance);
  const shown = formatRedactedArgv(argv);
  throw new PortError(
    'PORT_COMMANDS_DISABLED',
    `${name} requires --allow-repo-commands (executes: ${shown})`,
    { fixOverride: `ask the user before rerunning with --allow-repo-commands (executes: ${shown})` },
  );
}

export async function runAdapterCommand(opts: RunAdapterOpts): Promise<AdapterRunResult> {
  if (!opts.skipCiEventCheck) assertSafeCandidateCiEvent();
  const expanded = expandCommandArgv(opts.spec.argv, opts.vars ?? {});
  const argv = enforceBunIsolation(expanded, opts.spec, opts.configProvenance);
  if (!opts.allowRepoCommands) {
    const shown = formatRedactedArgv(argv);
    throw new PortError(
      'PORT_COMMANDS_DISABLED',
      `${opts.name} requires --allow-repo-commands (executes: ${shown})`,
      { fixOverride: `ask the user before rerunning with --allow-repo-commands (executes: ${shown})` },
    );
  }
  if (argv.length === 0) {
    throw new PortError('PORT_CONFIG_INVALID', `${opts.name}.argv must be non-empty`);
  }

  ensureSignalHandlers();
  const timeoutMs = opts.timeoutOverrideMs ?? opts.spec.timeout_ms ?? opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  let runCwd = opts.cwd;
  if (opts.spec.cwd) {
    if (path.isAbsolute(opts.spec.cwd) || opts.spec.cwd.split(/[\\/]/).includes('..')) {
      throw new PortError('PORT_UNSAFE_PATH', `${opts.name}.cwd "${opts.spec.cwd}" must be a relative path inside the worktree`);
    }
    const resolved = path.resolve(opts.cwd, opts.spec.cwd);
    if (resolved !== path.resolve(opts.cwd)) {
      try {
        runCwd = assertOwnedPath(opts.cwd, resolved);
      } catch (err) {
        const msg = err instanceof SafeReportRootError ? err.message : (err as Error).message;
        throw new PortError('PORT_UNSAFE_PATH', `${opts.name}.cwd escapes worktree: ${msg}`);
      }
    }
  }
  const env = buildAllowlistedEnv(opts.spec, {
    envPassthrough: opts.envPassthrough,
    extraEnv: opts.extraEnv,
    vars: opts.vars,
  });

  const detached = process.platform !== 'win32';
  const startedAt = Date.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      cwd: runCwd,
      env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      ...(detached ? { detached: true } : {}),
    });
  } catch (err) {
    throw new PortError('PORT_ADAPTER_FAILED', `failed to spawn ${opts.name}: ${(err as Error).message}`);
  }

  const activeEntry: ActiveProcessEntry = { pid: proc.pid, detached };
  activeProcesses.add(activeEntry);

  let timedOut = false;
  let outputCapExceeded = false;
  let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
  let streamDrainTimer: ReturnType<typeof setTimeout> | null = null;
  const streamCancels: Array<() => void> = [];
  const cancelOpenStreams = () => {
    for (const fn of streamCancels) fn();
  };

  const terminateGroup = () => {
    killProcessGroup(proc.pid, detached, false);
    if (!killEscalationTimer) {
      killEscalationTimer = setTimeout(() => {
        killProcessGroup(proc.pid, detached, true);
        cancelOpenStreams();
      }, 2000);
    }
  };

  const timer = setTimeout(() => {
    if (outputCapExceeded) return;
    timedOut = true;
    terminateGroup();
  }, timeoutMs);

  const onExceed = () => {
    if (timedOut) return;
    outputCapExceeded = true;
    clearTimeout(timer);
    terminateGroup();
  };

  const stdoutPromise = readStreamBounded(
    proc.stdout as ReadableStream<Uint8Array> | null,
    maxOutputBytes,
    onExceed,
    (fn) => streamCancels.push(fn),
  );
  const stderrPromise = readStreamBounded(
    proc.stderr as ReadableStream<Uint8Array> | null,
    maxOutputBytes,
    onExceed,
    (fn) => streamCancels.push(fn),
  );

  try {
    const exitCode = await proc.exited;
    if (detached) killProcessGroup(proc.pid, true, true);
    streamDrainTimer = setTimeout(cancelOpenStreams, 250);
    const [stdoutRes, stderrRes] = await Promise.all([stdoutPromise, stderrPromise]);
    const durationMs = Date.now() - startedAt;
    const capped = !timedOut && (outputCapExceeded || stdoutRes.exceeded || stderrRes.exceeded);
    const stdoutRedacted = redactCompleteOutput(stdoutRes.buf, stdoutRes.truncated || capped);
    const stderrRedacted = redactCompleteOutput(stderrRes.buf, stderrRes.truncated || capped);
    return {
      argv,
      exitCode: typeof exitCode === 'number' ? exitCode : null,
      signalCode: proc.signalCode ? String(proc.signalCode) : null,
      timedOut,
      outputCapExceeded: capped,
      durationMs,
      stdoutRaw: stdoutRes.buf,
      stderrRaw: stderrRes.buf,
      stdoutTruncated: stdoutRes.truncated,
      stderrTruncated: stderrRes.truncated,
      stdoutRedacted,
      stderrRedacted,
    };
  } finally {
    clearTimeout(timer);
    if (killEscalationTimer) clearTimeout(killEscalationTimer);
    if (streamDrainTimer) clearTimeout(streamDrainTimer);
    activeProcesses.delete(activeEntry);
  }
}

export function assertAdapterSucceeded(name: string, res: AdapterRunResult, maxOutputBytes: number): void {
  if (res.timedOut) {
    throw new PortError(
      'PORT_ADAPTER_TIMEOUT',
      `${name} timed out after ${res.durationMs}ms`,
    );
  }
  if (res.outputCapExceeded) {
    throw new PortError(
      'PORT_ADAPTER_OUTPUT_CAP',
      `${name} exceeded commands.max_output_bytes (${maxOutputBytes} bytes)`,
    );
  }
  if (res.exitCode !== 0) {
    const tail = clipRedactedTail(res.stderrRedacted || res.stdoutRedacted, 1200);
    throw new PortError(
      'PORT_ADAPTER_FAILED',
      `${name} exited ${res.exitCode ?? res.signalCode ?? 'unknown'}${tail ? `: ${tail}` : ''}`,
    );
  }
}
