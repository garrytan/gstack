#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * destructive-guard-hook — PreToolUse hook (Bash, PowerShell) that runs /careful's destructive-command check in every
 * Claude Code session, so the check fires without the model loading /careful. destructive_guard (env
 * GSTACK_DESTRUCTIVE_GUARD, then config destructive_guard, then SWITCH_DEFAULT) says how much it checks:
 *
 *   wipes (default) -> careful/bin/check-careful.sh --wipes-only: refuses a wipe of a disk, the home folder, or a
 *                      system or personal folder; every other command runs, one it could not check included
 *   on              -> check-careful.sh with the hook payload on stdin -> its decision, unchanged
 *   off             -> nothing
 *
 * A session in which /careful or /guard was started gets every check, as with 'on' (carefulSessionActive): their own
 * hooks don't run in Codex or in a Claude Code subagent.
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
 *   - Fail-closed on guard/classifier unavailability, with every check on ('wipes' lets the command run instead):
 *     if stdin times out, exceeds MAX_STDIN_BYTES, is empty/unreadable,
 *     check-careful.sh fails to start, times out, exits non-zero, prints empty/malformed/schema-invalid output, reports
 *     missing helpers/unparseable payload/internal error, or the hook throws unexpectedly while destructive_guard is on,
 *     the hook degrades to an "ask" interactively and hard-denies ("deny") in unattended, headless, or spawned sessions
 *     so unverified commands never pass through silently or with warning-only output.
 *   - For normal classifier MEDIUM-tier asks with nobody to answer, an "ask" becomes a warning (systemMessage) and no
 *     decision, so the command runs as it would with no guard loaded. A "deny" stays a deny. Nobody answers in
 *     claude -p (CLAUDE_CODE_ENTRYPOINT=sdk-cli), in an Agent SDK session (sdk-py, sdk-ts), where an ask with no
 *     permission callback is denied outright, or in a session gstack-session-kind calls headless, unattended or spawned.
 *     An SDK host with a person answering says so with CONDUCTOR_* (Conductor) or GSTACK_SESSION_KIND=interactive; that
 *     marker also outranks CI=1 and the other markers gstack-session-kind reads. Explicit GSTACK_SESSION_KIND=unattended
 *     or spawned outranks every ambient marker.
 *   - Always exits 0. With the switch off it prints nothing.
 * Docs: docs/skill-routing-and-contracts.md#destructive-command-check.
 */
import * as fs from 'fs';
import * as path from 'path';
import { carefulFastAllow } from '../../../lib/careful-prefilter';
import { HOOK_FIELDS_ENV, HOOK_FIELDS_FLAG, hookFields, parseHookPayload } from '../../../lib/hook-payload';
import { readGuardMode, readSkillSwitch } from '../../../lib/skill-route';
import { resolveStateRoot } from '../../../lib/state-root';

export const ASK_NOTE = "(gstack's destructive-command check; off: gstack-config set destructive_guard off)";
const FAIL_TO_ASK_REASON = '[careful] Destructive-command check failed to verify this command. Approve only if you know what it does.';
const GSTACK_ROOT = path.join(import.meta.dir, '..', '..', '..');
const CHECK = path.join(GSTACK_ROOT, 'careful', 'bin', 'check-careful.sh');
/** The parsed fields ride in one environment variable set for the script alone; a longer command is left for it to read from the JSON. */
const MAX_FIELDS_BYTES = 32768;
/** Windows gives a variable 32767 UTF-16 units and Git Bash decodes them again, so only plain ASCII well under that travels there. */
const MAX_FIELDS_WINDOWS = 16384;
export function fieldsFitVariable(frame: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return frame.length <= MAX_FIELDS_WINDOWS && /^[ -~\n\t]*$/.test(frame);
  return Buffer.byteLength(frame) <= MAX_FIELDS_BYTES;
}
/** Host registers destructive-guard hooks with a 10s limit; keep stdin + classifier + session-kind strictly inside it. */
export const GUARD_HOOK_BUDGET_MS = 9200;
export const MAX_STDIN_BYTES = 2 * 1024 * 1024;
export const STDIN_TIMEOUT_MS = 2000;
export const CLASSIFIER_TIMEOUT_MS = 6500;
const STDIN_POST_RESERVE_MS = 2500;
const SESSION_KIND_MAX_MS = 2000;
const SESSION_KIND_MIN_MS = 400;
const NON_INTERACTIVE_KINDS = new Set(['headless', 'unattended', 'spawned']);
const UNVERIFIED_CLASSIFIER_ASK_RE = /^(?:\[careful\]|careful) (?:Hook helpers unavailable\b|Could not parse the tool payload\b|The destructive-command check failed on this command\b|This command writes to more than 64 folders under disk-like names\b)/;

