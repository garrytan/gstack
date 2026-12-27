/** Restricted, supervised Claude Code invocation for outside reviews. */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveClaudeCommand, type ClaudeCommand } from './claude-bin';
import { initializeWindowsReviewJob, WindowsReviewSupervisionError } from './claude-code-windows-job';
import { ModelPolicyError, describeSelection, gitRoots, resolvePlanReviewModel, selectionRepair, type ModelSelection } from './model-policy';
import { emitModelPolicyNotice } from './model-policy-notice';
import { BUDGET_FAILURE, CLAUDE_CODE_BUDGET_STOP, QUOTA_FAILURE } from './outside-review-result';
import { killProcessTree } from './process-tree';
import { clampOutsideTimeoutMs } from './time-budget';

export const CLAUDE_CODE_OUTPUT_LIMIT = 32 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 500;

export interface ClaudeCodeOptions {
  cwd: string;
  access: 'none' | 'read-only';
  timeoutMs: number;
  prompt: string;
  resume?: string;
  env?: NodeJS.ProcessEnv;
  /** Caller-owned workflow role; only plan-review exists. Absent keeps legacy model behavior. */
  role?: 'plan-review';
  /** A record already resolved for this invocation; it is used as-is and never re-resolved. */
  selection?: ModelSelection;
}

export interface ClaudeCodeSelectionSummary {
  role: ModelSelection['role'];
  tier: ModelSelection['tier'];
  status: ModelSelection['status'];
  requested_model: string | null;
  source: string;
}

export interface ClaudeCodeResult {
  status: 'completed' | 'unavailable' | 'error' | 'skipped';
  provider: 'claude-code';
  result: string;
  reason?: string;
  error?: { code: string; message: string };
  session_id?: string;
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, unknown>;
  model?: string;
  /** What gstack requested, separate from the CLI's reported model/modelUsage. */
  selection?: ClaudeCodeSelectionSummary;
  exit_code?: number | null;
  stderr?: string;
}

