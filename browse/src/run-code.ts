/**
 * Daemon-side admission, leasing, and orchestration for sandboxed headless `$B run-code`.
 *
 * Subprocess execution, RSS/timeout watchdogs, health probes, and outcome
 * finalization live in `browse/src/run-code-runner.ts`.
 */

import type { ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Page } from 'playwright';
import type { BrowserManager } from './browser-manager';
import type { TabSession } from './tab-session';
import type { TokenInfo } from './token-registry';
import { emitActivity } from './activity';
import { writeAuditEntry } from './audit';
import { validateOutputPath } from './path-security';
import { assertJsOriginAllowed } from './read-commands';
import {
  defaultCheckNavigationUrl,
  withScopedCdpProxy,
  type NavigationPolicyCheck,
} from './run-code-cdp-proxy';
import {
  RUN_CODE_DIAG_RESERVE_MS,
  RUN_CODE_HEALTH_PROBE_MS,
  RUN_CODE_MAX_ARTIFACT_BYTES,
  RUN_CODE_MAX_ARTIFACT_COUNT,
  RUN_CODE_MAX_CONCURRENT,
  RUN_CODE_RETRY_AFTER_SEC,
  createArtifactBudget,
  formatRunCodeMetaSummary,
  parseRunCodeArgs,
  parseStrictPositiveTabId,
  runCodeDocAnchor,
} from './run-code-constants';
import {
  buildErrorResult,
  type RunCodeCommandResult,
  type StagedArtifactInput,
} from './run-code-format';
import {
  __setRunCodeTestHooks,
  buildWorkerFailedResult,
  finalizeRunCodeOutcome,
  getRunCodeTestHooks,
  killAllRunCodeWorkers,
  probeTabResponsive,
  readProcessRssBytes,
  resolveWorkerScript,
  runWorkerSubprocess,
  terminateChild,
  type RunCodeTestHooks,
  type WorkerOutcome,
} from './run-code-runner';

export { __setRunCodeTestHooks, killAllRunCodeWorkers, readProcessRssBytes };
export type { RunCodeCommandResult, RunCodeTestHooks };

let activeWorkerCount = 0;

export interface HandleRunCodeInput {
  args: string[];
  requestedTabId?: number;
  runId?: string;
  tokenInfo?: TokenInfo | null;
  bm: BrowserManager;
}

/**
 * Server-side adapter called from server.ts for `command === 'run-code'`.
 * Emits ONLY redacted operational metadata to activity & audit logs (never
 * script source, raw return values, or raw error text).
 */
