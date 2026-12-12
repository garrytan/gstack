/**
 * Subprocess execution, RSS/timeout watchdogs, tab responsiveness probe,
 * and outcome finalization for headless `$B run-code`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { spawnSync } from '../../lib/spawn-sync';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Page } from 'playwright';
import type { TabSession } from './tab-session';
import { formatErrorWithDiagnostics } from './error-diagnostics';
import { bunChildFlags } from './terminal-agent-control';
import type { NavigationPolicyCheck, ScopedCdpProxyHandle } from './run-code-cdp-proxy';
import {
  RUN_CODE_DIAG_RESERVE_MS,
  RUN_CODE_MAX_ARTIFACT_BYTES,
  RUN_CODE_MAX_ARTIFACT_COUNT,
  RUN_CODE_MAX_INBOUND_FRAME_BYTES,
  RUN_CODE_MAX_LOG_BYTES,
  RUN_CODE_MAX_RESULT_BYTES,
  RUN_CODE_MAX_RSS_BYTES,
  RUN_CODE_RSS_POLL_MS,
  formatTargetRecoveryGuidance,
  type RunCodeArtifactBudget,
} from './run-code-constants';
import {
  buildErrorResult,
  buildSuccessResult,
  persistRunCodeArtifacts,
  writeWorkerFailureTrace,
  type RunCodeCommandResult,
  type StagedArtifactInput,
} from './run-code-format';

const liveWorkerProcs = new Set<ChildProcess>();

export interface RunCodeTestHooks {
  maxRssBytes?: number;
  maxConcurrent?: number;
  readRssBytes?: (pid: number) => number | null;
  navigationPolicy?: NavigationPolicyCheck;
  sessionHooks?: { onAttach?: () => void; onDetach?: () => void };
}

let testHooks: RunCodeTestHooks | null = null;
/** Test-only hook for deterministic RSS/concurrency/CDP-balance verification. */
export function __setRunCodeTestHooks(hooks: RunCodeTestHooks | null): void {
  testHooks = hooks;
}
export function getRunCodeTestHooks(): RunCodeTestHooks | null {
  return testHooks;
}

function killWorkerProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 1) {
    try { process.kill(-child.pid, signal); return; } catch {}
  }
  try { child.kill(signal); } catch {}
}

/** Kill every active run-code worker cleanly during daemon shutdown. */
export function killAllRunCodeWorkers(): void {
  for (const child of liveWorkerProcs) {
    killWorkerProcessGroup(child, 'SIGKILL');
  }
  liveWorkerProcs.clear();
}

