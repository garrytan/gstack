# Crew, pregate, ship-queue, and field-wave troubleshooting

Lookup table for crew orchestration, Captain briefs, approval records, token
budgets, unattended artifacts, queue-aware shipping, merge trains, ship
receipts, pre-gate checks, eval plans, vendored-file checks, and field-wave
result codes.

> **Looking for setup, doctor, browser, Windows, or everyday skill help?** See
> [docs/troubleshooting.md](../../docs/troubleshooting.md).

## Capy: approvals, Captain briefs and PR screenshots

These come from the commands gstack's Capy adaptations add: `gstack-approvals` (the
per-thread approval record), `gstack-owner-brief render --captain` (the plan ask in
the before/after shape) and `gstack-pr-shots` (before/after images for a PR body).
The guide is `capy/skill/gstack/captain.md`.

<a id="approval-record-invalid"></a>
### `gstack-approvals: ... (APPROVAL_RECORD_INVALID)`

**Meaning.** A row is missing a required field (`--ask`, `--words`, `--scope`,
`--by`), holds a value outside its enum (`--outcome approved|rejected|pending|standing`,
a `--date` that is not a real `YYYY-MM-DD` day) or exceeds a length cap (ask, scope and
pending 300 characters, words 2,000). Exit 2. Nothing was written.
`rule` and `lane-exception` refuse with this code too: a `--head` that is not
a commit in the repository, a reason that is missing or holds a newline or
control character, a `--by` naming gstack (a crew named `GStack <Name>`, such as
`GStack Minder`, is not gstack and may record), `lane-exception` or `rule
--not-security` while this checkout holds an open /gstack-ship run (`rule`
without `--owner-ref` during an open run refuses with
[`APPROVAL_RULING_RUN_OPEN`](#approval-ruling-run-open) instead), and for
`lane-exception` a `--files` list that is empty or holds whitespace. `add` refuses a `ruled_note` or
`test_lane_exception` scope ([ruled notes](../../docs/ship-policy.md#ruled-notes),
[test-lane exceptions](../../docs/ship-policy.md#test-lane-exceptions)).
`rule` refuses an `--owner-ref` that is not
`<thread code>:<message id or timestamp>`, where the thread code looks like
`GSTA-36` (an uppercase letter, then uppercase letters or digits, a dash and a
number from 1), and an `--owner-ref` given without `--words` (for `rule`, also
without `--by`). Each of these checks prints its own line, and the shape
refusal never repeats the rejected ref.

**Fix.** Rerun the same command with the flag the line names, inside its caps
(`gstack-approvals --help` lists each command's flags). A test-lane exception
and `rule --not-security` must be recorded after the checkout's /gstack-ship
run has ended (`finished` or `abandoned`); for a ruling while a run is open,
relay it with `--owner-ref` ([ruled notes](../../docs/ship-policy.md#ruled-notes)).

<a id="approval-ruling-run-open"></a>
### `gstack-approvals rule: ... (APPROVAL_RULING_RUN_OPEN)`

**Meaning.** This checkout holds an open /gstack-ship run record (state `open`, `stopped`,
`legacy` or `unreadable` in `git rev-parse --git-path gstack-ship-run`;
[what ends a run](../../docs/ship-policy.md#what-ends-a-run)), and `rule` was given no
`--owner-ref`. A run's own runner never rules on the findings it is stopped on. Exit 2.
Nothing was written.

**Fix.** Relay the ruling with `--owner-ref`: `gstack-approvals rule --finding <fp>
--head <stop head> --reason <why> --words "<exact words>" --by "<who ruled>"
--owner-ref <thread code>:<message id or timestamp>`. On Capy, the owner and a
Captain/controller are distinct roles ([captain.md](captain.md#roles)), and neither has a
session on the lane's checkout: shipping past a genuine blocking finding (or anything
outside delegated crew policy) is a cited owner approval, so `--words`, `--by` and
`--owner-ref` cite the owner's message; a Captain/controller may rule under its own `--by`
only where the repository's or crew's policy explicitly delegates that ruling, and still
cites the ruling message via `--owner-ref` while a run is open. The row, the receipt and
the PR body's Ruled note line say it was relayed and from which message (or `a private
message` on non-private repos), so a reader can check the words against it. Once the run
ends (`finish`, `gstack-skill-end`, `gstack-ship-budget close`, or `gstack-ship-run
abandon` — note that `gstack-ship-receipt stop` leaves the record `stopped`, which still
counts as open), `rule` accepts `--words` and any non-gstack `--by` without enforcing
`--owner-ref`, though citing `--owner-ref` is still recommended/expected whenever relaying
a cited owner approval to ship past a genuine blocker
([ruled notes](../../docs/ship-policy.md#ruled-notes)).

<a id="approval-record-secret"></a>
### `gstack-approvals: ... (APPROVAL_RECORD_SECRET)`

**Meaning.** A field matched gstack's secret scanner (the same one the push guard
uses). The line names the field and the detector rule, never the matched text. Exit 3.
Nothing was written, locally or to the Drive mirror. `import --autoplan` skips a
`pii.phone.e164` or `pii.cc` finding that starts inside the autoplan run id's
time stamp, or the thread-code digits right before it, where import places
the id (the ask's `autoplan run <id>` and the source's `autoplan:<id>@`), when
the id has the minted shape `<name>-<14 digits>` (GST-2047; since GST-3015 the
name ends in six random letters) or the shape interactive /autoplan minted
before #4402, `<branch>-YYYYMMDD-HHMMSS` with a real calendar date and time;
a phone number in
the rest of the directory name, the same id anywhere else, and every other
finding in the row still refuse.
Likewise a `pii.phone.e164` finding that starts inside the `stop=` run id of an
older fix-check round grant's scope (a row recorded before GST-3562 part 4 still renders) (`review_round_grant <sha> pr=<n> kind=fix-check
stop=507-7192673 findings=…`) is skipped (GST-3246); the same digits in the
reason, the words or any other field still refuse.

**Fix.** Record the words with the secret replaced by `[redacted]`, or ask the person to
restate them. Rotate the secret if it was real.

<a id="approval-record-no-branch"></a>
### `gstack-approvals: ... (APPROVAL_RECORD_NO_BRANCH)`

**Meaning.** The record is kept per branch (one Capy thread ships one branch), and
HEAD is detached or the working directory is not a git repository. Exit 3.
From `import --autoplan <dir> --stack <b1,b2,...>` it means a listed branch exists
neither locally nor on origin; the line names it, and no branch's record was written.

**Fix.** Check out the branch the work ships from, or pass `--branch <name>`. For
`--stack`, correct or fetch the named branch and import again.

<a id="approval-record-unavailable"></a>
### `gstack-approvals: ... (APPROVAL_RECORD_UNAVAILABLE)`

**Meaning.** There is no record on this machine, the state root is ephemeral (a Capy
machine), and no Drive mirror could be resolved, so "no approvals" cannot be told apart
from "the record was lost with the old machine". `render` still prints the section, with
"Record unavailable on this machine" instead of "No approvals recorded". Exit 1.

**Fix.** Run where the record lives, copy the rows back from the thread's report, or make
a Drive mirror resolvable: `GSTACK_APPROVALS_DIR`, an `approvals/` directory in the one
mounted Captain drive (`~/.capy/drive/captain-*/approvals`, readable by the whole crew), or one
`~/.capy/drive/project-user-*` folder. `gstack-approvals path` prints which rule chose the mirror
and, as `READ_ALSO:`, the other roots it still reads (a row mirrored before the Captain created
`approvals/` stays visible).

<a id="approval-record-write-failed"></a>
### `gstack-approvals: ... (APPROVAL_RECORD_WRITE_FAILED)`

**Meaning.** The local record or its Drive mirror could not be written; the line names
the path and the error. A failed local append wrote nothing. A failed mirror write
leaves the local row in place. Exit 1. A fixture (a run under `bun test`, or a state root or
repository in the temp directory) also gets this when its mirror resolves outside the temp
directory: the line says `outside the temp root`, and nothing reaches that Drive.

**Fix.** Make the named directory writable, then rerun `gstack-approvals sync` to mirror again.
For a fixture, point `HOME` or `GSTACK_APPROVALS_DIR` inside its temp directory, or set
`GSTACK_APPROVALS_MIRROR=0`.

<a id="approval-import-unanswered"></a>
### `gstack-approvals import: ... (APPROVAL_IMPORT_UNANSWERED)`

**Meaning.** The autoplan run has no answered gate (every decision is still pending),
so there is nothing to import. Exit 3.

**Fix.** Answer the gate (`gstack-autoplan answer ... --by human|agent:<id>`), then
import again. Imports are idempotent, so a retry never records an answer twice.

<a id="captain-brief-incomplete"></a>
### `gstack-owner-brief render --captain: ... (CAPTAIN_BRIEF_INCOMPLETE)`

**Meaning.** The plan is missing at least one section the brief needs: `## Before → after`,
`## Why it matters`, `## What caused this work`, `## Big decisions`, and `## ELI5` (alias
`## In plain words`) on a run whose `gate.json` carries an `eli5` field (gstack 1.91.305 and
later; older runs render as before). It is also missing when the plan leaves out something
the owner asked for (a quote whose line is `choice`, a cut that drops a quote, or an
`Asked for:` cut) and no gate item letters it, which happens when the plan was edited after
its gate or the gate was written by hand. The brief still prints,
but it opens with "Not ready for approval" and has no reply invitation. Exit 1.

**Fix.** Add the named sections to the plan (`gstack-autoplan revise --plan <file>` if
the run is reviewing it) and render again. For a missing lettered choice, revise the run
so the gate is rebuilt from the current plan. `--allow-incomplete` exits 0 for a preview,
but the text still says it is not ready.

<a id="captain-brief-will-reopen"></a>
### `gstack-owner-brief render --captain: ... (CAPTAIN_BRIEF_WILL_REOPEN)`

**Meaning.** The gate is still pending, and taking its recommendations reopens review
phases for another round (`GATE_WILL_REOPEN_REVIEW: yes` under
`GATE:`). If you relay it now, the owner answers, the next round runs, and any new High or
Critical finding asks the owner a second time. Exit 1, and the brief is not printed or written.

**Fix.** Fold the fixes that need no owner into draft 2 and run
`gstack-autoplan revise --out <dir> --plan <draft 2>` while the gate is pending, loop `next`
through the reopened phases, then relay the new gate: after that round it renders cleanly.
Pass `--allow-reopen` only when the gate holds a real product fork that would make the next
round throwaway work, or when there is nothing to fold (every recommended change needs the
owner, or the revise prints `reopened=none`); the warning still prints. The gate's Capy
`RELAY:` line is left out while this holds.

<a id="pr-shots-input-not-found"></a>
### `gstack-pr-shots: ... (PR_SHOTS_INPUT_NOT_FOUND)`

**Meaning.** An input is missing: a `--before/--after` file, the `--base` ref, the
`--path` at both the base and the working tree, or the `--heading` on both sides. Exit 3.

**Fix.** Check the ref, path or heading named on the line.

<a id="pr-shots-input-refused"></a>
### `gstack-pr-shots: ... (PR_SHOTS_INPUT_REFUSED)`

**Meaning.** An input was refused before anything was rendered, because PR images
are public. It matched the secret scanner (the line names the side, line and rule),
is binary, exceeds 512 KiB, lies outside the repository and the state root, or names a
ref starting with `-`. Exit 3.

**Fix.** Take the secret out of the capture, or picture a tracked text file.

<a id="pr-shots-identical"></a>
### `gstack-pr-shots: ... (PR_SHOTS_IDENTICAL)`

**Meaning.** Before and after are the same text, so there is no change to picture. Exit 1.

**Fix.** Picture a file or section this branch changed (`git diff --stat origin/<base>...HEAD`).

<a id="pr-shots-render-failed"></a>
### `gstack-pr-shots: ... (PR_SHOTS_RENDER_FAILED)`

**Meaning.** A browser was available but rendering `shot.html` failed; the line names the
renderer's error. `shot.html` and `text.md` are still written. Exit 1. With no browser at
all the command prints `SHOT_PNG: unavailable (...)` and exits 0 instead.

**Fix.** Screenshot `shot.html` with your own browser at 880 px wide, or use `text.md`.

<a id="plan-record-missing"></a>
### `PLAN: ... (PLAN_RECORD_MISSING)`

**Meaning.** The PR body has no `Plan:` line, so the PR reads as `Plan: required`
(crew/docs/captain.md, Plan before build). gstack never guesses from the diff, title or
changelog whether a change is a feature. Under `plan_record: warn` (the Capy crew default)
`gstack-ship-queue ready` prints the line and continues; under `require` it refuses.

**Fix.** Copy the brief's Plan line into the PR body:
`gstack-approvals render --plan "Plan: approved: <run id>"` (or `exempt: bug fix (R65)`) prints it
under `## Approvals`. A PR whose only changes are changelog fragments needs no line.

<a id="plan-unresolved"></a>
### `PLAN: ... (PLAN_UNRESOLVED)`

**Meaning.** `Plan: approved: <token>` names no approval row on this machine. A run id must
match a row source `autoplan:<id>@gate_rev=<n>` in any branch's file of the repository's
approval store (the state root plus every Drive mirror); a run folder path resolves to the
run id in its `run.json`, else, for an interactive /autoplan folder with no `run.json`, to the
one run its `decisions.jsonl` records (a folder holding several runs resolves to none, so cite
the run id instead); a row id must exist and be a plan approval, not a `ruled_note`, `review_loop_grant` or `test_lane_exception` row. A public
repo's `Plan: approved (record r-<id>)` must hash from a row id this machine can read; when it
is the redacted Approvals block's own id (a hash of a whole record), the message says so.

**Fix.** `gstack-approvals import --autoplan <run dir> --by "<owner>"` after the owner's answer,
or `gstack-approvals add` with their exact words for a plan approved outside /autoplan, then
cite the run id or the row id it printed. For a record id, paste the Plan line
`gstack-approvals render --plan` printed, and run ready where the plan was approved or after
`gstack-approvals sync`.

<a id="plan-not-approved"></a>
### `PLAN: ... (PLAN_NOT_APPROVED)`

**Meaning.** The line says `required`, the newest gate revision's row for the cited run is
pending or rejected, or the gate was answered in an agent's own words (`--words-by`, shown
as "its own decision (not the owner's words)"). A lane approving its own plan is the skip
this check exists to catch (GST-1751).

**Fix.** Relay the gate to the owner through the Captain, answer it with their exact words
(`gstack-autoplan answer … --owner-reply "<words>"`), import it, and cite the run.

<a id="plan-exempt-unknown"></a>
### `PLAN: ... (PLAN_EXEMPT_UNKNOWN)`

**Meaning.** `Plan: exempt: <reason>` names a reason outside the list: `bug fix`, `s1`,
`flaky`, `stamp`, `changelog-resolve`, `cap-repin`, `audited-list`, `read-only`,
or `crew:<rule>` for an exemption a crew's rules file records. A trailing
parenthetical such as `(R65)` is ignored, and a reason that starts with bug-fix
wording (`bug fix with failing-first tests`, `bugfix`, `bug-fixes`) counts as
`bug fix`. A diff of changelog fragments only needs no line.

**Fix.** Use the exemption the brief names. A change none of them covers is a feature
and needs `Plan: required` and a plan run.

<a id="plan-store-unavailable"></a>
### `PLAN: ... (PLAN_STORE_UNAVAILABLE)`

**Meaning.** The line cites an approval, but this machine has no approval store: no
state-root `approvals/` directory and no Drive mirror. That is reported apart from a
missing row, because nothing could be read.

**Fix.** Run `gstack-ship-queue ready` on the lane machine that imported the approval, or
`gstack-approvals sync` there. `land` checks the plan record `ready` wrote into the READY
note and does not need the store.

<a id="queue-plan-mismatch"></a>
### `gstack-ship-queue land: ... (QUEUE_PLAN_MISMATCH)`

**Meaning.** Under `plan_record: require`, land found a READY note with no plan record
(written before the key, or by a `ready` that refused nothing in warn mode), or a note
whose Plan line differs from the PR body's current line.

**Fix.** The lane fixes the PR body's Plan line if needed and reruns
`gstack-ship-queue ready --pr <n>` at the pin.

<a id="first-use-plan-unready"></a>
### `gstack-first-use start: ... (FIRST_USE_PLAN_UNREADY)`

**Meaning.** `start` could not freeze the steps: the plan has no `### Day one` table, the table is missing a column or has fewer than five rows, one of its first five rows has an empty cell, is still marked `assumed` or cites none of the owner's quotes (`owner words <n>`), or the plan has no `### Owner's words` section, or a quote there has no time or no line (`does it`, `choice` or `ruled out <date>: "<ruling>"`). Exit 3; nothing is written. **Fix.** Quote the owner's messages that state the job and cite them from the table ([first-use-check.md](../../docs/first-use-check.md#the-owners-words-and-the-day-one-table)); a row the owner confirmed at the gate cites his answer, added to Owner's words. Then rerun `start`.

<a id="first-use-play-spec-incomplete"></a>
### `gstack-first-use start: ... (FIRST_USE_PLAY_SPEC_INCOMPLETE)`

**Meaning.** The play spec JSON misses one of the ten parts every ask to play or try a build carries (links, device and setup with its `target`, what it is, how to start with its numbered `steps`, controls, how long, what we want to learn, how to report back, known quirks, reply word), or a step writes on the owner's real setup with no `approved_write` naming his approval, or the spec has no `task` (one user task finished start to finish) or not exactly one link marked `"install": true` (the route the owner gets this build from), or a link, the setup, how to start, a step, the task or the target names the machine running the check (`localhost`, a `.localhost` name, `127.x.x.x`, `0.0.0.0`, `[::1]`, `host.docker.internal`), a local substitute for the delivered build, or a web build's `full_house` is missing, malformed, or names a state or waiver file that can't be read or parsed (paths are relative to the play spec). The line names each missing part and field. Exit 3. **Fix.** Fill them in ([first-use-check.md](../../docs/first-use-check.md#play-spec)); "none" is a fine value for known quirks and for a step's writes. Run a step that writes on a realistic copy, or get the owner's lettered approval for that write first. Point every link and step at the delivered build's own route: its deployed URL, its TestFlight or store invite, or its invite link.

<a id="first-use-same-family"></a>
### `gstack-first-use start|record|predict|visual-gate: ... (FIRST_USE_SAME_FAMILY)`

**Meaning.** The check needs an agent from a different model family than the one that built the app. The builder and checker are the same family, a family could not be read from the model id, or `--by` on a result or prediction is not the run's checker family. Exit 3. **Fix.** Pass full `provider/model` ids from different families, and let only the checker record results.

<a id="first-use-no-private-drive"></a>
### `gstack-first-use: ... (FIRST_USE_NO_PRIVATE_DRIVE)`

**Meaning.** On Capy the record holds the owner's scores and words, so it lives only in his private user-level drive folder. None or several `~/.capy/drive/user-*` folders are mounted, so the tool refuses rather than writing to the machine's throwaway folder. Exit 3. **Fix.** Run it in a thread the owner owns, or set `GSTACK_FIRST_USE_DIR` to his private folder.

<a id="first-use-record-invalid"></a>
### `gstack-first-use: ... (FIRST_USE_RECORD_INVALID)`

**Meaning.** A value or file is invalid: a bad `--commit`, `--platform`, `--step`, `--verdict`, `--line` or score, missing `--holding` or `--holding-defects`, an ios or android `start` without `--phone-build <id>` (the 26-character id of Capy's mobile build of `--commit`, which is what the cloud phone installs; a TestFlight or store number can't be installed there), an `--account`, `--target` or `--device-class` that isn't the run's owner-equivalent audience and target, a run directory outside the record root, evidence that is not a screenshot, short video or terminal capture (or is empty, a link, or over 100 MB), a `--deploy` that names the machine running the check (`localhost:3000`, say), an unreadable manifest, a schema-1 run from before the try-it steps were checked, a schema-2 run from before the install link and the one user task were checked, an ios or android run started before `--phone-build` existed, or a second prediction on a run. Exit 1. **Fix.** Correct the value. Run files are written once; to redo a check, or to continue from a schema-1 or schema-2 run or an older phone run, start a new run (with `--phone-build` for a phone).

<a id="first-use-refused"></a>
### `gstack-first-use check|message: ... (FIRST_USE_REFUSED)`

**Meaning.** The build has not cleared its first-use check, so `message` prints no try-it message and `check` prints no `FIRST_USE: pass` line. The detail lists every reason: `build_mismatch`, `source_changed` (the day-one rows or the owner's quotes changed), `source_missing`, `try_text_changed`, `step_<n>_not_played`, `step_<n>_broken`, `step_<n>_wrong`, `step_<n>_needs_lookup` (the step asks the owner for something an agent could look up or do), `step_<n>_thin` (only for a day-one action, which comes from the owner's words, or the one user task, which must finish start to finish), `step_<n>_evidence_stale`, `link_unchecked`, `link_down`, `link_stale` (over 15 minutes old), `no_predicted_score`, `record_unreadable`, for a play spec with crowded screens `full_house_unchecked` (no layout receipt for this build and these frozen state and waiver files), `full_house_open` (cut-off or overlapping text at the declared limits) and `full_house_incomplete` (a state or viewport wasn't measured; the reason names its app-profile code), and on UI platforms (`ios`, `android`, `web`, `macos`) or opted-in `server` runs the pre-handoff visual & taste gate reasons `visual_gate_unchecked`, `visual_gate_stale_build`, `visual_gate_screenshots_missing`, `visual_gate_evidence_stale`, `visual_gate_benchmark_missing`, `visual_gate_same_family_judge`, `visual_gate_insufficient_judges`, `visual_gate_judge_failed`, `visual_gate_open_defects`, and `visual_gate_invalid`. Exit 3. **Fix.** Fix the build or the step and replay it, rerun `links` right before sending, run `gstack-first-use layout --run <dir>` after fixing a crowded screen, resolve open P0/P1 visual/layout/truncation/taste defects and record a clean `gstack-first-use visual-gate --run <dir>` receipt with target-form-factor screenshots, a real reference benchmark, and >=2 non-builder visual judge families, or start a new run for a new build, changed day-one rows or changed quotes.

## /gstack-ship token budget and fresh-context handoffs (gstack-ship-budget)

The flow, the BUDGET line field by field and the meters are in [ship-budget.md](../../docs/ship-budget.md).
Exit 2 lines go to stderr; exit 3 lines (a stop) go to stdout with the STOP, RECOVER and
GSTACK_RESULT lines.

<a id="budget-cap-reached"></a>
### `gstack-ship-budget: ... (BUDGET_CAP_REACHED)`

**Meaning.** The next step, or the first reader of a dispatch batch, would push used + open
reservations + unknown charges + its projection + the tail and stop reserve past the admission
cap, so it did not start. Exit 3. A batch that partly fits is not refused: `check` admits the
largest prefix that fits and prints `ADMIT: k of n (remaining=<roles>)`. `gstack-review-log --start` prints the same code (exit 1) for a dispatch
after the run stopped. The cap admits work; it cannot stop a turn already running, so the
overshoot is bounded by the misprojection of work admitted before the stop.

**Fix.** The run ended status=incomplete with a resumable record. Before resuming or asking
for a raise, audit what spend bought against existing receipts, prior findings (including
triaged notes), CI status, and remaining commitments, and diagnose any underlying defect
or waste first (deferring any fix that needs additional budget until authorized resume). Under a crew, explicit non-owner cap adjustments belong to the Captain, never an
owner picker; escalate to the owner only for an explicit owner-set cap or restriction,
external spend, or another owner-only hold (or when running without a Captain). Run the
printed `RECOVER:` line through the supported resume command with
`--approved-by <who> --words "<their words>"` naming the authorizing Captain or owner (no
self-approval or bypass).

<a id="budget-reading-missing"></a>
### `gstack-ship-budget: ... (BUDGET_READING_MISSING)`

**Meaning.** The run's meter is the agent's own Capy jam counter, a cap is set, and the command got no
`--reading`. Exit 2. No gstack binary can call Capy's API, so the agent reads it. `resume --meter capy`
that moves a run onto the Capy counter from another meter refuses the same way, cap or not, because without the
new epoch's baseline the thread's whole counter would count as the run's use (GST-4109).

**Fix.** In the execute program that runs the command, read
`(await tools.thread.get({ thread_id: "<your own jam id>" })).cost.tokens` and pass it as `--reading <n>`.

<a id="meter-scope-parent"></a>
### `gstack-ship-budget: ... (METER_SCOPE_PARENT)`

**Meaning.** `start` was told the run is a subagent (`--subagent` or `GSTACK_SHIP_SUBAGENT=1`) reading
`"this"` (`--reading-from this`), the root thread's counter, which also holds every sibling lane, and
asked for `--meter-scope self`. A self scope would print that counter as the run's own cost. Exit 2;
no run started.

**Fix.** Start with `--meter-scope tree`. Every cost line then prints
`METER: tree (root counter, upper bound)`. Exact per-run cost comes from a root replay thread
(`docs/ship-budget.md`).

<a id="budget-reading-rejected"></a>
### `gstack-ship-budget: ... (BUDGET_READING_REJECTED)`

**Meaning.** The reading breaks the run's meter contract: it is lower than the last reading
of the same epoch, `--prior-reading` or `--dispatched-at` is above `--reading`, or `--reading` went to a meter that
reads its own source (Claude Code journals, the estimate). Exit 2; nothing changed.

**Fix.** Pass the counter the run started with (the BUDGET line names meter, unit and epoch).
A successor thread's counter opens a new epoch that keeps prior usage:
`gstack-ship-budget resume --run <id> --meter-source <its jam id> --reading <n> --credits <c>`
([Successor handoff](../../docs/ship-budget.md#successor-handoff)). A different meter opens one too:
`gstack-ship-budget resume --run <id> --meter <m>`.

<a id="budget-meter-unavailable"></a>
### `gstack-ship-budget: ... (BUDGET_METER_UNAVAILABLE)`

**Meaning.** A cap is set and no meter is readable: no `--reading`, no bound Claude Code
session, no `--meter estimate`; or a `--session`/`--nonce` matched zero or several journals.
The line names what it tried. Exit 2.

**Fix.** Capy: `--reading <n>`. Claude Code: `--session <id>`, or echo the nonce the line prints
once and rerun with `--nonce <value>`. Elsewhere, with the owner's consent, `--meter estimate`.

<a id="budget-ledger-invalid"></a>
### `gstack-ship-budget: ... (BUDGET_LEDGER_INVALID)`

**Meaning.** The ledger (`<state root>/ship-runs/<run>/budget.json`), the record's
gstack-budget block, a handoff brief's block or a checkpoint is missing, unparseable, from
another schema version, or not bound to the run (identity or sha256 mismatch). The line names
the path, the schema version and the parse location. Exit 2.

**Fix.** After a machine change, `gstack-ship-budget resume --run <id>` restores the ledger and
record from the Drive checkpoint. Otherwise rebuild:
`resume --record <path> --rebuild-from-record --reading <n>`, plus `--credits <c>` when the run
metered credits (every `ship/DRIVER.md` run does); open reservations are charged as unknown.

<a id="budget-check-skipped"></a>
### `gstack-review-log: ... (BUDGET_CHECK_SKIPPED)` / `gstack-ship-budget: ... role=<r> step=<s> started=<t> spend=unknown (BUDGET_CHECK_SKIPPED)`

**Meaning.** Under a cap, `gstack-review-log --start` got no reservation id, an id from another run
or a step reservation (mismatched), or an id already used (one-shot); it refused before the
dispatch (exit 1, nothing captured). From `close`: a review-log row of this run had no
reservation before it started; one line per dispatch, and the run ends status=incomplete (exit 3).

**Fix.** Run `gstack-ship-budget check --run <id> --step <s> --next dispatch:<roles>` before the
batch and pass the printed id once with `--reservation`. A reservation is never created after the
fact: the owner accepts the unreserved spend with `close --approved-by <who> --words "<their words>"`
or the dispatches rerun under reservations.

<a id="handoff-pin-moved"></a>
### `gstack-ship-budget: ... (HANDOFF_PIN_MOVED)`

**Meaning.** `verify-handoff` found the brief no longer matches its tree: HEAD, the merge base
with the base ref, the working-tree fingerprint (`gstack-wtree`) or the reviewed tree moved, or the
brief's sha256 is not the one the parent recorded. Each line names the pin with its expected
and actual value. Main moving alone keeps the merge base and never refuses. Exit 3; the child
wrote its return with status=refused.

**Fix.** The parent reconciles the refusal and regenerates the handoff at the current tree
(`gstack-ship-budget handoff ...`) or stops. The reconcile stops the run (`reason=child_refused`): every check refuses until a regenerated child reconciles complete or the authorizing Captain or owner runs `gstack-ship-budget resume`.

## Unattended runs and artifacts

Workflow commands (`gstack-artifact`, `gstack-gate`, `gstack-autoplan-timing`,
`gstack-review-log --findings`) end each error line with a code in
parentheses, for example `(ARTIFACT_STALE)`. The codes and anchors come from
`lib/result-codes.ts`; grep the code, not the prose. Every such command shares
one exit table: `0` ok, `1` fail, `2` usage, `3` refused or needs a flag. The
artifact contract itself is in [docs/unattended.md](../../docs/unattended.md).

<a id="artifact-invalid-json"></a>
### `ARTIFACT_INVALID_JSON`

**Meaning.** `run.json`, `timing.json` or another JSON artifact did not parse.

**Fix.** Regenerate the run with the tool that writes it. A manifest is never
hand-edited; a partial write means the writer was interrupted.

<a id="artifact-unsupported-version"></a>
### `ARTIFACT_UNSUPPORTED_VERSION`

**Meaning.** The artifact's `schema_version` is one this gstack does not read
(`gstack-artifact schema <name>` prints the versions it validates).

**Fix.** Upgrade the consumer (`/gstack-upgrade`) or regenerate the run with
this gstack.

<a id="artifact-schema"></a>
### `ARTIFACT_SCHEMA`

**Meaning.** A required field is missing, has the wrong type, or holds a value
outside its enum. The message names the file, row and field.

**Fix.** Compare the row with `gstack-artifact schema <name>` and regenerate it.

<a id="artifact-missing"></a>
### `ARTIFACT_MISSING`

**Meaning.** `run.json` names an artifact that is not in the run directory.

**Fix.** Copy the whole run directory, not single files. If the file was never
written, rerun the phase that writes it.

<a id="artifact-stale"></a>
### `ARTIFACT_STALE`

**Meaning.** The file's bytes no longer hash to the value `run.json` recorded,
so the manifest does not describe this file.

**Fix.** Treat the run as partially rewritten. Regenerate it, or re-bind the
file through the tool that wrote it so the manifest is updated with it.

<a id="artifact-path-escape"></a>
### `ARTIFACT_PATH_ESCAPE`

**Meaning.** An artifact path resolves outside the run directory: a `..`
segment, an absolute path, or a symlink that points elsewhere.

**Fix.** Keep every artifact inside the run directory under a plain relative
name. A run directory is copied as one unit; nothing outside it is part of
the contract.

<a id="artifact-malformed-jsonl"></a>
### `ARTIFACT_MALFORMED_JSONL`

**Meaning.** A JSONL artifact has a line, usually the last, that is not one
JSON object. The writer was interrupted mid-append.

**Fix.** Rerun the phase that writes the file. Do not trim the line by hand;
the row it held is lost either way, and the manifest hash would change.

<a id="artifact-duplicate-id"></a>
### `ARTIFACT_DUPLICATE_ID`

**Meaning.** Two rows in one file share an id.

**Fix.** Ids are run-bound (`<run>-...`) and unique per file. Regenerate the
rows with the tool that assigns them.

<a id="artifact-unbound-id"></a>
### `ARTIFACT_UNBOUND_ID`

**Meaning.** A row id does not start with the run id in `run.json`, so it
could belong to another run.

**Fix.** Regenerate the row with this run's id.

<a id="artifact-dangling-ref"></a>
### `ARTIFACT_DANGLING_REF`

**Meaning.** A task's `findings`, `blocked_by` or `depends_on`, or a decision's
reference, names an id no artifact in this run defines.

**Fix.** Write the referenced finding, decision or task first, or drop the
reference. A `depends_on` entry may also name a `pr` label that another task
in the file carries.

<a id="artifact-dependency-cycle"></a>
### `ARTIFACT_DEPENDENCY_CYCLE`

**Meaning.** Tasks depend on each other in a cycle, so no lane could start.

**Fix.** Break the cycle in `depends_on`. The message lists the ids on it.

<a id="artifact-count-mismatch"></a>
### `ARTIFACT_COUNT_MISMATCH`

**Meaning.** A `counts` value in `run.json` disagrees with the rows in the file
it summarizes (for example `counts.findings: 65` beside 64 rows).

**Fix.** Regenerate `run.json` after the last row was written. A count never
replaces the file; the hash and the rows are the record.

<a id="artifact-run-interrupted"></a>
### `ARTIFACT_RUN_INTERRUPTED`

**Meaning.** `run.json.status` is not terminal, or a voice is still
`running`/`pending`. The artifacts describe an unfinished run.

**Fix.** Resume it (`gstack-autoplan resume --out <dir>`, PR B-runner) or
consume the artifacts as partial and say so.

<a id="artifact-reviewer-missing"></a>
### `ARTIFACT_REVIEWER_MISSING`

**Meaning.** A phase in `required_phases` is absent from `phases`, a voice has
no terminal status, or a completed voice has no bound output file (path and
hash) in `artifacts`.

**Fix.** Finish the phase. A missing voice is missing coverage; the validator
never fills it in as N/A.

<a id="artifact-guard-line-missing"></a>
### `ARTIFACT_GUARD_LINE_MISSING`

**Meaning.** The run says `session_kind: unattended`, but its
`review-record.md` does not carry the `GUARD_NOT_INSTALLED` line, so the
record does not state that publication order was unverified.

**Fix.** Start the run through `gstack-skill-start` (it prints the line) and
keep the line in the review record.

<a id="artifact-not-autoplan-run"></a>
### `ARTIFACT_NOT_AUTOPLAN_RUN`

**Meaning.** `run.json` parses and matches its schema, but gstack-autoplan did
not write it: `host` is not `gstack-autoplan`, a field gstack-autoplan writes
on every run is missing (`plan_input`, `plan_source`, `active_plan`,
`restore`, `out`, `created_at`, `revision`, `attempt_counter`,
`outside_enabled`, `phase_order`, `history`, `scope`), or the run directory
has no `attempts.jsonl` journal. A run.json written by hand or by a script,
for example one copied from `test/fixtures/multi-agent-wave/reference-run`,
is refused here even when every structural check passes.

**Fix.** Drive the run with `gstack-autoplan next`, `submit`, `answer` and
`export`, then validate the directory it wrote. A run written by a gstack
older than these fields is refused too; rerun it with this gstack.

<a id="artifact-journal-mismatch"></a>
### `ARTIFACT_JOURNAL_MISMATCH`

**Meaning.** The run directory disagrees with its own record of what happened:
the journal has no `init` row for this run, a reviewer attempt in `run.json`
was never journaled as dispatched, a completed voice's output or hash differs
from its journaled `submitted` row, a bound review output changed after
submit, or the run's checkpoint (when `GSTACK_AUTOPLAN_CHECKPOINT_DIR` or the
Drive opt-in names one) is ahead of `run.json`, disagrees on status or gate
revision at the same revision, or holds a journal the live one no longer begins with.

**Fix.** Treat the run as edited after the fact. Restore it from its
checkpoint (`gstack-autoplan resume --out <new dir> --from <checkpoint>`) or
rerun it with gstack-autoplan; never edit `run.json` or `attempts.jsonl` by
hand.

<a id="guard-not-installed"></a>
### `autoplan guard: not enforced by this host; publication order is unverified (GUARD_NOT_INSTALLED)`

**Meaning.** The autoplan publication hook only executes inside Claude Code.
On every other host (Capy, Codex and the other env-var hosts), or when the
installed `autoplan/SKILL.md` does not declare the hook, it never runs, so
phase publication order rests on the snapshot hashes recorded per phase
rather than on the guard.

**Fix.** Nothing on this host. The line is printed once per run and belongs
in the review record; `gstack-artifact validate` requires it (or
`GUARD_ENFORCED`) for an unattended run. On Claude Code a *missing* hook file
still denies every guarded call (a broken install must not pass as an absent one).

<a id="guard-enforced"></a>
### `autoplan guard: enforced by Claude Code's /autoplan hook ... (GUARD_ENFORCED)`

**Meaning.** `gstack-skill-start` runs inside Claude Code (`CLAUDECODE` is set
and no other host is active) and the installed `autoplan/SKILL.md` declares
the publication hook. Claude Code runs that hook whenever `/autoplan` was
started as a skill (the slash command or the Skill tool), in an unattended
session too: a phase-entry Read or reviewer dispatch is denied until the
previous phase's report is published. A session that only reads SKILL.md
with the Read tool does not register skill hooks.

**Fix.** Nothing to change. Publish each phase report as visible message text
(not reasoning) in a message whose only tool call is
`true autoplan-published <phase>`; the denial codes are in
[autoplan-guard-troubleshooting.md](../../docs/autoplan-guard-troubleshooting.md).

<a id="review-status-mismatch"></a>
### `review-log: status mismatch ... (REVIEW_STATUS_MISMATCH)`

**Meaning.** The row handed to `gstack-review-log` claims a `status`,
`unresolved`, `issues_found` or `critical_gaps` that the `--findings` file
contradicts (for example `status: clean` beside open findings). The row was
not written.

**Fix.** Fix the findings file, not the claim, and log again. Omit the claimed
fields and let the row be derived from the file.

<a id="review-answer-unproven"></a>
### `review-log: ... (REVIEW_ANSWER_UNPROVEN)`

**Meaning.** The row records a blocking finding as `verified_closed`, but nothing on
record closes that id for the code at `HEAD`: no test, no owner ruling, and no saved
reviewer reply that says why no test can show the fix. The author's own word does not
close a finding. The row was not written, and the start token is still good.

**Fix.** Commit the fix and a test that fails without it, then run
`gstack-review-log --fixed '<id>' --test <file>`. That records the close, so the row
needs no entry for it. When the finding still exists, log it as `open`
([what closes a finding](../../docs/review-policy.md#what-closes-a-finding)).

<a id="finding-not-proved"></a>
### `review-log: ... (FINDING_NOT_PROVED)`

**Meaning.** `gstack-review-log --fixed` or `--not-a-bug` ran the test, or could not
run it, and the result does not show the finding closed. Nothing was recorded and the
finding stays open. The line says why: the test is not committed, the id is not open,
no case fails on the code the finding was raised on, the test cannot load there, a case
fails at `HEAD`, gstack does not know the test's runner, or the review read uncommitted
work that is gone.

**Fix.** Follow the reason. Usually the test needs a case that fails without the fix,
reached through code that existed before it. When no test can show the bug, a reviewer
says so in the next review
([what closes a finding](../../docs/review-policy.md#what-closes-a-finding)).

<a id="review-note-category"></a>
### `review-log: ... (REVIEW_NOTE_CATEGORY)`

**Meaning.** The row leaves a `HIGH` or `CRITICAL` finding unfixed, but its
category or severity does not match what the review recorded for that `ledger_id`,
nobody said what the finding is about, or the review's records can't be read. The
row was not written, and the start token is still good.

**Fix.** Log the severity and category the message names. When the review
recorded none, add `"category"` to that finding's line in `judged.jsonl`, run
`gstack-review-dispatch judge` again, then log the same category. A finding about
data loss, credentials, privacy, auth, privilege or authority then stays open
until it is fixed or its owner rules on it
([review policy](../../docs/review-policy.md)).

<a id="review-hybrid-findings-refused"></a>
### `REVIEW_HYBRID_FINDINGS_REFUSED`

**Meaning.** `gstack-review-log` was invoked with `--findings <file>` while the JSON payload also carried non-empty inline `findings`. Combining both creates a hybrid derived row that downstream convergence and receipt verification reject, so the write is refused immediately without consuming the start token. **Fix.** Omit inline `findings` when passing `--findings <file>` (or remove `--findings` to log inline findings) and retry with the same `--finish <token>`.

<a id="review-finish-token-missing"></a>
### `REVIEW_FINISH_TOKEN_MISSING`

**Meaning.** `gstack-review-log` received a completed `/ship` review row
(`skill: "review"`, `via: "ship"`, `completed: true`) without a `--finish <token>`
argument. Without the matching start token from `gstack-review-log --start review`,
the logger cannot bind the reviewed working tree, which would leave an uncaptured
row that breaks convergence verification and Step 11.5. Nothing was written.

**Fix.** Pass `--finish <token>` using the UUID printed by `gstack-review-log --start review`
(or stored in `pass-manifest.json` under `log_starts`) and rerun `gstack-review-log`.

<a id="gate-rev-stale"></a>
### `GATE_REV_STALE`

**Meaning.** The reply names a `gate_rev` older than the gate list's current
revision, so it may answer items that changed.

**Fix.** Render the current list (`gstack-gate render <file>`), read it, and
reply with the printed `gate_rev`.

<a id="gate-reply-unparsed"></a>
### `GATE_REPLY_UNPARSED`

**Meaning.** Part of the reply matched no gate item or option. Nothing was
applied; the unparsed tokens are listed.

**Fix.** Reply with `rec` (alias `all`), with `rec except <tokens>`, with
`<id><option>` tokens (`d3b uc1a`), or with `as-is` (the plan as written). A
bare `yes` or `no` is ambiguous across multi-option items and is never guessed.

<a id="choice-id-mismatch"></a>
### `CHOICE_ID_MISMATCH`

**Meaning.** The reply starts with a choice id (`ui-craft-7f2a: A1 B2`) that
belongs to a different ask. Letters A, B and C repeat across asks, so the id is
what says which ask a pasted line answers; nothing was applied. The message
names the id this ask expects and the one received.

**Fix.** Answer with the line copied from this ask's page or brief, or send the
reply to the ask whose id it names. A reply with no id still parses as before.

<a id="choice-page-leak"></a>
### `CHOICE_PAGE_LEAK`

**Meaning.** `gstack-choice-page build --blind` found an option's `source` or
`label`, or a `leak_terms` entry, in the page it built, so the page was not
written. A blind page must not say which system made which option.

**Fix.** Take the name out of the spec's titles, context and option bodies, or
build a labelled page without `--blind`. Strip image metadata yourself before a
blind image comparison; the check reads text, not image bytes.

<a id="answer-by-required"></a>
### `ANSWER_BY_REQUIRED`

**Meaning.** `gstack-autoplan answer` ran in an unattended run without
`--by`, or with a value that is neither `human` nor `agent:<id>`. The
artifacts must say who answered a gate: an owner typing tokens and an agent
relaying or deciding them look identical in `decisions.jsonl` otherwise.
Nothing was applied.

**Fix.** Re-run with `--by human` when the owner typed the tokens, or
`--by agent:<thread or id>` when an agent relays or decides. The value is
recorded as `answered_by` on every decision row the reply answers and in the
review record's gate line.

## Queue-aware ship: policy, restamp, tree receipt, ship receipt

`gstack-ship-policy`, `gstack-restamp`, `gstack-tree-receipt`,
`gstack-ship-receipt` and `gstack-evidence bundle|ancestor` share the exit
table above and end each error line with a code in parentheses. The policy
file is described in [docs/ship-policy.md](../../docs/ship-policy.md); the queue flow in
[docs/ship-policy.md#stamp-at-merge](../../docs/ship-policy.md#stamp-at-merge).

<a id="route-bounded-refused"></a>
### `ROUTE_BOUNDED_REFUSED: <path> <reason> (fix: …)`

**Meaning.** `gstack-ship-release finish` found a post-review edit of a
bounded kind (audit prose, a `.gstack/pregate.json` lane change, or a
declared bookkeeping file) that failed one of its proofs, so the path stays
behavior and finish stops for Steps 5–11.5
([review-policy.md#bounded-post-review-edits](../../docs/review-policy.md#bounded-post-review-edits)).
The reason names the failed proof: `needs --reviewed-base`, `changed <n>
lines since review (at most 20)`, `is binary or unreadable`, `carries a
hunk the gate scan tagged`, `could not be gate-scanned`, `is not a doc the Step 14.5 audit snapshot
recorded`, `is not the bytes the post-audit snapshot recorded (edited after
the audit)`, `does not parse at both the reviewed and the current tree`,
`loosens the reviewed policy: <what>`, `changes <key>; a lanes edit changes
only dependencies`, `adds no lane`, or `is a gate path or under .gstack/ or
.github/, never bookkeeping`.

**Fix.** Do what the line's `fix:` says. Rerun finish with the merge base
saved with the reviewed tree. Restore the audited bytes, or the mapping a
lane change removed (a `[]` declaration lands on the base first). Or take
Steps 5–11.5 for the edit. Never shrink an edit to get under the cap by
moving its lines into another file.

<a id="route-mechanical-refused"></a>
### `ROUTE_MECHANICAL_REFUSED: <path> <reason>`

**Meaning.** `gstack-ship-release finish` found a post-review edit to a path
the base policy's `mechanical_retake` declares (the constant's file, a fixture
field or a golden) that failed its proof, so the path keeps its old route,
usually behavior ([ship-policy.md#mechanical-retake](../../docs/ship-policy.md#mechanical-retake)).
The reason names the failed proof: `needs --reviewed-base`, `is a gate path
or under .gstack/ or .github/`, `does not hold exactly one line matching
<template> at <side>`, `the reviewed branch did not take the constant`,
`retakes <a> as <b>, not above the reviewed <a> and the base's <c>`,
`changes more than the declared values since review`, `its constant <path>
is not a proven retake`, `does not hold the same number of <field> lines`,
`writes <v> into <field> where it held <w>, not the constant's <a> → <b>`,
`changes no <field> value`, or `does not regenerate byte-identically from
<regen id> (<status>)`.

**Fix.** Keep the retake to the declared values: undo any other edit in those
files (or ship it through Steps 5–11.5), write the constant's new value into
every changed field, and rerun the regen entry's command and commit its output.
A behavior STOP that remains is planned with `gstack-review-plan --post-review`.

<a id="route-sidecar-refused"></a>
### `ROUTE_SIDECAR_REFUSED: <path> <reason>`

**Meaning.** `gstack-ship-release finish` found a `.uid` file changed after
review that failed a Godot UID sidecar proof, so it keeps its old route,
usually behavior ([ship-policy.md#uid-sidecar](../../docs/ship-policy.md#uid-sidecar)).
The reason names the failed proof: `needs --reviewed-base`, `could not be
compared with the reviewed range`, `has no sibling <path> that the reviewed
range added or modified`, `has no
sibling <path> at the current tree`, `existed at the reviewed tree or the
current base`, `is not a regular non-executable file (mode <mode>)`, `is not
exactly one Godot uid://<id> line`, `shares its UID with <paths>`, `could not
be searched for its UID in the current tree`, or `or its sibling matches the base
policy's review_exclude_paths or readers.forbid_paths`.

**Fix.** Commit the sidecar exactly as Godot wrote it, beside a script this PR
added or changed: one `uid://<id>` line, a regular file, no symlink. Keep a
script's existing UID instead of regenerating it. Otherwise take Steps 5–11.5
for the file.

<a id="policy-source-unavailable"></a>
### `policy source unavailable — fix: git fetch origin <base> --depth=1 (POLICY_SOURCE_UNAVAILABLE)`

**Meaning.** The policy is read from the committed copy on `origin/<base>`,
and that ref does not resolve here (a shallow or detached gate checkout, or a
fetch that never happened). The tool exits 3 and never falls back to the
working-tree file silently. For `gstack-pregate` the same refusal covers a base
`.gstack/pregate.json` git cannot read (a timeout, an oversized blob, a missing
or corrupt object) that `git ls-tree` cannot confirm is absent; it never falls
through to the user-owned file. It also refuses when Bun loaded a `.env` file
from the working directory (a bare `bun gstack-pregate`), since a branch could
then pick the user policy: run `gstack-pregate` directly or as
`bun --no-env-file`. `gstack-ship-queue ready` under a train policy fetches
`origin/<base>` first and refuses with this code, quoting git's error, when
that fetch fails. `gstack-restamp`'s `stamp_paths` stage refuses with it when
the diff that tells the base's added lines from the branch's own cannot run
(`cannot diff <since>..<base> for the stamp_paths stage (<git's first stderr
line>); nothing written`), since an empty diff would read as "the base added
nothing" and move the base's lines again.

**Fix.** `git fetch origin <base> --depth=1`, then rerun. To run against the
branch's own file deliberately, pass `--policy-from head --allow-repo-commands`;
the receipt then says `policy: head (unreviewed)`.

`--base` names a branch on `origin`. A commit SHA, a tag or another remote's
ref (`upstream/main` in a fork clone) never resolves as `origin/<base>`, and
fetching it cannot create that ref, so pass a branch that exists on `origin`
(`git branch -r --list 'origin/*'` lists them). `gstack-pregate` says so in
its fix instead of suggesting the fetch.

<a id="history-read-failed"></a>
### `cannot read <path> at <ref>. <cause> (git version <v>). Fix: see crew/docs/troubleshooting.md#history-read-failed (HISTORY_READ_FAILED)`

**Meaning.** A CI job or a local release tool read a file at an older commit
and git could not produce it. The PR and train path jobs (Free Tests' plan, the Version Gate,
and E2E Evals' route, screen summary, planner, slices, reruns, bisect and
report) check out blobless clones (`filter: blob:none`): every commit and
tree is there, but an older file's contents are fetched from GitHub the first
time something reads them. When that fetch fails three times (a GitHub outage,
a network drop), or the ref does not resolve at all, the read fails here
instead of counting as "the file is absent". A file the commit really does not
have still reads as absent, as before. No ship policy at the base means no
train, and no VERSION means `0.0.0.0`. The route and backstop policy reads (inline
in their workflows), `.github/scripts/history-read.sh` (the Version Gate's base
`VERSION`) and `lib/history-read.ts` (the Version Gate's train classification)
print this line. The Version Gate prints the same code when
`git fetch origin <base>` fails three times. `gstack-restamp` and
`gstack-ship-queue land` print it too when they cannot read the base branch's
CHANGELOG, which they check fragments against (`lib/changelog-fragments.ts`
reads it through `lib/history-read.ts`); outside a partial clone they do not
retry.

**Fix.** Rerun the failed job once GitHub is reachable. If it fails the same
way on a healthy network, check that the ref exists on `origin` and that the
runner's git supports partial clone (`git --version` 2.22 or newer; the eval
image asserts it at build time in `.github/docker/Dockerfile.ci`). For a local
tool, run `git fetch origin <base>` and rerun it.

<a id="policy-invalid"></a>
### `POLICY_INVALID`

**Meaning.** `.gstack/ship-policy.json` has an unknown key, a wrong type or a
value outside its enum. The message names the key. Unknown keys are errors so
a typo never silently means "default".

**Fix.** `gstack-ship-policy validate` lists every problem;
`gstack-ship-policy init --explain` prints each key, its meaning and default.

When the invalid file is the base branch's and its only errors are in
`review_exclude_paths` or `review_content_patterns` (for example `more than 256
patterns` in `review_exclude_paths`, or `more than 64 patterns` in
`review_content_patterns`), /gstack-ship does not stop: `gstack-review-plan` prints `REVIEW_EXCLUDE:
fallback (WARNING: …)`, reviews every file and applies the base's other keys,
so open a PR that corrects the list and ship it as usual
([review_exclude_paths](../../docs/ship-policy.md#review-exclude-paths)). Any other error
on the base stops the plan and the merge step until a PR fixes it.

<a id="policy-containment"></a>
### `POLICY_CONTAINMENT`

**Meaning.** A repo-controlled input escapes its box: an absolute path or a
`..` segment in `stamp_paths`, `release_outputs`, `changelog` or `mirror`; a
glob whose expansion passes 512 regex characters; more than 64 entries in a
list; a `release_tool` over 512 characters or holding a newline. At write time
the same code names a matched file that resolves through a symlink to outside
the repository.

**Fix.** Keep paths repo-relative, globs short and lists small. A mirror may
start with `..` (a sibling checkout) but may not contain an interior `..`.

<a id="policy-exists"></a>
### `POLICY_EXISTS`

**Meaning.** `gstack-ship-policy init` found an existing policy file and wrote
nothing.

**Fix.** Edit the file, or pass `--force` to replace it with the example.

<a id="repo-commands-not-allowed"></a>
### `repo commands not executed (pass --allow-repo-commands) (REPO_COMMANDS_NOT_ALLOWED)`

**Meaning.** The policy declares a command (`release_tool`, or
`land.merged_checks` for `gstack-ship-queue land --pin` on a stale base), and
the tool was run without consent. File presence never authorizes execution:
outside `/gstack-ship` and `/land-and-deploy` a repo-declared command runs only with
`--allow-repo-commands`. The commands were listed and nothing was written or
merged.

**Fix.** Pass `--allow-repo-commands` when you mean to execute the repo's
code (you already do when you run its tests), or drop the release tool.

<a id="queue-stale"></a>
### `QUEUE_STALE`

**Meaning.** `gstack-restamp` was told the base SHA (`--expect-base`) or the
merge order (`--expect-order`) the allocation assumed, and one of them moved:
the base advanced, a predecessor is not merged, or a successor merged first.
`--expect-order` lists the lane's own PR (`--pr`) first, then the remaining
order; a list that leaves it out reads every entry as an unmerged predecessor,
and the message says so. The JSON result carries `expected`, `actual` and
`recompute`.

**Fix.** Run the printed `recompute` command: it carries the corrected order
(this PR first, merged PRs dropped, an unmerged predecessor kept ahead because
it must merge first) and recomputes the version from the current base; then
merge with the server-side head condition (`MERGE_CONDITION: sha=<head>`). A
predecessor GitHub calls merged that the local base does not carry yet
(`#<pr>=merged-not-in-base`) is kept ahead too, with `fix: git fetch origin
<base>`: fetch, then rerun, so the recompute, pinned to that local base, never
allocates the version the predecessor already took.

<a id="restamp-version-source"></a>
### `RESTAMP_VERSION_SOURCE`

**Meaning.** The configured version source (`VERSION`, `.gstack/version-path`)
is absent, ambiguous or broken at the base revision or on the branch, so there
is no version to bump from.

**Fix.** Create `VERSION` or pin the manifest path in `.gstack/version-path`
on the base branch. gstack never substitutes `0.0.0.0`.

<a id="restamp-merge-conflict"></a>
### `RESTAMP_MERGE_CONFLICT`

**Meaning.** `--after <pr>` builds the merge of the branch and the
predecessor's head in a throwaway worktree, and that merge conflicts. The
branch is untouched.

**Fix.** Merge the predecessor (or the base once it merges) into the branch
under `/gstack-ship` Step 3's conflict rules, then run `--after` again.

<a id="restamp-release-tool-failed"></a>
### `RESTAMP_RELEASE_TOOL_FAILED`

**Meaning.** The policy's `release_tool` exited non-zero inside the staging
worktree. The branch was not written; the journal records the stage.

**Fix.** Run the tool by hand in the repo, fix it, then rerun `gstack-restamp`.

<a id="restamp-output-outside-allowed"></a>
### `RESTAMP_OUTPUT_OUTSIDE_ALLOWED`

**Meaning.** The release tool changed a path outside its allowed-output set
(the version files, lockfiles, the CHANGELOG, `stamp_paths` and
`release_outputs`). The restamp refused before writing anything to the branch.

**Fix.** Add the path to `release_outputs` on the base branch when it is a
legitimate generated output, or stop the tool from writing it.

<a id="restamp-conflict"></a>
### `RESTAMP_CONFLICT`

**Meaning.** While applying or rolling back, a file no longer held the bytes
the journal recorded (someone edited it after the stage ran). Overwriting it
would lose that edit, so the restamp stopped.

`cannot fingerprint the working tree (<detail>); nothing written` is the same
code before anything was staged: `gstack-wtree exited <n>: <reason>` carries
the helper's own repair (for example a writable `TMPDIR`), and
`gstack-wtree could not start: ...` is the Windows bash lookup failing (see
[`BASH_UNAVAILABLE`](../../docs/troubleshooting.md#bash-unavailable)).

**Fix.** Read `.gstack/tmp/restamp-journal.json`, reconcile the named file by
hand, then rerun `gstack-restamp` (idempotent: a complete stamp is a no-op).

<a id="restamp-predecessor-moved"></a>
### `PREDECESSOR MOVED <old> -> <new> — fix: gstack-restamp --after <pr> again (RESTAMP_PREDECESSOR_MOVED)`

**Meaning.** The gate ran on a synthetic tree built against a predecessor
head that is no longer that PR's head, so the gated tree is not the tree that
will merge. The receipt refuses `gate-reuse: eligible`.

**Fix.** `gstack-restamp --after <pr>` again, gate the new synthetic tree, and
read the receipt again.

<a id="changelog-duplicate-heading"></a>
### `CHANGELOG_DUPLICATE_HEADING`

**Meaning.** Two sections share one version heading, usually a stamp that
re-headed `[Unreleased]` beside an entry that already carried the version.
In `gstack-restamp` only duplicates the PR introduces count: the headings are
compared against the base branch's CHANGELOG as read at `origin/<base>` and at
the commit the branch's own lines are counted from (its fork point, or the
predecessor's head in a gate-ahead stamp); the larger count per heading wins,
so a version the base already heads twice (released history the PR inherited
and must keep) passes as long as the PR adds no further copy of it. When a
reading is unavailable (the PR adds the CHANGELOG itself, or the file moved),
the stage detail and the refusal name it: with no reading left every duplicate
counts, otherwise inherited headings are counted at the readable commit only. Two paths keep the strict rule: the section being re-headed itself
(`[Unreleased]`, or the branch's earlier stamp) may exist only once, and
`gstack-version-bump write --changelog` (the claim-at-open bump) compares the
file with itself.

**Fix.** Merge the duplicate sections the PR introduced into one entry under
the new version. A duplicate that is on the base branch itself is not this
PR's to fix in a restamp; leave it and the stamp proceeds.

<a id="changelog-top-mismatch"></a>
### `CHANGELOG_TOP_MISMATCH`

**Meaning.** After the stamp, the first entry's heading is not the version in
`VERSION`.

**Fix.** `gstack-restamp` moves the PR's section to the top; if a hand edit
undid that, fix the heading or rerun the restamp.

<a id="changelog-section-missing"></a>
### `CHANGELOG_SECTION_MISSING`

**Meaning.** The CHANGELOG has neither an `[Unreleased]` section nor one
headed by the version currently stamped on the branch, so there is nothing to
re-head.

**Fix.** Under stamp-at-merge, write the PR's entry under `## [Unreleased]`;
the restamp turns it into `## [<version>] - <date>`.

<a id="gate-reuse-not-eligible"></a>
### `gate-reuse: not-eligible (<what changed>) — fix: <rerun command> (GATE_REUSE_NOT_ELIGIBLE)`

**Meaning.** Tree identity alone is not gate evidence. The receipt compares
the gated identity (tree modulo stamps, runtime pins, lockfile hash, CI
workflow hashes, gate command hash, executed selection, runner image) with the
current one and names what differs, or the stamp-sensitive gates that must
rerun on the final tree.

**Fix.** Rerun the named lanes with the printed command on the stamped tree,
or pass `--force-gate <reason>` in `/gstack-ship` to run the full gate again.

<a id="evidence-identity-unknown"></a>
### `EVIDENCE_IDENTITY_UNKNOWN`

**Meaning.** The bundle (or ledger record) lacks a committed tree id, runtime
versions, lockfile hashes or the command hash, so no reuse decision can rest on
it. Imported assertions without verification count as unknown too.
`gstack-tree-receipt` also fails with this code when git cannot produce the
diff between the gated and current heads (a missing object, a timeout): the
error names git's reason, and a failed diff is never read as no change.

**Fix.** Rebuild the bundle on the gate machine after the lanes ran on a
committed head: `gstack-evidence bundle --out <file> --label <lane>...`. For
the tree receipt, fix what git's reason names (fetch a missing head with
`git fetch origin <sha>`), then rerun.

<a id="evidence-bundle-invalid"></a>
### `EVIDENCE_BUNDLE_INVALID`

**Meaning.** The bundle is not valid JSON or not `gstack-evidence-bundle` v1.

**Fix.** Rebuild it with `gstack-evidence bundle`; a bundle is never hand-edited.

<a id="preregistration-not-ancestor"></a>
### `PREREGISTRATION_NOT_ANCESTOR`

**Meaning.** A `preregistration_shas` entry in the policy is not an ancestor
of HEAD, so the preregistered eval does not describe this branch.

**Fix.** Merge or rebase so the commit is in the branch history, or remove the
entry on the base branch. `gstack-evidence ancestor <sha>...` prints one line
per entry; the ship receipt records the result.

<a id="history-policy-violation"></a>
### `HISTORY_POLICY_VIOLATION`

**Meaning.** The policy says `history: merge-only` and the plan would squash,
rebase or otherwise rewrite the branch: `gstack-ship-policy check-history
--plan squash|rebase` refuses (exit 3) before anything moves, and without
`--plan` it reports the violation (exit 1) when the pushed branch is no longer
an ancestor of HEAD.

**Fix.** `git merge origin/<base>` and keep every commit; merge the PR with a
merge commit.

<a id="receipt-missing"></a>
### `RECEIPT_MISSING`

**Meaning.** `gstack-ship-receipt read --pr <n>` found no
```` ```gstack-ship-receipt ```` block in the PR body.

**Fix.** `/gstack-ship` Step 18 writes it (`gstack-ship-receipt write ... --pr <n>`);
for an older PR, write it once by hand with the same command.

<a id="receipt-invalid"></a>
### `RECEIPT_INVALID`

**Meaning.** The block exists but does not validate against the `ship-receipt`
schema (`gstack-artifact schema ship-receipt`). `gstack-ship-receipt write`
also refuses with this code, and writes nothing, when `--head` is not the
checked-out HEAD: the receipt binds the tree the review read. It refuses the
same way when the head touches money, gate, auth or secret code and no done
targeted record covers those classes (`REVIEW_TARGETED: … verdict=missing|failed`),
or when `--review-targeted` names a read commit that is not an ancestor of
HEAD, or after which a change carries a targeted class (money, gate, auth or
secret code changed after the targeted reader read it, a test edit the gate
scan tags included), or whose product patch is not the receipt's and the change
since it is more than plain docs. The change since the read is the PR's own: a
base merge after the read that leaves the PR's diff alone never voids the record,
whatever files it brought in (GST-1593). A release stamp after the read (a path whose
change is a stamp under the base policy's stamp rule) always carries the record
(GST-1689). A docs-only change after the read carries the
record only when it changes no binary file, adds or modifies no numeric claim
(unchanged pre-existing numeric claims kept in exact order per claim-bearing sentence within the same diff change block do not count as new claims; currency-bearing lines still count as claims), touches no
results, prereg or eval path, and names no money, security, secret or auth topic (see [review policy](../../docs/review-policy.md#targeted-pass-on-money-gate-auth-and-secret-code)); any other docs change
needs the reader again (GST-1195). With `--body`, write also refuses, writing
nothing, a body that does not carry each line the receipt requires as one line,
word for word: every `Ruled note: …` line `gstack-approvals rulings` prints
(bare, or as a `- ` or `* ` list item),
every `Gate disposition: …` line `gstack-approvals dispositions` prints (and while
a gate disposition applies at HEAD, write refuses to run without `--body`),
finish's `MECHANICAL:` lines as `Mechanical retake: …`, and accept's
`TEST_LANE_EXCEPTION:` lines as `Test-lane exception: …`
([ruled notes](../../docs/ship-policy.md#ruled-notes),
[gate dispositions](../../docs/ship-policy.md#gate-dispositions),
[test-lane exceptions](../../docs/ship-policy.md#test-lane-exceptions)).
<a id="security-finding-in-body"></a>
It also refuses a body that names a raw security finding fingerprint, such as
`src/x.ts:12:security` (category `security`, `auth`, `secret` or `red-team`),
and `gstack-post` refuses to send such text, exit 1: a PR body and every GitHub
post are public, so a security finding appears only in the redacted form gstack
renders ([security findings stay private](../../docs/ship-policy.md#security-findings-stay-private)).
<a id="receipt-public-repo"></a>
On a repository `gh` does not report private (public, or visibility it cannot
read), write also refuses, writing nothing, when the receipt or the body's
```` ```gstack-receipt-runs ```` block (earlier runs, stop records and abandon
entries, with their who and why) holds a home folder path (`/home/<user>/`,
`/Users/<user>/`, `/root/`, `C:\Users\`) or a Capy thread or message id
(`jam_…`, `icm_…`, `iev_…`, or a relay ref like `GSTA-36:icm_…` or
`GSTA-36:2026-11-28T09:28Z`), and when a `Ruled note: …` line still says
`relayed from` anything but `a private message`. The refusal names the field
(`thread`, `gstack-receipt-runs[0].reason`), never the value. Text that only
looks like a ref, such as `SHA-256:abc`, `UTF-8:x` or `PR-12:fix`, and file
names such as `test/jam_fix.ts`, are not refused. On `gstack-ship-receipt
verify`, a manifest-bearing receipt (carrying `run_manifest`) whose branch has
unresolved cap-stop blockers at HEAD also fails closed with `RECEIPT_INVALID:
review_loop: …` (legacy receipts without `run_manifest` print
`RECEIPT_BLOCKER_OPEN: review_loop: …`; see
[`RECEIPT_BLOCKER_OPEN`](#receipt-blocker-open)). `verify` also fails with
`RECEIPT_INVALID: REVIEW_SUBSTANTIVE_MISSING: …`, with or without `run_manifest`,
when the receipt records no reviewer run and its head needs one
([`QUEUE_RECEIPT_STALE`](#queue-receipt-stale) has the fix).

**Fix.** Regenerate it with `gstack-ship-receipt write`; never hand-edit the
block. For a public-repo refusal, pass `--run <the run dir's name>`, leave
`--thread` out, list the `Ruled note: …` lines `gstack-approvals rulings`
prints now, and delete the path or id from the runs block entry the refusal
names. For a missing body line, add the line the refusal quotes to the body and
write again. For a security fingerprint, replace the text that names it with the
line `gstack-approvals rulings`, `gstack-approvals dispositions` or
`gstack-review-scope render` prints, keep the details in your private report,
and write again. For the `--head` refusal, check out that commit and write there. For a
targeted refusal, run the targeted reader on HEAD, `gstack-review-dispatch verify
--targeted-out .gstack/tmp/targeted.json`, and write again with
`--review-targeted @.gstack/tmp/targeted.json`.

**`field=review_exclude`.** `gstack-ship-receipt write` and the queue's receipt check also
use this code when the receipt's review_exclude digest (or the
`--review-exclude <digest>` write was given) is not the digest HEAD has under the
base policy's [`review_exclude_paths`](../../docs/ship-policy.md#review-exclude-paths). The line
names `expected=` (now), `recorded=` (the `--review-exclude` argument, or the digest
the receipt recorded from it; `none` without one) and `source=` (the base commit).
A mismatch proves only that this argument differs from the selection the head has
now. Write compares the argument and does not read the review ledger, so the line
says nothing about what the readers read, and a write that passes the `expected=` digest clears
the field without a review. Do not do that. Rerun
`/gstack-ship`'s review on the head (`gstack-review-dispatch pass --base <base>`),
run `gstack-review-dispatch verify --ledger <ledger>`, which prints
`REVIEW_EXCLUDE_RECORD: digest=<d>` from the briefs the readers got, then
`gstack-ship-receipt write --pr <n> --review-exclude <d> --body <body>`.
`recorded=none` with a `no --review-exclude was given` note means the write left the flag out: pass the digest
`verify` printed. When the only change since the review is Step 14.5's docs audit editing, adding or
removing files under a pattern, pass that run's `--docs-post <audit-id>-post.json` and its Prepare snapshot as
`--docs-pre` as well instead of rerunning the review; the refusal's `the docs-audit exception does not apply:` clause says why when it cannot
([ship-policy.md](../../docs/ship-policy.md#review-exclude-paths), GST-1429). When the run audited twice (a re-audit after a base merge),
pass the last audit's pair; its post snapshot must carry the earlier audit (`--carry <earlier -post.json>`, GST-1616), or the
earlier audit's files stay in the selection and write refuses as before. An earlier audit that stopped before its post snapshot
is carried with `--carry-stopped <its Prepare snapshot>` instead: at the same HEAD its edits are what changed between the two Prepare snapshots, and across clean first-parent base merges whose branch diff and patch-id are unchanged it records empty prior edits so attempt-2 recovery binds cleanly (#5358), while non-ancestor or rebased heads, extra branch commits, conflicted or edited merges, dirty Prepare working trees, or base changes affecting the branch diff still fail closed. The last audit may have edited nothing: write still binds
through the audits it carries, ignores docs files only the merged base changed, and accepts a base policy that gained a pattern
in that merge (GST-3260).

Write, carry and the queue bind a digest that differs (`recorded=none`, written before the base
gained `review_exclude_paths`, or a digest from an older policy) when the recorded selection and
HEAD's give the PR's files the same applied patterns, excluded files and kept files (GST-1434,
GST-1446). Write rebuilds the recorded selection from the policies the base held and prints
`REVIEW_EXCLUDE_POLICY_MOVED:` when it binds. So this line means the two selections differ over the
PR's files, or write could not rebuild the digest from any policy the base held (a shallow clone
of the base can cause that: fetch its history and rerun write).

<a id="review-diff-too-large"></a>
### `REVIEW_DIFF_TOO_LARGE`

**Meaning.** One reviewer's diff is over the 2,000,000-byte review ceiling
(about 500K tokens) and could not be reviewed in slices. `gstack-review-dispatch
pass` splits a bigger diff into up to 8 slice readers
([review slices](../../docs/review-policy.md#review-ceiling)); this stop means one file is
over the ceiling by itself (`slices=refused(file=<path>:<bytes>)`), the diff needs
more than 8 slices (`slices=refused(needs=<n> cap=8)`), a slice's paths are past the
command-line budget, the diff grew after the pass planned its readers, or a
standalone `render` was asked for a reader the pass would slice (`slices=fits=<n>`:
run it through the pass manifest). `pass`, `stage` and `render` read each reader's
diff once before writing anything, and stop (exit 3, nothing written) rather than
hand a reader more than it can read. The line names the reader, its bytes, the
five largest top-level folders (`top=<dir>:<bytes>`) and the base policy commit.

**Fix.** The line prints the fix for where the base policy stands:

- **`slices=fits=<n>`:** the diff fits in slices, so nothing is wrong with the
  policy. A standalone `render` never slices: run the reader through the pass
  manifest instead. If the diff grew after the pass planned its readers, start a
  fresh pass under a new `--pass` and `--out`, which plans the slices again.
- **No key:** copy the printed JSON (`{"review_exclude_paths":[…],"min_gstack_version":"…"}`)
  into `.gstack/ship-policy.json` on the base as its own PR. A lane cannot land on
  the base itself: ask the repo owner or the coordinator. Once it merges, bring
  the base into the branch and rerun once; if it is still over, split the PR.
- **The branch declares the key but the base does not:** only the base copy
  applies; land that hunk on the base first, as above.
- **A pattern keeps too many files** stops the plan with
  [`REVIEW_EXCLUDE_KEEP_TOO_LARGE`](#review-exclude-keep-too-large) before any reader runs.
- **Still over after exclusion:** add the printed folders to the base policy, or
  split the PR. The fix only suggests data, log and binary folders, never `docs/`
  (the report is what the reviewer is there to read), and when the printed folders
  would take the base list past 256 patterns or its 24,000-byte pathspec budget it
  prints no JSON and asks for the existing patterns to be merged under fewer
  folder globs instead. When published data under a pattern is kept as `code`
  (`REVIEW_EXCLUDE_KEPT: code …` on `.patch`, `.sha256` or extension-less files),
  add [`review_content_patterns`](../../docs/ship-policy.md#review-content-patterns) for it. Files kept only for a secret line already count as their
  excerpts ([secret-line excerpts](../../docs/ship-policy.md#secret-line-excerpts)), and so
  do allowlisted data files kept only for gate tags ([gate-tagged data
  excerpts](../../docs/ship-policy.md#gate-tagged-data-excerpts)); one in `DIFF_KEEP:` is
  kept for another reason, and one the excerpt could not be built for moves to
  the reader's keep command and counts whole. The line's `files=` field and the
  fix name the largest files left; a name holding a space, a comma or a colon is
  quoted in `files=`.

There is no override flag. See [the review ceiling](../../docs/ship-policy.md#review-diff-ceiling).

<a id="review-exclude-keep-too-large"></a>
### `REVIEW_EXCLUDE_KEEP_TOO_LARGE`

**Meaning.** A `review_exclude_paths` pattern on the base matches files review
must keep, and so many of them that the command readers run to read them
(`DIFF_KEEP:`) would pass 24,000 argument bytes, under Windows' command-line
limit. `gstack-review-plan` stops (exit 3, nothing planned) instead of dropping
the pattern and handing readers the whole folder. The line names the pattern,
the base commit, the kept count with each keep reason
(`code:1319,named-by-code:2`) and the bytes.

**Fix.** Look at the reasons:

- **`code` on published data** (`.patch` files, `MANIFEST.sha256`,
  extension-less licence texts): add the same folder to
  [`review_content_patterns`](../../docs/ship-policy.md#review-content-patterns) beside the
  pattern on the base, as its own PR. Once it merges, bring the base into the
  branch and rerun once.
- **Real code or another keep reason:** narrow the pattern so it covers only
  the data, or split the PR.

There is no override flag.

<a id="review-diff-unreadable"></a>
### `REVIEW_DIFF_UNREADABLE`

**Meaning.** git could not read a reviewer's diff, so the pass stopped (exit 1)
before writing a manifest or a brief. `reason=timeout` means `git diff` ran past
`timeout_ms` (120,000 ms; fixed, no flag); `reason=git-exit` gives git's exit code.
The line carries the diff base, git's first stderr line with remote URLs
replaced by `<url>`, and `log=`, a file under the run directory holding git's whole
stderr, redacted the same way. It is also printed when git cannot list the
files `review_exclude_paths` matches.

**Fix.** By reason: a timeout, rerun once unchanged, then split the PR or
exclude its largest data folders on the base; git exit 128 (a missing object or
an unfetched base), `git fetch origin <base>` and rerun once; anything else, stop
and ask a person with the log file.

<a id="review-plan-stopped"></a>
### `REVIEW_PLAN_STOPPED`

**Meaning.** `gstack-review-plan` did not finish inside its limit, so it printed
no plan, or `gstack-review-dispatch pass` (which runs it before it writes a
manifest) or `gstack-review-dispatch render` (which runs it for the base
policy's `review_exclude_paths` before it writes a brief) stopped without
dispatching a reader (exit 1 either way). The line names the step (the plan
command), `reason=timeout` with `timeout_ms`, `reason=signal` with the signal
when something else killed it, or `reason=spawn` when it could not start. Before
this line existed, a plan that ran past the limit was killed with no output
(GST-1442).

**The limit.** 180,000 ms (3 minutes) by default. Set
`GSTACK_REVIEW_PLAN_TIMEOUT_MS` to a whole number of milliseconds to change it,
for example `GSTACK_REVIEW_PLAN_TIMEOUT_MS=600000` for 10 minutes. The plan run
by itself, `gstack-review-dispatch pass` and `render`, and
`gstack-ship-preflight` all read the same variable, so set it once in the
environment /gstack-ship runs in. An empty value, `0`, a negative number or anything
that is not a number is ignored and the 180,000 ms default applies; a fraction
is rounded down. `timeout_ms` in the line shows the limit that was actually used,
so `timeout_ms=180000` after you set the variable means it did not reach the
process.

**Large repositories should set it.** The plan's time grows with the number of
tracked files: on a 301,669-file repository it took 255 to 316 seconds on a
2-core machine, so every /gstack-ship there stopped at the default before any reviewer
ran (GST-3398). If `git ls-files | wc -l` is in the hundreds of thousands, set
the limit to about twice the plan's measured time (`time gstack-review-plan
--base <base>` with the variable set high) before running /gstack-ship.

**Fix.** Rerun once unchanged. If it stops again with `reason=timeout` on a large
repository, set `GSTACK_REVIEW_PLAN_TIMEOUT_MS` as above and rerun; otherwise
report the line and the repository's file count (`git ls-files | wc -l`) to your
Captain. For `reason=signal`, check the machine's free memory first.

<a id="review-exclude-reference"></a>
### `REVIEW_EXCLUDE_REFERENCE`

**Meaning.** Informational, never a stop. A kept code file names a folder that
`review_exclude_paths` excludes (for example the harness that writes
`receipts/`). A folder reference does not keep files; only a full file path
does, so readers see that code without the files it reads.

**Fix.** Nothing for the review itself. If the code's correctness depends on the
excluded files, narrow the pattern on the base so they stay in the diff.

<a id="fetch-violation"></a>
### `FETCH_VIOLATION`

**Meaning.** A reader broke [the fetch rule](../../docs/review-policy.md#what-readers-may-fetch):
between the start and the end of one review stage, a git repository with a
network remote, or a file of 100 MB or more, appeared under the workspace, home
or the temp dir. `gstack-review-dispatch sweep --phase end` prints one line per
path (`kind=repo|download`, the remote, the size and the stage's readers). Capy
exposes no reader id, so the stage is the unit: every reader of that stage is
quarantined. Its reply moves to `<out>/quarantine/` (mode 0600), its findings
leave `merged.jsonl`, and it never reaches the Red Team, the judge, the
returned output or PR text. `verify` prints `FETCH_VIOLATION:` and refuses
until the stage has rerun and swept clean. A test run's fixtures (a root
carrying `.gstack-test-fixture`, a repository whose remote resolves to a local
path through `url.<base>.insteadOf`, or a repository whose remotes are strictly
parsed `http://`/`https://`/`git://` loopback URLs on `127.0.0.1`, `localhost`
or `[::1]`), the checkout's own native build output at a
path its committed root `.gitignore` names exactly, and a byte-identical copy
(size and SHA-256) of the runtime the sweep runs on print
`FETCH_IGNORED:` and never count.
Capy's `~/.capy/drive` is never walked, and the drive sync database under
`~/.capy/drive-engine` (`state.db` and its `-wal`, `-shm` and `-journal` files)
is ignored, so that database growing past 100 MB is not a violation. Any other
new big file or repository under `~/.capy/drive-engine` still is.

**Fix.** Nothing to rerun by hand: the pass plans one fresh attempt per slot
(`RERUN:`, readers named `<reader>#2`; not a review round) and the pass program
dispatches them next. Each path gets a `KEEP:` line and never a delete command:
the sweep goes by time alone, and no transcript can tie a path to a reader, so a
clone another process on the machine made in the same window looks the same.
Inspect each path and leave it alone, then write a decision-trail row and tell
your Captain. A sweep that hit its bounds (depth 6, 200,000 entries or 20 seconds)
prints `FETCH_SWEEP: partial`, a note that is never a refusal.

<a id="fetch-rerun-blocked"></a>
### `FETCH_RERUN_BLOCKED`

**Meaning.** A path a stage's first attempt found (a `FETCH_VIOLATION:` line)
still exists when that stage's rerun, or any other stage of the same pass
(Step 11's voices included), starts. A reader could open that clone or
download and still sweep clean, so no reader is dispatched, the pass stops
(exit 3) and `verify` keeps refusing with the first attempt's
`FETCH_VIOLATION`.

**Fix.** Stop and report the printed path to your Captain. Leave it alone: no
transcript ties it to a reader, so never move or delete it yourself. Once the
path is gone, rerunning the same pass program resumes the rerun from its
manifest.

<a id="fetch-rerun-spent"></a>
### `FETCH_RERUN_SPENT`

**Meaning.** The stage's one rerun fetched too, so the pass stopped (exit 3).
Its readers are quarantined like the first attempt's, nothing they wrote is
merged, and `verify` refuses. Running the same pass program again stops at
once: it starts no later stage (no Red Team beside the kept paths) and returns
no reader output.

**Fix.** Deal with the paths the `FETCH_VIOLATION:` lines name as above. Then
find out why readers keep fetching (a brief or a checklist that sends them to
another repository, or a sealed path the policy does not list yet) and start a
fresh pass under a new `--pass` and `--out`. A third attempt is never automatic.

<a id="collect-same-family"></a>
### `COLLECT_SAME_FAMILY`

**Meaning.** `gstack-review-dispatch collect` refused the second-model review
because its model is the same family as the lane's own model (a Claude reader
checking a Claude lane, for example). The model comes from `--outside-model` or
the reply's closing `OUTSIDE_STATUS: ... model=<id>` line, the lane's from
`--native-model`, and each family from its model id. Nothing was merged: a
same-family read is one voice, never second-model coverage (GST-4140).

**Fix.** Rerun the review on a model from another family (Codex or an OpenAI or
Google subagent beside a Claude lane). When no other family can run, write a
file that holds only the reason, not the reply, and collect it with
`--unavailable '<reason>'`. Missing second-model coverage is recorded as
unavailable and never blocks shipping.

<a id="outside-voice-record-withheld"></a>
### `OUTSIDE_VOICE_RECORD_WITHHELD`

**Meaning.** `gstack-review-dispatch verify` found a dirty ledger (a row above
the verdict line is not `MATCH`, or `VERIFY: dirty`), so it did not print
`OUTSIDE_VOICE_RECORD:`, and `--outside-voice-out` removed any saved file. A record from a
ledger that does not verify would not prove who read the diff.

**Fix.** Fix the rows `verify` printed (resend a mismatched brief, collect a
missing reply, rerun judge), then run `verify` again. Once it prints
`VERIFY: clean`, it prints the record, and `/gstack-ship` Step 19 passes the
saved file to `gstack-ship-receipt write --outside-voice`. Never write the
record by hand.

<a id="execution-unknown"></a>
### `EXECUTION_UNKNOWN`

**Meaning.** `gstack-autoplan` recorded a dispatch intent for an attempt (the
prompt was handed to a reviewer) but no terminal record followed: no `submit`,
no cancellation. The runner was killed, or the parent never came back. The
provider may have finished and charged; snapshot hashes prove which input was
sent, not whether the review completed. The spend ledger keeps the attempt's
reservation.

**Fix.** If the reviewer finished, submit its result with the same attempt id
(`gstack-autoplan submit --out <dir> --phase <p> --voice <v> --result <file>
--model <id> --attempt <id>`); a late result is still bound. If it did not,
redispatch explicitly with `gstack-autoplan next --out <dir> --redispatch
<attempt>`. `resume` and `next` never redispatch an ambiguous attempt on their own.

<a id="run-locked"></a>
### `RUN_LOCKED`

**Meaning.** Another `gstack-autoplan` process holds `<dir>/run.lock` (pid,
host and start time are in the file). Every mutating command takes the lock
for its duration, so two writers never interleave.

**Fix.** Wait for the owner to exit. If its pid is gone (a killed runner),
`gstack-autoplan resume --out <dir>` takes ownership and reconciles open
attempts; a lock whose pid is alive is never stolen.

<a id="run-not-initialized"></a>
### `RUN_NOT_INITIALIZED`

**Meaning.** The `--out` directory has no `run.json` written by
`gstack-autoplan`, so `submit`, `status`, `answer` and `resume` have nothing to
act on.

**Fix.** Start the run with `gstack-autoplan next --plan <file> --out <dir>`;
the first `next` initializes the run (restore point, active plan, manifest).

<a id="phase-not-awaiting"></a>
### `PHASE_NOT_AWAITING`

**Meaning.** `submit` named a phase or voice that is not waiting for a result:
the phase is already closed, not yet opened, or the voice already has a bound
result.

**Fix.** Run `gstack-autoplan status --out <dir>` and submit for the attempt
the last `next` printed (`ATTEMPT: ... phase=<p> voice=<v>`).

<a id="ceo-only-conflict"></a>
### `CEO_ONLY_CONFLICT`

**Meaning.** `gstack-autoplan next --ceo-only` was combined with `--ui`,
`--developer-tool` or `--agent-primary` (on the command line or in the plan's
`gstack-autoplan-scope` marker), each of which adds a phase a CEO-only run
never opens; or the marker names `--ceo-only` (the mode is a command-line
choice for one run, so a plan can't pin it); or the plan is `<out>/ceo-review.md`
(directly, through a symlink or a hard link), the report the run would write
over it. The finish checks that last case again before it writes the report.

**Fix.** Drop the conflicting flag (or the marker token), move the plan out of
the report path, or run the full review without `--ceo-only`.

<a id="ceo-only-after-init"></a>
### `CEO_ONLY_AFTER_INIT`

**Meaning.** `next --ceo-only` named a run directory that already holds a full
review run. A run keeps the mode it started with.

**Fix.** Start the CEO-only run in a new `--out` directory, passing
`--ceo-only` on its first `next`.

<a id="ceo-only-no-gate"></a>
### `CEO_ONLY_NO_GATE`

**Meaning.** `answer`, `recommend` or `revise` was run on a CEO-only run, or
`gstack-approvals import` was pointed at one. A CEO-only
run writes no gate, ends `status=reviewed` and is never approved, so there is
nothing to answer, change or import. (`budget` and `close --deferred` still
work: they are how a budget-stopped CEO-only run recovers.)

**Fix.** Read `<run dir>/ceo-review.md`. For a gate and an approval, start a
full review in a new directory: `gstack-autoplan next --out <new dir> --plan
<file>` without `--ceo-only`.

<a id="shadow-before-answer"></a>
### `SHADOW_BEFORE_ANSWER`

**Meaning.** `gstack-autoplan shadow` skipped a gate revision whose plan
approval (`p1`) is unanswered or was answered `c` (interrogate). The export
pairs each hidden prediction with the owner's answer, so a revision he has not
answered has nothing to pair it with. Answered revisions of the same run still
export; the command exits 3 only when nothing was exported.

**Fix.** Answer the gate (`gstack-autoplan answer --out <dir> --gate-rev <n>
...`), then run `gstack-autoplan shadow` again. See
[Shadow mode](../../docs/unattended.md#shadow-mode).

<a id="attempt-mismatch"></a>
### `ATTEMPT_MISMATCH`

**Meaning.** The `--attempt` id is not the open attempt for that phase and
voice, or that attempt was already submitted. A result is bound exactly once;
a second submit of the same attempt is refused rather than overwriting the
first.

**Fix.** Pass the attempt id printed by `next` for this voice. To replace a
bound result, reopen the phase through `answer` (a scope-changing choice) or
start a new run.

<a id="result-receipt-missing"></a>
### `RESULT_RECEIPT_MISSING`

**Meaning.** The result file does not begin with the full-read receipt the
prompt asked for: `INPUT: <phase> <snapshot sha256>`. Either the reviewer did
not read the prompt file through EOF, or the result belongs to a different
snapshot (the plan changed between dispatch and submit).

**Fix.** The reviewer's first line must be the INPUT line from its prompt
file. If the plan changed, run `next` again for a fresh snapshot and
redispatch; a result for an older snapshot is never bound to the current phase.

<a id="result-findings-missing"></a>
### `RESULT_FINDINGS_MISSING`

**Meaning.** The result has no valid canonical findings block. Every reviewer
returns, beside its prose, one fenced block:

````
```gstack-findings
{"severity":"High","title":"...","file":"lib/x.ts","line":12,"fix":"..."}
```
````

one JSON object per line with at least `severity` (`Critical`, `High`,
`Medium`, `Low`, `Informational`) and `title`. An empty fence means the
reviewer found nothing; a missing fence or a malformed row means the result
cannot be reconciled and is refused.

**Fix.** Ask the reviewer for the fence (the prompt names it), or add the rows
from its prose yourself and submit again. Reconciliation runs on these rows,
not on the prose; a prose-only review has no completeness check.

<a id="model-family-conflict"></a>
### `MODEL_FAMILY_CONFLICT`

**Meaning.** The outside voice's model is in the same family as the native
reviewer (both Anthropic, both OpenAI, ...), or its family cannot be
determined from the id. Two voices from one family are one voice; the record
says which was which.

**Fix.** Run the outside voice on a model from another family and pass its id
with `--model`. Families recognized: anthropic, openai, google, xai, deepseek,
qwen, zai, moonshot, meta, mistral, minimax. An id the table cannot classify
is refused; name the model fully (`openai/gpt-6.3-astra`, not `astra`).

<a id="spend-cap-exceeded"></a>
### `SPEND_CAP_EXCEEDED`

**Meaning.** `spent + reserved + next_estimate` would exceed `--spend-cap`.
The ledger (`<dir>/spend.json`) counts unsettled reservations and unknown
charges at their reservation, so a crashed attempt keeps its cost held until
it is settled or released.

**Fix.** Raise `--spend-cap`, settle attempts whose actual cost is known
(`submit --usage-usd <n>`), release attempts that never ran (`gstack-autoplan
release --attempt <id>`), or stop here. Host-dispatched subagent spend is
`unknown`, never zero.

<a id="consensus-missing"></a>
### `CONSENSUS_MISSING`

**Meaning.** `next` for the Eng phase found a closed prior phase without its
consensus record (`<phase>-consensus.md` plus its reconciliation rows), so the
Eng prompt would be sent without that phase's summary.

**Fix.** `gstack-autoplan resume --out <dir>` re-closes the phase through
reconciliation. The Eng dispatch is refused until every closed phase has its
summary; it is never sent partially.

<a id="outside-runner-unavailable"></a>
### `OUTSIDE_RUNNER_UNAVAILABLE`

**Meaning.** `gstack-outside-voice run --runner <r>` cannot run here:
`codex-cli` found no `codex` binary or no login, `api` found neither
`OPENAI_API_KEY` nor `ANTHROPIC_API_KEY` for the model's family, or
`host-subagent` was called without `--result <file> --model <id>`. When
another runner is configured (`--fallback` or `GSTACK_OUTSIDE_RUNNER`), the
line reads `codex-cli unavailable; using <runner>` and the review proceeds on
that runner; it is a full outside voice, not a degraded one. With no other
runner, this is missing coverage.

**Fix.** `gstack-codex-login` logs Codex in from `OPENAI_API_KEY`
(unattended machines); or set the API key and pass `--runner api`; or run the
review on a cross-family subagent and submit its file with `--runner
host-subagent --result <file> --model <id>`.

<a id="reality-row-missing"></a>
### `REALITY_ROW_MISSING`

**Meaning.** `gstack-plan-reality check --phase <p> <review>` found no
`REALITY: <row> …` line for a row the review must carry (every tier 1 row:
`premise-table`, `already-done`, `surface-check`, `binding-decisions`,
`numbers`, `deferred-asks`, `pr-count`; plus the tier 2 rows whose scope was
passed with `--scope`), or a tier 1 row was marked `n/a`. The check prints
`PLAN_REALITY: phase=<p> rows=<n>/<m> missing=<ids> verdict=<v>` and exits
`1`. In an unattended run the verdict is `incomplete` and the phase does not
close; interactively it is `repair`: produce the missing rows and re-check, at
most twice, then warn at the gate with each row still missing.

**Fix.** `gstack-plan-reality rows --phase <p> [--scope <csv>]` prints each
row's check. Work it and end the review with one line per row,
`REALITY: <row> pass|finding <summary> <file:line>`.

<a id="reality-receipt-missing"></a>
### `REALITY_RECEIPT_MISSING`

**Meaning.** A `REALITY:` line names its row and status but carries no
receipt. A receipt is `path:line`, `path:line-line` or a commit sha; it is what
makes the row a check rather than a claim.

**Fix.** Add where the check was made to the line, for example
`REALITY: already-done pass 0 hits since 2026-10-09 for bin/gstack-doctor 91bbd9e`
or `REALITY: surface-check finding bun upgrade --version absent on 1.3.14 bin/gstack-capy-install:52`.

<a id="office-hours-probe-refused"></a>
### `OFFICE_HOURS_PROBE_REFUSED`

**Meaning.** The office-hours spec reviewer may check a cited flag with
`gstack-office-hours-review probe --help <command> [<subcommand>]`, and nothing
else runs. The command must be a gstack bin or one of the listed read-only CLIs
(git, gh, bun, node, npm, pnpm, yarn, jq, rg, python3, uv, go, cargo, make,
docker, claude, codex, gemini), found on PATH outside the repository; a gstack
bin must handle `--help`. Subcommand words are allowed for git, gh,
docker, cargo, go, npm and uv (one word for git, cargo and npm; up to two for gh, docker, go and uv), each from that CLI's list of built-in names in
`lib/office-hours-probe.ts`; words that run a named program, script, image or
extension (`uv run`, `docker run`, `go test`, `npm exec`, a gh extension) are
refused. The probe never runs a shell or a repository-local program (PATH
entries inside the repository are dropped), closes stdin, runs in an empty
temporary directory, passes no keys or tokens in its environment and stops after
10 seconds.

**Fix.** Nothing to repair. The claim stays unverified, not disproved; check it
from the command's source or docs in the repository instead.

<a id="tasks-supersede-refused"></a>
### `TASKS_SUPERSEDE_REFUSED`

**Meaning.** `gstack-tasks` refused a task list. Either `add` found a line in
the rows file (`.gstack/tmp/tasks-<phase>-rows.jsonl`) that is not a valid
task or disposition, or it leaves a task from the branch's earlier list neither
carried nor closed (the error names each `<run_id>/<id>`), so nothing was written; or `supersede` was asked to retire the earlier lists
but the new list (`--keep`) is missing, outside the tasks directory, has a
malformed line, or holds a row for another phase or branch, so nothing was
moved and both lists stay live.

**Fix.** Fix the line the error names in the rows file (`gstack-tasks --help`
shows both row shapes), and rerun `gstack-tasks add --phase <phase>`.

<a id="reality-receipt-unresolved"></a>
### `REALITY_RECEIPT_UNRESOLVED`

**Meaning.** `gstack-plan-reality check` opened a receipt and it is false in
the checkout: the file is missing, it is a directory or a dangling link, the
line is 0 or the range runs backward, or the cited line is past its end. The `RECEIPT_UNRESOLVED: <row> <receipt> <reason>` line names each
one. A receipt the checkout cannot judge (a path outside every root, a bare
file name no root has, a sha a shallow clone lacks) prints
`RECEIPT_UNVERIFIABLE:` instead and never blocks.

**Fix.** Open the file and cite the line that holds the evidence. When the
evidence lives in another checkout, run `check` with `--root <dir>` for it
(repeatable; the default is the git top level of the working directory).

## Pre-gate: generated-file registry, gstack-pregate, issue links

Both tools read their pin file (`.gstack/generated.json`, `.gstack/pregate.json`)
from `origin/<base>`, never the working tree, and run repo-declared commands only
under `--allow-repo-commands` or inside `/gstack-ship`. When the base carries no
`.gstack/pregate.json`, `gstack-pregate run` reads
`<state root>/projects/<slug>/pregate.json` instead (outside the repository; see
docs/pregate.md for the state root and slug).
Details: docs/pregate.md.

<a id="regen-registry-invalid"></a>
### `REGEN_REGISTRY_INVALID`

**Meaning.** `.gstack/generated.json` is not valid JSON, has an unknown key, a
missing `id`/`inputs`/`outputs`, or a duplicate id.

**Fix.** `gstack-regen validate` prints every error with its JSON path; compare
with `gstack-regen init --explain` and fix the file on the base branch.

<a id="regen-containment"></a>
### `REGEN_CONTAINMENT`

**Meaning.** A registry glob escapes the repository (`..`, absolute, more than 64
per list) or a command is not one line under 512 bytes.

**Fix.** Repo-relative globs only; one line per command.

<a id="regen-stale"></a>
### `REGEN_STALE`

**Meaning.** A registered output differs from what its command produces in a
scratch `git worktree` of the current tree: the output is stale or hand-edited.

**Fix.** Run the printed command (`gstack-regen write --only <id>` does it in
place) and commit the outputs. Never hand-merge a generated file: on a conflict
take either side, then regenerate.

<a id="regen-command-failed"></a>
### `REGEN_COMMAND_FAILED`

**Meaning.** A registered command exited non-zero in the scratch worktree.

**Fix.** Run it by hand in the repository and read its output; the scratch
worktree has no `node_modules` of its own, so a command that needs them must
reference the repository's (gstack's entries do through `bun run`).

<a id="regen-deps-missing"></a>
### `REGEN_DEPS_MISSING`

**Meaning.** A registered command exited 0 and its outputs differ from the
committed ones, but `package.json` declares dependencies and the repository has
no `node_modules`, so the scratch worktree ran the generator without them. The
difference may come from the missing dependencies rather than stale files, so
the entry is reported as unverified, not `REGEN_STALE`.

**Fix.** Run the printed install command (`bun install`, or the one matching the
repository's lockfile), then rerun `gstack-regen check` or the pre-gate.

<a id="pregate-gstack-too-old"></a>
### `PREGATE_GSTACK_TOO_OLD`

**Meaning.** `.gstack/pregate.json` uses a key this gstack does not know, and
the same tree's `.gstack/ship-policy.json` sets `min_gstack_version` above this
gstack. The key belongs to a newer gstack (one a later release adds), so the
line reads `needs gstack >= <version>; upgrade`. The policy still refuses,
exactly as `PREGATE_CONFIG_INVALID` would. Only a gstack that has this check
prints it; one released before it (1.94.0.0 included) reports the same key as
`PREGATE_CONFIG_INVALID`.

**Fix.** Upgrade gstack on this machine to at least the version named
(`bin/gstack-upgrade`, or the session install with `--for <skill>`), then
rerun. A repo adopting a new key raises `min_gstack_version` first, so an older
gstack that has this check prints this instead of a generic invalid-config
error.

<a id="pregate-config-invalid"></a>
### `PREGATE_CONFIG_INVALID`

**Meaning.** `.gstack/pregate.json` has an unknown key, a wrong type, a glob
that escapes the repository, a runner without `{files}`, or `secrets` in `warn`.
The user-owned `<state root>/projects/<slug>/pregate.json` also refuses when it
sets `sealed`, `price_file`, a non-empty `run_profiles` or `remote_gate_runs`
(all read only from the base branch's copy) or exists but cannot be read (a
dangling symlink on its path counts).

**Fix.** `gstack-pregate validate`. `secrets` and required-lane obligations
cannot be downgraded; every other check id in `warn` is honoured only from the
base branch's copy or the user-owned file. For the user-owned file, edit it
directly at the path the message names. A user file inside the repository, or
reached through a symlink into it, is ignored rather than read (`--explain`
names it). An unknown `sealed` key that a newer gstack defines (such as
`allow_paths`, `case_insensitive`, `label_keys` or `identifier_keys`) means this machine's gstack is older than
the policy: upgrade gstack here, and raise `min_gstack_version` in the
repository's `.gstack/ship-policy.json` before landing such a key.

<a id="pregate-secrets"></a>
### `PREGATE_SECRETS`

**Meaning.** `gstack-redact` found a HIGH finding, or a MEDIUM finding in the
`secret` category, in the lines this branch adds.

**Fix.** Rotate the credential, remove it from the added lines (history
included), rerun. Not downgradable. A benign finding (a dummy token, a run id
read as a phone number, a vendor's public key) is named in the policy's
`allowlist` by finding id or non-secret category with a path glob or an
anchored pattern and a reason ([docs/pregate.md](../../docs/pregate.md#allowlist));
`env.value`, the whole `secret` category and `engine.*` never. A vendored file
is pinned by its SHA-256 instead ([docs/pregate.md](../../docs/pregate.md#allowlist-pins)); when a
row says a pin did not apply, the file changed or could not be trusted: re-pin it
with `gstack-pregate pin` and land the entry on the base branch first, or fix the
reason the row names.

<a id="pregate-pin-refused"></a>
### `PREGATE_PIN_REFUSED`

**Meaning.** `gstack-pregate pin` would not print a pin entry: a named file is
outside the repository, untracked, edited but not committed, flagged
assume-unchanged or skip-worktree, converted by `.gitattributes`, not a plain
file, or it holds a configured credential's value (`env.value`), a scanner
refusal, or a provider-format key or private key not named with `--accept`.

**Fix.** Do what the detail names: commit the file, clear the flag or the
conversion, remove a real credential, or, for a placeholder or test key you
have read, rerun with `--accept <id>` ([docs/pregate.md](../../docs/pregate.md#allowlist-pins)).

<a id="pregate-strays"></a>
### `PREGATE_STRAYS`

**Meaning.** A file was added at the repository root, in a new top-level
directory, or under a scratch name (`zz-*`, or `tmp` or `scratch` as the whole
name stem, optionally numbered: `tmp.js`, `tmp2.js`, `tmp_1.txt`, `scratch.md`,
but not `tmp-watch.js`, `tmpfs-mount.js`, `scratchpad.ts` or `tmp-repro.ts`) or an editor
leftover name (`*.orig`, `*.rej`, `*.swp`, `*.swo`, `*.bak`, `*.tmp`, `*~`,
`.DS_Store`, `Thumbs.db`).

**Fix.** Delete or move it. An intentional root file goes in `strays.allow`.

<a id="pregate-literals"></a>
### `PREGATE_LITERALS`

**Meaning.** A changed exported constant (or a named timeout/retry literal) still
appears with its old value in a test file the branch did not update — nightly-
and Heavy-only files included.

**Fix.** Update every listed `file:line`, or keep the old value. When a test
keeps the old value on purpose (the refused input after a minimum version goes
up), mark that line: `// pregate-literal: NAME=<old value> <reason>` on the line
or on the comment line directly above it. The marker waives only that line, and
the check lists it as `waived:`. Don't use `warn: ["literals"]` for this, since
that turns the check off for every constant. A JSON file can't hold a marker,
so the check only counts JSON values tied to the constant's name; a listed JSON
line really pins the old value, so update the golden.

<a id="arg-limit"></a>
### `PREGATE_ENVIRONMENT` with `environment: arg-limit — E2BIG` (or `Argument list too long`)

**Meaning.** A command gstack started had a command line or environment over
the system's limit, so it never ran and no test was counted. Linux caps one
argument at 128 KiB and a whole command line plus environment at about 2 MiB,
macOS caps the total at 1 MiB, and Windows caps a command line at 32,767
characters. Git Bash on Windows keeps only the first 8,186 characters of a
`bash -c` command, so gstack refuses a longer one with `argument list too long
for Git Bash` instead of running it cut off (#4773). The usual trigger is a long file list: thousands of selected test
files put into one argument.

**Fix.** gstack keeps file lists out of single arguments: a local lane splits
its files into runner processes of about 96 KB each (under 8,186 characters on
Windows), and
the `test_backend` command for the remote gate passes them in a setup script
(docs/pregate.md#remote-gate). So this cause is a gstack bug: report it with
the `environment:` line and the lane or command it names. Until it is fixed,
run the lane remotely (push and let CI's full run carry it, or
`gstack-pregate --remote`), or select fewer files. When the environment, not
the file list, is what's large, unset the big variables before the run.

<a id="pregate-no-lane"></a>
### `PREGATE_NO_LANE`

**Meaning.** A touched source file maps to no test through static imports,
repo-path string literals, the `bin/<name>` → `test/<name>*.test.ts` convention
or a `dependencies` declaration (in a Django project, also the files Django
loads by name: settings strings, `include()`, app migrations, admin, templates
and static files). That is a failure, not a pass. Markdown no
test depends on is a docs/no-tests empty lane and is not this error, whether
or not the name says plan, evidence or redproof. A test that reads one of
those files (a quoted path or a `join()` of path segments) still selects that
test. An unmapped source or code file still fails. A file under a test
directory is not this empty lane. Images, fonts and media, and
allowlisted tool config no test names, are the assets-and-tool-config empty lane,
not this error.
A release manifest the branch only re-stamped is not this error either: when a
touched `*.json`, `*.plist`, `VERSION` or `VERSION.txt` file differs from the
merge base in nothing but its version values, `lanes` waives it as
version-stamp-only and prints `version-stamp-only (no lane needed): <files>`.
The exact per-kind rule (the document's top-level `version` in JSON of the
same shape and text, the two bundle version keys in a plist, one bare version
in a VERSION file) is in [docs/pregate.md](../../docs/pregate.md#gstack-pregate). A
restamp PR on a base whose policy declares no lane for its manifests (gbrain's
`release:restamp` and its plugin manifests) therefore passes without a
policy change. A manifest whose description, keys, key order, nested
versions, line endings or any non-version byte changed, one under a test,
fixture, golden, `.gstack/` or workflow tree, or one added, deleted, renamed
or re-moded, is still this error; `--explain` prints `not version-stamp-only (<reason>)`
for it.
A test the branch removed is usually not this error either: a deleted or
renamed JS, TS, Python, Dart or bats test that nothing remaining imports prints
`removed (no lane owed): <path> — <why>` instead. It runs the tests of files
that still name it, and a deleted test runs its owning suite or says
`coverage removed: <file> has no remaining test`. These are still this error:
a removed test that remaining code imports or that a file with no test still
names, a removed test that a symlink the branch keeps still points at, a deleted or renamed Go or Ruby test, a deleted test whose merge-base
text cannot be read (a symlink, invalid UTF-8, over 1 MiB), any other removed
path (a renamed source file's old name included), and a modified file whose
only test the branch deleted. `--explain` prints the reason as `<path>:
removed, but …` (`<path>: removed test whose merge-base text could not be
read …` for an unreadable deleted test).

**Fix.** Add a test that names the file, or declare its lane (an explicit `[]`
for files with no behaviour) under `dependencies` in `.gstack/pregate.json` (or the user-owned file the message names).
Other non-Markdown documentation goes in `empty_lanes` on the base branch.
Dart files under `integration_test/` or `test_driver/` need a device, so pregate
never runs them: declare `"**/integration_test/**": []` (and
`"**/test_driver/**": []`) under `dependencies` on the base branch and let CI run
them. A `[]` declaration added only on the branch is refused under
`--policy-from head` ([`PREGATE_HEAD_POLICY_LOOSENS`](#pregate-head-policy-loosens)),
so land it in its own PR first.
With no policy anywhere (no base copy, no user-owned file), or a policy with no
`dependencies`, `empty_lanes`, `selection` or `local` key (a timeout-only file), an unmapped file is
the warning [`PREGATE_NO_POLICY`](#pregate-no-policy) with a starter policy
printed, not this error. Under `warn: ["lanes"]` it is a `warn` with this code,
given only after the selected tests ran green (a red lane is still
`PREGATE_LANE_FAILED`); `gstack-pregate init` writes that draft and lists the
files it could not place. `--explain` prints every mapping and why. For a file with no lane it also prints the import
specifiers in test files that resolved to no repo file (for example a
`tsconfig.json` `paths` alias such as `@/lib/x` whose target is missing) and any
`extends` hop that was not followed (only relative `extends`, at most 4 hops). If
a test does cover the file, declare it under `dependencies`; if the resolver
should have found it, report the specifier as a resolver gap.

<a id="pregate-no-lane-own-policy"></a>
**The branch adds the lane itself.** A branch that edits `.gstack/pregate.json`
to give its own new files a lane still gets this error: pregate reads the policy
from `origin/<base>` (or the user-owned file), never from the branch, so a
branch cannot loosen its own gate ([trust boundary](../../docs/pregate.md#trust-boundary)).
That is intended, and pregate never switches to the branch's copy on its own.
The fix line then opens `this branch edits .gstack/pregate.json, but the policy
comes from origin/<base>@<sha>:.gstack/pregate.json so a branch cannot loosen
its own gate, and a lane it adds counts only once it is on <base>` and names the
two routes:

1. Land the policy change in its own PR first (the reviewed route), then merge
   the base into this branch and rerun.
2. Rerun with `--policy-from head --allow-repo-commands` (in /gstack-ship,
   `gstack-ship-preflight --tests-only --policy-from head`). The run uses the
   trusted policy plus the lanes the branch adds, and its record says
   `policy head (unreviewed)`, so a reviewer sees that the gate ran under a
   policy nobody has reviewed yet; `gstack-ship-queue` never accepts a
   head-policy run as a remote mirror. A head policy that does anything but add
   test lanes is refused ([`PREGATE_HEAD_POLICY_LOOSENS`](#pregate-head-policy-loosens)).

An allowlist entry or a `[]` declaration the branch adds to its own
`pregate.json` counts only once it is on the base.

/gstack-ship's own reruns on the final tree (`gstack-ship-release accept`, and
`finish` when it reruns the whole pregate) pass `--policy-from head`
themselves when the branch's copy differs from the one it forked from in
nothing but added test lanes and `.gstack/generated.json` matches the base
tip's, and print `POLICY: head (unreviewed) …`; any other difference keeps the
base policy and prints `POLICY: base … (the branch's copy <what differs> …)`
([accept's policy choice](../../docs/pregate.md#accept-head-policy), GST-1595).

<a id="pregate-head-policy-loosens"></a>
### `PREGATE_HEAD_POLICY_LOOSENS`

**Meaning.** Under `--policy-from head`, the branch's `.gstack/pregate.json`
does more than add test lanes over the trusted policy (the base branch's copy,
or the user-owned file when the base has none). The message lists each
difference: a `dependencies` glob removed, a test dropped from a glob, a new
`[]` declaration, a deleted file, or another key (`runner`, `guards`, `warn`,
`allowlist`, `timeout_s`, `remote_gate`, ...) that differs. A branch behind
its base is compared with the copy at its merge base, so a lane the base added
later is not a difference. Nothing ran and no record was written.

**Fix.** Keep every key of the trusted policy as it is and only add
`dependencies` globs with at least one test, or tests on an existing glob. Land
any other change, a `[]` declaration included, in its own PR on the base branch
first, then merge the base into this branch and rerun.

<a id="pregate-lane-failed"></a>
### `PREGATE_LANE_FAILED`

**Meaning.** A local lane the touched files select exited non-zero under
`set -o pipefail`, or reported zero tests (ZERO-RUN).

**Fix.** Read the printed lane log, fix the failure, rerun
`gstack-pregate --stage tests`. A `| tail`-hidden exit is still an exit. A fix
that changes the tree leaves the staged rerun nothing to keep, so finish with a
full `gstack-pregate --allow-repo-commands` before `verify`
([docs/pregate.md](../../docs/pregate.md#same-tree-checks)).

<a id="pregate-incomplete"></a>
### `PREGATE_INCOMPLETE`

**Meaning.** A check timed out, a runner process was killed by a signal (out of
memory, an outside kill) and ended without an exit code, repo commands were not
allowed, no runner is declared or detected, or the working tree changed while
the check ran. `gstack-pregate verify` also refuses a record that is missing
registered checks ("pregate.json holds checks=1 of 9 (missing: …)"): a
`--only` or `--stage preflight|tests` run with no record at the same head, tree,
base and policy to keep the rest from
([docs/pregate.md](../../docs/pregate.md#same-tree-checks)). Incomplete is never pass and blocks publication. A tool missing from PATH, a
network or quota error before any test ran, or a full disk is
[`PREGATE_ENVIRONMENT`](#pregate-environment) instead, so the machine's failure
reads apart from the diff's.

**Fix.** Pass `--allow-repo-commands`, commit the `pubspec.yaml` of a Dart
package the message says has none (or declare `runner`), raise `--timeout`, or
keep the tree still, then rerun. A runner killed by a signal never passes: read
the lane log, then rerun or split the selection. A tool missing from PATH is
[`PREGATE_ENVIRONMENT`](#pregate-environment), with its own fix. A record
missing checks needs a full `gstack-pregate --allow-repo-commands` (neither
`--only` nor `--stage`) at that tree.

<a id="pregate-stalled"></a>
### `PREGATE_STALLED`

**Meaning.** A test command the lanes check (or a guard) launched wrote nothing to its log, and its process tree (its process group plus every descendant, whatever session it moved to) used under a tenth of one CPU (Windows: log growth alone), for the stall timeout (default 300 s,
`stall_timeout_s` in the base branch's `.gstack/pregate.json` or the user-owned file, or
`--stall-timeout`). pregate killed its process tree and names the last test
file started. The check is incomplete, never pass.

**Fix.** Open the printed log, find the hang in the named file (a blocked
child, a server that never exits, a synchronous wait), fix it and rerun
`gstack-pregate --stage tests`. A test that legitimately waits quietly for longer
needs a larger `--stall-timeout`; `0` disables the stall kill and leaves only
`--timeout`. The `--remote` gate never stalls: it is bounded by `--timeout`
(else `timeout_s`), so a gate that waits on CI needs a timeout long enough for
the CI run.

<a id="pregate-time-limit-hit"></a>
### `PREGATE: time limit hit`

**Meaning.** `gstack-ship-preflight` or `gstack-ship-release` (`finish`,
`accept` or `push`) stopped the `gstack-pregate` run it started because the
whole run passed the step's budget: `--step-timeout`, else `step_timeout_s` in
the base branch's `.gstack/pregate.json`, else 3600 s. The line names which
of the three applied. There is no verdict: the tests neither passed nor failed.

**Fix.** Let CI's full run carry the long lanes (map them in
`ship_lanes_from`, push, `gstack-ci-carry wait --base <base>`, then rerun the
command), or rerun with a larger `--step-timeout <s>`, or land a larger
`step_timeout_s` on the base branch for every run. See
[the step budget](../../docs/pregate.md#step-timeout).

<a id="pregate-receipt-invalid"></a>
### `PREGATE_RECEIPT_INVALID`

**Meaning.** `gstack-pregate clear --remote pregate.json/remote_gate --receipt
<file>` read the remote gate's output and its `PREGATE_REMOTE:` line is missing,
names another tree than the one `pregate.json` tested, reports 0 tests, or
reports failures. The obligation stays uncleared. A run URL alone never clears
this obligation; a `test_backend/<backend>` obligation takes a run URL, recorded
as attested rather than validated.

`gstack-pregate clear --run <id|url>` refusals use this code too: the line
reads `gstack-pregate clear: receipt refused — REUSE: refused reason=<code> —
…`, and the GitHub Actions runs offered did not verify against the
`run_profiles` of the base `pregate.json` was recorded against (`--base`
naming another branch refuses `base_mismatch`). Each reason code and
what it checks is listed in [run evidence](../../docs/pregate.md#run-evidence).

`gstack-pregate clear --remote <workflow.yml/job> --run-url <url>` on a lane
with no run profile refuses with this code too, reading `REUSE: refused
reason=<code> — …`: `run_ref_invalid` (not an Actions run URL or id on this
repository), `api_error` (gh could not read the run), `workflow_mismatch` (a
run of another workflow), `run_in_progress` (still queued or running) or
`run_not_success` (it failed, was cancelled or timed out), `head_mismatch` (it
ran at a commit other than pregate.json's head), `tree_mismatch` (that head's
tree is not pregate.json's tree), `job_missing` (the lane's job is not in the
run), `job_not_success` (the lane's job or one of its matrix cells failed, was
cancelled or timed out) or `job_skipped` (the lane's job was skipped, and no
base run profile's gate verifiably decided that skip; GST-4324), or `run_changed`
(a new attempt of the run started while it was being read). Each prints a
fix line; clear again with a finished green run of the lane's own workflow at
pregate.json's head in which the lane's job ran
([run evidence](../../docs/pregate.md#run-evidence)). For a lane whose
workflow runs only through `workflow_call`, a run of a workflow whose job says
`uses: ./.github/workflows/<lane's>.yml` counts as a run of the lane (GST-971);
it refuses `caller_job_skipped` when its `<calling job> / <lane job>` job did not succeed,
`head_mismatch` when the caller run ran at a commit other than pregate.json's head,
`merge_tested` when it is a `pull_request` run, and `tree_mismatch` when the head's tree
is not pregate.json's tree (GST-3554): dispatch the caller at the head and clear with that run.

Another tree is accepted in exactly one case: it differs from `pregate.json`'s
tree only in the repo's stamp rule (`.gstack/ship-policy.json` on the base
branch: `stamp_files`, `stamp_patterns`, `release_outputs`, the built-in
version, manifest, lockfile and CHANGELOG forms), judged by the tree receipt's own classifier on a
`git diff` of the two trees ([the gate ran ahead of the
stamp](../../docs/pregate.md#remote-gate-stamp-only)). The refusal line then says `and the
trees differ beyond the stamp rule of <policy>: <path> (<rule>: <why>, line
<n>)`, and the path it names is the one that is not a stamp: a file outside
`stamp_files`, or a stamp file with a hunk that is not the old → new rewrite.
A `release_outputs` file that is more than that rewrite is a stamp (rule
`release_tool`) only when `release_tool`, rerun on the head, writes it byte for
byte; `clear` reruns it only with `--allow-repo-commands`, and without the flag
the refusal's reason includes `release_tool reruns only under --allow-repo-commands`.
`the gated tree <t> is not an object in this repository` means the gated
commit is not fetched here, so the two trees cannot be compared. Three more
refusals close the substitution without classifying anything: `lists the test
lane as stamp-sensitive (stamp_sensitive_gates: tests)` (the base policy says
the test tier reads the stamps, as gstack's own does, so no run on another tree
covers this one; rerun the gate on the head), `pregate.json was recorded against
origin/<a>, not this repository's base origin/<b>` (rerun `gstack-pregate --base
<b>`, or `git remote set-head origin <a>` when `origin/HEAD` was unset), and
`.gstack/ship-policy.json on origin/<base>@<sha> is invalid` or `could not be
read` (fix the policy on the base, or fetch it).

**Fix.** Run the remote gate on the tree pregate tested and pass its output
file with `--receipt`, or let `gstack-pregate --stage tests --remote --spend-cap
<usd> --allow-repo-commands` run and validate it. For a gate-ahead receipt:
fetch the gated commit (`git fetch origin <sha>`) and clear again, or make the
named path a stamp under the repo's rule; a receipt is never accepted while any
differing path is a change.

<a id="pregate-no-policy"></a>
### `PREGATE_NO_POLICY`

**Meaning.** The repository has no pregate policy yet (no `.gstack/pregate.json`
on the base branch and no user-owned `<state root>/projects/<slug>/pregate.json`),
or its policy declares no lanes (no `dependencies`, `empty_lanes`, `selection` or `local` key, a
timeout-only file for example), and a touched file maps to no test lane. Under no policy that is a `warn`, not
`PREGATE_NO_LANE`: the selected tests still ran (a red lane is still `fail`),
and the table printed a starter policy drafted from the repository
(`PREGATE_STARTER:` lines: runner, test directories, CI lanes, the JSON between
`begin` and `end`, a `TODO` per file nothing covers). `run` wrote nothing.
Details: [docs/pregate.md](../../docs/pregate.md#no-policy).

**Fix.** Review the starter, write it with `gstack-pregate init` (it refuses to
overwrite an existing file without `--force`), edit each `TODO` (a test that
names the file, a `dependencies` entry, or `[]` for a file with no behaviour),
run `gstack-pregate validate`, then commit `.gstack/pregate.json` on the base
branch. When a policy already exists, add the starter's `dependencies` to it
instead. From then on an unmapped file is `PREGATE_NO_LANE`.

<a id="pregate-environment"></a>
### `PREGATE_ENVIRONMENT`

**Meaning.** A check could not run its command because of the machine, not the
diff: a runner or guard binary missing from PATH (exit 127, `command not
found`, a tool `not on PATH`), a network error or a quota refusal before any
test was counted, a full disk, an unverified runtime, or gstack's own scanner
not finishing. The check is `incomplete` (never pass) with `cause:
"environment"` and `environment: { kind, evidence, proof }` in `pregate.json`,
and the table prints `environment: <kind> — <evidence>`. A test that failed and
whose log also names a connection error is **not** this code: the runner's own
summary counted a failure, so it is `PREGATE_LANE_FAILED` with `cause:
"diff"`; nor is a runner, guard or gate script whose own binary is present but
exits 127. One exception: a Playwright lane where every test failed and
Playwright says its browsers are not installed is `missing-binary` with
`proof: "output"` (`npx playwright install`); a partial install stays the
diff's failure. `proof: "launch"` is certain (the command could not start, its
binary is off PATH, the runtime or a gstack tool refused); `proof: "output"`
means a rule matched the command's text before any test was counted, which the
diff's own output could have written, so the line says `(inferred from output)`
and the fix asks for confirmation elsewhere. Kinds and the rule:
[docs/pregate.md](../../docs/pregate.md#environment).

**Fix.** Repair what the `environment:` line names on this machine (install the
tool, restore the network or the quota, free the disk, repair the runtime), or
run the lane where it can run: `gstack-pregate --stage tests --remote
--spend-cap <usd> --allow-repo-commands`, or the CI job and `gstack-pregate
clear --remote <workflow.yml/job> --run-url <url>`. A lane that waives the run
cites the kind, the evidence and the proof, never a test name; `verify` prints
`PREGATE_ENVIRONMENT: <n> check(s) blocked by the environment (<kinds>), not by
the diff`, naming any check inferred from output alone, so a coordinator can
tell the two apart and knows which to confirm elsewhere first.

<a id="pregate-stale"></a>
### `PREGATE_STALE`

**Meaning.** `pregate.json` was recorded against a different working-tree
fingerprint than the one being published (the final stamp, a regen, any edit),
or the user-owned policy it ran under was edited or deleted (or one appeared,
or a symlink on its path started pointing nowhere, after a run under the
defaults), or, when the step names a base (`gstack-pregate verify --base`,
`gstack-ship-receipt write --base`, `gstack-ship-queue ready`), the record was
taken against another base branch, so its checks and clears used that branch's
policy and run profiles.

**Fix.** Rerun `gstack-pregate` after the final generation and stamp; Step 18
refuses to write the ship receipt otherwise. For a base mismatch, rerun
`gstack-pregate --base <the PR's real base>`.

<a id="pregate-remote-uncleared"></a>
### `PREGATE_REMOTE_UNCLEARED`

**Meaning.** A `requires-remote` obligation (a platform lane this machine cannot
run, named by `workflow.yml/job`, or the small-machine `pregate.json/remote_gate`
tier) has no receipt; or a `remote_gate` receipt accepted from a stamp-only
predecessor tree records `accepted_for` as a tree other than `pregate.json`'s,
or a `gated_tree` other than its receipt string's `tree=` (the file was edited
after `clear`), so it clears nothing here; or a `clear --run` receipt names
another tree than `pregate.json`'s with no substitution recorded (`run
receipt(s) verified for another tree`).

**Fix.** Dispatch that job, wait for it to finish green, then
`gstack-pregate clear --remote <workflow.yml/job> --run-url <url>` (or
`--bundle-lane <label>` from an evidence bundle). For `pregate.json/remote_gate`,
`clear --remote pregate.json/remote_gate --receipt <gate output>`: the gate's
own run on this tree, or a run on a predecessor tree that differs only by the
repo's stamp rule ([gate ahead of the stamp](../../docs/pregate.md#remote-gate-stamp-only));
`verify` then prints the accepted substitution on its ok line. When the base
branch declares run profiles, `clear --remote <lane> --run <id|url>` clears a
lane from verified GitHub Actions runs on this tree (for the remote gate, one
run per `remote_gate_runs` profile, with `--allow-repo-commands`); a profiled
lane refuses `--bundle-lane` ([run evidence](../../docs/pregate.md#run-evidence)). The ship receipt
carries each obligation with its receipt.

<a id="issue-unreadable"></a>
### `ISSUE_UNREADABLE`

**Meaning.** An issue named by a `Fixes #N`/`Closes #N` trailer or `--issue N`
could not be read through `gstack-issue-guard`.

**Fix.** Check `gh auth status` (`glab auth status` on GitLab) and the number. Until it reads, the link is
rendered as `Refs #N`, never `Fixes`.

<a id="issue-lookup-failed"></a>
### `ISSUE_LOOKUP_FAILED`

**Meaning.** `gstack-issue-links` could not resolve the repository, list the open
PRs that close an issue this PR fixes, search the flake issues naming a
`--ci-run` id, or tell this PR's author: `gh` runs as an app (`…[bot]`) and
neither the HEAD commit (unpushed, or not linked to a GitHub user) nor a
user-owned repository names one, so the owner's own open PRs stay in the
`Related:` lines. The closure and reference lines are still printed; `--json`
lists each failure under `unavailable`.

**Fix.** Check `gh auth status` (`glab auth status` on GitLab), pass `--host github|gitlab`
when the remote host is not recognized, `--repo <owner/repo>` to name the repository
and `--author <login>` when `gh` runs as an app, then rerun. On GitLab the `--ci-run`
flake lookup and `Related:` auto-links are unsupported and always report this code
(`--no-auto-links` omits the auto-links one). If it still fails, say in the handoff
which lookup is missing; never present the body as complete.

<a id="issue-links-missing"></a>
### `ISSUE_LINKS_MISSING`

**Meaning.** `gstack-ship-receipt write --issues @issues.json --body <file>`
found that the body lacks a `Fixes`, `Refs`, `Flake:`, `Related:`,
`Supersedes` or `Contributed by` line the issues object records, so the PR
body and its receipt would disagree. Nothing was written.

**Fix.** Paste every line `gstack-issue-links` printed under `## Issues` in the
body (or rerun `gstack-issue-links --out` if the issue set changed), then rerun
the receipt write.

## The pre-archive check and issue close on land

Codes printed by `bin/gstack-archive-check` (crew/docs/captain.md#no-orphaned-work). Each
ends an error line in parentheses. In every case nothing was archived and no issue was closed.

<a id="archive-reads-stale"></a>
### `ARCHIVE_READS_STALE`

**Meaning.** The `read_at` in the reads file is more than 15 minutes old, or more than 2
minutes in the future. Old reads can miss a PR or issue the thread picked up since.

**Fix.** Rerun the whole archive program: it reads `tools.thread.get` and
`tools.issue.read` again and stamps `read_at` with the program's `now()`.

<a id="archive-reads-unparsed"></a>
### `ARCHIVE_READS_UNPARSED`

**Meaning.** A part of the reads (named in the line: `reads`, `read_at`, `thread` or
`issues`) is missing, empty, truncated or holds something the check does not know: no
`States:` header in the issue text, no `pull_requests` array, `pull_requests_total`
larger than the list, an issue list with neither a row nor `No issues match.`, an
unrecognized line or a state the header does not name. An empty
read looks like "no work", so the check refuses instead of guessing.

**Fix.** Write the tool results raw, unedited. When the issue list has more pages, read
them all first, then rerun. A truncated PR list has no fix: `tools.thread.get` lists at
most 20 PRs and cannot page through the rest, so a thread that has held more than 20 PRs
cannot be proven clean and stays unarchived.

<a id="archive-thread-mismatch"></a>
### `ARCHIVE_THREAD_MISMATCH`

**Meaning.** The reads are for another thread than `--thread` names.

**Fix.** Read the thread you mean to archive and pass the same code.

<a id="archive-pr-not-merged"></a>
### `ARCHIVE_PR_NOT_MERGED`

**Meaning.** `gstack-archive-check landed` ran on a PR GitHub does not report as merged.

**Fix.** Run it after `gstack-ship-queue land` prints `MERGED`.

<a id="archive-gh-read-failed"></a>
### `ARCHIVE_GH_READ_FAILED`

**Meaning.** `gh pr view <n> --repo <repo>` failed, printed no JSON, or answered for a
different PR than the one asked for. A failed read is never clean.

**Fix.** Check `gh auth status` and the repository, then rerun, at most twice. If it
still fails, leave the thread unarchived (or the issue open) and tell the Captain.

<a id="archive-pr-state-unknown"></a>
### `ARCHIVE_PR_STATE_UNKNOWN`

**Meaning.** `gh pr view` answered for the right PR, but its `state` was empty or something
other than `OPEN`, `CLOSED` or `MERGED`. The check can't tell whether the PR is still
open, so it refuses instead of treating the PR as closed. On the land step
(`gstack-archive-check landed`) it exits 3 instead of 1, because "not merged" would be a
guess too.

**Fix.** Rerun once. If gh still prints that state, check `gh --version` and look at the
PR on GitHub. Leave the thread unarchived (or the issue open) and tell the Captain.

<a id="archive-policy-unreadable"></a>
### `ARCHIVE_POLICY_UNREADABLE`

**Meaning.** `gstack-archive-check landed` found no usable `.gstack/plain-titles.json` in the
directory it ran from: the file is missing, isn't valid, or lists no `codes`. Without those
patterns any code-shaped ref in the title (another crew's `ZZZ-4`, say) would look like
an issue to close, so it closes nothing.

**Fix.** Run it from the repository root, where `.gstack/plain-titles.json` lives. If the
file is missing or invalid there, fix it on main
([plain titles](../../docs/ship-policy.md#plain-titles)) and rerun. Close no issue until then.

## Field wave lane CD: pregate guards, regate, sealed output

<a id="pregate-guard-failed"></a>
### `PREGATE_GUARD_FAILED`

**Meaning.** A guard (a repo command such as a serial-test manifest check or a
CLI golden test) from the base branch's `.gstack/pregate.json`, or from the
user-owned file when the base carries none, matched a
file the branch touched and exited non-zero. Guards cover what the import graph
cannot see: manifests, subprocess goldens, registries. They cannot be
downgraded to warn. A guard that could not start, or whose own binary is off
PATH (exit 127), is the machine's: `PREGATE_ENVIRONMENT` (`incomplete`), not
this code; a guard whose binary is present but whose script exits 127 is this
code.

**Fix.** Read the guard's lines in the table (exit code, output tail, log path)
and do what its `fix` line says, commit, then rerun
`gstack-pregate run --allow-repo-commands`. A lane reports done only after this
passes and carries the `PREGATE:` line in its handoff.

<a id="migration-collision"></a>
### `MIGRATION_COLLISION`

**Meaning.** `gstack-pregate regate` read `migrations` (`dir`, `id`) from the
base branch's `.gstack/ship-policy.json` and found a migration number this
branch adds that the base branch already has, or that another open PR adds
under a different file name. Both PRs would pass their own gates and the
second merge would break the schema order. When the open-PR lookup cannot
finish (`gh` missing or failing, 1000 open PRs, a PR whose file list GitHub
truncates and cannot be fetched in full) the line says
`MIGRATION_COLLISION: unknown (...)` and `REGATE: not-needed` is withheld.

**Fix.** Take the next free migration number when this PR is next to merge,
rename the file and its id, commit, then rerun
`gstack-pregate regate --against <gated-head> --bundle <file>`. The renamed
migration is a code change, so the gate reruns.

<a id="sealed-output-refused"></a>
### `SEALED_OUTPUT_REFUSED`

**Meaning.** The repo declares a `sealed` policy in `.gstack/pregate.json`
(base branch ∪ the pushed commit) and a commit this push publishes adds a
sealed path or transcript (binary, empty and later-deleted files included), or
adds a line with a sealed-answer marker, a seed or a local home path, and the
destination is public or its visibility is unknown (a new or unreadable
repository counts as public). With `sealed.label_keys` set, a new record that
puts a label field next to an identifier (`sealed.label_join`), or a supported
file the guard could not read (`sealed.label_join_unchecked`), refuses the
same way. An unreadable or malformed sealed policy refuses
too. The managed pre-push hook and `gstack-pregate sealed` print one line per
finding: rule, `file[:line]`, commit. They never print the matched text.

**Fix.** Remove the output from every published commit before the branch
reaches the public repository (a later commit that deletes it still publishes
it). A publishable file kept next to sealed data (a `MANIFEST.json` of hashes
and counts) can be exempted from the path rules with a `sealed.allow_paths`
glob in the base branch's `.gstack/pregate.json`; the text rules still read it
([docs/pregate.md#sealed](../../docs/pregate.md#sealed)). For `sealed.label_join`, drop
the identifier fields (or the labels) from the published file, or keep the file
out of the public repository; `allow_paths` never exempt it. A reviewed false positive gets
one line in the base branch's
`.gstack/sealed-allow.tsv`: `rule<TAB>path<TAB>sha<TAB>reason`, where `sha` is
the full commit sha (a shortened one is ignored and named on stderr). A private
destination sets `"visibility": "private"` under `sealed` in the base branch's
`.gstack/pregate.json`. Capy's pull-request tool may not run local hooks, so
run `gstack-pregate sealed` yourself before any push or PR creation.

**`could not read the published commits: git diff-tree -p failed (<why>)`.**
The guard could not read the published patches, so it refuses instead of
passing them unread. `<why>` names what failed: an exit code followed by git's
own error (`exit 128): fatal: ...`), a signal (`killed by SIGKILL`), the
120-second timeout, or a git that could not start. The guard writes git's
output to a temporary file in the system temp directory and reads it a line at
a time, so patch size has no limit, but that directory needs free space about
the size of the patch (hundreds of MB for millions of generated lines); a full
disk shows up as a git exit. Fix the cause and rerun `gstack-pregate sealed`.
Older gstack refused any patch over 256 MiB here with nothing after the colon.

<a id="eval-gate-unpriced"></a>
### `EVAL_GATE_UNPRICED`

**Meaning.** `gstack-eval-plan price-gate` found no call-plan file for the paid
gate: no `--plan-file`, no `price_file` in the base branch's
`.gstack/pregate.json`, or the file has no `GSTACK_EVAL_CALLS` lines. (A
declared `price_file` missing from HEAD is `EVAL_PLAN_STALE`, not this.) A gate whose cost is unknown cannot
be approved as priced.

**Fix.** The consuming repo commits a call-plan file in the format of
[docs/eval-calls.md](../../docs/eval-calls.md) and names it in `price_file`. Only when the
owner accepts an unpriced gate, rerun with `--allow-unpriced "<reason>"`: it
exits 0, prints `GATE_UNPRICED_OVERRIDE: <reason> (owner-authorized override;
not authorization to spend)` and records the reason in the receipt.

<a id="eval-gate-over-cap"></a>
### `EVAL_GATE_OVER_CAP`

**Meaning.** The gate's priced total is above `--cap-usd`, or one call's
reservation (its share of the input plus `max_out_tokens`) is above `--cap-usd`,
or above `--smoke-cap-usd` for a `scope=smoke` row. A provider refuses a
reservation the cap cannot hold, so the run would fail after spending.

**Fix.** Cut questions, arms or `max_out_tokens` in the call plan and
regenerate it, or raise the cap deliberately with the owner. Never split calls
to slip under it.

<a id="eval-plan-stale"></a>
### `EVAL_PLAN_STALE`

**Meaning.** The call-plan file prices something other than what is being
approved: its `GSTACK_EVAL_GATE` command is not the exact `--gate` string, its
`GSTACK_EVAL_HEAD` is behind HEAD with files other than the plan file changed
since, an input's sha256 at HEAD differs from its `GSTACK_EVAL_INPUT` line, or
the base policy's `price_file` is not in the HEAD commit. `--allow-unpriced`
does not override it.

**Fix.** Regenerate the plan file at HEAD for the exact gate command (the
repo's own producer), commit it, and rerun `gstack-eval-plan price-gate`.

<a id="plan-sections-invalid"></a>
### `PLAN_SECTIONS_INVALID`

**Meaning.** `gstack-autoplan next` reviews only the plan's `## Implementation
plan` section and keeps the `## Review record` private, so the plan needs
exactly one non-empty Implementation plan section followed by one Review record
section, both outside code fences. A plan with neither heading is wrapped
automatically; one heading alone, duplicate or reversed headings, or an empty
section is refused before anything is written. The error names the problem.

**Fix.** Add the missing heading, or rerun the first `next` with `--scaffold`:
it writes `<out>/plan-source.md` with the missing heading added, reviews that
copy and prints `SCAFFOLDED:`. Your plan file is never edited. Duplicate,
reversed or empty sections are ambiguous and must be fixed by hand. On
`revise`, a run whose first plan was scaffolded or had no headings at all gets
the one missing heading added to its own copy (`SCAFFOLDED:`); a run whose first
plan had both headings refuses a revision that drops one, and says so.

<a id="plan-amend-pending"></a>
### `PLAN_AMEND_PENDING`

**Meaning.** The owner accepted at least one plan change at the gate (each was
printed as an `APPLY:` line), and the run's plan has not absorbed it, so a rerun
would review the old plan. `next` refuses until every accepted change is
incorporated or withdrawn; `export` refuses a `complete` run with one pending.

**Fix.** Edit the plan, then `gstack-autoplan revise --out <dir> --plan <file>
--incorporates <decision id,...>`. `revise` binds each named id to the old and
new Implementation-plan hashes and refuses when the Implementation plan did
not change; an id you do not name stays pending. A packaging or ordering change
(its `APPLY:` line ends `no plan edit needed: revise --settle <id>`) is
discharged with `gstack-autoplan revise --out <dir> --settle <id>` and reopens
nothing. To drop an accepted change
instead, `gstack-autoplan revise --out <dir> --withdraw <decision id>` records
the withdrawal in the journal.

<a id="amendment-unknown"></a>
### `AMENDMENT_UNKNOWN`

**Meaning.** `gstack-autoplan revise --incorporates` or `--withdraw` named a
decision id that is not a pending amendment: the owner never accepted it as a
plan change at the gate (for example a gate answered before gstack recorded
amendments), or it was already incorporated or withdrawn. Nothing was changed.

**Fix.** Name only the ids the refusal lists after `pending:`. With none
pending, revise without `--incorporates`:
`gstack-autoplan revise --out <dir> --plan <file>`.

<a id="amendment-not-settleable"></a>
### `AMENDMENT_NOT_SETTLEABLE`

**Meaning.** `gstack-autoplan revise --settle <id>` discharges an accepted change
without a plan edit, which is honest only for a packaging or ordering change
(the gate item's `changes` is `packaging` or `ordering`) on the plan the run
already reviews: the plan the owner accepted it on, or one a later `revise`
recorded. The named change alters scope, cost or direction, names no `changes`
value, the plan file has edits no `revise` has recorded, or `--settle` came with
a `--plan` that changes the Implementation plan while incorporating nothing.
Nothing was changed.

**Fix.** Edit the plan, then
`gstack-autoplan revise --out <dir> --plan <file> --incorporates <decision id>`,
adding `--settle <id>` to settle packaging or ordering changes in the same call
(or settle them after the revise). The `APPLY:` line for each change says which
path it takes, and `NEXT:` lists the settle step first.

<a id="gate-rec-stale"></a>
### `GATE_REC_STALE`

**Meaning.** `gstack-autoplan recommend` changed a recommendation after the gate
was rendered, so a `rec` (or `all`) reply the owner gave to the earlier render
would take recommendations they never saw. Every render prints
`rec_hash=<h>`; once `recommend` has run, a `rec` answer must name the hash of
the render the owner answered. The same refusal meets a `rec`/`all` reply to a
gate written before `rec` existed (a `gate.json` with no `rec_rev`, from
1.91.101.0 or earlier): that render told the owner `all` leaves items
recommended `b` pending, and `all` now takes them.

**Fix.** Render again (`gstack-gate render <dir>/gate.json --all`), relay it,
and answer with `--rec-hash <h>` from that render. Explicit `<id><option>`
tokens are never refused.

Since GST-1819 the hash also names the run, its reviewed plan's sha256 and each
item's title and option keys, so a `--rec-hash` from another run's gate with
the same decision shape is refused too: answer each run with the hash its own
render printed. A gate written before that (its `gate.json` has no
`rec_hash_v`) still accepts the hash it printed then, and the answer records
that hash. That old hash is not bound to its run, so two such gates with the
same decision shape still accept each other's: re-render a pending one and
answer with the new hash its render prints. A `recommend` on it moves it to the
new hash.

<a id="checkpoint-invalid"></a>
### `CHECKPOINT_INVALID`

**Meaning.** `gstack-autoplan resume --out <dir> --from <checkpoint>` found no
generation it can restore: a `checkpoint.json` is unreadable or not a
schema_version 1 checkpoint, a listed file is missing, is not a regular file,
escapes the generation (an `..` path or a symlinked directory), or does not
match its recorded sha256; or the staged run does not pass
`gstack-artifact validate`. `--from` naming a run's collection restores the
newest generation that verifies, skipping corrupt newer ones; a root holding
several runs must name one. Nothing was written to `--out`.

**Fix.** `gstack-autoplan checkpoints --from <dir>` lists every generation
with `hash=ok` or `hash=bad (<reason>)`; restore an intact one by passing its
directory. With `GSTACK_AUTOPLAN_CHECKPOINT_DIR` set, every command that
leaves the run at rest publishes a new generation and keeps the previous one.

<a id="checkpoint-overlap"></a>
### `CHECKPOINT_OVERLAP`

**Meaning.** The checkpoint directory for this run and the run directory (or,
on restore, the checkpoint and `--out` or its staging directory) are the same
directory or one contains the other, after resolving symlinks. Copying one
into the other would replace or delete the live run, so nothing was touched.
A checkpoint refusal after a committed command prints `CHECKPOINT: failed …`
on stderr and leaves that command's exit code alone.

**Fix.** Point `GSTACK_AUTOPLAN_CHECKPOINT_DIR` (or `--from` / `--out`) at a
directory outside the run, for example the private project-user Drive folder.

<a id="checkpoint-target-exists"></a>
### `CHECKPOINT_TARGET_EXISTS`

**Meaning.** `resume --from` restores only into a missing or empty `--out`
directory, and this one already holds files.

**Fix.** Pass a new `--out` directory, or run `gstack-autoplan resume --out
<dir>` without `--from` to resume the run already there.

<a id="owner-reply-required"></a>
### `OWNER_REPLY_REQUIRED`

**Meaning.** An agent answered the gate (`--by agent:<id>`) without recording
what the owner actually said, or answered a `uc` item (a user challenge, a
reviewer's proposal, a day-one or cut question, or a round-cap approval, which
only the owner settles) in its own words
(`--words-by agent:<id>`). Nothing was applied.

On a later gate revision, two kinds of item never cause this. Once the owner
approved an earlier revision in their own words, with nothing left pending
there and no later rerun answer, a reviewer's ordering or packaging proposal
is a `d` item an agent may settle (scope, cost and direction proposals stay `uc`). And a quote, cut or
day-one question the owner already answered by keeping the plan as it is
carries that answer forward while what they decided is unchanged (the quote's
words, its line and the plan's list of cuts), even when a round-2 reviewer flags
it again. An answer that asked for a change (build the quote, put the cut back)
is asked again, because the same question coming back means the change did
not land.

**Fix.** Pass the owner's words verbatim: `--owner-reply "<text>"`,
`--owner-reply -` to read them from stdin, or `--owner-reply-file <path>`. They
are stored on every decision row; when they parse under the gate grammar they
must resolve to the same choices as `--reply`. For a `uc` item, relay the
owner's answer without `--words-by`, or leave that item out of the reply.

<a id="gate-owner-reply-mismatch"></a>
### `GATE_OWNER_REPLY_MISMATCH`

**Meaning.** The owner's verbatim reply is itself a gate reply (for example
`rec`), and it resolves to different choices than the tokens the agent relayed.
Nothing was applied.

**Fix.** Relay what the owner chose; passing their reply as `--reply` is always
consistent. When the owner's words and your tokens disagree, ask the owner.

<a id="gstack-version-changed"></a>
### `GSTACK_VERSION_CHANGED`

**Meaning.** `run.json.gstack_version` names a different gstack than the one
running. For an older run (or one written before the field existed) this is a
notice: the command journals `gstack_version_changed`, runs the forward
migrations (for example rewriting decision ids minted before 1.91.95) and
continues. For a run written by a newer gstack the command refuses, because an
older runner cannot know the newer state.

**Fix.** Nothing for the notice. For the refusal, upgrade gstack
(`bin/gstack-upgrade`) on this machine and rerun the command.

<a id="artifact-gate-unsettled"></a>
### `ARTIFACT_GATE_UNSETTLED`

**Meaning.** `gstack-artifact validate` found a run whose status is `complete`
while an approval item of its last gate revision is still pending, or an
accepted plan change (`run.json.amendments`) is still pending. The runner never
writes that state; it comes from a hand edit or an older runner.

**Fix.** Answer the gate with `gstack-autoplan answer` until no approval is
pending, and `revise --incorporates` or `--withdraw` each pending amendment.

<a id="artifact-machine-path"></a>
### `ARTIFACT_MACHINE_PATH`

**Meaning.** A public copy of an autoplan run still contains a path the run
recorded on this machine: its run directory, the home directory, the plan's
directory, the checkpoint directory or the worktree root. `gstack-artifact
validate --public <dir> --private <run>/run.json` reports each hit with
file:line; `gstack-autoplan export --public` runs that check on a staging copy
and writes nothing when it fails.

**Fix.** Export with `gstack-autoplan export --out <run> --public <dir>`, which
rewrites recorded roots to repo-relative paths or `<local notes (not
committed)>`. Export never rewrites inline code or fenced blocks in plan.md, so
a hit there needs a plan edit: change the path, `revise`, and export again.
Generic home-directory paths that are not recorded roots are WARN lines, not
errors.

<a id="artifact-owner-words"></a>
### `ARTIFACT_OWNER_WORDS`

**Meaning.** A public copy of an autoplan run still quotes the owner's own
words: a gate reply the private run recorded (on a decision row, the gate or
the journal), the words a carried gate reused, a quote under the plan's
`### Owner's words` heading (one a later revision removed included), or a
reason a human gave for deferring a phase, in prose or in one of gstack's
renderings of that reason.
Nothing a person wrote leaves without their click. A reply of 3 or more words
is a quote wherever it appears whole, and from 8 words any 8 consecutive words
are one, compared across punctuation, line breaks, JSON escapes, entities, HTML and
Markdown markup, invisible format characters, contractions and case; replies
of 1 or 2 words are not scanned for, and words the owner echoed from earlier
text he didn't write are not his (the words a reply adds to an echo still are).
A plan quote of any length is also one wherever it appears inside quote
marks, padding just inside them and encoded characters included, and so is its `leave out:` reason after `leave out:`, `leave it out for
now:` or `reason to leave it out:`, in any case. See
[the public copy](../../docs/unattended.md#the-public-copy). `gstack-artifact validate --public <dir> --private
<run>/run.json` reports each quote with file:line, and `gstack-autoplan export
--public` runs that check on a staging copy and writes nothing when it fails.
The error never prints the words themselves.

**Fix.** Export with `gstack-autoplan export --out <run> --public <dir>`, which
drops those fields and replaces each quote or rendering in prose and sealed
reviewer files with `[owner words redacted]`. Export never rewrites inline code
or fenced blocks in plan.md, so a quote there needs a plan edit: remove it,
`revise`, and export again.

<a id="artifact-public-target-exists"></a>
### `ARTIFACT_PUBLIC_TARGET_EXISTS`

**Meaning.** `gstack-autoplan export --public <dir>` found files in `<dir>`
that are not an earlier public copy of the same run, and refused to overwrite
them.

**Fix.** Pass an empty or new directory, or the directory that already holds
this run's public copy (it is replaced as a whole).

<a id="prereg-diagnostic-untested"></a>
### `PREREG_DIAGNOSTIC_UNTESTED`

**Meaning.** `gstack-eval-plan prereg --check <file> --allow-repo-commands` ran
the preregistration's declared summarizer (`## Diagnostics`: `summarizer:`,
`fixture:` and one `| diagnostic | expected |` row each) on its synthetic
fixture. Its result did not match the preregistered definitions: a count
differed (`mismatch`), a declared diagnostic was absent (`missing`), it
reported one nobody preregistered (`undeclared`), or the summarizer failed,
timed out, or did not end its stdout with one JSON object of counts. Each
`PREREG_DIAGNOSTIC:` line names one diagnostic. This is the gbrain-evals #162
(D7) shape, where two diagnostic counts needed a post-paid amendment.

**Fix.** Fix the summarizer, or correct the definition (the expected count or
the fixture), until every line says `ok`. Then commit the freeze. The
`PREREG_DIAGNOSTICS:` line's `sha256` binds the fixture you tested. Without
`--allow-repo-commands`, the command lists the summarizer
(`PREREG_COMMAND:`) and exits 3 (`REPO_COMMANDS_NOT_ALLOWED`), because the
summarizer is a repository command.

<a id="eval-models-invalid"></a>
### `EVAL_MODELS_INVALID`

**Meaning.** `.gstack/eval-models.json` could not be read or failed
validation. Causes include JSON errors, `schema_version` other than 1, a
missing or empty `allow`, an unknown key or scope, a glob in `families`, an id
in two families, or a family that lists gstack's current catalog model after an
older id. It also fires when `origin/<base>` cannot be resolved while a
working-tree copy exists. While the rules are invalid, no arm passes.

**Fix.** Correct the file as the line says (`docs/eval-models.md`) in a
reviewed PR, or fetch the base branch. To test an unmerged edit, use
`--models-from head`.

<a id="eval-model-denied"></a>
### `EVAL_MODEL_DENIED`

**Meaning.** An arm's model matched `deny` or its scope's `deny`, matched no
`allow` entry (unknown ids fail closed), or matched no entry of its scope's
`allow` list. The `EVAL_MODEL:` line names the rule.

**Fix.** Pick a model the rules allow for that scope. For a smoke run, pass
`--scope smoke` (`price-gate` uses each call row's scope). To change the rule,
edit `.gstack/eval-models.json` in a reviewed PR.

<a id="eval-model-old-generation"></a>
### `EVAL_MODEL_OLD_GENERATION`

**Meaning.** One of two rules refused a model. R116: a preregistration's arm,
judge, reader or simulator, or a dry-run or pilot arm, is gpt-4o (any variant or
snapshot), a model `lib/pricing.ts` marks `superseded_by`, or an unpriced id
whose family has rows there and whose generation is older than the family's
current rows; the
`MODEL_GENERATION:` line names the model, its role and the replacement. Or the
eval model rules declare `families` (newest first), and an arm uses an id that
is not the first one in its family.

**Fix.** Use the replacement the `MODEL_GENERATION:` or `EVAL_MODEL:` line names.
A competitor system tested as its vendor ships it keeps its built-in model with a
`vendor-default: <model> <system>` line in `## Models`; the results must name it.
A dry run applies those lines, and a `frozen:` date before 2026-11-21, only when
you pass the plan with `dry-run --prereg <file>`; the date counts only when the
plan's `## Arms` names every dry-run arm. If the `families` order is wrong, fix it in a reviewed PR.

<a id="eval-model-generation-unresolved"></a>
### `EVAL_MODEL_GENERATION_UNRESOLVED`

**Meaning.** The rules declare `families`, so every arm must be its family's
newest generation. This arm's model is in no family, so its generation cannot be
checked, and the arm fails instead of passing unchecked.

**Fix.** Add the model to its family (newest first) in
`.gstack/eval-models.json` in a reviewed PR, or use a model a family lists.

<a id="wtree-unavailable"></a>
### `gstack-pregate: cannot fingerprint the working tree: bin/gstack-wtree could not start (on Windows, no Git Bash was found) or it ran and failed (<detail>); fix: <fix> (WTREE_UNAVAILABLE)`

**Meaning.** `gstack-pregate` fingerprints the working tree with
`bin/gstack-wtree` before any check runs, and refuses (exit 3) when it cannot.
There are two causes, and the line says which:

- **It could not start.** On Windows no Git Bash was found to run the script.
  The detail lists every candidate tried with the reason it was rejected
  (`GSTACK_GIT_BASH (unset): not set; git --exec-path …; install path …;
  PATH bash: …`), in the order [`BASH_UNAVAILABLE`](../../docs/troubleshooting.md#bash-unavailable)
  describes. On macOS or Linux it means `bin/gstack-wtree` is missing.
- **It ran and failed.** The detail is the script's own message, and the fix
  is the repair it printed, for example `set TMPDIR to a writable directory`.

Before this, both cases were reported as `policy source unavailable:
origin/<base> is not a resolvable commit` with `git fetch` as the fix, which
changed nothing.

**Fix.** Run the fix the line prints. For the Windows case, point gstack at
Git Bash's `bash.exe`, then rerun `gstack-pregate`:

- Git Bash (this shell only): `export GSTACK_GIT_BASH='C:/Program Files/Git/bin/bash.exe'`
- Windows PowerShell 5.1 or PowerShell 7 (this shell only):
  `$env:GSTACK_GIT_BASH = 'C:\Program Files\Git\bin\bash.exe'`

To set it for good (Claude Code reads it on its next start), follow the
recipes under [`BASH_UNAVAILABLE`](../../docs/troubleshooting.md#bash-unavailable), or install Git for
Windows (`winget install --id Git.Git -e` in PowerShell).

**With `--json`.** Every refusal before a check runs (this one, an
unavailable base, an invalid pin file) is one JSON object on stdout,
`{"ok":false,"status":"refused","code":"WTREE_UNAVAILABLE","detail":"…","fix":"…","docs":"…#wtree-unavailable"}`,
with exit 3. A run's object carries the same `ok` and `status`
(`complete` or `incomplete`), so `status` tells a refusal from a run. The
`GSTACK_RESULT:` line goes to stderr under `--json`.

## Ship queue, merge trains, waves, and receipts

<a id="policy-gstack-too-old"></a>
### `POLICY_GSTACK_TOO_OLD`

**Meaning.** `.gstack/ship-policy.json` on the base branch sets
`min_gstack_version` above the gstack reading it. The policy uses keys this
gstack would read differently or not at all, so every ship-policy reader
(`gstack-restamp`, `gstack-tree-receipt`, `gstack-ship-queue`,
`gstack-ship-policy`) refuses it instead of guessing. A gstack older than
`min_gstack_version` itself sees that key as unknown and fails with
`POLICY_INVALID`, which names the key.

**Fix.** Upgrade gstack to the version the message names
(`bin/gstack-upgrade`, or rerun the session install), then rerun. A crew lead
raising `min_gstack_version` raises the crew's install floor at the same
time; `gstack-ship-policy validate` prints `MIN_READER:` for exactly that.

<a id="policy-floor-above-stable"></a>
### `POLICY_FLOOR_ABOVE_STABLE`

**Meaning.** `.gstack/ship-policy.json` sets `min_gstack_version` above the
newest stable gstack release (the highest `v<version>` release tag at
origin's `stable` commit, or the VERSION at the stable ref). Every lane on the stable update channel runs that
release, so each one refuses the policy (`POLICY_GSTACK_TOO_OLD`), and
upgrading cannot help until a release at or above the floor is cut; the
doctor's floor row says `no release meets this floor yet`.
`gstack-ship-policy validate` and the pregate `policy-floor` check (on a
branch that changes the policy) refuse it, naming the floor and the release.

**Fix.** Set `min_gstack_version` to the stable release the message names, or
lower, and leave out the keys that need a newer gstack until a stable release
carries them. Then rerun `gstack-ship-policy validate`.

<a id="stable-release-unknown"></a>
### `STABLE_RELEASE_UNKNOWN`

**Meaning.** A warning, never a refusal: `gstack-ship-policy validate` or the
pregate `policy-floor` check could not resolve the newest stable gstack
release, so the policy's `min_gstack_version` was not compared with it. The
release comes from the gstack checkout's origin (its release tags), or, when
origin cannot be reached, from its local stable ref and release tags.

**Fix.** Run `git fetch origin --tags` in the gstack checkout, or point
`GSTACK_STABLE_REPO` at a gstack checkout that has the tags, then rerun.

<a id="push-refused"></a>
### `PUSH_REFUSED`

**Meaning.** `gstack-ship-release push` stopped before `git push` ran and
ended with `PUSH: failed reason=PUSH_REFUSED`: an unattended session (`GSTACK_SESSION_KIND=unattended`), a usage error, HEAD on another
branch than Step 1 saved, the unanswered one-time pre-push offer, open gate
findings on a ready PR, sealed output, the early secrets scan, the pre-push
guards, a secret in the branch name, an invalid
`.gstack/plain-titles.json`, or, except under `--early`, a diff that needs a
reviewer with no recorded reviewer run that clears it. Nothing was
pushed. [The push line](../../docs/unattended.md#push-line).

**Fix.** Follow the `STOP:` line printed just above it, then rerun
`gstack-ship-release push`.

<a id="push-rejected"></a>
### `PUSH_REJECTED`

**Meaning.** `git push` was rejected: the remote branch has commits this
branch lacks (non-fast-forward), or the remote refused the update. Nothing
was pushed.

**Fix.** For a non-fast-forward, fetch and inspect the remote, merge it under
Step 3's conflict rules, run Steps 5-16 again, then rerun push. When the remote
refused the update, the `STOP:` line quotes its reason; a merge will not help,
so change what it names instead. GitHub's `GH007` means a commit carries an
email address your account keeps private: set `git config user.email` to your
GitHub noreply address (shown at github.com/settings/emails), rewrite every
commit that carries the private one
(`git rebase origin/<base> --exec 'git commit --amend --reset-author --no-edit'`),
repeat Step 16 and push. The quoted reason passes through the secret scanner
first. Never force-push.

<a id="push-git-failed"></a>
### `PUSH_GIT_FAILED`

**Meaning.** `git ls-remote` could not read the remote branch, or
`git push` failed for a reason other than a rejection: authentication, a
pre-push hook or the network. Nothing was pushed.

**Fix.** Repair the cause git printed in the `STOP:` line, repeat Step 16
(even when the content is unchanged), then rerun push. Never bypass a failed
guard.

<a id="queue-not-ready"></a>
### `QUEUE_NOT_READY`

**Meaning.** `gstack-ship-queue ready` will not print a READY block the
coordinator could misread: the working tree has uncommitted tracked changes,
HEAD is not the PR's pushed head (read through `gh pr view`), CI at that
exact head is not green (failed, pending or unreadable), or the pregate result
is missing, failed or recorded on another tree (`PREGATE_STALE`), or the branch has an unresolved cap stop / open cap blockers at HEAD (`CAP_STOP`). It is
also a receipt whose reviewer counts the recorded review on this machine does not back,
or, on a landing route, does not match the review the READY note records
([the READY note's review](../../docs/ship-policy.md#ready-review)). Under
`--dispatch-ci` it is also a dispatched workflow run that concluded red (a red
run clears no pregate lane) or a `gh workflow run` that failed. It is also the trial-merge fetch (rule 14)
running out of time (`GSTACK_TRIAL_FETCH_TIMEOUT_MS`, default 60 s) before
every sibling PR head arrived; the message names each `refs/pull/<n>/head` it
was waiting on. `train land`
uses it while a slot cannot merge yet: checks on the stamp commit are not
green, a name in `changelog_fragments.required_checks` is missing or not green
there, the PR's base is no longer the train's base, the stamp push failed while
the branch still read the pin, `gh pr merge` refused, or the merge is not yet
visible on main. `land` also uses it when a land lock push to origin failed and
origin's lock ref could not be read to tell whether the push landed, and when
the `land.merged_ci` run on the merged tree could not be pushed, dispatched,
finished within 45 minutes or proved ([land --pin](../../docs/ship-policy.md#land-direct)).
A timeout names the run it was waiting on, which is often just sitting in
GitHub's macOS runner queue.

**Fix.** Commit and push, wait for CI on that head, rerun
`gstack-pregate run --allow-repo-commands` when the tree changed, then rerun
`gstack-ship-queue ready --pr <n>`. The block it prints before refusing shows
which line is not yet true. When the message says an older gstack wrote the READY note,
run the command it prints on the machine that reviewed the pull request; the installed gstack
may be too old to help. If that machine is gone, run /gstack-ship again. For `train land`, do what `NEXT:` says, then rerun
the same `train land` command; it adopts its own journaled stamp commit. For a
trial-merge fetch timeout, fetch the named refs by hand
(`git fetch origin <ref>`) or raise `GSTACK_TRIAL_FETCH_TIMEOUT_MS`, then
rerun ready. For an
unreadable land lock, rerun the same `land` command once origin answers; it
resumes its own lock. For a `land.merged_ci` timeout, rerun the same `land`
command whenever you like and don't cancel the named run: while `origin/main`
hasn't moved, the merged tree is the same, so land waits on that run for up to
45 more minutes, or lands at once when it has already passed, instead of
dispatching a new run that waits in the same queue. Once main moves, the merged
tree changes and land dispatches a run for the new one.

<a id="queue-base-unfetched"></a>
### `QUEUE_BASE_UNFETCHED`

**Meaning.** `gstack-ship-queue ready` (or the stamp path of `land`) could not
fetch `origin/<base>`, so it stopped before reading the policy (which also
picks `ready`'s train or plain path) or comparing any receipt field. Both compare the receipt's recorded selection, depth and
targeted classes with what the current base gives the head; a local
`origin/<base>` a few landings old measures the PR from an older merge base,
pulls in files of PRs that already landed, and reports a false
`RECEIPT_INVALID field=review_exclude` (GST-2232). Nothing was written.

**Fix.** Make `git fetch origin <base>` work in this clone (network, remote
URL, credentials), then rerun the same command.

<a id="queue-proof-missing"></a>
### `QUEUE_PROOF_MISSING`

**Meaning.** A queue step lacks an input it needs to prove its claim, or an
input does not match: the gated head is not a commit here, HEAD differs from
the gated head beyond stamps (the gate never covered this tree), an earlier
stamp with other inputs is unfinished, the stamp journal's head moved, or a
gate-ahead merge could not be recomputed with `git merge-tree`. The train
commands use it too: `train forget` on a record that does not exist or on a
train still building, running or merging, `train watch` on an unknown record,
`verify --pr <n> --screen` on a run with no verdict to read (an INCOMPLETE or
unreadable run), `verify --pr <n> --train <nonce>` when main's tree mismatches
and whether a slot merged on GitHub cannot be read (so whether the queue must
freeze is unknown; it never answers "nothing merged" from an unreadable
state), `verify --pr <n> --train <nonce>` when GitHub does not report the PR
MERGED and it is not a release-only PR whose stamp-only diff already matches
main, or when it could not read the PR's current head (`--no-fetch` or a failed
fetch), without freezing the queue, `train land` when the base or the train branch cannot be fetched or
the record's T0 and S_1..S_k are not the gated head's first-parent chain
(each S_i's second parent slot i's pin), `train land` when main's tree is the
slot's S_i but GitHub does not report the PR as MERGED (a record whose slot
numbers or merged entries disagree with GitHub),
and `ready --screen` when the
scratch merge branch cannot be pushed. Nothing was written unless the `QUEUE_STAMP_REFUSED:` line says
`committed=yes`.

**Fix.** Supply the named input (fetch the gated head, pass the current base
sha), or regate the tree you mean to stamp. For an unfinished stamp, rerun the
identical command to resume, or revert its files and delete
`.gstack/tmp/ship-queue/stamp-<pr>.json`.

<a id="queue-stamp-not-stamp-only"></a>
### `QUEUE_STAMP_NOT_STAMP_ONLY`

**Meaning.** `gstack-ship-queue stamp` committed the stamp, and the tree
receipt between the gated head and the stamped head found a difference
outside the stamp rules (the residual paths are printed). The gate's result
does not cover that head. The refusal line says `committed=yes <sha>`.

**Fix.** Inspect the residual paths: drop the stray edit and stamp again, or
run the gate on the stamped head.

<a id="queue-verify-mismatch"></a>
### `QUEUE_VERIFY_MISMATCH`

**Meaning.** The coordinator's `gstack-ship-queue verify` could not
reproduce the lane's claim from the PR's pushed commits: the head moved, the
head differs from the gated tree beyond stamps, the receipt digest differs
from the one in `QUEUE_STAMP`, or, for a gate-ahead record, `git merge-tree
--write-tree` gives another merge tree, the recorded stamp patch does not
rebuild the recorded gated tree or changes more than stamps, or the
predecessor PR moved after the gate.

**Fix.** Do not merge. Ask the lane to rerun `gstack-ship-queue stamp` (or
`gate-ahead`) on the current queue and report again.

<a id="queue-gate-missing"></a>
### `QUEUE_GATE_MISSING`

**Meaning.** The ship policy sets `full_e2e: true`, and no passing full-gate
result is bound to the tree being stamped or verified: no recorded gate-ahead
attempt for that gated head, no `--gate-exit 0 --gate-log <file>` from a run
on it, or the recorded run exited non-zero. The train commands use it too: a
PR that is not in the train, a train without a green gate, `verify --train` on
a stamped train and `train land` on a plain one (each names the other).

**Fix.** Run the gate the policy's `gate_command` names in the gate-ahead
worktree and bind it with `gstack-ship-queue gate-ahead --record`, or pass the
exit code and log of a passing run on the gated head to `stamp`.

<a id="gate-ahead-attempt-invalid"></a>
### `GATE_AHEAD_ATTEMPT_INVALID`

**Meaning.** `gstack-ship-queue gate-ahead --record` could not bind the gate
result: the attempt id is unknown for that PR, the attempt already holds a
different result, the log file is missing, or the attempt's worktree no longer
holds the gated commit (its HEAD moved or a tracked file changed), so the
result would not describe the gated tree.

**Fix.** `gstack-ship-queue gate-ahead --list --pr <n>` shows every attempt
and the current one. Record the live attempt, or prepare a new one with
`gate-ahead --after <pr>` and run the gate there without editing tracked
files.

<a id="queue-train-off"></a>
### `QUEUE_TRAIN_OFF`

**Meaning.** A merge-train command (`train …` or `verify --train`) ran
against a base revision whose `.gstack/ship-policy.json` declares no `train`
block, so the train surface is off and the per-PR queue applies. Nothing was
written.

**Fix.** Use the per-PR queue (`ready --pr <n>`, `stamp`, `verify`), or land
a `train` block with `min_gstack_version` on the base branch first
([Run a merge train](../../docs/ship-policy.md#run-a-merge-train)).

<a id="queue-train-untrusted"></a>
### `QUEUE_TRAIN_UNTRUSTED`

**Meaning.** A pinned PR's head repository is not the base repository. The
train branch and its dispatches run with repository secrets, so fork work
never rides a train. `ready --dispatch-ci` refuses a fork head for the same
reason and dispatches nothing, and `train land` refuses one and pushes nothing.

**Fix.** Run the printed `train build --prs <list without it>`; the fork PR
stays on the trusted-branch path.

<a id="changelog-fragment-invalid"></a>
### `CHANGELOG_FRAGMENT_INVALID`

**Meaning.** A CHANGELOG fragment under the policy's `changelog_fragments`
directory is not one regular `.md` file directly in that directory with entry
text, optional `bump:` and `important:` front matter and no release heading, or it is over
64 KiB, or a fragment of that name already landed with other text. Nothing was
allocated or written. See [changelog fragments](../../docs/ship-policy.md#changelog-fragments).

**Fix.** Rewrite the named fragment as a flat `<dir>/<slug>.md` holding only
the entry text (and optional `bump: minor|major` and
`important: security|regression|data-loss|blocker` front matter); rename it if
the name already landed. Then rerun.

<a id="queue-land-locked"></a>
### `QUEUE_LAND_LOCKED`

**Meaning.** Another `gstack-ship-queue land`, or a `train land` slot, holds the
repository land lock (`refs/notes/gstack-land`), or took it from under this run,
so this one would race it onto main. The line names the holder: `#<pr>` for a
land, `train <nonce> slot <i> (#<pr>)` for a train, with its holder and phase. A
train keeps the lock in phase `between` from one merged slot to the next, so no
standalone land slips in between slots.

**Fix.** Wait for the holder to finish. If it crashed, rerun with
`--break-lock`, which prints the holder (`LOCK_HOLDER:`). That is refused while
the holder entered a push or a merge less than 10 minutes ago, while a train is
between slots for less than 10 minutes, and for a live train run unless you also
pass `--break-train-lock`. A lock in phase `drift` is released by landing its
repair PR ([QUEUE_LAND_DRIFT](#queue-land-drift)); a lock in phase `freeze` is
released by the verify that clears the freeze
([QUEUE_TRAIN_FROZEN](#queue-train-frozen)). If that release push failed, the
next `land` or `train land` takes the lock over once the freeze record it fetches
shows the freeze cleared after the lock was written; `--break-lock` never does.

Under `merge: direct`, `land --pin` takes over by itself a lock whose land has
exited or whose 90-minute expiry has passed, and prints `LOCK_TAKEOVER:`. When it
still refuses, the message says why: a land that is still running (wait, or stop
the process it names if it is stuck; `--break-lock` is refused), another
machine's land that has not expired yet (rerun after the expiry it prints, or pass
`--break-lock` once you know that land stopped), or a deliberate hold (release it
as the `LOCK:` line says). See
[the land lock can't go stale](../../docs/ship-policy.md#land-lock).

A lock push that GitHub applied but answered with an error (an HTTP 502) is
checked against origin's ref and counts as written, so a rerun resumes this
run's own lock without `--break-lock`.

<a id="queue-train-unstamped"></a>
### `QUEUE_TRAIN_UNSTAMPED`

**Meaning.** `verify --pr <n> --train <nonce>` found the slot head it would let
merge without its own stamp: the head's `VERSION` is not above main's, or its
CHANGELOG's top section is not headed with that version directly above main's
top release (or keeps an `[Unreleased]` section main does not have). The line
names the rule, the head's version and main's. Train 33 merged #3527 this way
(a no-commit base merge, a restamp whose files were never staged, a bare
commit) and shipped it under #3526's version. Nothing was merged.

**Fix.** On the lane, run `gstack-restamp --next` on the head, commit what
restamp staged, push, and rerun the verify.

<a id="restamp-not-staged"></a>
### `RESTAMP_NOT_STAGED`

**Meaning.** `gstack-restamp` wrote the stamp but `git add` failed, so a bare
`git commit` would leave the stamp out. The files stay written, and
`.gstack/tmp/restamp-staging.json` records what is still to stage.

**Fix.** Clear what blocked `git add` (a stale `.git/index.lock`, for
example) and rerun `gstack-restamp`; the rerun is a noop that stages the files
it wrote. When any of them changed since restamp wrote it (you committed by
hand, switched branches or merged the base), the marker is stale: the noop
rerun drops it and stages nothing, and a stamp still owed is restamped as usual.

<a id="restamp-unstaged-edits"></a>
### `RESTAMP_UNSTAGED_EDITS`

**Meaning.** A file `gstack-restamp` would stamp holds unstaged edits of yours.
Restamp stages what it writes, so those edits would ride along in the stamp
commit. Nothing was written.

**Fix.** Stage (`git add`) or stash your own edits to the named files, then
rerun `gstack-restamp`.

<a id="queue-land-conflict"></a>
### `QUEUE_LAND_CONFLICT`

**Meaning.** The PR conflicts with the base branch in a product file (or a
release field that cannot be resolved alone, such as a real dependency
conflict in a manifest), so the merge step cannot stamp it. Nothing was
pushed.

**Fix.** The lane merges the base into the PR, resolves the named files, runs
/gstack-ship and reports READY again.

<a id="queue-land-drift"></a>
### `QUEUE_LAND_DRIFT`

**Meaning.** After the squash merge, the base branch's tree is not the
stamped tree on the base `land` stamped: a merge made outside `land` slipped
in between the last check and the merge. The lock stays held, in phase
`drift`, so no other land allocates on a release record that is now wrong.

**Fix.** Run `gstack-ship-queue land --pr <n> --repair`. It opens a PR whose
only change is a fragment for what the outside merge brought. Run /gstack-ship on it
and land it; that land takes over the lock and releases it. Then find what
merged outside `land`.

<a id="queue-land-base-busy"></a>
### `QUEUE_LAND_BASE_BUSY`

**Meaning.** The base branch moved during the stamp commit's CI on each of
the two allowed restamps, so `land` stopped instead of restamping again.

**Fix.** Find what is merging outside `land` (every merge should go through
it), then rerun `gstack-ship-queue land --pr <n>`; the lock was released and
the rerun restamps from the pin.

<a id="queue-land-stamped"></a>
### `QUEUE_LAND_STAMPED`

**Meaning.** Under `merge: direct`, the PR changes VERSION, the
`package.json` version or the CHANGELOG. Versions and the CHANGELOG are set at
release, so a PR carries only its `changelog.d` fragment. Nothing was merged.

**Fix.** The lane runs the command the refusal prints, for example
`git checkout $(git merge-base origin/main HEAD) -- VERSION CHANGELOG.md`
(and sets the `package.json` version back by hand when it's named), keeps or
adds the fragment with the entry text, commits, then runs /gstack-ship and
`gstack-ship-queue ready --pr <n> --no-screen` at the new head.

<a id="queue-land-pin-moved"></a>
### `QUEUE_LAND_PIN_MOVED`

**Meaning.** The PR head isn't the pin `land --pin` was given, so the READY
doesn't describe what would merge. Nothing was merged.

**Fix.** The lane runs /gstack-ship and `ready --pr <n> --no-screen` at the new head
and sends a new READY; land that pin.

<a id="queue-gate-disposition"></a>
### `QUEUE_GATE_DISPOSITION`

**Meaning.** The approval store holds an owner gate disposition that applies at the
pin, and `land --pin` or `verify --pin` wasn't told to accept it. Or an
`--accept-gate-disposition` id names no disposition the store applies there. Or the
receipt's `gate_dispositions`, or the PR body's `Gate disposition:` lines, differ
from the store (`ready` refuses those too). Nothing was merged. The
`GATE_DISPOSITION:` lines above the refusal are what the store holds at the pin;
the receipt and the body aren't trusted for this, because the lane writes them.
Land also reads the signed non-security rows `ready` copied into the READY note at
the pin, under the same checks. A receipt id the store lacks usually means this
lander reads another `GSTACK_STATE_ROOT` or approvals mirror than the owner recorded
into (security-class rows never go in the note), or that the row was removed after
the receipt was written. A pin missing from the clone, a shallow
clone that can't prove whether a row's head is in the pin's history, and any other
git error while checking a head also refuse here. In a full clone, a row whose head
commit is gone after a rewrite and gc just doesn't apply.

**Fix.** Read each `GATE_DISPOSITION:` line: the fingerprint, gate id, head, who
recorded it, the reason and the owner's words. If the owner did approve that gate
change, rerun with `--accept-gate-disposition <approval id>` for each one. If not,
don't accept it; the lane restores the gate. When the store can't be read, or holds
none while the receipt lists some, point `GSTACK_APPROVALS_DIR` at the directory the
owner recorded into. In a shallow clone, run `git fetch --unshallow` and rerun.
When the receipt or the body is what differs, the lane reruns
/gstack-ship and `ready` at the pin. See
[gate dispositions](../../docs/ship-policy.md#gate-disposition-acceptance).

<a id="queue-land-checks"></a>
### `QUEUE_LAND_CHECKS`

**Meaning.** A check at the pin is red or pending, or a required check never
ran there. Nothing was merged.

**Fix.** Pending: `gstack-pr-wait <n> --until green`, then rerun land. Red:
the lane fixes it at a new head (a flaky case gets its one rerun under rule
16). Missing: dispatch that workflow on the branch, then rerun land.

<a id="queue-land-merged-checks"></a>
### `QUEUE_LAND_MERGED_CHECKS`

**Meaning.** `origin/main` moved since the pin's merge base, and a
`land.merged_checks` command or the `land.merged_ci` run failed on the pin merged
onto main's tip. The message names the command, its exit and its last output
lines, or the CI run and its conclusion. Nothing was merged. When the message
says the checks changed files land's later git and gh calls read (the
checkout's git config, hooks, `commondir` or `gitdir` files, its `.git`, a config
file git includes, the global git config, gh's config, or the pinned `git` or
`gh`), land made no further git or gh call, pushed no lock release, and a
`LOCK: warn` line says the land lock stays held.

**Fix.** For changed files, hold: nothing goes back to the lane yet. Inspect
each named path and restore it from a trusted copy (delete a hook the checks
added) before any git command in that checkout, then release the lock without
running the checks with `gstack-ship-queue land --pr <n> --pin <sha>` (no
`--allow-repo-commands`), and find out why the PR's checks wrote there before it
lands. For a failed command or a red CI run, read the output or the failed job;
a flaky case gets one rerun (for a failed command, rerun land; for a red
`land.merged_ci` run, rerun that run with `gh run rerun <id>` and then land,
which waits on its new attempt, because land reuses the newest run on the same
merged tree and would otherwise find the same red run), and a real failure goes back to the lane,
which merges `origin/main` into the branch, fixes it, pushes, waits for the
required checks, runs /gstack-ship and `ready` at the new head, and sends a new READY.

<a id="queue-land-not-clean"></a>
### `QUEUE_LAND_NOT_CLEAN`

**Meaning.** GitHub doesn't report the PR `MERGEABLE` and `CLEAN`, or, on a
stale base, the pin conflicts with main's tip (the message names the files).
Nothing was merged.

**Fix.** `CONFLICTING`: the lane merges the base into its branch, resolves,
runs /gstack-ship and `ready` at the new head. `UNKNOWN`: GitHub is still
computing, so rerun land in a minute. `BLOCKED` or `BEHIND`: meet the branch
rule it names.

<a id="queue-land-unverified"></a>
### `QUEUE_LAND_UNVERIFIED`

**Meaning.** GitHub merged the PR, but the base branch's merge commit tree
isn't the pin merged onto that commit's parent, so something besides the
reviewed pin reached main, or the merge commit's parent is neither in the pin
nor the base land checked, so main moved between land's check and the merge,
and `land.merged_checks` then failed on the landed tree or the base policy
lists none. No land note was written.

**Fix.** For a tree mismatch, compare the merge commit with `git merge-tree
--write-tree <parent> <pin>`, revert what doesn't belong to the PR, and report
it to the Captain. For a parent the pin doesn't contain, run the free checks on
main at the merge commit; if one is red, fix forward or revert the PR, and
report it to the Captain.

<a id="release-stamp-empty"></a>
### `RELEASE_STAMP_EMPTY`

**Meaning.** `gstack-release-stamp open` (or `gstack-restamp --release`) found
no changelog fragment on the base, so there's nothing to release. No branch or
PR was created.

**Fix.** Nothing to do. The next release stamp folds whatever fragments PRs
land in the meantime. The stable cut still tags the current VERSION if that
version has no tag yet.

<a id="release-stamp-invalid"></a>
### `RELEASE_STAMP_INVALID`

**Meaning.** One of two things. A release stamp was asked to run somewhere other
than a clean checkout of `origin/<base>`, or the base policy has no
`changelog_fragments`. Or `land --pin` (or the Version Gate) was given a
`release/<version>` head that is more than the release stamp of its merge base:
it changes a file outside the stamp, deletes a release output, skips or adds a
fragment, or carries a version other than the base's plus the fragments' bump. Nothing was written or
merged.

**Fix.** Close the bad release PR and run `gstack-release-stamp open` again.
It stamps a fresh checkout of `origin/main`. Never edit a `release/<version>`
branch by hand.

<a id="queue-train-stamp-mismatch"></a>
### `QUEUE_TRAIN_STAMP_MISMATCH`

**Meaning.** While building a stamped train (`changelog_fragments`), a prefix
S_i could not be stamped, or it is not the merge of S_(i-1) and its pin
modulo stamps, or it rewrote an earlier release entry, or it differs from the
plain prefix T_i outside release paths. Nothing was pushed or dispatched. See
[stamped trains](../../docs/ship-policy.md#train-land).

**Fix.** Read the named slot and files. A stamp hook (`restamp_command`,
`release_tool`) that writes product files is fixed in the hook; an invalid
fragment goes back to its lane. Otherwise rebuild the train without that slot
and report it.

<a id="queue-train-moved"></a>
### `QUEUE_TRAIN_MOVED`

**Meaning.** A PR's head is no longer the SHA the train pinned (at build, or
past its pin beyond stamps at verify), so the train would not test what
merges. At verify after earlier slots merged, the queue also freezes
(`QUEUE_TRAIN_FROZEN`). At `train land` it is a PR head or branch that moved
off the pin (or off land's own stamp commit); land never overwrites it.

**Fix.** Ask the lane for a fresh READY on the new head, then build the train
with the new pin (`train build --prs <n>@<new sha>,…`).

<a id="queue-train-conflict"></a>
### `QUEUE_TRAIN_CONFLICT`

**Meaning.** Merging a PR onto the prefix before it conflicts outside the
version files and the CHANGELOG. From `train build`, the
`QUEUE_TRAIN_CONFLICT:` line names the PR, the conflicting files and the PRs
merged before it, and the check runs before the fill rule, so a filling train
finds it too. From `ready --no-screen`, the prefix is the base itself: the
`BASE_OVERLAP:` line names the files the base moved onto since the head
forked, and the train would stop at this PR (under `--screen` the same
conflict is `QUEUE_SCREEN_STALE_REF`). Nothing was dispatched and no branch
was pushed.

**Fix.** From `train build`, run the printed `train build --prs <list without
that PR>`. The PR's lane reports the conflict to the controller and, on its
word (crew template rule 14), merges main into the pin (with the earlier PRs
once they land), resolves, pushes, runs /gstack-ship and reports READY again.

<a id="queue-train-free-red"></a>
### `QUEUE_TRAIN_FREE_RED`

**Meaning.** The free tests dispatched on `train/<nonce>` are red, cancelled,
missing (no `workflow_dispatch` run appeared before `--free-timeout`) or ran
on another SHA, so the paid gate was not dispatched.

**Fix.** Read the free-tests run. A PR-caused red drops that PR (`train build
--prs <list without it>`); a flaky test goes to its owner before the next
build.

<a id="queue-train-dispatch-unknown"></a>
### `QUEUE_TRAIN_DISPATCH_UNKNOWN`

**Meaning.** A train dispatch was attempted, but no run carrying its nonce
appeared, so whether it started is unknown (`gh workflow run` can fail after
GitHub accepted the dispatch). It is never dispatched again blindly.

**Fix.** Run `gstack-ship-queue train status --train <nonce>`. It adopts the
run carrying the nonce, or marks the dispatch absent; only then does
`train build --train <nonce>` dispatch it again, under the same nonce.

On a train with `gates`, a workflow is sent at most twice per prefix. When
neither send shows a run carrying the nonce, `train build` (and `train watch`)
refuses with this code instead of sending a third: run `train doctor` (a
run-name without the nonce is the usual cause), fix the workflow on the base
branch, then build a new train.

<a id="queue-train-waiting"></a>
### `QUEUE_TRAIN_WAITING`

**Meaning.** The train has fewer PRs than `train.max_size` and its oldest
READY PR has waited less than `train.fill_hours`, so it does not dispatch
yet. The message prints when it will. The scratch merges already ran: the
`MERGE_CHECK: T1..T<k> merge clean onto <base>@<sha>` line above it says every
seated pin merges in slot order (a pin that does not is `QUEUE_TRAIN_CONFLICT`
instead), and a `#<pr> BASE_OVERLAP:` line names a pin whose files the base
moved onto since it forked.

**Fix.** Add READY PRs, rerun after the printed time, or pass `--urgent` for a
one-PR train.

<a id="queue-train-pending"></a>
### `QUEUE_TRAIN_PENDING`

**Meaning.** The train's run (free tests, the full gate or the bisect) has
not finished, so there is no verdict yet. The same code covers a `train watch`
that reached its timeout, `verify --pr <n> --screen` on a screen run still
going, `verify --post-merge` on checks that have not settled, a
`ready --dispatch-ci` workflow run still going at its `--timeout`, a `train
build` or `train verdict` while another process holds the train's lease or
runs one of its command gates, and a `train land` whose previous slot's
post-merge checks have not settled; each prints the command to rerun as
`NEXT:`.

**Fix.** Rerun the printed `NEXT:` command later. Nothing is dispatched again
while a run is pending.

<a id="queue-train-incomplete"></a>
### `QUEUE_TRAIN_INCOMPLETE`

**Meaning.** The train gate did not complete its census: INFRA or INCOMPLETE
panels, an unbound, partial or cancelled shard, a slice killed before its
upload, a record bound to another nonce, head or tree, or no published
record. An incomplete gate is never green.

**Fix.** When every gap is machine-classified INFRA or INCOMPLETE, take the
one re-dispatch EVAL_POLICY.infraRedispatch allows (`train rebuild --train
<nonce> --infra`) and report both runs. Otherwise diagnose the run.

On a train with `gates` it means a prefix gate is incomplete (a required job
that was skipped or never ran, for example); the `PREFIX:` line names the
run. `train rebuild` refuses, so diagnose that run and build a new train.

<a id="queue-train-red"></a>
### `QUEUE_TRAIN_RED`

**Meaning.** The train's full gate is red on the train tree; the message names
the red cases. Its PRs do not merge, and nothing is retried to change the
verdict.

**Fix.** Bisect the red cases (`train bisect --train <nonce> --spend-cap
<usd>`). After a rebuild's second red, route the cases to a repair lane.

On a train with `gates` there is no bisect: T<i> is the first red prefix after
a green one and every later prefix is red, so slot i is the culprit. The slots
before it land (`train land`, or `train watch --land`), the culprit goes back
to its lane, and `NEXT:` builds the rest into a new train.

<a id="queue-train-red-on-main"></a>
### `QUEUE_TRAIN_RED_ON_MAIN`

**Meaning.** The bisect found the red cases red on every prefix, main (T0)
included: main is broken, not the train's PRs.

**Fix.** Fix forward on main first (a one-PR train), then rebuild this train
unchanged.

On a train with `gates`, no bisect runs: T0 (main) is red on its own gate run,
or red on anything other than exactly slot 1's `FIXES_BASE_RED` cases.

<a id="queue-train-unattributed"></a>
### `QUEUE_TRAIN_UNATTRIBUTED`

**Meaning.** The bisect pattern blames no PR and not main: all green, or not
monotone. One trial per prefix cannot tell a flake from a break.

**Fix.** All green: the one preregistered rebuild (`train rebuild --train
<nonce>`), reporting both runs. Any other pattern: a repair lane, then a
changed train once the repair merges.

On a train with `gates` it means a red prefix is followed by a green one.
Repair the red cases or seat the PRs in another order (`--order`); `train
rebuild` refuses, so this train never runs again unchanged.

<a id="queue-train-bisect-capped"></a>
### `QUEUE_TRAIN_BISECT_CAPPED`

**Meaning.** The bisect's reserved price (every case×prefix trial, trials
without cost data at `train.trial_reservation_usd`) passes `--spend-cap`.
Prefixes that fit were launched, completed prefixes are kept, and the
outcome stays unattributed; it is never green.

**Fix.** Resume with a higher cap (`train bisect --train <nonce> --spend-cap
<usd>`). Only prefixes without a result run.

<a id="queue-train-prefix-invalid"></a>
### `QUEUE_TRAIN_PREFIX_INVALID`

**Meaning.** A bisect prefix is not an ancestor of the train head on
`train/<nonce>` (the branch moved), or a red case is not in the gate's plan,
so the bisect inputs are refused before any dispatch.

**Fix.** Check that `train/<nonce>` still points at the recorded head
(`train status`). A moved branch needs a new train.

<a id="queue-train-rebuild-refused"></a>
### `QUEUE_TRAIN_REBUILD_REFUSED`

**Meaning.** `train rebuild` is not allowed: there is no bisect record (or,
with `--infra`, no INFRA/INCOMPLETE-only census), the bisect was not all
green, or the train was already rebuilt or re-dispatched once.

**Fix.** Route the red cases to a repair lane; the train is rebuilt only once
the repair merges (a changed train).

<a id="queue-train-tree-mismatch"></a>
### `QUEUE_TRAIN_TREE_MISMATCH`

**Meaning.** Main's tree is neither the train's prefix before this PR nor the
one after it, modulo stamps, so the merge would not publish what the gate
tested. After a merge, a main that differs from the prefix after the PR in
the CHANGELOG alone, while being its own first parent's CHANGELOG plus the
PR's own entry (the rule the pre-merge verify applied to the head), is not a
mismatch ([one CHANGELOG rule, before and after](../../docs/ship-policy.md#run-a-merge-train)).
For a stamped train, `train land` compares exact trees: main must be S_(i-1)
before the merge, must not move during the slot's checks, and must be S_i
after it ([stamped trains](../../docs/ship-policy.md#train-land)); main equal to an
earlier prefix refuses without freezing and names the slot to land first.

**Fix.** Stop merging. If a PR of the train merged (verified, or reported
MERGED by GitHub without a verified tree, slot 1's own squash included), the
queue is now frozen (`QUEUE_TRAIN_FROZEN`); otherwise build a new train on
current main. When whether a slot merged on GitHub cannot be read, verify
refuses with `QUEUE_PROOF_MISSING` instead of either answer; rerun it once
`gh pr view` answers.

<a id="queue-train-stale"></a>
### `QUEUE_TRAIN_STALE`

**Meaning.** Verify found main's tree outside this train's prefixes, but every
slot of the train already merged on GitHub and main's SHA is a prefix another
train's verify confirmed, so the record is stale: its PRs landed and later
trains moved main on. Comparing today's main with its prefixes proves nothing,
so the queue is not frozen and no backstop is dispatched (train 24's record
did both on a main train 28 had verified, #3519). Other trains are read after
the notes ref, so a machine that never ran the later train still sees it.

**Fix.** `gstack-ship-queue train prune --stale --train <nonce>` settles the
record. When some slot is not merged, no train verified main's SHA, or verify
ran with `--no-fetch`, verify freezes as before (`QUEUE_TRAIN_FROZEN`). A queue
another machine already froze stays frozen; the refusal prints its freeze
lines.

<a id="queue-train-base-red"></a>
### `QUEUE_TRAIN_BASE_RED`

**Meaning.** A conditional (base-red) PR or its fixer cannot ride this train.
The train's policy has no `gates`, the fixer is missing or not at slot 1, two
PRs declare `FIXES_BASE_RED`, the condition expired, or the fixer's own prefix
T1 is red. `ready --fixes-base-red` also refuses up front, before writing a
readiness record, when a key is one the configured gates can never report: a
bare test name, an unknown workflow, a recorded-test key (`<workflow>:<id>`) on
a gate with no `record`, or an out-of-range `command:<n>`.

**Fix.** For a refused key, copy the exact `red=` keys from the `PREFIX: T0`
verdict line (use `--fixes-base-red-file`, one key per line, when a key holds a
comma) and rerun `ready`. Otherwise, seat the fixer at slot 1 of a train with gates and build again. A red
fixer prefix is the fixer lane's to repair; an expired condition is classified
again by its lane ([ship-policy.md](../../docs/ship-policy.md#train-gates)).

<a id="queue-train-spend-cap"></a>
### `QUEUE_TRAIN_SPEND_CAP`

**Meaning.** A command gate's next Ubicloud run would pass that gate's spend
cap for the train, or `UBI_OWNER` is not set. Nothing more ran; finished runs keep
their outcomes.

**Fix.** Set `UBI_OWNER` to your thread code and rerun `train build --train
<nonce>`. For the cap, raise `spend_cap_usd` (or lower `timeout_sec`) on the
base branch, then build a new train on the new main: the policy commit moves
main past T0.

<a id="queue-train-land-method"></a>
### `QUEUE_TRAIN_LAND_METHOD`

**Meaning.** This slot must land through an update commit (stamped train,
strict protection, conditional PR, or release-file resolution), and
`train.land.merge_method` is `rebase`, which would replay commits instead of
landing the gated tree.

**Fix.** Set `merge_method` to `squash` or `merge` on the base branch, then
build a new train on the new main: the policy commit moves main off this
train's prefixes.

<a id="queue-train-init-refused"></a>
### `QUEUE_TRAIN_INIT_REFUSED`

**Meaning.** Open PRs bump the version and the policy neither declares
`changelog_fragments` nor stamps at merge, so every train merge would conflict
on the version. The `VERSION_PRS:` line names them.

**Fix.** Adopt `changelog_fragments` (recommended) or `queue_mode:
stamp-at-merge` on the base branch, then run `train init` again.

<a id="queue-train-doctor-findings"></a>
### `QUEUE_TRAIN_DOCTOR_FINDINGS`

**Meaning.** The live train block and the repository disagree. Each
`FINDING:` line names one problem: a gate workflow missing, without the
`nonce` input or run-name, a required job it does not define, a global
concurrency group, a push trigger on `train-prefix/` refs, a workflow never
green on the base, a command gate cap below what a full train reserves, a
merge method GitHub refuses, or `rebase` as the merge method.

**Fix.** Fix each finding on the base branch (`train init` prints the
snippet), then run `train doctor` again.

<a id="queue-base-red-no-train"></a>
### `QUEUE_BASE_RED_NO_TRAIN`

**Meaning.** `ready --base-red` or `--fixes-base-red` needs a train that gates
every prefix, and the base policy has no train block with `gates`.

**Fix.** Wait for the base to pass the cases and run `/gstack-ship --resume`, or turn
on a train with gates on the base branch.

<a id="ship-base-red-fixer"></a>
### `SHIP_BASE_RED_FIXER`

**Meaning.** `ready --base-red` names no fixer, the receipt carries no
`base_red` block, or the condition was classified on an older base.

**Fix.** Pass `--fixer <pr>` naming the PR whose merge fixes the cases; after
a base move, run `gstack-base-red classify` and /gstack-ship again first.

<a id="queue-train-frozen"></a>
### `QUEUE_TRAIN_FROZEN`

**Meaning.** A train stopped partway through publication, so main holds a
prefix no gate covered on its own. The `QUEUE_TRAIN_FROZEN:` line lists the
merged PRs (a slot GitHub reports MERGED counts as merged, verified tree or
not, and the reason then says `merged on GitHub without a verified tree`, so
the repair's rebuild never seats it again), main's tree and the backstop run
dispatched on main's SHA. The record is built from the one GitHub read that
decided to freeze: a slot that read MERGED stays merged even when `gh pr view`
stops answering a moment later, and a slot whose state could not be read when
another slot had merged is left out of `unmerged` and named in the reason
(`#<n> unreadable on GitHub, left out of unmerged; seat it in a train by hand
once gh pr view answers`), so the rebuild after the repair never seats a PR
that may already be in; the record keeps it under `unreadable`, an
`unreadable:` line prints it, and the `NEXT:` after the repair names it for a
`gh pr view` check. The
freeze lives in local state and on `refs/notes/gstack-trains`. Ordinary
trains and other trains' merges are refused until a repair lands.

**Fix.** Admit one repair PR at its exact head (`train build --repair --prs
<n>@<sha>`). The freeze clears when verify finds main's tree after that merge
in a green record; `NEXT:` then builds a train of the PRs still unmerged.

Under `merge: direct` trains are off, and a red main backstop (`train
backstop` in the line) freezes `land --pin` the same way. Land the one repair
with `gstack-ship-queue land --pr <n> --pin <sha> --repair`. It runs every
normal pin check, then records the repair on the freeze under the land lock
(`REPAIR: #<n>@<sha> admitted under the land lock`) and lands it; the freeze
stays active. The next main backstop clears it when its gate is green on that
main (`BACKSTOP: freeze cleared (repair #<n>; backstop <run> green on <sha>)`).
Once main's policy declares `release_gate`, the backstop stands down: `land --pin` only warns (`FREEZE: warn only:`) about a backstop freeze left from before and lands, and `release-cut` lets that freeze go once a green release gate sits on a commit that contains the freeze's main ([release_gate](../../docs/ship-policy.md#direct-freeze)).
A second `--repair` is refused while the admitted one has merged at its
recorded pin and no backstop has judged it; one that never merged there gives
way. See
[direct freeze](../../docs/ship-policy.md#direct-freeze).

<a id="backstop-freeze-stands"></a>
### `BACKSTOP: green, but the freeze stands`

**Meaning.** The main backstop gated main green, but the active freeze
lacks the evidence to clear: no repair was admitted, the admitted repair has no
`land` note (it was merged outside `land --pin --repair`), main doesn't contain
that merge, main isn't at or after the freeze's main, or main moved past the
gated commit (that push's backstop judges it). A train's freeze clears through
its repair train's verify instead.

**Fix.** Land the repair with `gstack-ship-queue land --pr <n> --pin <sha>
--repair`. A repair that merged at its recorded pin but has no `land` note (the
post-merge tree check could not finish) gets the note when you rerun that
command, which goes straight to the tree check. Main doesn't move while
frozen, and the backstop runs only on a push, so then gate the same commit
again with the command the line names: `gh run rerun <backstop run id> -R
<owner/repo>`. Nothing else clears the freeze.

<a id="backstop-red-frozen"></a>
### `BACKSTOP: red, and the queue is already frozen`

**Meaning.** A red gate on main never writes a second freeze. On a backstop
freeze it rewrites the reason with this red run and keeps `frozen since main
<sha>`. When main contains the admitted repair's merge and the gate concluded
`failure`, the reason adds `repair #<n> did not turn main green` and the repair
slot is freed. A gate that never judged it (no run, cancelled, past the
deadline) adds `repair #<n> was not judged` and keeps the slot: gate that main
again with `gh run rerun <backstop run id> -R <owner/repo>`, as the reason
says.

**Fix.** Land the next repair (revert or fix-forward) with `land --pin
--repair`.

<a id="queue-wave-conflict"></a>
### `QUEUE_WAVE_CONFLICT`

**Meaning.** `wave build` merged the constituents in order with the train's
merge rules, and one conflicts with the wave so far outside the CHANGELOG and
the stamp files. Nothing was pushed. The record (state `conflict`) names the
PR, the files and a worktree under the state root where the merge is in
progress. `--continue` refuses until that worktree holds one committed merge
of the constituent's pin onto the recorded commit with a clean tree.

**Fix.** Resolve the files in the printed worktree, `git -C <worktree> commit
--no-edit`, then `gstack-ship-queue wave build --wave <nonce> --continue`. Or
build the wave without that PR.

<a id="queue-wave-moved"></a>
### `QUEUE_WAVE_MOVED`

**Meaning.** A wave no longer lands what its record names: a constituent was
pushed, closed or merged after it joined (heads freeze once in), the wave
branch carries a merge that is not a constituent's pin (main merged in, for
example), a pin is missing from the branch, or the wave was rebuilt and this
PR is the old one. The same code refuses a constituent that targets a branch
other than the base (a stacked PR's pin carries its parent's commits), a
wave that was released, and a `--drop` or `--release` while the wave PR is
still open, since a train that already admitted it would still land it.

**Fix.** Close the wave PR if one is open, then rebuild without the moved PR,
`wave build --wave <nonce> --drop <pr>`, which makes a new wave branch and PR (never a
force-push); run /gstack-ship and READY the new wave PR. The moved PR goes back to
its owner and rides on its own or in a later wave. A stacked PR rides on its
own; after a release, each constituent is READY'd on its own.

<a id="queue-wave-duplicate"></a>
### `QUEUE_WAVE_DUPLICATE`

**Meaning.** A PR would land twice or waves would nest: it is already a
constituent of another live wave, `train build` was handed both a wave PR and
one of its constituents (or two waves sharing one), a wave PR was named as a
constituent, or a constituent of a live wave was READY'd or handed to `train
build` on its own.

**Fix.** Keep each PR in one place: drop the separate pin from `train build`,
or rebuild one wave without the shared PR. A constituent of a live wave lands
through the wave PR.

<a id="queue-wave-size"></a>
### `QUEUE_WAVE_SIZE`

**Meaning.** A wave carries 3 to 6 PRs by default (R46). `--min` and `--max`
change the bounds for one command.

**Fix.** Add or remove PRs; `wave plan` suggests area groups. Fewer PRs than
the minimum ride as single train slots.

<a id="queue-wave-unknown"></a>
### `QUEUE_WAVE_UNKNOWN`

**Meaning.** A PR's head branch is `wave/<nonce>`, or a command named a
nonce, but no wave record exists in local state or on
`refs/notes/gstack-trains`. `ready` and `train build` refuse rather than
treat the PR as an ordinary one, since its constituents cannot be checked.

**Fix.** `gstack-ship-queue wave status` lists the known waves. When the
record is gone, rebuild the wave with `wave build --prs`.

<a id="queue-wave-dependent"></a>
### `QUEUE_WAVE_DEPENDENT`

**Meaning.** `wave build --drop <pr>` was asked to drop a PR whose pin is an
ancestor of another constituent's pin (a stacked PR), so the rebuilt wave would
still land the dropped code.

**Fix.** Drop the containing PR too, or keep the PR in the wave.

<a id="queue-wave-not-merged"></a>
### `QUEUE_WAVE_NOT_MERGED`

**Meaning.** `wave settle` found no PR merged into the base branch whose head
branch is the wave branch, its merge commit is not on the base branch, or that
merge's tree is neither the PR's head tree nor that head merged onto the
merge's parent, so it cannot say the constituents landed. Nothing was commented or closed.

**Fix.** Land the wave PR through its train (`train land`), then rerun
`gstack-ship-queue wave settle --wave <nonce>`.

<a id="queue-receipt-missing"></a>
### `QUEUE_RECEIPT_MISSING`

**Meaning.** The PR body carries no valid ```gstack-ship-receipt``` block, so
/gstack-ship never ran on this branch (or its receipt was lost when the body was
rewritten). `gstack-ship-queue ready` refuses to READY it, `train build`
refuses the pin by PR number before any write, push or dispatch (dry run
included), and `verify --train` refuses the slot. The block still prints the
informational `SHIP_RECEIPT: none in the PR body` (or `invalid`) line. There
is no flag that skips this check (Garry, 2026-10-25: use the gstack ship skill
before merging PRs; [ship-policy.md](../../docs/ship-policy.md#ship-before-ready)).

**Fix.** Run /gstack-ship on the branch. Unattended, it ends by writing the receipt
into the PR body (`gstack-ship-receipt write --pr <n> … --body <file>`, then
`gstack-post pr-body`) when an open PR exists for the branch at HEAD;
otherwise it leaves the receipt in `.gstack/tmp/ship-receipt.md` and the
parent posts it ([unattended.md](../../docs/unattended.md)). Then rerun
`gstack-ship-queue ready --pr <n> --screen|--no-screen` and send the new READY
block.

<a id="queue-receipt-stale"></a>
### `QUEUE_RECEIPT_STALE`

**Meaning.** The PR body's ship receipt is valid but names another head than
the one being READY'd or merged (a push after /gstack-ship, a receipt copied from
another PR, or a `pr` field for another PR), so the receipt does not cover
what would merge. The one accepted difference is a train slot's stamp: when
the current head is the pinned head's stamp commit (same tree modulo stamp
files, or the pin with main merged in at slot 2 and later), the receipt
written for the pinned head is the binding one and `verify --train` accepts it.
It also refuses a receipt an older gstack carried through a scoped re-check
(its `carry.reason` names `scoped re-check by`), even at its own head: the code
that hop covered never got a full review (GST-2706,
[rounds per pull request](../../docs/review-policy.md#rounds-per-pull-request)).
It also refuses a receipt that records no reviewer run, even at its own head: the
message then starts with `REVIEW_SUBSTANTIVE_MISSING`. A docs-only head the review
plan runs no reviewer on passes with `REVIEWERS: not_required`, and a receipt that
records a platform review of that head passes too
([what the receipt records](../../docs/review-policy.md#what-the-receipt-records)).

**Fix.** For `REVIEW_SUBSTANTIVE_MISSING`, rerun `gstack-ship-receipt write` on the
machine where the review ran, which records reviewers that ran through
`gstack-review-dispatch` without another review, and post the body. Replies saved any
other way are recorded first, with `gstack-review-dispatch` `pass`, then `sent` and
`collect` for each; that pass counts as a review round. Run /gstack-ship only when no
reviewer read this head. For any other cause,
rerun /gstack-ship on the current head so the receipt names it. Then rerun
`gstack-ship-queue ready --pr <n> --screen|--no-screen`. A lane never stamps
to fix this: the stamp comes only when the slot is called.

<a id="queue-receipt-conditional"></a>
### `QUEUE_RECEIPT_CONDITIONAL`

**Meaning.** The PR body's ship receipt carries a `base_red` block: /gstack-ship's
Step 5 failed on cases `gstack-base-red` proved are the base branch's own, so
/gstack-ship paused before READY ([base_red](../../docs/ship-policy.md#base-red)). Nothing
READYs, trains, carries or merges on it, except on a train with `gates`, where
`ready --base-red --fixer <pr>` READYs it to ride behind its fixer at slot 1
([base-red PRs](../../docs/ship-policy.md#train-gates)).

**Fix.** Wait for the base to pass those cases (`gstack-base-red wait --pause
<file>`), then run `/gstack-ship --resume <record>`, which reruns Step 5 and rewrites
the receipt without `base_red`.

<a id="queue-receipt-base-mismatch"></a>
### `QUEUE_RECEIPT_BASE_MISMATCH`

**Meaning.** The PR body's ship receipt was reviewed against another branch
than the queue's base: its `base` names a parent branch, as a
[stacked child's receipt](../../docs/ship-policy.md) does (#3570), while the PR now
targets the base. That receipt covers only the change since the parent, so
the parent's commits the PR carries were never reviewed under it. `ready`,
`land --pin` and train build refuse it while the parent is open, instead of
landing the parent's commits past the parent's own receipt and READY.
A receipt whose `base` is the queue's base (`main` or `origin/main`),
including a stacked child reviewed against the base (GST-1199), is
unaffected. For `ready` without `--base`, the queue's base is the branch the
pull request targets, so a pull request into a non-default branch whose
receipt names that branch passes; `land` still uses the default branch unless
`--base` names another (GST-3445). `ready` refuses an explicit `--base` that
is not the pull request's base, and any base that differs from the one GitHub
reports, with QUEUE_NOT_READY.

**Fix.** Land the parent first, merge the base into this branch and push.
Then run `gstack-ship-receipt carry --pr <n> --base <base>`: it moves the receipt to the base when the parent fully landed
and the child is unchanged, and from then on the receipt names the base. If
the carry refuses, rerun /gstack-ship against the base. Then rerun
`gstack-ship-queue ready --pr <n>`.

<a id="base-red-unconfigured"></a>
### `BASE_RED_UNCONFIGURED`

**Meaning.** `origin/<base>`'s ship policy has no `base_red` block, so
`gstack-base-red` cannot reproduce a failure there and every Step 5 failure
stays in-branch. An invalid ship policy on the base counts the same (the
invalid key is printed first). `wait` prints it when the block was removed
after the pause.

**Fix.** Use /gstack-ship's usual triage. To let /gstack-ship pause on a red base, add
`base_red` to `.gstack/ship-policy.json` on the base branch
([base_red](../../docs/ship-policy.md#base-red)).

<a id="base-red-unnamed"></a>
### `BASE_RED_UNNAMED`

**Meaning.** The failure evidence names fewer failures than the lane reported,
so an unnamed failure could be the PR's.

**Fix.** List every failing test (`id`, `file`, first error line as
`signature`) with `total` equal to the lane's failure count, and classify again.

<a id="base-red-repro-error"></a>
### `BASE_RED_REPRO_ERROR`

**Meaning.** `gstack-base-red` could not run the reproduction: the base or HEAD
did not resolve, the PR's diff was unreadable, the scratch checkout failed, or
`setup` exited non-zero. Every failure stays in-branch.

**Fix.** Read the printed detail. Fetch the base, or fix the `base_red.setup`
command on the base branch, then classify again.

<a id="base-red-pause-expired"></a>
### `BASE_RED_PAUSE_EXPIRED`

**Meaning.** The pause is older than 24 hours, so its classification is stale.

**Fix.** Report the paused PR to its Captain or owner, then start /gstack-ship again on
the current base; it classifies afresh.

<a id="base-red-wait-timeout"></a>
### `BASE_RED_WAIT_TIMEOUT`

**Meaning.** No new base head passed the paused cases before `gstack-base-red
wait`'s `--timeout`.

**Fix.** Run `wait` again (the pause stays valid until it expires), or find who
owns the base's red.

<a id="base-contains-head"></a>
### `BASE_CONTAINS_HEAD`

**Meaning.** A base-relative step (`gstack-ship-queue ready`, `land` and
`train` receipt binding, `gstack-review-plan`, `gstack-pregate`,
`gstack-gate-diff`, `gstack-diff-scope`, `gstack-docs-candidate snapshot`)
was given a base that is the head or already contains it, while the branch
has commits its real base lacks. The comparison would read the branch against
itself and report no changes, a false green. The usual cause is a checkout
made by a PR flow: `refs/remotes/origin/HEAD` names the PR branch and there is
no local `main` (GST-774). The detail names the base, the head, and the real
base (the PR's base from `gh`, else the remote's live HEAD from
`git ls-remote --symref`, else `origin/main`, else `origin/master`). For
a pull request's head the queue refuses whenever the base contains it. On the
base branch itself, on a detached HEAD, and on a fresh branch with no commits
past its base, the step runs as before, except `gstack-pregate clear`, which
refuses a base that contains the recorded head on a branch or a detached
checkout, before it reads that base's policy. `gstack-diff-scope` reports it as
`SCOPE_ERROR=base_contains_head` (all flags false, exit 2) with the reason on a
comment line.

**Fix.** Pass the real base (`--base main`, or the PR's base branch). When
`origin/HEAD` names the checked-out branch, `git remote set-head origin main`
repairs every default at once.

<a id="queue-receipt-depth-raised"></a>
### `QUEUE_RECEIPT_DEPTH_RAISED`

**Meaning.** `ready` or `train build` recomputed the review depth the head
needs from git (the range against the base ref, `origin/<base>` in `ready`
and `<remote>/<base>` in `train build`, the base commit's
generated-output registry, and the receipt's gate scan when it names this
head) and the receipt's `review_depth.depth` is below it, or the receipt comes
from a gstack that records `gstack_version` but carries no `review_depth`. The
`REVIEW_DEPTH:` line prints the receipt's depth, the required depth, runtime
lines, the class, the reasons and the inputs (`base@`, `registry@`,
`gate_scan@` or `missing`). A gate scan recorded for another head counts as
missing, which makes the head need `full`. The receipt is unchanged.

**Fix.** Run /gstack-ship on the head the READY names; it reviews at the depth
`gstack-review-plan` plans for that head and writes a receipt that records it.
Never edit `review_depth` by hand ([review-policy.md](../../docs/review-policy.md#review-depth)).

<a id="queue-receipt-exception-invalid"></a>
### `QUEUE_RECEIPT_EXCEPTION_INVALID`

**Meaning.** The receipt records a documentation exception (`docs.exception`) that
the queue cannot accept: the record does not parse, or the PR body no longer
carries its `Documentation exception: …` line word for word, or the receipt still
records a review-loop exception, which GST-3562 part 4 removed: run /gstack-ship
again for a fresh receipt.

**Fix.** Restore the line in the PR body exactly as `write` printed it, or run
/gstack-ship again and record the owner's acceptance with `--docs`
([ship-policy.md](../../docs/ship-policy.md#ship-receipt)).

<a id="queue-receipt-targeted-missing"></a>
### `QUEUE_RECEIPT_TARGETED_MISSING`

**Meaning.** `ready`, `train build` or `land` recomputed the targeted
classes the head needs (money, gate, auth, secret) from git, and the receipt's
`review_targeted` does not cover every one of them with a `done` pass. The
`REVIEW_TARGETED:` line prints the required classes, the classes a done pass
covered (`legacy` when the receipt records no targeted pass) and
`verdict=missing`, or `verdict=failed` when the recorded pass failed. A
head that needs no class passes whatever the receipt records. The receipt is
unchanged.

**Fix.** Run /gstack-ship on the head the READY names so the targeted reader runs on
every required class and `gstack-ship-receipt write --review-targeted` records
a done pass ([review-policy.md](../../docs/review-policy.md#targeted-pass-on-money-gate-auth-and-secret-code)).
Never edit `review_targeted` by hand.

<a id="queue-screen-stale-ref"></a>
### `QUEUE_SCREEN_STALE_REF`

**Meaning.** `ready --screen` refuses with this code when the PR conflicts with
the base beyond the CHANGELOG and the stamp files (the message lists the
conflicting paths) or when it cannot list the remote's refs. A missing or
lagging merge ref alone no longer refuses (see Fix). The rest of this
paragraph is why such a ref cannot be screened directly: `ready --screen`
dispatches the screen against GitHub's `refs/pull/<n>/merge`, and that ref can
be missing or still merge an older head than the PR's pushed head. GitHub
stops recomputing the merge ref while the PR conflicts with the base (a CHANGELOG-only conflict after a stamp
counts), so a screen dispatched there checks out the old merge, sees itself
superseded, plans 0 cases and reports success. GSTA-95 hit this on #3431:
`ready` printed `SCREEN_DISPATCH:` as if a screen ran. `ready` now compares
the merge ref's second parent with the PR head before dispatching, and a
finished screen that planned no cases is never adopted as a screen. A screen
run uploads no train record, so the evidence is its plan: a superseded run
skips `plan-slices` and uploads no `paid-plan` artifact, and a manifest with
nothing planned counts the same. `ready --screen` dispatches a fresh one and
`train build` prints `SCREEN: #<n> run <id> planned no cases (no paid-plan
artifact; …)` or `… planned no cases (an empty plan manifest; …)`, each
ending `; counted as not-run, the slot rides unscreened`. A plan it cannot
read (`… paid-plan artifact has expired`, `… manifest.json is unreadable`, an
unreadable run or artifact list, an unreadable repository slug, or a READY
whose run id is not a number) keeps the slot screened and prints
`SCREEN: #<n> <reason>; counted as screened, unverified`; `ready --screen`
follows such a run. When `ready` cannot list the remote's refs, it refuses with
the same code and a `could not list …` message whose NEXT line says to check
the remote, not to resolve a conflict; a merge ref that lists but cannot be
fetched is replaced by the scratch merge described under Fix.

**Fix.** Since the scratch-merge screen landed, a lagging merge ref is no
longer a refusal: `ready --screen` builds the merge of the PR head onto
`origin/<base>` itself with the train's merge rules (version files take the
base's side, the CHANGELOG merges by section), pushes it as
`screen/<pr>-<head12>` and dispatches the screen on that commit, printing
`SCREEN_MERGE: scratch merge …`. The code now means a real conflict: the
message lists the conflicting paths. Resolve those with the base branch,
push, and run `gstack-ship-queue ready --pr <n> --screen` again. A
CHANGELOG-only or stamp-file-only conflict does not refuse, unless the PR's
CHANGELOG drops or renames a released heading (the message then names the
CHANGELOG). `train prune --stale` deletes the scratch branches of merged or
closed PRs.

<a id="ci-superseded"></a>
### `CI_SUPERSEDED: <check> red run <id> replaced by <id> (suite <a> → <b>)`

**Meaning.** `gstack-ship-queue ready` or `land` judges each check by its
newest run, and here the newest run passed in a different check suite from an
older red run of the same check. The usual cause is a lane dispatching
`free-tests.yml` on its branch after the `pull_request` run went red. The
`pull_request` run tested GitHub's merge of the branch with the base, and the
dispatched run tested the branch alone, so a failure that exists only on the
merge with main can be hidden. The line is a warning: CI still counts as
green, and nothing is refused. A rerun of the red run in its own suite prints
nothing (reports/GSTA-461.md item 7).

**Fix.** Nothing is required. Before sending READY or landing, open the red
run (`gh run view <id>` names the job) and check whether it failed for a reason
the branch-only run could not see. If it was a flaky test, log it as flaky the
usual way. To clear the line, rerun the failed `pull_request` run itself
(`gh run rerun <run> --failed`), which replaces it in the same suite.

<a id="queue-ready-note-unpushed"></a>
### `QUEUE_READY_NOTE_UNPUSHED`

**Meaning.** `gstack-ship-queue ready` (under a train policy, or under
`changelog_fragments` without one) wrote the READY receipt in the local
state root, but origin does not hold its note on `refs/notes/gstack-trains`.
`ready` pushes the notes ref, then fetches it back and requires origin's tip
to be the local tip or to contain it. It tries three times, fetching and
merging origin's notes between tries. Either the push failed (a rejected ref,
credentials, the network) or it exited 0 and origin still read back without
the note, as when a proxy drops the update. `land --pin` reads the READY note
on origin and refuses the pin with `QUEUE_NOT_READY` without it, so `ready` refuses
here instead of printing `notes pushed`. Before this check, ready exited 0 and
the land failed instead (#4245). Don't send the READY block.

**Fix.** The `READY_RECEIPT:` line ends with the push's error. Fix what
refused it, then run the `NEXT:` line, which is the same `ready` command
without `--pregate`, `--gate-exit` or `--gate-log`: add back any of those you
passed the first time. It keeps the first `ready_at`, follows a screen run already dispatched at the
same merge SHA, and pushes the kept receipt. Without a train policy there is
no `NEXT:` line: rerun the same `ready` command with the same flags, and it
writes the receipt again and pushes it. To see the raw error, run
`git push origin refs/notes/gstack-trains:refs/notes/gstack-trains`.

<a id="queue-screen-red"></a>
### `QUEUE_SCREEN_RED`

**Meaning.** The screen run dispatched for this PR head finished RED. The
verdict is read from the run itself, never from a lane's report: the
`gate-binding-a<attempt>` artifact evals.yml's report job uploads (verdict,
reconcile exit, flaky cases) and the `report-verdict-a<attempt>` artifact's
`collector-outcomes.json` (the panels that failed the lane, the report's `✗`
failure lines, which name rule cases that have no panel, and the rule-16
flaky lines). A case the binding calls red already failed twice inside the
run (rule 16 reruns a first failure once), so the red is real. `ready`
refuses with this code when the head's recorded screen run is red, whichever
of `--screen` or `--no-screen` it is given, and never dispatches another
screen at the same merge SHA; `train build` refuses to seat the pin and its
`NEXT:` names the build without it; `verify --pr <n> --screen` prints
`SCREEN_VERDICT: #<n> run <id> RED red=<cases> flaky=<cases>` and one
`FLAKY:` line per flaky case. The verdict is recorded in the READY receipt
(`screen.verdict`), locally and in `refs/notes/gstack-trains`.

**Fix.** Read the red cases from the `SCREEN_VERDICT:` line, repair, push a
new head, run /gstack-ship and `gstack-ship-queue ready --pr <n> --screen` again
(the new head gets its own screen). A GREEN screen with flaky cases is green:
the flaky cases are listed for the ledger and need no rerun.

<a id="queue-train-stack-red"></a>
### `QUEUE_TRAIN_STACK_RED`

**Meaning.** `gstack-ship-queue train build --dry-run --stack-tests` ran a PR's
new test files (files the PR adds relative to the base whose name ends in
`.test`, `_test`, `.spec` or `_spec` plus a JS or TS extension, bun's own
rule; a helper or fixture under `test/` is not one) on the integrated prefix that includes it,
T<k> (the base plus every slot up to and including that PR), in a scratch
worktree, and they failed. The `STACK_TESTS: #<pr> T<k> <n> new test file(s)
FAIL (<files>): <failing assertion>` line names the files and the runner's
failing lines. A `STACK_TESTS: #<pr> T<k> FAIL: cannot list the test files it
adds: <git error>` line means git could not list the files the PR adds; fix
what the git error names and rerun the dry run. Otherwise, those tests pass on the PR head alone only because nothing
before it in the train had changed what they read (a PR stacked on another
PR's test files or fixtures hit this on 2026-10-26). Nothing was written,
pushed or dispatched; the ordinary dry run (without `--stack-tests`) does not
run them.

**Fix.** Fix the PR's tests against that prefix, or reorder the train with
`--order` so the PR they depend on comes first, then rerun the dry run. Pass
`--stack-tests-command "<cmd>"` when the repo's tests run under something
other than `bun test`; the files are appended to the command.

<a id="queue-post-merge-red"></a>
### `QUEUE_POST_MERGE_RED`

**Meaning.** `gstack-ship-queue verify --post-merge <sha>` (the full 40-character
SHA) watched the check runs attached to a commit the train merged onto the
base branch (the push workflows: free tests, the Windows subset, the main
backstop) and its commit statuses until none was still running, and at least
one check concluded `failure`, `timed_out`, `cancelled` or another non-success,
or a commit status failed (the message then says a commit status, not a check
run). A `neutral` or `skipped` check (the
backstop superseding itself when main moved on) is counted as skipped, never
red. The command keeps no process state: it polls gh until the checks settle
or `--timeout` (default 2700 s) passes, prints `POST_MERGE: <sha12>
green|red|pending|none (passed= failed= pending= skipped=)` and one
`CHECK: <name> <conclusion|status>` line per check, and a timeout is
`QUEUE_TRAIN_PENDING` with the same command as `NEXT:`, so rerunning it after
an interruption continues the watch. With `--checks <a,b>` (a workflows
gate's `post_merge_checks`, which `train land` and `train watch --land` pass),
each named check must also succeed; one that never ran is `QUEUE_TRAIN_PENDING`
at the timeout.

**Fix.** Read the red run named on its `CHECK:` line. Repair on a new PR or
roll back the merge; `gstack-ship-queue train status` names the freeze if the
backstop filed one.

<a id="queue-screen-not-run"></a>
### `QUEUE_SCREEN_NOT_RUN`

**Meaning.** The screen run dispatched for this PR concluded `success` but
ran no slice. evals.yml's `route` job plans nothing when
`scripts/eval-readiness.ts wait` finds the PR head superseded (a push landed
between `ready --screen` and the plan) or when the plan selects no case; the
run then uploads no `paid-plan` artifact (or an empty manifest), every slice
job is skipped and GitHub shows a green check. On 2026-10-26, 18 of 41 PR
screens ended this way. The verdict is read from the run (`crew/lib/ship-queue-screen.ts`),
so such a run is `NOT-RUN`: `verify --pr <n> --screen` prints
`SCREEN_VERDICT: #<n> run <id> NOT-RUN (<why>)` and refuses with this code, the
READY receipt records `screen.verdict.outcome: NOT_RUN`, `ready --screen` never
follows the run (its `SCREEN_DISPATCH:` line says `not following … a screen
that planned nothing is not a screen`) and `train build` seats the pin unscreened
with `SCREEN: #<n> run <id> planned no cases …; counted as not-run, the slot
rides unscreened`.

**Fix.** `gstack-ship-queue ready --pr <n> --screen` at the current head
dispatches a fresh screen. A head that moved since the dispatch needs a fresh
READY anyway (`QUEUE_TRAIN_MOVED`); a head that did not move and still plans
nothing has nothing diff-relevant to screen, and `--no-screen` with the
focused cases named in the READY block is the honest choice.

<a id="ready-screen-choice-required"></a>
### `READY_SCREEN_CHOICE_REQUIRED`

**Meaning.** The base policy turns trains on, so READY needs an explicit
screen choice: `--screen` (pay for a screen on the PR's merge SHA now) or
`--no-screen`. The `SCREEN:` lines show the selection and the recommendation.

**Fix.** Rerun `gstack-ship-queue ready` with the printed recommendation. A
lane that already ran focused local cases says so in the READY block and may
pass `--no-screen`.

<a id="pregate-timing-assertion"></a>
### `PREGATE_TIMING_ASSERTION`

**Meaning.** A test line the branch added or changed compares an elapsed
wall-clock or CPU time against a bound, or sleeps for a fixed time and then
asserts. Under machine load such a test fails without a code change. The
`timing` check warns; it does not block (the measurement is in
[docs/pregate.md#timing](../../docs/pregate.md#timing)).

**Fix.** Assert on the outcome instead: an injected clock, a forced deadline,
an event or a poll with a deadline. When the bound is the contract, add
`gstack-timing-ok: <reason>` in a comment on the line or the line above. Never
raise a bound to make a flake pass; find the timing cause, pin it with a test
that fails on it, and fix that.

<a id="pregate-diff-guard"></a>
### `PREGATE_DIFF_GUARD`

**Meaning.** The `diff-guard` preflight check found skipped or focused tests,
deleted/emptied test files, stripped assertions, trivial tautology assertions,
newly added lint/type suppression directives, or unwaived edits to guardrail
files ([docs/pregate.md#diff-guard](../../docs/pregate.md#diff-guard)).

**Fix.** Restore skipped/focused/empty tests and tautologies (use conditional
guards such as `test.skipIf` or `pytest.mark.skipif`), fix the underlying
lint/type issue or document an intentional suppression with a `diff-guard-ok:
<reason>` comment (`>= 10` non-whitespace chars), or commit a `Diff-Guard-Reason:`
/ `Guardrail-Change-Reason:` trailer for intentional test removal or guardrail
changes.

<a id="approval-classes-invalid"></a>
### `APPROVAL_CLASSES_INVALID`

**Meaning.** The `.gstack/approval-classes.json` committed on the base branch
(or, for `gstack-approval-classes validate`, the working-tree copy) is not
valid JSON, has an unknown key, a class without a name or anything to match,
or a glob that escapes the repository. `gstack-ship-receipt write` refuses
rather than ship with the classes unchecked.

**Fix.** Run `gstack-approval-classes validate`, correct the file, and merge
it. See [Approval classes](../../docs/ship-policy.md#approval-classes).

<a id="approval-class-found"></a>
### `APPROVAL_CLASS_FOUND`

**Meaning.** `gstack-approval-classes check` found changes a declared class
covers. Each `APPROVAL_CLASS:` line names the class and file:line, and each
`APPROVAL_SCOPE: <class>@<digest12>` line is the token an approval binds to.
Report-only lines from built-in detectors do not set this code.

**Fix.** Ask the owner, then add
`Approved by <owner> <YYYY-MM-DD> via <ref> for <class>@<digest12>` to the PR
body. The token changes whenever an effect is added, removed or edited, so a
later change needs a new approval.

<a id="approval-citation-missing"></a>
### `APPROVAL_CITATION_MISSING`

**Meaning.** `gstack-ship-receipt write` found a declared approval class with
no citation that both resolves and binds to the current effects, and wrote no
receipt. The line lists every candidate citation and why it did not count:
the plan's autoplan gate is not APPROVED, the comment is not by a ship-policy
maintainer or not by the cited owner, the evidence names neither the scope
token nor the class with every effect path (an approval of other work, or one
given before an effect was added), or an unresolvable reference lacks a
matching `for <class>@<digest12>` attestation.

**Fix.** Cite the approval: a plan sha with `--approval-run <run dir>`, or the
URL of a maintainer's comment or review that names the token. For evidence
gstack cannot read (a thread code, a chat message), attest which scope it
covers with `for <class>@<digest12>`; the receipt records it as
`citation: unverified` for the coordinator.

<a id="approval-source-unavailable"></a>
### `APPROVAL_SOURCE_UNAVAILABLE`

**Meaning.** `origin/<base>` does not resolve, so the committed approval
classes cannot be read. `check` exits 3; `gstack-ship-receipt write`
records `approval.status: unavailable` and prints `approval=unchecked`.

**Fix.** `git fetch origin <base>` and rerun. The working-tree copy is never
used.

<a id="approval-diff-unreadable"></a>
### `APPROVAL_DIFF_UNREADABLE`

**Meaning.** The base resolved and its approval classes were read, but the
branch's own diff could not be: `git diff` failed, git's per-file line counts
hold an entry that is not one file's count, the counts and the changed-file
list disagree on a file, or the added lines gstack parsed for a file disagree
with git's count for that file. Nothing was checked, so `check` exits 3 and
`gstack-ship-receipt write` writes no receipt. The line names the file, and
both counts when they disagree.

**Fix.** Rerun once on the same head. If the same line comes back, report it as
a gstack bug with that line. Fetching the base does not help.

<a id="state-matrix-incomplete"></a>
### `STATE_MATRIX_INCOMPLETE`

**Meaning.** `gstack-state-matrix check` read the state-machines specialist's
output and found a gap: a kind × owner action pair with no row, a row with no
resulting row, a test reference that does not exist in the checkout, or an
untested cell without a CRITICAL finding. A review whose matrix is incomplete
has incomplete coverage, never a clean result.

**Fix.** Rerun the state-machines specialist on the same diff and check its
output again.

<a id="review-scope-input"></a>
### `REVIEW_SCOPE_INPUT`

**Meaning.** `gstack-review-scope` (the finding scope of /gstack-ship's review loop,
[ship-policy.md#review-scope](../../docs/ship-policy.md#review-scope)) was given input it
cannot classify: the findings were not a JSON array of objects, `--pass` or
`--policy` was outside its values, a pass 2+ call came without
`--range-base`, `--range-base` was not a commit id (7 to 64 hex digits), or
`summary --since` matched no review-log row of this branch written via /gstack-ship
(so no `REVIEW_LOOP:` line could be derived, and the ship receipt's
`--review-loop` input was not written). Nothing was classified, deferred or
summarized.

**Fix.** Pass the Step 9.3 findings as a JSON array (`--findings <file>` or
stdin), `--pass <n>` from the invocation record, and from pass 2 on
`--range-base <sha>`, the HEAD the previous pass saved when it started, as a
hex commit id. For `summary`, check `REVIEW_SINCE` against the invocation
record's start time and that each pass was finished with `via:"ship"`.

<a id="review-scope-range"></a>
### `REVIEW_SCOPE_RANGE`

**Meaning.** `gstack-review-scope classify` could not read the diff it scopes
findings against: `origin/<base>` or `--range-base` does not resolve, or the
range base is not an ancestor of HEAD (history was rewritten since the previous
pass), or `git diff` over that range failed, and the line names git's error or
the 120-second timeout.

**Fix.** Fetch `origin/<base>`, check `--range-base` against the pass heads in
the invocation record, and start a full pass (`--pass 1`) when the branch was
rebased; /gstack-ship's own rule is to merge the base in, never rebase a reviewed head.

<a id="review-scope-ledger"></a>
### `REVIEW_SCOPE_LEDGER`

**Meaning.** `gstack-review-scope summary` could not count the review's
dispatch ledgers, so it wrote no `REVIEW_LOOP:` line rather than a count that
might be low (GST-951). Either no ledger was named (`--run`, `--ledger` or
`--no-ledger`), `--run` holds no `review-ledger.jsonl`, or a ledger, the
`merged.jsonl` it names or its judged set is unreadable, or the judged set
changed after `judge` checked it. The ledgers hold every reader's findings
(specialists, Red Team, both adversarial voices, targeted, fix-check) before any
review-log row classifies them, which is why the count reads them.

**Fix.** Pass `--run <run dir>`, the directory the review passes wrote (on
Capy, `ship/DRIVER.md`'s run directory), or each `--ledger <f>`. Pass
`--no-ledger` only when the review plan names no reader; it counts the review
log alone, so it never clears a receipt, `push` or `finish` on a diff that needs
a reader. When a file moved, restore it; when a judged set changed, rerun
`gstack-review-dispatch judge` on it.

<a id="receipt-carry-refused"></a>
### `RECEIPT_CARRY_REFUSED`

**Meaning.** `gstack-ship-receipt carry` could not carry the PR's /gstack-ship receipt
to HEAD: the PR body has no valid receipt, the working tree has uncommitted or
untracked changes (a carry certifies a commit, never a tree that differs from
it), the receipt's head left HEAD's history and the receipt records no tree to
compare (a receipt written before `head_tree`, whose head is not in this
clone), the PR was retargeted to the base after its stack parent landed but
the receipt records no `product_patch_id` and `origin/<parent>` no longer
resolves, so the reviewed range cannot be recomputed, or git could not
compare the two product diffs (including when carry cannot create its temp
directory under `.git/gstack-patch-id`; the message names it) or read the
working tree's status. It also refuses when an owner exception the receipt records
no longer stands, and, for a receipt from a gstack that records review
depth, when HEAD needs a deeper review than the receipt records, `--head` is
not the checked-out HEAD, or the receipt records `gstack_version` without
`review_depth` ([ship-policy.md](../../docs/ship-policy.md#ship-receipt)). It refuses, too, when
HEAD needs a targeted class (money, gate, auth, secret) that the receipt's
`review_targeted` does not cover with a done pass, since the queue would refuse
that receipt. On a repository `gh` does not report private, it refuses when the
carried receipt or the body's runs block still holds a home folder path or a
Capy thread or message id from an earlier write
([public repositories](#receipt-public-repo)). The receipt in
the body is unchanged and still names the old head, so `gstack-ship-queue
ready` refuses `QUEUE_RECEIPT_STALE`.

**Fix.** Commit or stash every working-tree change, then rerun
`gstack-ship-receipt carry --pr <n>` at the new head. When the history is
already rewritten and the receipt predates `head_tree`, run /gstack-ship on the new
head; next time merge the base in instead of rebasing. For a retargeted stacked
PR whose older receipt lost its parent branch, or a depth, targeted or exception
refusal, run /gstack-ship on the new head. When `--head` is not the checked-out HEAD,
check it out and carry there. For a public-repo refusal, delete the path or id
from the runs block entry the refusal names, or run /gstack-ship on the new head
for a fresh receipt.

<a id="gate-finding-open-unattended"></a>
### An unattended /gstack-ship stops on an open gate finding

**Meaning.** The review logged a loosened gate as a gate finding, and an unattended
session cannot answer `review-gate-disposition`, so `gstack-review-log` stored it
`"action":"open","actor":"unattended"` and the repeat decision printed `NEXT: stop
(a blocking finding is still open …)`. A ruling (`gstack-approvals rule`) never
closes a gate finding, and nothing the lane writes on its review row does either.

**Fix.** When the owner approved the gate change, record the owner's answer at the
stop head the review read, with the `fingerprint` and `gate_id` from the review row,
while no /gstack-ship run is open on that branch in any worktree (a parked run's record
counts until `gstack-ship-run abandon` or another gstack command ends it, as it does
for preflight; [ship-policy.md](../../docs/ship-policy.md#what-ends-a-run)):

```bash
gstack-approvals gate --finding '<fingerprint>' --gate-id <gate_id> --head <stop head> \
  --reason '<the gate change, one line>' --words '<the owner's exact words>' --by '<who recorded>'
```

Then resume the parked /gstack-ship at the same head with no push, starting by reading
`gstack-review-read` again: the finding now reads `kept` with its `disposition`, the
row reads `CURRENT`, so the repeat decision has no `--blocking-open` for it, Step 17
leaves it out of `--gate-open` and the PR is no draft on its account. finish prints
`GATE_DISPOSITION: …`, and the PR body carries the `Gate disposition: …` line
`gstack-approvals dispositions` prints. When the owner did not approve it, restore
the gate. The lander then accepts each disposition by its approval id:
`gstack-ship-queue land --pr <n> --pin <sha> --accept-gate-disposition <id>`, or
`gstack-ship-queue verify` with the same flags before a merge that doesn't go
through land. See [gate dispositions](../../docs/ship-policy.md#gate-dispositions).

<a id="fix-check-open"></a>
### `FIX_CHECK_OPEN`

**Meaning.** An older gstack's `gstack-ship-release finish` did not count a granted
fix-check because findings no owner had ruled on still held it open. Fix-checks
and their grants were removed in GST-3562 part 4, so finish no longer prints this.

**Fix.** Run /gstack-ship again on the current head. A blocker the review leaves
open goes to the lane's Captain to park or close via the approval record: an
ordinary (non-gate) blocker takes a ruled note with
`gstack-approvals rule --finding <fingerprint> --head <commit> --reason '<why>'
--words '<exact words>' --by '<who ruled>' [--owner-ref <thread code>:<message id or timestamp>]`
(relaying the owner's cited approval with `--owner-ref` for a genuine blocker or
anything outside delegated crew policy, or ruling under the Captain's own `--by`
only where crew policy delegates it; [ruled notes](../../docs/ship-policy.md#ruled-notes)),
while a gate finding carrying a `gate_id` requires a gate disposition via
`gstack-approvals gate` instead ([gate dispositions](../../docs/ship-policy.md#gate-dispositions)). A stopped final review or native reader row lists each finding still waiting
for a ruling in its `gstack-review-read` reason, a `noted` CRITICAL included, so
rule each listed fingerprint at the head it names.

<a id="receipt-blocker-open"></a>
### `RECEIPT_BLOCKER_OPEN`

**Meaning.** `gstack-ship-receipt write` wrote nothing because the
`--review-loop` record (`gstack-review-scope summary`) lists a blocking
finding that is still `open`: a review-log row holds it, its newest action is
`open`, and no owner ruled note closes it. That happens when /gstack-ship
stops with a blocker unfixed, for example a second-model review finding marked
`Blocks: yes` in Step 11 that no later Step 9 pass fixed. A receipt there would
claim a review that never cleared the blocker (GST-3075). Unresolved cap-stop
blockers at HEAD from the durable branch round ledger (`unresolvedCapStopAt`)
also trigger `RECEIPT_BLOCKER_OPEN` on `gstack-ship-receipt write` and on
`gstack-ship-receipt verify` for legacy receipts without `run_manifest`
(manifest-bearing receipts emit `RECEIPT_INVALID: review_loop: …` with exit 1).
Gate findings keep their own path (an `open` gate finding makes the
PR a draft) and are not counted here.
It also refuses when any earlier review of this branch, in this run or an older
one, left a blocking finding open that nothing has closed since. The line names
each id.

**Fix.** For a finding an earlier review left open, commit the fix and a test that
fails without it, then run `gstack-review-log --fixed '<id>' --test <file>`
([what closes a finding](../../docs/review-policy.md#what-closes-a-finding)).
An `unreadable-review:` id is an earlier review whose saved findings file is gone
or edited: restore the file the line names, or answer that id the same way.

For a finding this run left open, fix it, commit, and run /gstack-ship again on
the new head, with a test for it recorded the same way. If an ordinary (non-gate) blocker should ship unfixed, record a ruled note
(`gstack-approvals rule`): relay the owner's cited approval with `--owner-ref`
for a genuine blocker or anything outside delegated crew policy (enforced while
a /gstack-ship run is open and expected even after it ends), or record under the
Captain's own `--by` only where the repository's or crew's policy explicitly
delegates that ruling ([ruled notes](../../docs/ship-policy.md#ruled-notes)).
(Gate findings keep their own path via `gstack-approvals gate`,
[gate dispositions](../../docs/ship-policy.md#gate-dispositions).) There are no
fix-check grants (GST-3562 part 4). Never edit the review-log row or the loop file to
drop the finding, and never write the receipt by hand
([ship-policy.md](../../docs/ship-policy.md#ship-receipt)).

<a id="review-loop-exception-invalid"></a>
### `REVIEW_LOOP_EXCEPTION_INVALID`

**Meaning.** `gstack-ship-receipt write --review-loop-exception` (or finish given the
same flag) refused and wrote nothing: the review-loop exception was removed with
fix-check grants in GST-3562 part 4.

**Fix.** Drop the flag. An open finding ships only as a Ruled
note: the owner records it with `gstack-approvals rule`, and write lists it
([ship-policy.md](../../docs/ship-policy.md#ruled-notes)).

<a id="ci-carry-tree-log-unbound"></a>
### `CI_CARRY_TREE_LOG_UNBOUND`

**Meaning.** A CI run holds no `tree.json` artifact (its repository's artifact
storage is full), its run profile sets `tree_log_step`, and its job log has
exactly one `GSTACK_TREE_JSON` line for the profile's artifact, but gstack
cannot prove that line came from the step `tree_log_step` names. The runner's
timestamp on the line falls outside that step, less than a second after an
earlier step (the test step) ended, or less than a second before a later step
started; or the job has no step by that name, has
two, or the step or job did not succeed; or a step before or after it has no start
and finish time. A line printed anywhere else, by a test for one, is never
evidence, so the run is refused (`tree_log_unbound` in the `CI_CARRY: none`
or `no_verified_run` detail) and the lane runs here instead
([pregate.md](../../docs/pregate.md#tree-log-step)).

**Fix.** Print the line only from the named step, after the test step, with
`sleep 1` before it and `sleep 5` after it (`sleep 2` after it is too short on
runners that stamp output late), and make sure no test prints `GSTACK_TREE_JSON`. Then
dispatch a fresh run at the same head and rerun `gstack-ci-carry wait`.

<a id="ci-carry-rerun-malformed"></a>
### `CI_CARRY_RERUN_MALFORMED`

**Meaning.** A CI run's `tree.json` names `rerun_files` or `attempts`, the
fields that say some test files passed only on a re-run attempt, but in a shape
gstack cannot read: `rerun_files` is not a list of file paths, or `attempts` is
not a list of attempt numbers of 1 or more. gstack fails closed: that run is not
evidence, the carry refuses it (`rerun_malformed` in the `CI_CARRY: none` or
`no_verified_run` detail), and the lane runs here instead. A well-formed record
is accepted and marked `rerun=<files> attempts=<list>`
([ship-policy.md](../../docs/ship-policy.md#ci-carry-rerun)).

**Fix.** Fix the workflow step that writes `tree.json` so it writes
`"rerun_files": ["test/a.test.ts", …]` and `"attempts": [1, 2]`, or leaves both
out. Then dispatch a fresh run at the same head and rerun
`gstack-ci-carry wait`.

<a id="receipt-carry-tree-mismatch"></a>
### `RECEIPT_CARRY_TREE_MISMATCH`

**Meaning.** The branch was rebased or force-pushed after /gstack-ship, so the
receipt's head is no longer in HEAD's history, and HEAD's tree is not a tree
the receipt covers (its `head_tree` or a tree in `carry.trees`). No review saw
this code. The refusal names HEAD's tree and the covered trees; the body is
unchanged.

**Fix.** Run /gstack-ship on the new head. A rebase carries only onto a reviewed tree
whose product diff against the new base is unchanged; merging the base in
instead keeps every later carry available
([ship-policy.md](../../docs/ship-policy.md#receipt-carry)).

<a id="receipt-carry-product-changed"></a>
### `RECEIPT_CARRY_PRODUCT_CHANGED`

**Meaning.** Between the receipt's head and HEAD the product diff against the
base changed: at least one path that is neither a test, release metadata, a
registered output the pregate's regen check proved (listed under `proven`,
checked against the same base registry), nor part of the base merge has
a different patch than the reviewed head had. After a rebase it means HEAD has
the reviewed tree but the base moved under it, so the diff a reviewer would see
is not the reviewed one. For a stacked PR retargeted to the base after its
parent landed, it means HEAD's product diff against the base is not the range
reviewed against the parent branch: the parent has not fully landed, or the
branch changed since. A stacked PR whose receipt was written against the base
carries from the newest reviewed commit the base already holds
([ship-policy.md](../../docs/ship-policy.md#receipt-carry)); it refuses here only when no
such commit exists or the branch changed since. The reviewed verdict does not cover HEAD, so the
receipt is not carried. The refusal names the changed product paths, or for a
retargeted stacked PR the parent branch and the base.

**Fix.** Run /gstack-ship on the new head. The receipt carries only across a
conflict-only base merge, a test-only change, release metadata, a registered
output the pregate's regen check proved, a rebase onto a covered tree with
the recorded product diff, a stacked PR's retarget once its parent fully
landed on the base, a stamp on the branch's own rows in a stamp file it also
changed as product (every changed line at a branch-added position, the mode
unchanged, the base not touching the file), a stamp file the branch changes by
no more than a stamp against each head's base (a changelog-fragment conversion
that puts `package.json` back at the base's content), base context next to unchanged
hunks, a clean base merge that itself made some of the branch's exact changes so
those hunks left the branch's diff (a three-way replay of the reviewed change onto
the new base gives each current file's exact bytes and mode, regular files only;
reason `branch hunks the base landed identically (<paths>; …)`,
[ship-policy.md](../../docs/ship-policy.md#receipt-carry)), or hunks the base merge spliced after a clean scoped review ([`RECEIPT_CARRY_SCOPED_REVIEW`](#receipt-carry-scoped-review)), which the
`carry` object in the carried receipt records with the product patch-id and
the range-diff evidence ([unattended.md](../../docs/unattended.md#the-terminal-line)).

<a id="receipt-carry-scoped-review"></a>
### `RECEIPT_CARRY_SCOPED_REVIEW`

**Meaning.** The base replaced the very lines one of the branch's hunks
replaces, and the merge kept both: each current line is the base's new line
plus exactly the tokens the branch added, as when both sides appended an entry
to one expected-value list (GST-2975). The branch's own lines are not the
reviewed bytes, so the receipt does not carry silently. Base context that only
moved next to the branch's unchanged hunks (GST-384: main reworded the line
above the PR's hunk) no longer stops here: when the branch's +/- lines, file
modes and symlink targets are the reviewed ones, the carry passes and CI on the
merged head is the check (GST-3562). A hunk whose added lines are unchanged but
whose removed lines changed with the base (the base took `SAVE_VERSION := 83`
under the branch's `:= 84`) is `RECEIPT_CARRY_PRODUCT_CHANGED` and a full
review (GST-2706).
The refusal names the paths and a packet file with the hunks that differ and
the base's own change. The same lines moved somewhere else are
`RECEIPT_CARRY_PRODUCT_CHANGED`, not this code. A packet section with over
200 of the branch's own +/- lines takes the full loop instead. Nothing else
counts toward that limit: the context lines and headers of the branch's hunks,
which a base merge can move (GST-2229), and the base's own change, already
merged at base (GST-1226), are shown and not counted. A base change over 2,000 lines
in one file counts in full again and takes the full loop.

**Fix.** Dispatch one scoped reader
([review-policy.md](../../docs/review-policy.md)) on the packet, without asking: it is not a
review round. When it comes back clean,
write `{"head":"<HEAD>","paths":[...],"reviewer":"<model>","verdict":"clean"}`
and rerun `gstack-ship-receipt carry ... --scoped-review <record.json>`; the
carry reason records the reviewer and the paths. A blocking finding means /gstack-ship
on the new head. `gstack-ship-release finish` stops the same way with
`context=N` and takes `--context-reviewed <record.json>` bound to the tree;
write that record beside the packet, outside the worktree, so it does not change
the tree it is bound to. Finish also stops this way for test code changed since
review with no gate edit (`tests=N`): the packet holds those test hunks, and the
reviewer checks that each test still tests what it did. It stops this way for
[bounded post-review edits](../../docs/review-policy.md#bounded-post-review-edits) too
(`bounded=N`): one scoped reader, not a review round, reads the packet, and
its clean record must also carry the `packet_sha256` the STOP line prints. A packet that cannot be
written (an unwritable `.git`) is a STOP or `RECEIPT_CARRY_REFUSED` naming the path.
`carry --dry-run` reports this code without writing the packet, and only when
none of carry's other checks would refuse; carry without `--dry-run` writes it.
In /gstack-ship Step 1, `gstack-ship-preflight` prints the route as `NEXT: carry
route (Step 1.4)`.

<a id="receipt-docs-audit-read"></a>
### `RECEIPT_DOCS_AUDIT_READ`

**Meaning.** After the review, the Step 14.5 docs audit edited a doc the review
read for its own content (a gate path, gate tags, agent prose or a secret line),
and that edit changed the review selection. Write's docs-audit exception binds
only docs the reviewers never read, so this change needs one reader first
(GST-3532). It is not a review round.

**Fix.** Give one reader the packet the refusal names. Save its clean verdict
outside the worktree as `{"head", "paths", "reviewer", "verdict": "clean",
"packet_sha256"}`, with the values the refusal prints, and rerun write with
`--docs-audit-read <record.json>`. The receipt records it as `docs_audit_read`.
A finding goes to the lane's Captain. An edit over 20 changed lines in one doc
is too large for one reader and still takes the review
([review-policy.md](../../docs/review-policy.md#docs-audit-edits-to-reviewed-docs)).

<a id="receipt-carry-recheck"></a>
### Scoped re-check after `RECEIPT_CARRY_PRODUCT_CHANGED` (J1, advice only)

**Meaning.** The product diff changed since the receipt's head, so the receipt
can't carry. When the history is linear, the base is the one the receipt was
reviewed against, and `git range-diff` of the reviewed range against the
current one is at most 400 lines (`RECHECK_RANGE_DIFF_CAP` in
`crew/lib/ship-recheck.ts`), carry also prints `RECHECK: advisory
range_diff_lines=N range_diff_sha256=<sha> packet=<file>`: one reader may read
that range-diff for advice, but it never carries the receipt. A rebased branch
(`RECEIPT_CARRY_TREE_MISMATCH`), a retargeted stack, a receipt with no
`review_depth`, more than 20 changed product paths, a binary path, a moved
base context section with over 200 of the branch's own +/- lines, an empty or unreadable range-diff and a
packet over 400 lines or 64 KB print `RECHECK: not eligible (<why>)` instead.
When base context also moved next to reviewed hunks in other paths, their
scoped-review sections join the same packet (GST-1561), the caps count the
whole packet, and the packet names its `range_base`.

**Fix.** Run /gstack-ship on HEAD: its review plan gives the head a full review
([rounds per pull request](../../docs/review-policy.md#rounds-per-pull-request)).
The packet (`.git/gstack/recheck-<head12>.md`; `--dry-run` writes none) is
advice for that run, never a substitute: in the replay behind this rule a
diff-only re-check caught none of 8 real faults that full rounds had caught
(GST-2673). `carry --recheck` is refused. In /gstack-ship Step 1,
`gstack-ship-preflight` sends this head to Steps 2-16.

<a id="pr-round-cap"></a>
### `PR_ROUND_CAP`

**Meaning.** The durable branch round ledger
(`<state root>/projects/<slug>/review-rounds/<branchKey>.json`, where
`branchKey(branch)` in `lib/approval-record.ts` is the sanitized branch name
plus a 10-hex SHA-256 hash suffix, reconciled with `<branch>-reviews.jsonl`)
or the PR's receipt history holds evidence that stops this review: the same
findings back with none closed, a fix loop, an open critical defect, scope
drift, an explicit spend or time ceiling, a rejected or missing approval, or an
owner stop. The reason in parentheses names which one. **The number of rounds is
never the reason**: the code keeps its old name so tools that match it still
work, and a stop an older gstack recorded only for a round count or for
`closures_not_greater_than_new` no longer blocks
([what stops a review](../../docs/review-policy.md#review-cap-mode-switches)).
`gstack-review-plan`, `gstack-review-dispatch` (`pass`, `render`, `stage`,
`resume`), and `lib/capy-review-pass.js` refuse before dispatch and print
`PR_ROUND_CAP`, `STOP_RECORD`, `PRIOR_ROUNDS`,
exact-revision `REVIEW_EVIDENCE:` status, `PRESERVED_EVIDENCE`,
`UNRESOLVED_BLOCKERS`, and `HUMAN_DISPOSITION_REQUIRED`. Related
signals: `AMBIGUOUS_REVIEW_START` / `UNCONSUMED_STARTS` (an unconsumed
unmatched `.review-starts/<token>.json` token blocks new dispatches and
unrelated manifests while allowing only the original matching pass manifest to
resume; standalone read-only pass-1 `gstack-review-plan` on an unchanged tree
at 0 rounds prints `ACTIVE_REVIEW_START`), `ROUND_RETRY` (at most one retry of
an incomplete failed/cancelled pass on the exact same
`HEAD`/`HEAD^{tree}`/`wtree` without consuming an extra round),
`REVIEW_CAP_STOP` (stderr warning emitted by `gstack-review-scope summary`,
which merges stop blockers into the summary and still exits 0; fail-closed
refusal happens at `gstack-ship-receipt write` (`RECEIPT_BLOCKER_OPEN`) and
`gstack-ship-receipt verify` (`RECEIPT_BLOCKER_OPEN` on legacy receipts without
`run_manifest`; `RECEIPT_INVALID: review_loop: …` on manifest-bearing
receipts)), and `CAP_STOP` (`gstack-ship-queue ready` fail-closed
stop returning `QUEUE_NOT_READY`). Before a PR exists, `/gstack-ship` Step 1 prints no `PR_REVIEW_*` lines on
normal success with 0 prior rounds and no unconsumed starts; once recorded
branch rounds or unconsumed starts exist (`pr=none branch=…`), it prints
`PR_REVIEW_HISTORY:`, `PR_REVIEW_FLAGS:`, and `PR_REVIEW_ROUTE:` as `full`
(1 or more rounds) or `blocked` (unconsumed unmatched starts),
and prints `PR_REVIEW_ROUTE: first (branch round ledger unreadable: …)` only
when reading the branch round ledger throws. Once a PR is open,
`gstack-ship-receipt history` prints `first|full` (`reviewRoute()`
in `lib/pr-review-history.ts`), falling back to the branch ledger if history
fails (or `first (history unavailable: …)` when neither has recorded rounds).

**Fix.** Do not restart `/gstack-ship` with a fresh `--run` ID or edit files
to bypass the stop: resolve what the reason names. Otherwise escalate to the lane's Captain or owner to
decide whether to park, authorize one non-mutating read-only final verification
review of the exact clean committed `HEAD`, or ship with explicit disposition.
There are no round grants (GST-3562 part 4), so this never triggers an owner ask
for another fix round
([review-policy.md](../../docs/review-policy.md#rounds-per-pull-request)). When
a clean committed `HEAD` qualifies for read-only verification and lacks only
owner authorization, `HUMAN_DISPOSITION_REQUIRED` prints the exact command:
`gstack-approvals add --ask "Authorize one read-only final verification review at <HEAD>" --scope "read_only_review <HEAD>" --words "<owner exact words>" --by "<owner>" --outcome approved`.
That approval admits one non-mutating full review bound to that exact `HEAD`
and clean working tree (dirty trees, wrong-HEAD approvals, `--by gstack`, same-head unruled
blockers, and hard permanent stop locks still fail closed). An open non-gate blocking finding still needs a ruled note via
`gstack-approvals rule` to ship (a gate finding carrying a `gate_id` is never
closed by `rule` and requires `gstack-approvals gate` with the owner's words,
[gate dispositions](../../docs/ship-policy.md#gate-dispositions)): the Captain
may record a ruled note directly only where the repository's or crew's policy
explicitly delegates that ruling, while shipping past a genuine blocker (or
anything touching owner-only boundaries) requires a cited owner approval relayed
with `--words`, `--by` and `--owner-ref`
([ruled notes](../../docs/ship-policy.md#ruled-notes), [captain.md](captain.md#roles)).

<a id="stop-unbound"></a>
### `STOP_UNBOUND`

**Meaning.** `gstack-ship-receipt stop` found no review of this run that
gstack can tie to one commit: the newest `via:ship` reading row since
`--since` (a full pass or a Step 11 voice, whichever read last,
#4591) is missing, didn't finish, read a tree that moved or wasn't committed,
or its commit isn't HEAD or under it. It recorded no stop record.

**Fix.** The lane's Captain ships with the open notes listed (a blocker only as
a ruled note), or parks. A stop before any PR exists records the run's stop and
prints `pr=none` (HARN-138); when the run record refuses that write (another
run's record, a held lock), it exits 1 and prints no `STOP_RECORD:`.

<a id="ship-run-abandon-refused"></a>
### `SHIP_RUN_ABANDON_REFUSED`

**Meaning.** `gstack-ship-run abandon` left the run record as it was. Either
the run beat (preflight, a review start or finish, stub or stop) in the
last 60 minutes, so it may still be working; or the record names another run,
or already ended (finished or abandoned); or the record is unreadable and the
`--sha256` given isn't its digest. `--by` naming gstack itself is a usage error.

A run whose owner process is provably gone (preflight records the harness it
ran under; that process exited or the machine restarted) is taken at any age,
and no longer holds gstack upgrades either (`gstack-ship-run live`, GST-3546).
On Capy every session runs under one shared harness, so there the 60 minutes
still apply to an open or stopped run; once abandoned or finished it releases
the upgrade hold at once.

**Fix.** Run `gstack-ship-run status`. It prints the run, its state, its
`beat_age` and the exact abandon command. Wait until the earliest abandon time
when the run may still be working, and pass the run the record names. Abandon
completes in one call: after `RUN_ABANDONED` the record is ended, so never
rerun it, even when `RUN_ABANDON_PR` says the PR body entry was skipped or not
recorded (add that entry with `gstack-ship-receipt abandoned` instead).

<a id="receipt-abandoned-refused"></a>
### `gstack-ship-receipt abandoned` refuses a PR (exit 3)

**Meaning.** `gstack-ship-receipt abandoned --pr <n>` (which `gstack-ship-run
abandon` calls) marks only this checkout's own open PR, and changed nothing
because one check failed:

- this checkout has no branch, or `gh pr view` did not name the PR's head
  branch and repository;
- the PR's head is on another repository than the one this branch pushes to
  (its `branch.<name>.pushRemote`, else `remote.pushDefault`, else `origin`, at
  that remote's `pushurl` or `url`), which is how a fork's PR from a branch of
  the same name looks;
- the PR's head branch is not this checkout's branch;
- the PR is merged or closed, not open;
- the PR body records no entry (a stub, stop record or receipt) for the run, so
  the run never wrote to this PR;
- on a repository `gh` does not report private, the runs block would hold a
  home folder path, from `--by`, `--reason` or an earlier entry
  ([public repositories](#receipt-public-repo)). A Capy id in `--by` or
  `--reason` is not refused: it is replaced by `a private message`
  (`RUN_ABANDON_REDACTED:`).

`--body <file>` edits a body you hold, so only the last check applies to it.

**Fix.** Check out the branch the run shipped and pass the PR that branch
opened. A contributor whose `origin` is upstream sets
`git config branch.<name>.pushRemote <fork remote>` so the check reads the fork.
A run that never wrote to the PR needs no mark: the run record is already
abandoned. Keep home paths out of `--reason`.

<a id="ship-run-record-unreadable"></a>
### `SHIP_RUN_RECORD_UNREADABLE`

**Meaning.** This checkout's /gstack-ship run record (the git dir's `gstack-ship-run`)
is neither a run record nor a bare run id. Every guard reads it as an open run
(it fails closed), so preflight, rulings without `--owner-ref`,
gate dispositions and lane exceptions stop until it is ended.

**Fix.** If no /gstack-ship run is working on this checkout, run the command
`gstack-ship-run status` prints once:
`gstack-ship-run abandon --run unknown --sha256 <digest> --by <lane or Captain> --reason "<one line>"`.
The digest binds the abandon to the bytes you inspected.

<a id="grant-spent"></a>
### `GRANT_SPENT`

**Meaning.** An older gstack's `gstack-ship-receipt claim` found the round or
fix-check grant already spent. `claim` and grants were removed in GST-3562 part 4.

**Fix.** The lane's Captain decides the stop as [`PR_ROUND_CAP`](#pr-round-cap) says.

<a id="grant-unknown"></a>
### `GRANT_UNKNOWN`

**Meaning.** An older gstack's `gstack-ship-receipt claim --grant <id>` found no
approved grant with that id. `claim` and grants were removed in GST-3562 part 4.

**Fix.** As for [`GRANT_SPENT`](#grant-spent).

<a id="receipt-prose-mismatch"></a>
### `RECEIPT_PROSE_MISMATCH`

**Meaning.** `gstack-ship-receipt read --check-prose` found a number in the PR
body that names a counter the receipt records (`passes=3` against
`review_loop.passes: 2`, `1 deferred` against `deferred: 2`, `passed: 40`
against `gate.passed: 41`) with a different value. The receipt is written from
the run; the prose was typed, so a reader of the body would learn a number the
run did not produce. The `PROSE:` line names each field with both values. The
`## Approvals` table `gstack-approvals` renders, the `Review-loop exception: …`,
`Documentation exception: …`, `Ruled note: …`, `Gate disposition: …`, `Mechanical retake: …` and
`Test-lane exception: …` lines the receipt requires, the body's opening above
its first `<details>` fold when it fits 3 lines and 600 characters, and the
inside of a closed code fence are never read as claims.

**Fix.** Correct the body to the receipt's number. When the receipt is the
stale one (the run was repeated), rerun `/gstack-ship` so the receipt is rewritten
([ship-policy.md](../../docs/ship-policy.md#ship-receipt)).

<a id="receipt-carry-pregate-stale"></a>
### `RECEIPT_CARRY_PREGATE_STALE`

**Meaning.** The receipt in the body records a pregate result for its old head,
and `gstack-ship-receipt carry` was asked to rebind it to HEAD without a pregate
result current for HEAD (or the one passed with `--pregate` is not current). A
carry certifies the new head, so it never keeps the old tree's checks. Nothing
was rewritten.

**Fix.** Run `gstack-pregate run --allow-repo-commands` at HEAD (the remote tests
stage when the policy requires it), then rerun `carry --pregate <pregate.json>`
— or pass `--allow-repo-commands` directly to `carry` as a shorthand to reuse a
verified pregate at HEAD or refresh it in place. `--dry-run` still reports
eligibility without one ([ship-policy.md](../../docs/ship-policy.md#receipt-carry)).

<a id="receipt-git-too-old"></a>
### `RECEIPT_GIT_TOO_OLD`

**Meaning.** `gstack-ship-receipt carry` compares the product diff at the two
heads with `git patch-id --verbatim`, which git added in 2.39. The installed git
is older (the refusal names its version), so the comparison could not run and
nothing was rewritten.

**Fix.** Upgrade git to 2.39 or later and rerun `carry`; without an upgrade, run
`/gstack-ship` on the new head ([ship-policy.md](../../docs/ship-policy.md#receipt-carry)).

<a id="docs-audit-blocked"></a>
### `DOCS_AUDIT_BLOCKED`

**Meaning.** `gstack-ship-receipt write --docs` was given a documentation audit
whose `status` is `blocked` with no `exception`, or `--body` lacks the exception
line the record implies, or `gstack-ship-receipt docs-caps` found a declared
documentation file over its `docs.caps` byte cap (or absent). /gstack-ship Step 14.5
ends blocked only when nobody has accepted the named risk, so a receipt written
then would publish an unaudited release as audited; nothing was written.

**Fix.** Repair the audit and rerun Step 14.5, or trim the file the `DOCS_CAP: …
over` line names (or raise its cap on the base branch). When the owner accepts
the named risk instead, record it as `docs.exception: { accepted_by, date, via,
reason }` and carry the `Documentation exception: accepted by <owner> <date> via
<ref>: <reason>` line in the PR body's `## Documentation` section, word for word
([ship-policy.md](../../docs/ship-policy.md#ship-receipt)). Then save the post-audit snapshot with
`gstack-docs-candidate snapshot --exception .gstack/tmp/docs-audit.json`;
`gstack-ship-release finish` stops on a blocked audit whose snapshot lacks the
exception.

<a id="docs-result-invalid"></a>
### `DOCS_RESULT_INVALID`

**Meaning.** `gstack-docs-candidate result` read the /document-release child's
last nonempty line and it does not meet /gstack-ship Step 14.5's result contract: a key
is missing, unknown or appears twice once whitespace around keys is trimmed, a
field has the wrong type, the audit id, schema version or status invariant is
wrong, a `files_updated` or `files_reviewed` entry is a duplicate, an absolute
path or a glob (a path holding `*`, `?`, `[` or `]` counts as a file only when that
exact file exists from the repository root, so a route such as
`app/api/items/[id]/route.ts` passes), or `documentation_section` is empty, a placeholder (such as `"x"`) or
carries a `## Documentation` heading. Whitespace around a key is trimmed first and reported as
`KEYS_TRIMMED:`, so `" documentation_section"` counts as `documentation_section`.
The line names each problem. Nothing was saved: the audit's result cannot be
used, but this is a malformed reply, not a blocked audit.

**Fix.** When the line's only fault is its shape (keys, types or the section;
the line is still one JSON object with the right audit id and a consistent
status), the command prints `FORMAT_REPAIR:` instead of a retry note. That is
not an attempt: send `gstack-docs-candidate repair-prompt <output> --audit-id <id>`
to one fresh agent with no tools (never the audit child, which can still edit), save its one-line
reply and run `result <reply> --audit-id <id> --out-dir <dir> --repair-of <output>`.
The reply passes only if every value the first line gave correctly is
unchanged, and each audit gets one repair. Text after a JSON line that carries
the audit id (`text follows the JSON result line`) gets the same free re-ask for
the whole line, but only when every such line is free of content problems (a
content problem counts as an attempt). A blocked status and its blockers on any
such line must survive the reply, which may add blockers; nothing else from the
earlier line is kept or accepted. The same holds when the last line is a JSON
result that drops an earlier blocked status or blocker for the audit (`the last
JSON line drops the blocked result an earlier line gave for this audit`): it is
never accepted, and its re-ask must stay blocked. Otherwise run Step 14.5's one
remaining re-audit with the printed `RETRY_NOTE:` text appended to its prompt,
word for word; it quotes the exact keys. With no attempt left, Step 14.5 stops
and reports this code and the keys it names
([ship/sections/documentation.md](../../ship/sections/documentation.md)).

<a id="docs-run-folder-missing"></a>
### `DOCS_RUN_FOLDER_MISSING`

**Meaning.** `gstack-docs-candidate snapshot`, /gstack-ship Step 14.5's Prepare
snapshot, was given an `--out` path whose folder does not exist yet,
usually because the /ship run folder (the invocation record's directory) was not
created before the docs audit. It refused before reading the repository or
writing anything, and no audit child was launched, so it spends none of the
step's two attempts (GSKI-1 #13; before, it died with a raw `ENOENT` that lanes
counted as a failed launch).

**Fix.** Create the run folder, or correct the path, and rerun the same
snapshot. Keep the attempt count where it was
([ship/sections/documentation.md](../../ship/sections/documentation.md)).

## Eval plans, lane ownership, evidence verification, the owner brief

Codes printed by `bin/gstack-eval-plan`, `bin/gstack-lane-check`,
`gstack-evidence verify`, `bin/gstack-owner-brief`, `bin/gstack-contributor-mode`
and `bin/gstack-banned-terms` (plan E1–E3). Each ends an error line in
parentheses; grep the code.

<a id="prereg-incomplete"></a>
### `PREREG_INCOMPLETE`

**Meaning.** `gstack-eval-plan prereg --check <file>` found a required
preregistration section missing or empty: `## Bars`, `## Decisions`,
`## Arms`, `## Comparison`, `## Scoring`, `## Decoys`, `## Stop rules` or
`## Held-out exposure` (every held-out set the plan touches, its prior
exposure and the reservation on it). It also fires when `## Comparison` has no
`stack:` line, a value other than `loaded` or `none`, or `stack: none` without
a `why:` line, and when a `## Diagnostics` declaration is malformed. The
result checks add two more (`decisions:` and `scoring:` in the message):
`## Decisions` needs two or more `if <result>: <action>` lines with different
actions, and `## Scoring` needs a `judge:` line, a model judge from another
model family than every arm with `labels:` of 100 or more (40 for a plan
frozen before 2026-11-22) and `agreement:` of
0.6 or more, and with two or more arms `paired: yes`, `interval: 95%` and
`mdd:`. A `frozen:` date before 2026-11-15 exempts both
([docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#result-checks)). The
eval-loop checks add `## Pilot`, `## Cost`, `## Interim look` (a counted run
above $500), the judge's `per-arm:` and `effort:` lines, a regression-test bar
for a "smaller change" arm and an `answers:` line under held-out exposure; a
`frozen:` date before 2026-11-21 exempts them, and a `kind: quick look` plan
is checked for its three lines and a cap of $100 or less instead
([docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#eval-loop-checks)).

**Fix.** Fill the named sections before any priced call. A plan that cannot
name its stop rule or its held-out exposure is not preregistered; the pilot
refuses to start without a passing check.

<a id="prereg-no-gstack-arm"></a>
### `PREREG_NO_GSTACK_ARM`

**Meaning.** The preregistration says `stack: loaded` (some arm loads gstack or
another skill stack) and its `## No-gstack arm` section is missing, lacks one
of `arms:`, `inputs:`, `prompt:`, `panel:`, `report:`, `masking:`, `install:`
or `audit:` (or says `none` for one of the last three), lists an arm that
is not a `<model>#no-gstack` Arms line, or leaves a model in the comparison
without its own no-gstack arm. Arms match on whole identities, so
`claude-opus-5#no-gstack` does not cover `claude-opus-5-6`.

**Fix.** Add one `<model>#no-gstack` line per model under `## Arms`, list them
on the `arms:` line, and fill the other keys: the same inputs, a plain
prompt with no skill text, the same panel and judge, where the result row
goes beside the variants, how the run agent is masked from the Capy drives,
the check that no gstack is installed, and the per-arm drive-read audit. When no arm loads a skill stack, write
`stack: none` with a `why:` line instead. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#no-gstack-arm).

<a id="eval-report-no-gstack-row"></a>
### `EVAL_REPORT_NO_GSTACK_ROW`

**Meaning.** `gstack-eval-plan results --check <prereg> <results>` found no
single markdown table in the results file with a filled row for every arm
identity the preregistration's Arms section lists. Usually the
`<model>#no-gstack` row is missing, sits in a separate table from its
variants, or holds only placeholders (`-`, `n/a`, `tbd`). It also fires when
the preregistration itself fails `prereg --check`.

**Fix.** Put one row per arm identity, each no-gstack arm beside its variants,
in one table, and rerun the check. Publish no number before it prints
`RESULTS: ok`. A preregistration with `stack: none` needs no row. The rule is
in [docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#no-gstack-arm).

<a id="eval-judge-unchecked"></a>
### `EVAL_JUDGE_UNCHECKED`

**Meaning.** The preregistration's `## Scoring` names a model judge, and
`gstack-eval-plan judge --check` or `results --check` found no `--labels`
file, fewer labelled outputs than the preregistered count (at least 100, or 40 for a
plan frozen before 2026-11-22), labels
that are all one class (agreement is undefined), a repeated id, or a Cohen's
kappa between the hand labels and the judge below the preregistered bar (at
least 0.6). With `per-arm: yes` in `## Scoring`, it also refuses a label row
with no `arm`, rows naming an arm not in `## Arms`, an arm with no rows, or
any arm whose own kappa is below the bar (its `JUDGE_ARM:` line). When
`labels-by:` names a third-family model or a `panel <provider/model>, ...`
(R126, code judges only), it also refuses a missing `--anchors` file, anchor
ids or expected answers that don't hash to the plan's `anchors-digest:`, an
anchor count other than the frozen `anchors:` count, an anchor id that is also
a label row, fewer right answers than `anchor-pass:` (its `JUDGE_ANCHORS:`
line), or for a panel fewer than 3 provider families left after excluding the
judge's family (2 for plans frozen before 2026-12-01), a router-prefixed model
without a recognizable provider family, the same model listed through multiple
routes, a missing vote on any row, or more than 15% can't-tell rows (20% for
plans frozen before 2026-12-01; its `JUDGE_PANEL:` line). Until it passes, the judge's numbers do not
count.

**Fix.** Label outputs by hand from development or calibration rows, never
held-out ones, as JSONL rows `{"id", "human", "judge"}` (plus `"arm"` with
`per-arm: yes`), covering every kind of output the judge scores and every
arm, and pass the file with `--labels`. For a judge that grades code, the
labels may come from the third-family `labels-by:` model or `panel` instead:
pass its answers on the frozen known-answer anchors as `{"id", "expected", "label"}`
rows (or with `"votes": {"<model>": "<label>"}` for a panel) with `--anchors`. A labeller that misses its pass line is replaced by
another third family or by people; its labels never count. A judge below
its bar is replaced or its prompt fixed and relabelled; the bar is not
lowered. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#result-checks).

<a id="eval-report-third-model-unnamed"></a>
### `EVAL_REPORT_THIRD_MODEL_UNNAMED`

**Meaning.** The preregistration's `## Scoring` has `labels-by:` naming a
model, so the judge was checked against labels a third-family model made
(R126), and the results file does not say so. A reader who sees "the judge
agreed with its labels" assumes people made them.

**Fix.** Add the line `judge checked against <model>, a third model, not
against people` to the results file, with the `labels-by:` model (for
example `judge checked against google/gemini-4-neon, a third model, not
against people`), or for a `labels-by: panel` plan, `judge checked against a
model panel (<models>), one vote per provider family, not against people`.
`judge --check` prints the exact line as `JUDGE_RESULTS_LINE:`. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#result-checks).

<a id="eval-report-unplanted-zero"></a>
### `EVAL_REPORT_UNPLANTED_ZERO`

**Meaning.** `gstack-eval-plan results --check` found a zero (`0`, `0%`,
`0/N`) in a column of any results table, and the preregistration's
`## Diagnostics` declares no counter by that column's name with a planted
case (`expected` of 1 or more). A counter that never fires also reports zero,
so a zero from a counter nobody saw find anything proves nothing.

**Fix.** Declare the counter under `## Diagnostics` with a synthetic fixture
that plants at least one case, run `prereg --check --allow-repo-commands`
until its `PREREG_DIAGNOSTIC:` line says ok, and name the results column after
the diagnostic. Otherwise leave the zero out of the report. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#result-checks).

<a id="eval-report-no-answer-only"></a>
### `EVAL_REPORT_NO_ANSWER_ONLY`

**Meaning.** A table in the results file has a column counting failures and no
column headed `answer-only` beside it. A broad failure count (from
transcripts, tool errors or a second rule) can rise while failures counted by
the grader's own rule on the final answer do not move, and the two readings
must be read side by side.

**Fix.** Add an `answer-only` column to the same table, counting failures by
the grader's rule on the final answer alone, and report both readings. The
rule is in [docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#result-checks).

<a id="eval-stage0-unproven"></a>
### `EVAL_STAGE0_UNPROVEN`

**Meaning.** `gstack-eval-plan prereg --check` (or `results --check`) read a
counted run paid $500 or more whose `## Stage 0` section is missing or fails:
the smoke check cost $25 or more, the part under test was used without being
told to on fewer than 50% of its tasks, the arm without the change already
passed 75% or more, or the `run:` file is missing, unreadable or disagrees
with the section. A plan frozen before the check's start date gets the same
lines as `PREREG_WARN:` warnings instead.

**Fix.** Run a smoke check under $25 before freezing the plan, write its
result as JSON (`{"spent_usd", "activation_pct", "baseline_pct", "tasks"}`)
beside the plan (`run:` is a relative path inside the plan's repository, or
its folder outside one), and add `## Stage 0` with `spent:`, `activation:`,
`baseline:`, `tasks:` and `run:`. When activation is low, fix how the skill
is found or pick tasks where it applies; when the baseline is high, pick harder
tasks. Never lower the bars. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#eval-loop-checks).

<a id="eval-selftest-failed"></a>
### `EVAL_SELFTEST_FAILED`

**Meaning.** `gstack-eval-plan selftest` failed because the grader accepted a
known-broken control fixture, rejected a known-gold control fixture, or left a
pre-existing stale score file untouched instead of writing a fresh score; or
`prereg --check` read a $500+ plan frozen on or after 2026-12-09 whose
`selftest:` receipt is missing or did not pass.

**Fix.** Repair the grader until it passes every `--pass` fixture and rejects
every `--broken` fixture with exit 1 (or a fresh failing score file), then
rerun `gstack-eval-plan selftest --out <receipt.json>` before paid API spend.

<a id="eval-selftest-inconclusive"></a>
### `EVAL_SELFTEST_INCONCLUSIVE`

**Meaning.** `gstack-eval-plan selftest` could not verify the grader because a
control run crashed (exit 126, 127, >=128, or non-1 exit), timed out, died by
signal, emitted partial/truncated JSON, or referenced a missing fixture path.
A crash or timeout is never counted as catching a broken fixture.

**Fix.** Fix the grader command, timeout (`--timeout-ms`), output contract, or
missing fixture path, and rerun `gstack-eval-plan selftest`.

<a id="eval-aa-failed"></a>
### `EVAL_AA_FAILED`

**Meaning.** `gstack-eval-plan aa-noise` failed because identical A/A arms
showed a statistically significant difference (`p < alpha`, false win) or
measured noise floor met or exceeded the pre-declared MDD (`underpowered`); or
`prereg --check` read a $500+ plan frozen on or after 2026-12-09 whose
`aa-noise:` receipt is missing or did not pass.

**Fix.** Fix harness bias or non-stationarity when A/A produces a false win, or
increase sample size / lower variance until `noise_floor < mdd` before
spending API budget.

<a id="eval-aa-inconclusive"></a>
### `EVAL_AA_INCONCLUSIVE`

**Meaning.** `gstack-eval-plan aa-noise` could not estimate the noise floor
because the input had too few interleaved microbenchmark pairs or independent
same-arm sessions, reused session IDs (fixed-output reshuffling does not
measure fresh-session variance), mismatched modes, or was marked incomplete.

**Fix.** Collect independent fresh sessions with distinct `session_id` values
(or interleaved microbenchmark pairs) and rerun `gstack-eval-plan aa-noise`.

<a id="eval-grader-tampered"></a>
### `EVAL_GRADER_TAMPERED`

**Meaning.** `gstack-eval-plan verify-grader` detected tampering or mode drift
in the read-only materialized grader directory: a modified, missing, or
unlisted file, an unexpected symlink, writable permissions, or a manifest
digest mismatch.

**Fix.** Stop scoring immediately, inspect each `GRADER_VIOLATION:` line, and
re-materialize from a clean trusted commit with
`gstack-eval-plan verify-grader --materialize`.

<a id="eval-grader-lock-invalid"></a>
### `EVAL_GRADER_LOCK_INVALID`

**Meaning.** `gstack-eval-plan verify-grader` received an invalid lockfile or
materialize specification (empty glob match, escaping or broken symlink, path
outside `--root`, non-empty `--out` without `--force`, or malformed lock JSON).

**Fix.** Fix the `--files` patterns or paths and rerun
`gstack-eval-plan verify-grader --materialize`.

<a id="eval-quick-look-no-number"></a>
### `EVAL_QUICK_LOOK_NO_NUMBER`

**Meaning.** `gstack-eval-plan results --check` was given a quick look (a plan
with `kind: quick look`). A quick look costs at most $100, takes a day and only
opens or closes a question, so it publishes no number.

**Fix.** Record the quick look's answer as an opened or closed question. To
publish a number, write a counted-run preregistration (`prereg --init`), pilot
each arm and run it. The rule is in
[docs/TESTING_INTERNALS.md](../../docs/TESTING_INTERNALS.md#eval-loop-checks).

<a id="eval-arm-duplicate"></a>
### `EVAL_ARM_DUPLICATE`

**Meaning.** `gstack-eval-plan pilot start --arms` named the same arm identity
twice, so two arms would share one set of pilot attempts.

**Fix.** Give each arm its own identity: `<model>` or `<model>#<loadout>`, for
example `claude-opus-5-6` and `claude-opus-5-6#no-gstack`. Nothing was
reserved.

<a id="eval-price-missing"></a>
### `EVAL_PRICE_MISSING`

**Meaning.** An arm's model has no row in `lib/pricing.ts`, so the admission
estimate would be `$0`, which the ledger would admit without limit.

**Fix.** Add the row from the provider's pricing page (USD per million tokens
with `as_of`), or drop the arm. The table prices standard text tokens only;
see the excluded billing categories in `lib/pricing.ts`.

<a id="eval-dry-run-failed"></a>
### `EVAL_DRY_RUN_FAILED`

**Meaning.** The `$0` stub-model dry run over the real input file found a
problem the priced run would have paid for: a row without the fields the
prompt needs, an output budget too small for a reasoning model, or no retry
prompt text.

**Fix.** Repair the named rows or flags (`--output-budget`, `--retry-prompt`)
and rerun `gstack-eval-plan dry-run`. The checklist it prints is the record
the pilot requires.

<a id="eval-arms-unresolved"></a>
### `EVAL_ARMS_UNRESOLVED`

**Meaning.** `gstack-models resolve --role eval-arms` produced no arm and the
repo policy document fallback (`--policy-doc`, default the first of
`docs/model-policy.md`, `MODEL_POLICY.md`, `docs/MODELS.md`) named no priced
model.

**Fix.** Pass `--arms <model,model>`, point `--policy-doc` at the document
that lists the project's allowed models, or fix the model policy config.

<a id="eval-budget-exhausted"></a>
### `EVAL_BUDGET_EXHAUSTED`

**Meaning.** The ledger refused the next reservation: spent + reserved +
unknown charges + the estimate exceeds the cap (`SPEND_CAP_EXCEEDED`
underneath). The run stops with status `budget_exhausted`; nothing is retried.

**Fix.** Read the spend table (`gstack-eval-plan pilot report`), settle or
release the open attempts, then raise `--cap` on purpose or stop.

<a id="lane-conflict"></a>
### `LANE_CONFLICT`

**Meaning.** `gstack-lane-check` found a planned file that an in-flight
branch or pull request already changes; the line names the PR number, the
branch and the hunk count.

**Fix.** Give the file one owner: wait for that PR to merge, stack this lane
on its branch, or drop the file from the plan. Two lanes editing one file is
the merge-conflict incident the check exists to prevent.

<a id="lane-ref-unavailable"></a>
### `LANE_REF_UNAVAILABLE`

**Meaning.** A `--branch` or `--pr` could not be resolved: the ref is not
fetched, or `gh` is missing or not logged in.

**Fix.** `git fetch origin <branch>`, or `gh auth status`. An unresolved lane
is reported as such and never counted as clear.

<a id="evidence-unverified"></a>
### `EVIDENCE_UNVERIFIED`

**Meaning.** `gstack-evidence verify <bundle>` could not verify a lane claim
on this machine: the committed tree differs from the bundle's, the recorded
log is absent or its hash differs, or the probe was not rerun.

**Fix.** Check out the bundle's commit and run `--rerun` to execute the lane
command here, or treat the claim as an imported assertion that never counts
toward gate reuse.

<a id="banned-term-found"></a>
### `BANNED_TERM_FOUND`

**Meaning.** The diff adds a term listed in `.gstack/banned-terms.json`
outside that term's `allowed_paths`. The finding names the term, the file and
line, and the allowed locations.

**Fix.** Remove the term from the added line or move the text to an allowed
path. `/review` and `/document-release` run this check on every diff.

<a id="banned-terms-invalid"></a>
### `BANNED_TERMS_INVALID`

**Meaning.** `.gstack/banned-terms.json` is not valid: `terms` must be a
non-empty list of strings, and each `allowed_paths` entry must be a plain
repo-relative glob (no `..`, no absolute path, no symlink escape).

**Fix.** `gstack-banned-terms init` writes a commented example with every key
at its default; `gstack-banned-terms validate` checks the file.

<a id="contributor-source-unavailable"></a>
### `CONTRIBUTOR_SOURCE_UNAVAILABLE`

**Meaning.** `gstack-contributor-mode detect` found no `maintainers` list in
`.gstack/ship-policy.json` and could not ask the collaborators API (`gh`
missing, not logged in, or no PR author resolvable), so the mode is off and
`source=off` is recorded.

**Fix.** Add `maintainers` to the ship policy (the explicit list always wins),
run `gh auth login`, or pass `--contributor` to force the mode for this review.

<a id="brief-input-missing"></a>
### `BRIEF_INPUT_MISSING`

**Meaning.** `gstack-owner-brief render --out <dir>` needs `gate.json`,
`decisions.jsonl` and `findings.jsonl` in the run directory; one is missing.

**Fix.** Reach the gate first (`gstack-autoplan next --out <dir>` until
`gate_pending`); the brief renders what the gate wrote.

<a id="draft-direction-unresolved"></a>
### `DRAFT_DIRECTION_UNRESOLVED`

**Meaning.** The phase-close rewrite found a `draft direction stands until the
owner decides` line whose decision id is still pending, so it was left as is.

**Fix.** Answer the gate for that id, then rerun `gstack-owner-brief close`;
only decided lines are rewritten, each to its chosen option and the date.

## Eval reports and pass-rates

These come from the paid eval census reports and `bun run eval:pass-rates`.
The walkthrough for a red census is [docs/evals/census-red.md](../../docs/evals/census-red.md).

<a id="pass-rates-unknown-flag"></a>
### `eval:pass-rates: unknown flag <flag>` / `eval:pass-rates: unknown case <id> (not an E2E, judge or paid test file id)`

**Meaning.** The flag or case id is not recognized. The command exits 2 before
fetching anything.

**Fix.** `bun run eval:pass-rates --help` lists the flags. `--case` takes a
registry id from `test/helpers/touchfiles-data.ts` or a paid test file path.

<a id="failure-cause-newer"></a>
### `unknown failure_cause "<x>" (written by a newer gstack; update this checkout to read it)`

**Meaning.** A trial record names a failure cause this checkout does not know.
A newer gstack wrote it.

**Fix.** `git pull` (or rebase your branch onto `main`), then rerun the command.

<a id="paid-case-several-owners"></a>
### `--case <id>: registered by <file>, <file>; it needs exactly one`

**Meaning.** More than one paid test file registers the case, so
`test-paid-shards.ts --case` cannot pick one file.

**Fix.** Run the red shard's file directly; the report's `after a repair:` line
prints it: `EVALS=1 EVALS_TIER=<tier> bun test <file>`.

<a id="evidence-too-large"></a>
### `evidence: <artifact> too large to fetch (<N> MB)`

**Meaning.** The slice artifact holding this red's transcript is over 64 MB, so
`eval:pass-rates --run` does not download it.

**Fix.** Download it from the run page, or
`gh api repos/<owner>/<repo>/actions/artifacts/<artifact id>/zip > slice.zip`.

<a id="headroom-alarm"></a>
### `[headroom] <case> session <key>: max <s> of <s> (<pct>) over <n> sample(s), above the 85% cap. Cut work in the skill or fixture; budgets are never raised ...`

**Meaning.** `eval:pass-rates --gate` (the weekly report) found a case whose
slowest session used more than 85% of the timeout it armed. It is one timeout
away from a red.

**Fix.** Cut work in the skill or fixture. Budgets are never raised. Check the
case with `bun run eval:pass-rates --headroom --case <id>`.

<a id="cost-unknown"></a>
### `cost unknown (no billing captured for any of <N> trial(s))` / `cost $<x> known + <N> of <M> trial(s) cost unknown`

**Meaning.** Some trials' cost was not captured, so only the known sum is
shown. A trial is cost-unknown when it ran a PTY session whose transcript
could not be priced (a non-hermetic or resumed launch, the native
AskUserQuestion capture, two new transcripts for one cwd, no transcript or
usage, or a model with no price row), a
Codex session that completed no turn or whose model has no price row, a
`claude -p` session that ended without a result, or an aborted Agent SDK
session whose streamed usage could not be priced (no usage, or a model with no
price row). A PTY or aborted Agent SDK session that does price counts its
`streamed_cost_usd` instead. A trial is also unknown when no record and no
session can be attributed to it, for example a multi-case shard's
display-label record without `cost_case_id` (a one-case shard's records are
its case's); a model-free case (`timeline-event-flow`) is a known $0. A panel
trial (`behavior`, `judge`) is unknown whenever any of its sessions billed
nothing, even one with a priced `streamed_cost_usd`. The rules are in
[Failure causes and details](../../docs/TESTING_INTERNALS.md#failure-causes). A train
verdict's `ATTEMPT:` line reports the same as `cost=$<x> known + <n> of <m>
case(s) cost unknown`, a bare `cost=$<x>` only when every case
in the train record is priced, and no cost at all when none is.

**Fix.** None needed; this is informational.

<a id="cause-provider-stall"></a>
### `· cause provider_stall: no stream event for <N>s ...`

**Meaning.** The session streamed partial messages, then received no event of
any kind for at least 120 seconds while a model request was in flight and no
tool, permission prompt, hook or subagent was outstanding. Under EVAL_POLICY v1
it is still a failed trial.

**Fix.** Inspect it with `bun run eval:pass-rates --run <run id> --case <id>`.
A paid rerun happens only after a repair.

<a id="overlay-wrong-answer"></a>
### Overlay record with `taskCorrect: false` and `answerError` (contract v4)

**Meaning.** The trial completed with a wrong answer. Under overlay contract v4
that is a valid measurement in the comparison; only an overlay-ON wrong answer
fails the case.

**Fix.** Read `answerError` in the trial JSON. No rerun is needed.

<a id="detector-corpora-stale"></a>
### `[detector-corpora] <N> stale entries (refresh from a current census when one fails)`

**Meaning.** Some replay-corpus entries came from an older input series of
their case. This is informational; the corpus still replays them.

**Fix.** When that case goes red in a census, add the new capture to its corpus
and check it with `bun test test/detector-corpus-<case>.test.ts`.

<a id="auq-substance-panel"></a>
### `recommendation substance median <x> < 4 over samples [<a>,<b>,<c>] (boilerplate/weak)`

**Meaning.** The auq-matrix case scores each captured question's recommendation
with a 3-sample judge panel; fewer than 2 of the 3 samples reached 4, so their
median was below 4.

**Fix.** Read the logged samples and the captured question. A fix goes in the
skill text, followed by one diagnostic run of auq-matrix.

---

## Vendored upstream files (gstack-vendored-verify)

<a id="vendored-mismatch"></a>
### `VENDORED_MISMATCH`

**Meaning.** A file the manifest pins is not the upstream's file at the pinned
commit: its git blob id (git's hash of the exact bytes) differs. The line names
the local path, the upstream, the commit and the upstream path. The file is not
treated as vendored.

**Fix.** Rebuild the file from the pinned commit. If the change is deliberate,
remove the file from the manifest so it is reviewed as the repo's own code.

<a id="vendored-absent-upstream"></a>
### `VENDORED_ABSENT_UPSTREAM`

**Meaning.** The upstream path an entry names does not exist at the pinned
commit. A manifest maps files by prefix, so a file cannot be renamed on the way
in: `vendor/lib/tests/conftest.py` only matches an upstream `tests/conftest.py`.

**Fix.** Correct the entry's `upstream_prefix`, file path or commit.

<a id="vendored-absent-local"></a>
### `VENDORED_ABSENT_LOCAL`

**Meaning.** The manifest lists a file that is not in the commit being checked.

**Fix.** Add the file, or remove the entry. The repo's build writes both, so
rebuild them together.

<a id="vendored-mode"></a>
### `VENDORED_MODE`

**Meaning.** The file is an executable, a symlink or a submodule, here or
upstream. Only plain files (mode `100644` on both sides) count as vendored.

**Fix.** Clear the executable bit when the upstream file is a plain file, or
remove the entry so the file is reviewed.

<a id="vendored-unreachable"></a>
### `VENDORED_UNREACHABLE`

**Meaning.** The pinned commit is not on the upstream's default branch, a tag,
or a branch the base policy names for that upstream. GitHub serves a fork's
commits and pull request heads through the original repository's URL, so a
commit that merely exists there proves nothing. Merge-queue branches and
force-pushed commits fail the same way.

**Fix.** Pin a commit on the default branch or a release tag. When the upstream
ships from another branch, add it to that upstream's `branches` in
`review_vendored` on the base branch, as its own PR.

<a id="vendored-not-allowlisted"></a>
### `VENDORED_NOT_ALLOWLISTED`

**Meaning.** The manifest pins files to an upstream the base branch's
`review_vendored.upstreams` does not list. The list is read from the base
only, so a branch cannot trust a new upstream for itself.

**Fix.** Add the upstream's URL on the base branch as its own PR, then bring the
base into the branch and rerun.

<a id="vendored-fetch-failed"></a>
### `VENDORED_FETCH_FAILED`

**Meaning.** The upstream could not be fetched anonymously over https: it was
deleted, renamed, made private, redirected, or the network failed or timed out
(`GSTACK_VENDORED_FETCH_TIMEOUT_MS`, default 180,000). `--offline` reports it
for a pin no earlier run cached. Its files stay in review.

**Fix.** Rerun once; a fetch has no side effects. If it fails again, check the
URL opens without signing in and does not redirect, and update
`review_vendored.upstreams` on the base if the repository moved.

<a id="vendored-manifest-invalid"></a>
### `VENDORED_MANIFEST_INVALID`

**Meaning.** A manifest the base policy lists is missing at the commit being
checked, or breaks the `gstack-vendored/v1` format; the line names the field.
Nothing is checked until it is fixed.

**Fix.** Fix the field ([the manifest](../../docs/vendored-code.md#the-manifest)), usually
by rerunning the build that writes it.

## Deterministic built artifacts (gstack-built-verify)

<a id="built-mismatch"></a>
### `BUILT_MISMATCH`

**Meaning.** A committed artifact declared in the base branch's `review_built`
does not hash byte-for-byte to an isolated rebuild from its declared inputs, or
the artifact, manifest, or an input has uncommitted working-tree changes. The
artifact stays in review.

**Fix.** Rebuild the artifact from its declared inputs, commit all changes, and
rerun `gstack-built-verify --base <base> --allow-repo-commands`.

<a id="built-absent-local"></a>
### `BUILT_ABSENT_LOCAL`

**Meaning.** The declared artifact or its declared `manifest` is missing from
the commit being checked.

**Fix.** Commit the missing artifact or manifest, or update `review_built` on
the base branch as its own PR.

<a id="built-absent-rebuilt"></a>
### `BUILT_ABSENT_REBUILT`

**Meaning.** The base-declared `review_built` command exited 0 without writing
the declared artifact inside the isolated staging directory.

**Fix.** Verify the base-declared command and `inputs` reproduce the artifact at
its exact repo-relative path inside a clean directory.

<a id="built-absent-inputs"></a>
### `BUILT_ABSENT_INPUTS`

**Meaning.** One or more paths declared in `review_built.targets[].inputs` did
not match any committed file at the checked commit.

**Fix.** Restore the missing input or update `review_built` on the base branch
as its own PR.

<a id="built-mode"></a>
### `BUILT_MODE`

**Meaning.** A `review_built` artifact, manifest, input, or rebuilt output is a
symlink, submodule, executable, or resolves outside the staging directory. Only
plain files (mode `100644`) count as verified built outputs.

**Fix.** Commit the artifact and manifest as plain `100644` files and keep
symlinks out of declared inputs and build outputs.

<a id="built-failed"></a>
### `BUILT_FAILED`

**Meaning.** The base-declared `review_built` command exited non-zero or timed
out inside isolated staging. The artifact stays in review.

**Fix.** Inspect the failure detail, confirm the command runs cleanly with no
ambient credentials using only the declared inputs, and rerun
`gstack-built-verify --base <base> --allow-repo-commands`.

<a id="built-not-cached"></a>
### `BUILT_NOT_CACHED`

**Meaning.** No verified cache entry exists for this `(artifactBlobSha,
inputsTreeSha, policySha, runtimeVersion)` tuple. Offline callers never run
repo build commands, so the artifact stays in review.

**Fix.** Run `gstack-built-verify --base <base> [--head <rev>] --allow-repo-commands`
(or pass `--allow-repo-commands` to `gstack-review-plan` or `gstack-ship-queue land`)
on this machine first. Warm the cache *before* `gstack-review-plan` /
`gstack-review-dispatch` (not after a review that kept the artifact); warming
after review changes the selection digest and requires rerunning review against
the warmed selection.

## gstack-decision-trail and gstack-worktree-audit

<a id="decision-trail-start-required"></a>
### `gstack-decision-trail: DECISION_TRAIL_START_REQUIRED: <file> has <n> rows and run <id> has no start row after the newest one`

You appended with `--run <id>` to a trail that other runs already wrote, and
the newest `start` row in it is not this run's. A run (one agent
conversation, with its later turns) that joins a trail opens with its own
`start` row so a reviewer can tell whose rows are whose. Run
`gstack-decision-trail start <file> <id>` once and append again; the start
command is a no-op while this run's start row is still the newest, so a rerun
of the same script is safe. Nothing was written. See
[docs/unattended.md](../../docs/unattended.md#the-decision-trail).

### `gstack-worktree-audit` prints `warn: no -b given; MERGED checks against origin/HEAD` or every row says `MERGED no`

Without `-b` the audit compares each worktree's head against the remote's
default branch (then `origin/main`, then `origin/master`), which is not
always the branch PRs merge into; pass `-b origin/<branch>`. A squash-merged
branch is never an ancestor of the base, so `MERGED no` beside `PR #n/merged`
is normal and the bucket is still `safe` while the tree is clean and every
commit is pushed; an unpushed commit or an untracked file on that branch makes
it `review`, because deleting the worktree would lose it. The audit only reads
(its one write is the base fetch, which `--no-fetch` skips);
a worktree it calls `safe` is still yours to remove, and a `prunable` row names
a registered, unlocked worktree whose directory is already gone (`git worktree
prune`); a locked one, or a `broken` row whose `.git` link is missing, reads
`review` instead. `clean,ignored:<n>` means the tree is clean but holds
gitignored entries (`.env`, build output) that go with the worktree.

## ubi-runner recovery and results sink

These codes come from `scripts/ubicloud/ubi-runner.sh` (GST-1220). `RECOVERED`, `RECOVER_GONE` and `RECOVER_FAILED` lines go to stdout, one per bundle. Every `RECOVER_FAILED` keeps its bundle, so rerunning `recover` after the fix is always safe.

<a id="ubi-recovery-required"></a>
### `UBI_RECOVERY_REQUIRED`

**Meaning.** A counted run (`--counted` or `UBI_COUNTED=1`) or `recover` needs a recovery directory, and neither `UBI_RECOVERY_DIR` nor `GSTACK_CAPY_RECOVERY_DIR` (nor `recover --dir`) names one. Nothing was created. A counted rerun also refuses with this code when it would reattach to a live VM whose bundle under the recovery directory is missing or doesn't open under this secret. **Fix.** Set `UBI_RECOVERY_DIR` to a directory another controller can read (on Capy, a drive folder), then rerun. For a VM without a bundle that opens, destroy it with the printed `down` command, then rerun.

<a id="ubi-recovery-unavailable"></a>
### `UBI_RECOVERY_UNAVAILABLE`

**Meaning.** The bundle can't be written or opened: `openssl` is missing, there is no secret (`UBI_RECOVERY_KEY` or `UBICLOUD_API_KEY`), or the directory isn't writable. A counted run stops: before any create when the check runs up front, or through `up`'s teardown, which destroys the VM, when a later write fails. An uncounted run prints a warning and goes on without a bundle. **Fix.** Install openssl and make the directory writable, then rerun.

<a id="recover-decrypt-failed"></a>
### `RECOVER_FAILED: vm=<name> code=RECOVER_DECRYPT_FAILED`

**Meaning.** The bundle didn't authenticate under this machine's secret, or it was sealed for a different VM name or owner than its file name and folder say, so no state was written. Either the secret differs from the creating controller's (another `UBI_RECOVERY_KEY`, or a different Ubicloud token), or the file was changed, renamed or moved. **Fix.** Set `UBI_RECOVERY_KEY` (or `UBICLOUD_API_KEY`) to the value the creating controller used and rerun `recover`. If the secret is right, treat the bundle as tampered and destroy the VM from the Ubicloud console instead.

<a id="recover-api-unavailable"></a>
### `RECOVER_FAILED: vm=<name> code=RECOVER_API_UNAVAILABLE`

**Meaning.** The Ubicloud API answered something other than 200 or 404 for the VM, or the VM's create was sent less than `UBI_CREATE_GRACE` seconds ago and may still be in flight. No state was written. **Fix.** Rerun `recover` once the API answers, or after the grace period.

<a id="recover-exists"></a>
### `RECOVER_FAILED: vm=<name> code=RECOVER_EXISTS`

**Meaning.** This machine already has state for the VM, and `recover` never overwrites it. **Fix.** Use that state (`pull`, `ssh`, `down <name>`). Remove the state directory only if you know it's stale.

<a id="recover-gone"></a>
### `RECOVER_GONE: vm=<name>`

**Meaning.** The VM is confirmed gone, so its bundle was deleted. **Fix.** None. Its results are wherever its sink put them, if it had one.

<a id="ubi-sink-invalid"></a>
### `UBI_SINK_INVALID`

**Meaning.** `--sink` or `UBI_SINK` names something other than `https-put:<presigned https URL>`. `file:<absolute dir>` works only with `UBI_SINK_ALLOW_FILE=1`, which is meant for tests, and there is no `git:` sink because it would put a repository credential on the VM. Nothing was created, and the line never prints the URL. **Fix.** Pass a presigned PUT URL for one object.

<a id="sink-flush-failed"></a>
### `SINK_FLUSH_FAILED: vm=<name> seq=<n> last_push=<epoch|never> [sink_skipped=size|tar_failed]`

**Meaning.** `down` stopped the VM's pusher and ran one last push, and that push failed, took longer than 150 seconds, or was skipped because the results were over `UBI_SINK_MAX_MB` (`size`) or couldn't be read (`tar_failed`). A skipped snapshot is never uploaded, so the sink keeps the last good one. The VM was destroyed anyway, so the sink holds results only up to the push made at `last_push`. A `run` or `verify` of that VM exits 1 instead of 0. **Fix.** Treat the run's results as incomplete. Check that the presigned URL hasn't expired and still allows a PUT, then rerun. For a tiered `verify`, rerun with `--no-resume`: a plain rerun reuses the tiers that already passed under the same key, creates no VM and pushes nothing, so the sink would still hold the incomplete snapshot.

<a id="ubi-create-unknown"></a>
### `UBI_CREATE_UNKNOWN`

**Meaning.** `up` or `run` sent a create that Ubicloud answered with a 5xx or not at all, and could not settle whether the VM is this call's: either the lookup by name never answered within `UBI_CREATE_GRACE` seconds, or a VM answers to the name but this call's ssh key did not open it within `UBI_SSH_WAIT` seconds. Another caller can take an explicit `-n` name between the name check and the create, so a VM found after an unanswered create is not destroyed until this call's key proves it is ours. The VM's record and recovery bundle stay, nothing destroys it, and `run` prints `left=unknown`. **Fix.** Run `scripts/ubicloud/ubi-runner.sh list` to see the VM and its owner. Run `down <name>` only when you know the VM is yours, because `down` destroys whatever answers to the name. This owner's reap destroys an unconfirmed VM once its `-t<hours>` TTL ends.

<a id="ubi-attach-unknown"></a>
### `UBI_ATTACH_UNKNOWN`

**Meaning.** A rerun of `run` found a run record whose VM the Ubicloud API could not check (an answer other than 200 or 404), so it refused to start a second VM that would leave the first one billing. Nothing was created. **Fix.** Rerun once the API answers.

<a id="review-never-finished"></a>
### `a review of this branch that started <time> … never finished, so what it found is unknown`

**Meaning.** A review of the branch began on this machine and has no result, so `gstack-ship-queue ready`, `verify --pin` and `land` refuse. The same refusal covers a review logged as not completed and one dropped by `--abort-start` with no reason. The message gives the review's start token, or its run folder when it has none.

**Fix.** Run the command in the message. Either finish the review and log it with `gstack-review-log --finish <token>`, or, when it won't finish, cancel it with `gstack-review-log --cancel <token or run folder> --reason "<why>"` from a checkout of the branch. `CANCEL_REFUSED` means the reason is missing, the review already reported a serious finding, or its results can't be read: finish that one instead. See [review-policy.md](../../docs/review-policy.md#unfinished-reviews).

<a id="review-records-missing"></a>
### `REVIEW_RECORDS_MISSING`

**Meaning.** Each machine keeps its own review log, and an empty log does not mean nothing was found. A receipt lists the reviews behind it. `gstack-ship-receipt write` refuses when a review the pull request's receipt lists isn't in this machine's log, or when no finished review is on record for a change that needs one. `gstack-ship-receipt verify`, `gstack-ship-queue ready`, `verify --pin` and `land` refuse such a receipt with the same explanation, and one from a version that didn't list its reviews. A docs-only change that needs no reviewer, or one the hosting service reviewed, needs none on record.

**Fix.** Run `/gstack-ship` again on the machine where the reviews ran, or review the change again on this one. One complete, clean review of the exact commit here replaces the pull request's receipt, so the change isn't stuck when the first machine is gone; a review by one reader, of part of the change, or unfinished doesn't. For a change nobody reviewed because undoing it puts everything back, run `gstack-ship-receipt write` with `--not-reviewed "<how to undo it>"`: the receipt, `ready`, `verify` and `land` then say `NOT REVIEWED: can be undone`. That is refused once a review of the branch has started.

<a id="receipt-review-incomplete"></a>
### `RECEIPT_REVIEW_INCOMPLETE`

**Meaning.** One or more mandatory review stages (such as security, red-team, targeted, or voices) are incomplete on the current tree. Bound functional or correctness stages stay valid for that exact tree, but the overall review remains explicitly `INCOMPLETE` and `gstack-ship-receipt write` refuses to emit a substitute receipt. **Fix.** Inspect unresolved stages with `gstack-review-dispatch stage-status --ledger <ledger> --manifest <manifest>`, resume only each unresolved stage on the exact unchanged tree with `gstack-review-dispatch resume --manifest <manifest> --reader <reader>`, collect and judge its output, verify clean, then rerun `gstack-ship-receipt write`.

<a id="crossfire-flag-invalid"></a>
### `CROSSFIRE_FLAG_INVALID`

**Meaning.** An invalid or unknown flag or value was passed to `gstack-autoplan` (`--ambition`, `--crossfire`, `--seat`, or an unrecognized option). **Fix.** Pass `--ambition narrow|standard|ambitious`, `--crossfire auto|1|2|3|off`, `--seat seat-0|seat-1|seat-2` (or `native|outside`), and run `gstack-autoplan --help` to inspect supported flags.

<a id="crossfire-coverage-degraded"></a>
### `CROSSFIRE_COVERAGE_DEGRADED`

**Meaning.** Fewer distinct model families completed the Adaptive Crossfire panel than planned (for example an unavailable or failed seat, offline mode, disabled outside reviews, or a 2-family roster on a 3-seat high-risk change). Consensus never marks findings `confirmed` with fewer than two distinct families, and high-risk changes surface an explicit approval-gate acknowledgment item. **Fix.** Inspect `CROSSFIRE_COVERAGE:`, configure another distinct model family or rerun the missing seat, or explicitly acknowledge the reduced coverage at the approval gate.

<a id="prior-art-check-failed"></a>
### `PRIOR_ART_CHECK_FAILED`

**Meaning.** A Deep-tier `/autoplan` run (`next` or `revise`) detected invalid Phase 0.25 prior-art verification or Q4 attribution rows inside `## Prior art & build-vs-reuse` (for example a search snippet or failed fetch claimed `verified_live`, an unmerged/draft PR cited as a spec, a wrong-branch or missing `default_branch` license check, an invalid Q4 `Origin`, missing `Unchanged (justified)`, or headline/table count mismatch). **Fix.** Update the flagged rows inside `## Prior art & build-vs-reuse` (placed inside `## Implementation plan`), run `gstack-autoplan prior-art check --plan <file>` until `status=ok`, and rerun `gstack-autoplan next` or `revise`.

<a id="autoplan-internal"></a>
### `AUTOPLAN_INTERNAL`

**Meaning.** `gstack-autoplan` encountered an unexpected internal error during command execution. **Fix.** Inspect the printed error detail and `attempts.jsonl`, resume from the last checkpoint (`gstack-autoplan resume --from <checkpoint>`) if needed, and report the minimal repro.

<a id="stage-resume-stale-tree"></a>
### `STAGE_RESUME_STALE_TREE`

**Meaning.** `HEAD^{tree}` changed or tracked working-tree edits exist since prior review stages were bound. Single-stage `gstack-review-dispatch resume` always requires the exact unchanged tree; `gstack-review-scope summary` and `gstack-ship-receipt write` carry cleanly bound stages forward only across proven `behavior=0` pure base merges (byte-identical PR diff), release stamps (including valid post-review `changelog_fragments` entries when `product_patch_id` matches and secret/mode checks pass), and/or Step 14.5 plain-docs-only updates via `lib/review-stage-carry.ts` and `lib/ship-receipt-depth.ts`, and fail closed on any other tree edit or dirty working tree. **Fix.** Commit or revert tracked working-tree changes and, while below the two-round branch cap, start a fresh review pass on the current committed tree (once two rounds are already recorded, dispatch stops with `PR_ROUND_CAP` for Captain/owner disposition).
