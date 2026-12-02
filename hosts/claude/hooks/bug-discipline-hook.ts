#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * bug-discipline-hook — UserPromptSubmit hook (Claude Code, and Codex through hosts/codex/hooks)
 * that emits a concise bug-fix discipline nudge (minimal diff, protect existing tests, check
 * symmetric siblings, add a focused regression check) on unrouted plain bug reports.
 *
 * On by default (env GSTACK_BUG_DISCIPLINE, then config bug_discipline, then SWITCH_DEFAULT).
 * When skill_routing is also enabled, skips emitting if a routed skill already claimed the prompt.
 * Always exits 0 and never writes stderr.
 */
import {
  BUG_DISCIPLINE_HINT, appendHookTrace, codexSkillsDir, hookHost, installedSkillsDir,
  promptKind, readSkillSwitch, readStdinBounded, routePrompt, scanCodexSkills,
  scanInstalledSkills, shouldEmitBugDiscipline, type HookHost, type RouteDecision,
} from '../../../lib/skill-route';

export const DEADLINE_MS = 1500;
const STDIN_CAP_BYTES = 256 * 1024;
const STDIN_DEADLINE_MS = 500;

let sessionId = '';
const trace = (fields: Record<string, string | number | boolean>, failed = false) =>
  appendHookTrace('bug-discipline', sessionId, fields, failed);

async function main(host: HookHost): Promise<void> {
  setTimeout(() => { trace({ event: 'deadline', ms: DEADLINE_MS }, true); process.exit(0); }, DEADLINE_MS);
  const sw = readSkillSwitch('bug_discipline');
  if (!sw.on) {
    if (sw.invalid !== undefined) trace({ event: 'switch-invalid', source: sw.source }, true);
    return;
  }
  const stdin = await readStdinBounded(STDIN_CAP_BYTES, STDIN_DEADLINE_MS);
  if (stdin.overCap) return trace({ event: 'stdin-over-cap', cap: STDIN_CAP_BYTES }, true);
  let payload: unknown;
  try { payload = JSON.parse(stdin.text); } catch { return trace({ event: 'bad-json' }, true); }
  if (typeof payload !== 'object' || payload === null) return trace({ event: 'bad-json' }, true);
  const p = payload as Record<string, unknown>;
  sessionId = typeof p.session_id === 'string' ? p.session_id : '';
  if (typeof p.prompt !== 'string') return trace({ event: 'no-prompt' }, true);
  const hostField: Record<string, string> = host === 'codex' ? { host } : {};
  let decision: RouteDecision | null = null;
  if (readSkillSwitch('skill_routing').on) {
    const { skills } = host === 'codex' ? scanCodexSkills(codexSkillsDir()) : scanInstalledSkills(installedSkillsDir());
    decision = routePrompt(p.prompt, skills, undefined, host);
  }
  if (!shouldEmitBugDiscipline(p.prompt, decision, host)) {
    return trace({ event: 'skip', chars: p.prompt.length, kind: promptKind(p.prompt), ...(decision?.route ? { routed: decision.route.skill } : {}), ...hostField });
  }
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: BUG_DISCIPLINE_HINT } });
  await new Promise<void>(resolve => process.stdout.write(out, () => resolve()));
  trace({ event: 'bug-nudge', chars: p.prompt.length, kind: promptKind(p.prompt), ...hostField });
}

export function runBugDisciplineHook(host: HookHost = hookHost()): void {
  main(host)
    .catch(e => trace({ event: 'error', why: e instanceof Error ? e.message : String(e) }, true))
    .finally(() => process.exit(0));
}

if (import.meta.main) runBugDisciplineHook();
