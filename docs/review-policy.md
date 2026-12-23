# Review policy: how gstack's reviews converge

This is the canonical statement of what a gstack review may block on, how the
`/gstack-ship` review loop converges, and what the ship receipt records about it. The
skills (`/review`, `/gstack-ship`) and the tools (`gstack-review-scope`,
`gstack-ship-receipt`) implement it; a team's own rules should point here
instead of restating it. A one-line crew rule is enough:

> Review convergence: gstack review policy (docs/review-policy.md), scope knob default.

## Who reviews code

Two readers, always both: the **Red Team** and the **outside voice** (a model from
another family). `/review` and `/gstack-ship` start no checklist pass, specialist,
batched, testing or targeted reader, native adversarial pass, structured gate or
edge-case audit. After a fix, the Red Team alone reads the fix range and answers every
open finding, whoever raised it; the outside voice runs again only if it never ran or
published numbers changed.

An open serious finding, a hold, and a missing Red Team or outside voice result still
block. A missing result from a removed reader never does. Where a later section names one
of those readers, it describes how older records are read, not a reader to start.

## The blocking floor

A finding **hard-blocks** (even if rare) when it would fail a test, break
production, or lose data or secrets — specifically credible catastrophic or
one-way consequences (data loss, data corruption, intrusion, privacy or
authority/trust-boundary breaches, or enabling them), unreadable or tampered
review evidence, a protected-gate failure, or a reopened real harm.
For ordinary, bounded, reversible non-security behavior bugs, do not impose
discretionary vetoes or extra re-review loops: weigh actual impact, frequency,
detectability, rollback path, and delay versus `main`; record and assign
follow-up, and ship with known issues.

**One shared rule — visibility vs blocking (`lib/review-finding-state.ts`):**
severity words alone never veto a release. An authorized nonblocking note
(`blocking: false`, `action: "noted"` for ordinary reversible risk, even when
tagged `severity: "CRITICAL"`) stays **visible** in `findings` and in
`gstack-review-read`'s `nonblocking_notes` (never hidden or rewritten as fixed)
with no release veto across `gstack-review-read`, `gstack-review-plan`,
`gstack-review-scope`, `gstack-ship-receipt`, `review-trailer-clearing`,
`review-clean-row-dedupe`, and `pr-review-history`. Catastrophic/one-way,
reopened, unclassified (missing `blocking: false`), in-diff deferred
`CRITICAL`, and protected-gate findings remain hard blockers across every
consumer.

**Protected categories block at `HIGH` too.** A `CRITICAL`, `P0`, `HIGH` or `P1`
finding about data loss, credentials, privacy, auth, privilege or authority
blocks while it is open, however it is noted, and closes only the way a
`CRITICAL` one does: a fix, an owner ruling (`gstack-approvals rule`), or a
verified outside-the-diff deferral. An ordinary `HIGH` finding can still ship as
a nonblocking note, and `MEDIUM` and below keep their note in every category
unless the finding is marked `catastrophic`, `one_way` or irreversible. At
`HIGH`, a `red-team` or `cross-cutting` reviewer name alone does not protect a
finding: its category decides, so name the harm or the ordinary topic there. Only
the category names listed in `lib/finding-category.ts` count as protected.

**The category comes from the review, not from the log entry.** A reviewer names
it in its finding, or lead judgment adds `"category"` to the finding's line in
`judged.jsonl`; `gstack-review-dispatch judge` lists the `HIGH` and `CRITICAL`
ones still without a category. When the reviewer recorded no file, add `"path"`
to that line too: a protected finding can be deferred outside the diff only at a
recorded file. If an entry was already logged from that file, edit a copy and
pass it to `judge --judged`, because the entry stops counting when its file
changes. `gstack-review-log` finds each `ledger_id` in its pass's
ledger and refuses a row that leaves such a finding unfixed while it omits the
category, lowers a protected finding's severity or gives it an ordinary category
(`REVIEW_NOTE_CATEGORY`). The run summary counts a protected finding the ledger
holds until a row records it fixed, outside the diff at the file the review
recorded, or ruled on, whatever any other row says. A `HIGH` or `CRITICAL` note
with no category anywhere blocks.

A row without a `ledger_id` closes a finding only when it is the only finding of
the run the row could mean, whichever pass or fix-check raised it: the only one
on its line, or the only one there from the row's `raised_by` reviewer. With two
or more, each blocking one stays `unrecorded` until a row carries its id. A
finding a later pass or a fix-check raises again counts once for each, so its
fix names each id. A protected finding or a `CRITICAL` gate finding always needs
its id. One with no category yet can be closed by a fix without an id, never by
a note or a deferral. A deferral answers a protected finding only when it names
the file the review recorded.

The review's own records decide what a finding is, by the same check a log row
gets: every reviewer's record and the judge's count, duplicates folded into it
included, and so do a `severity_tier`, an irreversible harm and the `specialist`
they name, whatever the row leaves out.

