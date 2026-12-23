/**
 * Red Team resolver: the native half of a code review. /ship and /review run two reviewers, the Red Team and the outside voice
 * (outside-voice-steps.ts), and nothing else: no checklist pass, specialist, edge-case audit or second native reader.
 *
 * gstack-review-dispatch cuts its briefs out of the generated ship/sections/review-army.md by exact sentence (lib/review-brief.ts), so the
 * prompts live in one section at the end of that file. The specialist prompts there serve only a review that started before this change.
 */
import type { TemplateContext } from './types';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { CC_BACKGROUND_DEFAULT_SINCE, FOREGROUND_IF_AVAILABLE, BACKGROUND_RECOVERY } from './constants';
import { DEFENSIVE_REVIEW_FRAMING, fixtureSummaryMode } from './defensive-review';
import { CONCRETE_HARM_BAR } from '../../lib/review-scope';
import { PROMPTS } from '../../lib/ship-parts';

const LIGHT_RELIABILITY_SPECIALIST_BLOCK = [
  '',
  '',
  'Light reliability specialist prompt (used automatically when `DISPATCH` carries `brief=light-reliability`: `REVIEW_CLASS: code`, `depth=light` not raised to `standard`, zero risk signals or classifier errors, not `class=gate`, no forced Security, and no targeted classes):',
  '"You are a specialist reliability and correctness reviewer. Read the checklist at {checklist path}, then run',
  '`DIFF_BASE=<diff-base> && git diff "$DIFF_BASE" <exclude>` to get the diff. Apply the checklist against the diff, focusing on correctness, edge cases, data integrity, failure modes, and regression-test coverage.',
  '',
  '`NO FINDINGS` alone is the expected, complete result for a clean diff; never invent an item. Otherwise output one JSON object per finding per line, 400 words at most:',
  '{\\"severity\\":\\"CRITICAL|INFORMATIONAL\\",\\"confidence\\":N,\\"path\\":\\"file\\",\\"line\\":N,\\"category\\":\\"category\\",\\"summary\\":\\"description\\",\\"fix\\":\\"recommended fix\\",\\"fingerprint\\":\\"path:line:category\\",\\"specialist\\":\\"name\\"}',
  '',
  'Required fields: severity, confidence, path, category, summary, specialist.',
  'Optional: line, fix, fingerprint, evidence, test_stub, advisory, evidence_paths, helper_target, cause.',
  'CRITICAL ALWAYS hard-blocks for credible catastrophic or one-way harm (data corruption/loss, security/privacy/authority breach, broken tests/install/invariants, or a production break); bounded reversible non-security behavior bugs ship with known issues and recorded follow-up, and optional/informational notes stay INFORMATIONAL (note-only; severity labels alone never veto release).',
  CONCRETE_HARM_BAR,
  'A defect the diff causes but that shows elsewhere (a caller broken by a changed signature, a consumer of a removed export) keeps the victim as `path` and names the changed line in `cause`: {\\"cause\\":{\\"path\\":\\"file\\",\\"line\\":N}}. Without it the finding reads as pre-existing code.',
  '',
  'Leave extraction advice to the core shared-code check; report real defects in duplicated code independently, keep advisory metadata on structural advice, and never call a demonstrated defect advisory because a shared helper could fix it.',
  '',
  'If you can write a test that would catch this issue, include it in the `test_stub` field.',
  'Use the detected test framework ({TEST_FW}). Write a minimal skeleton — describe/it/test',
  'blocks with clear intent. Skip test_stub for architectural or design-only findings.',
  '',
  'Output nothing else: no preamble, no summary or commentary.',
  '',
  'Stack context: {STACK}',
  `Past learnings: {learnings or 'none'}"`,
].join('\n');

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
  return `${isShip ? '4. **Defensive framing (Security specialist and the Red Team below only).** ' : ''}Begin the prompt with:
"${DEFENSIVE_REVIEW_FRAMING}"
${isShip ? 'and replace its full-diff command with:' : 'Then add:'} "${fixtureSummaryMode(isShip)}"${isShip ? `
Every other specialist reads the full diff with fixtures.

