#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * destructive-guard-hook — PreToolUse hook (Bash, PowerShell) that runs /careful's destructive-command check in every
 * Claude Code session, so the check fires without the model loading /careful. On unless destructive_guard is off (env
 * GSTACK_DESTRUCTIVE_GUARD, then config destructive_guard, then SWITCH_DEFAULT).
 *
 *   switch on? -> careful/bin/check-careful.sh with the hook payload on stdin -> its decision, unchanged
 *
 * Two shortcuts keep that answer and skip work. A plain read-only command that no rule in check-careful.sh can match
 * (lib/careful-prefilter.ts) is answered here with the same empty decision, without starting the script. For every
 * other command the payload this hook already parsed goes to the script as fields (lib/hook-payload.ts), so it does
 * not start python3 to read the JSON again; a payload this hook cannot read the same way goes to it untouched.
 *
 * CONTRACT
 *   - The decision is check-careful.sh's: "ask" for the destructive families, "deny" for the catastrophic shapes,
 *     nothing for the rest. An "ask" reason, which the person reads, also names this hook and its off switch; a
 *     "deny" reason, which the model reads, does not.
 *   - Fail-to-ask on classifier or hook errors: if stdin times out, exceeds MAX_STDIN_BYTES, is empty/unreadable,
 *     check-careful.sh fails to start, times out, exits non-zero, prints empty/malformed/schema-invalid output, or
 *     the hook throws unexpectedly while destructive_guard is on, the hook degrades to an "ask" decision rather than
 *     silently allowing the command.
 *   - With nobody to answer an ask, an "ask" becomes a warning (systemMessage) and no decision, so the command runs as
 *     it would with no guard loaded. A "deny" stays a deny. Nobody answers in claude -p (CLAUDE_CODE_ENTRYPOINT=sdk-cli),
 *     in an Agent SDK session (sdk-py, sdk-ts), where an ask with no permission callback is denied outright (checked
 *     with a real SDK run, GST-3169), or in a session gstack-session-kind calls headless, unattended or spawned. An SDK
 *     host with a person answering says so with CONDUCTOR_* (Conductor) or GSTACK_SESSION_KIND=interactive; that
 *     marker also outranks CI=1 and the other markers gstack-session-kind reads.
 *   - Always exits 0. With the switch off it prints nothing.
 * Docs: docs/skill-routing-and-contracts.md#destructive-command-check.
 */
import * as path from 'path';
import { carefulFastAllow } from '../../../lib/careful-prefilter';
import { HOOK_FIELDS_ENV, HOOK_FIELDS_FLAG, hookFields, parseHookPayload } from '../../../lib/hook-payload';
import { readSkillSwitch } from '../../../lib/skill-route';
import { resolveStateRoot } from '../../../lib/state-root';

export const ASK_NOTE = "(gstack's destructive-command check, on in every session; off: gstack-config set destructive_guard off)";
const FAIL_TO_ASK_REASON = '[careful] Destructive-command check failed to verify this command. Approve only if you know what it does.';
const GSTACK_ROOT = path.join(import.meta.dir, '..', '..', '..');
const CHECK = path.join(GSTACK_ROOT, 'careful', 'bin', 'check-careful.sh');
/** The parsed fields ride in one environment variable set for the script alone; a longer command is left for it to read from the JSON. */
const MAX_FIELDS_BYTES = 32768;
/** Host registers destructive-guard hooks with a 10s limit; keep stdin + classifier + session-kind strictly inside it. */
export const GUARD_HOOK_BUDGET_MS = 9200;
export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
export const STDIN_TIMEOUT_MS = 2000;
export const CLASSIFIER_TIMEOUT_MS = 6500;
const STDIN_POST_RESERVE_MS = 2500;
const SESSION_KIND_MAX_MS = 2000;
const SESSION_KIND_MIN_MS = 400;
const NON_INTERACTIVE_KINDS = new Set(['headless', 'unattended', 'spawned']);

export type CarefulDecision = {
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
};
export type CarefulResult = { decision: CarefulDecision } | { raw: string } | null;

export function isNonInteractiveKind(kind: string): boolean {
  return NON_INTERACTIVE_KINDS.has(kind);
}