export function resolveWorkerScript(): string {
  const candidates = [
    path.resolve(import.meta.dir, 'run-code-worker.ts'),
    path.resolve(path.dirname(process.execPath), '..', 'src', 'run-code-worker.ts'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Cannot locate run-code-worker.ts (checked ${candidates.join(', ')})`);
}

function resolveBunExe(): string {
  if (process.versions.bun && path.basename(process.execPath).toLowerCase().startsWith('bun')) {
    return process.execPath;
  }
  return 'bun';
}

function readPlaywrightCoreVersion(): string {
  try {
    const pkgPath = path.resolve(import.meta.dir, '..', '..', 'node_modules', 'playwright-core', 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Read resident set size in bytes for a child PID on Linux/macOS (null if gone/unavailable). */
export function readProcessRssBytes(pid: number): number | null {
  if (testHooks?.readRssBytes) return testHooks.readRssBytes(pid);
  if (process.platform === 'linux') {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) {
        const kb = Number(m[1]);
        if (Number.isFinite(kb) && kb > 0) return kb * 1024;
      }
    } catch {}
    try {
      const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
      const pages = Number(statm[1]);
      return Number.isFinite(pages) && pages > 0 ? pages * 4096 : null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    try {
      const out = spawnSync('ps', ['-o', 'rss=', '-p', String(pid)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1_000, windowsHide: true,
      });
      const kb = Number((out.stdout || '').trim());
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Non-blocking RSS read used by the watchdog interval so macOS never stalls the event loop. */
async function readProcessRssBytesAsync(pid: number): Promise<number | null> {
  if (testHooks?.readRssBytes || process.platform !== 'darwin') {
    return readProcessRssBytes(pid);
  }
  return new Promise<number | null>((resolve) => {
    let out = '';
    let settled = false;
    const done = (val: number | null) => { if (!settled) { settled = true; resolve(val); } };
    const p = spawn('ps', ['-o', 'rss=', '-p', String(pid)], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} done(null); }, 1_000);
    p.stdout?.on('data', (c: Buffer) => { if (out.length < 64) out += c.toString('utf8'); });
    p.once('error', () => { clearTimeout(timer); done(null); });
    p.once('close', () => {
      clearTimeout(timer);
      const kb = Number(out.trim());
      done(Number.isFinite(kb) && kb > 0 ? kb * 1024 : null);
    });
  });
}

export async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  killWorkerProcessGroup(child, 'SIGTERM');
  await Promise.race([
    new Promise<void>((r) => child.once('exit', () => r())),
    new Promise<void>((r) => setTimeout(r, 500)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    killWorkerProcessGroup(child, 'SIGKILL');
    await Promise.race([
      new Promise<void>((r) => child.once('exit', () => r())),
      new Promise<void>((r) => setTimeout(r, 300)),
    ]);
  }
}

export async function probeTabResponsive(page: Page, timeoutMs: number): Promise<boolean> {
  if (page.isClosed()) return false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      page.evaluate(() => 1).then((v) => v === 1, () => false),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(false), timeoutMs); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface WorkerOutcome {
  doneMsg: any | null;
  executionStarted: boolean;
  dispatchedOps: number;
  savedArtifacts: StagedArtifactInput[];
  artifactLimitError: string | null;
  killReason: null | {
    code: 'RUN_CODE_TIMEOUT' | 'RUN_CODE_MEMORY' | 'RUN_CODE_IPC_BACKPRESSURE' | 'RUN_CODE_TAB_CLOSED' | 'RUN_CODE_WORKER_FAILED' | 'RUN_CODE_ARTIFACT_LIMIT';
    message: string;
    phase?: string;
  };
  stderrText: string;
  exitCode: number | null;
  exitSignal: string | null;
}

function createWorkerArtifactRegistrar(
  artifactsDir: string,
  budget: RunCodeArtifactBudget,
  outcome: WorkerOutcome,
): (a: any) => void {
  const seen = new Set<string>();
  const resolvedRoot = path.resolve(artifactsDir) + path.sep;
  return (a: any) => {
    if (!a || typeof a.name !== 'string' || typeof a.tempPath !== 'string' || seen.has(a.tempPath)) return;
    const resolvedTemp = path.resolve(a.tempPath);
    if (!resolvedTemp.startsWith(resolvedRoot)) return;
    seen.add(a.tempPath);
    const actualBytes = (() => { try { return fs.statSync(resolvedTemp).size; } catch { return Number(a.bytes) || 0; } })();
    const slot = budget.tryReserveFile();
    if (!slot.ok) {
      if (!outcome.artifactLimitError) {
        outcome.artifactLimitError = `Combined artifact count exceeded limit (${slot.actual} > ${slot.limit} files).`;
      }
      return;
    }
    const byteRes = budget.tryReserveBytes(actualBytes);
    if (!byteRes.ok) {
      budget.releaseFile(0);
      if (!outcome.artifactLimitError) {
        outcome.artifactLimitError = `Combined artifact byte limit exceeded (${byteRes.actual} > ${byteRes.limit} bytes).`;
      }
      return;
    }
    outcome.savedArtifacts.push({ name: a.name, tempPath: resolvedTemp, bytes: actualBytes, kind: 'artifact' });
  };
}

/** O(chunk) pre-parse bounded NDJSON line reader that kills the worker before buffering past maxBytes. */
function attachBoundedStdoutReader(
  stream: NodeJS.ReadableStream | null,
  maxLineBytes: number,
  onLine: (line: string) => void,
  onOversize: (bytes: number) => void,
): void {
  if (!stream) return;
  const parts: Buffer[] = [];
  let pendingBytes = 0;
  let dead = false;

  stream.on('data', (raw: Buffer | string) => {
    if (dead) return;
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        const rem = chunk.subarray(offset);
        pendingBytes += rem.length;
        if (pendingBytes > maxLineBytes) {
          dead = true;
          parts.length = 0;
          onOversize(pendingBytes);
          return;
        }
        parts.push(rem);
        return;
      }
      const seg = chunk.subarray(offset, nl);
      const lineBytes = pendingBytes + seg.length;
      if (lineBytes > maxLineBytes) {
        dead = true;
        parts.length = 0;
        onOversize(lineBytes);
        return;
      }
      const lineBuf = parts.length > 0 ? Buffer.concat([...parts, seg], lineBytes) : seg;
      parts.length = 0;
      pendingBytes = 0;
      offset = nl + 1;
      if (lineBuf.length > 0) onLine(lineBuf.toString('utf8'));
    }
  });
}

function awaitChildExitOrClose(
  child: ChildProcess,
  outcome: WorkerOutcome,
  triggerKill: (reason: NonNullable<WorkerOutcome['killReason']>) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    let closeFallback: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (closeFallback) clearTimeout(closeFallback);
      resolve();
    };
    child.once('error', (err) => {
      triggerKill({ code: 'RUN_CODE_WORKER_FAILED', phase: 'spawn', message: err.message });
      done();
    });
    child.once('exit', (code, signal) => {
      outcome.exitCode = code;
      outcome.exitSignal = signal;
      closeFallback = setTimeout(done, 250);
    });
    child.once('close', (code, signal) => {
      if (outcome.exitCode === null) outcome.exitCode = code;
      if (outcome.exitSignal === null) outcome.exitSignal = signal;
      done();
    });
  });
}

function buildWorkerEnv(workTmpDir: string, artifactsDir: string, timeoutMs: number): Record<string, string> {
  return {
    PATH: process.env.PATH || '',
    HOME: workTmpDir,
    TMPDIR: workTmpDir,
    GSTACK_RUN_CODE_TIMEOUT_MS: String(timeoutMs),
    GSTACK_RUN_CODE_ARTIFACTS_DIR: artifactsDir,
    GSTACK_RUN_CODE_MAX_OUTPUT_BYTES: String(RUN_CODE_MAX_RESULT_BYTES),
    GSTACK_RUN_CODE_PARENT_PID: String(process.pid),
  };
}

export async function runWorkerSubprocess(ctx: {
  workerScript: string;
  workTmpDir: string;
  artifactsDir: string;
  proxy: ScopedCdpProxyHandle;
  script: string;
  timeoutMs: number;
  startTime: number;
  page: Page;
  artifactBudget: RunCodeArtifactBudget;
  onSpawn: (child: ChildProcess) => void;
  onStarted?: () => void;
  onWorkerActiveChange?: (active: boolean) => void;
  onRegisterAbort?: (abort: (reason: NonNullable<WorkerOutcome['killReason']>) => void) => void;
}): Promise<WorkerOutcome> {
  const outcome: WorkerOutcome = {
    doneMsg: null, executionStarted: false, dispatchedOps: 0,
    savedArtifacts: [], artifactLimitError: null,
    killReason: null, stderrText: '', exitCode: null, exitSignal: null,
  };

  const deadlineAt = ctx.startTime + ctx.timeoutMs;
  const remainingBeforeSpawn = deadlineAt - Date.now() - RUN_CODE_DIAG_RESERVE_MS;
  if (remainingBeforeSpawn <= 0) {
    outcome.killReason = {
      code: 'RUN_CODE_TIMEOUT',
      message: `Run deadline expired before worker start (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
    };
    return outcome;
  }

  const child = spawn(resolveBunExe(), ['run', ...bunChildFlags(), ctx.workerScript], {
    cwd: ctx.workTmpDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: buildWorkerEnv(ctx.workTmpDir, ctx.artifactsDir, ctx.timeoutMs),
  });
  // Guard child.stdin against EPIPE on early worker exit so it never becomes an unhandled daemon exception.
  child.stdin?.on('error', () => {
    if (!outcome.doneMsg && !outcome.killReason) {
      triggerKill({ code: 'RUN_CODE_WORKER_FAILED', phase: 'ipc', message: 'Worker stdin pipe closed unexpectedly.' });
    }
  });
  ctx.onSpawn(child);
  liveWorkerProcs.add(child);

  const deadlineBudgetMs = Math.max(1, deadlineAt - Date.now() - RUN_CODE_DIAG_RESERVE_MS);
  const maxRssBytes = testHooks?.maxRssBytes ?? RUN_CODE_MAX_RSS_BYTES;

  const triggerKill = (reason: NonNullable<WorkerOutcome['killReason']>) => {
    if (outcome.killReason) return;
    outcome.killReason = reason;
    ctx.onWorkerActiveChange?.(false);
    ctx.proxy.fence();
    void terminateChild(child);
  };
  ctx.onRegisterAbort?.(triggerKill);

  const timeoutTimer = setTimeout(() => {
    triggerKill({
      code: 'RUN_CODE_TIMEOUT',
      message: `Script exceeded timeout limit (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
    });
  }, deadlineBudgetMs);

  let rssInFlight = false;
  const rssInterval = setInterval(() => {
    if (!child.pid || rssInFlight) return;
    rssInFlight = true;
    void readProcessRssBytesAsync(child.pid).then((rss) => {
      if (rss !== null && rss > maxRssBytes) {
        triggerKill({
          code: 'RUN_CODE_MEMORY',
          message: `Worker RSS exceeded memory limit (${Math.round(rss / (1024 * 1024))} MB > ${Math.round(maxRssBytes / (1024 * 1024))} MB).`,
        });
      }
    }).finally(() => { rssInFlight = false; });
  }, RUN_CODE_RSS_POLL_MS);

  const onPageClose = () => triggerKill({
    code: 'RUN_CODE_TAB_CLOSED',
    message: 'Target tab was closed while run-code was executing.',
  });
  ctx.page.once('close', onPageClose);

  child.stderr?.on('data', (chunk: Buffer) => {
    if (outcome.stderrText.length < 4096) outcome.stderrText += chunk.toString('utf8');
  });

  const registerWorkerArtifact = createWorkerArtifactRegistrar(ctx.artifactsDir, ctx.artifactBudget, outcome);

  attachBoundedStdoutReader(
    child.stdout,
    RUN_CODE_MAX_INBOUND_FRAME_BYTES,
    (line) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.kind === 'cdp') {
        ctx.proxy.handleInboundMessage(msg.payload);
      } else if (msg.kind === 'ready' && !ctx.proxy.isFenced() && child.stdin?.writable) {
        const remainingForScript = deadlineAt - Date.now() - RUN_CODE_DIAG_RESERVE_MS;
        if (remainingForScript <= 0) {
          triggerKill({
            code: 'RUN_CODE_TIMEOUT',
            message: `Run deadline expired before script dispatch (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
          });
          return;
        }
        ctx.onWorkerActiveChange?.(true);
        child.stdin.write(JSON.stringify({
          kind: 'run', script: ctx.script,
          timeoutMs: remainingForScript,
          maxResultBytes: RUN_CODE_MAX_RESULT_BYTES, maxLogBytes: RUN_CODE_MAX_LOG_BYTES,
          maxArtifactBytes: RUN_CODE_MAX_ARTIFACT_BYTES, maxArtifactCount: RUN_CODE_MAX_ARTIFACT_COUNT,
          artifactsDir: ctx.artifactsDir,
        }) + '\n');
      } else if (msg.kind === 'started') {
        outcome.executionStarted = true;
        ctx.onStarted?.();
      } else if (msg.kind === 'artifact') {
        registerWorkerArtifact(msg);
      } else if (msg.kind === 'done') {
        if (Array.isArray(msg.artifacts)) {
          for (const a of msg.artifacts) registerWorkerArtifact(a);
        }
        outcome.doneMsg = msg;
      }
    },
    (bytes) => {
      triggerKill({
        code: 'RUN_CODE_IPC_BACKPRESSURE',
        message: `Inbound worker IPC frame exceeded ${Math.round(RUN_CODE_MAX_INBOUND_FRAME_BYTES / (1024 * 1024))} MB limit (${Math.round(bytes / (1024 * 1024))} MB received).`,
      });
    },
  );

  await awaitChildExitOrClose(child, outcome, triggerKill);
  ctx.onWorkerActiveChange?.(false);

  clearTimeout(timeoutTimer);
  clearInterval(rssInterval);
  ctx.page.off('close', onPageClose);
  liveWorkerProcs.delete(child);
  return outcome;
}

