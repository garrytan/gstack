/**
 * CLI-side preflight and strict non-replay HTTP transport for `$B run-code`.
 *
 * Pure Node/Bun stdlib + run-code-constants only (zero Playwright imports so
 * the compiled `browse/dist/browse` CLI binary stays small and fast).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateRoot } from '../../lib/state-root';
import {
  computeRunCodeHttpTimeoutMs,
  parseRunCodeArgs,
  parseStrictPositiveTabId,
  runCodeDocAnchor,
  RUN_CODE_DEFAULT_TIMEOUT_MS,
  type RunCodeErrorCode,
  type RunCodeJsonEnvelope,
} from './run-code-constants';

const USAGE_EXIT_CODES = new Set<string>([
  'RUN_CODE_NO_SCRIPT',
  'RUN_CODE_USAGE',
  'RUN_CODE_NESTED',
  'RUN_CODE_SYNTAX',
  'RUN_CODE_WINDOWS_UNSUPPORTED',
]);

export function exitCodeForRunCodeError(code?: string): number {
  return code && USAGE_EXIT_CODES.has(code) ? 2 : 1;
}

export function validateRunCodeBrowseTab(
  rawEnvTab: string | undefined,
  json: boolean,
): { ok: true; tabId: number | undefined } | PreflightRunCodeFailure {
  if (rawEnvTab === undefined || rawEnvTab === '') return { ok: true, tabId: undefined };
  const parsed = parseStrictPositiveTabId(rawEnvTab);
  if (parsed === null) {
    return {
      ok: false,
      exitCode: 2,
      code: 'RUN_CODE_USAGE',
      stderrText: formatCliPreflightError({
        code: 'RUN_CODE_USAGE',
        message: `Invalid BROWSE_TAB value ${JSON.stringify(rawEnvTab)}: expected a positive integer tab ID.`,
        fix: 'Unset BROWSE_TAB or set it to an exact positive integer tab ID from $B tabs.',
        json,
      }),
    };
  }
  return { ok: true, tabId: parsed };
}

export function writeStreamFlushed(stream: NodeJS.WriteStream, text: string): Promise<void> {
  if (!text) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1_500);
    timer.unref();
    try {
      stream.write(text, () => { clearTimeout(timer); resolve(); });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export function formatCliPreflightError(opts: {
  code: RunCodeErrorCode;
  message: string;
  fix: string;
  json: boolean;
}): string {
  const doc = runCodeDocAnchor(opts.code);
  if (opts.json) {
    const env: RunCodeJsonEnvelope = {
      ok: false,
      code: opts.code,
      untrusted: true,
      warnings: [],
      artifacts: [],
      duration_ms: 0,
      dispatched_ops: 0,
      safe_to_retry: true,
      error: { code: opts.code, message: opts.message, fix: opts.fix, doc },
    };
    return JSON.stringify(env);
  }
  return [
    `${opts.code}: ${opts.message}`,
    `safe_to_retry: true | dispatched_ops: 0 | duration_ms: 0`,
    `fix: ${opts.fix}`,
    `doc: ${doc}`,
  ].join('\n');
}

export interface PreflightRunCodeResult {
  ok: true;
  /** Rewritten args ready for daemon dispatch (with --file/- resolved to inline script text). */
  rewrittenArgs: string[];
  workerTimeoutMs: number;
  json: boolean;
}

export interface PreflightRunCodeFailure {
  ok: false;
  exitCode: number;
  code: RunCodeErrorCode;
  stderrText: string;
}

/**
 * Pure-testable preflight executed BEFORE ensureServer() for `$B run-code`.
 * Handles platform refusal (win32 -> exit 2), bare invocation guard (never
 * reads stdin implicitly), explicit `-` stdin read, and `--file <path>` read
 * relative to caller's cwd.
 */