export function failToAskDecision(detail?: string): { decision: CarefulDecision } {
  const reason = detail
    ? `[careful] Destructive-command check failed (${detail}); could not verify this command. Approve only if you know what it does.`
    : FAIL_TO_ASK_REASON;
  return {
    decision: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: reason,
      },
    },
  };
}

export function isDestructiveGuardOff(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return !readSkillSwitch('destructive_guard', env).on;
  } catch {
    return false;
  }
}

function remainingSessionKindTimeoutMs(deadlineMs?: number): number {
  if (deadlineMs === undefined) return SESSION_KIND_MAX_MS;
  const remaining = deadlineMs - Date.now();
  return remaining >= SESSION_KIND_MIN_MS ? Math.min(SESSION_KIND_MAX_MS, remaining) : 0;
}

function fallbackSessionKindFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GSTACK_SESSION_KIND ?? '';
  if (explicit === 'spawned' || explicit === 'unattended') return explicit;
  if (explicit === 'interactive') return 'interactive';
  if (env.OPENCLAW_SESSION) return 'spawned';
  if (env.GSTACK_HEADLESS) return 'headless';
  if (env.CONDUCTOR_WORKSPACE_PATH || env.CONDUCTOR_PORT || env.CLAUDE_CODE_ENTRYPOINT === 'cli') {
    return 'interactive';
  }
  if (env.CI || env.GITHUB_ACTIONS) return 'headless';
  return 'interactive';
}

async function resolveClaudeSessionKind(env: NodeJS.ProcessEnv = process.env, deadlineMs?: number): Promise<string> {
  const ep = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  const saysInteractive = env.GSTACK_SESSION_KIND === 'interactive';
  const sdkHostAnswers = !!(env.CONDUCTOR_WORKSPACE_PATH || env.CONDUCTOR_PORT) || saysInteractive;
  if (ep === 'sdk-cli' || (ep.startsWith('sdk-') && !sdkHostAnswers)) return 'headless';
  if (saysInteractive) return 'interactive';
  const timeoutMs = remainingSessionKindTimeoutMs(deadlineMs);
  if (timeoutMs <= 0) return fallbackSessionKindFromEnv(env);
  try {
    return (await import('./spawn-bin')).sessionKind(timeoutMs, env) || fallbackSessionKindFromEnv(env);
  } catch {
    return fallbackSessionKindFromEnv(env);
  }
}

export async function resolveCodexSessionKind(env: NodeJS.ProcessEnv = process.env, deadlineMs?: number): Promise<string> {
  if (env.GSTACK_SESSION_KIND === 'interactive') return 'interactive';
  const timeoutMs = remainingSessionKindTimeoutMs(deadlineMs);
  if (timeoutMs <= 0) return fallbackSessionKindFromEnv(env);
  const codexEnv: NodeJS.ProcessEnv = env.CODEX_THREAD_ID ? env : { ...env, CODEX_THREAD_ID: 'hook-fallback' };
  try {
    return (await import('./spawn-bin')).sessionKind(timeoutMs, codexEnv) || fallbackSessionKindFromEnv(env);
  } catch {
    return fallbackSessionKindFromEnv(env);
  }
}

function formatClaudeDecision(decision: CarefulDecision, kind: string): Record<string, unknown> {
  const o = decision.hookSpecificOutput;
  if (o?.permissionDecision === 'ask') {
    const reason = `${o.permissionDecisionReason ?? ''} ${ASK_NOTE}`.trim();
    if (isNonInteractiveKind(kind)) {
      return { systemMessage: `${reason} Allowed without asking: this ${kind} session has nobody to answer.` };
    }
    return {
      ...decision,
      hookSpecificOutput: {
        ...o,
        hookEventName: o.hookEventName || 'PreToolUse',
        permissionDecisionReason: reason,
      },
    };
  }
  return decision;
}