export async function runCodeServerAdapter(
  body: { args?: string[]; tabId?: number; runId?: string },
  bm: BrowserManager,
  tokenInfo?: TokenInfo | null,
  opts?: { skipActivity?: boolean; chainDepth?: number },
): Promise<RunCodeCommandResult> {
  const args = body.args ?? [];
  if ((opts?.chainDepth ?? 0) > 0) {
    return buildErrorResult({
      status: 400, code: 'RUN_CODE_NESTED',
      message: 'run-code cannot be nested inside chain or tab-each.',
      fix: 'Run $B run-code directly outside chain/tab-each.',
      jsonMode: args.includes('--json'), safeToRetry: true, durationMs: 0,
      dispatchedOps: 0, tabId: typeof body.tabId === 'number' ? body.tabId : null, scriptBytes: 0, timeoutMs: 0,
    });
  }
  let normalizedTabId: number | undefined;
  if (body.tabId !== undefined) {
    const parsedTab = parseStrictPositiveTabId(body.tabId);
    if (parsedTab === null) {
      return buildErrorResult({
        status: 400, code: 'RUN_CODE_USAGE',
        message: `Invalid tabId ${JSON.stringify(body.tabId)}: expected a positive integer tab ID.`,
        fix: 'Run $B tabs and pass an exact positive integer --tab-id <N>.',
        jsonMode: args.includes('--json'), safeToRetry: true, durationMs: 0,
        dispatchedOps: 0, tabId: null, scriptBytes: 0, timeoutMs: 0,
      });
    }
    normalizedTabId = parsedTab;
  }
  const parsed = parseRunCodeArgs(args);
  const startMeta = [
    `scriptBytes=${parsed.ok && parsed.parsed.script ? Buffer.byteLength(parsed.parsed.script, 'utf8') : 0}`,
    `timeoutMs=${parsed.ok ? parsed.parsed.timeoutMs : 0}`,
  ];
  if (!opts?.skipActivity) {
    emitActivity({
      type: 'command_start', command: 'run-code', args: startMeta,
      url: bm.getCurrentUrl(), tabs: bm.getTabCount(), mode: bm.getConnectionMode(), clientId: tokenInfo?.clientId,
    });
  }
  let cr: RunCodeCommandResult;
  try {
    cr = await handleRunCode({ args, requestedTabId: normalizedTabId, runId: body.runId, tokenInfo, bm });
  } catch (err: any) {
    cr = buildErrorResult({
      status: 500, code: 'RUN_CODE_WORKER_FAILED',
      message: `Unexpected run-code error: ${err?.message || String(err)}`,
      fix: 'Run $B status and inspect the target tab state before retrying.',
      jsonMode: args.includes('--json'), safeToRetry: false, durationMs: 0,
      dispatchedOps: 0, tabId: body.tabId ?? null, scriptBytes: 0, timeoutMs: 0,
    });
  }
  const summary = cr.runCodeMeta
    ? formatRunCodeMetaSummary(cr.runCodeMeta)
    : JSON.stringify({ code: cr.status === 200 ? 'OK' : 'ERROR', status: cr.status === 200 ? 'ok' : 'error' });
  const endArgs = cr.runCodeMeta
    ? [`scriptBytes=${cr.runCodeMeta.scriptBytes}`, `timeoutMs=${cr.runCodeMeta.timeoutMs}`, `code=${cr.runCodeMeta.code}`]
    : startMeta;
  if (!opts?.skipActivity) {
    emitActivity({
      type: 'command_end', command: 'run-code', args: endArgs, url: bm.getCurrentUrl(),
      duration: cr.runCodeMeta?.durationMs ?? 0, status: cr.status === 200 ? 'ok' : 'error',
      ...(cr.status === 200 ? { result: summary } : { error: summary }),
      tabs: bm.getTabCount(), mode: bm.getConnectionMode(), clientId: tokenInfo?.clientId,
    });
  }
  writeAuditEntry({
    ts: new Date().toISOString(), cmd: 'run-code', args: endArgs,
    origin: bm.getCurrentUrl(), durationMs: cr.runCodeMeta?.durationMs ?? 0,
    status: cr.status === 200 ? 'ok' : 'error',
    ...(cr.status === 200 ? {} : { error: summary }),
    hasCookies: bm.hasCookieImports(), mode: bm.getConnectionMode(),
  });
  return cr;
}

const RUN_CODE_LEASE_BLOCKED_COMMANDS = new Set(['cdp', 'js', 'eval', 'diff', 'chain', 'tab-each', 'responsive']);

/** Return true when a command can mutate or interfere with a tab holding an active run-code lease. */
export function isBlockedByRunCodeLease(command: string, isWrite: boolean, args?: string[]): boolean {
  if (command === 'closetab') return false;
  if (command === 'storage' && args?.[0] === 'set') return true;
  return isWrite || RUN_CODE_LEASE_BLOCKED_COMMANDS.has(command);
}

/** Return true when a command replaces the BrowserContext or closes all pages across every tab. */
export function isContextReplacingCommand(command: string, args?: string[]): boolean {
  if (command === 'useragent') return true;
  if (command === 'state' && args?.[0] === 'load') return true;
  if (command === 'viewport' && Boolean(args?.some((a) => a === '--scale' || a.startsWith('--scale=')))) return true;
  return false;
}