export function buildWorkerFailedResult(
  ctx: { runId: string; json: boolean; tabId: number; scriptBytes: number; timeoutMs: number; startTime: number },
  phase: string,
  cause: string,
  executionStarted: boolean,
  dispatchedOps: number,
): RunCodeCommandResult {
  const bunVersion = process.versions.bun || 'unknown';
  const playwrightVersion = readPlaywrightCoreVersion();
  const tracePath = writeWorkerFailureTrace(ctx.runId, {
    phase, cause, bunVersion, playwrightVersion, tabId: ctx.tabId,
  });
  const traceNote = tracePath ? ` trace: ${tracePath}.` : '';
  const message = `Worker failed during ${phase} (bun ${bunVersion}, playwright-core ${playwrightVersion}): ${cause}.${traceNote}`;
  const fix = executionStarted
    ? formatTargetRecoveryGuidance(ctx.tabId, 'Run $B status and inspect the worker trace before retrying.')
    : 'Run $B status, verify Chromium/Bun setup (./setup), and inspect the worker trace before retrying.';
  return buildErrorResult({
    status: 500, code: 'RUN_CODE_WORKER_FAILED', message, fix,
    jsonMode: ctx.json, safeToRetry: !executionStarted,
    durationMs: Date.now() - ctx.startTime, dispatchedOps,
    tabId: ctx.tabId, scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
  });
}