function isValidClassifierDecision(value: unknown): value is CarefulDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length === 0) return true;
  if (keys.length !== 1 || keys[0] !== 'hookSpecificOutput') return false;
  const h = obj.hookSpecificOutput;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return false;
  const rec = h as Record<string, unknown>;
  if (rec.permissionDecision !== 'ask' && rec.permissionDecision !== 'deny') return false;
  if (rec.permissionDecisionReason !== undefined && typeof rec.permissionDecisionReason !== 'string') return false;
  if (rec.hookEventName !== 'PreToolUse') return false;
  return true;
}

function cleanChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.toUpperCase() === 'BASH_ENV') continue;
    out[k] = v;
  }
  return out;
}

/**
 * check-careful.sh's answer to the hook payload (input, else this process's stdin): its JSON, a fail-to-ask decision
 * if input is empty or the classifier fails or returns invalid output, or null when the switch is off. Shared with the
 * Codex wrapper (hosts/codex/hooks). The script and the session-kind helper load only when they are needed, so a passed
 * command starts neither.
 */
export async function carefulDecision(
  input?: string | Uint8Array,
  opts?: { timeoutMs?: number },
): Promise<CarefulResult> {
  if (isDestructiveGuardOff()) return null;
  if (input !== undefined) {
    const text = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
    if (!text.trim()) return failToAskDecision('empty hook input');
    if (text.includes('\0')) return failToAskDecision('invalid hook input');
  }
  let args: string[] = [];
  let childEnv = cleanChildEnv(process.env);
  try {
    const payload = input === undefined ? null : parseHookPayload(typeof input === 'string' ? new TextEncoder().encode(input) : input);
    if (payload) {
      if (carefulFastAllow(payload, GSTACK_ROOT)) return { decision: {} };
      const fields = process.platform === 'win32' ? null : hookFields(payload, ['command']);
      if (fields && Buffer.byteLength(fields.frame) <= MAX_FIELDS_BYTES) {
        args = [HOOK_FIELDS_FLAG];
        childEnv = { ...childEnv, [HOOK_FIELDS_ENV]: fields.frame };
      }
    }
  } catch {
    args = [];
    childEnv = cleanChildEnv(process.env);
  }
  const classifierTimeoutMs = opts?.timeoutMs ?? CLASSIFIER_TIMEOUT_MS;
  let r: { stdout?: string | null; status: number | null; signal?: NodeJS.Signals | null; error?: Error };
  try {
    const { resolveWindowsBashCached, runScriptSync } = await import('../../../lib/script-invocation');
    r = runScriptSync(CHECK, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'ignore'], input, encoding: 'utf8', timeout: classifierTimeoutMs, env: childEnv }, {
      resolve: () => resolveWindowsBashCached(path.join(resolveStateRoot(), 'cache', 'windows-bash.json')),
    });
  } catch {
    return failToAskDecision('classifier could not run');
  }
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return failToAskDecision(code === 'ETIMEDOUT' ? 'classifier timed out' : 'classifier could not start');
  }
  if (r.signal) {
    return failToAskDecision(`classifier terminated by ${r.signal}`);
  }
  if (r.status !== 0) {
    return failToAskDecision(`classifier exited with error (${r.status})`);
  }
  const out = (r.stdout ?? '').trim();
  if (!out) return failToAskDecision('classifier produced empty output');
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return failToAskDecision('classifier returned malformed output');
  }
  if (!isValidClassifierDecision(parsed)) {
    return failToAskDecision('classifier returned invalid decision');
  }
  return { decision: parsed };
}

export type BoundedStdinResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: 'timeout' | 'oversize' | 'error'; reason: string };

export function stdinReadBudgetMs(deadlineMs: number, nowMs: number = Date.now()): number {
  return Math.min(STDIN_TIMEOUT_MS, Math.max(100, deadlineMs - nowMs - STDIN_POST_RESERVE_MS));
}