/** Immediate 409 response when a tab has an active run-code lease (non-closetab writes, js/eval/diff/cdp). */
export function buildTabBusyWithRunCodeResult(tabId: number): RunCodeCommandResult {
  const doc = runCodeDocAnchor('RUN_CODE_TAB_BUSY');
  return {
    status: 409,
    json: true,
    didNotReachPage: true,
    headers: { 'Retry-After': String(RUN_CODE_RETRY_AFTER_SEC) },
    result: JSON.stringify({
      error: `RUN_CODE_TAB_BUSY: Tab ${tabId} has an active run-code execution in flight.\nfix: wait 2 seconds and retry up to 3 times, or target another tab with --tab-id <N>.\ndoc: ${doc}`,
      code: 'RUN_CODE_TAB_BUSY',
      safe_to_retry: true,
    }),
  };
}

interface ValidatedRunCodeRequest {
  script: string;
  scriptBytes: number;
  timeoutMs: number;
  outDir: string | null;
  json: boolean;
}

function validateEligibilityAndArgs(
  input: HandleRunCodeInput,
  startTime: number,
): { ok: true; req: ValidatedRunCodeRequest } | { ok: false; res: RunCodeCommandResult } {
  const jsonFlag = input.args.includes('--json');
  const fail = (
    status: number,
    code: Parameters<typeof buildErrorResult>[0]['code'],
    message: string,
    fix: string,
    opts?: { jsonMode?: boolean; scriptBytes?: number; timeoutMs?: number },
  ) => ({
    ok: false as const,
    res: buildErrorResult({
      status, code, message, fix,
      jsonMode: opts?.jsonMode ?? jsonFlag, safeToRetry: true,
      durationMs: Date.now() - startTime, dispatchedOps: 0,
      tabId: input.requestedTabId ?? null,
      scriptBytes: opts?.scriptBytes ?? 0, timeoutMs: opts?.timeoutMs ?? 0,
    }),
  });

  if (process.platform === 'win32') {
    return fail(400, 'RUN_CODE_WINDOWS_UNSUPPORTED',
      '$B run-code is not supported on Windows in v1 (minimal support tier).',
      'Use discrete $B verbs ($B goto, $B snapshot -i, $B click, $B fill) on Windows.');
  }
  if (input.tokenInfo && input.tokenInfo.clientId !== 'root') {
    return fail(403, 'RUN_CODE_DENIED',
      `$B run-code requires the local root token (denied for scoped client ${input.tokenInfo.clientId}).`,
      'Use discrete $B verbs permitted by your token scope (e.g. $B snapshot -i), or run from an authorized local root headless session.');
  }
  if (input.bm.getConnectionMode() !== 'launched') {
    return fail(403, 'RUN_CODE_HEADED_UNSUPPORTED',
      '$B run-code is only supported in headless launched mode (headed user profiles are denied in v1).',
      'Use discrete $B verbs (e.g. $B snapshot -i) in headed mode, or run against a headless local daemon.');
  }
  if (input.bm.isWatching()) {
    return fail(400, 'RUN_CODE_DENIED',
      'Cannot run $B run-code while watching (read-only observation mode).',
      'Run $B watch stop first, then retry.');
  }

  const parsedArgs = parseRunCodeArgs(input.args);
  if (!parsedArgs.ok) {
    return fail(400, parsedArgs.code, parsedArgs.message, parsedArgs.fix);
  }
  const { script, filePath, fromStdin, timeoutMs, outDir, json } = parsedArgs.parsed;
  if (filePath || fromStdin || !script) {
    return fail(400, 'RUN_CODE_USAGE',
      'Daemon /command accepts inline script text only (--file and stdin are read by the CLI before dispatch).',
      "Run via CLI ($B run-code --file ./flow.js) or pass inline script text: $B run-code 'return page.title()'",
      { jsonMode: json, timeoutMs });
  }
  const scriptBytes = Buffer.byteLength(script, 'utf8');
  if (outDir) {
    try {
      const resolvedOut = path.resolve(outDir);
      validateOutputPath(resolvedOut);
      if (fs.existsSync(resolvedOut) && !fs.statSync(resolvedOut).isDirectory()) {
        return fail(400, 'RUN_CODE_USAGE',
          `Invalid --out directory: ${JSON.stringify(outDir)} already exists and is not a directory.`,
          'Pass a directory path for --out (e.g. --out /tmp/qa).',
          { jsonMode: json, scriptBytes, timeoutMs });
      }
    } catch (err: any) {
      return fail(400, 'RUN_CODE_USAGE',
        `Invalid --out directory: ${err?.message || String(err)}`,
        'Pass an --out path inside the current working directory or temp directory (e.g. --out /tmp/qa).',
        { jsonMode: json, scriptBytes, timeoutMs });
    }
  }
  return { ok: true, req: { script, scriptBytes, timeoutMs, outDir, json } };
}