function failure(code: string, message: string, unavailable = false): ClaudeCodeResult {
  return { status: unavailable ? 'unavailable' : 'error', provider: 'claude-code', result: '', error: { code, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractResultObject(raw: unknown): { obj?: Record<string, unknown>; reason?: string } {
  if (isObject(raw)) return { obj: raw };
  if (!Array.isArray(raw)) {
    return { reason: 'Claude Code returned JSON that is not an object or event array.' };
  }
  if (raw.length === 0) {
    return { reason: 'Claude Code returned an empty JSON event array with no result event.' };
  }
  let resultObj: Record<string, unknown> | undefined;
  let resultIndex = -1;
  let resultCount = 0;
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isObject(entry)) {
      return { reason: 'Claude Code returned a JSON event array containing a non-object entry.' };
    }
    if (entry.type === 'result') {
      resultObj = entry;
      resultIndex = i;
      resultCount++;
    }
  }
  if (resultCount === 0) {
    return { reason: 'Claude Code returned a JSON event array without a result event.' };
  }
  if (resultCount > 1) {
    return { reason: 'Claude Code returned a JSON event array with multiple result events.' };
  }
  if (resultIndex !== raw.length - 1) {
    return { reason: 'Claude Code returned a JSON event array whose result event is not final.' };
  }
  return { obj: resultObj };
}

/**
 * The project's own `permissions.deny` rules: they only ever narrow what the reviewer may read.
 * `/path` means the project root in a project's file but not on the command line, so it becomes `./path`.
 */
function projectDenyRules(cwd: string): string[] {
  const files = [join(cwd, '.claude', 'settings.json'), ...[cwd, ...gitRoots(cwd)].map(root => join(root, '.claude', 'settings.local.json'))];
  return [...new Set(files)].flatMap((file) => {
    try {
      const deny: unknown = statSync(file).isFile() && JSON.parse(readFileSync(file, 'utf8'))?.permissions?.deny;
      return Array.isArray(deny) ? deny.filter((rule): rule is string => typeof rule === 'string').map(rule => rule.replace(/^(\w+\()\/(?!\/)/, '$1./')) : [];
    } catch { return []; }
  });
}

/**
 * Keep argument construction separate so wrappers never interpolate a prompt.
 * Only the user's settings apply. The project's deny rules are carried over, and
 * --add-dir with the env flag still loads its CLAUDE.md, imports and .claude/rules.
 */
export function claudeCodeArgs(options: Pick<ClaudeCodeOptions, 'access' | 'resume' | 'selection'> & { cwd?: string }, command: ClaudeCommand, env: NodeJS.ProcessEnv = process.env): string[] {
  const deny = options.cwd && options.access === 'read-only' ? projectDenyRules(options.cwd) : [];
  const args = [
    ...command.argsPrefix, '-p', '--output-format', 'json',
    '--disable-slash-commands',
    '--tools', options.access === 'none' ? '' : 'Read,Grep,Glob',
    '--disallowedTools', 'mcp__*',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', 'user', '--add-dir', '.',
    '--settings', JSON.stringify({
      disableAllHooks: true, env: { CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }, ...(deny.length ? { permissions: { deny } } : {}),
    }),
    '--permission-mode', 'default',
  ];
  if (options.access === 'none') {
    // The CLI's default coding prompt can otherwise elicit simulated tool
    // transcripts even with an empty tool list. State the actual capability
    // separately from the caller's unmodified prompt; missing context stays missing.
    args.push('--append-system-prompt',
      'No tools are available in this invocation. Analyze only the supplied prompt and review material. '
      + 'Do not attempt or simulate tool calls, command output, repository inspection, or file changes. '
      + 'Return your findings and the conclusion requested by the caller directly. '
      + 'If essential context is missing, identify it explicitly instead of inventing observations.');
  }
  if (options.access === 'read-only') args.push('--allowedTools', 'Read,Grep,Glob');
  // A selected record already ranked GSTACK_CLAUDE_MODEL; delegated host mode
  // passes no model. One joined argument keeps an ID starting with '-' a value. Without a record, an explicit gstack override wins;
  // otherwise leave native CLI configuration and ANTHROPIC_MODEL intact.
  if (options.selection) {
    if (options.selection.status === 'selected') args.push(`--model=${options.selection.requestedModel}`);
  } else if (env.GSTACK_CLAUDE_MODEL) args.push('--model', env.GSTACK_CLAUDE_MODEL);
  if (options.resume) args.push('--resume', options.resume);
  return args;
}

/** Kill only the process tree owned by this invocation, never other sessions. */
function killTree(child: ChildProcess): void {
  killProcessTree(child, { detached: true, taskkillTimeoutMs: DRAIN_TIMEOUT_MS });
}

/** Parse only a completed invocation; a valid JSON error must never pass a gate. */
export function parseClaudeCodeResult(stdout: string, stderr: string, exitCode: number | null): ClaudeCodeResult {
  const diagnostic = stderr.trim().slice(0, 16 * 1024);
  let raw: unknown;
  try { raw = JSON.parse(stdout); } catch { /* Classified below, after CLI failure. */ }
  const extracted = raw === undefined ? undefined : extractResultObject(raw);
  const obj = extracted?.obj;
  const response = typeof obj?.result === 'string' ? obj.result : typeof obj?.response === 'string' ? obj.response : '';
  const errorMessages = Array.isArray(obj?.errors)
    ? obj.errors.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).join('\n')
    : '';
  const errorDetail = [response.trim() ? response : '', errorMessages].filter(Boolean).join('\n');
  const errorSubtype = typeof obj?.subtype === 'string' && obj.subtype.startsWith('error');
  const actualFailure = exitCode !== 0 || !obj || Boolean(obj.is_error) || errorSubtype || !response.trim();
  const stdoutHead = stdout.slice(0, 4096);
  const skipRawArrayStdout = !obj && (Array.isArray(raw) || (raw === undefined && /^\s*\[\s*\{/.test(stdoutHead)));
  const diagnosticOutput = obj ? [response, errorMessages].filter(Boolean).join('\n') : skipRawArrayStdout ? '' : stdoutHead;
  const failureText = actualFailure
    ? `${diagnostic}\n${diagnosticOutput}\n${obj ? JSON.stringify(obj).slice(0, 4096) : ''}`
    : '';
  const budget = actualFailure ? `${diagnostic}\n${diagnosticOutput}`.split(/\r?\n/).map(line => line.trim()).find(line => BUDGET_FAILURE.test(line) || QUOTA_FAILURE.test(line)) : undefined;
  let result: ClaudeCodeResult;
  if (budget) {
    const cause = BUDGET_FAILURE.test(budget) ? 'its budget is used up (HTTP 402, payment required)' : 'its usage limit or quota is used up';
    result = failure('budget', `${CLAUDE_CODE_BUDGET_STOP} ${cause}: ${budget.slice(0, 240)}. Check the allowance on the proxy or gateway in front of the provider, or the account's quota and credits; logging in again will not fix it.`, true);
  } else if (actualFailure && /\b(?:authentication(?:[_ ](?:failed|error))?|unauthorized|not authenticated|invalid (?:x-)?api[- ]key|login required|please (?:run .*login|log in)|not logged in)\b/i.test(failureText)) {
    result = failure('authentication', 'Claude Code authentication failed. Run claude interactively in this execution context to authenticate.', true);
  } else if (exitCode !== 0) {
    result = failure('exit', `Claude Code exited with ${exitCode === null ? 'a signal' : `code ${exitCode}`}.${errorDetail ? ` ${errorDetail.slice(0, 4096)}` : ''}`);
  } else if (raw === undefined) {
    result = failure('invalid-json', 'Claude Code returned invalid JSON. Check the CLI installation and diagnostic output.');
  } else if (!obj) {
    result = failure('invalid-response', extracted?.reason ?? 'Claude Code returned JSON that is not an object or event array.');
  } else if (obj.is_error || errorSubtype) {
    result = failure('provider-error', `Claude Code reported an error.${errorDetail ? ` ${errorDetail.slice(0, 4096)}` : ''}`);
  } else if (!response.trim()) {
    result = failure('empty-response', 'Claude Code returned no response text.');
  } else {
    result = { status: 'completed', provider: 'claude-code', result: response };
  }
  if (obj) {
    if (typeof obj.session_id === 'string' && obj.session_id) result.session_id = obj.session_id;
    if (isObject(obj.usage)) result.usage = obj.usage;
    if (isObject(obj.modelUsage)) result.modelUsage = obj.modelUsage;
    // Do not choose one model from modelUsage: fallback/multi-model sessions
    // must retain all their attribution, and absent identity stays unknown.
    if (typeof obj.model === 'string' && obj.model) result.model = obj.model;
  }
  result.exit_code = exitCode;
  if (diagnostic) result.stderr = diagnostic;
  if (result.error?.code === 'budget') result.stderr = [diagnostic, `ERROR: ${result.error.message}`].filter(Boolean).join('\n');
  return result;
}

/** Prompt stdin, direct argv, bounded output and process-group supervision. */
export async function runClaudeCode(options: ClaudeCodeOptions): Promise<ClaudeCodeResult> {
  if (!options.cwd || !['none', 'read-only'].includes(options.access) ||
      !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647 ||
      !options.prompt.trim() || (options.resume !== undefined && !options.resume.trim()) ||
      (options.role !== undefined && options.role !== 'plan-review')) {
    return failure('arguments', 'Provide --cwd, --access none|read-only, a positive --timeout-ms, and a nonempty prompt on stdin.');
  }
  const env = options.env ?? process.env;
  const command = resolveClaudeCommand(env);
  if (!command) return failure('not-found', 'Claude Code CLI not found. Install Claude Code or set GSTACK_CLAUDE_BIN, then retry.', true);
  let selection = options.selection;
  if (!selection && options.role === 'plan-review') {
    try {
      selection = resolvePlanReviewModel({ provider: 'anthropic', env, cwd: options.cwd });
    } catch (error) {
      if (!(error instanceof ModelPolicyError)) throw error;
      return failure(error.reason, `${error.problem} ${error.cause} Repair: ${error.repair.join('; ')}. ${error.docs} No Claude Code call was made; outside coverage is unavailable.`, true);
    }
  }
  if (selection) {
    process.stderr.write(`CLAUDE_MODEL: ${describeSelection(selection)}\n`);
    if (selection.role === 'plan-review') emitModelPolicyNotice(selection, { env });
  }
  const summary: ClaudeCodeSelectionSummary | undefined = selection && {
    role: selection.role, tier: selection.tier, status: selection.status,
    requested_model: selection.requestedModel, source: selection.source.label,
  };
  const withSelection = (result: ClaudeCodeResult): ClaudeCodeResult => {
    if (!summary || !selection) return result;
    const diagnostic = `${result.error?.message ?? ''}\n${result.stderr ?? ''}`;
    const rejectedModel = /\b(?:model_not_found|model_not_supported|invalid_model)\b|\b(?:unknown|unsupported|invalid|unavailable) model\b|\bmodel\b[^\n]{0,1024}\b(?:not found|not exist|not available|not supported|unavailable)\b/i.test(diagnostic)
      || (/\bmodel\b/i.test(diagnostic) && /\bnot_found_error\b/i.test(diagnostic));
    if (result.status !== 'completed' && result.error && ['exit', 'provider-error'].includes(result.error.code) && rejectedModel) {
      return { ...result, selection: summary, error: { ...result.error,
        message: `${result.error.message} Selection: ${describeSelection(selection)}. Repair: ${selectionRepair(selection).join('; ')}. No outside review completed; model existence and account access remain provider-controlled. https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#model-policy-selection`,
      } };
    }
    return { ...result, selection: summary };
  };

  let child: ChildProcess;
  try {
    child = spawn(command.command, claudeCodeArgs({ ...options, selection }, command, env), {
      cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32', windowsHide: true,
    });
  } catch (error) {
    return withSelection(failure('spawn', `Claude Code could not start: ${(error as Error).message}`, true));
  }

  return withSelection(await new Promise<ClaudeCodeResult>((resolve) => {
    let settled = false;
    let stopped: ClaudeCodeResult | undefined;
    let exitCode: number | null = null;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(drainTimer);
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
      process.off('exit', onParentExit);
      killTree(child);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      const err = Buffer.concat(stderr).toString('utf8');
      if (stopped) {
        stopped.exit_code = exitCode;
        if (err.trim()) stopped.stderr = err.trim().slice(0, 16 * 1024);
        resolve(stopped);
      } else {
        resolve(parseClaudeCodeResult(Buffer.concat(stdout).toString('utf8'), err, exitCode));
      }
    };
    const boundDrain = () => {
      drainTimer ??= setTimeout(() => {
        stopped ??= failure('output-drain', 'Claude Code output pipes did not close after execution. Outside coverage is unavailable.', true);
        finish();
      }, DRAIN_TIMEOUT_MS);
    };
    const stop = (result: ClaudeCodeResult) => {
      stopped ??= result;
      killTree(child);
      boundDrain();
    };
    const collect = (chunks: Buffer[], chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remaining = CLAUDE_CODE_OUTPUT_LIMIT - bytes;
      bytes += data.byteLength;
      if (remaining > 0) chunks.push(data.subarray(0, remaining));
      if (bytes > CLAUDE_CODE_OUTPUT_LIMIT) stop(failure('output-limit', 'Claude Code output exceeded the 32 MiB limit.'));
    };
    const onInterrupt = () => stop(failure('interrupted', 'Claude Code outside review was interrupted (SIGINT).', true));
    const onTerminate = () => stop(failure('interrupted', 'Claude Code outside review was interrupted (SIGTERM).', true));
    const onParentExit = () => killTree(child);
    const timeoutTimer = setTimeout(() => stop(failure('timeout', `Claude Code timed out after ${options.timeoutMs}ms.`, true)), options.timeoutMs);
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    process.on('exit', onParentExit);
    child.stdout?.on('data', (chunk) => collect(stdout, chunk));
    child.stderr?.on('data', (chunk) => collect(stderr, chunk));
    child.once('error', (error) => {
      stopped = failure('spawn', `Claude Code could not start: ${error.message}`, true);
      finish();
    });
    child.once('exit', (code) => {
      exitCode = code;
      // Allow already-written output to drain naturally. A descendant holding
      // the pipes past this bound is unavailable coverage, even if killing it
      // would make an otherwise valid response look like a clean completion.
      boundDrain();
    });
    child.once('close', (code) => { exitCode = code; finish(); });
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // A rejected/auth-failed CLI may exit before reading its whole prompt;
      // retain that actual provider error instead of replacing it with EPIPE.
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
        stop(failure('stdin', `Claude Code could not read its prompt: ${error.message}`, true));
      }
    });
    child.stdin?.end(options.prompt);
  }));
}

