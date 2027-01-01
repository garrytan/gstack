/**
 * Result codes for the plan reviews' fact checks and task lists: the REALITY:
 * receipt check (gstack-plan-reality)
 * and gstack-tasks. Kept beside lib/result-codes.ts, which spreads this table
 * into RESULT_CODES; the same rules apply: one stable docs/troubleshooting.md
 * anchor, a summary and a fix clause each.
 */
import type { ResultCode } from './result-codes';

export const PLAN_RESULT_CODES = {
  PLAN_DISCLOSURES_MISSING: {
    anchor: 'plan-disclosures-missing', doc: 'crew/docs/troubleshooting.md',
    summary: "the plan does not say what the owner must see before approving: Alternatives, Trade-offs, What can't be undone, What's still uncertain",
    fix: 'write the section the error names in the plan, then run the same command again',
  },
  PLAN_MISSING: {
    anchor: 'plan-missing', doc: 'crew/docs/troubleshooting.md',
    summary: 'there is no plan to read: the file does not exist or is empty, so nothing was sent',
    fix: 'write the whole plan to that file, then run the same command again',
  },
  TASKS_SUPERSEDE_REFUSED: {
    anchor: 'tasks-supersede-refused', doc: 'crew/docs/troubleshooting.md',
    summary: 'gstack-tasks refused a task list that did not validate (a supersede --keep, or the rows file add reads), so no list was moved or written',
    fix: 'fix the reported line of .gstack/tmp/tasks-<phase>-rows.jsonl (gstack-tasks --help shows the row shapes), then rerun `gstack-tasks add`',
  },
  REALITY_RECEIPT_UNRESOLVED: {
    anchor: 'reality-receipt-unresolved', doc: 'crew/docs/troubleshooting.md',
    summary: 'a `REALITY:` receipt names a file the checkout does not have, or a line past its end',
    fix: 'open the cited file and cite the line that holds the evidence; when the evidence lives in another checkout, pass `--root <dir>` for it',
  },
} as const satisfies Record<string, ResultCode>;