export async function handleRunCode(input: HandleRunCodeInput): Promise<RunCodeCommandResult> {
  const startTime = Date.now();
  const runId = (input.runId && /^[A-Za-z0-9._-]{4,64}$/.test(input.runId))
    ? input.runId
    : `rc-${crypto.randomBytes(8).toString('hex')}`;

  const validated = validateEligibilityAndArgs(input, startTime);
  if (!validated.ok) return validated.res;
  const { script, scriptBytes, timeoutMs, outDir, json } = validated.req;

  // Exact tab capture (no silent fallback on missing --tab-id) & quarantine check
  if (typeof input.requestedTabId === 'number' && !input.bm.hasTab(input.requestedTabId)) {
    return buildErrorResult({
      status: 404, code: 'RUN_CODE_TAB_NOT_FOUND',
      message: `Tab ${input.requestedTabId} does not exist.`,
      fix: 'Run $B tabs to list open tabs and pass an existing --tab-id <N>.',
      jsonMode: json, safeToRetry: true, durationMs: Date.now() - startTime,
      dispatchedOps: 0, tabId: input.requestedTabId, scriptBytes, timeoutMs,
    });
  }

  let tabId: number;
  let session: TabSession;
  let page: Page;
  try {
    tabId = typeof input.requestedTabId === 'number' ? input.requestedTabId : input.bm.getActiveTabId();
    session = input.bm.getSession(tabId);
    page = session.getPage();
    if (page.isClosed()) throw new Error('Tab is closed');
  } catch {
    return buildErrorResult({
      status: 404, code: 'RUN_CODE_TAB_NOT_FOUND',
      message: 'No active open tab is available for run-code.',
      fix: 'Run $B tabs or open a tab with $B newtab <url> first.',
      jsonMode: json, safeToRetry: true, durationMs: Date.now() - startTime,
      dispatchedOps: 0, tabId: input.requestedTabId ?? null, scriptBytes, timeoutMs,
    });
  }

  const quarantineReason = input.bm.getTabQuarantineReason(tabId);
  if (quarantineReason) {
    return buildErrorResult({
      status: 409, code: 'RUN_CODE_TAB_QUARANTINED',
      message: `Tab ${tabId} is quarantined after a prior unresponsive run (${quarantineReason}).`,
      fix: `Close and recreate the tab: $B closetab ${tabId} && $B newtab <url>.`,
      jsonMode: json, safeToRetry: true, durationMs: Date.now() - startTime,
      dispatchedOps: 0, tabId, scriptBytes, timeoutMs,
    });
  }

  // Global 4-worker cap + dedicated per-tab run-code lease acquired BEFORE async
  // pre-run frame checks to close any concurrent navigation check-then-act gap.
  const maxConcurrent = getRunCodeTestHooks()?.maxConcurrent ?? RUN_CODE_MAX_CONCURRENT;
  if (activeWorkerCount >= maxConcurrent) {
    return buildErrorResult({
      status: 429, code: 'RUN_CODE_BUSY',
      message: `All ${maxConcurrent} concurrent run-code worker slots are busy.`,
      fix: 'Wait 2 seconds and retry up to 3 times, or fall back to discrete $B verbs ($B snapshot -i).',
      jsonMode: json, safeToRetry: true, durationMs: Date.now() - startTime,
      dispatchedOps: 0, tabId, scriptBytes, timeoutMs,
      headers: { 'Retry-After': String(RUN_CODE_RETRY_AFTER_SEC) },
    });
  }
  activeWorkerCount++;
  if (!input.bm.acquireRunCodeLease(tabId, runId)) {
    activeWorkerCount--;
    return buildErrorResult({
      status: 409, code: 'RUN_CODE_TAB_BUSY',
      message: `Tab ${tabId} already has an active run-code or mutating command in flight.`,
      fix: `Wait 2 seconds and retry up to 3 times on tab ${tabId}, or target a different tab with --tab-id <N>.`,
      jsonMode: json, safeToRetry: true, durationMs: Date.now() - startTime,
      dispatchedOps: 0, tabId, scriptBytes, timeoutMs,
      headers: { 'Retry-After': String(RUN_CODE_RETRY_AFTER_SEC) },
    });
  }

  const navPolicy = buildNavigationPolicy(input.bm);
  try {
    const preCheckErr = await checkPreRunFramesWithinDeadline({
      page, navPolicy, deadlineAt: startTime + timeoutMs,
      tabId, json, startTime, scriptBytes, timeoutMs,
    });
    if (preCheckErr) return preCheckErr;
    return await executeRunCodeLeased({
      runId, script, scriptBytes, timeoutMs, outDir, json,
      tabId, page, session, bm: input.bm, navPolicy, startTime,
    });
  } finally {
    input.bm.releaseRunCodeLease(tabId, runId);
    activeWorkerCount = Math.max(0, activeWorkerCount - 1);
  }
}