Prompt, after the defensive framing and fixture handling from item 4 of the specialist dispatch:` : '\n\nThen:'} "You are an independent cross-cutting defensive code reviewer. No specialist or checklist read this change before you, so read all of it yourself. Other readers of this pass reported: {merged findings summary}. Read the checklist at ${isShip ? '{red-team checklist path}' : '{cross-cutting checklist path}'}, list changed files with \`${diffBase(ctx)} && git diff --name-status "$DIFF_BASE"${ctx.skillName === 'ship' ? '<list-exclude>' : ''}\`, read them as that fixture handling says, and look for concrete defects.
Output findings as JSON objects (the checklist's schema), or \`NO FINDINGS\` alone, the expected result when nothing is wrong. ${CONCRETE_HARM_BAR} Focus on cross-cutting
concerns, integration boundary issues, harm that can't be undone, and failure modes that tests
don't cover."`;
}

/** Everything gstack-review-dispatch cuts a brief from. The Red Team text is live; the two specialist prompts let a review that started earlier finish. */
function keptPrompts(ctx: TemplateContext): string {
  return `${PROMPTS}

\`gstack-review-dispatch\` renders the Red Team's brief from the first text here. The specialist prompts after it
serve only a review that started before those reviewers were removed. Never dispatch a specialist, and never paste or edit these.

${redTeamPrompt(ctx)}

"You are a specialist code reviewer. Read the checklist at {checklist path}, then run
\`${diffBase(ctx)} && git diff "$DIFF_BASE"${ctx.skillName === 'ship' ? ' <exclude>' : ''}\` to get the ${ctx.skillName === 'ship' ? 'diff (`<diff-base>`: write the sha in before dispatch, the merge base on pass 1 and `RANGE_BASE` from pass 2 on; never a shell variable; `<exclude>`: everything after `<diff-base>` on this reviewer\'s `DIFF_CMD:` line, verbatim; empty on `DIFF_EXCLUDE: none`)' : 'full diff'}. Apply the checklist against the diff.

\`NO FINDINGS\` alone is the expected, complete result for a clean diff; never invent an item. Otherwise output one JSON object per finding per line, 400 words at most:
{\\"severity\\":\\"CRITICAL|INFORMATIONAL\\",\\"confidence\\":N,\\"path\\":\\"file\\",\\"line\\":N,\\"category\\":\\"category\\",\\"summary\\":\\"description\\",\\"fix\\":\\"recommended fix\\",\\"fingerprint\\":\\"path:line:category\\",\\"specialist\\":\\"name\\"}

Required fields: severity, confidence, path, category, summary, specialist.
Optional: line, fix, fingerprint, evidence, test_stub, advisory, evidence_paths, helper_target, cause.
CRITICAL means a test that would fail, a production break, or a security or data-loss defect; everything else is INFORMATIONAL.
${CONCRETE_HARM_BAR}
A defect the diff causes but that shows elsewhere (a caller broken by a changed signature, a consumer of a removed export) keeps the victim as \`path\` and names the changed line in \`cause\`: {\\"cause\\":{\\"path\\":\\"file\\",\\"line\\":N}}. Without it the finding reads as pre-existing code.

Leave extraction advice to the core shared-code check; report real defects in duplicated code independently, keep advisory metadata on structural advice, and never call a demonstrated defect advisory because a shared helper could fix it.

If you can write a test that would catch this issue, include it in the \`test_stub\` field.
Use the detected test framework ({TEST_FW}). Write a minimal skeleton — describe/it/test
blocks with clear intent. Skip test_stub for architectural or design-only findings.

Output nothing else: no preamble, no summary or commentary.

Stack context: {STACK}
Past learnings: {learnings or 'none'}"${LIGHT_RELIABILITY_SPECIALIST_BLOCK}

**Subagent configuration:** as the Red Team's.`;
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
- Edit nothing until ${isShip ? 'both reviewers have returned and the outside voice\'s record is saved (Step 11)' : 'both reviewers have returned'}.`;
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
  return keptPrompts(ctx);
}