export function preflightRunCodeCli(
  rawArgs: string[],
  env: {
    platform?: NodeJS.Platform;
    cwd?: string;
    isTTY?: boolean;
    browseTab?: string;
    readStdin?: () => string;
    readFile?: (absPath: string) => string;
  } = {},
): PreflightRunCodeResult | PreflightRunCodeFailure {
  const platform = env.platform ?? process.platform;
  const cwd = env.cwd ?? process.cwd();
  const isTTY = env.isTTY ?? Boolean(process.stdin.isTTY);
  const readStdin = env.readStdin ?? (() => fs.readFileSync(0, 'utf8'));
  const readFile = env.readFile ?? ((p: string) => fs.readFileSync(p, 'utf8'));

  // Preserve and strictly validate --tab-id and --session flags before dispatch.
  const jsonFlag = rawArgs.includes('--json');
  const preservedPrefix: string[] = [];
  const rcArgs: string[] = [];
  let hasTabIdFlag = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (a === '--') {
      rcArgs.push(...rawArgs.slice(i));
      break;
    }
    if (a === '--tab-id' || a.startsWith('--tab-id=')) {
      hasTabIdFlag = true;
      const rawVal = a === '--tab-id' ? rawArgs[++i] : a.slice('--tab-id='.length);
      const parsedTab = parseStrictPositiveTabId(rawVal);
      if (parsedTab === null) {
        return {
          ok: false, exitCode: 2, code: 'RUN_CODE_USAGE',
          stderrText: formatCliPreflightError({
            code: 'RUN_CODE_USAGE',
            message: `Invalid --tab-id value ${JSON.stringify(rawVal ?? '')}: expected a positive integer tab ID.`,
            fix: 'Run $B tabs and pass an exact positive integer: --tab-id <N>.',
            json: jsonFlag,
          }),
        };
      }
      preservedPrefix.push('--tab-id', String(parsedTab));
      continue;
    }
    if (a === '--session' || a.startsWith('--session=')) {
      const rawSession = a === '--session' ? rawArgs[++i] : a.slice('--session='.length);
      if (!rawSession) {
        return {
          ok: false, exitCode: 2, code: 'RUN_CODE_USAGE',
          stderrText: formatCliPreflightError({
            code: 'RUN_CODE_USAGE',
            message: 'Missing session name for --session.',
            fix: 'Pass a non-empty session name: --session <name>.',
            json: jsonFlag,
          }),
        };
      }
      preservedPrefix.push('--session', rawSession);
      continue;
    }
    rcArgs.push(a);
  }

  if (!hasTabIdFlag) {
    const rawEnvTab = 'browseTab' in env ? env.browseTab : process.env.BROWSE_TAB;
    const envTabCheck = validateRunCodeBrowseTab(rawEnvTab, jsonFlag);
    if (!envTabCheck.ok) return envTabCheck;
  }

  if (platform === 'win32') {
    return {
      ok: false,
      exitCode: 2,
      code: 'RUN_CODE_WINDOWS_UNSUPPORTED',
      stderrText: formatCliPreflightError({
        code: 'RUN_CODE_WINDOWS_UNSUPPORTED',
        message: '$B run-code is not supported on Windows in v1 (minimal support tier).',
        fix: 'Use discrete $B verbs ($B goto, $B snapshot -i, $B click, $B fill) on Windows.',
        json: jsonFlag,
      }),
    };
  }

  const parsed = parseRunCodeArgs(rcArgs);
  if (!parsed.ok) {
    return {
      ok: false,
      exitCode: 2,
      code: parsed.code,
      stderrText: formatCliPreflightError({
        code: parsed.code,
        message: parsed.message,
        fix: parsed.fix,
        json: jsonFlag,
      }),
    };
  }

  const { timeoutMs, outDir, json, fromStdin, filePath } = parsed.parsed;
  const resolved = resolveCliScriptSource({
    inlineScript: parsed.parsed.script,
    fromStdin, filePath, json, cwd, isTTY, readStdin, readFile,
  });
  if (!resolved.ok) return resolved;

  const rewrittenArgs: string[] = [...preservedPrefix];
  if (timeoutMs !== RUN_CODE_DEFAULT_TIMEOUT_MS) rewrittenArgs.push('--timeout', String(timeoutMs));
  if (outDir) rewrittenArgs.push('--out', outDir);
  if (json) rewrittenArgs.push('--json');
  rewrittenArgs.push('--', resolved.scriptText);

  return { ok: true, rewrittenArgs, workerTimeoutMs: timeoutMs, json };
}