async function buildScriptFailureResult(ctx: {
  runId: string;
  scriptBytes: number;
  timeoutMs: number;
  json: boolean;
  tabId: number;
  page: Page;
  session: TabSession;
  startTime: number;
  durationMs: number;
  originUrl: string;
  done: any;
  outcome: WorkerOutcome;
  confirmedArtifacts: ReturnType<typeof persistRunCodeArtifacts>['confirmed'];
  logs: string[];
  proxyBlockedNav: { url: string; reason: string } | null;
}): Promise<RunCodeCommandResult> {
  const { done, outcome, confirmedArtifacts, logs } = ctx;
  if (done.phase === 'connect') {
    return buildWorkerFailedResult(ctx, 'attach', done.error?.message || 'connectOverCDP failed', false, outcome.dispatchedOps);
  }
  if (done.phase === 'syntax') {
    const loc = done.error?.line ? `script:${done.error.line}${done.error.col ? `:${done.error.col}` : ''} ` : '';
    return buildErrorResult({
      status: 400, code: 'RUN_CODE_SYNTAX',
      message: `${loc}${done.error?.name || 'SyntaxError'}: ${done.error?.message || 'Invalid script syntax'}`,
      fix: 'Fix the JavaScript syntax error and re-run (script never executed).',
      jsonMode: ctx.json, safeToRetry: true, durationMs: ctx.durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts, logs,
    });
  }
  if (done.phase === 'artifact_limit') {
    return buildErrorResult({
      status: 400, code: 'RUN_CODE_ARTIFACT_LIMIT',
      message: done.error?.message || 'Artifact limit exceeded',
      fix: formatTargetRecoveryGuidance(ctx.tabId, 'Keep total saved artifacts within 20 files and 50 MB per run.'),
      jsonMode: ctx.json, safeToRetry: false, durationMs: ctx.durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts, logs,
      originUrl: ctx.originUrl, filterText: true,
    });
  }

  const rawErr = Object.assign(new Error(done.error?.message || 'Script error'), { name: done.error?.name || 'Error' });
  const failedSelector: string | undefined = done.error?.failedSelector;
  const failedFrame = done.error?.frameUrl
    ? (ctx.page.frames().find((f) => f.url() === done.error.frameUrl) ?? ctx.page)
    : ctx.page;
  let diagMsg = rawErr.message;
  try {
    diagMsg = await formatErrorWithDiagnostics(rawErr, {
      command: 'run-code', args: failedSelector ? [failedSelector] : [],
      session: ctx.session, target: ctx.page.isClosed() ? null : failedFrame,
      originUrl: ctx.originUrl, timeoutMs: Math.max(100, Math.min(400, RUN_CODE_DIAG_RESERVE_MS)),
    });
  } catch {
    diagMsg = rawErr.message;
  }
  const loc = done.error?.line ? `script:${done.error.line}${done.error.col ? `:${done.error.col}` : ''}: ` : '';
  const navNote = ctx.proxyBlockedNav ? ` (blocked navigation: ${ctx.proxyBlockedNav.reason})` : '';
  return buildErrorResult({
    status: 500, code: 'RUN_CODE_SCRIPT_ERROR',
    message: `${loc}${diagMsg}${navNote}`,
    fix: formatTargetRecoveryGuidance(ctx.tabId, 'Inspect the locator or script error above.'),
    jsonMode: ctx.json, safeToRetry: false, durationMs: ctx.durationMs,
    dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
    scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
    artifacts: confirmedArtifacts, logs, originUrl: ctx.originUrl, filterText: true,
  });
}

