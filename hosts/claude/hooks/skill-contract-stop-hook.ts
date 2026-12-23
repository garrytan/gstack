#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * skill-contract-stop-hook — Stop hook that blocks once when a contract skill
 * ends without its required outputs (GST-1088, lane A). Off unless
 * skill_contracts is on (env GSTACK_SKILL_CONTRACTS, then config
 * skill_contracts, then SWITCH_DEFAULT).
 *
 *   stdin -> switch on? -> transcript_path -> parse (+ last_assistant_message),
 *     re-read until it holds that final message (lib/skill-gates.ts
 *     readSettledTranscript; Stop can beat the CLI's flush). A Codex rollout
 *     is read by lib/codex-rollout.ts, picked by content; Codex sends the
 *     same payload keys and takes the same block output. A Codex subagent's
 *     own rollout is never checked (allow). Codex starts hooks without
 *     CODEX_THREAD_ID, so on Codex the payload's session_id stands in for it
 *     when gstack-session-kind runs, as in the Codex destructive-command hook
 *     -> the most recently loaded skill that declares a contract (none: allow)
 *     -> final turn? (a STATUS line, a headless or unattended session, or no
 *        pending user question; otherwise allow)
 *     -> Agent dispatches still running? allow (outputs may still arrive),
 *        until the same set has been running AGENT_STALL_MS since the stop
 *        that first saw it; then it is stalled and the contract is checked.
 *        In a headless or unattended session ending the turn ends the session,
 *        so the stop is blocked instead (agentsRunningMessage), on every stop
 *        until the agents finish or the same set stalls (GEVA-590)
 *     -> checkContract (lib/skill-contract.ts). For /review it also gets a
 *        verifier (lib/review-finish-proof.ts) that fingerprints the checkout
 *        and compares it with what gstack-review-log --finish recorded, so
 *        "did anything change after the review" is read off the disk
 *     -> unmet and this run never blocked: record "blocked", then block with
 *        blockMessage(); unmet again later: record "miss" and allow
 *     -> stop_hook_active (a Stop hook already blocked this turn): record the
 *        outcome after our block (met_after_block or miss), never block
 *
 * CONTRACT
 *   - Blocks at most once per skill run, and only through a record written
 *     atomically under $GSTACK_STATE_ROOT/skill-contracts/<session id>.json first.
 *   - Fails open on every read, write, parse or timeout error: exit 0, nothing on
 *     stdout, one stderr line (stateErrorLine). An unknown transcript shape also
 *     bumps hooks/skill-contract.canary.json.
 *   - The block text never names the off switch (gate rev 2, E1).
 *   - Every decision is one line in $GSTACK_STATE_ROOT/hooks/skill-contract.log.
 * Docs: docs/skill-routing-and-contracts.md.
 */
import { binPath, sessionKind } from './spawn-bin';
import { appendHookTrace, hookHost, readSkillSwitch, readStdinBounded } from '../../../lib/skill-route';
import {
  AGENT_STALL_MS, StateError, UnknownShape, agentsRunningMessage, blockMessage, bumpCanary, checkContract, isFinalTurn, nextOutcome, skippedLine,
  readRecord, recordPath, runKey, sameSkill, skillLoads, stateErrorLine, transcriptContract, writeRecord,
  type Contract, type Transcript,
} from '../../../lib/skill-contract';
import { readSettledTranscript } from '../../../lib/skill-gates';
import { verifyFinishProof } from '../../../lib/review-finish-proof';
import { resolveStateRoot } from '../../../lib/state-root';

export const DEADLINE_MS = 5000;
const STDIN_CAP_BYTES = 1024 * 1024;
const STDIN_DEADLINE_MS = 500;
const SESSION_KIND_TIMEOUT_MS = 1000;

let sessionId = '';
let failedOpen = false;
const trace = (fields: Record<string, string | number | boolean>, failed = false) => appendHookTrace('skill-contract', sessionId, fields, failed);

function failOpen(file: string, why: string): void {
  if (failedOpen) return;
  failedOpen = true;
  process.stderr.write(`${stateErrorLine(file, why)}\n`);
  trace({ event: 'state-error', why }, true);
}

function unknownShape(file: string, why: string): void {
  failOpen(file, `unknown transcript shape: ${why} (canary ${bumpCanary(why)})`);
}

/** The most recently loaded skill that declares a contract. An invalid contract is a state error. */
function target(t: Transcript): { skill: string; contract: Contract } | null {
  const tried: string[] = [];
  for (const load of skillLoads(t).reverse()) {
    if (tried.some(s => sameSkill(s, load.skill))) continue;
    tried.push(load.skill);
    const found = transcriptContract(t, load.skill);
    if ('contract' in found) {
      for (const why of found.contract.skipped ?? []) process.stderr.write(`${skippedLine(found.file, why)}
`);
      return { skill: load.skill, contract: found.contract };
    }
    if (found.reason === 'invalid' && found.file) throw new StateError(found.file, found.error);
  }
  return null;
}

async function main(): Promise<void> {
  setTimeout(() => { failOpen('<hook>', `timed out after ${DEADLINE_MS} ms`); process.exit(0); }, DEADLINE_MS);
  if (!readSkillSwitch('skill_contracts').on) return;
  const stdin = await readStdinBounded(STDIN_CAP_BYTES, STDIN_DEADLINE_MS);
  if (stdin.overCap) return failOpen('<stdin>', `hook payload over ${STDIN_CAP_BYTES} bytes`);
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(stdin.text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return failOpen('<stdin>', 'hook payload is not a JSON object');
    payload = parsed as Record<string, unknown>;
  } catch {
    return failOpen('<stdin>', 'hook payload is not JSON');
  }
  const stopActive = payload.stop_hook_active === true;
  sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
  const transcriptPath = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
  if (!transcriptPath || !sessionId) return unknownShape('<stdin>', 'payload has no transcript_path or session_id');
  if (hookHost() === 'codex' && !process.env.CODEX_THREAD_ID) process.env.CODEX_THREAD_ID = sessionId;
  let transcript: Transcript;
  try {
    transcript = readSettledTranscript(transcriptPath, payload.last_assistant_message).t;
  } catch (e) {
    if (e instanceof UnknownShape) return unknownShape(transcriptPath, e.message);
    throw e;
  }
  if (transcript.subagent) return trace({ event: 'codex-subagent' });
  const t = target(transcript);
  if (!t) return trace({ event: 'no-contract-skill' });
  const verifyFinish = (token: string, startedIn: string | undefined) => verifyFinishProof({ token, skill: 'review', startedIn, stateRoot: resolveStateRoot(process.env) });
  const result = checkContract(transcript, t.skill, t.contract, { env: process.env, verifyFinish });
  if (!result.load) return trace({ event: 'no-contract-skill' });
  const file = recordPath(sessionId);
  const record = readRecord(file) ?? { version: 1 as const, session_id: sessionId, transcript_path: transcriptPath, runs: {} };
  const key = runKey(t.skill, result.load);
  const prev = record.runs[key];
  let kind: string | undefined;
  const kindOf = () => (kind ??= sessionKind(SESSION_KIND_TIMEOUT_MS));
  if (!isFinalTurn(result, kindOf)) return trace({ event: 'not-final-turn', skill: t.skill });
  const pending = [...result.pendingAgents].sort();
  if (pending.length) {
    const sameSet = pending.join(',') === (prev?.deferred_agents ?? []).join(',') && !!prev?.deferred_at;
    const waiting = !sameSet || !(Date.now() - Date.parse(prev!.deferred_at!) >= AGENT_STALL_MS);
    const holds = waiting && (kindOf() === 'headless' || kindOf() === 'unattended');
    if (!sameSet) {
      const now = new Date().toISOString();
      const agentsBlockedAt = prev?.agents_blocked_at ?? (holds ? now : undefined);
      record.transcript_path = transcriptPath;
      record.runs[key] = {
        skill: t.skill, load_line: result.load.line, outcome: prev?.outcome ?? 'deferred', missing: prev?.missing ?? [], waived: prev?.waived ?? [],
        ...(prev?.blocked_at ? { blocked_at: prev.blocked_at } : {}), deferred_agents: pending, deferred_at: now,
        ...(agentsBlockedAt ? { agents_blocked_at: agentsBlockedAt } : {}), updated_at: now,
      };
      writeRecord(file, record);
    }
    if (waiting) {
      if (!holds) return trace({ event: 'agents-running', skill: t.skill, agents: pending.length });
      trace({ event: 'agents-running-blocked', skill: t.skill, agents: pending.length });
      const out = JSON.stringify({ decision: 'block', reason: agentsRunningMessage(t.skill, pending) });
      return await new Promise<void>(resolve => process.stdout.write(out, () => resolve()));
    }
    trace({ event: 'agents-stalled', skill: t.skill, agents: pending.length });
  }
  const { outcome, block } = nextOutcome(prev, result);
  if (block && stopActive && !prev?.agents_blocked_at) return trace({ event: 'stop-hook-active', skill: t.skill });
  const missing = result.missing.join(',') || '-';
  if (prev && prev.outcome === outcome && !block) return trace({ event: 'unchanged', skill: t.skill, outcome });
  const now = new Date().toISOString();
  const blockedAt = block ? now : prev?.blocked_at;
  record.transcript_path = transcriptPath;
  record.runs[key] = {
    skill: t.skill, load_line: result.load.line, outcome, missing: result.missing, waived: result.waived,
    ...(blockedAt ? { blocked_at: blockedAt } : {}),
    ...(pending.length && prev?.deferred_at ? { deferred_agents: prev.deferred_agents, deferred_at: prev.deferred_at } : {}), updated_at: now,
  };
  writeRecord(file, record);
  trace({ event: outcome, skill: t.skill, missing, waived: result.waived.join(',') || '-' });
  if (block) {
    const out = JSON.stringify({ decision: 'block', reason: blockMessage(result, binPath('gstack-skill-contract')) });
    await new Promise<void>(resolve => process.stdout.write(out, () => resolve()));
  }
}

/** Runs the Stop hook and exits 0; the Codex wrapper (hosts/codex/hooks/codex-skill-contract-stop-hook.ts) calls this directly. */
export async function runSkillContractStopHook(): Promise<void> {
  try {
    await main();
  } catch (e) {
    if (e instanceof StateError) failOpen(e.file, e.why);
    else failOpen('<hook>', `unexpected error: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    process.exit(0);
  }
}

if (import.meta.main) {
  await runSkillContractStopHook();
}
