# /gstack-ship token budget and fresh-context handoffs

`/gstack-ship --token-cap 25M` (or `GSTACK_SHIP_TOKEN_CAP=25M`) bounds what one /gstack-ship run spends, and
long runs hand their heavy segments to fresh-context children. The helper is
`bin/gstack-ship-budget`; the skill's procedure is `ship/sections/budget-handoff.md`.
There is one default cap: an observe-mode run that meters its own counter (the thread's own jam id, `--reading-from own`,
or one row of a root thread's `tasks` with `--reading-from task`, below) and names no cap gets 50M, the line where
/runaway-stopper stops a subagent, and prints `BUDGET_DEFAULT_CAP: 50M`; `--token-cap none` turns it off. A run that
reads a shared counter (`--reading-from this`, `--meter-scope tree`) gets no default. Without a cap, /gstack-ship meters usage when it can and prints it, and
nothing else changes. When briefing a crew lane, size one total upfront budget covering build,
review/verification, closeout, and restart rather than tiny fragmented sub-caps that trigger
mid-flight cost escalations.

## What the cap guarantees

It is an **admission cap**, not a hard ceiling. Before every step and every dispatch batch,
`check` admits the work only when

    used + open reservations + unknown charges + projection + tail reserve + stop overhead <= cap

Exactly at the cap is admitted; one token over is not. A parallel review batch is reserved as
one sum before any of it starts. Admitted work can still cost more than its projection, and
gstack cannot stop a host mid-turn from bash, so a run can finish above the cap by the
misprojection of work already admitted. The tail reserve (default 2M, `--reserve <n>`) keeps
room for the receipt steps, and the stop overhead (calibrated) keeps room to stop cleanly. Once
the run has measured a step, the tail reserve scales with its measured step cost (a `--reserve`
you set stays as given); the stop overhead never scales.

## Observe mode (ship/DRIVER.md)

`start --mode observe` turns the ledger into a record. No step or dispatch is admitted, reserved or
delegated, so a run spends no call on the meter: each program the driver runs ends with

    gstack-ship-budget note --run <id> --step <last step> [--label <what ran>] --reading <tokens> --credits <credits> \
      [--dispatched-at <tokens before the readers> --dispatched-credits <credits before> --readers <n>]

which prints `NOTE: <step>[:<label>] used=<n> credits=<c> [readers=<n> readers_tokens=<n> readers_credits=<c>] [calls=<n>]`
and the `BUDGET:` line. `calls=` is the calls since the previous note, counted from the call log
(below), so `BUDGET_TIMELINE:` shows where a run's calls went. The cap is the one stop on spend: a note (or a check) whose `used + unknown` is past
`--token-cap` prints the stop block and exits 3. The other stop is the clock ([The 100-minute stop](#the-100-minute-stop)). No review-log marker
is written, so `gstack-review-log --start` takes no `--reservation`, and `close` audits no
unreserved dispatch. `close` prints `BUDGET_TIMELINE:`, one entry per note. The admission mode
below is what `ship/SKILL.md` runs; it is unchanged.

A dotted `--step` such as `9.1` records under its parent step (`9`) with the sub-step as its label,
unless `--label` is given.

**Counting calls.** `gstack-ship-budget calls --events <file> [--since <iso>] [--until <iso>]` reads
the host's transcript items (a JSON array, or `{ "items": [...] }` as Capy's `tools.thread.get`
transcript returns; a leading `~` or `~/` in `<file>` means the home directory) and prints
`CALLS: total= decision= keepalive= idle_gaps_over_300s= max_gap_s= first= last= source=`. Every tool
item is one parent call; a `wait`, or a program that only reads status (plus at most one bash for its
note), is a keep-alive, and a gap over 300 s between calls outlives the prompt cache
(`lib/ship-calls.ts`).

A Capy /gstack-ship helper cannot read its own transcript, so it counts from the call log instead:
`gstack-ship-budget calls --run <id>|--record <path> [--log <file>] [--since <iso>] [--until <iso>]`. On Capy (`GSTACK_CAPY=1`, set by the
launch file) every gstack-ship-* bin and `gstack-review-dispatch` append one row to `<state root>/ship-calls.jsonl` when they exit (a bin another
one spawned writes none), so counting adds no call. The window is the run's start to its close, and the
line is `CALLS: source=log calls= phase= pass= section= other= keepalive_est= total_est= pass_overhead_s=
gaps_over_300s= max_gap_s= first= last=`, or `CALLS: unavailable source=log reason=no rows in the run window log=<file>`
when the window holds no row (the rotated `ship-calls.jsonl.1` is read too). Rows that run back to back are one call, and
a row longer than a program (a background lane or `finish`) ends where it starts; a pass loader
(`gstack-review-dispatch program`) opens a call that lasts its 200 s poll; a program's closing `note`
joins it. A call with the loader is a pass poll, one with a note a phase program, one with only
`gstack-ship-parts` a section read. Calls that run no gstack command (a `wait`, an edit) leave no row,
so `keepalive_est` fills the time between calls, outside a pass, at one keep-alive per 200 s plus the
median pass overhead: how far past 200 s a pass rerun starts, measured from 200 s poll reruns only (a pass call
that did not note, then a loader 200 s or more later) and never below 0
(`lib/ship-call-log.ts`). `total_est` is `calls + keepalive_est`; quick decision calls between logged ones
are not in it.

**Credits.** Every command that takes `--reading` also takes `--credits <cost.credits>` from the
same `thread.get`; when Capy reports only `cost.dollars`, the checked-in phase and pass programs pass
`cost.dollars` x 1,000 instead. Tokens count a cached read the same as a fresh one; credits are what the run
costs, including the full-context re-bill after a gap over five minutes (about 40x a cached call,
handoffs/GSTA-167/cache-probe.md). The first credits reading is the baseline; the `BUDGET:`,
`BUDGET_FINAL:` and record-block lines print `credits=<used>` once one exists, and a reading below
the last is refused like a token reading ([BUDGET_READING_REJECTED](../crew/docs/troubleshooting.md#budget-reading-rejected)).
A successor thread's readings open a new epoch for credits as well as tokens
([Successor handoff](#successor-handoff)).

### The 100-minute stop

ship/DRIVER.md stops a run past 100 minutes. Measured conductors ran past it in 10 of 12 runs while it was a
line of prose (handoffs/ship-conductor-cost-2026-11-16), so it is now code (`lib/ship-clock.ts`). The clock counts
active minutes, not wall time (GST-4109): any stretch longer than 5 minutes with no gstack call in the call log
(below) is the lane parked on CI, a reviewer it ended its turn on, or a Captain's ruling, so only its first 5 minutes
count. Only calls made in the run's own checkout count (a call whose working directory has that checkout as its git
toplevel; a nested checkout or submodule inside it is another checkout, GST-4132), so another lane on the same machine
never keeps it running. A run that keeps calling gstack, such as a pass or phase loop that never settles, never parks, so it still
stops at 100 minutes. With no call log (off Capy) the clock is wall time. In observe mode the first `note`, or
`gstack-ship-phase run --record`, past 100 active minutes from the ledger's start prints

    STOP: past 100 minutes (<m> active min since <start>, <p> min parked) head=<sha12> rounds=<n> calls=<n> next=<next act> state=<ledger dir>/stop.json
    RECOVER: hand <stop.json> to the next session; it runs gstack-ship-budget resume --record <rec> (the clock restarts), then reruns the phase that stopped
    GSTACK_RESULT: skill=ship status=incomplete run=<ledger dir>

and exits 3. `stop.json` holds the wall, active and parked minutes, the head, the review passes noted so far (`rounds`: Step 9 notes that dispatched
readers), the next act (the last line under the record's Next steps heading) and the run's calls, so the stop is a
clean handoff. Until `resume` the ledger stays stopped: every `note` and every `gstack-ship-phase run --record`
prints the stop again and runs nothing. `resume` prints `CLOCK: restarted at <iso>` and the next 100 minutes count
from there. Admission mode (`ship/SKILL.md`) has no clock.

### The phase runner

`gstack-ship-phase run --dir <run dir> --phase <n> [--record <rec>] [--wait-s 200] -- '<command>'...` runs one
driver phase's commands in order, each in the background with its output in `<run dir>/phases/<n>/<k>.log`, and
prints only result lines (`CODE: …` lines and `gstack-<bin>: …` refusals): `RAN: <k>/<N> exit=<c>` per command,
then `PHASE: <n> done`. A command still running after `--wait-s` keeps running; the run prints `WAITING:` and
`NEXT: rerun`, and the same command resumes the wait. A failed command prints `STOP:` (exit 3); after the fix, the
same command starts at it, because the journal (`phases/<n>/journal.json`) keeps each finished command by the
sha256 of its text. A command a restart killed runs again. Outside Phase 2 a changed list stops a replaced command that still runs, then reruns from its first changed command.

#### Recovering Phase 2 before review

The journal tracks work, not clearance. Keep the same run, checkout, ledger and
invocation record. A time stop still requires the [documented resume](#the-100-minute-stop);
if already resumed, do not restart the clock or the budget. A stopped run does
not reconcile commands until admitted.

1. Check the open run ID, bound budget ledger, branch, original preflight,
   exact command list, journal, logs and exit files. Require one proven owner
   and no other writer. Preserve the failed pregate and logs before retrying.
   On `WAITING` use the identical list. An exit of 3 is a failure, not a retry:
   the first call that consumes it stops. If a replacement arrives first,
   Phase 2 refuses to terminate the pending command and reports any completed
   failure before replacing it. Retries keep failed entries in `failures` and
   use distinct log paths. Never edit the journal or signal a recorded PID.
2. `--tests-only` neither fetches nor integrates. If current-base integration
   is mandatory, first confirm **no review has started**, no prior pass, no
   active reader, a clean repaired head descended from the original, no
   unfinished Git operation and no open carry route. Fetch the authorized
   base and pin its exact commit. Recheck the PR, diff, scope, distribution,
   `gstack-ship-policy show-effective --base <base>` and `check-history --plan merge`.
   Stop on uncertainty, `stamp-at-merge`, prohibited integration, changed scope
   or unmet requirements. Keep stricter history rules even under `squash-ok`.
3. Where native repair is permitted, merge the fetched target into the feature
   branch with `git merge --no-ff --no-edit <target-sha>`. Stop on conflict.
   Confirm the actual parents are the repaired head and target, in that order,
   the branch diff is unchanged and the tree is clean. Recheck policy and all
   affected obligations, including distribution and test selection. A simulated
   merge is not integration. Steps 1–3 remain historical; do not reopen full
   preflight, reset review counts or assume a new approval.
4. Keep the budget start unchanged. Replace the failed test command with
   `gstack-ship-preflight --tests-only --base <base>` plus every required lane
   and the applicable timeouts. Pin the command to the actual head and base
   (for example, prepend checks of both full object IDs joined with `&&`).
   Phase 2 stops instead of replaying Step 5 if its pregate binding is missing
   or stale. Independently verify the exact fetched target, ancestry, HEAD,
   tree and policy again after the run. Require `gstack-pregate verify`, every
   registered check and remote obligation, and `gstack-evidence check` with
   each expected `--label` and `--expect-cmd`. Inspect actual counts and pins:
   a tree-only pass does not establish the required head or base.

If tests require isolation, verify it for every test process and descendant
before starting. Pregate runs **before** the explicit lanes. Wrapping `--lane`
commands does not cover the selected runner or tests invoked by regeneration
or guards. Isolating only the program loader does not isolate subsequent
shells. Use an already isolated host covering all required processes or stop.
Do not alter logging, nesting markers, policy or coverage to make a run fit.

On Capy one call runs a whole phase: `gstack-ship-phase program` prints the checked-in program
`lib/capy-ship-phase.js`, loaded like the review pass program. It reads this jam's counter into
`$GSTACK_SHIP_READING` and `$GSTACK_SHIP_CREDITS` for the commands, runs `gstack-ship-phase run`, then either the
review pass program (`input.pass`) or the closing `note` with a fresh reading, then the next phase's section parts.

**Waits priced by length.** A warm keep-alive at a conductor's average 231k-token context costs about $0.05 and a
cold re-cache about $1.16, so they break even at about 80 minutes of waiting (estimated). Keep the 200 s keep-alive
for expected waits under about 80 minutes; end the turn on one wait for longer ones (full CI, a long preflight);
never poll every 10 to 15 minutes, which pays a full re-cache each time.

**calls= in the receipt.** `gstack-ship-receipt write --budget-record <rec>` (or `--calls <n>`) puts the run's
calls, start to write, in the receipt; `SHIP_RECEIPT:` prints `calls=<n>`. The count is the call log's
(`total_est` over the run): calls that ran a gstack command plus the keep-alive estimate, so quick calls that run
no gstack command are not in it. Receipts written before it have no `calls` and still validate, print and carry.

## Quickstart

**Capy.** Read your own jam's counter inside the execute program that runs the command, never as a
call of its own:

```js
const n = (await tools.thread.get({ thread_id: "<your own jam id>" })).cost.tokens;
```

then pass it to

```bash
gstack-ship-budget start --record <record> --token-cap 25M --reading <n>
gstack-ship-budget check --run <id> --step 6 --next 7 --reading <n> [--prior-reading <n from your previous call>]
```

`--prior-reading` must come from the call just before this one; a prior older than the run's last
reading spans several calls, so it is ignored (`CALL_UNKNOWN:`, `call=unknown`). Two readings in
one program measure nothing: Capy books a call after its program ends.

A jam's own counter includes its own subagents, outside voices too (measured 2026-10-30: +10.92M
across a six-reader dispatch with two ~0.35M parent calls between). `"this"` is the root thread,
whose counter also holds every sibling tree. /gstack-ship runs in the thread that owns the pull request, never in a subagent,
so on Capy it reads that thread's own jam id: a crew thread is a root thread, and its counter holds its reviewers. A
reading taken inside a subagent is different, because a subagent cannot read its own jam id. When its brief names its title
(`GSTACK_SHIP_TASK_TITLE=<title>`), it reads `cost` from its own row of the root thread's `tasks` (the row whose `title` matches; its subtree, exact)
and starts with `--reading-from task`; every later reading in the run comes from that same row, and the title carries a
nonce so a rerun at the same head can't match a finished row. Otherwise it
reads `"this"` and starts with `--subagent --reading-from this --meter-scope tree` (`GSTACK_SHIP_SUBAGENT=1` in its
brief stands in for `--subagent` only; `--reading-from this` is still required): the run is tree-scoped, and every BUDGET, NOTE, BUDGET_FINAL
and BUDGET_TIMELINE line it prints is followed by `METER: tree (root counter, upper bound)`. A
subagent that asks for `--meter-scope self` while reading `"this"` is refused
(`METER_SCOPE_PARENT`). A `--token-cap` on a tree-scoped run stops on that upper bound, so sibling
lanes count against it. Exact per-run cost comes from a root replay thread: a root thread that runs
only that /gstack-ship, whose `"this"` is its own counter. A root thread's own jam id is its `"this"`. A Capy handoff child cannot read its own jam id, so it
verifies with no reading and prints `METER: parent`; the parent's handoff and reconcile readings,
taken on its own counter (which holds the child), measure it.

**Claude Code.** `gstack-ship-budget start --record <record> --token-cap 25M --session <id>`. Without the
session id, `start --meter claude` prints a nonce: echo it once, then rerun with `--nonce <value>`.
The helper reads the session journal, its subagent journals and the journals of headless
children it launched; you never pass `--reading`.

**Anywhere else.** `--meter estimate` projects with the calibration and prints `meter=estimate`.
With a cap set and no readable meter, start refuses
([BUDGET_METER_UNAVAILABLE](../crew/docs/troubleshooting.md#budget-meter-unavailable)).

## The BUDGET line

    BUDGET: used=<n> reserved=<n> unknown=<n> admission_cap=<n|none> tail=<n> unit=<u> meter=<m> epoch=<n> call=<n|unknown> call_floor=<n> above_floor=<n|unknown> next=<id> projected=<n> calibration=step:<f|prior>,dispatch:<f|prior> verdict=continue|delegate|stop

| Field | Meaning |
|---|---|
| `used` | Metered usage since start (all epochs), or settled estimates under `meter=estimate` |
| `reserved` | Open reservations: admitted steps, started dispatches, and each open child's sub-cap counted as max(sub_cap, child_used), never both |
| `unknown` | Charges the meter cannot see (an external-CLI outside voice on Claude Code), counted at their reservation |
| `admission_cap` | The cap, or `none` |
| `tail` | Tail reserve (scaled by the step factor once measured) plus stop overhead, held back from every admission |
| `unit`, `meter`, `epoch` | The meter contract: `capy-tokens` (the agent's own jam counter, subagents included), `claude-usage-tokens` (journal usage), `estimate-tokens`; a meter change opens a new epoch |
| `call` | The per-call charge: two Capy readings in consecutive calls (a prior older than the run's last reading is ignored), or the last Claude Code call's usage |
| `call_floor`, `above_floor` | The host's per-call floor (see Delegation) and the charge above it, max(0, call − floor); the delegate rule compares `above_floor` |
| `next`, `projected` | What the check was for and its projection: the prior times the run's factor for that kind |
| `calibration` | The run's step and dispatch factors (see Calibration), or `prior` before the first measurement |
| `verdict` | `continue` (exit 0, prints `RESERVATION:` and the bare id as `RESERVATION_ID: <id>` under a cap), `delegate` (exit 0), `stop` (exit 3) |

Any exit other than 0 means the next step does not start. Exit 2 is a usage or validation
error on stderr with the code, the value and the repair. GSTACK_RESULT appears only on a stop,
an incomplete close and a child's return; /gstack-ship's real terminal line stays Step 22's.

## Dispatches

Under a cap, `gstack-review-log --start` refuses a dispatch without an unspent, one-shot
reservation ([BUDGET_CHECK_SKIPPED](../crew/docs/troubleshooting.md#budget-check-skipped)):

```bash
gstack-ship-budget check --run <id> --step 9 --next dispatch:specialist,red-team --reading <n>
gstack-review-log --start review --reservation <id>
```

Name one role per `DISPATCH:` line (six specialists are `specialist` six times): drift and the
measured means are per reader. A reader's prior is the calibrated per-dispatch constant. The run's dispatch factor scales that prior, but never above
the larger of the prior and the run's clean per-reader mean, and the price never drops below the
role's own measured mean. When the whole batch does not fit, `check` admits the largest prefix that does and
prints `ADMIT: k of n (remaining=<roles>)`: dispatch those k, then re-check the remaining roles
once they settle. A reader that `gstack-review-dispatch pass` slices into k slice readers
([review-policy.md](review-policy.md#review-ceiling)) is listed as `<role>*<k>` (k from 1 to 8,
for example `dispatch:specialist,adversarial-native*3`): each slice is priced and reserved as one
reader, and `ADMIT` never splits a slice set. Only a batch whose first reader does not fit stops, and `close` flags remaining
roles no later check requested (`DROPPED:`, status=incomplete until the owner accepts).
Roles are review-depth's: `specialist`, `red-team`, `adversarial-native`, `outside-voice`,
`fix-check`, plus `docs`, the Step 14.5 documentation audit, which takes no review-log start and
settles in its program like the others. `--finish <token>` is the pass's completion receipt: it settles that reservation and
every other dispatch reservation started in the same step, so reviewers admitted one at a time
do not stay reserved. The program that dispatches a batch measures it: it reads the counter right
before it starts the readers and again right after the last one settles, then runs `settle
--reservation <id> --dispatched-at <before> --reading <after> --readers <n>` (or names the batch in
a check with `--returned <id> --dispatched-at <before>`). The parent makes no model call inside that
program, so the pair holds only the readers. A check that moves to the next step settles every
dispatch a reviewer started in the step before. Only that pair is measured: `--finish`, a step
change, `--returned` or a settle without `--dispatched-at` (a later program), and a
`--dispatched-at` older than another command's reading, all settle without measuring, print
`UNMEASURED:` and leave the factor alone (their interval also holds the parent's own work).
`close` audits after the fact: each review-log row of the run with no reservation gets one
BUDGET_CHECK_SKIPPED line and the run ends status=incomplete for the owner to accept
(`close --approved-by <who> --words "<their words>"`); a reservation is never created after the fact.

## Delegation

The delegate rule measures context above the host's per-call floor: what one call costs in a
fresh session with the ship skill loaded, before any /gstack-ship work. The floor is `call_floor` per
unit in `lib/ship-budget-calibration.json` (150k on Capy, where a fresh thread's calls cost
150–230k; 40k on Claude Code; 0 for the estimate meter, whose charge is always unknown), or
`start --call-floor <n>`, which the ledger records and every child inherits. At start, 100k or
more above the floor delegates the whole /gstack-ship. Before Step 9 and before Step 12, 150k or more
above the floor (or an unknown charge) delegates the next segment (9–11.5, 12–22). The BUDGET
line prints `call`, `call_floor` and `above_floor`, so each verdict can be checked:

1. `gstack-ship-budget handoff --run <id> --from 12 --to 22 --base origin/<base> --reading <n>` writes a
   brief (mode 0600, under the run directory) with the pins (HEAD, merge base, working tree,
   reviewed tree), the record with its six headings and start tokens, the decisions in scope
   with the owner's words, the decision trail, the budget and the return contract. Its `READ:`
   lines are the child's whole reading list as line ranges: ship/SKILL.md's contract, the
   segment's own steps, the self-check and Important Rules (never the preamble or section
   index), and each segment section whole, so every reviewer brief is the section's own text.
   The return contract names `--to` as the
   segment's last step, so a 12-22 child returns `--to 22`. It reserves
   the child's sub-cap: min(cap − used − reserved − unknown − the calibrated tail reserve and stop
   overhead, the segment estimate), or `--sub-cap`. A child handing off reserves its whole
   remaining sub-cap instead (cap − used − reserved − unknown − its stop overhead).
2. The child is a Capy subagent on the shared machine, or on Claude Code
   `gstack-ship-budget launch --in <brief>`: a background `claude -p` (resolved through lib/claude-bin.ts)
   with explicit permission flags and the return file named, whose prompt opens with the typed
   `/gstack-ship --continue <brief>` (`/gstack-ship` under `skill_prefix: true`; see
   [unattended.md](unattended.md#starting-a-child-agent-type-the-skill-first)).
3. The child runs `verify-handoff` first; a moved pin refuses
   ([HANDOFF_PIN_MOVED](../crew/docs/troubleshooting.md#handoff-pin-moved)). It admits against its sub-cap
   with child_used = its own counter's reading − its reading at `verify-handoff` (a parent-metered
   Capy child takes no reading, never delegates on an unknown charge, and returns `METER: parent`,
   so `reconcile` charges the parent's counter delta since `handoff`) and is the only
   writer of the record; `reconcile` records the `BUDGET used=` its return prints as the
   handoff's child_used and settles its reservation (only `meter=estimate` adds it to the
   parent's used; the Capy and Claude Code meters already hold it, step 4). The
   context rule never stops a child. When it fires at one of the child's boundaries:
   - once the child has completed a step since `verify-handoff`, `verdict=delegate` hands its
     remaining steps (the next step through the end of its segment) to a fresh grandchild
     through these same four steps. The chain depth (1 for a child, 2 for a grandchild, at most
     3) is recorded in the brief, the handoff and the new ledger;
   - before its first completed step, at depth 3, or when the next step is past its segment,
     `verdict=continue` with one `CONTEXT_HIGH:` line (call, floor, threshold, depth, reason).

   The admission cap still stops a child (`reason=budget_exhausted`). It reconciles any
   grandchild, then ends with `return` (at most 40 lines). `return` reports `status=incomplete`
   while one of the child's own handoffs is unreconciled (`UNRECONCILED:`) or an ADMIT remainder
   was never re-checked (`DROPPED:`), so a delegated segment cannot drop readers or leave a
   grandchild writing after the parent moves on.
4. `gstack-ship-budget reconcile --run <id> --return <file> --reading <n>`; idempotent per handoff hash,
   so a duplicate return charges nothing twice. A refused, incomplete or interrupted child
   exits 3 and stops the run (`reason=child_<status>`): every check refuses until a regenerated
   child reconciles complete or `resume` runs; regenerate the handoff or stop. Up a chain each token is charged once: the Capy
   counter already includes the whole subtree, a session `launch` starts joins the Claude Code
   meter of every ancestor, and under `meter=estimate` a child's returned `used` carries its
   grandchild's.

`--delegate never` turns delegate into stop for a parent on a host without children; a child
continues with a `CONTEXT_HIGH:` note instead.

**Small runs keep their segment.** `check --runtime-lines <n>` (runtime_lines from
`gstack-review-plan --json`, which `gstack-ship-preflight` prints) continues at the Step 9 and
Step 12 boundaries, with a `SMALL_RUN:` line, when the diff is light (at most 50 runtime lines)
and the segment's calibrated calls at this run's per-call charge cost at most 12M. A child costs
a fixed 2–4.5M (gstack-evals #34: boot, install check, verify-handoff, section reads,
reconcile) and saves at most about 3/8 of each parent call, so a segment under 4.5M ÷ 0.375
cannot pay for one. Without the flag the rule above applies unchanged.

## Stop and resume

A stop prints

    STOP: reason=budget_exhausted spent=<n> reserved=<n> unknown=<n> admission_cap=<n> next=<id> projected=<n>
    RECOVER: /gstack-ship --resume <record> --token-cap <used + reserved + unknown + projected tail>
    GSTACK_RESULT: skill=ship status=incomplete run=<dir>

Before raising a cap, audit what spend bought against existing receipts, prior findings
(including triaged notes), CI status, and remaining commitments, and diagnose any defect or
waste first (deferring any fix that needs additional budget until authorized resume). Under a crew, routine in-scope engineering cap adjustments within crew share belong to
the Captain (and crew share gaps go to the workflow/org orchestrator)—never an owner picker.
Escalate to the owner only for an explicit owner-set cap or restriction, external spend, or
another owner-only hold (or when running without a Captain). Changing the cap through `resume --token-cap` always requires
`--approved-by <who> --words "<their words>"` naming the authorizing Captain or owner
(recorded in the ledger's audit trail; by policy lanes never self-approve and there is no
bypass—even if a legacy CLI stderr message still mentions only the owner, follow this crew
routing policy; clock restarts or handoffs without `--token-cap` keep the existing cap and
need no new approval):

```bash
gstack-ship-budget resume --record <record> --token-cap <n> --approved-by "<captain-or-owner>" --words "raise it to finish" --reading <n>
```

Every command takes `--run` or `--record`; runs are never found by branch or directory, and a
/gstack-ship without `--resume` or `--continue` always starts a new run. `start` on a record whose open
ledger has already gone past its start (a note, a check or a handoff), whose /gstack-ship passed preflight and
ended, or that started over 5 minutes ago mints a new run, marks the earlier ledger `superseded_by` it (so it
stops holding gstack upgrades and never writes the record or removes the marker again) and prints
`SUPERSEDED: run <id> …`, so an earlier /gstack-ship in the same thread never counts against this run's cap or
clock (GST-4109). While the checkout's /gstack-ship run record is that ledger's and still open (preflight bound the
ledger to its run id, or for an older ledger the record opened after it), `start` always re-attaches the run, however far it
got: a stricter `--token-cap` (lower, or a cap where the run had none) applies and prints `CAP: lowered …`, while a higher
cap or `none` prints `CAP: kept admission_cap=<n> …`, since only `resume --token-cap` with `--approved-by` and `--words` from the authorizing Captain or owner raises or removes
one (GST-4132). A start never lifts a stop: on a stopped ledger it
re-attaches, exits 3 and prints a `STOP:` line naming `resume`, which alone continues a stopped run (a cap raise with
`--approved-by` and `--words` from the authorizing Captain or owner). Every re-attach first checks the run's limits at this start's reading (an observe
run stops only at its next note): a run past its cap, or past 100 active minutes, records the stop, exits 3 and prints a
`RESUME:` line. A /gstack-ship that has ended is superseded untouched. In full:

| The checkout's run record | Ledger open, within its limits | Open, past a limit | Stopped | Closed |
|---|---|---|---|---|
| Open, and this ledger's | re-attach, exit 0 | record the stop, re-attach, exit 3 | re-attach, exit 3 | new run |
| Ended after the ledger started | supersede, exit 0 | supersede untouched, exit 0 | re-attach, exit 3 | new run |
| None, or another run's | a rerun within 5 minutes and before any progress re-attaches (exit 3 past a limit); otherwise supersede, exit 0 | the same | re-attach, exit 3 | new run |

`start` decides and writes while holding the earlier ledger's lock, so a `note --run <old>` racing it lands before the
supersede (which then points the record at the new run) or finds the old run superseded, and a second `start` racing it
re-reads the record and joins the run the first one opened; and it refuses `--ledger <path>`
when the path is the earlier ledger's file (by path, symlink or hard link), which a new run would overwrite.
Continue an earlier run with `resume --run <id>`, which clears `superseded_by` and marks the newest run that had
superseded it superseded in turn (`SUPERSEDED: run <id> superseded run <id>, and this resume …`), so that run stops
holding gstack upgrades; a closed one is left as it was (GST-4132). A `resume --meter capy` that moves a run onto the Capy counter needs `--reading`, the new
epoch's baseline, or it would count the thread's whole counter as the run's use. The ledger and record are
mirrored to a private Drive checkpoint (`GSTACK_SHIP_BUDGET_CHECKPOINT_DIR`, else the
project-user Drive folder on Capy) bound to the run id and their hashes, so after a machine
change `resume --run <id>` restores both. A corrupt ledger
([BUDGET_LEDGER_INVALID](../crew/docs/troubleshooting.md#budget-ledger-invalid)) is rebuilt from the
record's block with `--rebuild-from-record`; open reservations are then charged as unknown.

### A stopped run whose ledger is closed

A /gstack-ship run that stopped after its ledger closed (the run's last step closes it) can't be resumed:
`resume` refuses with `run <id> is closed`. To continue that run's remaining steps, open a new
observe ledger on the same record:

```bash
gstack-ship-budget start --record <record> --mode observe --reading <cost.tokens>
```

`start` reuses a record's ledger only while it is open and has not gone past its start, so on a closed one it mints a new run id
and ledger for the same record and prints its `BUDGET_RUN:` line. The new ledger meters from its own
first reading: spend under the closed ledger stays in that ledger and is not carried into the new
one, so add the two when you report what the run cost. On Capy, `--reading` is the thread's
`cost.tokens`; without a reading the start is unmetered.

### Successor handoff

When another thread takes over a /gstack-ship run (a successor handoff, routine under the 75%-of-hard-stop
rule), its `cost.tokens` and `cost.credits` are a different counter: they start near zero, or at an
unrelated cumulative value, so the run's last readings mean nothing to them. The successor resumes
the same run and names the thread its readings come from:

```bash
gstack-ship-budget resume --record <record> --meter-source <successor's jam id> --reading <its cost.tokens> --credits <its cost.credits>
```

A `--meter-source` that differs from the run's (`start --meter-source <jam id>` records one; a run
started without it has none, so any named source counts as a successor) closes the current epoch and
opens the next at the successor's readings:

    EPOCH: <n> meter=capy unit=capy-tokens carried_used=<tokens> carried_credits=<credits> source=<new> previous_source=<old|unrecorded>

Spend already metered carries, so `used`, `credits`, the observe hard stop and admission all count
every epoch; `epochs[]` in the ledger keeps each closed epoch's baseline, last reading, usage and
source. Spend between the previous thread's last reading and the handoff, and the successor's spend
before its first reading, is not metered. Both readings are required (`BUDGET_READING_MISSING`
otherwise). A handoff child still open is refused (`BUDGET_READING_REJECTED`): its spend lands on
the previous thread's counter, which the new epoch cannot see. Wait for the child's `RETURN:`, then
`reconcile --return <its return file>` with a reading of that counter (`tools.thread.get` on the
previous jam id), then resume. A reconcile without `--return` writes the child off as interrupted:
its later spend is never charged. A dispatch reservation still open or consumed is refused the same way: its readers
spend on the previous counter, so settle it with `settle --reservation <id> --dispatched-at <n> --reading <n>`
on that counter once they finish, then resume. `resume --rebuild-from-record` takes the same flags: with the ledger intact it opens the
epoch as above, and a rebuilt ledger starts at the successor's readings with the record's `used` and
`credits` carried. Within one epoch nothing changes: a reading below the last is still refused
([BUDGET_READING_REJECTED](../crew/docs/troubleshooting.md#budget-reading-rejected)), and the same thread resumes
without `--meter-source` (or with the source the run recorded).

## Calibration

`lib/ship-budget-calibration.json` holds per-meter constants (per call, per dispatch, stop
overhead, calls and dispatches per step) fitted from metered runs: each constant is the
largest observation times 1.5, rounded up to 10,000 tokens. The leave-one-out test
(test/ship-budget-calibration.test.ts) covers the per-call constant only, the one observed
across three runs; per-dispatch has two observations and stop overhead one. Only the Capy
meter has observations; the Claude Code and estimate units are seeded from it until a
Claude-metered /gstack-ship completes. Each unit's `call_floor` is calibrated separately, with its
evidence in `call_floor_why`; a floor is the largest 10,000 multiple at or below its smallest
observed fresh call.

These constants are the prior. A dispatch is measured from its dispatch program's
`--dispatched-at` reading to the reading it was settled with in that program (dispatches with one
pair split it per reader, `--readers` or one per role). A step is
measured at the next step change, from its check's reading minus the dispatches reserved inside
it, so the parent's interleaved calls stay in the step; a step holding an unmeasured dispatch is
not measured. Each measurement prints

    DRIFT: id=<reservation> kind=step|dispatch next=<id> projected=<n> actual=<n> ratio=<actual/projected>

and each reservation that cannot be measured prints
`UNMEASURED: id=<reservation> kind=step|dispatch next=<id> reason=settled_without_reading|no_dispatch_reading|reading_between|dispatch_unmeasured`.

From then on the run projects steps and dispatches with its own factor: the largest
actual/prior ratio among its last three measurements of that kind, times 1.5. The step factor
also scales the default tail reserve. Dispatches keep the prior until the first
dispatch is measured, so under a tight cap admit one reviewer first and let it calibrate the rest.
On the Capy meter a step's prior is its calibrated call count (`step_calls`) times the run's own
median per-call charge over its last five measured calls (each `--reading` minus a fresh
`--prior-reading`), once three are measured, unscaled (`calibration=…,call:<median>`); until then
it uses the calibrated `per_call`. A step prior never carries a dispatch: each audit or reviewer
batch is reserved by its own check, and a child's segment estimate counts them through
`segment_dispatches`.
`close` prints `BUDGET_DRIFT:` with the run's projected and actual totals per kind. The estimate
meter has no readings, so it always projects at the prior.

## Token cap and USD spend cap

A lane's `--spend-cap` (USD) bounds paid gates and evals through lib/spend-ledger.ts; `--token-cap`
bounds the /gstack-ship run's model tokens through its own ledger. They are independent: set both
when a lane runs paid gates inside /gstack-ship, and neither converts into the other.

## Claiming savings

Savings count completed ships only. Preregister the comparison with `/eval-plan` (arms, bars,
stop rules) before claiming a saving from the cap or from delegation.

## Result codes

[BUDGET_CAP_REACHED](../crew/docs/troubleshooting.md#budget-cap-reached) ·
[BUDGET_READING_MISSING](../crew/docs/troubleshooting.md#budget-reading-missing) ·
[METER_SCOPE_PARENT](../crew/docs/troubleshooting.md#meter-scope-parent) ·
[BUDGET_READING_REJECTED](../crew/docs/troubleshooting.md#budget-reading-rejected) ·
[BUDGET_METER_UNAVAILABLE](../crew/docs/troubleshooting.md#budget-meter-unavailable) ·
[BUDGET_LEDGER_INVALID](../crew/docs/troubleshooting.md#budget-ledger-invalid) ·
[BUDGET_CHECK_SKIPPED](../crew/docs/troubleshooting.md#budget-check-skipped) ·
[HANDOFF_PIN_MOVED](../crew/docs/troubleshooting.md#handoff-pin-moved)
