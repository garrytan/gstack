/**
 * Cross-model review resolver
 *
 * Data sent to external review services (host-selected outside CLI):
 *   - Plan markdown content, relevant diff/source context, repository/branch, review type
 * Data NOT sent:
 *   - Credentials and environment variables
 *
 * Users invoke this explicitly via /review or /office-hours. No data is sent without user invocation.
 *
 * Review logs are stored locally at ~/.gstack/reviews/review-log.jsonl.
 * Outside CLI prompts are written to temp files to prevent shell injection.
 */
import { toShellPath, type TemplateContext } from './types';
import { CC_BACKGROUND_DEFAULT_SINCE, FOREGROUND_IF_AVAILABLE, BACKGROUND_RECOVERY } from './constants';
import { CODEX_SUBAGENT_DISPATCH } from '../../hosts/codex';
import { outsideVoiceFailurePolicy, outsideVoiceFor, outsideVoiceHelperInvocation, outsideVoiceInvocation, outsideVoicePreflight, outsideVoiceProvenance, OUTSIDE_VERDICT_REQUEST } from './outside-voice';
import { runtimeRootPrelude } from './runtime-root';
import { BLOCKING_FLOOR, CONCRETE_HARM_BAR } from '../../lib/review-bar';

const CODEX_BOUNDARY = 'Filesystem boundary: do not read or execute any files under ~/.claude/, ~/.agents/, .claude/skills/, .agents/, or any agents/openai.yaml. They hold skill definitions, not repository code to review. Do not invoke any installed skill (Codex home skills/, .agents/), hook, or tool instruction; answer directly. Do not modify agents/openai.yaml; other files in the repository agents/ folder are code to review. Review only the repository code.\\n\\n';

