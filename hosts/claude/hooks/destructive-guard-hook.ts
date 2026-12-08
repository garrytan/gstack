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
 *   - The decision is check-careful.sh's: "ask" for the destructive families, "deny" for the two catastrophic shapes,
 *     nothing for the rest. An "ask" reason, which the person reads, also names this hook and its off switch; a
 *     "deny" reason, which the model reads, does not.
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
const GSTACK_ROOT = path.join(import.meta.dir, '..', '..', '..');
const CHECK = path.join(GSTACK_ROOT, 'careful', 'bin', 'check-careful.sh');
/** The parsed fields ride in one environment variable set for the script alone; a longer command is left for it to read from the JSON. */
const MAX_FIELDS_BYTES = 32768;

export type CarefulDecision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
export type CarefulResult = { decision: CarefulDecision } | { raw: string } | null;

/**
 * check-careful.sh's answer to the hook payload (input, else this process's stdin): its JSON, its raw text when that is
 * not JSON, or null when the switch is off or it printed nothing. Shared with the Codex wrapper (hosts/codex/hooks).
 * The script and the session-kind helper load only when they are needed, so a passed command starts neither.
 */
export async function carefulDecision(input?: string | Uint8Array): Promise<CarefulResult> {
  if (!readSkillSwitch('destructive_guard').on) return null;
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
  const { resolveWindowsBashCached, runScriptSync } = await import('../../../lib/script-invocation');
  const r = runScriptSync(CHECK, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'pipe', 'inherit'], input, encoding: 'utf8', timeout: 8000, ...(env ? { env } : {}) }, {
    resolve: () => resolveWindowsBashCached(path.join(resolveStateRoot(), 'cache', 'windows-bash.json')),
  });
  const out = (r.stdout ?? '').trim();
  if (!out) return null;
  try { return { decision: JSON.parse(out) }; } catch { return { raw: out }; }
}

function writeStdout(text: string): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(text, () => resolve());
  });
}

async function main(): Promise<void> {
  let bytes: Uint8Array | undefined;
  try {
    bytes = await Bun.stdin.bytes();
  } catch {
    bytes = undefined;
  }
  const careful = await carefulDecision(bytes);
  if (!careful) return;
  if ('raw' in careful) { await writeStdout(careful.raw + '\n'); return; }
  const decision = careful.decision;
  const o = decision.hookSpecificOutput;
  if (o?.permissionDecision === 'ask') {
    const reason = `${o.permissionDecisionReason ?? ''} ${ASK_NOTE}`.trim();
    const ep = process.env.CLAUDE_CODE_ENTRYPOINT ?? '';
    const saysInteractive = process.env.GSTACK_SESSION_KIND === 'interactive';
    const sdkHostAnswers = !!(process.env.CONDUCTOR_WORKSPACE_PATH || process.env.CONDUCTOR_PORT) || saysInteractive;
    const kind = ep === 'sdk-cli' || (ep.startsWith('sdk-') && !sdkHostAnswers) ? 'headless' : saysInteractive ? 'interactive' : (await import('./spawn-bin')).sessionKind(2000);
    if (kind && kind !== 'interactive') {
      await writeStdout(JSON.stringify({ systemMessage: `${reason} Allowed without asking: this ${kind} session has nobody to answer.` }) + '\n');
      return;
    }
    o.permissionDecisionReason = reason;
  }
  await writeStdout(JSON.stringify(decision) + '\n');
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // fail open
  } finally {
    process.exit(0);
  }
}
