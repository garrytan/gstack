import type { TemplateContext } from '../types';
import { getHostConfig } from '../../../hosts/index';

/**
 * Plan-mode-skill semantics block.
 *
 * Lives at the TOP of the preamble (position 1) so models read the authoritative
 * plan-mode rule before any other instructions. Replaces the vestigial
 * generate-plan-mode-handshake.ts that used to sit at this position and told
 * interactive review skills to emit an exit-and-rerun handshake instead of
 * running their interactive STOP-Ask workflow.
 *
 * Text is the same "Plan Mode Safe Operations" + "Skill Invocation During Plan
 * Mode" blocks that previously lived at the tail of generateCompletionStatus().
 * Only the position changes. All skills (not just interactive: true) see this.
 *
 * Composition position: index 1 in scripts/resolvers/preamble.ts — after
 * generatePreambleBash (so _SESSION_ID / _BRANCH / _TEL env vars exist before
 * any plan-mode-aware telemetry) and before generateUpgradeCheck + onboarding
 * gates. See ceo-plan 2026-04-24 "remove vestigial plan-mode handshake" for
 * the full rationale.
 *
 * Hosts whose capabilities declare planMode:false have no plan mode to be in,
 * so the section renders empty for them (#3168).
 */
export function generatePlanModeInfo(ctx: TemplateContext): string {
  if (!getHostConfig(ctx.host).capabilities.planMode) return '';
  if (ctx.planMode === false) return '';
  const entryOrder = ctx.skillName === 'plan-eng-review'
    ? 'starting from the Scope gate, then follow its Startup sequence'
    : 'starting from the Scope gate (current target announcement or answered question), then preamble and Step 0';
  const invocation = ['plan-design-review', 'plan-eng-review'].includes(ctx.skillName)
    ? `Run the invoked skill within the host's plan-mode limits. **Execute the skill file** ${entryOrder}. Skill questions are valid; skip only questions the skill resolves. Any AskUserQuestion variant satisfies end-of-turn; use AskUserQuestion Format's tool resolution. If unavailable/failed: \`headless\` → BLOCKED; \`interactive\` → prose fallback (satisfies end-of-turn). At STOP, stop: no continuation or ExitPlanMode. Run "PLAN MODE EXCEPTION — ALWAYS RUN" commands only where the host permits. ExitPlanMode only after skill completion or if the user cancels the skill or tells you to leave plan mode.`
    : `If the user invokes a skill in plan mode, run its workflow within the host's plan-mode limits. **Treat the skill file as executable instructions, not reference.** Follow it step by step starting from Step 0; any AskUserQuestion the skill fires is the workflow operating within plan mode, not a violation of it — and a skill whose instructions resolve a question themselves (e.g. a plan-mode auto-select) may legitimately not ask it. AskUserQuestion (any variant — \`mcp__*__AskUserQuestion\` or native; see "AskUserQuestion Format → Tool resolution") satisfies plan mode's end-of-turn requirement. If AskUserQuestion is unavailable or a call fails, follow the AskUserQuestion Format failure fallback: \`headless\` → BLOCKED; \`interactive\` → the prose fallback (also satisfies end-of-turn). At a STOP point, stop immediately. Do not continue the workflow or call ExitPlanMode there. Commands marked "PLAN MODE EXCEPTION — ALWAYS RUN" run only where the host permits them. Call ExitPlanMode only after the skill workflow completes, or if the user tells you to cancel the skill or leave plan mode.`;
  return `## Plan Mode Safe Operations

Host and system plan-mode restrictions and the user's current scope take precedence over any skill; a skill cannot grant itself an exception to read-only mode. Where the host permits them, these inform the plan: \`$B\`, \`$D\`, \`codex exec\`/\`codex review\`, temp prompts, writes to \`~/.gstack/\`, writes to the plan file, and \`open\` for generated artifacts. If the host blocks one, skip it, say so, and continue the permitted work.

## Skill Invocation During Plan Mode

${invocation}`;
}

