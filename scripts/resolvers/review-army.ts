/**
 * Red Team resolver: the native half of a code review. /ship runs it with the outside voice (outside-voice-steps.ts) on a
 * change that can't be undone, and nothing else. /review does the same, and also runs either one when the person asks.
 *
 * gstack-review-dispatch cuts its briefs out of the generated ship/sections/review-army.md by exact sentence (lib/review-brief.ts), so the
 * prompt lives in one section at the end of that file.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { CC_BACKGROUND_DEFAULT_SINCE, FOREGROUND_IF_AVAILABLE, BACKGROUND_RECOVERY } from './constants';
import { DEFENSIVE_REVIEW_FRAMING, fixtureSummaryMode } from './defensive-review';
import { CONCRETE_HARM_BAR } from '../../lib/review-scope';
import { PROMPTS } from '../../lib/ship-parts';

/**
 * The diff command every dispatched reviewer runs. In /ship the parent writes the
 * base sha into the prompt (the merge base on pass 1, RANGE_BASE from pass 2 on):
 * a reviewer is its own process and never sees the parent's shell variables, so a
 * `$RANGE_BASE` reference there would silently fall back to the whole branch.
 */
function diffBase(ctx: TemplateContext): string {
  return ctx.skillName === 'ship'
    ? 'DIFF_BASE=<diff-base>'
    : 'DIFF_BASE=$(git merge-base origin/<base> HEAD 2>/dev/null || git merge-base <base> HEAD)';
}

/** The Red Team's framing, fixture handling and prompt. /review sends them; in /ship gstack-review-dispatch renders them into the brief. */
function redTeamPrompt(ctx: TemplateContext): string {
  const text = redTeamText(ctx);
  // Gemini CLI refuses $(...) in a command, and its /review prints DIFF_BASE instead.
  return ctx.host === 'gemini' && ctx.skillName === 'review' ? text.replaceAll(`${diffBase(ctx)} && `, '').replaceAll('"$DIFF_BASE"', '<DIFF_BASE>') : text;
}

function redTeamText(ctx: TemplateContext): string {
  const isShip = ctx.skillName === 'ship';
  return `Begin the prompt with:
"${DEFENSIVE_REVIEW_FRAMING}"
${isShip ? 'and replace its full-diff command with:' : 'Then add:'} "${fixtureSummaryMode(isShip)}"${isShip ? '\n\nPrompt, after the framing and fixture handling above:' : '\n\nThen:'} "You are an independent cross-cutting defensive code reviewer. No specialist or checklist read this change before you, so read all of it yourself. Other readers of this pass reported: {merged findings summary}. Read the checklist at ${isShip ? '{red-team checklist path}' : '{cross-cutting checklist path}'}, list changed files with \`${diffBase(ctx)} && git diff --name-status "$DIFF_BASE"${ctx.skillName === 'ship' ? '<list-exclude>' : ''}\`, read them as that fixture handling says, and look for concrete defects.
Output findings as JSON objects (the checklist's schema), or \`NO FINDINGS\` alone, the expected result when nothing is wrong. ${CONCRETE_HARM_BAR} Focus on cross-cutting
concerns, integration boundary issues, harm that can't be undone, and failure modes that tests
don't cover."`;
}

const dispatchNote = (ctx: TemplateContext) => ctx.host === 'codex' ? `via ${CODEX_SUBAGENT_DISPATCH}` : `through the Agent tool (\`subagent_type: "general-purpose"\`; pass ${FOREGROUND_IF_AVAILABLE}, since subagents run in the background by default from ${CC_BACKGROUND_DEFAULT_SINCE}; ${BACKGROUND_RECOVERY})`;

function generateRedTeam(ctx: TemplateContext): string {
  const isShip = ctx.skillName === 'ship';
  return `## Step ${isShip ? '9.1: Red Team' : '4: Cross-cutting review'}${isShip ? ' (on \`DISPATCH: red-team\`)' : ''}

One subagent reads the whole diff (from pass 2 on, the fix range) for harm the tests would miss.
${isShip ? `**Start the outside voice at the same time.** When it is planned too, Read \`sections/adversarial.md\` now, start it in the background,
then launch this one without waiting for its answer. Neither waits for CI. If one fails, still collect the other.
` : ''}Launch it ${dispatchNote(ctx)}.
${isShip ? `Its prompt is the brief file on its \`READER:\` line, unchanged. That brief also lists every finding still
open, whoever raised it, and the reply answers each one.` : `Its prompt is the text below, with the checklist path \`${ctx.paths.skillRoot}/review/specialists/cross-cutting.md\`.
With no earlier findings, write \`none\` for the findings summary.

${redTeamPrompt(ctx)}`}

- \`NO FINDINGS\` is a complete, clean result.
- A timeout does not prove the subagent stopped. Wait, or check its status; if you cannot confirm it stopped, stop without editing.
- A failed, stopped or unusable reply leaves the review incomplete, never clean, and no other reviewer stands in for it. Run it again
  only once you have fixed what stopped it; otherwise stop and ask, naming the blocked reviewer and the repair it needs.
- Edit nothing until ${isShip ? 'both reviewers have returned and the outside voice\'s record is saved (Step 11)' : 'every reader you started has returned'}.`;
}

function generateFindingsMerge(ctx: TemplateContext): string {
  const isShip = ctx.skillName === 'ship';
  return `### Step ${isShip ? '9.2' : '4.6'}: Collect and merge findings

1. **Parse.** Each JSON line is one finding tagged \`"specialist":"${isShip ? 'red-team' : 'cross-cutting'}"\`; skip invalid lines. Keep the count it returned for \`specialists\` in the review-log row.
2. **Read the code behind each finding** before it counts. Drop or downgrade it, and say so, when it names no call site
   or input that reaches it, assumes a rule the repository documents otherwise, prefers another design with no failing
   case, or is only naming and style. ${CONCRETE_HARM_BAR}
3. **Severity.** A finding that is both CRITICAL and \`"advisory":true\` is a defect: drop \`advisory\`, keep CRITICAL. Never lower
   a severity to fit the advisory flag. Show confidence 5-6 with "Medium confidence, verify this is actually an issue" and leave 1-4 out of the main list.
4. **Merge** two reports of one defect (same \`fingerprint\`, else \`path:line:category\`) and keep both sources. Never merge a defect with advice.

\`quality_score\` is \`max(0, 10 - (critical * 2 + informational * 0.5))\` over merged non-advisory findings. \`specialists\` is
\`{"${isShip ? 'red-team' : 'cross-cutting'}":{"dispatched":true,"findings":N,"critical":N,"informational":N}}\`, or \`{}\` when it did not run.`;
}

export function generateReviewArmy(ctx: TemplateContext): string {
  return [generateRedTeam(ctx), generateFindingsMerge(ctx)].join('\n\n---\n\n');
}

/** {{REVIEWER_PROMPTS}}: the end of ship/sections/review-army.md. */
export function generateReviewerPrompts(ctx: TemplateContext): string {
  return `${PROMPTS}

\`gstack-review-dispatch\` renders the Red Team's brief from the text here. Never paste or edit it.

${redTeamPrompt(ctx)}`;
}