A row logged before this rule needs one later row, not a restarted review. For an
ordinary note, log it again under the same id with its category and the next pass
number. A protected finding closes like any other blocking one
([what closes a finding](#what-closes-a-finding)).

**Interactive acceptance vs protected gates:** on a string-tagged gate finding
(`gate: "<tag>"`), `gstack-review-log` honors interactive `restored` or `kept`
with a non-empty `reason` when it stamps `actor: "interactive"` at write time.
Bare `kept` (missing or empty `reason`), boolean `gate: true`,
unattended/spawned/headless sessions, and derived (`--findings`) rows stay
`open` and require a verified `gstack-approvals gate` disposition.

Everything else is below the floor: an advisory, an informational item, a test
finding (category `testing`: a gap, a weak or flaky test), a wording or naming
note, a style or simplification suggestion. Below-floor findings are reported,
never fixed after pass 1 of a ship, and never earn another review pass.

Three words cover every finding, and the loop budgets by them: a **blocker** is
the intended case gone wrong (the floor above); a **should** is a real bug a
caller will hit inside the intended case (fixed when it is in the diff on pass
1, deferred when it is not); a **nit** is the rest (a named note). Two stop
rules follow: if a pass's fixes grew the diff past what the request needs, cut
that growth first; and the cap approves nothing, so a standing blocker is
reported, never waved through.

Before a merged finding counts, the parent applies lead judgment
(`review/sections/review-army.md`, `ship/sections/review-army.md`, stage 4 of
the merge): a reviewer whose whole return is nits found nothing; a defect names
the call site or input that reaches it, or it is a note; structure for a case
nothing takes is advisory; "I would have done it differently" is not a finding;
a finding that assumes a rule the repository documents otherwise is dropped with
the pointer. Independent agreement between reviewers is the strongest signal.

Every reviewer prompt gstack dispatches (the core checklist, each specialist,
the Red Team, the outside voice) carries this definition: CRITICAL means the
floor above; everything else is INFORMATIONAL. Asking for a block or
discretionary recheck requires explaining concretely (1) what can break for
whom, (2) how this change causes it, and (3) evidence (test or code path) — or
what specific unresolved risk the next check settles; speculation, duplicates,
and preferences do not block or trigger automatic restarts. Data loss, a trust-boundary
bypass and uncapped spend stay forced CRITICAL (the sideways sweep rule); no
lane, specialist, dedup or saved decision downgrades them.

<a id="rulings-below-the-floor"></a>
### Rulings below the floor

The floor is a test, and these classes have been put to it, each more than
once, and failed it (#3485 from the /gstack-ship of #3484, #3504 from the /gstack-ship of
#3487). A finding in one of them is a **note** from the first pass on, named
by its ruling in the PR body's `## Review notes`; it never earns a fix round
or another review pass, and the lead judgment stage drops it from the defect
count with the pointer. The floor itself does not move, so a finding that also
loses data, crosses a trust boundary or spends without a cap stays CRITICAL
whatever class it resembles.

| Ruling | What it looks like | Why it is below the floor |
|---|---|---|
| **own-artifact hardening** | A check missing between two things the repository's own tooling writes: a screen verdict not compared with the receipt it belongs to; a receipt schema that does not declare a key the writer records; a policy loader that defaults when the base branch's own file is invalid; a size read that follows a symlink inside the repository. | The only writer is the repository's maintainers through its tools; no caller inside the intended case reaches the gap, and no test fails. A writer outside that trust boundary makes it a bypass, and CRITICAL. |
| **unwired or unread** | A helper with no caller, a field written and never read, a duplicated helper, a header comment naming a step that does not run it, a key-version constant that moved before any release carried the old value. | Nothing takes the path, so nothing breaks; it is dead code to delete or wire in its own change. |
| **bounded repeat work** | A re-dispatch on every call, a redundant screen after main moves, an orphaned scratch branch, a refusal that could come one step earlier in the sequence, a settle that could wait one more check. | The operation completes, nothing is lost, and the cost is one more bounded run; uncapped spend is the sideways sweep's CRITICAL, not this class. |
| **conservative refusal** | Stale state scoped wider than its cause: a RED verdict that keeps refusing a head after main moved, a pending result that keeps refusing after it settled. | A refusal costs a rerun and never passes something wrong; a wrong pass would be the floor. |
| **artifact presentation** | A string from an artifact printed verbatim into a parsed line (whitespace, control characters); a classifier that reads a non-zero exit code beside a non-RED verdict as RED. | Display and classification of the repository's own output; it forges no parsed field. |
| **test gap** | A state-matrix cell without a test, a coverage percentage, a weak or flaky test, a fixture that shares the coordinator's environment. | Category `testing`, below the floor by definition above; a gap is work for the test audit, not a defect in the diff. A CRITICAL `testing` finding placed on a test file the diff does not touch says that unchanged test fails with the diff: the floor's first clause, so it is a blocking defect, fixed in this PR (HARN-92); a gap sits on the path of the code it leaves untested, and a weak or flaky test finding on a test the diff adds or changes stays a gap. Precedence for state machines: the specialist still reports each untested cell CRITICAL so `gstack-state-matrix check` proves the matrix complete, and `gstack-state-matrix findings` maps it to INFORMATIONAL per matrix cell before the merge; a wrong row or collapsed kinds stays CRITICAL, and a cell with a second finding keeps both. |

A reviewer that wants a class promoted argues it against the floor with a
reaching input, in the finding, and the owner rules; the table records the
rulings, it does not close them.

## `NO FINDINGS` is a result

A reviewer that finds nothing answers `NO FINDINGS` and nothing else. That is a
completed, clean result, never a failed review and never a reason to invent an
item to show work. Missing or unusable reviewer output is the opposite:
incomplete coverage, which blocks until the reviewer is rerun.

## How `/gstack-ship` converges (`review_scope: frozen`, the default)

1. **Pass 1 reviews the whole diff** against the merge base. Every finding goes
   through `gstack-review-scope classify`, which stamps it with `locus` (`diff`:
   a hunk the PR changed, with three lines of context; `outside`: anything else),
   `kind`, `blocking` and `scope`. Actionable defects in the diff are `fix`; advisories and optional nits (`style`, `naming`, `wording`, `simplification`, preference) stay `note` from pass 1 on, except a `HIGH` finding in a protected category (never auto-edited, never an interactive ASK, never a Pass-2 trigger). A blocking
   finding in code the PR did not change is `defer`: `gstack-review-scope defer`
   records it for the PR and files no issue, and the PR body lists it under
   `## Deferred findings`. Deferred findings never become issues; work someone
   will actually do gets one issue with a named owner. A finding's `cause`
   (the changed line behind a defect reported elsewhere, a deleted file included)
   places it in the diff.
   Below-floor findings outside the diff are `note`, listed under `## Review notes`.
2. **What comes next is the transition table below**, not "any fix earns
   another pass". A full pass after pass 1 reviews only the range since the
   previous pass: each pass saves its head, the next diffs `RANGE_BASE..HEAD`
   for every reviewer (the gate scan and QA probes keep the whole candidate) and
   classifies with `--range-base`. Only a blocking finding in that range or in
   the diff is `fix`; every below-floor finding is a `note`.
3. **No round limit** (R51, [rounds per pull request](#rounds-per-pull-request)):
   the count of rounds is telemetry and never stops a review. The loop stops on
   evidence: the same findings back with none closed, a fix loop that reopens
   what it closed, an unresolved critical defect, scope drift, an explicit spend
   or time ceiling, a rejected or missing approval, or an owner hold. A full pass
   is a round of this table, and /gstack-ship plans no fix-check (GST-3562 A) and
   no [scoped pass](#scoped-pass) (GST-3562 part 3). Any code change after a
   round, blocking, gate-class or below the floor, gets a full round on the
   range. When a stop fires, the
   run finishes with its open notes listed in the PR body and receipt (an
   owner-ruled note is closed and listed: [ruled notes](ship-policy.md#ruled-notes)),
   or stops for the lane's Captain when a blocking finding is open, naming it
   (path, severity, problem). `PR_ROUND_CAP` is the historical name of that stop's
   refusal line, not a count. The stop holds fix rounds, not Step 11's voices: on gate
   class a stop waits for Step 11's adversarial, outside and targeted voices
   (`NEXT: voices`), so gate code never reaches "ship with open notes" without
   them (GST-967), and so does a loop that is done (HARN-92): a clean pass before
   Step 11 ran plans `NEXT: voices`, never `NEXT: done`, so the plan, Step 11's
   `pass --voices` and the receipt agree that the head still owes them. The cap approves nothing. Round tracking applies across every head,
   pre-PR restart, fresh `--run` ID, and `/gstack-ship` run by taking the
   maximum of the durable branch round ledger and PR-body history ([rounds per
   pull request](#rounds-per-pull-request)).
   Owner grants of a fix-check and round grants are gone (GST-3562 part 4):
   `gstack-review-plan` refuses `--grant`, `--round-grant`, `--fix-checks`,
   `--stop` and `--last fix-check`, and a grant row recorded earlier buys nothing.
   Edits that /gstack-ship Step 16 finds after the review bound that are only release
   stamps under the base policy's stamp rule (line-exact: one other line in a
   stamp file makes the file an edit) and docs are no gate-class edit: the plan
   reads them with the receipt's classifier (`docsChangeSince`, the
   [targeted-only read](#targeted-only-read-after-the-loop)'s) and prints
   `NEXT: done`, or `NEXT: targeted` when a docs claim on a targeted-class diff
   needs the read. An executable, symlink or gitlink file in that
   range, or a commit the gate scan tags there (a `[skip ci]` message), still
   stops. Any other code edit after review costs the next round.

<a id="convergence-and-rethink"></a>
### Convergence and rethink

This guidance applies to both pre-PR and post-PR review-fix loops and is strictly advisory (it adds no round counter, ledger, form, or hard stop, and never waives the blocking floor or safety checks):

As fixes converge, narrow rechecks to the fix and affected behavior. If the same root cause recurs AND fixes keep adding exceptions (often visible by rounds 4–6), stop patching: trace the failing cases and simplify or replace the design while keeping regression tests. Past ten, challenge the design unless concrete risks are shrinking; a count alone never forces another review, rewrite, or merge.

<a id="rounds-per-pull-request"></a>
### Rounds per pull request (R51, GST-2673)

Rounds are counted per branch and pull request, and the count never stops, routes or refuses a review: round 3, 10 or 100 dispatches on the same terms as round 1. It is counted across every head,
every `/gstack-ship` run (pre-PR and post-PR), fresh `--run` IDs, and every
reader. The count combines
two durable sources by taking the maximum of both: the durable per-branch ledger
at `<state root>/projects/<slug>/review-rounds/<branchKey>.json` (`branchKey(branch)`
in `lib/approval-record.ts`: sanitized branch name plus 10-hex SHA-256 hash suffix,
reconciled with
`<state root>/projects/<slug>/<branch>-reviews.jsonl`) and the PR body's
`review_loop` / `gstack-receipt-runs` history when a PR exists.

The PR's last review before merge is a full review of its final head. A scoped
re-check that reads only what changed since the last reviewed head is advice
only: it never carries a receipt and is not counted as a round. In the replay
behind this rule ([prereg](evals/pr-round-count-prereg.md)), a diff-only re-check
caught 22 of 24 planted faults but none of 8 real faults that full rounds had
caught on another crew's PRs.

<a id="review-cap-mode-switches"></a>
<a id="what-can-refuse-a-review"></a>
#### What stops a review

Only a reason listed in `lib/review-refusals.ts` can refuse a review. Each refusal ends
with a `CLEARED_BY:` line naming the step that clears it. A reason that is not listed, a new
one included, leads to a fresh full review instead.

| Stop | Evidence |
|---|---|
| `repeated_identical_findings` | The round before had open blockers, none was verified closed, and the same findings (matched by root cause or fingerprint) are open again. It refuses another review of the same code only: a new commit is reviewed. A finding logged as `fixed` was worked on, not repeated; it stays open until a review answers it. |
| `ineffective_fix_loop` | A finding verified closed earlier is open again, and no more findings closed than came back. It refuses another review of the same code only: a new commit is reviewed, and the earlier closure does not count for the finding that came back. A finding's first reopen on a new commit after a clean round is a fix that missed, not a loop, and gets another round. Confirming again that a finding is gone, which a later edit to its file asks for, is not a finding coming back. |
| `unresolved_critical_defect` | A critical finding is still open in the latest round. A later commit can always be reviewed. Shipping stays blocked until a clean full review of that exact commit logs the finding with `status: verified_closed`; a stop that names any other reason, or no finding, is not released this way. |
| `material_scope_drift` | The latest review recorded that the change left its scope. |
| `objective_cost_ceiling_reached`, `objective_elapsed_time_ceiling_reached` | An explicit ceiling (`GSTACK_OBJECTIVE_MAX_COST_USD`, `GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS`) is reached. |
| Approval stops | `read_only_review` was rejected, or a read-only pass has no approval for this exact HEAD. |
| Owner holds and stops | A typed hold, an explicit human stop, or a recorded stop lock. Whoever placed it clears it. |
| `unconsumed_review_starts` | A review may still be running. Log it, or run `gstack-review-log --abort-start <token>`. `ready`, `verify` and `land` refuse the same start on the commit being shipped with `REVIEW_UNFINISHED`. |
| `working_tree_dirty` | Commit or revert the edits. |
| `hosted_pr_history_unavailable` | GitHub cannot be read, so an owner stop on the pull request cannot be ruled out. |
| Files that may hide a limit or a hold | The branch's settings file (`review-convergence/<branchKey>.json`), its approvals, its link to an earlier branch's task, or a review log that is a symlink, too large or unreadable. A settings file whose earlier attempts have a future date, a lowered total or no named successor counts as damaged. The refusal names the file to repair or delete. |

A review that does not mention an earlier serious finding never stops the branch, however
many reviews miss it and whichever file the fix was in. The next review runs in full, the
plan lists the finding as `EARLIER_OPEN:`, and shipping stays blocked until it is
[closed by id](#what-closes-a-finding). The first three stops in the table work the same
way after a new commit: they hold shipping, not the review of a possible fix. There is no
count of attempts; only an explicit spend or time ceiling ends a loop of failed fixes.

Spend, time, scope drift and a rejected approval are checked at every round, the
first included. New findings outnumbering closed ones is not a stop: a deeper
round that finds more is progress.

An earlier pass that was interrupted, was never logged, did not record which files
it read, or had an outside reader fail proves nothing, so it neither stops the
branch nor counts as clean, after one round or ten. The same goes for a damaged record: a
binding that failed, a finished round whose log row is gone, a tree that does not match its
commit, a commit outside the branch, a timestamp out of order, a log row that matches no
round, a findings file that changed, or a finding with no evidence. The gate prints `UNTRUSTED_EARLIER_PASS:` and the
commit gets a fresh full review; findings from earlier passes stay open until one
answers them. That includes findings held only in the own files of a pass, or of a
separate voices pass, that was never logged or whose log row never completed: the
plan lists them as `EARLIER_OPEN:`. Each reply is copied under the state root as it is
collected (`lib/kept-pass-files.ts`), so losing the run folder loses none of them. The
plan prints `EARLIER_UNREADABLE:` when the files and that copy are both missing or damaged,
and the commit still gets its fresh full review. A review start whose run folder is gone
is never `AMBIGUOUS_REVIEW_START`, because no reviewer can still be writing there; one
whose folder still exists is. An attempt that a retry of the same commit replaced is
different: its findings are printed as `EARLIER_ATTEMPT_NOT_CARRIED:` by the plan and
the receipt, and nothing asks a reviewer to answer them. The two repeated-fix stops at the top of the table need a trusted
history, so they are off on a branch with such a pass. Everything else in the
table still holds, and so does a review log gstack cannot open safely: a symlink, one
that is too large, or one outside its state folder.

The old switches for a two-round cap (`GSTACK_REVIEW_CAP_MODE=fixed2`,
`GSTACK_REVIEW_CONVERGENCE_ROLLBACK`, `GSTACK_REVIEW_CONVERGENCE_PILOT=0`,
`GSTACK_CONVERGENCE_DISABLED`, `review_cap_mode: fixed2` in `config.yaml`, and
`fixed2`, `max_rounds` or `rollback_state` in a branch's persisted convergence
state) are still read without an error and no longer cap anything. That state
(`<state root>/projects/<slug>/review-convergence/<branchKey>.json`) still refuses
when it is corrupt, unsafe or holds a recorded stop lock. A stop an
older gstack recorded only because of a round count, or only because new findings
outnumbered closed ones (`closures_not_greater_than_new`), stays in the ledger as
written and no longer blocks dispatch, the receipt or the queue. A stop that also
names a reason in the table other than the first three, or holds any words gstack does
not write, keeps blocking. GitHub's own error text counts as gstack's only when it matches,
word for word, a refusal gstack recorded for the same branch. A stop lock copied from the
PR body clears the same way: only when the body can be read and every stop in it is about
the count or the ratio. `gstack-breaker init
--max-fix-rounds <n>` is a limit its caller sets for one breaker run.

1. **Count.** `gstack-ship-receipt history --pr <n>` adds up the rounds the PR
   body records (full and scoped passes; a fix-check is no round and shows as
   `fix_checks=`; a run listed twice counts once) while `lib/branch-review-rounds.ts`
   reads the durable per-branch ledger reconciled with `<branch>-reviews.jsonl`
   and takes `max(branch_rounds, pr_rounds)`. Before a PR exists, `/gstack-ship`
   Step 1 prints no `PR_REVIEW_*` lines on normal success with 0 prior rounds
   and no unconsumed starts; once recorded rounds or unconsumed starts exist (or
   when open-PR history is unavailable and the local branch ledger has them), it
   prints `PR_REVIEW_HISTORY: pr=none branch=<b_name> …`,
   `PR_REVIEW_FLAGS: --prior-rounds <n> --prior-full <n>`, and
   `PR_REVIEW_ROUTE:` (never silently resetting recorded rounds to zero), and
   prints `PR_REVIEW_ROUTE: first (branch round ledger unreadable: …)` only if
   reading the branch ledger throws. Once a PR is open, `gstack-ship-receipt
   history` prints `PR_REVIEW_HISTORY:`, `PR_REVIEW_FLAGS:`, and
   `PR_REVIEW_ROUTE:` (pass `--pr-only` to read PR-body rounds without merging
   local branch ledger rounds; pre-dispatch open-PR hydration reads PR-body
   history only and excludes the active run's own in-flight started stub up to
   `--pass` so local current-run passes are never fed back as `--prior-rounds`).
   `gstack-review-plan --json` also exposes `branch_round_cap` and
   `review_evidence`. A re-check that carried a
   receipt before this rule adds no round. A `/gstack-ship` body post keeps the
   live `gstack-receipt-runs` block (`lib/gstack-post.ts`), so earlier runs and
   started stubs stay countable. Any runs block the posted body brings in its own
   Agent notes is dropped first, so only the live history is counted.
2. **Runs that stop count too.** After each Step 9 pass, `gstack-ship-receipt
   stub --pr <n> --run <id> --review-loop <summary>` writes a `status: started`
   entry, and `gstack-ship-receipt stop` also records the run's `review_loop`
   counters on its stop entry and in the branch round ledger so a run that stops
   before its receipt still counts even without a separate stub. Within a run,
   its started stub, stop, and same-head receipt coalesce without double-counting,
   while entries at different heads after a stop stay counted if a run id is
   reused, and `--void` marks a run that reviewed nothing.
3. **Route.** A head whose own added and removed lines match the reviewed head's
   byte for byte (a base merge, tests, release metadata) keeps its receipt through
   carry, as before. Any other new head runs `/gstack-ship` Steps 2-16, and
   `PR_REVIEW_ROUTE:` reports the pre-dispatch state: before a PR exists, Step 1
   prints no `PR_REVIEW_*` lines on normal success with 0 rounds and no
   unconsumed starts; when recorded branch rounds or unconsumed starts exist
   (`pr=none`, branch ledger), Step 1 prints `full` (1 or more
   rounds) or `blocked` (unconsumed unmatched `.review-starts/<token>.json`,
   `AMBIGUOUS_REVIEW_START`), and prints `first` pre-PR only on a ledger read
   error (`PR_REVIEW_ROUTE: first (branch round ledger unreadable: …)`). Once a
   PR is open, `gstack-ship-receipt history` prints `first` (0 full rounds) or
   `full` (1 or more) from `reviewRoute()` in `lib/pr-review-history.ts`
   (falling back to the branch ledger if history fails, or `first (history
   unavailable: …)` when neither has recorded rounds). Carry may still print `RECHECK: advisory …
   packet=<file>`: one reader may read that packet for advice, but its verdict
   never rebinds the receipt, and `carry --recheck` is refused
   ([scoped re-check](../crew/docs/troubleshooting.md#receipt-carry-recheck)). A receipt an
   older gstack carried through a re-check (its `carry.reason` names `scoped
   re-check by`) carries no further, not even through a base merge or a stamp,
   and `gstack-ship-queue` won't bind it (`QUEUE_RECEIPT_STALE`): the code that
   hop covered never got a full review, so the head runs `/gstack-ship` until a fresh
   full review replaces that receipt.
4. **Pre-dispatch enforcement.** `gstack-review-plan --prior-full <n>`
   adds earlier full rounds to this run's full passes, and `--prior-rounds` is
   printed as `pr_rounds=`. Before any full review round dispatches,
   `gstack-review-plan`, `gstack-review-dispatch` (`pass`, `render`, `stage`),
   and `lib/capy-review-pass.js` evaluate the branch ledger for the
   [stops above](#review-cap-mode-switches) and refuse before launching readers
   when one fires (`PR_ROUND_CAP`, `HUMAN_DISPOSITION_REQUIRED`). A wrong
   `--prior-rounds` or `--prior-full` changes the printed count, never the
   decision. Incomplete interrupted
   passes with failed/cancelled readers may retry at most once on the exact same
   `(HEAD, HEAD^{tree}, wtree)` via `ROUND_RETRY` without consuming an extra
   round; a second failure or any subsequent commit counts the round. Non-round steps (`done`, `targeted`, `--audit-only`, and Step 11
   `voices` on the reviewed tree — including resuming a shared Step 9 + Step 11
   manifest whose Step 9 finished cleanly on the exact same unchanged tree) do
   not consume a round. Post-fix Step 9 `review-log` rows whose `review_binding.start_wtree`
   matches a round's dispatched tree and pass number reconcile onto that same
   round instead of double-counting it as two rounds. Unconsumed unmatched
   `.review-starts/<token>.json` files fail closed (`AMBIGUOUS_REVIEW_START`,
   `UNCONSUMED_STARTS`) on new dispatches and unrelated manifests while allowing
   only the original matching pass manifest to resume (standalone read-only
   pass-1 `gstack-review-plan` on an unchanged tree at 0 rounds prints
   `ACTIVE_REVIEW_START`). The stop is the lane's or Captain's call, never an
   owner ask for another round
   ([troubleshooting](../crew/docs/troubleshooting.md#pr-round-cap)); before raising any
   stop or follow-up escalation, audit existing receipts, prior findings (including triaged
   or dismissed notes), CI status, and remaining commitments against the actual diff so valid
   evidence is not discarded or re-paid.
5. **Exact-revision evidence & stop escalation.** Valid clean review evidence
   binds strictly to exact `HEAD`, `HEAD^{tree}`, and `gstack-wtree --review`.
   Editing after a clean review invalidates prior clean credit without resetting
   the cumulative branch round count. When unresolved stop blockers remain
   at HEAD, `gstack-review-scope summary` merges those blockers and emits
   `REVIEW_CAP_STOP:` on stderr (still exiting 0), while `gstack-ship-receipt
   write` (`RECEIPT_BLOCKER_OPEN`), `gstack-ship-receipt verify`
   (`RECEIPT_BLOCKER_OPEN` on legacy receipts without `run_manifest`;
   `RECEIPT_INVALID` with `review_loop:` on manifest-bearing receipts), and
   `gstack-ship-queue ready` (`CAP_STOP` / `QUEUE_NOT_READY`) fail closed until
   human or Captain
   disposition (ruled note/edit, gate disposition, or parking).
6. **No round grants** (GST-3562 part 4 removed them, with `gstack-approvals
   round-grant`, `gstack-ship-receipt claim` and the `--round-grant`/`--stop` flags).
   A clean final round, or a normalized notes-only one whose non-blocking notes
   `gstack-review-log` records as `status: 'clean'` with valid exact-revision
   evidence, ships without a ruling. A blocking finding still open needs a fix
   that a later round reads clean, or explicit Captain/owner disposition: a
   non-gate blocker via [ruled note](ship-policy.md#ruled-notes), a gate finding
   via [gate disposition](ship-policy.md#gate-dispositions). An edit after the
   last round gets another round, or a [ruled edit](ship-policy.md#ruled-edits).

<a id="what-closes-a-finding"></a>
### What closes a finding (GST-3260)

An open blocking finding stays open, under its own id, until something closes
that finding. The id is its `path:line:category` fingerprint. `gstack-review-plan`,
the reviewers' briefs, `gstack-ship-receipt` and the ship queue read one answer
(`lib/review-finding-closure.ts`) from the branch's whole review log, so it holds
across passes and across /gstack-ship runs. These close it:

- **A regression test shows it.** Commit the fix and a test, then run
  `gstack-review-log --fixed '<id>' --test <file>`. gstack runs that file twice, each
  time in its own temporary worktree: on the code the finding was raised on, with
  `HEAD`'s test code added, and on `HEAD`. It records the result only when a case
  fails on the first and passes on the second and nothing in the file fails at
  `HEAD`. A test that cannot load on the old code shows nothing, so test through
  code that was already there. bun, vitest, `node:test`, pytest and Rust `tests/*.rs`
  files run today. The receipt lists each finding beside its test
  (`closed_by_test`), so whoever reads it can judge whether the test is about that
  finding. When one review reported several findings under the same id, the file needs
  a case for each. A finding raised on uncommitted work can't be tested once
  that code is gone.
- **Its owner accepts the risk** in their own words, with a
  [ruled note](ship-policy.md#ruled-notes), or a
  [gate disposition](ship-policy.md#gate-dispositions) for a gate finding. When the
  base branch's ship policy lists `maintainers`, only they can.
- **A reviewer confirms a fix no test can show.** Every reader's brief lists the open ids.
  A reader answers with `EARLIER_CLOSED: <id> | untestable: <why> | <proof>`, in a
  review that is happening anyway; no reader is sent for it. Saving the reply records
  the answer with the reader, the commit it read and the reply's hash
  (`EARLIER_ANSWERED:`). An answer with no reason prints `EARLIER_NEEDS_TEST:` and
  closes nothing, and neither does one about the code the finding was raised on,
  because nothing was fixed.
- **A run shows it doesn't happen.** For a finding that was wrong, commit a test of the
  case it describes and run `gstack-review-log --not-a-bug '<id>' --test <file>`. It
  closes when the test passes on the code the finding was raised on and on `HEAD`, with
  no other change and no reviewer. A reader who answers `EARLIER_CLOSED: <id> | not a
  bug | <proof>` closes nothing alone. The receipt says `passes where it was raised`
  beside the finding, so a reader of it can see the test is about that case.
- **Someone who did not write the change rules that the harm can be undone**, after
  reading the finding in full: `gstack-approvals rule --can-be-undone --read-in-full`.
  The finding stays listed as a ruled note and no longer blocks. gstack cannot check
  who typed a ruling, so `--by` is their word.
- **It is left over, no worse**, with an owner and a date. See
  [below](#left-over-no-worse). It never reads as closed.
- **It is deferred on a file the PR does not touch**, which the PR diff proves.
  A critical finding (`CRITICAL` or `P0`) is never closed this way.

<a id="left-over-no-worse"></a>
**Left over, no worse.** A fix may ship with a serious problem it leaves behind when a
test shows the problem is no worse than on the base branch. Someone who neither wrote
the change nor owns the fix reads the run and records it on the commit that ships:

```bash
gstack-approvals rule --left-over --finding '<id>' --head HEAD \
  --reason '<what is left>' --words '<exact words>' --by '<who read the run>' \
  --owner '<who has the fix>' --due <YYYY-MM-DD> --test <file> \
  --release-note '<the sentence in the release notes that names the problem>' \
  --no-new-exposure --no-private-leak
```

- gstack fetches the base branch and runs `--test` there and at `HEAD`. Every case that
  passes on the base must still pass, and at least one must. Write the test to pass on
  the problem as it is today and fail if it grows, such as "at most two rows are dropped".
- `--release-note` must be in release notes this change adds (`changelog.d/`, a
  changelog or a release-notes file).
- `--by` may not be the owner of the fix or the author of a commit in the change. The
  owner may be the author. A `maintainers` list does not limit it.
- `--no-new-exposure` and `--no-private-leak` are the reader's word, saved with their
  name, that no new feature exposes more people to the problem and that nothing private is
  leaking now. gstack cannot check either. A `privacy`, `pii` or `secret` finding is
  always refused.

It counts for that commit, through that day. `gstack-review-plan`,
`gstack-ship-receipt verify` and the merge queue print `LEFT_OVER: <id> is still open`
with the owner and date, on any machine that can read the PR body. After another commit,
or once the day passes, they refuse again and name the owner.

<a id="one-ruling"></a>
**One ruling.** One `gstack-approvals rule` settles a finding for the plan, the receipt, `ready`,
`verify` and `land`. gstack records it under every id the finding is open by: the
other line number when lines above it moved between two reviews, and the
`finding-…` marker the pull request shows other machines. It takes the id a
refusal prints, or the reviewer's own, such as `p1/red-team#1`.

Two findings on one line with different categories can be two problems, so gstack
never joins them. Name each in one command:

```bash
gstack-approvals rule --finding '<id>' --finding '<other id>' --head <commit> ...
```

The command prints `STILL_OPEN:` with the findings the ruling leaves open, and
`RULING_NOT_MATCHED:` when an id names no open finding here. Both count a security
finding without naming it, because its id says where the problem is. A refusal for
a hold or a stop also names every open finding, so one question to the owner can
cover them all.

<a id="ruling-at-a-later-commit"></a>
**A ruling at a later commit.** A ruling always counts for the commit it names
(`--head`). After that:

- **One that names a test** (`Test: <file>` in its reason) counts while that test
  passes. gstack runs the file once for each new version of the code, when
  `gstack-review-plan`, `gstack-review-scope summary`, `gstack-ship-receipt write` or `carry`, or
  `gstack-ship-queue ready` next runs there. `verify` and `land` read the saved result
  and run nothing. The file runs as it was when the ruling was made, so editing the
  test does not stand in for the fix. `RULING_TEST_RERUN:` says it passed.
- **Any other** counts while the finding's files are unchanged, so an accepted risk does
  not cover new code in the same file.
- **`--can-be-undone`** keeps counting, and **`--left-over`** covers its own commit alone.

When a ruling stops counting the finding is open again, and `RULING_LAPSED:` or the
refusal says why. A test that cannot run says what is missing and what to do; it is
tried again next time, while a failure is kept for that version of the code. A green CI
job does not say which tests it ran, so it never stands in for this run.

A HIGH note that is open only because it names no category is answered by a later
row for the same id that names an ordinary one. A critical, or a finding that was
ever logged as blocking, is not.

A critical that the judge step confirmed keeps that severity whatever the log row
says. A row that records it as minor, or as a note, leaves it open in the review's
own files until one of the above closes it.

A critical or blocking HIGH that its author logged as `fixed` or `auto-fixed`, or whose
first row already says `verified_closed`, counts as open too, even when no review ever logged it as open, and closes the same
way. A `MEDIUM` or a note its author fixed needs nothing.

A `/review` or `/codex` run that failed and logged only a count, or no list, is one open
item named after that run (`review@<commit>-<id>`), also when its row says every one was
fixed. Logging that review again with at
least that many serious findings listed replaces it. A reply gstack could not accept,
because it read other code or says nothing readable, is on the list too
(`UNACCEPTED_ANSWER_OPEN:`): each blocking finding in it stays open like any other, and a
reply with none is an `unaccepted-answer:` item until that reviewer's next accepted reply.

Nothing else closes one: not a lower severity, a note, a reworded category, a new
run, a clean review that does not mention it, a changed line, a `Review-Finding:`
trailer, an `auto-fixed` row or a row that says `verified_closed`. `gstack-review-log`
refuses a `verified_closed` that nothing stands behind (`REVIEW_ANSWER_UNPROVEN`), and
`"disposition":"closed"`, which does not say how the finding was settled. An answer
that gives no reason a test can't show the fix counts only when gstack saved it before
2026-12-23T03:00Z, by the time gstack recorded itself, and for exactly the code it
covered. A fix that an older `/review` or `/codex` row only claims doesn't count at all.
A row's `ledger_id` can name the pass by its folder or by the id given to `--pass`;
when two passes could be meant and the finding's line does not tell them apart, it
answers neither.

The review log is a local file, so whoever can edit it can fake a line in it. gstack
does not guard against that.

A recorded test holds for the exact code it ran on. After any later commit that changes a
file, `gstack-review-plan`, `gstack-review-scope summary`, `gstack-ship-receipt write` or
`carry`, and `gstack-ship-queue ready` run it again by themselves
(`FINDING_PROOF_RERUN:`, or `FINDING_PROOF_FAILED:` and the finding is open again).

A reviewer's answer holds while the finding's file is unchanged. A later commit that touches
only other files, a version stamp, a plain docs edit or a clean base merge keeps
it; an edit to the file needs a new answer, unless the PR now ships only docs that
no reader has to review. A finding with no file needs its answer
at the commit being shipped, or one that differs only by those carried changes.

The same rule holds when the record moves. After a recorded branch rename the
earlier branch's log, rulings and gate dispositions still count. A finding raised
on uncommitted work never counts as already on the base branch. An earlier review
that left findings open and whose saved findings file is gone or edited is held as
`unreadable-review:<id>`, and a review log that exists and cannot be read as
`unreadable-review-log:<name>`: restore the file, or have the next review read the
current code and answer that id. Raising a finding again never lowers it from
critical and never drops its gate tag.

When the loop is otherwise done and an id is still open, `gstack-review-plan` prints
`NEXT: prove` and an `EARLIER_OPEN:` line with the command that closes each id. It sends
no reader.
When only gate findings are left, no reader can close them, so the plan prints
`NEXT: stop` and names `gstack-approvals gate`.

`gstack-ship-receipt write` still prints `TRAILER_CLEAR:` (`cleared_by_trailer`,
#4597) when a later clean full round read the commit whose `Review-Finding:`
trailer names a finding this run lists open, and `REVIEW_CLEAR:`
(`cleared_by_review`, GSKI-1 #4) when a commit changed that finding's own line and
a later whole-PR review read it clean. They record how a listed finding was fixed;
the finding still needs one of the closures above. A security finding's raw
`path:line:category` never appears in either, so no closure line puts its location
in the PR body.

<a id="one-grant-path"></a>
**A ruling at the cap needs no grant.** The Captain rules a blocker a note with
`gstack-approvals rule` ([ruled notes](ship-policy.md#ruled-notes)); a ruled
note closes it for receipt write, and nothing is closed that no reader read.
The grant path GST-3546 built (`round-grant --kind fix-check`, `review_loop_grant`
rows, `claim`) was removed in GST-3562 part 4.

<a id="transitions"></a>
### Transitions

`gstack-review-plan` (`lib/review-depth.ts` `nextStep`) owns this table, and
/gstack-ship asks it after every step:

| The step that just finished | Next |
|---|---|
| none | full pass 1 on the whole diff |
| a full pass with no edits | done |
| a full pass (`--last full`) with no fix flag, when the PR has its own unreviewed runtime commits since `--range-base` | stop: `review_required_no_readers` (exit 3), not done; see [troubleshooting](troubleshooting.md#review-required-no-readers) |
| a full pass that fixed a blocking finding, below the cap, on a diff below full depth with a fix range of at most 150 runtime lines | full pass on the range (never a scoped pass, GST-3562), with the Red Team and, when the range changes runtime lines, the native adversarial pass again and, on code or gate class, the outside voice (GST-4140) |
| a full pass that fixed a blocking finding, below the cap (full depth, a larger range, or a range or depth it could not read) | full pass on the range |
| a full pass whose fix touched a gate-class path | full pass on the range |
| a full pass that fixed only below-floor findings | full pass on the range (GST-3562 A plans no new fix-check) |
| a light pass 1 whose below-floor fixes change no runtime lines | done |
| a later round that fixed anything, blocking or below the floor | full pass on the range |
| a later round on a light diff whose below-floor fixes change no runtime lines | done: notes in the PR body |
| a fix after an evidence stop | stop: the lane's Captain rules it a note (one `gstack-approvals rule --finding edit:<path>` per changed path, deletions included, which finish then routes as `RULED_EDIT`: [ruled edits](ship-policy.md#ruled-edits)) or parks the branch |
| a full pass that leaves a blocking finding open (fixed or not) | stop: name it for the owner |
| a stop (any row above) on gate class before Step 11's outside voice ran | Step 11's outside voice, then ask again with `--adversarial-ran` |
| done (any row above) while an earlier blocking finding is open | prove: record a regression test for each id ([what closes a finding](#what-closes-a-finding)), then done |
| done (any row above) on gate class before Step 11's outside voice ran | Step 11's outside voice, then ask again with `--adversarial-ran`, which plans done (HARN-92) |

GST-3562 A retired the fix-check (`nextStep` plans none; its 3,932,160-case replay
against main's table is `test/fixtures/review-pins/replays/GST-3562-A.json`), and
GST-3562 part 4 removed the grants that still planned one.

`NEXT: voices` runs Step 11 as `done` does, from the last full pass's
manifest. Before a stop, /gstack-ship then asks the plan again with `--adversarial-ran` (a blocking
finding the voices queued counts as `--blocking-open`, never a new Step 9), and
the stop it names stands. Before done (the reason says `before the loop is done`, HARN-92),
Step 11 finishes as after `done`: queued fixes take a fix round.

<a id="scoped-pass"></a>
The **scoped pass is retired** (GST-3562 part 3, 2026-11-24): every round 2 is a
full round, planned through the normal pass manifest and recorded in it, so no
reader runs outside the pass record. The scoped pass's fix-check was a reader
`gstack-review-dispatch` left out of the manifest, so its reply never reached
verify or judge. Where `nextStep` planned a scoped pass (a blocking fix after a
pass 1 and a diff that both ran below full depth, with a fix range
`RANGE_BASE..HEAD` of at most `SCOPED_RANGE_LINES` (150) runtime lines, counted
as the depth counts them: `gstack-review-plan --range-base $PASS_HEAD` prints
`FIX_RANGE:`), it now plans a full pass on the range that keeps every reader the
scoped pass ran: a full-effort Red Team that excludes nothing, the native
adversarial pass again when the range changes runtime lines (even after Step 11
ran it), every force-included specialist, the outside voice when published
numbers changed (and, on code or gate class, whenever the range changes runtime
lines, GST-4140), and Step 11's voices that have not run yet. The driver's
`--diff-base RANGE_BASE` sets every reader's base except the targeted reader's
and, before Step 11 has run (no `--adversarial-ran`), the native adversarial's and
the outside voice's, which keep the merge base and read the whole PR. The range holds only
the PR's own change since `RANGE_BASE`: when a base merge lands inside it, what
the base brought is not counted, and neither is its gate class (GST-2229,
harness-evals #354). Nor is it read: `git diff RANGE_BASE` would hold every
commit that merge brought, so when the merge base is no longer an ancestor of
`RANGE_BASE` the dispatcher gives every reader the merge base instead and prints
`RANGE_BASE_MOVED:`, and `gstack-review-scope classify` keeps in the fix range
of each file that merge changed only the lines the PR's own diff also changed
(GST-4280). The range also has to start in reviewed code: when no pass on
this machine's record read the branch up to `RANGE_BASE`, every reader gets the
merge base and the dispatcher prints `RANGE_BASE_UNREAD:`. A full pass 1, a fix that touched a gate-class path, a larger
range, or a range, classifier or depth it cannot read gets the plain full pass 2.
An old `review` row with `"scope":"scoped"` still counts toward the cap. The
no-loss replay against main's table is
`test/fixtures/review-pins/replays/GST-3562-part-3.json`.

The same floor and the same `NO FINDINGS` rule apply to `/review` on its own;
its re-review loop keeps its three-cycle fix cap (`CYCLES`), and a pass that
applies no edits is its exit too.

<a id="citation-correction"></a>
### Citation correction after a factual read

One narrow exception to the fixed-blocker rows above applies to a numeric
guide for people. A completed, verified Step 11 outside-only manifest found
one missing or broken citation that blocks the guide, identified by
`file:line:` in the finding. There is no Step 9 row.
That review spent one round, not zero. Preserve its manifest, ledger,
judgment, finding and review log. Never backfill a Step 9 row.

The sole correction commit must name the finding with the existing
`Review-Finding: <pass-directory>/<finding-id> reader=outside-voice` trailer.
It may only link the same text on that line to one new Markdown note.
The note may supply supporting values but must not change the guide's
claims. Its source must be independently verifiable.

The verifier currently supports one representation: a relative link to
a Markdown source already present at the merge base. The note contains
a heading (`# Evidence`, `# Source record` or `# Build evidence`, optionally
followed by a space and an ISO date present in the source), a blank line,
`[Source](record.md)`, a blank line and a contiguous verbatim excerpt from
that document, each line prefixed with `> `. A digest in the note is not proof.
An equal count of numbers proves nothing. If the source is unavailable,
the guide changed substantively, the excerpts differ, another finding is
open, or the review requires any other coverage, stop. Do not rewrite the
evidence to qualify. The ordinary requirements still apply.

Pass the original `--citation-ledger <file>` to `gstack-review-plan` with
`--last full --pass 0 --pass1-depth light --fixed-blocking --adversarial-ran
--range-base <original-head>` and the actual prior-round flags. Only
`CITATION_REVIEW: spent=1 final=2` selects the exception. Run the normal
Step 11 voices program once on that plan, `pass: "p2-voices"`, in the
`p2-voices` directory beside the original pass. No diff override. Resume an
unsent factual brief in place, without replacing its recorded render.
Once sent, wait for its result; never cancel and resend it through stage
resume. The final factual read covers the entire PR and correction. Check every claim,
measurement and unit in both documents against its source in context.
Verify what each date denotes: a capture date alone does not establish
when the build ran or the measurements were taken. Collect, judge, verify and log the
actual `adversarial-review` result. A clean verdict alone never closes the
finding: the factual reviewer must also explicitly confirm the original
finding ID, new commit and payload digest as requested in the brief. The log row
carries that confirmation as the finding's `verified_closed` entry, like
[any other answer by id](#what-closes-a-finding).

Run `gstack-review-scope summary` from the original start time with both
`--ledger` files. It keeps `passes=0`, `rounds=2` and the open finding
for `gstack-ship-receipt write` to verify. Supply the summary as
`--review-loop`, the final `--ledger` and the verified `--outside-voice`
record alongside all normal gates. Any missing proof, unavailable reviewer,
changed head or unresolved blocker stops the workflow. No third review.

<a id="no-stop"></a>
### No-stop defaults (K1)

Three routine stops don't wait for a Captain (the retired `scoped-fix-check` row below is refused). /gstack-ship and /autoplan record each one
as `{class, reason, evidence}` in the receipt's `no_stop` field and keep going.
`gstack-no-stop record` (`lib/no-stop.ts`) checks each case before it records it.
When a case doesn't qualify, it prints `NO_STOP: refused` and exits 3, and that
stop goes to the owner as before. Every other stop still stops.

| Class | Qualifies when | What happens next |
|---|---|---|
| `scoped-fix-check` | Removed with fix-check grants (GST-3562 part 4). | `record` refuses it (exit 3): a convergence stop goes to the lane's Captain, who ships it with notes or parks it. |
| `test-timeout-fix` | Every changed line is in a test file and only raises a timeout value: the value of a timeout key (`timeout: 5_000`, `setDefaultTimeout(5_000)`, `--timeout=5000`) or bun's and jest's trailing per-test argument, only on the line that opens the test call itself (`test('…', () => {…}, 30_000);`, likewise `it(` and `describe(`). A multi-line test's closing `}, 30_000);` does not qualify and stops for the owner. A line with `expect`, `assert` or a comparison never qualifies. | In an interactive session (logger-stamped `actor: "interactive"`), the gate scan's string-tagged relaxation finding takes the printed `GATE_DISPOSITION: kept` with its non-empty reason instead of `open`; unattended/spawned/headless and derived (`--findings`) sessions log `open` and require a verified `gstack-approvals gate` disposition (bare `kept` or boolean `gate: true` never clears a protected gate). |
| `pregate-flake-rerun` | One rerun of a failed pregate case at the same tree (CREW rule 16). One per branch. | Green counts as flaky. Red again is a real failure. |
| `autoplan-regate` | An edit to the plan file made after the owner's answer, or after the revise that took their changes, while the reviewed plan itself is unchanged. The edit only adds lines, all inside the plan's `## ELI5` section (an added `## ELI5` heading opens one), and no added line holds a number or a word for spend, cost, budget, price, cap, credits, limit, max, arm, model, judge, verdict, threshold, bar, trial, sample, stop rule, paid or eval. A removed or reworded line, or a line added anywhere else, goes to the owner. The carry exports the reviewed plan, so the added explanation is never built. | `gstack-autoplan` carries the owner's words (`reason=no-stop autoplan-regate: …`) and writes `<run>/no-stop.json`. `gstack-no-stop import` adds it to the branch's ledger. |

The ledger is one JSON array per branch under the checkout's git directory
(`NO_STOP_FILE:`). /gstack-ship's receipt write passes it as `--no-stop @<file>`.

<a id="review-depth"></a>
## Review depth by diff class

`gstack-review-plan --base <base>` classifies the diff, picks a **depth** and prints
the reviewers the next step dispatches: `REVIEW_CLASS:`, `REVIEW_DEPTH: <d>
runtime_lines=<n> rules=<hash> reasons=<…> codes=<…>`, `GATE_SCAN: tagged=<n>|unavailable
head=<sha>`, `REVIEW_BASE: <ref> <sha12>` (the base the diff was taken against: a bare
`--base main` reads `origin/main` when it shares history with HEAD, and a local `main` that lags
it is named on stderr), one `DEPTH_ERROR:` per input that failed closed, one `DISPATCH:` per reviewer
with its effort and a shell-quoted `DIFF_CMD:` (plus `DIFF_EXCLUDE: <name> none` when it
reads everything), one `SKIP:` per reviewer left out, and `--json` with the same fields (the
base as `base`).
A plan that fails closed to full exits 0; a diff git cannot list exits 1.

### Who reads (R65, the base policy's `review` key)

The depth says how much review a diff needs; the base branch's `.gstack/ship-policy.json`
`review` key says who does it (`review.panel`, default `all`: today's panel on every class). `gstack-review-plan`
prints `REVIEW_MODE: <lean|panel|platform> panel=<p> reader_model=<m> platform=<on|off>`
and, under `review.platform on`, `PLATFORM_REVIEW: <id> reviewer=capy-ai[bot] head=<sha>`
or `PLATFORM_REVIEW: none (<reason>)`.

Under the opt-in `review.panel risk` (and `review.platform on` under any panel):

| Diff | Pass 1 | After fixes (each round on the fixed range) |
|---|---|---|
| Risk class: gate class, an R51 class (money, auth, secret, security, data), `eval` (scorer, judge and grader paths) or `policy` (`review.risk_paths`) | The full-depth plan as printed: the batched specialist, Red Team, native adversarial, outside voice and the targeted reader | Any fix re-runs the printed plan on the fixed range (GST-3562 A), for as many rounds as the fixes need |
| Non-risk code | One native adversarial reader (`DISPATCH: adversarial-native single`) at the lane's reasoning, on `review.reader_model` (`lane` by default); on zero-risk light code (`brief=light-reliability`: `REVIEW_CLASS: code`, `depth=light`, step depth `light`, zero risk signals or classifier errors, no forced Security, no targeted classes) it uses the light reliability prompt and carries `testing-reliability.md` plus `reliability.md` (and scope checklists, without Security or Red Team); otherwise it carries the full code checklists, the Red Team checklist, and the targeted brief when a targeted class hits | A fixed blocker, a gate-class edit or a below-floor fix that changes runtime lines gets the one reader's full pass on the range as round 2, adding the outside voice when the fix changed a published number (GST-3562 A); below-floor fixes with no runtime lines ship as notes |
| Docs | The core read; the outside voice only when the diff publishes numbers | A full pass on the range after a fixed blocker, with the Red Team reader at full effort on the whole fix range, the reader main's fix-check was (GST-3562 A) |
| Tests, or code with no runtime lines (only registered outputs) | Same zero-runtime specialist dispatch as [batched checklists](#batched-checklists) (Testing for tests, leaving docs and registered outputs out of its diff; for zero-runtime code, `testing-reliability.md` plus scope checklists under `brief=light-reliability` on zero-risk diffs with no Security or `reliability.md`, Testing and Security plus scope checklists when a targeted class hits without forced specialists, or each forced specialist on its own at `medium`); the outside voice only when the diff publishes numbers | A full pass on the range after a fixed blocker: the batched reader plus the Red Team reader at full effort on the whole fix range (GST-3562 A) |
| Docs or tests with no numeric, results or prereg claims, under `review.platform on`, with capy-ai[bot]'s review on the PR at HEAD | No reader: `NEXT: platform` and a planned `SKIP:` for every reader, the core read included; first review only (GST-3562 A) | The class's row above: a later round never takes the platform skip |

`review.panel all`, the default, keeps today's panel and loop on every class. `risk` is
opt-in because its one-reader shape has not passed its no-loss replay: build C's replay
scored it FIX-METHOD (its readers saw the diff without the repository). `review.panel off` gives
risk class one merged reader too (`DISPATCH: adversarial-native merged`: the native
adversarial brief, the gate-class checklists, the Red Team checklist and the targeted
brief, whose ledger record is the receipt's `review_targeted`). The risk classes come
from paths and changed lines, never from a recorded `review_depth` (FOUN-64). Two
content rules: data and config files (JSON, YAML, TOML, CSV and the like) and analysis
scripts under `docs/`, `results/`, `benchmarks/`, `analysis/` or `notebooks/` are
judged by their path, so a `lease_usd` value or an `os.path.join(sys.argv[1], …)` in a
stats script names no class (HARN-1, harness-evals#231), and binary data such as
`*.sqlite` is data wherever it sits, unless the file has the exec bit or starts with
`#!`: an executable stays code whatever its name or directory (`scripts/logs/prune`,
a runnable `*.out`); a docs line that can print a credential (an
`Authorization:` header, a bearer or key-shaped value, an environment key set to a value,
a get or show command for auth config such as `mcp get`) is security (gbrain#8417); code
that reserves, binds, leases or settles spend against a ledger, budget or cap (`bindCheck(ledger, …)`,
`reserveSpend`, `bindCap`) is money (GST-1129, gstack-evals#170). When the matchers miss a class the
lane knows the diff has, `gstack-review-plan --declare-risk <classes>` adds it: a declaration joins the
detected classes, only raises the depth, and prints `RISK_DECLARED: classes=<declared> detected=<found>`.
The outside voice reads its diff from a file the brief names with its sha256; past
2,000,000 bytes it reads a path-scoped slice whose brief lists the files left out.

**Classes** are unchanged. A mixed diff takes its most restrictive class: **docs**
(markdown no agent or gate reads), **tests** (test files and fixtures), **code**
(everything else, including every `SKILL.md` and template, markdown in a skill
directory, `*/sections/**`, `scripts/resolvers/**`, rule docs, checklists, bins and the
harness pins under `scripts/harness-pins/`, whose paths repeat a `test/` segment) and
**gate** (code plus auth or migration scope, a hunk the gate scan tags, a deleted code
or test path, CI workflows, credential, state-root and the paths below).

**Runtime lines** are the changed lines of code-class paths, minus outputs the base
commit's `.gstack/generated.json` registers. Docs, tests and release metadata are never
runtime; a `.tmpl` edit plus its regenerated `SKILL.md` counts the template once.

**Data files no code names are docs.** A changed or deleted JSON, JSONL, NDJSON, CSV,
TSV or raster image (PNG, JPEG, GIF, WebP, BMP, ICO, AVIF) counts as docs when no
non-docs file names its basename at the head, at the merge base or, for live /gstack-ship, in
the working tree with untracked files; a data file named only by another data file
follows that file, four files deep. Precedence: agent prose (`.gstack/**`), a test or
fixture path, a gate path, a config file (`.github/**`, anything under a `config/`
directory, dotfiles, `*.config.*`, `package.json`, lockfiles, `tsconfig*.json`,
`manifest.json`, the other tool manifests `lib/review-depth.ts` lists, and the harness
pins under `scripts/harness-pins/`, which code reads by path and never names) and a named
consumer each keep the path code, and YAML and TOML are always code. An SVG counts
as data only when its whole text at the head is a drawing (GST-911): SVG drawing
elements and RDF metadata, CSS made of declarations only (no `@` rule and no
function but a same-file `url(#id)`, which closes `@import`, `image-set()`,
`image()`, `element()` and every other CSS load), no backslash escape, every
`href` a same-file `#` reference or an inline raster image, no event handler and no
entity declaration, and no DOCTYPE but a bare `<!DOCTYPE svg>` or W3C's own SVG DTD, read after character references are decoded. A `<style>` element's text is read as written. Any `&` in it keeps the SVG code, its comments are read as CSS, an opening tag it cannot read as quoted `name="value"` pairs keeps the SVG code, and only ASCII whitespace may come before the `>` of either tag, so no character-reference `</style>`, comment that only an HTML parser ends early, quoted `>` or Unicode space can hide CSS. A non-ASCII character in an element or attribute name, such as a `gé:` prefix, keeps the SVG code too (GST-940); anything else, a
script or `foreignObject` included, keeps it code. More than
2,000 data paths keep every one code (`GSTACK_REVIEW_CONSUMER_SCAN_CAP` raises the count, a whole
number; an empty, zero, negative or non-numeric value keeps 2,000), and the plan then prints a
`CONSUMER_SCAN: skipped:` line naming both ways out: raise the cap or move the data into its own PR.
The cap is read from the environment, not recorded in the receipt, so a raised cap must also be set
wherever depth is recomputed (`gstack-ship-receipt carry` and the merge queue); without it they read
2,000, find a deeper depth than the receipt's and refuse it (`RECEIPT_CARRY_REFUSED`).
The cap counts files before `review_exclude_paths` applies, because the exclusion's own name scan reads
the depth this scan decides, and it changes only depth: excluded files still stay out of the readers' diffs; a `git grep` failure is `consumer_scan_failed`
and fails the depth closed. The scan first lists the files that contain a candidate's
extension and then searches only those, docs files left out, so a large data tree
costs one cheap pass. That extension pass runs once per scan at each commit and in the working
tree; the files it keeps go into a scratch index, `git grep -l` lists the ones that hold a
name, and the scan picks each such file's matches itself the way `git grep -o` does
(earliest start, longest name there, then on from its end), so its results are
byte-identical to the -o grep. git's own -o retries every name after each match and took
220 s on one 16 MB trials file with 80 names (HARN-98, harness-evals #551); on that PR's
304,000-file tree the whole scan now takes about 40 s on a 4-core machine, where it used to
run past its deadline. Each scan gets one 120-second deadline, set in milliseconds with
`GSTACK_CONSUMER_SCAN_TIMEOUT_MS`; a scan that runs past it, or whose matches pass
256 MB, is also `consumer_scan_failed`, and its detail says what stopped it and names
the deadline. One scan fits a minute inside the 180 seconds /gstack-ship gives
`gstack-review-plan`; a plan that also scans a fix range runs two scans, and if they
pass that limit the plan, run by itself or under `gstack-review-dispatch pass` or `render`, stops with
[`REVIEW_PLAN_STOPPED`](../crew/docs/troubleshooting.md#review-plan-stopped) before any reader
runs (`GSTACK_REVIEW_PLAN_TIMEOUT_MS` sets the limit in milliseconds). Only `classifyDiff` applies the rule (`lib/review-collect.ts`
finds the consumers, `gstack-ship-preflight`'s `RUNTIME_LINES` reads the same
function); every path-only caller (the receipt's gate-scan decision, the Step 16
post-review route, /autoplan's docs-only scope) keeps data files code. A numeric claim
in a data file still schedules the outside voice.

<a id="data-rows"></a>
**Data rows are never runtime lines.** A JSONL, NDJSON, CSV or TSV file that code
names keeps its class (code), so its readers still read it, but its lines never count
as runtime lines, and neither do a JSON file's under a docs, wiki, results or reports
directory or a [preregistration](#preregistrations) path: a results PR's trial rows
are not code (harness-evals#432 counted 17,773 runtime lines at its head, 147 of them
code). A JSON file code names anywhere else keeps counting, because it can be config
a guard reads (harness-evals' `scripts/public-safety/allow.json`), and so do config
files (the list above), agent prose, gate paths, executables and binary files.

<a id="preregistrations"></a>
**Preregistrations are write-ups (R114).** A preregistration that adds no scoring
or guard code gets the write-up review: one reviewer, one round. Detection is by
path, because that is how gstack-evals and harness-evals lay preregistrations out
(`wiki/plans/<date>-<code>-<slug>-prereg/README.md` with its `.txt`, `.tsv` and
`.json` beside it, `docs/benchmarks/<id>/prereg-harbor.json`, `lanes/<lane>/prereg.md`)
and their front matter has no preregistration marker (`kind: plan` also covers
non-preregistration plans). `PREREG_PATH` matches a directory or file name with a
`prereg` or `preregistration` segment (`-prereg/`, `prereg2.md`, `-prereg-addendum-2/`);
a data file under it counts as docs even when code names it, so a diff of a
preregistration's markdown, text and data plans as docs. Anything else keeps its
current depth: code inside or beside the preregistration (a scorer, judge, grader or
rubric is the eval risk class and plans full; a `draw.py` or `power.py` stays code at
light), a gate path or guard edit (gate class), and data a preregistration names
outside its own path. The exemption sits on top of the existing catches: the gate
scan still reads the preregistration's data (a tagged hunk or a missing scan is gate
class) and so do the risk classes, as they read any data file code names (a secret
in it is full).
An amendment directory named without `prereg` (gstack-evals' `-pre-run-change-<n>/`)
keeps its current depth; name it `-prereg-amendment-<n>` to get the write-up review.
R81 is unchanged: a preregistration still runs full CI.

| Depth | When | Pass 1 dispatches |
|---|---|---|
| **light**, runtime 0 | docs, tests, eval write-ups, [preregistrations](#preregistrations) with only their plain data, or only registered outputs | docs: no reader, or the outside voice when they publish numbers. Tests and registered outputs: the Red Team and the outside voice |
| **light**, runtime above 0 | code with no risk class, at any size (R51: size never raises the depth) | the Red Team and the outside voice |
| **standard** | `--depth-floor standard`, or a light diff raised by a fixed blocker or a CRITICAL | the Red Team and the outside voice |
| **full** | gate class, a [risk class](#risk-classes), or any classifier error | the Red Team and the outside voice, on docs too |

<a id="risk-classes"></a>
**Risk classes (R51).** `lib/review-risk.ts` reads a code diff's paths and its
added and deleted lines; any class makes the depth full (`risk:<class>` in
`reasons=`, `review_depth.risk` in the receipt). money, auth and secret are the
[targeted pass](#targeted-pass-on-money-gate-auth-and-secret-code)'s matchers.
**money** also reads metering and charge words in a path or on a line (meter,
metering, metered, charge, charged, billable, billed, credits) and three
pairs: usage beside a token or cost word, proxy beside billing, and a client
beside a cost or charge word, so a CLI's usage text and a plain proxy stay out
(GST-850, from gbrain-evals #289, whose metering proxy and billing clients read
`required=none`). **security** is a trust-boundary, auth/crypto, or network/server/daemon path or line (authoritative pattern lists live in [`lib/review-risk.ts`](../lib/review-risk.ts): `SECURITY_PATH_TOKENS`, `AUTH_SECURITY_FALLBACK_TOKENS`, `AUTH_PATH_PREFIXES`, `SECURITY_LINE`, `SECURITY_JOINED`, `TOKEN_SECRET_LINE`, `SVG_ACTIVE`, and `matchRisk`).
By path, `SECURITY_PATH_TOKENS` matches trust-boundary, redaction/sanitization, auth/crypto, and server/daemon path tokens; when `scopeAuth` (`SCOPE_AUTH`) is false, the path fallback matches only the exact tokens `auth`, `permission`, and `permissions` (`AUTH_SECURITY_FALLBACK_TOKENS`) or tokens starting with `authenticat` or `authoriz` (`AUTH_PATH_PREFIXES`, never authorship words such as `author` or `authors`).
By changed line, `SECURITY_LINE` and `SECURITY_JOINED` match coarse, receiver- or call-scoped patterns (see [`lib/review-risk.ts`](../lib/review-risk.ts) for exact regexes rather than assuming bare names or stdlib imports match) across:
redaction calls and imports of redaction or outside-voice modules, `SECRET`/`CREDENTIAL` regex constants (GST-1177), and raw HTML sinks;
subprocess and shell execution (specific shell/spawn/exec APIs rather than arbitrary `os.exec*`/`os.spawn*` wildcards);
HTTP/server/socket imports, listeners, server/socket constructors (such as module-qualified `createServer` calls rather than bare names), route handlers, socket constants, and response header/cookie/redirect setters;
auth, session, permission, and POSIX privilege checks;
cryptographic imports, specific crypto/hash/HMAC sub-APIs (rather than bare Python `cryptography`, `hashlib`, or `hmac` imports), and named cipher/signature algorithms;
SQL client calls (parenthesized call forms and `sql.raw`/`sql.unsafe` or `sql` tagged-template helpers, not tagged-template calls on client methods unless their SQL text matches the DML/DDL rule), driver imports/connects, and SQL DML/DDL statements;
deserialization APIs (load/unpickle calls rather than bare `marshal` imports) and dynamic code evaluation;
outbound HTTP clients (with no exemption for a literal URL), dynamic `new URL(...)`, redirect toggles, proxy settings, and host allow/denylists;
and archive extraction, filesystem-boundary and file-serving calls (specific module-qualified or framework API calls rather than bare names), path-traversal checks, and recursive deletes (`rm -rf` / recursive `rm`/`rmSync`).
On non-manifest changed lines when not already `secret`, `matchRisk` also flags credential or auth-header lines (`TOKEN_SECRET_LINE`) and non-`LOW` secret-shaped content detected by `scan` in [`lib/redact-engine.ts`](../lib/redact-engine.ts) (applied per file up to 262,144 joined characters of changed lines). A changed SVG
line that can run code (a script or `foreignObject` element, an event handler, a
`javascript:` URL) is security too (GST-911). The GST-850
rules are coarse on purpose and parse no import clause or call arguments;
`test/review-risk-linear.test.ts` holds each of them under 100 ms on
200,000-character hostile lines, its anchor followed by a long run of the
characters it repeats included. `test/review-risk-redos.test.ts` (GST-898) holds every risk pattern, R51's `rm` and `rmSync` rules included, under 100 ms on 100,000-character hostile lines. An `rmSync(` or `rm(` call (`fs.rm`, `fs.promises.rm` or an imported `rm`) counts as security when `recursive: true` follows within 500 characters, whatever the arguments hold (a `path.join(...)` first argument or a `)` in a comment included) and also when a formatter split a new call across lines, which is read over the file's changed lines joined (GST-942; an edit to one line of an existing split call is read on its own); a call with more than 500 characters before the first `)` after it counts on its own. **data** is user data: a path naming pii, gdpr, ccpa, privacy,
personal, account, customer, cookie, persistence, storage or database, or a line
that drops a table or column, deletes rows or bulk-deletes records. On `.swift`
paths outside XCTest targets (a `Tests/` or `*Tests/` directory, or a
`*Tests.swift` file), a privacy permission request (speech, microphone,
HealthKit, calendars, location, camera, photos) is security, and a HealthKit,
EventKit or Contacts read, an on-device file write or delete, a file protection
class, an app group container, backup exclusion or a declared retention period is
data; UserDefaults settings, SwiftUI views and file reads are neither, and a call
split across lines is read over the file's changed lines joined (GST-3052). Auth scope,
migrations and deleted code paths were already gate class. `RISK_RULES` hashes
the patterns and `DEPTH_RULES` includes it.

**UI text** stays code (light unless a risk class applies). A docs path for UI
copy and locale values was built as an allowlist in GST-850 and dropped for
review cost: its first review round found a new bypass class in each version,
the same pattern as three rounds of R51. Chart SVGs use the drawing allowlist
above, which reads the whole file rather than changed lines. When a diff
publishes numbers, the batched specialist's diff keeps the write-up's text files
instead of leaving docs out.

<a id="batched-checklists"></a>
**Batched checklists (the lean ensemble, GSTA-167 part 2).** On zero-risk light
code (`brief=light-reliability`: `REVIEW_CLASS: code`, `depth=light`, step depth
`light`, zero risk signals or classifier errors, no forced Security, no targeted
classes), the batched specialist reads `testing-reliability.md` (plus
`reliability.md` only when runtime is above 0, omitting Security and the Red Team
prompt), plus State-machines, Data-migration, API-contract and Design when scope
asks. On every other batched code or gate diff (standard, full, gate, risk-class,
targeted, or positive-runtime light with forced Security), it reads Testing and
Security plus those scope-selected checklists (and any forced specialist joins
at runtime above 0, standard, or full). At `light`, runtime 0 (docs, tests, or
registered-output-only code), forcing any specialist (`--force`) dispatches each
forced specialist individually at `medium` instead of the batched reader (keeping
`brief=light-reliability` on zero-risk non-Security code specialists, and
dropping it when Security is forced or a targeted class hits). Maintainability,
Performance and Simplification are read only when forced (`SKIP:` names them). The Red Team reads the batched
reader's merged findings. A free re-score of saved C and D findings lost 0 of
the 29 blockers (handoffs/GSTA-167/lean-ensemble-rescore.md); the live round 5
replay passed (L∘G1 found 24 of 29 blockers against the control's 21,
handoffs/GSTA-167/noloss5-results.md).

A new CRITICAL or an open blocker raises a light diff to standard for the next step
(`step=standard`), and the Red Team runs. A blocker that is already fixed does not:
the next pass on a light diff stays light, reads only the fix, and asks about the
finding by its id. A small diff is not a raised one either. A fix-check is the same
at every depth.

**Fail closed.** Each of these makes the depth full and is listed in `errors[]` with
the input it could not read, a sanitized cause and the repair: a `gstack-diff-scope`
error, a gate scan that is unavailable, a base registry that cannot be read or is
invalid (`REGEN_REGISTRY_INVALID` or `REGEN_CONTAINMENT` in `codes=`), a numstat git
could not produce, and a binary code-class path (it is never counted as 0 lines).

**The registry rule.** Only the base commit's registry counts (the merge base's
`origin/<base>` commit for live /gstack-ship and the current base ref's commit for the queue: `origin/<base>` in `ready`, `<remote>/<base>` in `train build`), and only
entries with a `command`, which pregate's regen check proves for that tree. An entry
added on the branch never excludes anything; `command: null` entries, vendored code
and lockfiles stay runtime. To adopt it, commit an entry like this on the base branch:

```json
{
  "$schema": "https://github.com/garrytan/gstack/docs/pregate.md#generated-v1",
  "entries": [
    { "id": "skill-docs", "command": "bun run gen:skill-docs --host all", "outputs": ["*/SKILL.md", "*/sections/*.md"], "inputs": ["*/SKILL.md.tmpl", "*/sections/*.tmpl"] }
  ]
}
```

**Gate paths for the machinery itself.** An edit to `lib/review-depth.ts`,
`lib/review-collect.ts`, `bin/gstack-review-plan`, `lib/review-scope.ts`,
`lib/review-targeted.ts`, `lib/review-risk.ts`, `lib/review-exclude.ts` (which files reviewers never see),
`lib/default-base.ts` (the base every diff is cut from), `review/specialists/targeted.md`, `lib/ship-queue*.ts` and `crew/lib/ship-queue*.ts`, `lib/regen.ts`, `.gstack/generated.json`,
`ship/sections/review-army.md.tmpl`, `ship/sections/adversarial.md.tmpl` or
`scripts/resolvers/review-army.ts` is gate class: changing how much review runs gets
the most review. `rules=` (`DEPTH_RULES`) hashes the deciding constants and patterns,
not file bytes, so a comment edit keeps it.

**`--depth-floor standard|full`** (a /gstack-ship prompt flag, passed to every plan run)
raises the depth and never lowers it.

**Numbers keep the outside voice.** At light depth the outside voice runs only when
the diff publishes numeric claims: `gstack-review-plan` scans the added lines of
prose and data files for percentages, money, multipliers, durations, token or credit
counts and score, rate or speed claims (`NUMBERS: yes`). The claims' fingerprint
(`fingerprint=`) is passed back as `--reviewed-numbers`; when a later fix changes a
claim, only the outside voice reruns, on the numbers. It always reads the whole diff.

**The adversarial and outside voices run in Step 11** (on the final tree), as the
last full-pass plan lists them; after they ran, decision 2 passes `--adversarial-ran`.
What a later full pass lists then depends on the class (GST-4140), so a code or gate
PR never ships with no second-model read of the code its fixes changed:

- **Code or gate class at standard or full depth, pass 2 and later:** the outside
  voice is listed again, because the fixes changed code it has not read. The native
  adversarial is not, unless the pass reads the readers of a small fix range
  (`rangeReaders`, a range with runtime lines). A fix range with no runtime lines
  keeps the earlier outside read (`SKIP: outside-voice (run once per invocation: the
  fix range changes no runtime lines)`), and changed published numbers still add it.
- **Docs or tests class, and light depth:** unchanged. The voices are not listed
  again after a fix, a fixed blocker included (`run once per invocation`); the outside voice reruns only when a published
  number changes.

Later full passes rerun the specialists on the range only. Step 11.5 binds a planned
skip through the Step 9 record's `CURRENT` freshness instead of a native record.
An outside voice from the lane's own model family is never outside coverage:
`gstack-review-dispatch collect` refuses it and records the family of every
outside read, and on a clean ledger `verify` prints `OUTSIDE_VOICE_RECORD:` for the receipt
([ship-policy.md](ship-policy.md#the-ship-receipt)).

**Effort.** The core checklist, the Red Team, the native adversarial pass and
fix-checks run at `full` effort (the lane's reasoning); specialists run at
`medium` (GSTA-167 part 3: the no-loss controls ran them there), including a
zero-runtime light batched reader (tests or registered-output-only code), except
positive-runtime light code's batched specialist (`runtime > 0`), which carries
`reliability.md` on zero-risk light code (`brief=light-reliability`, or the Red
Team prompt otherwise; [`lib/review-depth.ts`](../lib/review-depth.ts)) and stays
`full`. The
outside voice and the native adversarial pass carry the floor sentence and end
each finding with `Severity:` and `Blocks: yes|no`; a finding is CRITICAL when
its label rule says so (native FIXABLE, except as the collect step below
relaxes it on a runtime-only code or docs plan; outside Critical or High) or it says
`Blocks: yes`, and `Blocks: no` never lowers one (`gstack-review-dispatch collect`). Work that cannot block (the Step 7 coverage audit, the Step 8
plan-completion audit, the Step 14.5 docs audit, decision-trail reviewers,
watchers) runs at `light`: the same model at a lower reasoning effort, never a
cheaper model family. The outside voice keeps its own provider and effort
(`codex_effort`). A host that cannot set a subagent's effort runs it at its
default. `gstack-config set review_effort_tiers off` (or `--no-tiers`) runs
the specialists, audits and watchers at the host default too
([model-policy.md](model-policy.md#reasoning-effort)).

### Behavior changes

- Pass 2 after a blocking fix on a diff below full depth, with a fix range of at
  most 150 runtime lines, was a [scoped pass](#scoped-pass): a fix-check and the Red
  Team on the range, plus the native adversarial pass (on the range once Step 11 has
  run, otherwise on the whole branch), instead of the specialist army. GST-3562
  part 3 retired it: that pass 2 is now a full pass on the range.
- A tests-only diff (runtime 0) dispatches one batched reader on the Testing
  checklist, beside the core checklist and the gate scan (GST-2547). Before, it
  dispatched nothing, so the only review was the author's own core read; R51 gives
  tests one reviewer. Only a docs diff plans no reader on pass 1.
- Every depth dispatches one batched specialist instead of one reader per
  checklist; Maintainability, Performance and Simplification run only when forced.
- Light no longer runs a separate Red Team: on positive-runtime (`runtime > 0`)
  zero-risk light code (`brief=light-reliability`: no risk class, no classifier
  errors, step depth `light`, no forced Security, no targeted classes), the
  batched specialist reads `testing-reliability.md` plus `reliability.md`
  without Security or the Red Team prompt, and the native adversarial and
  outside-voice passes use the light reliability prompts; otherwise
  positive-runtime light's batched specialist carries the Red Team prompt. At
  runtime 0 light runs no Red Team, `reliability.md`, or adversarial pass (and
  its batched specialist runs at `medium`).
- Standard reads thresholds on runtime lines, not the whole diff, so a test-heavy
  diff with few runtime lines dispatches fewer specialists.
- R51: size never raises the depth; non-risky code is light at any size, and a risk
  class makes it full. Rounds continue until the diff is clean or an
  [evidence stop](#review-cap-mode-switches) fires, whatever the count; a light pass whose below-floor fixes change
  no runtime lines is done.
- A JSON, CSV, TSV or raster data file no code names is docs, not runtime (GSTA-167
  part 4a). A binary image no code names is no longer a `binary_code_path` error
  that forces full depth; one that code names still is.

## Targeted pass on money, gate, auth and secret code

Some code is costly to get wrong: code that spends money, code that decides
whether a check passes, code that decides who gets in, and code that handles
secrets. When a diff touches one of these, `gstack-review-plan` dispatches one
more reader, `targeted`, at every depth, light included. It reads the whole
diff, fixtures and tests included, with the blocks of
`review/specialists/targeted.md` for the classes that hit, and it runs in the pass's `specialists` stage alongside specialist readers on the merge base (and in Step
11's `voices` stage on `NEXT: targeted` or `NEXT: voices`, GST-257).

`lib/review-targeted.ts` decides the classes from added and deleted lines, so
removing a cap, a check or a redaction counts. Docs and tests paths never count,
and matching is token-bounded: `costume` never reads as cost.

| Class | Signal |
|---|---|
| money | a non-prose code path naming cost, spend, budget, billing, price, fee, invoice, metering/charge/credits, or a bare `ledger` (a segment where a non-billing review, round, branch, size, flaky, harness or decision qualifier immediately precedes `ledger` with no direct money token does not match by path, GST-6852); or a changed non-prose code line with an identifier ending in `_usd` or `Usd`, unless every such name on the line is a reported cost (made only of words like cost, total, per, trial, mean or sum) and the line has no cap, limit, budget, spend, price, fee, charge, refund, amount, reservation or estimate word (`MONEY_USD_WORDS` in `lib/review-risk.ts`), no `<` or `>` comparison and no number set on it (GST-962); any `spend_cap` spelling; a spend-binding pair (`reserve`/`bind`/`lease`/`settle` beside a spend word or `ledger`, `cap` beside `spend`/`usd`/`budget`/`cost`, or `cap` beside `ledger` outside non-billing review/round/size ledger files or qualified ledger mentions); or a call to a paid provider `lib/pricing.ts` prices. The text of a message or a pattern, and a line that only lists quoted names, name no money (`withoutMessages`); a `spend_cap` spelling, a paid-provider call, SQL and `${...}` code inside one still do. Non-executable policy/reference Markdown/text prose files (`PROSE_PATH`: `.md`, `.md.tmpl`, `.txt`, etc.; never code/script `.tmpl` files or files executable at either `mergeBase` or `HEAD`/worktree) never trigger `money`; on executable agent skill/prompt Markdown (`AGENT_SKILL_PROMPT_PATH`), review-process wording does not trigger `money` while changed `PAID_MONEY_LINE` (`--spend-cap`, paid-provider calls) or `usdMoney` lines still do (`secret`, `security`, `auth`, `data`, `eval` and `policy` still run on all prose). A data file no code reads under `doc/`, `docs/`, `wiki/`, `results/` or `reports/` counts as money only for a `spend_cap` or paid-provider line (GST-961); every other class still reads it |
| gate | a hunk the gate scan tagged: a relaxed threshold, a skipped test, a loosened check |
| auth | `SCOPE_AUTH` from `gstack-diff-scope`, on a code path with an auth, session, jwt, permission or role token in its name; a data file named for sessions (`recovered-sessions.jsonl`) outside a config location does not set `SCOPE_AUTH`, and `SCOPE_AUTH` fails safe: any name token containing auth sets it (`auth.ts`, `/auth/`, `oauth`, `useAuth.ts`, `nextauthmiddleware.ts`) except the authorship words `author`, `authors`, `authored`, `authoring`, `authorship`, `authority`, `authorities`, `coauthor` and `coauthors` |
| secret | a secrets, credentials or keychain path, a dotenv file (`.env`, `.env.production`; not `.env.example`), an SSH private key (`id_rsa`) or a key-store extension (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`), by name alone; a token-named path by name too, except a style, engine, static markup, vector or structured-doc file (`token.gd`, `tokens.css`, `.scss`, `.sass`, `.less`, `.styl`, `.html`, `.htm`, `.svg`, `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc`), which counts only when it is a regular non-executable file whose changed lines hold a credential value, OAuth token payload, credential variable read or have no text to read, since design tokens and their docs share the name (GST-1350; symlinks, executables, code, data, `.txt`, no-extension and binary token files stay secret by name); or a changed line that reads a key-named environment variable (`OPENAI_API_KEY`, `GH_TOKEN`) or a credential store |

An input the classifier cannot read (the diff, `gstack-diff-scope`, the gate
scan) fails closed to all four classes. `TARGETED_RULES` hashes the patterns.
The classifier and the brief are gate paths, so an edit that weakens them gets
full review.

The plan prints `TARGETED: classes=<money,gate,auth,secret|none> rules=<hash>
brief=<sha256 of the brief> targeted_patch_id=<id>` and, when a class hit,
`DISPATCH: targeted targeted effort=full`. The targeted reader always reads the whole diff: `render --role targeted`
refuses a `--diff-base` other than the merge base, so on pass 2 and later it
gets the merge base, not `RANGE_BASE`. After a fix, pass
`--targeted-ran <targeted_patch_id>` from the line the reader ran on: the same
committed patch skips the reader, and a changed one, uncommitted edits or
`none` dispatch it again. `targeted_patch_id` is the patch-id of the whole
committed diff, tests included, so a test-only fix that adds a gate hunk
dispatches it again; it is not the receipt's `product_patch_id`.

The brief states the blocking floor in one sentence, and its money block cites
the checklist's Forced-CRITICAL rule on uncapped spend, so a money finding can
block without new floor words. The reader is read-only, and `NO FINDINGS` is a
result. `gstack-review-dispatch render --role targeted --classes <classes>`
renders its brief; `verify --targeted-out .gstack/tmp/targeted.json` writes the record that
`gstack-ship-receipt write --review-targeted @.gstack/tmp/targeted.json` puts in the receipt
(Step 19, the handoff and the driver pass it when the file exists). The record is `done` when
the reader got its brief verbatim and its reply was collected on a committed diff, whatever
happened to HEAD after, and it names the commit it read (`head`). `write` binds it only while
that commit is an ancestor of HEAD, its product patch is the receipt's, and nothing changed
after it carries a targeted class, with the gate scan run over that change. What changed after the
read is the PR's own change, on `product_patch_id`'s basis: the paths whose part of the PR's diff
against its merge base differs between the read and HEAD, so files only a base merge brought in never
count, while a branch edit or a merge resolution that changes the PR's own hunks does (GST-1593). A file both sides edited
stays out too when the PR's own hunks in it are the ones the reader read: only base lines next to them moved, or each merged line
is the base's line plus the same tokens, in the same order, that the PR added (a regenerated table where both sides added
a flag to one row; the check does not compare where the tokens sit) and a scoped reader read that splice: `write --context-reviewed <record.json>` (the clean scoped-review record finish took
for HEAD's tree), whether or not the file is a regenerated output (GBRA-108). Only a path the base changed qualifies. The
record never covers a path whose own tokens changed, so a handwritten money, gate, auth or secret edit after the read, or a
merge resolution that adds a token of its own, still refuses, and a CI skip marker in a commit message since the read is
gate class even when every path was left out. Write prints a `TARGETED_CARRIED:` line for each path it carried this way. Any other product change
after the read refuses with `RECEIPT_INVALID`, and so does a test edit the gate scan tags (a
skipped case). A release stamp after the read always carries the record: a path whose change
is a stamp under the base policy's stamp rule (`stamp_files`, `stamp_paths`, `stamp_patterns`,
the version file, manifests, lockfiles and the CHANGELOG re-heading or fragment fold, the rule
the tree receipt uses) is left out of that change (GST-1689). A docs-only change after the read
(TODOS.md included) carries the record only
when it changes no binary file, adds or modifies no numeric claim (unchanged pre-existing numeric claims kept in exact order per claim-bearing sentence within the same diff change block—line-by-line or across a single reflowed prose paragraph, preserving qualifying context across semicolons and whole-line checks on data files and tables while ignoring edits to unrelated non-claim sibling sentences—do not count as new claims; currency-bearing lines still count as claims), touches no results, prereg or eval path,
and names no money, security, secret or auth topic (GST-1195). Every `verify --targeted-out`
removes `--targeted-out` before it writes a record, so an earlier run's record never reaches
Step 19 (omit `--targeted-out` only on a separate Step 11 voices-only verify or a Pass 2+ verify where the plan printed `SKIP: targeted (already read this product patch)`). `write` and `carry` (which rescans the gate at the new head) also
refuse a receipt whose head needs a class no `done` record covers (`RECEIPT_INVALID`,
`RECEIPT_CARRY_REFUSED`). The queue refuses the same receipts at `ready` (#3859).
`gstack-ship-queue ready`, `train build` and `land` print
`REVIEW_TARGETED: required=<classes|none> receipt=<classes|none|legacy>
verdict=ok|missing|failed` and refuse
[`QUEUE_RECEIPT_TARGETED_MISSING`](../crew/docs/troubleshooting.md#queue-receipt-targeted-missing)
when a required class has no done pass covering it.

Over the last 100 non-release commits on main (8663c3d2..8be7f213), money hit
21, gate 18, auth 3 and secret 8. The gate class first used the gate paths,
which hit 43 of 100; those paths already get full depth, so the gate class was
narrowed to the gate scan's tagged hunks.

<a id="targeted-only-read-after-the-loop"></a>
### Targeted-only read after the loop (GST-1598)

A docs claim added after the review loop finished, such as a changelog
fragment with dollar figures, used to have no way through. The targeted record
names the commit its reader read, and `write` carries it across a later docs
change only when that change is plain docs, so the receipt asked for the
targeted reader on HEAD. But the plan printed `done`, so nothing could
dispatch it (harness-evals #225). Now, when the loop is done, pass
`--range-base <the commit the reader read>` and `--targeted-ran <the
targeted_patch_id it read>`. If every path the PR's own change moved since
then, release stamps aside, is docs class and not binary, and the change is
not plain docs, the plan
prints `NEXT: targeted`, one `DISPATCH: targeted` for the head's classes and
`TARGETED_DELTA: range_base=<sha> paths=<paths> classes=<classes>`
(`targeted_delta` in `--json`). The patch-id check proves that range_base
is what the reader read. The branch patch is compared on each side's own
merge base, so a base merge alone adds no path. The plan classifies the
change with the same function `write` uses (`docsChangeSince` in
`lib/ship-receipt-depth.ts`), so a restamp plus a plain docs-audit edit is
`done` in the plan and carried by the receipt, and a docs claim beside a
restamp gets the one reader (GST-1689).

The reader reads the whole merge-base diff at HEAD, like every targeted
reader. It isn't scoped to the docs change, because `render` reads no other
base and a record that names HEAD is the one `write` binds. It is read-only
and applies no fix, so it isn't a review round under R51. `gstack-review-dispatch pass` builds the
manifest: the one reader in the voices stage, with the `TARGETED_DELTA` line
among its plan lines. After `verify --targeted-out`, pass the new
`targeted_patch_id` and the plan is `done`.

Every other case stays `done` and prints `SKIP: targeted-only read
(<reason>)`, or refuses (`review_required_no_readers`) until the step names its fix. That covers a code or binary change, which takes the review loop as before; plain docs and release stamps, which the record carries; a range_base the
`--targeted-ran` patch doesn't match; and uncommitted edits. `--force
targeted` refuses (exit 2) and names these flags, because the targeted reader
is no specialist (`lib/review-targeted-delta.ts`,
`test/review-plan-targeted-delta.test.ts`).

<a id="review-exclude-paths"></a>
## What readers read under `review_exclude_paths`

A repository can list content folders its reviewers leave out, on its base
branch only ([ship-policy.md](ship-policy.md#review-exclude-paths)). Under it,
every reader (specialists, the Red Team, the native and outside voices, the
targeted reader) reads the same selection: its `DIFF_CMD:` with one
`:(top,exclude,glob)` item per applied pattern, the fixture command with the
same items, and the `DIFF_KEEP:` command for the kept files under those
patterns. A kept file whose only reason is a secret line reaches pass readers as
an excerpt of its matched lines in context instead ([secret-line
excerpts](ship-policy.md#secret-line-excerpts)), and so does an allowlisted data
file kept only for single-line gate tags ([gate-tagged data
excerpts](ship-policy.md#gate-tagged-data-excerpts)). The outside voice's embedded diff is that selection. Each brief says
how many files and bytes were left out and that the reader must not report on
their absence. Excluded paths count as docs for the depth and never trigger the
numeric-claim scan or a targeted class; kept files keep their own class.

<a id="review-ceiling"></a>
Independently of the key, no reader is handed more than 2,000,000 bytes of
diff. When one reader's kept diff is bigger than that, `gstack-review-dispatch pass`
reviews it in slices instead of cutting it (`lib/review-slices.ts`):

1. **Plan once.** From the diff it already read, pass packs the reader's files into
   at most 8 slices of at most 2,000,000 bytes each. It keeps each top-level folder
   in one slice when the folder fits, and otherwise splits the folder by its
   subfolders and files in sorted path order. Both sides of a rename stay in one
   slice, and so does a file beside the folder that replaces it.
2. **Each slice is a reader.** Reader `R` becomes `R#1/k` … `R#k/k` in the manifest.
   Every `git diff` command in a slice's brief names that slice's paths as
   `:(top,literal)` items next to the reader's exclude items (a folder whose every
   file is in the slice is named once), kept files under the base policy's patterns
   come back through the slice's own keep command, and the brief says it is slice
   `i` of `k`. A native reader's fixture summary lists only that slice's test,
   fixture and spec files. Collect and sent take `--slice i/k`.
3. **Coverage is checked twice.** Before anything is written, pass asks git for each
   slice's file list and refuses unless the lists share no file, together equal the
   reader's whole kept-file list, and each slice's diff is at or under the ceiling.
   The manifest and each slice's ledger render record the sha256 of the kept-file
   list and of the slice's list. `verify` recomputes them with git at the reviewed
   tree and prints one `SLICE <reader>` row: `MATCH` only when every slice 1..k was
   rendered from one plan on one tree and collected, no two slices share a file and
   no kept file is in no slice. `MISSING`, `NOT_COLLECTED`, `MIXED`, `CHANGED`,
   `OVERLAP`, `DROPPED`, `OVER` or `UNREADABLE` makes it `VERIFY: dirty`, so the
   pass binds no review row and no receipt. A `stage` whose tree moved after pass
   planned the slices refuses before rendering them.
4. **One reviewer.** A sliced reader is still one reviewer: one plan entry, one
   review-log row and one start token (Step 11 takes one `adversarial-review`
   start for a native voice however many slices it has), and one R51 round. Its
   findings are collected under each slice's key and judged together.

What still stops with `REVIEW_DIFF_TOO_LARGE`: one file (one diff section) over
2,000,000 bytes by itself (`slices=refused(file=…)` names it), a diff that needs
more than 8 slices (`slices=refused(needs=N cap=8)`), and a slice whose paths
would take more than the 24,000 argument bytes one command may carry. A standalone
`render` never slices; its refusal says how many slices the pass would use. The
outside voice is not sliced: it keeps its single embedded diff, cut at the ceiling
with the files it left out named in its brief. A reader at or under the ceiling is
unchanged, byte for byte.

Each slice is its own subagent, so a stage of several over-ceiling readers can need
more subagents than the thread may run at once. The Capy pass program queues the
rest and starts them as slots free; a reader still queued after 20 minutes stops the
pass with `still queued`, and rerunning the same program resumes from the manifest.

## What readers may fetch

Every reader brief closes with the fetch rule, before the workspace paragraph:
review only this checkout and its local git history (the diff base is already
local), and never clone, fetch, pull or download another repository, dataset or
archive. The rule names each forbidden shape from one table in
`lib/review-fetch.ts`: `git clone`, `fetch`, `pull`, `ls-remote` or `submodule
update` against a network remote; `gh repo clone`, `gh api` tarball, zipball or
contents, `gh release download`; dataset or model downloads; `curl` or `wget` of
an archive or a raw repository file; package installs from a git URL. A clone of
a local path or a `file://` URL is fine, and so is reading a single
documentation page. No brief asks for a fetch today. A repository's
[`readers` key](ship-policy.md#readers) adds hosts, repositories and paths no
reader may reach at all, and a one-line note every brief carries.

`gstack-review-dispatch audit-fetch --events <jsonl>` scans one reader's tool
calls (inputs only, never results) against the same table and the pass's policy.
It splits each command into words and flags only a known download tool aimed at
a network target, so a reader that greps for `git clone` or reads the scanner's
source is not a hit, while `bash -c`, wrappers such as `timeout` and `command:`
strings inside a program are read through. A fetch of the checkout's own remote
by name is a note. The result is recorded on the reader in the pass manifest as
a note (`fetch_audit`, `enforced: false`): Capy gives a pass no way to read a
reader's own tool calls, so the scanner serves hosts that can hand it a
transcript.

The rule is enforced per stage. Before a stage's readers start, the pass program
runs `gstack-review-dispatch sweep --phase start`, an inventory of git
repositories and files of 100 MB or more under the workspace, home and the temp
dir (bounded at depth 6, 200,000 entries and 20 seconds; past a bound the sweep
is `partial`, a note). On Capy it never walks `~/.capy/drive` (the mounted
drives), and under `~/.capy/drive-engine` it ignores only the drive sync
engine's own database files (`state.db` and its `-wal`, `-shm` and `-journal`
files), which grow on their own and once crossed 100 MB mid-stage. Everything
else there, `~/.capy/work` and every other path are walked. After the stage's last reader is collected,
`--phase end` diffs against it. A new repository with a network remote, or a
new big file, is a violation. Every reader of that stage is quarantined (reply
under `<out>/quarantine/`, findings out of `merged.jsonl`, never shown to the
Red Team or returned), `verify` refuses with `FETCH_VIOLATION`, and each slot
reruns once as `<reader>#2`, which is not a review round. The rerun starts only
once every path the first attempt found is gone: while one exists, a rerun reader
could open it and still sweep clean, so no reader of any stage, Step 11's voices included, starts and the pass stops
(`FETCH_RERUN_BLOCKED`). A fetch on the rerun stops the pass (`FETCH_RERUN_SPENT`), and resuming it starts no later stage. Nothing is deleted for you, and no delete
command is printed: each found path gets a `KEEP:` line to inspect and leave alone. A remote URL is read through git's own config parser and printed and recorded without its `user:token@` part or query; a value that does not parse as a URL reads `<redacted>`.
Attribution is per stage until the platform exposes reader ids: a violation
names the stage and its readers, never the one reader that fetched, and a clean
reader of that stage reruns with the rest. The sweep sees only repositories that
keep a network remote and files of 100 MB or more, outside `node_modules` and
outside other repositories. An extracted archive, a smaller raw download, a fetch
with no remote, a clone nested in another repository and a clone deleted before
the stage ends all go unseen until the platform exposes reader transcripts.
A test run's fixtures are not fetches, and each new one prints a
`FETCH_IGNORED:` line with its reason instead: a directory below a sweep root
that carries `.gstack-test-fixture` (test-setup.ts puts every test's temp
paths under one such root per process and removes it after the last file), a
repository whose every network-looking remote resolves to a local path through
`url.<base>.insteadOf` (the ship fixtures' `https://github.com/fx/fx.git`),
and a repository whose every remote is a strictly parsed loopback URL
(`http://`, `https://` or `git://` on `127.0.0.1`, `localhost` or `[::1]`,
`reason=loopback-remote`; spoofed hosts, non-loopback IPs, SSH/SCP forms,
helpers, and effective repo/global/system/env `insteadOf` rewrites to a remote
host still count as violations, remotes pulled in via `[include]`/`[includeIf]`
are judged by the same rules as direct ones, and an unreadable or timed-out git
config read on a repository with remotes fails closed with
`remote=<config-unreadable>`). A marker on a sweep root itself is not honored,
insteadOf that sends a local path to the network still counts, and a clone made
inside a live fixture root goes unseen, as does one whose reader writes the
marker or an insteadOf line itself, proxies upstream through a local loopback
server, or supplies a one-shot `git -c` rewrite during clone without saving it
in config (while `audit-fetch` keeps flagging `git` network commands on
loopback URLs statically since a transcript scanner cannot inspect host git
config).
The checkout's own build output is not a fetch either: a new big native executable
(ELF, Mach-O or PE) inside the checkout, at a path its committed, unmodified root
`.gitignore` names exactly with no glob, prints
`FETCH_IGNORED: … reason=build-output`. A big file under an ignored directory or a
glob, a non-executable at that path, or a path only an uncommitted `.gitignore`
edit names still counts as a download.
A copy of the runtime the sweep itself runs on (`process.execPath`, such as a test
that copies its own `bun` into the temp dir) is not a fetch either: a new big file
with exactly that binary's size and SHA-256 prints
`FETCH_IGNORED: … reason=host-runtime`. A file named `bun` with any byte changed,
added or removed, or a copy of any other binary, still counts as a download.
A `Bun.spawn` child given no `env` keeps the temp dir its test process started
with, so its fixtures land outside the marked root and still count.

What this protects: the readers' findings, the merged review and PR text never
carry a sealed file a reader fetched or opened. What it cannot protect: data that
is already public may be in a model's training set, and the rule does nothing
about that.

## What the receipt records

`gstack-review-scope summary --since <REVIEW_SINCE> --run <run dir>` reads this invocation's
review-log rows and the dispatch ledgers under the run directory (`--ledger <f>` names one;
`--no-ledger` when the plan names no reader) and writes the counters `gstack-ship-receipt write --review-loop`
puts in the receipt:

| Field | Meaning |
|---|---|
| `review_loop.passes` | full Step 9 passes this ship ran (normally 1 or 2 across all `review_scope` values; 0 for the [verified citation correction](#citation-correction); historical pre-cap receipts under `diff-plus-blocking` or `all` may record up to 3) |
| `review_loop.blocking_found` | every blocker found (GST-951): the rows' blocking findings (classified, or an unclassified CRITICAL), plus each ledger CRITICAL (as collected or judged) that no row finding from the same reviewer at the same path:line accounts for (each row finding pairs with one per ledger), so an adversarial, outside-voice or not-yet-classified blocker counts and one whose newest classification is below the floor does not. An unreadable ledger, merged file or judged set, or a judged set changed since `judge`, is `REVIEW_SCOPE_LEDGER`, never a count |
| `review_loop.unrecorded` | blockers found that no row gives a disposition (fixed, deferred, noted, skipped, a gate answer); absent when 0 |
| `review_loop.open` | blockers a row still holds as `open` at its newest action, gate findings aside (GST-3075), each its ledger id or fingerprint (or `{ id, fingerprint }`); Step 11's `adversarial-review` row counts here like a pass's row but is not itself a Step 9 pass or proof of a round. Only a later row's action clears one, or a [trailer-carrying fix](#what-closes-a-finding) (`cleared_by_trailer`), or a trailerless fix that changed the finding's own line (`cleared_by_review`), each read clean by a later full review (a receipt written before fix-check grants were removed may still hold `cleared_by_grant`), and while any is left with no owner ruling, `gstack-ship-receipt write` refuses with [`RECEIPT_BLOCKER_OPEN`](../crew/docs/troubleshooting.md#receipt-blocker-open); absent when 0 |
| `review_loop.unbound` | what could not bind (GST-1168), each printed as `REVIEW_SCOPE_UNBOUND: <what>: <why>`: a row with no start token and no readable time, a `pN` ledger with no review row of pass N (a fix-check ledger in a `pN` directory is not a pass ledger, GST-1775), a row finding's `ledger_id` no ledger collected, a `Review-Finding` trailer naming nothing; absent when 0 |
| `review_loop.ledgers_read` | dispatch ledgers the count read; `write` counts them itself from the branch's recorded run, and `verify`, `verify --train`, `ready` and `land` refuse a receipt without them (`REVIEW_SUBSTANTIVE_MISSING`) unless the diff needs no reader or records a platform review; the queue cannot see the reviewers' files, so `ready` records what it read of them in the [READY note](ship-policy.md#ready-review), and every landing route goes by that note, with or without this field, and refuses a receipt that counts more passes; absent under `--no-ledger` |
| `review_loop.review_complete` | whether every decoupled-stage completion prerequisite holds ([`lib/review-stages.ts`](../lib/review-stages.ts); absent under `--no-ledger`): at least one mandatory stage exists, the working tree is clean, every mandatory stage is bound to `review_tree` (`incomplete_stages` and `stale_stages` empty), and collected findings are cleanly judged (`judgeOk`: no rejected or mismatched judgment and no unjudged output). When `false`, `REVIEW_LOOP:` appends `review_complete=no incomplete=<n> stale=<n>` (bound-but-unjudged runs emit `review_complete=no incomplete=0 stale=0`) and `gstack-ship-receipt write` refuses per the refusal order below |
| `review_loop.review_tree` | the checkout tree fingerprint `<HEAD^{tree} SHA> <checkout realpath>` from `checkoutTree()` ([`lib/review-brief.ts`](../lib/review-brief.ts)) evaluated for decoupled review stages; `write` compares the full string (so the same tree reviewed from another checkout path refuses) and carries cleanly bound stages across proven `behavior=0` pure base merges (byte-identical PR diff), release stamps (including valid post-review `changelog_fragments` entries when `product_patch_id` matches and secret/mode checks pass), and/or Step 14.5 plain-docs-only updates via [`lib/review-stage-carry.ts`](../lib/review-stage-carry.ts), [`lib/review-stages-validate.ts`](../lib/review-stages-validate.ts), and [`lib/ship-receipt-depth.ts`](../lib/ship-receipt-depth.ts), refusing with [`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree) on a dirty working tree, a missing `review_tree`, or any other fingerprint mismatch |
| `review_loop.bound_stages` | reader keys verified clean on exact `review_tree` or cleanly carried across a proven `behavior=0` pure base merge, release stamps (including valid post-review `changelog_fragments` entries), and/or Step 14.5 plain-docs-only update via `checkStageTreeCarry` ([`lib/review-stage-carry.ts`](../lib/review-stage-carry.ts), called from `evaluateRunStages` in [`lib/review-stages.ts`](../lib/review-stages.ts)) |
| `review_loop.incomplete_stages` | mandatory stages missing, uncollected, unavailable, blocked, or unverified on `review_tree`; causes `write` to refuse with [`RECEIPT_REVIEW_INCOMPLETE`](../crew/docs/troubleshooting.md#receipt-review-incomplete) unless a truthy `blocked` (`RECEIPT_INVALID`) or non-empty `stale_stages` (`STAGE_RESUME_STALE_TREE`) takes precedence |
| `review_loop.stale_stages` | mandatory stages invalidated by a tree change that does not prove a `behavior=0` pure base merge and/or Step 14.5 plain-docs-only carry (`tree_changed`, and on exact-tree `gstack-review-dispatch resume` any tree edit), uncommitted tracked edits (`dirty_working_tree`), or an unbound render tree (`missing_tree_binding`; [`lib/review-stages.ts`](../lib/review-stages.ts)); causes `write` to refuse with [`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree) ahead of `incomplete_stages` (after any truthy `blocked`, which refuses `RECEIPT_INVALID`) |
| `REVIEW_SCOPE_VOIDED:` (stderr, not a receipt field) | an abandoned pass (GBEV-3): a `pN` ledger never judged that no row names, replaced by a later `pM` ledger (M > N) that was judged or is named. Its findings are left out of every count above instead of counting as unbound and unrecorded. A fix-check ledger and the last pass are never voided |
| `REVIEW_ROWS_MISSING:` (stderr, not a receipt field) | dispatch ledgers of this run hold reader output that no review-log row of the run records (HARN-109): with no `via: ship` row since `--since`, every pass ledger; otherwise a `pN` ledger with no `review` row of pass N, or more fix-check ledgers than `review-fix-check` rows. Step 9.4's persistence never ran for those readers, so a stop, a fix-check grant or finish cannot bind them; log each pass and fix-check with `gstack-review-log --start`/`--finish`, and never hand-run a reader |

Findings bind by id first (GST-1168). A row finding that came from a dispatched reader carries `ledger_id` (`<pass dir>/<merged.jsonl id>`, such as `p2/adversarial-native#3`) and pairs with that ledger entry whatever its path:line says, so a native finding with no path:line, or a row logged after its fix moved the line, still pairs. `gstack-review-log` rejects bare (non-pass-qualified) `ledger_id` values before consuming the start token so later passes cannot collide on restarted reader counters; on legacy logs written with bare `ledger_id`s, `gstack-review-scope summary` keys findings per pass, binds a bare id only when exact pass and locus uniquely agree, and fails closed as `unbound` when evidence is ambiguous. A reader's id starts with its role and may repeat it in its name (`targeted/targeted#1`, `specialist/security#1`), so an id whose first segment is a reader role is bare: name pass directories `p1`, `p1-voices` or `fc`, never after a reader role (`fix-check` is the one exception). Each fix commit names what it fixed in a `Review-Finding: <ledger_id or fingerprint> reader=<raised_by>` trailer, and a trailer counts the finding as fixed. A late defer re-logs its finding under the same id, so it counts once. Rows that record their head dedupe by kind, pass, head and finding ids, so a logger command run twice counts once. Rows and findings without an id keep the path:line pairing above. The native reader's own verdict line ("all FIXABLE, and none blocks", with no file:line, list mark, lead label or Severity/Blocks field) collects at FIXABLE, not CRITICAL; the findings it summarizes collect on their own lines.
| `review_loop.deferred` | blocking findings in unchanged code, kept on the PR under `## Deferred findings` (a Step 11 late defer, logged as a `review-late-defer` row so it never displaces the newest `review` pass, counts here and is not a pass) |
| `review_loop.noted` | below-floor findings listed in the PR body |
| `review_loop.fixed` | findings fixed in this PR |
| `review_loop.scope` | the `review_scope` the loop ran under |
| `review_loop.fix_checks` | fix-checks this ship ran (never passes): the larger of the `review-fix-check` rows and the ledgers holding a fix-check reader's review. When fix-checks ran without their rows, a blocker no row disposes counts as fixed once a later fix-check ledger followed it (decision 3.5 runs one only after the fixes) |
| `review_loop.rounds` | full and scoped passes; the [verified citation correction](#citation-correction) counts both factual reads as two rounds without a Step 9 pass. A fix-check is no round under R51, so `fix_checks` counts it apart (the queue's `REVIEW_DEPTH:` line prints it) |
| `review_loop.dispatches` | reviewer dispatches by role: `specialist`, `red-team`, `adversarial-native`, `outside-voice`, `fix-check`, `targeted` |
| `review_loop.est_input_tokens` | prompt plus diff bytes the dispatches read, divided by 4: a relative estimate for comparing runs, not a bill |
| `review_targeted` | the [targeted pass](#targeted-pass-on-money-gate-auth-and-secret-code): the `classes` it covered, `rules`, `brief_sha`, the receipt's own `product_patch_id`, `status` (`done` only with its brief sent verbatim and its output collected on a committed diff, else `failed`; `write` refuses a record when a change after its read commit carries a targeted class or the read commit is not an ancestor, or when its product patch differs and the change is more than release stamps and plain docs (no binary file and no numeric, results, prereg, eval, money, security, secret or auth claim; GST-1195, GST-1689), and refuses to write without a record when the head needs a class), `findings` and `raised_by`; a carry keeps it while the product patch is unchanged |

Each review row may carry `dispatches: [{role, effort, prompt_bytes,
diff_bytes, status}]`, and each finding `raised_by` (the reviewer that raised it,
stamped by `gstack-review-scope classify`; `unknown` when untagged, absent on older rows); `summary` adds them up (older rows fall back to the
specialist stats they record). The summary line appends `fix_checks=`,
`dispatches=` and `est_input_tokens=` only when they were recorded (and
`review_complete=no incomplete=<n> stale=<n>` when `review_complete` is
`false`), so an old loop prints the old line. In [`bin/gstack-ship-receipt`](../bin/gstack-ship-receipt) `write`, stage
refusals follow a fixed order: (1) on `--review-loop`, any truthy `blocked`
(such as a `{ kind: ... }` block record) refuses first with `RECEIPT_INVALID`
regardless of `incomplete_stages`/`stale_stages`, and a bare `review_complete:
false` with neither non-empty stage list (including bound-but-unjudged runs
emitting `review_complete=no incomplete=0 stale=0`) also refuses with
`RECEIPT_INVALID`; (2) after open-blocker checks, explicit `--review-stages
<json|@file>`, `--review-ledger <file>`, and `--review-manifest <file>` inputs
validate clean-tree binding (exact tree, or proven `behavior=0` pure base merge
and/or Step 14.5 plain-docs-only carry via `checkStageTreeCarry`) through
[`lib/review-stages-validate.ts`](../lib/review-stages-validate.ts) and
[`lib/review-stage-carry.ts`](../lib/review-stage-carry.ts)
(`STAGE_RESUME_STALE_TREE` on dirty, uncarried mismatched, or stale trees;
`RECEIPT_REVIEW_INCOMPLETE` on incomplete stages, `!review_complete`
including unjudged findings, or a pass ledger lacking both a sibling
`pass-manifest.json` and `--review-manifest`); (3) on `--review-loop`,
non-empty `stale_stages` refuses with
[`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree)
before `incomplete_stages`, and otherwise non-empty `incomplete_stages` refuses
with [`RECEIPT_REVIEW_INCOMPLETE`](../crew/docs/troubleshooting.md#receipt-review-incomplete);
(4) when `--review-loop` sets `review_complete: true` or includes
`review_tree`, a dirty working tree, a missing `review_tree`, or a
`review_tree` that does not match `<HEAD^{tree} SHA> <checkout realpath>`
(unless cleanly carried across a proven `behavior=0` pure base merge and/or
Step 14.5 plain-docs-only update via `checkStageTreeCarry`) refuses with
[`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree).

Beside the counters, `write` records `review_depth` (the depth, runtime lines,
rules hash, base and registry commits, the gate scan bound to the head, the risk classes and
`mode`: lean, panel or platform; with `--declare-risk`, `declared` and `detected` beside `risk`, so a
class the lane added shows apart from what the matchers found) and the queue refuses a receipt below the depth its head needs
([ship-policy.md#ship-receipt](ship-policy.md#ship-receipt)). After `NEXT: platform`,
`write --platform-review <id>` records `review_depth: platform` with `platform_review`
(capy-ai[bot]'s review id, reviewer and head); write and the queue accept it only under
`review.platform on`, on a docs or tests diff with no numeric, results or prereg claims,
with the review at that exact head, so a new head needs `/gstack-ship` again. A stop the owner
accepts ships as a [ruled note](ship-policy.md#ruled-notes), never in prose under
`REVIEW_LOOP:`; the review-loop exception and finish's fix-check counting
(`FIX_CHECK:`, `fix_checked=`, `REVIEW_LOOP_EXCEPTION:`) were removed with fix-check
grants in GST-3562 part 4.

<a id="not-reviewed"></a>
### The reviews behind a receipt, and changes with none

Each machine keeps its own review log, so an empty log never means a review found nothing. `write` lists every review in the
branch's log as `reviews` (a digest of each logged line), and refuses with
[`REVIEW_RECORDS_MISSING`](../crew/docs/troubleshooting.md#review-records-missing) when it can't account for them. The receipt check,
`ready`, `verify --pin` and `land` read the log on their own machine and refuse a receipt that lists a review they don't have, or
that lists none for a change that needs one. At least one listed review has to be finished: an unfinished one,
one logged without its start token or that the code changed under, or an audit or fix check alone, doesn't count. A blocking finding in any
logged review still counts as open, `/review` and `/codex` included. When the machine that reviewed the change is gone, `write` replaces its receipt on any machine that has one complete, clean
review of the exact commit. The list is empty only for a docs-only diff the plan runs no reviewer on, or one the hosting
service reviewed, which `review_depth.platform_review` names.

A change nobody reviewed because undoing it puts everything back says so: `gstack-ship-receipt write --not-reviewed "<how to undo it>"`.
That receipt has `schema_version: 2`, `review: "NOT REVIEWED: can be undone"` and `undo`, and no review field, and every shipping
step prints those words. It is refused once a review of the branch began: a logged review, a dispatched run, a stop, or an earlier
receipt that lists or counts one. Holds, rejected approvals and required checks apply as they do to any change.

<a id="unfinished-reviews"></a>
### A review that started and never finished

What an unfinished review found is unknown, so `ready`, `verify --pin` and `land` refuse while one is on record for the branch, even
when it began after the receipt was written or a clean review followed it. They look at this machine's start tokens, the run folder of
every dispatched pass, and the review log. The refusal names the review and gives the command that ends it:

- **Finish it.** Log its result with `gstack-review-log --finish <token>`. A pass whose reviewers still owe an answer, or whose
  findings nobody judged, is unfinished even after a result is logged. A review logged as not completed ends when a later one of its
  kind (Step 9, or the second model) finishes.
- **Cancel it.** `gstack-review-log --cancel <token or run folder> --reason "<why>"` puts the reason in the review log. It is refused
  without a reason, once a reviewer has reported a serious finding, and when the run folder can't be read. The three commands look at
  the folder again each time, so a serious answer that arrives later brings the refusal back.

`--abort-start` still drops a start nobody read; without `--reason` it counts as unfinished until a reason is recorded with `--cancel`
or a later review finishes. A pass that was planned and never sent to a reviewer doesn't count, and neither does a row saying that no
review ran. A review started on another machine isn't seen here.

- **When its run folder is gone,** nobody can say what the review found, and it can't be cancelled. For a pass with no start token, a
  later finished review of its kind answers `verify --pin` and `land`, but `ready` still refuses unless that review ran through
  `gstack-review-dispatch`. Otherwise the owner decides: each refusal prints a `gstack-approvals add` command with
  `--scope "lost_review <id>"`. The id stands for that one review and the commit about to ship, so it covers no other review and no
  later commit. The approval needs the owner's own words. If the base branch's ship policy lists `maintainers`, only one of them may
  give it. If the folder comes back, its review counts again, and a later rejection takes the approval back. Findings already on
  record stay open.

<a id="bounded-post-review-edits"></a>
### Bounded post-review edits (GST-1276, GST-1311)

Some edits are required after the review binds: the Step 14.5 docs audit
corrects stale policy text, pregate asks for a lane mapping, and a verify
step renames rows in a size baseline. Finish proves each one's kind from
the diff and sends it to one scoped reader instead of Steps 5–11.5. That
read is not a review round under R51 (Garry, 2026-11-04: "Do it."), so it
needs no grant. It is the same stage 2.1 reader that test code changed
after review already takes. A path is bounded when finish runs with
`--reviewed-base`, the path changed at most 20 lines since review, its
diff is readable text, the gate scan tags none of its hunks, and it is one
of these kinds:

- **audit prose**: `docs/*.md` or the root `AGENTS.md` or `CLAUDE.md`,
  never a gate path, whose bytes now are the ones the post-audit snapshot
  (`--docs-post`) recorded. An edit made after the snapshot isn't the
  audit's.
- **lanes**: `.gstack/pregate.json` changes that pregate's own
  `headPolicyDiff` reads as added tests only, over the reviewed copy. A
  removed mapping, a new `[]` declaration or any other key stops.
- **bookkeeping**: a path matching a `bookkeeping` glob in the base
  branch's ship policy ([ship-policy.md#bookkeeping](ship-policy.md#bookkeeping)),
  first touched after review or not, a `.txt` table included, never a gate
  path or a path under `.gstack/` or `.github/`.

`ROUTE:` prints `bounded=<n>`, and finish writes the packet with every
bounded hunk, a reading note per kind and the targeted brief for every
class. The reader's clean record must carry the packet's `packet_sha256`,
which the STOP line prints. A candidate that fails a proof stays behavior,
and finish prints `ROUTE_BOUNDED_REFUSED: <path> <reason> (fix: …)`
([troubleshooting](../crew/docs/troubleshooting.md#route-bounded-refused)). A lane
change whose other top-level keys differ from the reviewed copy stops too. A
targeted record read before the edits does not carry to the new head:
receipt write still asks for the targeted reader on HEAD (a docs-only change
plans it on its own: [targeted-only read](#targeted-only-read-after-the-loop)). A test file whose only removed lines are swapped
one for one with lines that differ inside plain quoted strings, in
statements with no assertion or test call, takes the plain test route (the
scoped reader) instead of behavior. A changed expected value in the
assertion's own statement (a multi-line one too) or in a template literal,
code inside an interpolated or prefixed string, or a deleted assertion still
stops. A value in a case table that a later test reads takes the scoped
reader.

The receipt's summary line prints `passes=<n> blocking_found=<k> deferred=<m>`,
which is what a scorecard tracks (target: a median of 1 pass per PR). A
receipt carried across a base merge or a test-only fix
([ship-policy.md#receipt-carry](ship-policy.md#receipt-carry)) keeps these
counters, because the reviewed product diff is unchanged or its only
difference passed a scoped review.

<a id="docs-audit-edits-to-reviewed-docs"></a>
### Docs-audit edits to reviewed docs (GST-3532)

The Step 14.5 docs audit runs after the review, so it can correct a line in a
doc the review read for its own content: a gate path, a doc with gate tags,
agent prose or a doc with a secret line, which `review_exclude_paths` keeps in
the review. When that edit changes the selection, receipt write refuses with
`RECEIPT_DOCS_AUDIT_READ` instead of asking for another review round, which the
change may not deserve (gbrain#10059 had to waive its receipt). The refusal writes
a packet with the audit's change to those docs, at most 20 changed lines each,
and the targeted brief. One scoped reader reads it. Like the bounded read
above, that read is not a review round under R51 and needs no grant. Its clean
record (`head`, `paths`, `reviewer`, `verdict`, `packet_sha256`) goes back
to write with `--docs-audit-read`, and the receipt records it as
`docs_audit_read`. A finding, a record for another head or packet, and a
larger edit still refuse; a finding goes to the lane's Captain
([troubleshooting](../crew/docs/troubleshooting.md#receipt-docs-audit-read)).

## The scope knob

`.gstack/ship-policy.json` `review_scope` ([ship-policy.md#review-scope](ship-policy.md#review-scope)):

| Value | Pass 1 | Blocking finding in unchanged code | Pass 2+ |
|---|---|---|---|
| `frozen` (default) | the diff | listed as deferred in the PR body | the range since the previous pass, blocking only |
| `diff-plus-blocking` | the diff | fixed in this PR | the range since the previous pass, blocking only |
| `all` | everything | fixed in this PR | the whole diff, every finding |

`diff-plus-blocking` is the fallback for a repository where deferred findings pile
up; `all` is the loop as it ran before the key existed. A value other than
`frozen` needs `min_gstack_version` at or past the release that added the key
(`REVIEW_SCOPE_KEY_VERSION` in `lib/ship-policy-keys.ts`) so an older gstack refuses
the file by name instead of ignoring the key.

## Reviewer fan-out

The review army launches every selected specialist in one message so they run
in parallel; a host that caps running subagents makes that impossible past the
cap. In `/gstack-ship` the knob is a prompt flag, `--review-fanout auto|serial|parallel`
(default `auto`), read where the force flags (`--all-specialists`) are (`/review`
on its own keeps the single parallel batch: its generated SKILL.md sits at its
size pin, and a refused launch there is a failed reader, never dropped coverage):

| Value | Batches |
|---|---|
| `auto` | when the host reports fewer free subagent slots than selected specialists, batches of the free-slot count (at least one), each launched in one message, the next only after every reader of the previous one finished or is confirmed stopped; a host that reports no slot count runs one parallel batch |
| `serial` | batches of one |
| `parallel` | one batch regardless of slots; a refused launch is a failed reader, never silently dropped coverage |

Capy caps a thread at 8 running subagents, and waiting or idle ones hold a
slot, so under `auto` a nine-specialist review on an otherwise idle Capy
thread runs as one batch of 8 and one of 1 (`Fan-out: 9 specialists in 2
batches of 8`). Batching changes the order, never the set: every selected
specialist runs before the merge stage, and the Red Team's activation reads
the merged result as before.

## Two checklist rules with ids

Two findings `review/checklist.md` names by rule id so a PR body, a review log
and a later reader agree on what was flagged:

- `prereg-with-results` (Pass 1, Gate Integrity, ASK): one diff adds or changes
  an eval's preregistration (bars, arms, decoys, stop rules, a plan file) and
  also adds that eval's results, scores or verdict. The bar could have been set
  after the outcome, so the pairing is the finding. The repair is a split: the
  preregistration lands first and the results PR cites its merged commit.
- `test-keyboard-count-loop` (Pass 2, informational): a browser-driver test
  reaches an element by a counted loop of key presses and asserts on whatever
  has focus, so the count encodes today's DOM order. Locate the target by role,
  label or test id; a counted loop stays only when the count is the behavior
  under test.

<a id="porting-a-contributors-work"></a>
## Crediting a contributor's lines

Every outside PR — including documentation-only and typo PRs — is treated as untrusted text
reference and rebuilt independently from `origin/main` rather than fetched, checked out, or
merged directly ([CONTRIBUTING.md](../CONTRIBUTING.md#how-a-contributors-pr-lands)); any
exception requires explicit review and approval from an authorized human maintainer. Clean-room
rebuilds credit contributors by `@handle` in the PR body and changelog without fetching
external fork branches. When porting or squashing trusted internal commits that carry another
author's lines over unchanged, `gstack-coauthor-trailers` extracts their `Co-authored-by:`
trailers from that internal commit range (list the range first and `--exclude <email>` any
author whose lines the commit does not carry before adding `--message`).
`gstack-coauthor-trailers [<range> | --base <ref>] [--message <file>]
[--exclude <email>]...` lists every distinct author of the range's commits
(default `origin/<base>..HEAD`) other than the checkout's own committer
identity, in first-appearance order, as `Co-authored-by: Name <email>` lines;
`--message <file>` adds the ones the commit message file lacks to its trailer
block (`git interpret-trailers`, pinned placement, so an existing co-author
keeps attribution), matched by
email case-folded, so running it twice changes nothing. The `COAUTHORS: <n> in
<range>` line on stderr is the receipt; `--json` prints `{ range, authors,
trailers, appended }`.

## Verbatim dispatch

`/gstack-ship`, driven (ship/DRIVER.md) or not, never lets the model write a reviewer's brief
or merge a reviewer's findings. The no-loss replays showed why: with briefs the
parent filled in by hand, only 37 of 112 dispatched prompts matched the rendered
ones, and the arm lost blockers. `bin/gstack-review-dispatch` closes both ends:

1. `render --role <role> [--name <n>] --out <dir> [--light-reliability]` cuts the brief out of
   `ship/sections/review-army.md` or `ship/sections/adversarial.md` (the fix-check
   from `scripts/resolvers/fix-check.ts`) and fills only declared slots: the
   literal diff base, the plan's `DIFF_CMD` excludes (with the base policy's
   selection added, [as the pass's readers get it](ship-policy.md#one-selection-every-reader)), stack, test framework,
   learnings, required checklists, the Red Team's merged findings and specialist count,
   and the outside voice's branch diff. Required checklists are read at render time and
   embedded inline under `## Required checklist: <name>` (with no off-checkout install
   paths), so readers stay strictly inside the target repository's checkout boundary;
   missing, non-file, unreadable, or empty checklists refuse (`BRIEF_RENDER_FAILED`).
   `--light-reliability` selects the zero-risk light reliability prompts for `specialist`
   (non-security), `specialist-batched`, `adversarial-native`, and `outside-voice`, and
   refuses forbidden `security`/`red-team`/`cross-cutting`/`targeted` roles or checklists,
   targeted classes on `adversarial-native`, and combining `docs_only` with `light_reliability`
   on `outside-voice` ([`lib/review-brief.ts`](../lib/review-brief.ts)).
   A section that lost an anchor or placeholder refuses instead of rendering something
   else, and so does a slot the section leaves unfilled (every reader but fix-check and
   the outside voice). That check runs before the findings, learnings, and embedded
   checklists go in, so text that quotes `origin/<base>` neither fails the render nor
   gets filled (GST-797).
2. The dispatch program passes that file's content unchanged as the reader's
   prompt and runs `sent` on what it passed: a hash that differs from the rendered
   one is `BRIEF_MISMATCH`, and that reader's review does not count.
3. `collect` hashes each reader's raw output and appends its findings to
   `merged.jsonl` with the label as written (a JSON line's `severity`, or the most
   severe of a prose line's Critical, High, Medium, Low, P0-P3, FIXABLE or INVESTIGATE
   wherever they stand, headings and table rows included, except that a line with its own `Severity` field takes that
   field's label (any letter case; a field stating more than one label, "High/Critical", counts as none), so a severity word in the finding's text does not raise it, and a label leading the line stays its floor (GST-976); a top-level list item under a
   label-only heading takes the stronger of the two). A `Severity:` or `Blocks:` line
   continues the finding above it until a list item, heading, bold paragraph opener or a
   second line for the same field starts another: `Severity` sets its label (a label leading the finding stays its floor),
   `Blocks: yes` makes it CRITICAL and `Blocks: no` never lowers it; an inline
   `Blocks: yes` is CRITICAL too, and with no finding above it is one. The native
   adversarial voice's FIXABLE collects as CRITICAL (normalizer v2, GSTA-167), except that on every class a native
   finding that states `Blocks: no` and one `Severity` field collects at that field (GST-1031 ruling A); a native FIXABLE
   finding without `Blocks: no`, with no `Severity` field, or whose field names only FIXABLE or INVESTIGATE still collects
   as CRITICAL. On a code or docs plan with only `runtime=<n>` depth reasons (collect `--manifest` naming this ledger's
   pass; GST-987) FIXABLE also raises nothing through a label heading or a leading tag. A numbered finding heading (`**1. …**`,
   or a lead that names its number, `**Finding 1 (FIXABLE): …**`, GST-1657) keeps every unlabeled line under it (located or
   numbered bullets, a bold subheading, a located paragraph) until its `Severity` or `Blocks` line comes, so those fields
   never split off as a second record (GST-1031); the line right under the heading that carries those fields, no other
   label and no file:line joins it at the stronger label (not under a heading that names CRITICAL or P0 itself), the way an unlocated paragraph after a blank line already does. An unnumbered, unlabeled bullet with no file:line
   under a paragraph finding whose Severity or Blocks line has not come yet is that finding's detail, so the field line after it
   lands on the finding; a numbered item is its own finding. A native adversarial numbered list item (`1. **FIXABLE. …**`)
   with no fields of its own keeps, after an unlabeled nested list, its indented lines and the first paragraph after a blank
   line until its fields come, so that paragraph's `Severity` and `Blocks` bind to the item instead of forming a second record;
   an item naming CRITICAL or P0 is never lowered, and a list item, heading, lead label, file:line, bold paragraph opener,
   verdict line or any later paragraph starts the next finding (ALPH-93).
   A reader's own no-defect closing sentence is no finding at the label it denies (GST-435): a prose line with no
   list, heading, bold or lead label, no `Severity` or `Blocks` field, no FIXABLE or INVESTIGATE, no file:line or path
   and no exception clause, with no line above it in its paragraph that runs on (no closing period) or names an
   exception, and whose every labelled sentence is
   wholly a denial ("I found nothing CRITICAL.", "I found no defect that is CRITICAL.", "No P0/P1 issues.", "Neither
   finding is CRITICAL.", or with a rating verb: "None of these rises to CRITICAL.", "Nothing reaches the CRITICAL
   floor.", GST-1628), a count ("I found three INFORMATIONAL issues and nothing CRITICAL" collects at
   INFORMATIONAL) or "nothing blocks", with labels spelled as collect spells them. Such a line collects nothing when it
   is only those sentences; when it also holds an unlabelled sentence ("Here is what I checked:", or one that may
   describe a defect) it stays on record at INFORMATIONAL, never as a blocker. A quantifier that points at a finding
   elsewhere ("nothing else", "no other", "remaining", "new"), a named defect in the same sentence ("No auth check
   guards the admin route, so nothing CRITICAL") or any other labelled sentence on the line keeps the whole line at its
   label, and a reply whose only text is a no-defect sentence, with no clean marker, is still no review. Any other negated severity word
   still collects at its label, so a closing summary with a clause of its own ("I checked these against the post and
   found nothing CRITICAL") is a known phantom: it collects at that label. When it is a summary candidate (no lead label, no
   `Severity` or `Blocks` field, and no file:line or exception clause in any sentence naming a label: "so nothing is
   CRITICAL", "so nothing reaches CRITICAL", "the test covers the CRITICAL fix"), collect marks it `summary_candidate` and lead judgment may lower it
   with a reason, which judge records as `dismissed` (GST-1031). A native adversarial finding whose own text states
   `Blocks: no` and one `Severity` field may also be lowered with a reason to that Severity, never below it, and is
   recorded as `dismissed` too (GST-1406): collect keeps the FIXABLE raise when those fields follow prose, because it
   can't tell a finding's own fields from another subject's. Otherwise lead judgment can fold it only into a finding
   at least as severe, and it counts toward what blocks. GST-766 skipped negated labels and lost
   real blockers named in an exception clause ("No CRITICAL issues except the token leak in log.ts:3"); GSTA-167
   reverted that. A reply that says `NO FINDINGS` keeps only its structured findings (GST-2122). Those are JSON objects
   (malformed JSON included), lead labels, label headings, numbered finding headings, `Severity` fields, `Blocks: yes`,
   the native voice's FIXABLE or INVESTIGATE tag, and anything naming a file:line, which still collect at their label.
   Only a field, lead label, heading or JSON anchors there: a file:line in prose, a list item or the FIXABLE or
   INVESTIGATE tag may be the reader confirming code (GST-2972), so under a valid verdict that declares fewer blockers such a row is a summary candidate (below) and still
   blocks until lead judgment lowers it with a reason. Its other prose collects nothing. Outside such a reply prose collects as described above. A denial that a change
   introduced a severity ("No fix introduced a CRITICAL defect") is a no-defect clause too, and a line led by a bold,
   unlabelled lead ("**1. Coverage:** …", "- **Callers:** …") is read for those clauses after its lead. Each prose finding's line also
   records the Severity and Blocks its own text states as `stated`, beside the collected label and never in its place;
   a classified finding that carries `stated` shows it in its `## Deferred findings` line next to the label ("CRITICAL (the
   reviewer wrote Severity: Low, Blocks: no)"). /gstack-ship's Step 9.4 does not copy `stated` into its findings file yet: that
   instruction lives in a reviewer brief that changes only after a no-loss replay. A CRITICAL whose own text writes the
   field `Blocks: no` (colon required, and no `Blocks: yes`) is not counted as a blocker by the ledger count, nor by the
   review-log count or classify when the finding carries `stated` (GST-1031); lead judgment that raises such a line above
   its label counts it again.
   A capitalized HIGH, MEDIUM or LOW that names something in the code rather than rating a finding ("the HIGH branch",
   "the redact-doc HIGH and scanner-failure branches", "the MEDIUM and LOW tiers": after "the" and at most one qualifier,
   before a noun that is not a word for a finding or its rating) is a name, not a label (GSTA-711). A prose line with no
   `Severity` field whose every label is such a name collects at INFORMATIONAL, so the reviewer's own fields decide.
   CRITICAL never counts as a name, so "the HIGH and CRITICAL write paths" still collects at CRITICAL, and `Blocks: yes`
   still raises the line.
   A phantom finding costs a fold; a lost one costs the gate.
   A reply with no finding counts as a review only with the clean marker its own brief asks for: `NO FINDINGS` alone on a
   line for the specialists, the batched specialist, the targeted reader, the Red Team and fix-check, the `Recommendation:`
   line for the outside voice, either for the native adversarial voice. For the `state-machines` specialist when one or more
   state machines changed and every cell is covered with zero findings, output the matrix JSON record line(s) followed by
   `NO FINDINGS` on its own closing line (`gstack-state-matrix check` accepts that trailing marker while still rejecting empty
   bodies, `NO FINDINGS` alongside findings, and matrix gaps; `collect` and `verify` still require the clean marker and never
   accept matrix JSON alone as a clean review). Without one (a refusal, an empty reply, a reader that never saw the diff)
   collect records `review: false`, prints `COLLECT_NOT_REVIEWED` and exits 1.
   The same applies when a reader reports a missing or unreadable required review input (`MISSING_REQUIRED_INPUT: <what>`,
   `INCOMPLETE_REVIEW:`, `VERDICT: NOT_REVIEWED`, or prose stating that a required checklist, targeted brief, or branch diff
   was missing, unreadable, outside the permitted checkout, or skipped): even alongside `NO FINDINGS` or partial findings,
   `collect` merges nothing, records `review: false` and `incomplete_input`, marks the manifest reader `failed`, prints
   `COLLECT_NOT_REVIEWED` with `missing_required_input=...`, and exits 1 (for the outside voice with zero findings, it
   records `COLLECT_UNAVAILABLE` instead). `verify` independently re-checks unchanged output files so incomplete reads stay
   `NOT_REVIEWED` / `NOT_COLLECTED` (`VERIFY: dirty`).
<a id="verdict-line"></a>
3a. **The verdict line (GST-2495).** Every blocking reader's brief (specialists, the batched specialist, the
   targeted reader, the Red Team, fix-check, the native adversarial voice and the outside voice; audit readers
   are not asked) tells it to put one line in its reply:

   ```
   REVIEW_VERDICT: blocking=<n>[ at=<path>:<line>,<path>:<line>...]
   ```

   `<n>` is how many findings in the reply block (0 to 99), and `at=` may name up to `<n>` of their locations.
   `render` records `verdict: 1` on a brief that asked for the line, and `collect` checks a reply only when its
   rendered brief asked, so a ledger written before this change replays exactly as it did. A well-formed line never
   collects as a finding; a line that only starts with `REVIEW_VERDICT` stays for the parser. A line inside a code fence is ignored; a line repeated byte for byte counts once, and
   two different lines are malformed. Collect still parses every finding as described in step 3, then compares:

   | Reply | What collect does |
   |---|---|
   | No line | Findings as parsed. `COLLECT_VERDICT: reader=<r> declared=missing parsed=<k>`. With no finding and no `NO FINDINGS` line, see below. |
   | Malformed line (bad count, bad `at=`, more locations than `<n>`, two different lines) | Findings as parsed. `declared=malformed`, with the reason in `why=`. |
   | `blocking=<n>` equals the blocking rows parsed | Findings as parsed. `agrees=yes`. |
   | `<n>` is more than parsed | Every parsed row stays, and collect adds CRITICAL rows (ids `<reader>#v1`, `#v2`…): one per `at=` location that no parsed blocking row names, then one more row for the declared blockers left over. The added rows count toward what blocks like any other. |
   | `<n>` is less than parsed | Nothing is lowered automatically. Each blocking row with no list item, heading, field, lead label or JSON (a file:line in prose is not an anchor, nor, in a reply that says `NO FINDINGS`, is a list item or the FIXABLE or INVESTIGATE tag, GST-2972), and no `Blocks: yes` (a row that blocks only because a sentence uses the word CRITICAL or P0, or because the native voice's FIXABLE raises it) is marked `summary_candidate`, so lead judgment may lower it with a written reason, which `judge` records as `dismissed`. Anchored rows keep blocking. |

   A reply with no line or a malformed one, no finding collect could read, and no plain `NO FINDINGS` line may still say in
   sentences that something blocks. Collect records it as `review: false` with `unread: true` and prints `COLLECT_NOT_REVIEWED`
   with `kind=unreadable_reply next=ask_again`. The same reader is asked once to send its whole reply again; a readable second
   reply replaces the first. When that one can't be read either, collect prints `next=stop` and the reader is `failed`. The
   review then stays incomplete, and the outside voice can't be recorded as unavailable instead (`test/review-unreadable-reply.test.ts`).

   A valid line never lowers a row by itself. FOUN-298's native "nothing blocks … all FIXABLE" sentence with
   `blocking=0` still collects as CRITICAL, as a summary candidate the lead lowers with a reason. An automatic relabel
   was tried and removed (gstack#4353): beside a denial line such as "No other CRITICAL issues.", it let a real
   unanchored FIXABLE blocker drop to FIXABLE while the count still agreed. A reader that undercounts a real blocker
   therefore loses nothing without a written reason. The same holds for a reader's scope list (GST-3201): when the valid line declares
   `blocking=0`, a single-line list item with no structure (no ` | ` table cell, Severity or Blocks field, or file:line) and no
   severity label other than one naming findings as a kind ("a HIGH finding still refused", "P0 or P1 findings") keeps its own
   label and is marked a summary candidate, so the lead lowers it with a reason; "Two P0 findings remain unfixed" has the same shape and still blocks until judged. `verify` re-parses each output the way its
   render asked, prints `VERIFY_VERDICT: agree=<a> asked=<n>` and one `VERDICT <reader> AGREES|DISAGREES|MISSING|MALFORMED`
   row per checked reply. These are informational: a disagreeing count has already added or marked its rows, so
   they never make a ledger dirty. When collect prints `agrees=no` or `declared=malformed`, read the reply, then judge the
   added rows and summary candidates as usual.
4. Lead judgment writes `judged.jsonl`; `judge` refuses a set that drops a merged
   finding, lowers its severity, folds it into a less severe duplicate, or adds or
   promotes one without a reason (`JUDGMENT_REJECTED`). A merged file missing any id
   the ledger collected is a drop. Each addition and promotion is logged with its reason.
   When every reader came back clean, `merged.jsonl` is empty and there is nothing to
   judge: `judge` writes an empty `judged.jsonl` itself and prints
   `JUDGMENT: ok nothing to judge`. A merge that holds findings with no `judged.jsonl`
   is refused (exit 2), naming the finding count.
5. `verify --ledger <f>` replays all of it from the run's ledger: rendered against
   dispatched hashes per render (each render is one dispatch of its reader, so a
   two-pass ledger checks pass-1 sends against pass-1 briefs; a later render prints as
   `<reader>@2`), a collected output that is a review for every sent reader (`NOT_COLLECTED`
   otherwise, and the output row `NOT_REVIEWED`; the marker is checked again in the output file when it is unchanged, so an
   older ledger meets the same rule; a non-review the same dispatch later replaced with a review, by re-sending the brief, is `VOIDED`
   and counted in `voided=N`). The outside voice may fail without blocking: `collect --unavailable '<reason>'` records its failure text
   as missing coverage (`COLLECT_UNAVAILABLE`); an empty reason or an output that holds findings is refused (exit 2), so a partial
   answer is collected normally and loses nothing. Verify prints its brief and output `UNAVAILABLE` and `unavailable=N` on the
   verdict line, and its coverage is logged `unavailable` in the review-log row; any other reader is refused (exit 2), because its
   missing coverage leaves the review incomplete. A brief stopped intentionally before collection can be recorded with
   `cancel --ledger <f> --role <role> [--name <n>] [--slice <i>/<k>] --reason <why>` (refused once any output is collected or while a prompt mismatch is open):
   a valid cancel is terminal for that episode (`sent` and `collect` refuse until a replacement render, and any tampered post-cancel event keeps `verify` dirty); verify prints it `CANCELLED` (still dirty, never passing as a completed review, and counted in `cancelled=N`) until a later render of the same reader replaces it (`SUPERSEDED`), which must itself complete cleanly. Collect serializes per-ledger mutations and refuses a `--merged` path that differs from an earlier finding-bearing output in the same ledger, and records who read the outside voice (GST-4140): the model and
   provider from `--outside-model` and `--outside-provider`, or else from the reply's closing `OUTSIDE_STATUS:` line, the lane's
   model from `--native-model`, and each family from its model id. A read in the native model's family is `COLLECT_SAME_FAMILY`
   (exit 1, nothing merged), and a ledger that holds one anyway prints an `OUTSIDE <reader> SAME_FAMILY` row and is dirty. A reply
   whose closing line says `OUTSIDE_STATUS: unverified` still merges its findings but is recorded `unavailable`. On a
   clean ledger verify prints `OUTSIDE_VOICE_RECORD:` (and `--outside-voice-out <file>` saves it as JSON) for
   `gstack-ship-receipt write --outside-voice`
   ([ship-policy.md](ship-policy.md#the-ship-receipt)), and `OUTSIDE_VOICE_RECORD_WITHHELD:` instead on a dirty one. A mismatched send re-sent
   byte-exact before anything was collected is void and counted (`voided=N` on the
   verdict line); one that produced an output stays `MISMATCH`. Then output hashes
   against the merged lines they produced, and each merged line against the finding collect
   parses at that id's index from the unchanged output file, its reader, label and raw text byte for byte
   (`merged_line_differs` on the OUTPUT and JUDGE rows otherwise, GST-541), so an edited
   merged.jsonl cannot lower a finding or swap its text. A recorded output file that is missing
   (`output_file_missing`), a judgment run on a merged file collect did not write
   (`judge_merged_not_collected`) and merged rows collect never recorded
   (`merged_rows_not_collected`) are dirty too, and so is an output whose re-parsed findings
   outnumber or undercount the ids collect recorded (`merged_count_differs`). The one exception
   is a reply collect refused for its tree: verify re-checks the reply's `REVIEWED_TREE` line
   against the render's tree, and such an output stays `NOT_REVIEWED` until a re-sent brief is
   answered by a reply that passes the same check. Deleting a whole output event with its rows is
   not caught yet, because the ledger has no anchor for it. The judgment is then rerun against the
   recorded judged set, covering every collected id. A ledger from a run that kept no
   prompts prints `VERIFY: no brief records` (exit 3), never clean. Passing
   `--manifest <file>` and/or `--stages-out <file>` to `verify` also evaluates
   decoupled exact-tree stage binding against the pass manifest, writes the stage
   report JSON to `--stages-out`, and marks `VERIFY: dirty` if `review_complete`
   is `false`.
6. `pass --base <b> --out <dir> --pass <id> -- <plan flags>` runs one pass from a
   staged manifest (`<dir>/pass-manifest.json`). The pass id is letters, digits and
   dashes, read as lowercase (`P1` is `p1`); any other character is refused. Audit readers marked first, then
   the specialists with the other audit readers, then the Red Team, then Step 11's
   voices. A QA extra is refused before any reader is created: Step 9.2.1's probes
   are the parent's. `--diff-base` sets every reader's base, the Red
   Team included; the targeted reader keeps the merge base, and so do the native
   adversarial pass and the outside voice before Step 11 has run (no `--adversarial-ran`). Each reviewer keeps its plan entry and is rendered by the same code as
   `render`, once its inputs exist; the Red Team's findings file is the specialists'
   `merged.jsonl` lines byte for byte. A brief leaves the bin in indexed chunks of at
   most 65,536 characters (`chunk`), so no tool output line carries a whole brief and a
   host's line or output cap cannot cut one. Each reader's intent is recorded before its
   subagent is created and its path right after (`mark`), so a resumed pass finds a
   create whose result was lost by its title and never starts a reader twice; a
   missing or doubled title stops the pass. On Capy the pass runs as one call to the
   checked-in program `lib/capy-review-pass.js`, served by `program` and loaded
   unchanged by the gstack Capy skill. A full repeat pass takes `--diff-base` (RANGE_BASE, from round 2 on), a
   fix-check plan renders its reader from `--fix-list`, `--hunks`, `--tests` and `--callers`,
   `--audit-only` runs just the `--extras` readers (Step 14.5's docs audit), `--voices`
   keeps only the plan's voices for Step 11 on its own `--out` (it takes no `--extras`, and a
   reviewer pass refuses to resume that manifest, GST-1368), `--ledger` when given must live inside `--out` beside `merged.jsonl` so a cross-directory ledger never splits `merged` paths across passes, and the fork
   point is found against `origin/<base>` first, as preflight does.
7. Every brief, audit readers' included, opens with a fingerprint step and ends with a
   workspace paragraph naming the checkout the bins run in (GST-482): a reader on a shared
   machine starts in the machine's working directory, so it is told to `cd` there on every
   command, to give every file tool an absolute path under it, and to start its reply with
   the `REVIEWED_TREE: <HEAD^{tree}> <toplevel>` line the step's command outputs there. The
   paragraph also tells the reader never to stop or signal a process it did not start (no
   `pkill`, `killall` or kill by name, pattern or foreign pid), because other runs share the
   machine (`PROCESS_RULE`, GST-3360). The
   step comes first because a reader following a findings-only format skipped the request
   when it only closed the brief (GST-897). The section's render sits between the two,
   byte for byte. `collect` and `mark --state collected`
   compare that line with the fingerprint recorded at render: a missing or foreign line is
   `COLLECT_WRONG_TREE`, a later commit in the same checkout `COLLECT_TREE_MOVED`; nothing
   is merged, the reader becomes `failed`, and `verify` reports `NOT_COLLECTED`. An
   outside voice's tree failure is recorded `unavailable` only when its reply holds no finding. The line catches a reader that
   worked elsewhere by accident; it is not proof of reading, since diff text can predict it. A `printed:` label
   before the line (plain, bold or inside its backticks) is still read, and its tree and toplevel are still compared
   exactly (GST-776). Capy cannot start a subagent in a chosen directory, so shared readers start in the thread's working
   directory, which may be another checkout, such as a project whose default checkout is a different repository. That is
   allowed: the workspace step's `cd` and the `REVIEWED_TREE` check above cover it (GST-3145). Before a stage takes a
   start token or sends its first reader, the Capy pass program checks that the shipped checkout can be reached from
   the directory readers start in, and stops, with nothing taken or dispatched, when it cannot or when readers start in
   any other checkout that holds the pass's diff base commit, such as another worktree or a clone of the same history:
   there a command run without its `cd` reads that checkout's diff with no error. A checkout without the diff base
   fails on that command instead, so it dispatches. Step 11's voices take the `adversarial-review` start
   token by default, and a `logStart` list without it stops before anything runs. Decision 3.5's fix-check pass turns a
   `review` start into `review-fix-check`, so its row is never a pass (GST-1031).
8. Decoupled exact-tree stage tracking and single-stage resume:
   `gstack-review-dispatch stage-status` (`--manifest <file> [--ledger <file>]` or
   `--ledger <file>`, with optional `--json`) evaluates every mandatory stage
   against `checkoutTree()` (`<HEAD^{tree} SHA> <checkout realpath>`,
   [`lib/review-stages.ts`](../lib/review-stages.ts)) and
   reports `bound`, `incomplete`, and `stale` stages (exiting 0 only when
   `review_complete` is `true`: at least one mandatory stage exists, the working
   tree is clean, every mandatory stage is bound to that exact `checkoutTree()`
   with no `incomplete` or `stale` stage, and collected findings are cleanly
   judged — see [`review_loop.review_complete`](#what-the-receipt-records)).
   When one stage fails or stays
   incomplete on an unchanged clean tree, `gstack-review-dispatch resume
   --manifest <file> --reader <reader>` re-renders and resumes only that reader
   without invalidating already-bound stages. Single-stage resume is capped at 1
   attempt per reader per tree (`STAGE_RESUME_CAP`), refuses dirty or modified
   trees with [`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree),
   refuses pre-dispatch incompatible/blocked readers with `STAGE_RESUME_BLOCKED`,
   and directs `cyber_policy_refused` outside-voice readers to `retry` with
   `STAGE_RESUME_USE_RETRY`. `resume` also passes through the branch dispatch gate
   (`lib/branch-review-rounds.ts` `checkManifestGate`): resuming an
   incomplete stage on the exact unchanged clean tree preserves bound stages
   without consuming an extra round only for an admitted unfinalized round at
   `HEAD`, an admitted non-round `voices_only` pass on a `HEAD` with a Step 9 round and
   no completed voice pass, pending Step 11 `voices` continuation on an admitted
   shared Step 9 + Step 11 manifest whose Step 9 finished cleanly on the exact same
   unchanged tree, or a
   `targeted` manifest with no active same-head `cap-refusal` stop—or with a
   same-head `cap-refusal` stop strictly when zero unresolved blockers remain,
   the working tree is clean, and every changed path since the latest completed
   reviewed head carries a verified owner `edit:<path>` ruling (historical
   zero-blocker `cap-refusal` stops at the same `HEAD`/tree are also superseded
   once reconciled rounds are below the cap or a valid non-voice dispatch round
   subsequently starts at that `HEAD`/tree, while unruled blockers, unruled edit
   paths and dirty trees stay fail-closed). Any finalized round
   or other unadmitted manifest refuses before mutating the pass ledger
   or manifest with `PR_ROUND_CAP`, and an unrelated manifest while an
   unconsumed unmatched review start exists refuses before mutation with
   `AMBIGUOUS_REVIEW_START`.

## Where this is enforced

- `lib/branch-review-rounds.ts`, `lib/branch-review-starts.ts`: durable per-branch round ledger (`review-rounds/<branchKey>.json`), pre-dispatch stops (`PR_ROUND_CAP`), exact-revision evidence binding, unconsumed start fail-closed guard (`AMBIGUOUS_REVIEW_START`), and stop-blocker enforcement (`test/review-round-limit-ablation.test.ts`, `test/branch-review-rounds.test.ts`, `test/branch-review-round-history.test.ts`, `test/branch-review-stage-resume-cap.test.ts`, `test/branch-review-step11-and-reconcile.test.ts`).
- `lib/review-brief.ts`, `lib/review-ledger.ts`, `lib/review-pass.ts`, `lib/review-stages.ts`, `lib/review-stages-validate.ts`, `lib/capy-review-pass.js`, `bin/gstack-review-dispatch`: [verbatim dispatch](#verbatim-dispatch), decoupled exact-tree stage tracking, single-stage resume (branch-stop gated), and fail-closed receipt stage validation (`test/review-dispatch.test.ts`, `test/review-pass*.test.ts`, `test/review-decoupled-light-reliability.test.ts`).
- `lib/ship-parts.ts`, `bin/gstack-ship-parts`: the section text each /gstack-ship phase uses, returned once per run inside the phase program before it; `next --resend` sends an unreceived batch again (`test/ship-parts.test.ts`).

- `scripts/resolvers/review-army.ts`: the floor and `NO FINDINGS` in every specialist and Red Team prompt (rendered into `review/sections/review-army.md` and `ship/sections/review-army.md`), and the lead judgment's "On record" line that turns a [ruled class](#rulings-below-the-floor) into a note; in `/gstack-ship` every specialist and Red Team prompt it renders carries its diff base as a literal sha the parent writes in (`DIFF_BASE=<diff-base>`: the merge base on pass 1, `RANGE_BASE` from pass 2 on) beside its plan's `DIFF_CMD` excludes, because a reviewer is its own process and never sees the parent's shell variables; the fan-out batches above.
- `ship/sections/review-army.md` Step 9: the plan's `REVIEW_DEPTH`, `GATE_SCAN` and `--depth-floor` on every run, the depth fields of the review-log row, passes, `RANGE_BASE`, classify, defer, render, the cap check before any edit, the Step 11 late-defer row, scratch files under `.gstack/tmp/`, the cap decisions; `ship/sections/adversarial.md` Step 11: the outside voice reads the same range and scopes queued fixes the same way.
- `lib/review-exclude.ts`: the base policy's `review_exclude_paths` (matched set, kept reasons, the kept-file argument bound, the digest the receipt, carry and the queue compare) and the 2,000,000-byte reader ceiling (`test/review-exclude.test.ts`).
- `lib/review-targeted-delta.ts`: the [targeted-only read after the loop](#targeted-only-read-after-the-loop) (`test/review-plan-targeted-delta.test.ts`).
- `lib/review-depth.ts`, `bin/gstack-review-plan`: the diff class, the depth (`depthFor`, `DEPTH_RULES`, `depthOfCommitInput`), each dispatch's `exclude` pathspecs and `DIFF_CMD`, the transition table, the numeric-claim scan and each role's effort tier (`test/review-depth.test.ts`, `test/review-plan-cli.test.ts`).
- `lib/review-collect.ts`: `collectCommit` (git objects only, from any checkout) and `collectLive` (the working tree), per-path lines and the base commit's registry (`test/review-collect.test.ts`).
- `lib/review-scope.ts`, `bin/gstack-review-scope`: `classify`, `defer`, `render`, `summary` (with `fix_checks`, `dispatches`, `est_input_tokens`, `unrecorded`, `ledgers_read`); refusals are `REVIEW_SCOPE_INPUT`, `REVIEW_SCOPE_RANGE` and `REVIEW_SCOPE_LEDGER` ([troubleshooting.md](../crew/docs/troubleshooting.md#review-scope-input)).
- `lib/ship-policy.ts`: the `review_scope` key and its `ship: review_scope …` consequence line.
- `review/checklist.md`: `prereg-with-results` under Gate Integrity and `test-keyboard-count-loop` under Pass 2; `crew/bin/gstack-coauthor-trailers` for the contributor-credit trailers of a rewrite.
- `lib/ship-receipt-prose.ts`, `gstack-ship-receipt read --check-prose`: the body's quoted counters against the receipt (`RECEIPT_PROSE_MISMATCH`, [ship-policy.md](ship-policy.md#ship-receipt)).
- `lib/ship-receipt.ts`, `lib/headless-artifacts.ts`, `bin/gstack-ship-receipt`: the `review_loop` receipt object (including stage-tracking fields), its schema, the summary line, and `write --review-stages`/`--review-ledger`/`--review-manifest` fail-closed refusals (`RECEIPT_REVIEW_INCOMPLETE`, `STAGE_RESUME_STALE_TREE`).
- `lib/recorded-review.ts`: finds the branch's recorded reviewer run and refuses `gstack-ship-receipt write` and `gstack-ship-release finish` and `push` when it does not clear what ships; `receiptReviewers` in `lib/ship-receipt-depth.ts` is the check `verify` and the queue run on the receipt (`test/review-eligibility.test.ts`).
- `lib/no-stop.ts`, `bin/gstack-no-stop`, `lib/autoplan-carry.ts`: the [no-stop defaults](#no-stop), their ledger and the autoplan re-gate (`test/no-stop.test.ts`, `test/autoplan-carry.test.ts`).
