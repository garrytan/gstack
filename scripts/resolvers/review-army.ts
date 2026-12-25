/**
 * The Red Team half of /review: one reader looks at the whole change for harm that can't be undone. /review runs it with the
 * outside voice (outside-voice-steps.ts) on such a change, and runs either one when the person asks.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { CC_BACKGROUND_DEFAULT_SINCE, FOREGROUND_IF_AVAILABLE, BACKGROUND_RECOVERY } from './constants';
import { DEFENSIVE_REVIEW_FRAMING, FIXTURE_SUMMARY_MODE } from './defensive-review';
import { CONCRETE_HARM_BAR } from '../../lib/review-bar';

const DIFF_BASE = 'DIFF_BASE=$(git merge-base origin/<base> HEAD 2>/dev/null || git merge-base <base> HEAD)';

function redTeamPrompt(ctx: TemplateContext): string {
  // Gemini CLI refuses $(...) in a command, and its /review prints DIFF_BASE instead.
  return ctx.host === 'gemini' ? RED_TEAM_TEXT.replaceAll(`${DIFF_BASE} && `, '').replaceAll('"$DIFF_BASE"', '<DIFF_BASE>') : RED_TEAM_TEXT;
}

const RED_TEAM_TEXT = `Begin the prompt with:
"${DEFENSIVE_REVIEW_FRAMING}"
Then add: "${FIXTURE_SUMMARY_MODE}"

Then: "You are an independent cross-cutting defensive code reviewer. No specialist or checklist read this change before you, so read all of it yourself. Other readers of this pass reported: {merged findings summary}. Read the checklist at {cross-cutting checklist path}, list changed files with \`${DIFF_BASE} && git diff --name-status "$DIFF_BASE"\`, read them as that fixture handling says, and look for concrete defects.
Output findings as JSON objects (the checklist's schema), or \`NO FINDINGS\` alone, the expected result when nothing is wrong. ${CONCRETE_HARM_BAR} Focus on cross-cutting
concerns, integration boundary issues, harm that can't be undone, and failure modes that tests
don't cover."`;

const dispatchNote = (ctx: TemplateContext) => ctx.host === 'codex' ? `via ${CODEX_SUBAGENT_DISPATCH}` : `through the Agent tool (\`subagent_type: "general-purpose"\`; pass ${FOREGROUND_IF_AVAILABLE}, since subagents run in the background by default from ${CC_BACKGROUND_DEFAULT_SINCE}; ${BACKGROUND_RECOVERY})`;

function generateRedTeam(ctx: TemplateContext): string {
  return `## Step 4: Cross-cutting review

One subagent reads the whole diff (from pass 2 on, the fix range) for harm the tests would miss.
Launch it ${dispatchNote(ctx)}.
Its prompt is the text below, with the checklist path \`${ctx.paths.skillRoot}/review/specialists/cross-cutting.md\`.
With no earlier findings, write \`none\` for the findings summary.

${redTeamPrompt(ctx)}

- \`NO FINDINGS\` is a complete, clean result.
- A timeout does not prove the subagent stopped. Wait, or check its status; if you cannot confirm it stopped, stop without editing.
- A failed, stopped or unusable reply leaves the review incomplete, never clean, and no other reviewer stands in for it. Run it again
  only once you have fixed what stopped it; otherwise stop and ask, naming the blocked reviewer and the repair it needs.
- Edit nothing until every reader you started has returned.`;
}

const FINDINGS_MERGE = `### Step 4.6: Collect and merge findings

1. **Parse.** Each JSON line is one finding tagged \`"specialist":"cross-cutting"\`; skip invalid lines. Keep the count it returned for \`specialists\` in the review-log row.
2. **Read the code behind each finding** before it counts. Drop or downgrade it, and say so, when it names no call site
   or input that reaches it, assumes a rule the repository documents otherwise, prefers another design with no failing
   case, or is only naming and style. ${CONCRETE_HARM_BAR}
3. **Severity.** A finding that is both CRITICAL and \`"advisory":true\` is a defect: drop \`advisory\`, keep CRITICAL. Never lower
   a severity to fit the advisory flag. Show confidence 5-6 with "Medium confidence, verify this is actually an issue" and leave 1-4 out of the main list.
4. **Merge** two reports of one defect (same \`fingerprint\`, else \`path:line:category\`) and keep both sources. Never merge a defect with advice.

\`quality_score\` is \`max(0, 10 - (critical * 2 + informational * 0.5))\` over merged non-advisory findings. \`specialists\` is
\`{"cross-cutting":{"dispatched":true,"findings":N,"critical":N,"informational":N}}\`, or \`{}\` when it did not run.`;

export function generateReviewArmy(ctx: TemplateContext): string {
  return [generateRedTeam(ctx), FINDINGS_MERGE].join('\n\n---\n\n');
}