export async function finalizeRunCodeOutcome(ctx: {
  runId: string;
  scriptBytes: number;
  timeoutMs: number;
  outDir: string | null;
  json: boolean;
  tabId: number;
  page: Page;
  session: TabSession;
  startTime: number;
  outcome: WorkerOutcome;
  proxyDownloads: StagedArtifactInput[];
  proxyBlockedNav: { url: string; reason: string } | null;
  daemonBlockedNav?: string | null;
  proxyArtifactLimit: string | null;
  tabQuarantined: boolean;
}): Promise<RunCodeCommandResult> {
  const { outcome } = ctx;
  const durationMs = Date.now() - ctx.startTime;
  const originUrl = (() => { try { return ctx.page.isClosed() ? '' : ctx.page.url(); } catch { return ''; } })();

  const persist = persistRunCodeArtifacts([...outcome.savedArtifacts, ...ctx.proxyDownloads], ctx.outDir, ctx.runId);
  const confirmedArtifacts = persist.confirmed;

  if (persist.failed) {
    const retained = confirmedArtifacts.length > 0
      ? ` Retained ${confirmedArtifacts.length} prior artifact(s): ${confirmedArtifacts.map((a) => a.path).join(', ')}.`
      : '';
    return buildErrorResult({
      status: 500, code: 'RUN_CODE_ARTIFACT_LIMIT',
      message: `Failed to persist artifact ${persist.failed.name}: ${persist.failed.error}.${retained}`,
      fix: formatTargetRecoveryGuidance(ctx.tabId, 'Recover only missing outputs; do not blindly rerun an uncertain mutation.'),
      jsonMode: ctx.json, safeToRetry: !outcome.executionStarted, durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts,
    });
  }

  if (ctx.tabQuarantined) {
    return buildErrorResult({
      status: 500, code: 'RUN_CODE_TAB_QUARANTINED',
      message: `Tab ${ctx.tabId} stopped responding after ${outcome.killReason?.code || 'termination'} and has been quarantined.`,
      fix: `Close and recreate tab ${ctx.tabId}: $B closetab ${ctx.tabId} && $B newtab <url>. ${formatTargetRecoveryGuidance(ctx.tabId)}`,
      jsonMode: ctx.json, safeToRetry: false, durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts,
    });
  }

  const combinedArtifactLimit = ctx.proxyArtifactLimit || outcome.artifactLimitError;
  if (outcome.killReason) {
    const kr = outcome.killReason;
    if (kr.code === 'RUN_CODE_ARTIFACT_LIMIT' || (kr.code === 'RUN_CODE_TIMEOUT' && combinedArtifactLimit)) {
      return buildErrorResult({
        status: 400, code: 'RUN_CODE_ARTIFACT_LIMIT', message: combinedArtifactLimit || kr.message,
        fix: formatTargetRecoveryGuidance(ctx.tabId, 'Keep total downloads/artifacts within 20 files and 50 MB per run.'),
        jsonMode: ctx.json, safeToRetry: !outcome.executionStarted, durationMs,
        dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
        scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts,
      });
    }
    if (kr.code === 'RUN_CODE_WORKER_FAILED') {
      return buildWorkerFailedResult(ctx, kr.phase || 'runtime', kr.message, outcome.executionStarted, outcome.dispatchedOps);
    }
    const extraFix = kr.code === 'RUN_CODE_TIMEOUT'
      ? 'Split the flow into smaller steps or raise --timeout (max 120000 ms).'
      : kr.code === 'RUN_CODE_MEMORY'
        ? 'Reduce buffered data in script memory or persist large buffers via saveArtifact.'
        : kr.code === 'RUN_CODE_IPC_BACKPRESSURE'
          ? 'Reduce high-frequency DOM/network traffic or split the run.'
          : 'Open a new tab with $B newtab <url>.';
    return buildErrorResult({
      status: kr.code === 'RUN_CODE_TAB_CLOSED' ? 409 : 500, code: kr.code, message: kr.message,
      fix: formatTargetRecoveryGuidance(ctx.tabId, extraFix),
      jsonMode: ctx.json, safeToRetry: !outcome.executionStarted, durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts,
    });
  }

  if (!outcome.doneMsg) {
    const cause = outcome.stderrText.trim() || `worker exited unexpectedly (code=${outcome.exitCode}, signal=${outcome.exitSignal})`;
    return buildWorkerFailedResult(ctx, 'crash', cause, outcome.executionStarted, outcome.dispatchedOps);
  }

  const done = outcome.doneMsg;
  const logs: string[] = Array.isArray(done.logs) ? done.logs : [];

  if (combinedArtifactLimit) {
    return buildErrorResult({
      status: 400, code: 'RUN_CODE_ARTIFACT_LIMIT', message: combinedArtifactLimit,
      fix: formatTargetRecoveryGuidance(ctx.tabId, 'Keep total downloads/artifacts within 20 files and 50 MB per run.'),
      jsonMode: ctx.json, safeToRetry: !outcome.executionStarted, durationMs,
      dispatchedOps: outcome.dispatchedOps, tabId: ctx.tabId,
      scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, artifacts: confirmedArtifacts, logs,
      originUrl, filterText: true,
    });
  }

  if (!done.ok) {
    return buildScriptFailureResult({ ...ctx, durationMs, originUrl, done, confirmedArtifacts, logs });
  }

  const warnings: string[] = [];
  if (ctx.proxyBlockedNav) {
    warnings.push(`Blocked navigation during run-code (${ctx.proxyBlockedNav.url}): ${ctx.proxyBlockedNav.reason}`);
  }
  if (ctx.daemonBlockedNav) {
    warnings.push(`Blocked navigation during run-code: ${ctx.daemonBlockedNav}`);
  }
  return buildSuccessResult({
    resultValue: done.result, logs, artifacts: confirmedArtifacts, jsonMode: ctx.json,
    durationMs, dispatchedOps: outcome.dispatchedOps, originUrl, tabId: ctx.tabId,
    scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs, executionStarted: outcome.executionStarted,
    warnings,
  });
}