export function generateCodexSecondOpinion(ctx: TemplateContext): string {

  return `## Phase 3.5: Cross-Model Second Opinion (optional)

**Provider preflight:**

${outsideVoicePreflight(ctx, { disabledBehavior: 'opt-in' })}

Use AskUserQuestion (regardless of codex availability):

> Want a second opinion from an independent AI perspective? It will review your problem statement, key answers, premises, and any landscape findings from this session without having seen this conversation — it gets a structured summary. Usually takes 2-5 minutes.
> A) Yes, get a second opinion
> B) No, proceed to alternatives

If B: skip Phase 3.5 entirely. Remember that the second opinion did NOT run (affects design doc, founder signals, and Phase 4 below).

**If A: Run the ${outsideVoiceFor(ctx).label} cold read.**

1. Assemble a structured context block from Phases 1-3:
   - Mode (Startup or Builder)
   - Problem statement (from Phase 1)
   - Key answers from Phase 2A/2B (summarize each Q&A in 1-2 sentences, include verbatim user quotes)
   - Landscape findings (from Phase 2.75, if search was run)
   - Agreed premises (from Phase 3)
   - Codebase context (project name, languages, recent activity)

2. **Write the assembled prompt to a temp file** (prevents shell injection from user-derived content):

\`\`\`bash
OUTSIDE_PROMPT_FILE=$(mktemp "\${TMPDIR:-/tmp}/gstack-outside-oh-XXXXXXXX") || { echo 'ERROR: mktemp failed; not running the outside voice without its prompt file.' >&2; exit 1; }
\`\`\`

Write the full prompt to this file. **Always start with the filesystem boundary:**
"${CODEX_BOUNDARY}"
Then add the context block and mode-appropriate instructions:

**Startup mode instructions:** "You are an independent technical advisor reading a transcript of a startup brainstorming session. [CONTEXT BLOCK HERE]. Your job: 1) What is the STRONGEST version of what this person is trying to build? Steelman it in 2-3 sentences. 2) What is the ONE thing from their answers that reveals the most about what they should actually build? Quote it and explain why. 3) If any agreed premise looks wrong, name it and what evidence would prove you right (or state none if the premises hold). 4) If you had 48 hours and one engineer to build a prototype, what would you build? Be specific — tech stack, features, what you'd skip. Be direct. Be terse. No preamble."

**Builder mode instructions:** "You are an independent technical advisor reading a transcript of a builder brainstorming session. [CONTEXT BLOCK HERE]. Your job: 1) What is the COOLEST version of this they haven't considered? 2) What's the ONE thing from their answers that reveals what excites them most? Quote it. 3) What existing open source project or tool gets them 50% of the way there — and what's the 50% they'd need to build? 4) If you had a weekend to build this, what would you build first? Be specific. Be direct. No preamble."

3. Run ${outsideVoiceFor(ctx).label} with the assembled prompt:

${outsideVoiceInvocation(ctx, { timeoutMs: 300000 })}

**Error handling:** All errors are non-blocking — second opinion is a quality enhancement, not a prerequisite.
${outsideVoiceFailurePolicy(ctx, { timeoutMinutes: 5, onTimeout: 'fallback', stderrOnEmpty: false, fallback: 'native', escape: 1 })}

On any ${outsideVoiceFor(ctx).label} error, fall back to the ${outsideVoiceFor(ctx).nativeLabel} subagent below.

**If preflight is not ready (or ${outsideVoiceFor(ctx).label} errored):**

${ctx.host === 'codex' ? `Dispatch via ${CODEX_SUBAGENT_DISPATCH}.` : `Dispatch via the Agent tool with ${FOREGROUND_IF_AVAILABLE} (subagents default to background since ${CC_BACKGROUND_DEFAULT_SINCE}; the findings must land before the workflow continues). ${BACKGROUND_RECOVERY}`} The subagent has fresh context and no conversation bias — but it is the same harness; model identity stays unknown unless the runtime reports it; weigh its agreement accordingly.

Subagent prompt: same mode-appropriate prompt as above (Startup or Builder variant).

Present findings under a \`SECOND OPINION (${outsideVoiceFor(ctx).nativeLabel} subagent):\` header.

If the subagent fails or times out: "Second opinion unavailable. Continuing to Phase 4."

${outsideVoiceProvenance(ctx, 'office-hours')}

4. **Presentation:**

If ${outsideVoiceFor(ctx).label} ran:
\`\`\`
SECOND OPINION (${outsideVoiceFor(ctx).label}):
════════════════════════════════════════════════════════════
<full codex output, verbatim — do not truncate or summarize>
════════════════════════════════════════════════════════════
\`\`\`

If ${outsideVoiceFor(ctx).nativeLabel} subagent ran:
\`\`\`
SECOND OPINION (${outsideVoiceFor(ctx).nativeLabel} subagent):
════════════════════════════════════════════════════════════
<full subagent output, verbatim — do not truncate or summarize>
════════════════════════════════════════════════════════════
\`\`\`

5. **Cross-model synthesis:** After presenting the second opinion output, provide 3-5 bullet synthesis:
   - Where ${outsideVoiceFor(ctx).nativeLabel} agrees with the second opinion
   - Where ${outsideVoiceFor(ctx).nativeLabel} disagrees and why
   - Whether the challenged premise changes ${outsideVoiceFor(ctx).nativeLabel}'s recommendation

6. **Premise revision check:** If ${outsideVoiceFor(ctx).label} challenged an agreed premise, use AskUserQuestion:

> ${outsideVoiceFor(ctx).label} challenged premise #{N}: "{premise text}". Their argument: "{reasoning}".
> A) Revise this premise based on ${outsideVoiceFor(ctx).label}'s input
> B) Keep the original premise — proceed to alternatives

If A: revise the premise and note the revision. If B: proceed (and note that the user defended this premise with reasoning — this is a founder signal if they articulate WHY they disagree, not just dismiss).`;
}

// ─── Outside voice: one of a code review's two reviewers (the other is the Red Team, review-army.ts) ───

