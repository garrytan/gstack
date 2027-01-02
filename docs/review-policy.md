# Review policy: what a review may block on

This is the canonical statement of what a gstack review may block on. `/review` follows it, and a team's own rules
should point here instead of restating it. What stops a merge is on one page: [the land check](ship-policy.md#land-check).

## Who reviews code

**`/review` starts two readers that don't see each other's findings,** or four when more than about 200 lines
of code changed. Then the agent you asked
looks for what they missed, tests what they found and repairs the serious bugs in one pass. The land check decides whether
one left open stops a merge.

**`/gstack-ship` starts no reviewer.** Tests, CI and every check done in code still run. A change
that a revert won't undo gets [the second look](../review/second-look.md) once its pull request is
open, and [the land check](ship-policy.md#land-check) asks for it before the merge. The rest of this
page describes `/review`. Of the records an older gstack
wrote (round counts, stages, receipts), only a hold someone typed still stops a merge.

**Another company's model reads once, at the end:** the change and its repair, whenever something was repaired, a revert
wouldn't undo the harm, or you ask for it. When none is installed, a fresh reader steps in
after a repair and reads the same two things, and the report says so. In Claude Code that's a second Claude, which found
fewer of the serious bugs in our test than OpenAI's model. So installing Codex and signing in to it makes that last reading
better.

**A fix is proven by a test** that failed before and passes now. What the last reading finds isn't repaired in the same
run, because nobody would read that code: a repair that broke something is taken back, and the rest is named as open.

An open serious finding on the pull request and a hold block a merge, whoever raised them.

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

**What a merge asks.** The words in a review never stop a merge by themselves. [The land
check](ship-policy.md#land-check) asks whether a serious finding is open on the pull request; you close one
with the commit that fixed it or with a reason. A note for a person (`blocking: false`, `action: "noted"`)
stays visible in the review and stops nothing.

Everything else is below the floor: an advisory, an informational item, a test
finding (category `testing`: a gap, a weak or flaky test), a wording or naming
note, a style or simplification suggestion. They are reported and stop nothing.

Three words cover every finding: a **blocker** is the intended case gone wrong (the floor above); a **should**
is a real bug a caller will hit inside the intended case; a **nit** is the rest (a named note). If the fixes grew
the diff past what the request needs, cut that growth first.

Before a merged finding counts, the parent applies lead judgment
(step 4 of `review/SKILL.md`): a reviewer whose whole return is nits found nothing; a defect names
the call site or input that reaches it, or it is a note; structure for a case
nothing takes is advisory; "I would have done it differently" is not a finding;
a finding that assumes a rule the repository documents otherwise is dropped with
the pointer. Independent agreement between reviewers is the strongest signal.

Every reviewer prompt `/review` uses carries this definition: CRITICAL means the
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
by its ruling in the PR body's `## Review notes`; it stops nothing, and the lead judgment stage drops it from the defect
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
incomplete coverage, so run that reviewer again before you call the change read.

## Rounds

gstack counts review rounds and never limits them. A loop ends when nothing serious is open, or when the code
hasn't changed since its last review. Before you go back to the owner about a review that keeps finding things,
audit existing receipts, prior findings (including triaged or dismissed notes) and CI against the actual diff, so
that nothing already settled is asked or paid for again.

<a id="convergence-and-rethink"></a>
### Convergence and rethink

This guidance applies to both pre-PR and post-PR review-fix loops and is strictly advisory (it adds no round counter, ledger, form, or hard stop, and never waives the blocking floor or safety checks):

As fixes converge, narrow rechecks to the fix and affected behavior. If the same root cause recurs AND fixes keep adding exceptions (often visible by rounds 4–6), stop patching: trace the failing cases and simplify or replace the design while keeping regression tests. Past ten, challenge the design unless concrete risks are shrinking; a count alone never forces another review, rewrite, or merge.

<a id="no-stop"></a>
## No-stop defaults (K1)

Three routine stops don't wait for a Captain (the retired `scoped-fix-check` row below is refused). /gstack-ship and /autoplan record each one
as `{class, reason, evidence}` in a small ledger and keep going.
`gstack-no-stop record` (`lib/no-stop.ts`) checks each case before it records it.
When a case doesn't qualify, it prints `NO_STOP: refused` and exits 3, and that
stop goes to the owner as before. Every other stop still stops.

| Class | Qualifies when | What happens next |
|---|---|---|
| `scoped-fix-check` | Removed. | `record` refuses it (exit 3). |
| `test-timeout-fix` | Every changed line is in a test file and only raises a timeout value: the value of a timeout key (`timeout: 5_000`, `setDefaultTimeout(5_000)`, `--timeout=5000`) or bun's and jest's trailing per-test argument, only on the line that opens the test call itself (`test('…', () => {…}, 30_000);`, likewise `it(` and `describe(`). A multi-line test's closing `}, 30_000);` does not qualify and stops for the owner. A line with `expect`, `assert` or a comparison never qualifies. | In an interactive session (logger-stamped `actor: "interactive"`), the gate scan's string-tagged relaxation finding takes the printed `GATE_DISPOSITION: kept` with its non-empty reason instead of `open`; unattended and derived (`--findings`) sessions log it as `open`; if it is on the pull request too, close it there with `gstack-land-check close` and that reason. |
| `pregate-flake-rerun` | One rerun of a failed pregate case at the same tree (CREW rule 16). One per branch. | Green counts as flaky. Red again is a real failure. |
| `autoplan-regate` | An edit to the plan file made after the owner's answer, or after the revise that took their changes, while the reviewed plan itself is unchanged. The edit only adds lines, all inside the plan's `## ELI5` section (an added `## ELI5` heading opens one), and no added line holds a number or a word for spend, cost, budget, price, cap, credits, limit, max, arm, model, judge, verdict, threshold, bar, trial, sample, stop rule, paid or eval. A removed or reworded line, or a line added anywhere else, goes to the owner. The carry exports the reviewed plan, so the added explanation is never built. | `gstack-autoplan` carries the owner's words (`reason=no-stop autoplan-regate: …`) and writes `<run>/no-stop.json`. `gstack-no-stop import` adds it to the branch's ledger. |

The ledger is one JSON array per branch under the checkout's git directory
(`NO_STOP_FILE:`).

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

## Where this lives

- `lib/short-review.ts`: the five boundaries and the finding criteria of the QM edition, and the list of harms a revert won't undo that `/review` and `/gstack-ship` share.
- `lib/review-bar.ts`: the blocking floor and the concrete-harm bar, word for word.
- `scripts/resolvers/review-reads.ts`: the readers' prompt and how each host starts them, rendered into `review/SKILL.md`.
- `lib/land-check.ts`, `bin/gstack-land-check`: the three questions before a merge.
- `lib/no-stop.ts`, `bin/gstack-no-stop`: the [no-stop defaults](#no-stop) and their ledger.
- `crew/bin/gstack-coauthor-trailers`: the credit trailers of a rewrite.