export async function claudeCodeMain(argv: string[]): Promise<number> {
  let result: ClaudeCodeResult;
  try {
    const values = new Map<string, string>();
    let respectDeadline = false;
    for (let i = 0; i < argv.length; ) {
      if (argv[i] === '--respect-deadline') {
        respectDeadline = true;
        i += 1;
        continue;
      }
      if (!['--cwd', '--access', '--timeout-ms', '--resume', '--role'].includes(argv[i]) || values.has(argv[i]) || argv[i + 1] === undefined) {
        throw new Error('Usage: gstack-claude-code --cwd <repo> --access none|read-only --timeout-ms <n> [--resume <session-id>] [--role plan-review] [--respect-deadline] (prompt on stdin)');
      }
      values.set(argv[i], argv[i + 1]);
      i += 2;
    }
    const cwd = values.get('--cwd') ?? '';
    const access = values.get('--access') as ClaudeCodeOptions['access'];
    let timeoutMs = Number(values.get('--timeout-ms'));
    const role = values.get('--role');
    if (!cwd || !['none', 'read-only'].includes(access) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 ||
        (role !== undefined && role !== 'plan-review')) {
      throw new Error('Provide --cwd, --access none|read-only, a positive --timeout-ms, and optionally --role plan-review.');
    }
    const writeDeadlineSkip = async (): Promise<number> => {
      result = { status: 'skipped', reason: 'time_budget', provider: 'claude-code', result: '' };
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(result)}\n`, (error) => error ? reject(error) : resolve());
      });
      return 0;
    };
    const requestedTimeoutMs = timeoutMs;
    let stdinBudgetMs: number | null = null;
    if (respectDeadline) {
      const preClamp = clampOutsideTimeoutMs(requestedTimeoutMs);
      if (preClamp.skip) return await writeDeadlineSkip();
      timeoutMs = Math.max(1, preClamp.clampedTimeoutMs);
      stdinBudgetMs = preClamp.remainingS !== undefined ? Math.min(0x7fffffff, Math.max(1, (preClamp.remainingS - 240) * 1000)) : null;
    }
    // This entry runs in a dedicated process. Its Windows job owns the CLI and
    // descendants even after the immediate provider process exits; the final
    // process.exit happens only after the result below has flushed to stdout.
    await initializeWindowsReviewJob();
    let promptText: string;
    if (respectDeadline && stdinBudgetMs !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = Symbol('stdin-deadline');
      try {
        const readOrTimeout = await Promise.race([
          Bun.stdin.text(),
          new Promise<typeof timedOut>((resolve) => {
            timer = setTimeout(() => resolve(timedOut), stdinBudgetMs!);
          }),
        ]);
        if (readOrTimeout === timedOut) return await writeDeadlineSkip();
        promptText = readOrTimeout;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } else {
      promptText = await Bun.stdin.text();
    }
    if (respectDeadline) {
      const launchClamp = clampOutsideTimeoutMs(requestedTimeoutMs);
      if (launchClamp.skip) return await writeDeadlineSkip();
      timeoutMs = Math.max(1, launchClamp.clampedTimeoutMs);
    }
    result = await runClaudeCode({ cwd, access, timeoutMs, resume: values.get('--resume'), role: role as ClaudeCodeOptions['role'], prompt: promptText });
  } catch (error) {
    result = error instanceof WindowsReviewSupervisionError
      ? failure('supervision', error.message, true)
      : failure('arguments', (error as Error).message);
  }
  // The CLI shim exits immediately after this promise. Wait for backpressure:
  // otherwise a valid multi-megabyte review is truncated in a pipe at exit.
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(result)}\n`, (error) => error ? reject(error) : resolve());
  });
  return result.status === 'completed' || result.status === 'skipped' ? 0 : 1;
}
