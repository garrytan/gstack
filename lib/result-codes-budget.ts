/**
 * Result codes for the /ship token budget (bin/gstack-ship-budget, the
 * reservation check in `gstack-review-log --start`) and the fresh-context
 * handoff (lib/ship-handoff.ts). Kept beside lib/result-codes.ts, which spreads
 * this table into RESULT_CODES; the same rules apply: one stable
 * docs/troubleshooting.md anchor, a summary and a fix clause each. The flow is
 * documented in docs/ship-budget.md.
 */
import type { ResultCode } from './result-codes';

export const BUDGET_RESULT_CODES = {
  BUDGET_CAP_REACHED: {
    anchor: 'budget-cap-reached', doc: 'crew/docs/troubleshooting.md',
    summary: 'the next step or dispatch would push used + open reservations + its projection + the tail and stop reserve past the explicit admission cap, so it did not start',
    fix: 'the run stopped status=incomplete with a resumable record under an explicit --token-cap; resume with the printed RECOVER line (gstack-ship-budget resume --record <record> --token-cap <n|none>)',
  },
  BUDGET_READING_MISSING: {
    anchor: 'budget-reading-missing', doc: 'crew/docs/troubleshooting.md',
    summary: 'the Capy meter needs a fresh counter reading and none was passed',
    fix: 'read cost.tokens from tools.thread.get({ thread_id: "<your own jam id>" }) (your own jam, its subagents included; a subagent that can read only the root thread starts with --subagent --reading-from this --meter-scope tree) inside the execute program that runs the command and pass it with --reading <n> (ship/sections/budget-handoff.md has the recipe)',
  },
  METER_SCOPE_PARENT: {
    anchor: 'meter-scope-parent', doc: 'crew/docs/troubleshooting.md',
    summary: 'a subagent asked for a self-scoped run while its reading comes from "this", the root thread\'s counter, which also holds every sibling lane',
    fix: 'start with --meter-scope tree (every cost line then prints METER: tree (root counter, upper bound)); exact per-run cost comes from a root replay thread',
  },
  BUDGET_READING_REJECTED: {
    anchor: 'budget-reading-rejected', doc: 'crew/docs/troubleshooting.md',
    summary: 'the reading does not fit the run\'s meter contract: it is lower than the last reading of the same epoch, it was passed to a meter that reads its own source, or --prior-reading is above --reading',
    fix: 'pass the counter the run started with (the BUDGET line names meter, unit and epoch); a successor thread\'s counter starts a new epoch through gstack-ship-budget resume --meter-source <its jam id> --reading <n> --credits <c>, a different meter through resume --meter <m>',
  },
  BUDGET_METER_UNAVAILABLE: {
    anchor: 'budget-meter-unavailable', doc: 'crew/docs/troubleshooting.md',
    summary: 'a cap is set and no meter is readable: no --reading, no bound Claude Code session and no --meter estimate',
    fix: 'pass --reading <n> on Capy, --session <id> or --nonce <value> on Claude Code, or --meter estimate to accept the conservative estimate (printed meter=estimate)',
  },
  BUDGET_LEDGER_INVALID: {
    anchor: 'budget-ledger-invalid', doc: 'crew/docs/troubleshooting.md',
    summary: 'the budget ledger or the record\'s gstack-budget block is missing, unparseable, or from another schema version',
    fix: 'restore it from the Drive checkpoint (gstack-ship-budget resume --run <id>) or rebuild it from the record with resume --record <path> --rebuild-from-record --reading <n> (plus --credits <c> when the run metered credits); open reservations are then charged as unknown',
  },
  BUDGET_CHECK_SKIPPED: {
    anchor: 'budget-check-skipped', doc: 'crew/docs/troubleshooting.md',
    summary: 'a dispatch under a cap started without an unspent reservation id from gstack-ship-budget check, or reused or mismatched one',
    fix: 'run gstack-ship-budget check --run <id> --step <s> --next dispatch:<roles> before the dispatch and pass its RESERVATION id once; a reservation is never created after the fact, so an unreserved dispatch ends the run status=incomplete for the owner to accept',
  },
  HANDOFF_PIN_MOVED: {
    anchor: 'handoff-pin-moved', doc: 'crew/docs/troubleshooting.md',
    summary: 'the handoff brief no longer matches the tree it was written for: HEAD, the merge base, the working tree or the brief\'s own hash moved',
    fix: 'the child returns status=refused; the parent regenerates the handoff at the current tree (gstack-ship-budget handoff ...) or stops; main moving alone never refuses',
  },
} as const satisfies Record<string, ResultCode>;