export type CarefulDecision = {
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
};
export type CarefulResult = { decision: CarefulDecision; guardUnavailable?: boolean } | { raw: string } | null;

export function isNonInteractiveKind(kind: string): boolean {
  return NON_INTERACTIVE_KINDS.has(kind);
}

export function stripApprovePrompt(reason: string): string {
  return reason.replace(/\s*Approve only if you know what it does\.?$/i, '').trim();
}

export function unattendedGuardUnavailableNote(kind: string): string {
  return `Blocked in this ${kind} session because the destructive-command guard is unavailable.`;
}

export function isUnverifiedClassifierAsk(decision: CarefulDecision): boolean {
  const o = decision.hookSpecificOutput;
  if (o?.permissionDecision !== 'ask') return false;
  const reason = (o.permissionDecisionReason ?? '').trim();
  return !reason || UNVERIFIED_CLASSIFIER_ASK_RE.test(reason);
}

export function failToAskDecision(detail?: string): { decision: CarefulDecision; guardUnavailable: true } {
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
    guardUnavailable: true,
  };
}

export function isDestructiveGuardOff(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return !readSkillSwitch('destructive_guard', env).on;
  } catch {
    return false;
  }
}

/** The same test as gstack_hook_session_id_ok in careful/bin/hook-extract.sh: the id becomes a file name. */
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const CAREFUL_SESSION_ON = /careful\/bin\/careful-session\.sh["']? +on\b/;

function payloadOf(input: string | Uint8Array | undefined): { session_id?: unknown; tool_input?: { command?: unknown } } {
  try {
    return JSON.parse(typeof input === 'string' ? input : Buffer.from(input ?? '').toString('utf8')) ?? {};
  } catch {
    return {};
  }
}

const carefulSessionFile = (id: string, env: NodeJS.ProcessEnv): string => path.join(resolveStateRoot(env), 'careful-sessions', id);

/**
 * Whether /careful or /guard was started in this payload's session, or in the session that started it, whose id is in
 * the environment. careful/bin/careful-session.sh and startCarefulSession write the file.
 */
export function carefulSessionActive(sessionId: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  return [sessionId, env.CLAUDE_CODE_SESSION_ID, env.CODEX_SESSION_ID]
    .some((id) => typeof id === 'string' && SESSION_ID.test(id) && fs.existsSync(carefulSessionFile(id, env)));
}

/**
 * Marks the session when /careful's own command passes this hook: Codex's sandbox can keep that command from writing
 * the file itself.
 */
function startCarefulSession(payload: ReturnType<typeof payloadOf>, env: NodeJS.ProcessEnv = process.env): void {
  const { session_id: id, tool_input: tool } = payload;
  if (typeof id !== 'string' || !SESSION_ID.test(id) || typeof tool?.command !== 'string' || !CAREFUL_SESSION_ON.test(tool.command)) return;
  try {
    const file = carefulSessionFile(id, env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.closeSync(fs.openSync(file, 'a'));
  } catch { /* careful-session.sh then tries, and says so when it can't either */ }
}

function remainingSessionKindTimeoutMs(deadlineMs?: number): number {
  if (deadlineMs === undefined) return SESSION_KIND_MAX_MS;
  const remaining = deadlineMs - Date.now();
  return remaining >= SESSION_KIND_MIN_MS ? Math.min(SESSION_KIND_MAX_MS, remaining) : 0;
}

export function fallbackSessionKindFromEnv(env: NodeJS.ProcessEnv = process.env): string {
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

function resolveClaudeSessionKindFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GSTACK_SESSION_KIND ?? '';
  if (explicit === 'spawned' || explicit === 'unattended') return explicit;
  const ep = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  const saysInteractive = explicit === 'interactive';
  const sdkHostAnswers = !!(env.CONDUCTOR_WORKSPACE_PATH || env.CONDUCTOR_PORT) || saysInteractive;
  if (ep === 'sdk-cli' || (ep.startsWith('sdk-') && !sdkHostAnswers)) return 'headless';
  if (saysInteractive) return 'interactive';
  return fallbackSessionKindFromEnv(env);
}

async function resolveClaudeSessionKind(env: NodeJS.ProcessEnv = process.env, deadlineMs?: number): Promise<string> {
  const explicit = env.GSTACK_SESSION_KIND ?? '';
  if (explicit === 'spawned' || explicit === 'unattended') return explicit;
  const ep = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  const saysInteractive = explicit === 'interactive';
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
  const explicit = env.GSTACK_SESSION_KIND ?? '';
  if (explicit === 'spawned' || explicit === 'unattended') return explicit;
  if (explicit === 'interactive') return 'interactive';
  const timeoutMs = remainingSessionKindTimeoutMs(deadlineMs);
  if (timeoutMs <= 0) return fallbackSessionKindFromEnv(env);
  const codexEnv: NodeJS.ProcessEnv = env.CODEX_THREAD_ID ? env : { ...env, CODEX_THREAD_ID: 'hook-fallback' };
  try {
    return (await import('./spawn-bin')).sessionKind(timeoutMs, codexEnv) || fallbackSessionKindFromEnv(env);
  } catch {
    return fallbackSessionKindFromEnv(env);
  }
}

export function formatClaudeDecision(
  decision: CarefulDecision,
  kind: string,
  guardUnavailable = false,
): Record<string, unknown> {
  const o = decision.hookSpecificOutput;
  if (o?.permissionDecision === 'ask') {
    if (isNonInteractiveKind(kind)) {
      if (guardUnavailable) {
        const base = stripApprovePrompt(o.permissionDecisionReason ?? '')
          || '[careful] Destructive-command check unavailable; could not verify this command.';
        return {
          hookSpecificOutput: {
            hookEventName: o.hookEventName || 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `${base} ${unattendedGuardUnavailableNote(kind)}`.trim(),
          },
        };
      }
      const reason = `${o.permissionDecisionReason ?? ''} ${ASK_NOTE}`.trim();
      return { systemMessage: `${reason} Allowed without asking: this ${kind} session has nobody to answer.` };
    }
    const reason = `${o.permissionDecisionReason ?? ''} ${ASK_NOTE}`.trim();
    return {
      hookSpecificOutput: {
        hookEventName: o.hookEventName || 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: reason,
      },
    };
  }
  if (o?.permissionDecision === 'deny') {
    return {
      hookSpecificOutput: {
        hookEventName: o.hookEventName || 'PreToolUse',
        permissionDecision: 'deny',
        ...(o.permissionDecisionReason !== undefined ? { permissionDecisionReason: o.permissionDecisionReason } : {}),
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
 * check-careful.sh's answer to the hook payload (input, else this process's stdin): its JSON, or null when the switch
 * is off. If input is empty or the classifier fails or returns invalid output: a fail-to-ask decision with every check
 * on, an empty decision with only wipes refused. Shared with the Codex wrapper (hosts/codex/hooks). The script and the session-kind helper load only when they are needed, so a passed
 * command starts neither.
 */
export async function carefulDecision(
  input?: string | Uint8Array,
  opts?: { timeoutMs?: number },
): Promise<CarefulResult> {
  const mode = readGuardMode();
  if (mode === 'off') return null;
  const payload = payloadOf(input);
  if (mode === 'on' || carefulSessionActive(payload.session_id)) return checkCommand(input, opts, []);
  const result = await checkCommand(input, opts, ['--wipes-only']);
  if (result && 'decision' in result && !result.guardUnavailable) {
    if (!result.decision.hookSpecificOutput) startCarefulSession(payload);
    return result;
  }
  return { decision: {} };
}

async function checkCommand(
  input: string | Uint8Array | undefined,
  opts: { timeoutMs?: number } | undefined,
  mode: readonly string[],
): Promise<CarefulResult> {
  if (input !== undefined) {
    const text = typeof input === 'string' ? input : Buffer.from(input).toString('utf8');
    if (!text.trim()) return failToAskDecision('empty hook input');
    if (text.includes('\0')) return failToAskDecision('invalid hook input');
  }
  let args: string[] = [...mode];
  let childEnv = cleanChildEnv(process.env);
  try {
    const payload = input === undefined ? null : parseHookPayload(typeof input === 'string' ? new TextEncoder().encode(input) : input);
    if (payload) {
      if (carefulFastAllow(payload, GSTACK_ROOT)) return { decision: {} };
      const fields = hookFields(payload, ['command']);
      if (fields && fieldsFitVariable(fields.frame)) {
        args = [HOOK_FIELDS_FLAG, ...mode];
        childEnv = { ...childEnv, [HOOK_FIELDS_ENV]: fields.frame };
      }
    }
  } catch {
    args = [...mode];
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
  return isUnverifiedClassifierAsk(parsed) ? { decision: parsed, guardUnavailable: true } : { decision: parsed };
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
    const deadline = Date.now() + waitMs;
    let total = 0;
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
      if (settled) return;
      if (Date.now() >= deadline) {
        chunks.length = 0;
        finish({ ok: false, code: 'timeout', reason: 'timed out reading hook input' });
        return;
      }
      if (typeof chunk === 'string') {
        const byteLen = Buffer.byteLength(chunk, 'utf8');
        if (byteLen === 0) return;
        total += byteLen;
        if (total > limit) {
          chunks.length = 0;
          finish({ ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` });
          return;
        }
        chunks.push(Buffer.from(chunk, 'utf8'));
        return;
      }
      const len = chunk.byteLength;
      if (len === 0) return;
      total += len;
      if (total > limit) {
        chunks.length = 0;
        finish({ ok: false, code: 'oversize', reason: `hook input exceeded ${limit} bytes` });
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => {
      if (settled) return;
      finish({ ok: true, bytes: Buffer.concat(chunks) });
    };
    const onClose = () => {
      if (settled) return;
      if (readable.readableEnded) {
        onEnd();
        return;
      }
      finish({ ok: false, code: 'error', reason: 'could not read hook input' });
    };
    const onError = () => {
      if (settled) return;
      finish({ ok: false, code: 'error', reason: 'could not read hook input' });
    };
    const timer = setTimeout(() => {
      chunks.length = 0;
      finish({ ok: false, code: 'timeout', reason: 'timed out reading hook input' });
    }, waitMs);
    try {
      stream.on('error', onError);
      stream.on('end', onEnd);
      stream.on('close', onClose);
      stream.on('data', onData);
      if (!settled) readable.resume?.();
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
  if (readGuardMode() === 'wipes' && !carefulSessionActive(undefined)) {
    await writeStdout('{}\n');
    return;
  }
  const ask = failToAskDecision(detail);
  try {
    const kind = await resolveClaudeSessionKind(process.env, deadlineMs);
    await writeStdout(JSON.stringify(formatClaudeDecision(ask.decision, kind, true)) + '\n');
  } catch {
    const kind = resolveClaudeSessionKindFromEnv(process.env);
    await writeStdout(JSON.stringify(formatClaudeDecision(ask.decision, kind, true)) + '\n');
  }
}

async function main(fromWrapper: boolean): Promise<void> {
  const deadlineMs = Date.now() + GUARD_HOOK_BUDGET_MS;
  if (isDestructiveGuardOff()) {
    if (fromWrapper) await writeStdout('GSTACK_GUARD_OFF\n');
    return;
  }
  process.stdin.on('error', () => {});
  const stdin = await readBoundedStdin(MAX_STDIN_BYTES, stdinReadBudgetMs(deadlineMs));
  if (!stdin.ok) {
    await emitFailToAsk(stdin.reason, deadlineMs);
    return;
  }
  const careful = await carefulDecision(stdin.bytes, { timeoutMs: Math.min(CLASSIFIER_TIMEOUT_MS, Math.max(500, deadlineMs - Date.now() - 1500)) });
  if (!careful) {
    if (fromWrapper) await writeStdout('GSTACK_GUARD_OFF\n');
    return;
  }
  const resolved = 'raw' in careful ? failToAskDecision('classifier returned malformed output') : careful;
  const decision = resolved.decision;
  const guardUnavailable = Boolean(resolved.guardUnavailable);
  const kind = decision.hookSpecificOutput?.permissionDecision === 'ask'
    ? await resolveClaudeSessionKind(process.env, deadlineMs)
    : '';
  await writeStdout(JSON.stringify(formatClaudeDecision(decision, kind, guardUnavailable)) + '\n');
}

if (import.meta.main) {
  const fromWrapper = process.env.GSTACK_GUARD_WRAPPER === '1';
  delete process.env.GSTACK_GUARD_WRAPPER;
  const fallbackDeadline = Date.now() + GUARD_HOOK_BUDGET_MS;
  try {
    await main(fromWrapper);
  } catch {
    if (isDestructiveGuardOff()) {
      if (fromWrapper) await writeStdout('GSTACK_GUARD_OFF\n');
    } else {
      await emitFailToAsk('unexpected hook error', fallbackDeadline);
    }
  } finally {
    process.exit(0);
  }
}