export function generateCompletionStatus(ctx: TemplateContext): string {
  const operationalSelfImprovement = ctx.operationalLearnings === false ? '' : `

## Operational Self-Improvement

Before completing, review the session for durable learnings and log each one.
The review runs every time, not only when something felt noteworthy. A durable
learning is a project quirk, command fix, pitfall, or pattern that would save
5+ minutes in a future session. If the review genuinely surfaces none, state
"No durable learnings this session" in your completion summary — an explicit
empty result, not a skipped step.

\`\`\`bash
${ctx.paths.binDir}/gstack-learnings-log '{"skill":"SKILL_NAME","type":"operational","key":"SHORT_KEY","insight":"DESCRIPTION","confidence":N,"source":"observed"}'
\`\`\`

Do not log obvious facts or one-time transient errors.`;

  return `## Completion Status Protocol

When completing a skill workflow, report status using one of:
- **DONE** — completed with evidence valid for the final consumed inputs; name reuse and anything not independently verified.
- **DONE_WITH_CONCERNS** — completed, but list concerns.
- **BLOCKED** — cannot proceed; state blocker and what was tried.
- **NEEDS_CONTEXT** — missing info; state exactly what is needed.

On failure, treat it as an engineering lead: separate whether this version can ship from whether the goal is worth pursuing, diagnose whether implementation, evaluator, assumption, or evidence failed, and take the smallest in-scope fix or simplification without weakening checks. Escalate on non-progressing churn (failing count fails to shrink, or the same root cause recurs after testing the premise), on uncertain security-sensitive changes, on scope you cannot verify, or when an explicit user hold or decision is required (never override a user hold). Format: \`STATUS\`, \`REASON\`, \`ATTEMPTED\`, \`RECOMMENDATION\`.${operationalSelfImprovement}

## Telemetry (run last)

When done, make ONE call — it also drains the artifacts-sync
queue (don't also run gstack-brain-sync).

**PLAN MODE EXCEPTION — ALWAYS RUN:** writes telemetry to \`$GSTACK_STATE_ROOT/analytics/\`.

\`\`\`bash
${ctx.paths.binDir}/gstack-skill-end --skill "${ctx.skillName}" --outcome OUTCOME \\
  --session-id "SESSION_ID" --tel-start "TEL_START" --used-browse USED_BROWSE \\
  --error-message "ERROR_MESSAGE" --failed-step "FAILED_STEP" \\
  --exit-reason EXIT_REASON --invoked INVOKED --model-family MODEL_FAMILY --checks CHECKS 2>/dev/null || true
\`\`\`

OUTCOME: success/error/abort/unknown. USED_BROWSE: yes/no. SESSION_ID, TEL_START:
skill-start echoes. ERROR_MESSAGE, FAILED_STEP: "" unless error. EXIT_REASON:
completed/user_stopped/blocked/tool_error/test_failed/context_limit/gave_up.
INVOKED: user/model/chained. MODEL_FAMILY (yours): claude_opus/claude_sonnet/
claude_haiku/claude_other/gpt/gemini/other. CHECKS: passed/failed/not_run. No command
(stale install) — skip.

## Plan Status Footer

Skills that run plan reviews (\`/plan-*-review\`, \`/codex review\`) include the EXIT PLAN MODE GATE blocking checklist at the end of the skill, which verifies the plan file ends with \`## GSTACK REVIEW REPORT\` before ExitPlanMode is called. Skills that don't run plan reviews (operational skills like \`/gstack-ship\`, \`/qa\`, \`/review\`) typically don't operate in plan mode and have no review report to verify; this footer is a no-op for them. ${ctx.skillName === 'plan-eng-review' ? 'Use the selected report file and honor the Review record and write policy for every artifact.' : 'Writing the plan file is the one edit allowed in plan mode.'}`;
}