export function readBoundedStdin(
  maxBytes: number = MAX_STDIN_BYTES,
  timeoutMs: number = STDIN_TIMEOUT_MS,
  stream: NodeJS.ReadableStream = process.stdin,
): Promise<BoundedStdinResult> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : MAX_STDIN_BYTES;
  const waitMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : STDIN_TIMEOUT_MS;
  const readable = stream as NodeJS.ReadableStream & {
    readableEnded?: boolean;
    destroyed?: boolean;
    errored?: Error | null;
    pause?: () => void;
    resume?: () => void;
  };
  if (readable.errored) {
    return Promise.resolve({ ok: false, code: 'error', reason: 'could not read hook input' });
  }
  if (readable.readableEnded) {
    return Promise.resolve({ ok: true, bytes: Buffer.alloc(0) });
  }
  if (readable.destroyed) {
    return Promise.resolve({ ok: false, code: 'error', reason: 'could not read hook input' });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    let settled = false;
    const finish = (result: BoundedStdinResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
      try { readable.pause?.(); } catch { /* already closed */ }
      resolve(result);
    };
    const onData = (chunk: Buffer | Uint8Array | string) => {
      if (settled || exceeded) return;
      if (typeof chunk === 'string') {
        const byteLen = Buffer.byteLength(chunk, 'utf8');
        if (byteLen === 0) return;
        total += byteLen;
        if (total > limit) {
          exceeded = true;
          chunks.length = 0;
          return;
        }
        chunks.push(Buffer.from(chunk, 'utf8'));
        return;
      }
      const len = chunk.byteLength;
      if (len === 0) return;
      total += len;
      if (total > limit) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => {
      if (settled) return;
      if (exceeded) {
        finish({ ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` });
        return;
      }
      finish({ ok: true, bytes: Buffer.concat(chunks) });
    };
    const onClose = () => {
      if (settled) return;
      if (readable.readableEnded) {
        onEnd();
        return;
      }
      finish(
        exceeded
          ? { ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` }
          : { ok: false, code: 'error', reason: 'could not read hook input' },
      );
    };
    const onError = () => {
      if (settled) return;
      finish(
        exceeded
          ? { ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` }
          : { ok: false, code: 'error', reason: 'could not read hook input' },
      );
    };
    const timer = setTimeout(() => {
      finish(
        exceeded
          ? { ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` }
          : { ok: false, code: 'timeout', reason: 'timed out reading hook input' },
      );
    }, waitMs);
    try {
      stream.on('error', onError);
      stream.on('end', onEnd);
      stream.on('close', onClose);
      stream.on('data', onData);
      readable.resume?.();
    } catch {
      finish({ ok: false, code: 'error', reason: 'could not read hook input' });
    }
  });
}

export function writeStdout(text: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

async function emitFailToAsk(detail: string, deadlineMs: number): Promise<void> {
  const ask = failToAskDecision(detail).decision;
  try {
    const kind = await resolveClaudeSessionKind(process.env, deadlineMs);
    await writeStdout(JSON.stringify(formatClaudeDecision(ask, kind)) + '\n');
  } catch {
    await writeStdout(JSON.stringify(formatClaudeDecision(ask, 'interactive')) + '\n');
  }
}

async function main(): Promise<void> {
  const deadlineMs = Date.now() + GUARD_HOOK_BUDGET_MS;
  if (isDestructiveGuardOff()) return;
  const stdin = await readBoundedStdin(MAX_STDIN_BYTES, stdinReadBudgetMs(deadlineMs));
  if (!stdin.ok) {
    process.stdin.on('error', () => {});
    await emitFailToAsk(stdin.reason, deadlineMs);
    return;
  }
  const careful = await carefulDecision(stdin.bytes, { timeoutMs: Math.min(CLASSIFIER_TIMEOUT_MS, Math.max(500, deadlineMs - Date.now() - 1500)) });
  if (!careful) return;
  const decision = 'raw' in careful ? failToAskDecision('classifier returned malformed output').decision : careful.decision;
  const kind = decision.hookSpecificOutput?.permissionDecision === 'ask'
    ? await resolveClaudeSessionKind(process.env, deadlineMs)
    : '';
  await writeStdout(JSON.stringify(formatClaudeDecision(decision, kind)) + '\n');
}

if (import.meta.main) {
  const fallbackDeadline = Date.now() + GUARD_HOOK_BUDGET_MS;
  try {
    await main();
  } catch {
    if (!isDestructiveGuardOff()) {
      await emitFailToAsk('unexpected hook error', fallbackDeadline);
    }
  } finally {
    process.exit(0);
  }
}
