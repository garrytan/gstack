# Review policy: how gstack's reviews converge

This is the canonical statement of what a gstack review may block on, who reads a
change, and what the older ship receipts record about it. A team's own rules should
point here instead of restating it. A one-line crew rule is enough:

> Review convergence: gstack review policy (docs/review-policy.md), scope knob default.

## Who reviews code

**`/review` has one reader for a change you can undo: the agent you asked.** It reads your diff
against one page: five boundaries and a short list of what counts as a finding
(`lib/short-review.ts`). Boundary 3 decides how a finding is marked; gstack's code
decides whether an open one stops a ship.

**`/gstack-ship` starts no reviewer for a change you can undo** ([how it's recorded](#not-reviewed)).
Tests, CI and every check done in code still run.

**A change that a revert won't undo gets two more readers in both:** the **Red Team** (`/review`
calls it the cross-cutting review) and the **outside voice** (a model from another family). Both
commands use the same list of lasting harm (`LASTING_HARM` in the same file). You can also ask
`/review` for either or both on any change. `/gstack-ship` runs `/review` with both, on the
tested code. After a fix, both read the changed part.

An open serious finding and a hold still block, whoever raised it, and so does a missing Red
Team or outside voice result on a change that needs them. The number of rounds never blocks. Where a later section names any other
reader, it describes how older records are read, not a reader to start.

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
(`review/sections/review-army.md`, stage 4 of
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
and preferences do not block or trigger automatic restarts. Text a user wrote
or imported reaching a model they configured is how the product works: never a
finding, a higher severity, or a reason to hold or block. Still report code
that ignores their exclusions or off switches, uses a provider or budget they
didn't set, leaks a password or key, or shows one person's data to another.
Data loss, a trust-boundary bypass and uncapped spend stay forced CRITICAL; no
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
| **bounded repeat work** | A re-dispatch on every call, a redundant screen after main moves, an orphaned scratch branch, a refusal that could come one step earlier in the sequence, a settle that could wait one more check. | The operation completes, nothing is lost, and the cost is one more bounded run; uncapped spend is CRITICAL, not this class. |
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

## How `/gstack-ship` converges

A review ends when no serious finding is open and the code hasn't changed since both
readers read it. A blocker is fixed with a test that fails without the fix. If its harm
can't be undone, the author can't close it alone: it takes that test, somebody other than
the author, or the owner accepting the risk. If one stays open, `/gstack-ship` pushes
nothing and names it. Nothing limits the rounds.

`/gstack-ship` keeps no round ledger, review rows of its own or receipt. The pull request
says `can be undone` and how, or names the harm, the readers that really ran and what they
found.

**The rest of this page describes the records of `/gstack-ship` before version 2.0.0** (passes,
rounds, depth classes, receipts) and the tools that still read them (`gstack-review-plan`,
`gstack-review-scope`, `gstack-ship-receipt`, `gstack-ship-queue`). Step numbers there are the
old skill's. No step of today's `/gstack-ship` or `/review` asks you to follow it.

<a id="convergence-and-rethink"></a>
### Convergence and rethink

This guidance applies to both pre-PR and post-PR review-fix loops and is strictly advisory (it adds no round counter, ledger, form, or hard stop, and never waives the blocking floor or safety checks):

As fixes converge, narrow rechecks to the fix and affected behavior. If the same root cause recurs AND fixes keep adding exceptions (often visible by rounds 4–6), stop patching: trace the failing cases and simplify or replace the design while keeping regression tests. Past ten, challenge the design unless concrete risks are shrinking; a count alone never forces another review, rewrite, or merge.

<a id="rounds-per-pull-request"></a>
### Rounds per pull request (GST-2673)

gstack counts review rounds and never limits them, by the maintainer's decision
of December 23, 2026. After a fix, the next review
starts whether it is the third or the thirtieth, and a round that finds more than
it closes stops nothing. What still refuses a review:

- a spending or time limit the user set (`GSTACK_OBJECTIVE_MAX_COST_USD`,
  `GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS`), checked before every round. If the cost
  can't be read, the review goes on and prints one `SPENDING_LIMIT_NOT_ENFORCED`
  line;
- an owner's hold, a rejected shipping approval, or a recorded rejection of
  `read_only_review`;
- code that has not changed since its last finished review in the same run
  (`--last full`).

A stop an older gstack recorded only because of the count holds nothing now; its
record stays as written. The old settings for the limit (`review_cap_mode`,
`GSTACK_REVIEW_CAP_MODE`, `GSTACK_REVIEW_CONVERGENCE_ROLLBACK`,
`GSTACK_REVIEW_CONVERGENCE_PILOT`, `GSTACK_CONVERGENCE_DISABLED`) are ignored.

The count takes the larger of two sources: the durable per-branch ledger
at `<state root>/projects/<slug>/review-rounds/<branchKey>.json` (`branchKey(branch)`
in `lib/approval-record.ts`: sanitized branch name plus 10-hex SHA-256 hash suffix,
reconciled with
`<state root>/projects/<slug>/<branch>-reviews.jsonl`) and the PR body's
`review_loop` / `gstack-receipt-runs` history when a PR exists.

The PR's last review before merge is a full review of its final head. A scoped
re-check that reads only what changed since the last reviewed head is advice
only: it never carries a receipt and is not a round. In the replay
behind this rule ([prereg](evals/pr-round-count-prereg.md)), a diff-only re-check
caught 22 of 24 planted faults but none of 8 real faults that full rounds had
caught on another crew's PRs.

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
   `gstack-review-plan --json` also exposes `branch_review` and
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
   (`pr=none`, branch ledger), Step 1 prints `open` or `blocked` (unconsumed unmatched `.review-starts/<token>.json`,
   `AMBIGUOUS_REVIEW_START`), and prints `first` pre-PR only on a ledger read
   error (`PR_REVIEW_ROUTE: first (branch round ledger unreadable: …)`). Once a
   PR is open, `gstack-ship-receipt history` prints `first` (0 full rounds) or
   `repeat` from `reviewRoute()` in `lib/pr-review-history.ts` (falling back to the
   branch ledger if history fails, or `first (history unavailable: …)` when neither
   has recorded rounds). Carry may still print `RECHECK: advisory …
   packet=<file>`: one reader may read that packet for advice, but its verdict
   never rebinds the receipt, and `carry --recheck` is refused
   ([scoped re-check](../crew/docs/troubleshooting.md#receipt-carry-recheck)). A receipt an
   older gstack carried through a re-check (its `carry.reason` names `scoped
   re-check by`) carries no further, not even through a base merge or a stamp,
   and `gstack-ship-queue` won't bind it (`QUEUE_RECEIPT_STALE`): the code that
   hop covered never got a full review, so the head runs `/gstack-ship` until a fresh
   full review replaces that receipt.
4. **Checks before dispatch.** `gstack-review-plan --prior-full <n>` and
   `--prior-rounds` report the earlier rounds. Incomplete interrupted
   passes with failed/cancelled readers may retry at most once on the exact same
   `(HEAD, HEAD^{tree}, wtree)` via `ROUND_RETRY` without adding a
   round; a second failure or any later commit adds one. Non-round steps (`done`, `targeted`, `--audit-only`, and Step 11
   `voices` on the reviewed tree — including resuming a shared Step 9 + Step 11
   manifest whose Step 9 finished cleanly on the exact same unchanged tree) do
   not consume a round. Post-fix Step 9 `review-log` rows whose `review_binding.start_wtree`
   matches a round's dispatched tree and pass number reconcile onto that same
   round instead of double-counting it as two rounds. Unconsumed unmatched
   `.review-starts/<token>.json` files fail closed (`AMBIGUOUS_REVIEW_START`,
   `UNCONSUMED_STARTS`) on new dispatches and unrelated manifests while allowing
   only the original matching pass manifest to resume (standalone read-only
   pass-1 `gstack-review-plan` on an unchanged tree at 0 rounds prints
   `ACTIVE_REVIEW_START`). A stop is the lane's or Captain's call
   ([troubleshooting](../crew/docs/troubleshooting.md#review-stopped)); before raising any
   stop or follow-up escalation, audit existing receipts, prior findings (including triaged
   or dismissed notes), CI status, and remaining commitments against the actual diff so valid
   evidence is not discarded or re-paid.
5. **Exact-revision evidence.** Valid clean review evidence
   binds strictly to exact `HEAD`, `HEAD^{tree}`, and `gstack-wtree --review`.
   Editing after a clean review invalidates prior clean credit without resetting
   the cumulative branch round count. When unresolved blockers from a stop remain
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
   A clean round, or a notes-only round whose non-blocking notes
   `gstack-review-log` records as `status: 'clean'` with valid exact-revision
   evidence, ships without a ruling. A blocking finding still open needs a fix and
   another review, or a ruling: a non-gate blocker via [ruled note](ship-policy.md#ruled-notes),
   a gate finding via [gate disposition](ship-policy.md#gate-dispositions).

<a id="what-closes-a-finding"></a>
### What closes a finding (GST-3260)

A finding closes by a fix that a later full round reads
clean, a `Review-Finding` trailer, or the Captain's ruled note. Fix-checks
and the grants that bought them are gone (GST-3562 part 4), and so is the
`cleared_by_grant` closure; a receipt written before keeps the field.

A later review of the same code never closes a finding by leaving it out or by
listing it as a note: the code has to change first, or the owner has to rule on
it. A full review of changed code that reads clean still closes an earlier
finding, even when it doesn't mention it.

A serious finding also counts as open when a review's saved files hold it and
its log row leaves it out or lists it as a small note
(`lib/unlogged-findings.ts`). That covers a review that was never logged, a
saved reply `collect` never read, and a reader added with `--extras`, whether
beside the review or on its own (`--audit-only`). When the checkout it read is
gone or names another remote, it counts but none of its text is shown. A
finding's id is the one its row gave it, or
`<path>:<line>:<run>/<pass>/<reader>#<n>`. No later review closes it. Log it as
serious with the fingerprint the refusal prints, which hands it to the rules
here, or have its owner rule on that id. An added reader that only mentions
an old critical needs the line `REVIEW_VERDICT: blocking=0`, or the mention
counts as a finding. An added reader's reply that is gone or changed since it
was recorded counts as one nobody can read. Three limits: a review whose
folder is gone holds nothing to read; an `--audit-only` review is found only
when its folder is beside one of the branch's own reviews; and an added
reader that names a finding only in sentences, with no count line and no
severity label, is not caught. An outside voice or red team that does so is
refused by `collect` and has to answer again. An outside voice that stopped
before its recommendation, or left out the checkout it read, is recorded as
missing coverage instead, so read what it did say.

A finding whose fix commit carries its `Review-Finding:` trailer closes once a later full
round that finished and converged, bound to its committed tree and with that
commit inside its range (a pass 1's `range_base: null` is the whole PR), left
nothing open at all, by its status, its findings file or an inline finding
(`cleared_by_trailer`, #4597). A security finding's raw `path:line:category`
fingerprint, with or without its line, never closes by trailer, so no closure
line puts its location in the PR body.

A fix commit with no trailer closes its finding the same way (`cleared_by_review`,
GSKI-1 #4) when that commit changed the finding's own line after every review-log
row that holds the finding open (the `path:line:category` line does not map
unchanged through it), and a later complete full review that read the whole PR
(a pass 1 that read the whole PR, never a repeat round that read only its
range) read it clean. This never closes a finding with no line in its fingerprint,
a finding whose raising row has no commit, a gate or security finding, a commit
that changed only other lines of the file, a change made only before the finding
was raised, or one a later round left open, so a real blocker the lane never
touched stays open. Write prints `REVIEW_CLEAR:` and the PR body says the fix had no trailer.

<a id="one-grant-path"></a>
**A ruling needs no grant.** The Captain rules a blocker a note with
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
| a full pass that fixed a blocking finding on a diff below full depth with a fix range of at most 150 runtime lines | full pass on the range (never a scoped pass, GST-3562), with the Red Team and, when the range changes runtime lines, the native adversarial pass again and, on code or gate class, the outside voice (GST-4140) |
| a full pass that fixed a blocking finding (full depth, a larger range, or a range or depth it could not read) | full pass on the range |
| a full pass whose fix touched a gate-class path | full pass on the range |
| a full pass that fixed only below-floor findings | full pass on the range (GST-3562 A plans no new fix-check) |
| a light pass 1 whose below-floor fixes change no runtime lines | done |
| a full pass that leaves a blocking finding open (fixed or not) | stop: name it for the owner |
| a stop (any row above) on gate class before Step 11's outside voice ran | Step 11's outside voice, then ask again with `--adversarial-ran` |
| done (any row above) on gate class before Step 11's outside voice ran | Step 11's outside voice, then ask again with `--adversarial-ran`, which plans done (HARN-92) |

GST-3562 A retired the fix-check (`nextStep` plans none; its 3,932,160-case replay
against main's table is `test/fixtures/review-pins/replays/GST-3562-A.json`), and
GST-3562 part 4 removed the grants that still planned one.

`NEXT: voices` runs Step 11 as `done` does, from the last full pass's
manifest. Before a stop, /gstack-ship then asks the plan again with `--adversarial-ran` (a blocking
finding the voices queued counts as `--blocking-open`, never a new Step 9), and
the stop it names stands. Before done (the reason says `before the loop is done`, HARN-92),
Step 11 finishes as after `done`: queued fixes take another round.

<a id="scoped-pass"></a>
The **scoped pass is retired** (GST-3562 part 3, 2026-11-24): every later round is a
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
(GST-4280). A full pass 1, a fix that touched a gate-class path, a larger
range, or a range, classifier or depth it cannot read gets the plain full pass 2.
An old `review` row with `"scope":"scoped"` still counts as a round. The
no-loss replay against main's table is
`test/fixtures/review-pins/replays/GST-3562-part-3.json`.

The same floor and the same `NO FINDINGS` rule apply to `/review` on its own;
a pass that applies no edits is its exit too, after any number of fix cycles.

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
finding ID, new commit and payload digest as requested in the brief.

Run `gstack-review-scope summary` from the original start time with both
`--ledger` files. It keeps `passes=0`, `rounds=2` and the open finding
for `gstack-ship-receipt write` to verify. Supply the summary as
`--review-loop`, the final `--ledger` and the verified `--outside-voice`
record alongside all normal gates. Any missing proof, unavailable reviewer,
changed head or unresolved blocker stops the workflow.

<a id="no-stop"></a>
### No-stop defaults (K1)

Three routine stops don't wait for a Captain (the retired `scoped-fix-check` row below is refused). /gstack-ship and /autoplan record each one
as `{class, reason, evidence}` in the receipt's `no_stop` field and keep going.
`gstack-no-stop record` (`lib/no-stop.ts`) checks each case before it records it.
When a case doesn't qualify, it prints `NO_STOP: refused` and exits 3, and that
stop goes to the owner as before. Every other stop still stops.

| Class | Qualifies when | What happens next |
|---|---|---|
| `scoped-fix-check` | Removed with fix-check grants (GST-3562 part 4). | `record` refuses it (exit 3): a review stop goes to the lane's Captain, who ships it with notes or parks it. |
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

| Diff | Pass 1 | After fixes |
|---|---|---|
| Risk class: gate class, an R51 class (money, auth, secret, security, data), `eval` (scorer, judge and grader paths) or `policy` (`review.risk_paths`) | The full-depth plan as printed: the batched specialist, Red Team, native adversarial, outside voice and the targeted reader | Any fix re-runs the printed plan on the fixed range (GST-3562 A) |
| Non-risk code | One native adversarial reader (`DISPATCH: adversarial-native single`) at the lane's reasoning, on `review.reader_model` (`lane` by default); on zero-risk light code (`brief=light-reliability`: `REVIEW_CLASS: code`, `depth=light`, step depth `light`, zero risk signals or classifier errors, no forced Security, no targeted classes) it uses the light reliability prompt and carries `testing-reliability.md` plus `reliability.md` (and scope checklists, without Security or Red Team); otherwise it carries the full code checklists, the Red Team checklist, and the targeted brief when a targeted class hits | A fixed blocker, a gate-class edit or a below-floor fix that changes runtime lines gets the one reader's full pass on the range, adding the outside voice when the fix changed a published number (GST-3562 A); below-floor fixes with no runtime lines ship as notes |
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
or guard code gets the write-up review: one reviewer. Detection is by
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

A fixed blocking finding (except the [verified citation correction](#citation-correction)), a CRITICAL or an open blocker raises a light diff to
standard for the next step (`step=standard`): its specialists read at least 50 lines
and the Red Team runs, so a raise never dispatches less than light did. A fix-check
is the same at every depth.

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
`lib/default-base.ts` (the base every diff is cut from), `lib/ship-queue*.ts` and `crew/lib/ship-queue*.ts`, `lib/regen.ts`, `.gstack/generated.json`,
`ship/SKILL.md.tmpl` or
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

**`/gstack-ship` starts the outside voice in Step 9, beside the Red Team,** when the
plan lists both, on the same tree and without waiting for CI. Step 11 records it. After it
ran, every later plan passes `--adversarial-ran`.
What a later full pass lists then depends on the class (GST-4140), so a code or gate
PR never ships with no second-model read of the code its fixes changed:

- **Code or gate class, pass 2 and later:** the outside
  voice is listed again, on the fix range only, because the fixes changed code it has not read. The native
  adversarial is not, unless the pass reads the readers of a small fix range
  (`rangeReaders`, a range with runtime lines). A fix range with no runtime lines
  keeps the earlier outside read (`SKIP: outside-voice (it already read this change, and
  no code changed since; …)`), and changed published numbers still add it.
- **Docs or tests class:** the outside voice reruns only when a published number changes.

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
  class makes it full. A light pass whose below-floor fixes change
  no runtime lines is done.
- A JSON, CSV, TSV or raster data file no code names is docs, not runtime (GSTA-167
  part 4a). A binary image no code names is no longer a `binary_code_path` error
  that forces full depth; one that code names still is.

## Targeted pass on money, gate, auth and secret code

Some code is costly to get wrong: code that spends money, code that decides
whether a check passes, code that decides who gets in, and code that handles
secrets. A `targeted` reader once read each such diff. It is retired, and its brief is
gone: the Red Team and the outside voice read these diffs like any other.
`gstack-review-plan` still prints the classes a diff touches (`TARGETED:`), and receipts
still carry and check the records older reviews left.

`lib/review-targeted.ts` decides the classes from added and deleted lines, so
removing a cap, a check or a redaction counts. Docs and tests paths never count,
and matching is token-bounded: `costume` never reads as cost.

| Class | Signal |
|---|---|
| money | a non-prose code path naming cost, spend, budget, billing, price, fee, invoice, metering/charge/credits, or a bare `ledger` (a segment where a non-billing review, round, branch, size, flaky, harness or decision qualifier immediately precedes `ledger` with no direct money token does not match by path, GST-6852); or a changed non-prose code line with an identifier ending in `_usd` or `Usd`, unless every such name on the line is a reported cost (made only of words like cost, total, per, trial, mean or sum) and the line has no cap, limit, budget, spend, price, fee, charge, refund, amount, reservation or estimate word (`MONEY_USD_WORDS` in `lib/review-risk.ts`), no `<` or `>` comparison and no number set on it (GST-962); any `spend_cap` spelling; a spend-binding pair (`reserve`/`bind`/`lease`/`settle` beside a spend word or `ledger`, `cap` beside `spend`/`usd`/`budget`/`cost`, or `cap` beside `ledger` outside non-billing review/round/size ledger files or qualified ledger mentions); or a call to a paid provider `lib/pricing.ts` prices. Non-executable policy/reference Markdown/text prose files (`PROSE_PATH`: `.md`, `.md.tmpl`, `.txt`, etc.; never code/script `.tmpl` files or files executable at either `mergeBase` or `HEAD`/worktree) never trigger `money`; on executable agent skill/prompt Markdown (`AGENT_SKILL_PROMPT_PATH`), review-process wording does not trigger `money` while changed `PAID_MONEY_LINE` (`--spend-cap`, paid-provider calls) or `usdMoney` lines still do (`secret`, `security`, `auth`, `data`, `eval` and `policy` still run on all prose). A data file no code reads under `doc/`, `docs/`, `wiki/`, `results/` or `reports/` counts as money only for a `spend_cap` or paid-provider line (GST-961); every other class still reads it |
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

`gstack-review-dispatch verify --targeted-out .gstack/tmp/targeted.json` writes the record that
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

The rule is an instruction to the reader. Older versions of `/gstack-ship` also looked for new
clones and big files after each group of readers; no current skill does.

What this is for: keeping a sealed file out of the readers' findings and the pull
request. What it cannot protect: data that
is already public may be in a model's training set, and the rule does nothing
about that.

## What the receipt records

`gstack-review-scope summary --since <REVIEW_SINCE> --run <run dir>` reads this invocation's
review-log rows and the dispatch ledgers under the run directory (`--ledger <f>` names one;
`--no-ledger` when no reader ran through `gstack-review-dispatch`) and writes the counters `gstack-ship-receipt write --review-loop`
puts in the receipt:

| Field | Meaning |
|---|---|
| `review_loop.passes` | full Step 9 passes this ship ran, with no limit (0 for the [verified citation correction](#citation-correction)) |
| `review_loop.blocking_found` | every blocker found (GST-951): the rows' blocking findings (classified, or an unclassified CRITICAL), plus each ledger CRITICAL (as collected or judged) that no row finding from the same reviewer at the same path:line accounts for (each row finding pairs with one per ledger), so an adversarial, outside-voice or not-yet-classified blocker counts and one whose newest classification is below the floor does not. An unreadable ledger, merged file or judged set, or a judged set changed since `judge`, is `REVIEW_SCOPE_LEDGER`, never a count |
| `review_loop.unrecorded` | blockers found that no row gives a disposition (fixed, deferred, noted, skipped, a gate answer); absent when 0 |
| `review_loop.open` | blockers a row still holds as `open` at its newest action, gate findings aside (GST-3075), each its ledger id or fingerprint (or `{ id, fingerprint }`); Step 11's `adversarial-review` row counts here like a pass's row but is not itself a Step 9 pass or proof of a round. Only a later row's action clears one, or a [trailer-carrying fix](#what-closes-a-finding) (`cleared_by_trailer`), or a trailerless fix that changed the finding's own line (`cleared_by_review`), each read clean by a later full review (a receipt written before fix-check grants were removed may still hold `cleared_by_grant`), and while any is left with no owner ruling, `gstack-ship-receipt write` refuses with [`RECEIPT_BLOCKER_OPEN`](../crew/docs/troubleshooting.md#receipt-blocker-open); absent when 0 |
| `review_loop.unbound` | what could not bind (GST-1168), each printed as `REVIEW_SCOPE_UNBOUND: <what>: <why>`: a row with no start token and no readable time, a `pN` ledger with no review row of pass N (a fix-check ledger in a `pN` directory is not a pass ledger, GST-1775), a row finding's `ledger_id` no ledger collected, a `Review-Finding` trailer naming nothing; absent when 0 |
| `review_loop.ledgers_read` | dispatch ledgers the count read; absent under `--no-ledger` |
| `review_loop.review_complete` | whether every decoupled-stage completion prerequisite holds ([`lib/review-stages.ts`](../lib/review-stages.ts); absent under `--no-ledger`): at least one mandatory stage exists, the working tree is clean, every mandatory stage is bound to `review_tree` (`incomplete_stages` and `stale_stages` empty), and collected findings are cleanly judged (`judgeOk`: no rejected or mismatched judgment and no unjudged output). When `false`, `REVIEW_LOOP:` appends `review_complete=no incomplete=<n> stale=<n>` (bound-but-unjudged runs emit `review_complete=no incomplete=0 stale=0`) and `gstack-ship-receipt write` refuses per the refusal order below |
| `review_loop.review_tree` | the checkout tree fingerprint `<HEAD^{tree} SHA> <checkout realpath>` from `checkoutTree()` ([`lib/review-stages.ts`](../lib/review-stages.ts)) evaluated for decoupled review stages; `write` compares the full string (so the same tree reviewed from another checkout path refuses) and carries cleanly bound stages across proven `behavior=0` pure base merges (byte-identical PR diff), release stamps (including valid post-review `changelog_fragments` entries when `product_patch_id` matches and secret/mode checks pass), and/or Step 14.5 plain-docs-only updates via [`lib/review-stage-carry.ts`](../lib/review-stage-carry.ts), [`lib/review-stages-validate.ts`](../lib/review-stages-validate.ts), and [`lib/ship-receipt-depth.ts`](../lib/ship-receipt-depth.ts), refusing with [`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree) on a dirty working tree, a missing `review_tree`, or any other fingerprint mismatch |
| `review_loop.bound_stages` | reader keys verified clean on exact `review_tree` or cleanly carried across a proven `behavior=0` pure base merge, release stamps (including valid post-review `changelog_fragments` entries), and/or Step 14.5 plain-docs-only update via `checkStageTreeCarry` ([`lib/review-stage-carry.ts`](../lib/review-stage-carry.ts), called from `evaluateRunStages` in [`lib/review-stages.ts`](../lib/review-stages.ts)) |
| `review_loop.incomplete_stages` | mandatory stages missing, uncollected, unavailable, blocked, or unverified on `review_tree`; causes `write` to refuse with [`RECEIPT_REVIEW_INCOMPLETE`](../crew/docs/troubleshooting.md#receipt-review-incomplete) unless a truthy `blocked` (`RECEIPT_INVALID`) or non-empty `stale_stages` (`STAGE_RESUME_STALE_TREE`) takes precedence |
| `review_loop.stale_stages` | mandatory stages invalidated by a tree change that does not prove a `behavior=0` pure base merge and/or Step 14.5 plain-docs-only carry (`tree_changed`, and on exact-tree `gstack-review-dispatch resume` any tree edit), uncommitted tracked edits (`dirty_working_tree`), or an unbound render tree (`missing_tree_binding`; [`lib/review-stages.ts`](../lib/review-stages.ts)); causes `write` to refuse with [`STAGE_RESUME_STALE_TREE`](../crew/docs/troubleshooting.md#stage-resume-stale-tree) ahead of `incomplete_stages` (after any truthy `blocked`, which refuses `RECEIPT_INVALID`) |
| `REVIEW_SCOPE_VOIDED:` (stderr, not a receipt field) | an abandoned pass (GBEV-3): a `pN` ledger never judged that no row names, replaced by a later `pM` ledger (M > N) that was judged or is named. Its findings are left out of every count above instead of counting as unbound and unrecorded. A fix-check ledger and the last pass are never voided |
| `REVIEW_ROWS_MISSING:` (stderr, not a receipt field) | dispatch ledgers of this run hold reader output that no review-log row of the run records (HARN-109): with no `via: ship` row since `--since`, every pass ledger; otherwise a `pN` ledger with no `review` row of pass N, or more fix-check ledgers than `review-fix-check` rows. Step 9.4's persistence never ran for those readers, so a stop or finish cannot bind them; log each pass and fix-check with `gstack-review-log --start`/`--finish`, and never hand-run a reader |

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
step prints those words. Today's `/gstack-ship` writes the same thing into the pull request. That is the author's
judgment: nothing checks it, so an author who isn't sure gets both reviewers. It is refused once a review of the branch began: a logged review, a dispatched run, a stop, or an earlier
receipt that lists or counts one. Holds, rejected approvals and required checks apply as they do to any change.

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
bounded hunk, a reading note per kind and the five boundaries and
finding criteria every review uses. The reader's clean record must carry the packet's `packet_sha256`,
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
`RECEIPT_DOCS_AUDIT_READ` instead of asking for another review round. The refusal writes
a packet with the audit's change to those docs, at most 20 changed lines each,
and the review's boundaries and criteria. One scoped reader reads it. Like the bounded read
above, that read is not a review round and needs no grant. Its clean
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

## Two findings with ids

Use these ids so a PR body, a review log and a later reader agree on what was
flagged:

- `prereg-with-results` (ask before fixing): one diff adds or changes
  an eval's preregistration (bars, arms, decoys, stop rules, a plan file) and
  also adds that eval's results, scores or verdict. The bar could have been set
  after the outcome, so the pairing is the finding. The repair is a split: the
  preregistration lands first and the results PR cites its merged commit.
- `test-keyboard-count-loop` (informational): a browser-driver test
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

Older versions of `/gstack-ship` built every reader's brief and collected its findings with
`gstack-review-dispatch`, which is gone. Its saved ledgers still replay through
`lib/review-ledger.ts`, including this line:

<a id="verdict-line"></a>
**The verdict line (GST-2495).** Every blocking reader's brief (specialists, the batched specialist, the
targeted reader, the Red Team, fix-check, the native adversarial voice and the outside voice; audit readers
are not asked) tells it to put one line in its reply:

```
REVIEW_VERDICT: blocking=<n>[ at=<path>:<line>,<path>:<line>...]
```

`<n>` is how many findings in the reply block (0 to 99), and `at=` may name up to `<n>` of their locations.
`render` records `verdict: 1` on a brief that asked for the line, and `collect` checks a reply only when its
rendered brief asked, so a ledger written before this change replays exactly as it did. A well-formed line never
collects as a finding; a line that only starts with `REVIEW_VERDICT` stays for the parser. A line inside a code fence is ignored; a line repeated byte for byte counts once, and
two different lines are malformed. Collect still parses every finding then compares:

| Reply | What collect does |
|---|---|
| No line | Findings as parsed. `COLLECT_VERDICT: reader=<r> declared=missing parsed=<k>`. |
| Malformed line (bad count, bad `at=`, more locations than `<n>`, two different lines) | Findings as parsed. `declared=malformed`, with the reason in `why=`. |
| `blocking=<n>` equals the blocking rows parsed | Findings as parsed. `agrees=yes`. |
| `<n>` is more than parsed | Every parsed row stays, and collect adds CRITICAL rows (ids `<reader>#v1`, `#v2`…): one per `at=` location that no parsed blocking row names, then one more row for the declared blockers left over. The added rows count toward what blocks like any other. |
| `<n>` is less than parsed | Nothing is lowered automatically. Each blocking row with no list item, heading, field, lead label or JSON (a file:line in prose is not an anchor, nor, in a reply that says `NO FINDINGS`, is a list item or the FIXABLE or INVESTIGATE tag, GST-2972), and no `Blocks: yes` (a row that blocks only because a sentence uses the word CRITICAL or P0, or because the native voice's FIXABLE raises it) is marked `summary_candidate`, so lead judgment may lower it with a written reason, which `judge` records as `dismissed`. Anchored rows keep blocking. |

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

## Where this is enforced

- `lib/branch-review-rounds.ts`, `lib/branch-review-starts.ts`: durable per-branch round ledger (`review-rounds/<branchKey>.json`), pre-dispatch refusals (`REVIEW_STOPPED`), exact-revision evidence binding, unconsumed start fail-closed guard (`AMBIGUOUS_REVIEW_START`), and stop-blocker enforcement (`test/branch-review-rounds.test.ts`, `test/branch-review-round-history.test.ts`, `test/branch-review-stage-resume-cap.test.ts`, `test/branch-review-step11-and-reconcile.test.ts`).
- `lib/review-ledger.ts`, `lib/review-stages.ts`, `lib/review-stages-validate.ts`: reading saved dispatch ledgers and stage records.
- `scripts/resolvers/review-army.ts`: the floor and `NO FINDINGS` in every specialist and Red Team prompt (rendered into `review/sections/review-army.md`), and the lead judgment's "On record" line that turns a [ruled class](#rulings-below-the-floor) into a note.
- `lib/review-exclude.ts`: the base policy's `review_exclude_paths` (matched set, kept reasons, the kept-file argument bound, the digest the receipt, carry and the queue compare) and the 2,000,000-byte reader ceiling (`test/review-exclude.test.ts`).
- `lib/review-targeted-delta.ts`: the [targeted-only read after the loop](#targeted-only-read-after-the-loop) (`test/review-plan-targeted-delta.test.ts`).
- `lib/review-depth.ts`, `bin/gstack-review-plan`: the diff class, the depth (`depthFor`, `DEPTH_RULES`, `depthOfCommitInput`), each dispatch's `exclude` pathspecs and `DIFF_CMD`, the transition table, the numeric-claim scan and each role's effort tier (`test/review-depth.test.ts`, `test/review-plan-cli.test.ts`).
- `lib/review-collect.ts`: `collectCommit` (git objects only, from any checkout) and `collectLive` (the working tree), per-path lines and the base commit's registry (`test/review-collect.test.ts`).
- `lib/review-scope.ts`, `bin/gstack-review-scope`: `classify`, `defer`, `render`, `summary` (with `fix_checks`, `dispatches`, `est_input_tokens`, `unrecorded`, `ledgers_read`); refusals are `REVIEW_SCOPE_INPUT`, `REVIEW_SCOPE_RANGE` and `REVIEW_SCOPE_LEDGER` ([troubleshooting.md](../crew/docs/troubleshooting.md#review-scope-input)).
- `lib/ship-policy.ts`: the `review_scope` key and its `ship: review_scope …` consequence line.
- `lib/short-review.ts`: the five boundaries and the finding criteria `/review`, `/gstack-ship`, the QM edition and the scoped-read packets share.
- `crew/bin/gstack-coauthor-trailers` for the contributor-credit trailers of a rewrite.
- `lib/ship-receipt-prose.ts`, `gstack-ship-receipt read --check-prose`: the body's quoted counters against the receipt (`RECEIPT_PROSE_MISMATCH`, [ship-policy.md](ship-policy.md#ship-receipt)).
- `lib/ship-receipt.ts`, `lib/headless-artifacts.ts`, `bin/gstack-ship-receipt`: the `review_loop` receipt object (including stage-tracking fields), its schema, the summary line, and `write --review-stages`/`--review-ledger`/`--review-manifest` fail-closed refusals (`RECEIPT_REVIEW_INCOMPLETE`, `STAGE_RESUME_STALE_TREE`).
- `lib/no-stop.ts`, `bin/gstack-no-stop`, `lib/autoplan-carry.ts`: the [no-stop defaults](#no-stop), their ledger and the autoplan re-gate (`test/no-stop.test.ts`, `test/autoplan-carry.test.ts`).