function resolveCliScriptSource(opts: {
  inlineScript: string | null;
  fromStdin: boolean;
  filePath: string | null;
  json: boolean;
  cwd: string;
  isTTY: boolean;
  readStdin: () => string;
  readFile: (absPath: string) => string;
}): { ok: true; scriptText: string } | PreflightRunCodeFailure {
  const fail = (code: RunCodeErrorCode, message: string, fix: string): PreflightRunCodeFailure => ({
    ok: false, exitCode: 2, code,
    stderrText: formatCliPreflightError({ code, message, fix, json: opts.json }),
  });

  if (opts.fromStdin) {
    if (opts.isTTY) {
      return fail(
        'RUN_CODE_NO_SCRIPT',
        "Cannot read run-code script from '-': stdin is an interactive terminal.",
        "Pipe a script into '$B run-code -' or pass inline JS: $B run-code 'return page.title()'",
      );
    }
    let text: string;
    try { text = opts.readStdin(); } catch (err: any) {
      return fail(
        'RUN_CODE_NO_SCRIPT',
        `Failed to read script from stdin: ${err?.code ?? err?.message ?? String(err)}`,
        "Pass inline JS ($B run-code 'return page.title()') or --file <path>.",
      );
    }
    if (!text.trim()) {
      return fail(
        'RUN_CODE_NO_SCRIPT',
        "Script read from stdin ('-') was empty.",
        "Provide non-empty JavaScript on stdin or run $B run-code 'return page.title()'",
      );
    }
    return { ok: true, scriptText: text };
  }

  if (opts.filePath) {
    const absPath = path.resolve(opts.cwd, opts.filePath);
    let text: string;
    try { text = opts.readFile(absPath); } catch (err: any) {
      return fail(
        'RUN_CODE_USAGE',
        `Cannot read --file ${JSON.stringify(opts.filePath)}: ${err?.code ?? err?.message ?? String(err)}`,
        "Check the script file path or run inline: $B run-code 'return page.title()'",
      );
    }
    if (!text.trim()) {
      return fail(
        'RUN_CODE_NO_SCRIPT',
        `Script file ${JSON.stringify(opts.filePath)} is empty.`,
        "Add JavaScript to the file or run $B run-code 'return page.title()'",
      );
    }
    return { ok: true, scriptText: text };
  }

  return { ok: true, scriptText: opts.inlineScript ?? '' };
}

export function writeClientTransportTrace(
  runId: string,
  info: { port: number; tabId?: number; elapsedMs: number; cause: string; stateRoot?: string },
): string {
  const root = info.stateRoot || resolveStateRoot();
  const dir = path.join(root, 'browse', 'run-code');
  const tracePath = path.join(dir, `${runId}.client.log`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeCause = info.cause.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ' ').slice(0, 800);
    const body = [
      `run_id=${runId}`,
      `ts=${new Date().toISOString()}`,
      `port=${info.port}`,
      `tab_id=${info.tabId ?? 'active'}`,
      `elapsed_ms=${info.elapsedMs}`,
      `cause=${safeCause}`,
    ].join('\n') + '\n';
    fs.writeFileSync(tracePath, body, { mode: 0o600 });
  } catch {
    // Best-effort local trace
  }
  return tracePath;
}

export function formatUnknownOutcomeOutput(opts: {
  runId: string;
  elapsedMs: number;
  tabId?: number;
  tracePath: string;
  json: boolean;
}): string {
  const secs = Math.max(1, Math.round(opts.elapsedMs / 1000));
  const tabLabel = opts.tabId !== undefined ? `tab ${opts.tabId}` : 'target tab';
  const tabFlag = opts.tabId !== undefined ? ` --tab-id ${opts.tabId}` : '';
  const fix = `verify actual state with $B snapshot -i${tabFlag} / $B url${tabFlag}; if target or outcome cannot be confirmed, stop and ask; retry at most once only after proving no effect.`;
  const msg = `RUN_CODE_OUTCOME_UNKNOWN (run ${opts.runId}): no reply after ${secs}s; possible partial side effects on ${tabLabel}; not replayed. trace: ${opts.tracePath}. fix: ${fix}`;
  if (opts.json) {
    const env: RunCodeJsonEnvelope = {
      ok: false,
      code: 'RUN_CODE_OUTCOME_UNKNOWN',
      untrusted: true,
      warnings: [],
      artifacts: [],
      duration_ms: opts.elapsedMs,
      dispatched_ops: 0,
      safe_to_retry: false,
      error: {
        code: 'RUN_CODE_OUTCOME_UNKNOWN',
        message: msg,
        fix,
        doc: runCodeDocAnchor('RUN_CODE_OUTCOME_UNKNOWN'),
      },
    };
    return JSON.stringify(env);
  }
  return msg;
}

