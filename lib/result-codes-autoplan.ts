/**
 * Result codes for the /autoplan publication guard line (GUARD_ENFORCED, printed by
 * gstack-skill-start; lib/autoplan-guard-status.ts), the CEO-only driver run (`gstack-autoplan next --ceo-only`,
 * lib/autoplan-ceo-only.ts) and its shadow-mode reader (`gstack-autoplan shadow`,
 * lib/autoplan-shadow-reader.ts), the gate's choice id and choice pages (lib/choice-page.ts), and the writer check `gstack-artifact validate` runs on a run.json
 * (lib/autoplan-writer-check.ts). Kept beside lib/result-codes.ts, which spreads
 * this table into RESULT_CODES; the same rules apply: one stable
 * docs/troubleshooting.md anchor, a summary and a fix clause each. The run is
 * documented in docs/unattended.md#ceo-only-runs.
 */
import type { ResultCode } from './result-codes';

export const AUTOPLAN_RESULT_CODES = {
  CHOICE_ID_MISMATCH: {
    anchor: 'choice-id-mismatch', doc: 'crew/docs/troubleshooting.md',
    summary: 'the reply starts with the choice id of a different ask, so it was not applied to this one',
    fix: 'answer with the line copied from this ask\'s page or brief (it starts with this ask\'s choice id), or send that reply to the ask whose id it names',
  },
  CHOICE_PAGE_LEAK: {
    anchor: 'choice-page-leak', doc: 'crew/docs/troubleshooting.md',
    summary: 'a blind choice page shows a name it must hide (an option\'s source or label, or a listed leak term), so it was not written',
    fix: 'remove the name from the spec\'s titles, context and option bodies, or drop --blind for a labelled page',
  },
  ARTIFACT_NOT_AUTOPLAN_RUN: {
    anchor: 'artifact-not-autoplan-run', doc: 'crew/docs/troubleshooting.md',
    summary: 'run.json lacks what gstack-autoplan writes on every run (its host, plan_input and the other run-state fields) or has no attempts.jsonl journal',
    fix: 'drive the run with gstack-autoplan next/submit/answer/export; a run.json written by hand or by a script is not evidence of a review',
  },
  ARTIFACT_JOURNAL_MISMATCH: {
    anchor: 'artifact-journal-mismatch', doc: 'crew/docs/troubleshooting.md',
    summary: 'attempts.jsonl, a bound review output or the run’s checkpoint disagrees with run.json',
    fix: 'treat the run as edited after the fact; restore it from a checkpoint (gstack-autoplan resume --from) or rerun it with gstack-autoplan',
  },
  GUARD_ENFORCED: {
    anchor: 'guard-enforced', doc: 'crew/docs/troubleshooting.md',
    summary: 'Claude Code runs the autoplan publication hook, so a phase Read or reviewer dispatch is denied until the previous phase report is published',
    fix: 'publish each phase report as visible message text, not reasoning, in a message whose only tool call is `true autoplan-published <phase>`',
  },
  CEO_ONLY_CONFLICT: {
    anchor: 'ceo-only-conflict', doc: 'crew/docs/troubleshooting.md',
    summary: '--ceo-only was combined with a flag that adds a phase (--ui, --developer-tool, --agent-primary), or a plan\'s scope marker names it',
    fix: 'drop the conflicting flag, or run without --ceo-only for the full review; --ceo-only goes on the command line of the first next only, never in a gstack-autoplan-scope marker',
  },
  CEO_ONLY_AFTER_INIT: {
    anchor: 'ceo-only-after-init', doc: 'crew/docs/troubleshooting.md',
    summary: 'next --ceo-only named a run directory that already holds a full review run',
    fix: 'a run keeps the mode it started with: pass --ceo-only on the first next with a new --out directory',
  },
  CEO_ONLY_NO_GATE: {
    anchor: 'ceo-only-no-gate', doc: 'crew/docs/troubleshooting.md',
    summary: 'answer, recommend, revise and approvals import need a gate or an approvable run, and a CEO-only run has neither: it ends status=reviewed and is never approved',
    fix: 'read <run dir>/ceo-review.md; to get a gate and an approval, start a full review with gstack-autoplan next --out <new dir> --plan <file> (no --ceo-only)',
  },
  SHADOW_BEFORE_ANSWER: {
    anchor: 'shadow-before-answer', doc: 'crew/docs/troubleshooting.md',
    summary: 'gstack-autoplan shadow skipped a gate revision whose plan approval is unanswered or answered c (interrogate): the export pairs predictions with answers, so it waits for the owner',
    fix: 'answer the gate (gstack-autoplan answer --gate-rev <n> ...), then run gstack-autoplan shadow again; answered revisions of the same run still export',
  },
  // GST-1243: the public copy of an autoplan run never carries the owner's own words.
  ARTIFACT_OWNER_WORDS: {
    anchor: 'artifact-owner-words', doc: 'crew/docs/troubleshooting.md',
    summary: 'a public copy of an autoplan run still quotes the owner\'s own words: a relayed gate reply, carried words or a human\'s deferral reason the private run recorded',
    fix: 'export with `gstack-autoplan export --out <run> --public <dir>`, which drops those fields and redacts quotes of them in prose; a quote inside a code span or fence in the plan is never rewritten, so edit the plan, revise, and export again',
  },
  CROSSFIRE_FLAG_INVALID: {
    anchor: 'crossfire-flag-invalid', doc: 'crew/docs/troubleshooting.md',
    summary: 'an invalid or unknown flag or value was passed to gstack-autoplan (--ambition, --crossfire, --seat, or an unrecognized option)',
    fix: 'pass --ambition narrow|standard|ambitious, --crossfire auto|1|2|3|off, --seat seat-0|seat-1|seat-2 (or native|outside), and run gstack-autoplan --help to see supported flags',
  },
  CROSSFIRE_COVERAGE_DEGRADED: {
    anchor: 'crossfire-coverage-degraded', doc: 'crew/docs/troubleshooting.md',
    summary: 'fewer distinct model families completed the Adaptive Crossfire panel than planned (for example an unavailable reviewer, offline mode, or a 2-family roster on a 3-seat high-risk change)',
    fix: 'inspect CROSSFIRE_COVERAGE and configure another model family or rerun the missing seat, or explicitly acknowledge the reduced coverage at the approval gate',
  },
  PRIOR_ART_CHECK_FAILED: {
    anchor: 'prior-art-check-failed', doc: 'crew/docs/troubleshooting.md',
    summary: 'a Deep-tier plan failed Phase 0.25 prior-art verification or Q4 decision-attribution checks',
    fix: 'fix the flagged rows in "## Prior art & build-vs-reuse" (inside "## Implementation plan") and verify with `gstack-autoplan prior-art check --plan <file>` before rerunning',
  },
  AUTOPLAN_INTERNAL: {
    anchor: 'autoplan-internal', doc: 'crew/docs/troubleshooting.md',
    summary: 'gstack-autoplan encountered an unexpected internal error during command execution',
    fix: 'inspect the printed error detail and attempts.jsonl, resume from the last checkpoint if needed, and report the minimal repro',
  },
} as const satisfies Record<string, ResultCode>;