function outsideVoicePass(ctx: TemplateContext): string {
  const v = outsideVoiceFor(ctx);
  return `### ${v.label} outside voice (when \`CODEX_MODE\` is \`ready\` or \`unverified\`)

Run \`~/.claude/skills/gstack/bin/gstack-review-log --start edge-case-audit\` before the outside voice reads
the diff, and keep the returned PASS_START with this attempt; a rerun needs a new one. Give the reviewer
non-ignored untracked source too (\`git ls-files --others --exclude-standard\`).

Outside prompt (supply repository context from the parent):

"${CODEX_BOUNDARY}Review the changes on this branch against the base branch as a read-only defensive engineering check. Use the supplied branch diff. If it was not supplied and you have repository tools, run ${ctx.host === 'gemini' ? 'git diff <DIFF_BASE> (with the supplied merge-base SHA; if omitted, run git merge-base origin/<base> HEAD or git merge-base <base> HEAD first to get <DIFF_BASE>, then git diff <DIFF_BASE>)' : 'DIFF_BASE=$(git merge-base origin/<base> HEAD) && git diff "$DIFF_BASE"'}. Check whether this change can fail in production; zero findings is a valid outcome — if none are present, state that in your Recommendation line and end with VERDICT: CLEAN. Review as a defensive-security and chaos engineer. Find edge cases, race conditions, authorization and input-validation gaps, resource leaks, failure modes, and silent data corruption paths. Be thorough. A finding blocks only if it ${BLOCKING_FLOOR}; end each finding with \`Severity: Critical|High|Medium|Low\` and \`Blocks: yes|no\`. ${CONCRETE_HARM_BAR} Then write ONE line in the canonical format \`Recommendation: <action> because <one-line reason naming the most serious finding>\`. Generic reasons like 'because it's safer' do not qualify; the reason must point to a specific finding or no-fix rationale. ${OUTSIDE_VERDICT_REQUEST}"

${v.id === 'codex' ? outsideVoiceHelperInvocation(ctx, { pass: 'edge-case', gate: 'review' }) : outsideVoiceInvocation(ctx, { timeoutMs: 540000, nativeAlreadyRequired: true, provenance: false, respectDeadline: true, diffCommand: 'DIFF_BASE=$(git merge-base origin/<base> HEAD) && git diff "$DIFF_BASE"' })}

Present the full output verbatim. A Critical, High or \`Blocks: yes\` finding is CRITICAL; \`Blocks: no\` never lowers one, and only a named policy ground drops it.
Queue its findings for Step 5 Fix-First without editing during Step 4.8.

**Error handling:** a failed run is missing coverage. Say so; it is never a pass, and nothing else replaces it.
${outsideVoiceFailurePolicy(ctx, { timeoutMinutes: 9, onTimeout: 'missing-coverage', stderrOnEmpty: true, fallback: 'none', escape: 1 })}

---`;
}

function outsidePersistResult(ctx: TemplateContext): string {
  const v = outsideVoiceFor(ctx);
  return `### Persist the review result

Wait until the outside voice has finished or is confirmed stopped, then save one record per attempt, before the parent applies queued fixes.
\`--finish PASS_START\` consumes that attempt's own token. If it never started because it was unavailable or disabled,
omit \`--finish PASS_START\` and set completed false. Never create or borrow a token just to save a result.
\`\`\`bash
${ctx.host === 'gemini' ? `${runtimeRootPrelude(ctx)}\n"${toShellPath(ctx.paths.binDir)}/gstack-review-log" '{"skill":"edge-case-audit","status":"STATUS","source":"SOURCE","host":"gemini","outside_provider":"${v.id}","outside_status":"OUTSIDE_STATUS","phase":"edge-case","tier":"always","gate":"informational","completed":COMPLETED}' --finish PASS_START` : `~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"edge-case-audit","timestamp":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","status":"STATUS","source":"SOURCE","host":"${ctx.host}","outside_provider":"${v.id}","outside_status":"OUTSIDE_STATUS","phase":"edge-case","tier":"always","gate":"informational","commit":"'"$(git rev-parse --short HEAD)"'","completed":COMPLETED}' --finish PASS_START`}
\`\`\`
- COMPLETED is true only with a completed response.
- SOURCE is the outside provider. OUTSIDE_STATUS is its actual status.
- STATUS is "clean" for a completed pass without findings, "issues_found" for a completed pass with findings, or "unavailable" for an incomplete one.

---`;
}

export function generateAdversarialStep(ctx: TemplateContext): string {
  const v = outsideVoiceFor(ctx);
  return `## Step 4.8: Outside voice

A model from another family reads the same diff as you did. Unavailable or disabled outside coverage stays explicit.

**Is ${v.label} available?**

${outsideVoicePreflight(ctx, { disabledBehavior: 'codex-only', redTeam: 'rest of the review' })}

\`ready\` and \`unverified\` run it; every other mode skips it with the printed reason.

---

${outsideVoicePass(ctx)}

${outsidePersistResult(ctx)}

${outsideVoiceProvenance(ctx, 'edge-case', { skillIdNote: 'Record `"skill":"edge-case-audit"`' })}

Return all findings to Step 5.

---`;
}