export interface SendRunCodeOutcome {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  /** True ONLY on strict pre-connect ECONNREFUSED where the POST never reached the daemon. */
  preConnectRefused?: boolean;
}

/**
 * Send one `run-code` request to the daemon and exit BEFORE all generic CLI
 * retry, daemon-restart, or 401 re-dispatch paths.
 */
export async function dispatchRunCodeRequest(opts: {
  port: number;
  token: string;
  body: string;
  args: string[];
  tabId?: number;
  fetchImpl?: typeof fetch;
  stateRoot?: string;
}): Promise<SendRunCodeOutcome> {
  const parsed = parseRunCodeArgs(opts.args);
  const workerTimeoutMs = parsed.ok ? parsed.parsed.timeoutMs : RUN_CODE_DEFAULT_TIMEOUT_MS;
  const jsonMode = opts.args.includes('--json');
  const httpTimeoutMs = computeRunCodeHttpTimeoutMs(workerTimeoutMs);
  const runId = `rc-${crypto.randomBytes(8).toString('hex')}`;
  const fetchFn = opts.fetchImpl ?? fetch;
  const startedAt = Date.now();

  try {
    const resp = await fetchFn(`http://127.0.0.1:${opts.port}/command`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${opts.token}`,
        'X-Run-Code-Id': runId,
      },
      body: opts.body,
      signal: AbortSignal.timeout(httpTimeoutMs),
    });

    // Post-send 401 must NEVER trigger token-refresh re-dispatch for run-code.
    if (resp.status === 401) {
      const elapsedMs = Date.now() - startedAt;
      const tracePath = writeClientTransportTrace(runId, {
        port: opts.port, tabId: opts.tabId, elapsedMs, cause: 'HTTP 401 after POST dispatch', stateRoot: opts.stateRoot,
      });
      return { exitCode: 1, stderr: formatUnknownOutcomeOutput({ runId, elapsedMs, tabId: opts.tabId, tracePath, json: jsonMode }) };
    }

    const text = await resp.text();
    if (resp.ok) {
      return { exitCode: 0, stdout: text.endsWith('\n') ? text : text + '\n' };
    }

    let errCode: string | undefined;
    let formattedErr = text;
    try {
      const parsedErr = JSON.parse(text);
      errCode = parsedErr?.code || parsedErr?.error?.code;
      if (!jsonMode) {
        formattedErr = typeof parsedErr?.error === 'string'
          ? parsedErr.error + (parsedErr.hint ? '\n' + parsedErr.hint : '')
          : text;
      }
    } catch {
      // Plain text error
    }
    return {
      exitCode: exitCodeForRunCodeError(errCode),
      stderr: formattedErr.endsWith('\n') ? formattedErr : formattedErr + '\n',
    };
  } catch (err: any) {
    const elapsedMs = Date.now() - startedAt;
    const code = err?.code;
    // Strictly pre-connect ECONNREFUSED only; Bun generic 'fetch failed', ECONNRESET,
    // timeouts, and socket drops all route straight to RUN_CODE_OUTCOME_UNKNOWN.
    if (code === 'ECONNREFUSED') {
      const msg = `Daemon refused connection on port ${opts.port} before accepting run-code (not dispatched).`;
      const fix = 'Run $B status or restart the local daemon, then retry run-code.';
      return {
        exitCode: 1,
        preConnectRefused: true,
        stderr: formatCliPreflightError({ code: 'RUN_CODE_WORKER_FAILED', message: msg, fix, json: jsonMode }) + '\n',
      };
    }
    const cause = `${err?.name || 'Error'}(${code || 'no-code'}): ${err?.message || String(err)}`;
    const tracePath = writeClientTransportTrace(runId, {
      port: opts.port, tabId: opts.tabId, elapsedMs, cause, stateRoot: opts.stateRoot,
    });
    return {
      exitCode: 1,
      stderr: formatUnknownOutcomeOutput({ runId, elapsedMs, tabId: opts.tabId, tracePath, json: jsonMode }) + '\n',
    };
  }
}
