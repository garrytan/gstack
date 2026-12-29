/**
 * Plan gates: approval check and exit-plan-mode gate.
 *
 * Moved from scripts/resolvers/review.ts.
 */
import { type TemplateContext } from './types';

/** Approval readiness precedes output; the exit gate only verifies the saved result. */
export function generatePlanReviewApprovalCheck(ctx: TemplateContext): string {
  if (ctx.skillName === 'plan-ceo-review') return `## Approval readiness

Check the decision ledger before Required Outputs. For each approved remedy:
1. Cite its actual answer, exact prior approval or preamble-authorized per-issue
   auto-decision. Setup, mode and navigation are not remedy approvals; an approach
   approves only its explicit commitments and their directly required tests.
2. Confirm that the plan applies only that answer's scope. Independent remedies
   and additional verification choices need their own rows and answers.
3. Keep declined, deferred and unanswered changes out of accepted work. An approved
   delivery-scope deferral is settled. Deferring a needed policy or remedy decision
   leaves that choice unresolved; show it in the final report.

If a draft lacks approval, mark it pending and use 0D; repeat this check after
its answer. No report or completion log is needed to run this check.

At the end of the six-column decision ledger, record \`Approval readiness: PASS\`
with the checked row IDs and their actual answer or approval references. Save or
present the updated plan under Step 0's storage policy, then continue to Required
Outputs. A substantive change invalidates this result; navigation alone does not.`;
  return `## Approval readiness

Run this check before Required Outputs and after any substantive late change.
It checks decisions only; no completion report or log is required yet.

Approvals: each issue's remedy needs its own AskUserQuestion call and answer.
   Never group distinct issues. Setup, mode, approach and navigation are not approval.
   Honor prior exact decisions and preamble-authorized per-issue auto-decisions;
   record why. Deferrals remain unresolved.
   If missing, reset drafts to pending, ask and wait. After the answer, apply only
   its accepted scope and repeat this check before writing completion outputs.

Record that readiness passed with the current decision record. A substantive
change invalidates that result; navigation alone does not. Then continue to
Required Outputs, preserving unresolved decisions in the report.`;
}

export function generateExitPlanModeGate(ctx: TemplateContext): string {
  if (ctx.skillName === 'plan-ceo-review') return `## EXIT PLAN MODE GATE (BLOCKING)

Read-only verification: apply **Artifact outcomes**. Missing plan/report saves
and failed permitted 0H metrics block completion. Best-effort history does not;
show unsaved fields and errors.

Verify \`Approval readiness: PASS\` against current row IDs and answer references.
If stale because a choice changed, stop and return to 0D for that choice only;
then repeat readiness, affected outputs, report Read-back, Review Log and
dashboard before returning here.

Verify all five checks:
1. Read the plan file after your most recent write.
2. Its LAST \`## \` heading is exactly \`## GSTACK REVIEW REPORT\`.
3. The report contains the Runs / Status / Findings table and VERDICT, with
   OUTSIDE COVERAGE / CROSS-MODEL when applicable.
4. Its final non-whitespace line is the exact unbolded \`NO UNRESOLVED DECISIONS\`,
   or the last bullet under \`**UNRESOLVED DECISIONS:**\`. A bolded sentinel,
   missing status or any trailing prose fails this check.
5. For permitted history, confirm \`gstack-review-log\` was attempted and
   \`gstack-review-read\` ran. For forbidden history, confirm no write was attempted.
   Show unsaved fields and any errors as not persisted. Never invent dashboard
   results when its read fails.

Failed checks use **Gate outcome: Blocked**. Chat or body prose cannot replace
the verified terminal report. Do not call ExitPlanMode until all checks pass.`;
  // The design review reconciles issue decisions before summaries and logging.
  // Writing a report or choosing the review's approach cannot supply approval.
  const approvals = ctx.skillName === 'plan-design-review' ? `0. Approvals: each issue's remedy needs its own AskUserQuestion call and answer.
   Never group distinct issues. DESIGN.md tokens and navigation are not approval.
   Honor prior exact decisions and preamble-authorized per-issue auto-decisions;
   record why. Deferrals remain unresolved.
   If missing, reset drafts to pending, ask and wait. After answers or resets,
   refresh the plan and report, pass the Read-back gate, then update the review
   log and rerun this gate.

` : '';
  return `## EXIT PLAN MODE GATE (BLOCKING)

Before calling ExitPlanMode, run this self-check. If any item fails, do the
missing work — do NOT call ExitPlanMode:

${approvals}1. Read the plan file with the Read tool (after your most recent write to it).
2. Confirm the LAST \`## \` heading in the file is \`## GSTACK REVIEW REPORT\`.
   In-body prose that mentions "outside voice", "codex findings", or similar
   does NOT count — only the structured \`## GSTACK REVIEW REPORT\` section
   satisfies this check.
3. Confirm the report has a Runs / Status / Findings table and a VERDICT line
   (OUTSIDE COVERAGE / CROSS-MODEL included when applicable).
4. Confirm the report's FINAL non-whitespace line is the unresolved-decisions
   status: the exact unbolded \`NO UNRESOLVED DECISIONS\`, or a bullet of a final
   \`**UNRESOLVED DECISIONS:**\` block. BLOCKING, no "if applicable" escape — a
   bolded sentinel, any trailing report field or prose, or a missing
   status each FAILS the gate.
5. If a plan file is in context for this skill invocation: confirm
   \`gstack-review-log\` was called and \`gstack-review-read\` was run at least
   once. If no plan file is in context (e.g. a diff review with no plan),
   this check short-circuits — checks 1-4 already
   short-circuit when no plan file exists.

Failing this gate and calling ExitPlanMode anyway is a contract violation —
the user sees a plan whose review report is missing or stale. Review prose in
the plan body is not the report: the report is a separate, structured,
table-bearing section that must be the file's terminal heading.`;
}
