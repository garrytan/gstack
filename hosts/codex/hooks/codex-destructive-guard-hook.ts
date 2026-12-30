#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * codex-destructive-guard-hook — /careful's destructive-command check as a Codex PreToolUse hook (matcher Bash),
 * GST-3172. The decision is check-careful.sh's, through the Claude Code hook's carefulDecision, mapped onto what
 * Codex accepts:
 *
 *   deny -> deny, its reason unchanged.
 *   ask  -> Codex 0.170 has no ask (its output parser rejects permissionDecision "ask" and runs the command), so:
 *           in a session gstack-session-kind calls interactive, a deny whose reason tells the model to stop and
 *           ask the user, who can run the command themselves with `!` (Codex runs `!` commands without hooks);
 *           in any other session (codex exec, CI, unattended), a systemMessage warning and no decision, the same
 *           as Claude Code with nobody to answer.
 *
 * With destructive_guard at its default, wipes, the script denies only a wipe of a disk, the home folder, or a system
 * or personal folder, and every other command runs, one it could not check included. on, and a session in which
 * /careful or /guard was started, get every check.
 *
 * Fail-closed on guard/classifier unavailability: when destructive_guard is on and input reading, classification, or
 * runtime checks fail unexpectedly, the hook maps the failure to Codex's interactive ask-equivalent deny
 * (with CODEX_ASK_NOTE) interactively and a hard fail-closed deny in unattended, headless, or spawned sessions.
 *
 * Every ask category check-careful.sh has, or adds later, takes the same path: nothing here names one.
 * Codex starts hooks without CODEX_THREAD_ID, which gstack-session-kind needs to find a `codex exec` parent, so the
 * payload's session_id (or a fallback marker when unavailable) stands in for it. Always exits 0; with the switch off it
 * prints nothing.
 * Docs: docs/skill-routing-and-contracts.md#codex.
 */
import {
  carefulSessionActive,
  ASK_NOTE,
  CLASSIFIER_TIMEOUT_MS,
  GUARD_HOOK_BUDGET_MS,
  MAX_STDIN_BYTES,
  carefulDecision,
  failToAskDecision,
  fallbackSessionKindFromEnv,
  isDestructiveGuardOff,
  isNonInteractiveKind,
  readBoundedStdin,
  resolveCodexSessionKind,
  stdinReadBudgetMs,
  stripApprovePrompt,
  unattendedGuardUnavailableNote,
  writeStdout,
  type CarefulResult,
} from '../../claude/hooks/destructive-guard-hook.ts';
import { readGuardMode } from '../../../lib/skill-route';

export const CODEX_ASK_NOTE = 'Codex hooks cannot ask, so gstack blocked this command: stop and ask the user whether to run it. '
  + 'If they want it, they can run it themselves by typing ! followed by the command in Codex, '
  + 'or turn this check off with gstack-config set destructive_guard off.';

type CodexOutput = { hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string } } | { systemMessage: string };

/** What Codex gets for check-careful.sh's answer in a session of this kind; null prints nothing. */
export function codexDecision(careful: CarefulResult, kind: string): CodexOutput | null {
  if (!careful || 'raw' in careful) return null;
  const o = careful.decision.hookSpecificOutput;
  const reason = (o?.permissionDecisionReason ?? '').trim();
  const deny = (why: string): CodexOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } });
  if (o?.permissionDecision === 'deny') return deny(reason || '[careful] Blocked a destructive command.');
  if (o?.permissionDecision !== 'ask') return null;
  if (isNonInteractiveKind(kind)) {
    if (careful.guardUnavailable) {
      const base = stripApprovePrompt(reason)
        || '[careful] Destructive-command check unavailable; could not verify this command.';
      return deny(`${base} ${unattendedGuardUnavailableNote(kind)}`.trim());
    }
    return { systemMessage: `${reason} ${ASK_NOTE} Allowed without asking: this ${kind} session has nobody to answer.`.trim() };
  }
  return deny(`${reason} ${CODEX_ASK_NOTE}`.trim());
}

async function emitCodexFailToAsk(detail: string, deadlineMs: number, fromWrapper: boolean): Promise<void> {
  if (readGuardMode() === 'wipes' && !carefulSessionActive(undefined)) {
    if (fromWrapper) await writeStdout('{}\n');
    return;
  }
  const ask = failToAskDecision(detail);
  try {
    const kind = await resolveCodexSessionKind(process.env, deadlineMs);
    const out = codexDecision(ask, kind);
    if (out) await writeStdout(JSON.stringify(out) + '\n');
  } catch {
    const kind = fallbackSessionKindFromEnv(process.env);
    const fallback = codexDecision(ask, kind);
    if (fallback) await writeStdout(JSON.stringify(fallback) + '\n');
  }
}

async function main(fromWrapper: boolean): Promise<void> {
  const deadlineMs = Date.now() + GUARD_HOOK_BUDGET_MS;
  process.env.GSTACK_HOOK_HOST = 'codex';
  if (isDestructiveGuardOff()) {
    if (fromWrapper) await writeStdout('GSTACK_GUARD_OFF\n');
    return;
  }
  process.stdin.on('error', () => {});
  const stdin = await readBoundedStdin(MAX_STDIN_BYTES, stdinReadBudgetMs(deadlineMs));
  if (!stdin.ok) {
    await emitCodexFailToAsk(stdin.reason, deadlineMs, fromWrapper);
    return;
  }
  const bytes = stdin.bytes;
  const input = bytes.toString('utf8');
  const careful = await carefulDecision(bytes, { timeoutMs: Math.min(CLASSIFIER_TIMEOUT_MS, Math.max(500, deadlineMs - Date.now() - 1500)) });
  if (!careful) {
    if (fromWrapper) await writeStdout('GSTACK_GUARD_OFF\n');
    return;
  }
  const resolved = 'raw' in careful ? failToAskDecision('classifier returned malformed output') : careful;
  let kindEnv: NodeJS.ProcessEnv = process.env;
  if (resolved.decision.hookSpecificOutput?.permissionDecision === 'ask' && !process.env.CODEX_THREAD_ID) {
    try {
      const id = JSON.parse(input).session_id;
      if (typeof id === 'string' && id) kindEnv = { ...process.env, CODEX_THREAD_ID: id };
    } catch { /* resolveCodexSessionKind supplies a fallback thread marker for ancestor scan */ }
  }
  const kind = resolved.decision.hookSpecificOutput?.permissionDecision === 'ask'
    ? await resolveCodexSessionKind(kindEnv, deadlineMs)
    : '';
  const out = codexDecision(resolved, kind);
  if (out) {
    await writeStdout(JSON.stringify(out) + '\n');
  } else if (fromWrapper) {
    await writeStdout('{}\n');
  }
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
      await emitCodexFailToAsk('unexpected hook error', fallbackDeadline, fromWrapper);
    }
  } finally {
    process.exit(0);
  }
}