function isLocalNonNavigableFrameUrl(url: string): boolean {
  return !url || url === 'about:blank' || url === 'about:srcdoc'
    || url.startsWith('chrome-error://') || url.startsWith('data:') || url.startsWith('blob:');
}

async function checkPreRunFramesWithinDeadline(ctx: {
  page: Page;
  navPolicy: NavigationPolicyCheck;
  deadlineAt: number;
  tabId: number;
  json: boolean;
  startTime: number;
  scriptBytes: number;
  timeoutMs: number;
}): Promise<RunCodeCommandResult | null> {
  const frameUrls = new Set<string>([ctx.page.url(), ...ctx.page.frames().map((f) => f.url())]);
  for (const frameUrl of frameUrls) {
    if (isLocalNonNavigableFrameUrl(frameUrl)) continue;
    const remainingMs = ctx.deadlineAt - Date.now() - RUN_CODE_DIAG_RESERVE_MS;
    if (remainingMs <= 0) {
      return buildErrorResult({
        status: 500, code: 'RUN_CODE_TIMEOUT',
        message: `Pre-run origin validation exceeded timeout limit (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
        fix: 'Retry with a higher --timeout or verify DNS responsiveness for the target tab.',
        jsonMode: ctx.json, safeToRetry: true, durationMs: Date.now() - ctx.startTime,
        dispatchedOps: 0, tabId: ctx.tabId, scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
      });
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const result = await Promise.race([
      ctx.navPolicy.checkUrl(frameUrl).then((blocked) => ({ timedOut: false as const, blocked })),
      new Promise<{ timedOut: true }>((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), remainingMs); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (result.timedOut) {
      return buildErrorResult({
        status: 500, code: 'RUN_CODE_TIMEOUT',
        message: `Pre-run origin validation exceeded timeout limit (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
        fix: 'Retry with a higher --timeout or verify DNS responsiveness for the target tab.',
        jsonMode: ctx.json, safeToRetry: true, durationMs: Date.now() - ctx.startTime,
        dispatchedOps: 0, tabId: ctx.tabId, scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
      });
    }
    if (result.blocked) {
      return buildErrorResult({
        status: 403, code: 'RUN_CODE_DENIED',
        message: `Pre-run origin/navigation check blocked tab ${ctx.tabId}: ${result.blocked}`,
        fix: 'Navigate to an authorized origin (matching imported cookie domains if any) or run without restricted cookies.',
        jsonMode: ctx.json, safeToRetry: true, durationMs: Date.now() - ctx.startTime,
        dispatchedOps: 0, tabId: ctx.tabId, scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
      });
    }
  }
  return null;
}

function buildNavigationPolicy(bm: BrowserManager): NavigationPolicyCheck {
  const hooks = getRunCodeTestHooks();
  if (hooks?.navigationPolicy) return hooks.navigationPolicy;
  return {
    async checkUrl(url: string): Promise<string | null> {
      return defaultCheckNavigationUrl(url, (u) => {
        try {
          assertJsOriginAllowed(bm, u);
          return null;
        } catch (err: any) {
          return err?.message || `Origin blocked: ${u}`;
        }
      });
    },
  };
}

async function executeRunCodeLeased(ctx: {
  runId: string;
  script: string;
  scriptBytes: number;
  timeoutMs: number;
  outDir: string | null;
  json: boolean;
  tabId: number;
  page: Page;
  session: TabSession;
  bm: BrowserManager;
  navPolicy: NavigationPolicyCheck;
  startTime: number;
}): Promise<RunCodeCommandResult> {
  const workTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gstack-rc-${ctx.runId}-`));
  fs.chmodSync(workTmpDir, 0o700);
  const artifactsDir = path.join(workTmpDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { mode: 0o700 });

  let workerScript: string;
  try {
    workerScript = resolveWorkerScript();
  } catch (err: any) {
    fs.rmSync(workTmpDir, { recursive: true, force: true });
    return buildWorkerFailedResult(ctx, 'resolve', err?.message || String(err), false, 0);
  }

  let outcome!: WorkerOutcome;
  let proxyDownloads: StagedArtifactInput[] = [];
  let proxyBlockedNav: { url: string; reason: string } | null = null;
  let proxyArtifactLimit: string | null = null;
  let tabQuarantined = false;

  try {
    let childRef: ChildProcess | null = null;
    let abortWorker: ((reason: NonNullable<WorkerOutcome['killReason']>) => void) | null = null;
    let earlyArtifactLimit: string | null = null;
    let executionStarted = false;
    let dispatchedOps = 0;
    let backpressureReason: string | null = null;
    const artifactBudget = createArtifactBudget(RUN_CODE_MAX_ARTIFACT_COUNT, RUN_CODE_MAX_ARTIFACT_BYTES);
    const remainingBeforeInit = (ctx.startTime + ctx.timeoutMs) - Date.now() - RUN_CODE_DIAG_RESERVE_MS;
    if (remainingBeforeInit <= 0) {
      return buildErrorResult({
        status: 500, code: 'RUN_CODE_TIMEOUT',
        message: `Run deadline expired before CDP relay init (${Date.now() - ctx.startTime} ms >= ${ctx.timeoutMs} ms).`,
        fix: 'Retry with a higher --timeout or check target tab responsiveness.',
        jsonMode: ctx.json, safeToRetry: true, durationMs: Date.now() - ctx.startTime,
        dispatchedOps: 0, tabId: ctx.tabId, scriptBytes: ctx.scriptBytes, timeoutMs: ctx.timeoutMs,
      });
    }
    const initTimeoutMs = remainingBeforeInit;
    try {
      await withScopedCdpProxy({
        page: ctx.page,
        artifactsDir,
        navigationPolicy: ctx.navPolicy,
        artifactBudget,
        initTimeoutMs,
        sessionHooks: getRunCodeTestHooks()?.sessionHooks,
        sendFrame: (frame) => {
          if (childRef && !childRef.killed && childRef.stdin?.writable) {
            childRef.stdin.write(JSON.stringify({ kind: 'cdp', payload: frame }) + '\n');
          }
        },
        getBufferedOutboundBytes: () => childRef?.stdin?.writableLength ?? 0,
        onBackpressure: (reason) => {
          if (!backpressureReason) backpressureReason = reason;
          if (childRef) void terminateChild(childRef);
        },
        onArtifactLimit: (reason) => {
          if (!earlyArtifactLimit) earlyArtifactLimit = reason;
          abortWorker?.({ code: 'RUN_CODE_ARTIFACT_LIMIT', message: reason });
        },
        onDispatchedOp: () => { if (executionStarted) dispatchedOps++; },
      }, async (proxy) => {
        outcome = await runWorkerSubprocess({
          workerScript, workTmpDir, artifactsDir, proxy, artifactBudget,
          script: ctx.script, timeoutMs: ctx.timeoutMs, startTime: ctx.startTime,
          page: ctx.page, onSpawn: (c) => { childRef = c; }, onStarted: () => { executionStarted = true; },
          onWorkerActiveChange: (active) => { ctx.bm.setRunCodeWorkerActive(ctx.tabId, active); },
          onRegisterAbort: (abort) => {
            abortWorker = abort;
            if (earlyArtifactLimit) abort({ code: 'RUN_CODE_ARTIFACT_LIMIT', message: earlyArtifactLimit });
          },
        });
        outcome.dispatchedOps = dispatchedOps;
        if (backpressureReason && !outcome.killReason) {
          outcome.killReason = { code: 'RUN_CODE_IPC_BACKPRESSURE', message: backpressureReason };
        }
        const needsRendererStop = outcome.killReason !== null
          && outcome.killReason.code !== 'RUN_CODE_TAB_CLOSED'
          && outcome.killReason.code !== 'RUN_CODE_ARTIFACT_LIMIT';
        if (needsRendererStop) {
          proxy.fence();
          await proxy.terminateRenderer();
        }
        await proxy.finalizeDownloads(1_000);
        proxyDownloads = proxy.getDownloads().map((d) => ({
          name: d.suggestedFilename, tempPath: d.tempPath, bytes: d.bytes, kind: 'download',
        }));
        proxyBlockedNav = proxy.getBlockedNavigation();
        proxyArtifactLimit = proxy.getArtifactLimitError();
      });
    } catch (err: any) {
      if (err?.code === 'RUN_CODE_TIMEOUT') {
        outcome = {
          doneMsg: null, executionStarted: false, dispatchedOps, savedArtifacts: [], artifactLimitError: null,
          killReason: { code: 'RUN_CODE_TIMEOUT', message: err.message }, stderrText: '', exitCode: null, exitSignal: null,
        };
      } else {
        throw err;
      }
    }

    let daemonBlockedNav: string | null = null;
    if (outcome.executionStarted) {
      ctx.session.clearRefs();
      await ctx.bm.failIfNavigationBlocked(ctx.page, Promise.resolve()).catch((err: any) => {
        daemonBlockedNav = err?.message || String(err);
      });
    }

    if (outcome.killReason && outcome.killReason.code !== 'RUN_CODE_TAB_CLOSED' && outcome.killReason.code !== 'RUN_CODE_ARTIFACT_LIMIT' && !ctx.page.isClosed()) {
      const responsive = await probeTabResponsive(ctx.page, RUN_CODE_HEALTH_PROBE_MS);
      if (!responsive) {
        ctx.bm.quarantineTab(ctx.tabId, `Unresponsive after ${outcome.killReason.code}`);
        tabQuarantined = true;
      }
    }

    return await finalizeRunCodeOutcome({
      ...ctx, outcome, proxyDownloads, proxyBlockedNav, daemonBlockedNav, proxyArtifactLimit, tabQuarantined,
    });
  } finally {
    ctx.bm.setRunCodeWorkerActive(ctx.tabId, false);
    fs.rmSync(workTmpDir, { recursive: true, force: true });
  }
}
