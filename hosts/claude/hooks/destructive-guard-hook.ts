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
 *   - Fail-to-ask on classifier or hook errors: if check-careful.sh fails to start, times out, exits non-zero, prints
 *     empty/malformed output, or the hook throws unexpectedly while destructive_guard is on, the hook degrades to an
 *     "ask" decision rather than silently allowing the command.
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
export const FAIL_TO_ASK_REASON = '[careful] Destructive-command check failed to verify this command. Approve only if you know what it does.';
const GSTACK_ROOT = path.join(import.meta.dir, '..', '..', '..');
const CHECK = path.join(GSTACK_ROOT, 'careful', 'bin', 'check-careful.sh');
/** The parsed fields ride in one environment variable set for the script alone; a longer command is left for it to read from the JSON. */
const MAX_FIELDS_BYTES = 32768;

export type CarefulDecision = {
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
  };
};
export type CarefulResult = { decision: CarefulDecision } | { raw: string } | null;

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

export function fallbackSessionKindFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.GSTACK_SESSION_KIND ?? '';
  if (explicit === 'spawned' || explicit === 'unattended') return explicit;
  if (env.OPENCLAW_SESSION) return 'spawned';
  if (env.GSTACK_HEADLESS) return 'headless';
  if (explicit === 'interactive' || env.CONDUCTOR_WORKSPACE_PATH || env.CONDUCTOR_PORT || env.CLAUDE_CODE_ENTRYPOINT === 'cli') {
    return 'interactive';
  }
  if (env.CI || env.GITHUB_ACTIONS) return 'headless';
  return 'interactive';
}

export async function resolveClaudeSessionKind(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const ep = env.CLAUDE_CODE_ENTRYPOINT ?? '';
  const saysInteractive = env.GSTACK_SESSION_KIND === 'interactive';
  const sdkHostAnswers = !!(env.CONDUCTOR_WORKSPACE_PATH || env.CONDUCTOR_PORT) || saysInteractive;
  if (ep === 'sdk-cli' || (ep.startsWith('sdk-') && !sdkHostAnswers)) return 'headless';
  if (saysInteractive) return 'interactive';
  try {
    return (await import('./spawn-bin')).sessionKind(2000) || fallbackSessionKindFromEnv(env);
  } catch {
    return fallbackSessionKindFromEnv(env);
  }
}

export async function resolveCodexSessionKind(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.GSTACK_SESSION_KIND === 'interactive') return 'interactive';
  try {
    return (await import('./spawn-bin')).sessionKind(2000) || fallbackSessionKindFromEnv(env);
  } catch {
    return fallbackSessionKindFromEnv(env);
  }
}

export function formatClaudeDecision(decision: CarefulDecision, kind: string): Record<string, unknown> {
  const o = decision.hookSpecificOutput;
  if (o?.permissionDecision === 'ask') {
    const reason = `${o.permissionDecisionReason ?? ''} ${ASK_NOTE}`.trim();
    if (kind && kind !== 'interactive') {
      return { systemMessage: `${reason} Allowed without asking: this ${kind} session has nobody to answer.` };
    }
    return {
      ...decision,
      hookSpecificOutput: {
        hookEventName: o.hookEventName ?? 'PreToolUse',
        ...o,
        permissionDecisionReason: reason,
      },
    };
  }
  return decision;
}

/**
 * check-careful.sh's answer to the hook payload (input, else this process's stdin): its JSON, a fail-to-ask decision
 * if the classifier fails or returns invalid output, or null when the switch is off. Shared with the Codex wrapper
 * (hosts/codex/hooks). The script and the session-kind helper load only when they are needed, so a passed command
 * starts neither.
 */
export async function carefulDecision(input?: string | Uint8Array): Promise<CarefulResult> {
  if (isDestructiveGuardOff()) return null;
  let args: string[] = [];
  let env: NodeJS.ProcessEnv | undefined;
  try {
    const payload = input === undefined ? null : parseHookPayload(typeof input === 'string' ? new TextEncoder().encode(input) : input);
    if (payload) {
      if (carefulFastAllow(payload, GSTACK_ROOT)) return { decision: {} };
      const fields = process.platform === 'win32' ? null : hookFields(payload, ['command']);
      if (fields && Buffer.byteLength(fields.frame) <= MAX_FIELDS_BYTES) {
        args = [HOOK_FIELDS_FLAG];
        env = { ...process.env, [HOOK_FIELDS_ENV]: fields.frame };
      }
    }
  } catch {
    args = [];
    env = undefined;
  }
  let r: { stdout?: string | null; status: number | null; signal?: NodeJS.Signals | null; error?: Error };
  try {
    const { resolveWindowsBashCached, runScriptSync } = await import('../../../lib/script-invocation');
    r = runScriptSync(CHECK, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'inherit'], input, encoding: 'utf8', timeout: 8000, ...(env ? { env } : {}) }, {
      resolve: () => resolveWindowsBashCached(path.join(resolveStateRoot(), 'cache', 'windows-bash.json')),
    });
  } catch {
    return failToAskDecision('classifier could not run');
  }
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    return failToAskDecision(code === 'ETIMEDOUT' ? 'classifier timed out' : 'classifier could not run');
  }
  if (r.signal || r.status !== 0) {
    return failToAskDecision(r.signal ? 'classifier terminated' : 'classifier exited with error');
  }
  const out = (r.stdout ?? '').trim();
  if (!out) return failToAskDecision('classifier produced empty output');
  try {
    const parsed = JSON.parse(out);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return failToAskDecision('classifier returned invalid decision');
    }
    return { decision: parsed as CarefulDecision };
  } catch {
    return failToAskDecision('classifier returned malformed output');
  }
}

function writeStdout(text: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

async function emitClaudeFailToAsk(detail: string): Promise<void> {
  try {
    const kind = await resolveClaudeSessionKind();
    await writeStdout(JSON.stringify(formatClaudeDecision(failToAskDecision(detail).decision, kind)) + '\n');
  } catch {
    const fallback = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `${failToAskDecision(detail).decision.hookSpecificOutput!.permissionDecisionReason} ${ASK_NOTE}`,
      },
    };
    await writeStdout(JSON.stringify(fallback) + '\n');
  }
}

async function main(): Promise<void> {
  if (isDestructiveGuardOff()) return;
  let bytes: Uint8Array;
  try {
    bytes = await Bun.stdin.bytes();
  } catch {
    await emitClaudeFailToAsk('could not read hook input');
    return;
  }
  const careful = await carefulDecision(bytes);
  if (!careful) return;
  const decision = 'raw' in careful ? failToAskDecision('classifier returned malformed output').decision : careful.decision;
  const kind = decision.hookSpecificOutput?.permissionDecision === 'ask' ? await resolveClaudeSessionKind() : '';
  await writeStdout(JSON.stringify(formatClaudeDecision(decision, kind)) + '\n');
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    if (!isDestructiveGuardOff()) {
      await emitClaudeFailToAsk('unexpected hook error');
    }
  } finally {
    process.exit(0);
  }
}
