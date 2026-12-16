<!-- AUTO-GENERATED from pr-body.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
### Prepare the title (Step 18)

Prepare the title in a private file; Step 19 posts that file, never a shell string:

```bash
_GT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp"
mkdir -p "$_GT" && chmod 700 "$_GT" || { echo "Not sent: cannot create $_GT for the text file." >&2; exit 1; }
_EX=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "$(dirname "$_EX")" && { grep -qxF '/.gstack/tmp/' "$_EX" 2>/dev/null || echo '/.gstack/tmp/' >> "$_EX"; }
TITLE_FILE=$(mktemp "${_GT:?}/pr-title.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "TITLE_FILE: $TITLE_FILE (name: ${TITLE_FILE##*/})"
```

Write the text into each printed file with your file-write tool (Claude Code's Write tool needs a Read of the empty file first), exactly as it should appear. The text never goes into a shell command, heredoc or quoted argument. If a write fails or is refused, do not send: print the cause, the file path and the command below for sending by hand.

1. For an existing open PR/MR (not Step 6.5's early PR, which takes item 2), fill the file from the platform (Step 5's `EARLY_DRAFT_PR` draft also takes item 2), substituting the
   printed name, the matched number and `NEW_VERSION`; no title text passes through you:
   ```bash
   TITLE_FILE="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/<title-file-name>"
   gh pr view <pr-number> --json title -q .title | ~/.claude/skills/gstack/bin/gstack-pr-title-rewrite.sh <new-version> --stdin > "$TITLE_FILE" || exit 1
   ```
   GitLab reads `glab mr view <pr-number> --output json | jq -r .title` into the same pipe.
2. For a new PR/MR, write `v<NEW_VERSION> <plain change>` into the file with your file-write tool, adding
   ` (<issue code>)` at the end when the work has one. The front says in everyday words what changed for
   someone using the project ("Stop gstack from hitting GitHub's rate limit while it waits on PRs (GST-1713)")
   and names what the user gets, not the mechanism; no `<type>(<scope>):` prefix, no tracker code, lane or Captain name, and none of the repository's
   coined terms before that trailing group (docs/ship-policy.md#plain-titles).
3. Every created or updated title MUST start with `v$NEW_VERSION `; check the file with
   `grep -Eq '^v<new-version>( |$)' "$TITLE_FILE"` and never publish an unprefixed title.
4. **NO_VERSION:** replaces items 1-3: keep an existing title (the platform title
   piped straight into the file, except Step 5's `EARLY_DRAFT_PR` or Step 6.5's early PR which write a fresh plain title), or write `<plain change>[ (<issue code>)]`; no version prefix.
5. **Plain title:** run `~/.claude/skills/gstack/bin/gstack-plain-title check --title-file "$TITLE_FILE"`. On
   `refused=<n>`, rewrite the file's front in everyday words (each `PLAIN_TITLE:` line names the word) and
   rerun until `ok`, `exempt` or `none`; an existing PR's title is rewritten the same way. Then
   `gstack-plain-title check --branch "$(git branch --show-current)" --mode warn` and print its last line;
   a pushed branch is never renamed.

Save the title file name for Step 19.

---

## Step 19: Create PR/MR

Recheck Step 18's PR/MR lookup and record it. Errors or ambiguous matches STOP publication.
If the open PR/MR or title changed, repeat Step 18's identity/title preparation,
then return here for a new lookup and a fresh body before publishing.

### Resolve Linked Spec before composing the body

1. Resolve the archive directory and branch:
   ```bash
   GSTACK_STATE_ROOT=$(~/.claude/skills/gstack/bin/gstack-paths --get GSTACK_STATE_ROOT); : "${GSTACK_STATE_ROOT:?gstack-paths failed; reinstall with ./setup or /gstack-upgrade}"
   SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG)
   CURRENT_BRANCH=$(git branch --show-current)
   SPEC_ARCHIVES="$GSTACK_STATE_ROOT/projects/$SLUG/specs"
   ```
2. Read archive frontmatter as data, never shell source. Select an exact
   `spec_branch` match to `CURRENT_BRANCH`; among matches use the newest
   `spec_filed_at`. Never infer an issue number from a branch name. If no readable
   match or positive integer `spec_issue_number`, omit only `## Linked Spec` and
   continue composing the PR. Resolve ambiguous matches before linking an issue.
3. Compare that spec's acceptance criteria with Step 8's results. Only fully
   completed Step 8 plan scope permits `Closes #N`, with every spec criterion
   verified. Partial, deferred, failed, dropped or unverified scope uses `Linked to #N`
   and names the remaining work; never auto-close it. Include the archive filename
   and `spec_filed_at`, not a private absolute path; `gstack-post` scans them with the body.

### Issue links

Run `~/.claude/skills/gstack/bin/gstack-issue-links --base <base> --out .gstack/tmp/issues.json`, adding
`--issue <n>` per issue the user named as fixed, `--ci-run <id>` per failing CI run, and `--host <platform>` only if auto-detection stops on an unrecognized host (on GitLab, add `--no-auto-links`). Interactive:
ask once about its `(promote: fix #N)` references (each `fix #<n>` reply adds `--issue <n>`), and add
`--supersedes <n>`/`--credit <n>` for a `Related:` PR only when the owner confirms; rerun after any change.
The completion message lists unpromoted candidates, `Related:` lines and any `ISSUE_LOOKUP_FAILED`.

### Capy

Run `[ "${GSTACK_CAPY:-}" = 1 ] && echo 'CAPY_PR: on' || echo 'CAPY_PR: off'`. On `CAPY_PR: on`, read
`~/.claude/skills/gstack/ship/sections/capy-pr.md` now: `## What changed`, `## Why` and `## Blast radius`
lead; `## Approvals` goes into the Agent notes. On `CAPY_PR: off`, skip it.

The PR/MR body should contain these sections (never reuse a prior run's body). The front is for people,
the end is for machines (docs/writing-prs.md): the body opens with at most three plain lines and 600
characters, with no heading above them: what changed for someone using the project, why (the README goal it
serves, or the user-visible benefit), and anything the reader has to do. Everything else goes under a `## `
heading, which gstack-post folds into a collapsed section on publish, each thing said once, with long logs
and review output linked rather than pasted. Tracker codes, receipts, approval and Plan lines, review-loop
and gate lines and every other machine-read line go only in the closing Agent notes section, never above it,
and so do in-house words such as the ones docs/writing-prs.md lists.

```
<Up to three plain lines, 600 characters in all: what changed for a user; why (the README goal it
serves); and what the reader has to do, or "Nothing to do".>

## What changed
<Open with the problem in the user's words (what they hit, saw or asked), then the fix
and what they get now; themes from `git log origin/<base>..HEAD --oneline` after that,
minus VERSION/CHANGELOG bookkeeping. Never an inventory or a commit list. BAD: "Adds
gstack-prose-lint, wires Steps 13 and 19, refreshes the goldens." GOOD: "Nobody reads a
CHANGELOG entry twice, so autopilot words shipped every release. /gstack-ship now lints the entry
before the commit and names each line to rewrite.">

## Blast radius
<One or two sentences: what else the change touches (callers, consumers, generated
files, hosts) and the one fact that makes that safe, with the rung of the evidence
ladder the fact reached (file:line read, walked failure path, script ran, repro).>

## Test Coverage
<Only when Step 7 ran or found gaps; otherwise omit (the Tests section says what ran).>
<coverage diagram from Step 7, or "All new code paths have test coverage.">
<If Step 7 ran: "Tests: {before} → {after} (+{delta} new)">
<If Step 7 ran: "Coverage: {X}% value-weighted ({Y}% including {W} weakly covered paths)">
<If Step 7 ran: "Test value: {K} tests written, {R} rejected by the authoring gate, {E} existing tests extended, {W} paths weakly covered (weak = ★, gate-failing or unrated)." Use the singular noun for a count of 1 ("1 test written", "1 existing test extended", "1 path weakly covered").>
<Weak paths and leftover gaps as proposed tests with value cards; each regression test's
"Regression proof — fails at HEAD · passes at base · passes after fix" line; Test value
details for cards whose file type has no known comment syntax.>
<One line per Step 5 lane: "Tests ran: <lane> N" from its receipt's `tests_ran`, or
"Tests ran: <lane> count unavailable" when the runner summary was not recognised. A
ZERO-RUN lane never reaches this body unresolved.>
<If a `.gstack/e2e.json` suite ran in Step 5, append the output of
`~/.claude/skills/gstack/bin/gstack-e2e-receipt summarize <verified-receipt.json> --head HEAD`
bound to the verified Step 5 receipt path and digest (never re-resolved from a mutable pointer).>

## Pre-Landing Review
<findings from Step 9 code review in plain words, or "No issues found."; link long review output instead of pasting it.>
<In the Agent notes section, never here: Step 9.4's `REVIEW_LOOP:` line, each `Ruled note: …` line `gstack-approvals rulings` prints, verbatim: a finding the owner ruled a disclosed note,
with its ruler and reason; each `Gate disposition: …` line `gstack-approvals dispositions` prints, verbatim; finish's `MECHANICAL: x` as `Mechanical retake: x` and its `UID_SIDECAR: x (beside y)` as `Godot UID sidecar: x (beside y)`. `gstack-ship-receipt write --body` refuses a body missing one.>
<Gate edits: in the Agent notes section, Step 9's latest `Gate edits:` line verbatim — `none detected (...)`,
`N listed, M read, K findings — J kept, R restored, O open`, `partial (...)` or
`UNAVAILABLE — ...`; never `none detected` for partial or UNAVAILABLE. Under it, each
kept finding's `gate`, path and `reason`, and each open finding's `gate` and path.
Identity and reason only; no hunk text.>
<A security finding (category security, auth, secret or red-team) never appears anywhere in the body by path, line or reason, and on the gate line above a security gate finding shows only its `gate`: use the redacted line gstack prints ("security finding, details recorded privately") and put the details in your private report (docs/ship-policy.md#security-findings-stay-private).>
<Outside review: its verdict; `unverified` or `unavailable` is listed as missing coverage with its reason, never as passed.>

<Step 9.4's saved `## Deferred findings` and `## Review notes` sections, verbatim, as their own
sections here; omit each when empty. References only: never a closing keyword.>

## Exploratory QA
<Step 9's current surfaces/charters, reproducers, approved regressions and red/green
proof, fixes and blocked/inconclusive/not-run coverage. Never present stale or
unavailable results as passing.>

## Design Review
<If design review ran: "Design Review: static (no preview declared). Design-lite: N findings — M auto-fixed, K skipped. AI Slop: clean/N issues." The receipt's `design` field says the same; no rendered /design-review runs inside /gstack-ship yet.>
<Detector: "clean" | "N findings (rule-id, rule-id)" | "not installed" | "not cached" | "off" — the state the probe printed; rule ids and counts only, finding text and snippets never reach the PR body.>
<If no frontend files changed: "No frontend files changed — design review skipped.">

## Eval Results
<If evals ran: suite names, pass/fail counts, cost dashboard summary. If skipped: "No prompt-related files changed — evals skipped.">

## Review bot comments
<Step 10 complete: list comments with their bot and [FIXED] / [FALSE POSITIVE] / [ALREADY FIXED], or "No review bot comments." for a successful empty fetch.>
<Step 10 unavailable: include `Review bot triage: UNAVAILABLE (dispatch failed)` and the actual reason.>
<Step 10 no_pr: omit this section.>

## Scope Drift
<If scope drift ran: "Scope Check: CLEAN" or list of drift/creep findings>
<If no scope drift: omit this section>

## Plan Completion
<If plan file found: completion checklist summary from Step 8>
<If Step 8 printed the not-run line: that line verbatim.>
<If plan items deferred: list deferred items>

## Linked Spec
<Closes #N only when the Linked Spec check above permits it; otherwise
"Linked to #N (partial delivery — not auto-closing)" with remaining work and
"Close #N manually after follow-up lands." Include archive filename and filed date.
Without a valid match, omit this entire section.>

## Issues
<Issue links stdout, verbatim; omit on ISSUE_LINKS: none.>

## Verification Results
<Step 8.1 obligations executed at Step 9: N PASS, M FAIL, K BLOCKED, J NOT RUN,
not-applicable reasons, unresolved obligations and accepted deferrals.
Unavailable/inconclusive is never PASS.>

## TODOS
<If items marked complete: bullet list of completed items with version>
<If no items completed: "No TODO items completed in this PR.">
<If TODOS.md created or reorganized: note that>
<If TODOS.md doesn't exist and user skipped: omit this section>

## Documentation
<Embed Step 14.5's vetted nonempty `documentation_section` for this invocation:
its saved section file, inserted unchanged by the compose block's `DOCS_SECTION_FILE` lines.
A blocked audit shipped under a user exception has no section file: state its
blocked status, scope and exception here and drop the block's `DOCS_SECTION_FILE` guard
and its `cat -- "$DOCS_SECTION_FILE" && echo &&` step. The exception is one line,
word for word as Step 14.5 saved it in `.gstack/tmp/docs-audit.json`:
`Documentation exception: accepted by <accepted_by> <date> via <via>: <reason>`;
the receipt write below refuses (`DOCS_AUDIT_BLOCKED`) when the body lacks it.>
<Always include the status and reviewed scope: updated, current, or blocked with the actual user's named risk exception. Never omit this section or reuse another invocation's audit.>

## Tests
- [x] <Each executed test command>: <observed passing summary>

<!-- gstack:agent-notes -->
<details><summary>Agent notes</summary>

<Machine-read lines, last: "🤖 Generated with Claude Code", `Refs <issue codes>`, the `## Approvals` output (Capy) with its Plan line,
and the Pre-Landing Review section's `REVIEW_LOOP:`, `Gate edits:`, `Ruled note:`, `Gate disposition:`, `Review-loop exception:`
and exception lines. `gstack-ship-receipt write` adds the receipt here; never type it.>

</details>
```

#### Compose the body, then publish through gstack-post

The PR body is world-readable on a public repo. `gstack-post` scans the exact title
and body bytes it sends and passes them to `gh`/`glab` as arguments, so there is no
separate scan here. Wrap any Codex / review bot / eval output sections in
tool-attributed fences (` ```codex-review ` / ` ```review-bot `) so the scanner
WARN-degrades the example credentials those tools quote instead of blocking the PR
(a live-format credential inside the fence still blocks).

Write the body from above into two private files, with plain `## ` headings (gstack-post folds them;
never write `<details>` by hand): the first through the `## Documentation` heading line, the second
from `## Tests` on, ending with the Agent notes section.

```bash
_GT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp"
mkdir -p "$_GT" && chmod 700 "$_GT" || { echo "Not sent: cannot create $_GT for the text file." >&2; exit 1; }
_EX=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "$(dirname "$_EX")" && { grep -qxF '/.gstack/tmp/' "$_EX" 2>/dev/null || echo '/.gstack/tmp/' >> "$_EX"; }
BODY_TOP_FILE=$(mktemp "${_GT:?}/pr-body-top.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "BODY_TOP_FILE: $BODY_TOP_FILE (name: ${BODY_TOP_FILE##*/})"
BODY_REST_FILE=$(mktemp "${_GT:?}/pr-body-rest.XXXXXX") || { echo "Not sent: mktemp failed in $_GT." >&2; exit 1; }; echo "BODY_REST_FILE: $BODY_REST_FILE (name: ${BODY_REST_FILE##*/})"
```

Write the text into each printed file with your file-write tool (Claude Code's Write tool needs a Read of the empty file first), exactly as it should appear. The text never goes into a shell command, heredoc or quoted argument. If a write fails or is refused, do not send: print the cause, the file path and the command below for sending by hand.

In a new shell, restore Step 14.5's saved section file path as `DOCS_SECTION_FILE`
and substitute the printed names. The block deletes both drafts; to change the body,
write fresh ones.

```bash
: "${DOCS_SECTION_FILE:?Restore the saved Step 14.5 section file path before composing}"
PR_BODY_FILE=$(mktemp "${TMPDIR:-/tmp}/gstack-pr-body.XXXXXX") || { echo "ERROR: mktemp failed — cannot compose the PR body; refusing to publish." >&2; exit 1; }
BODY_TOP_FILE="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/<body-top-file-name>"
BODY_REST_FILE="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/<body-rest-file-name>"
[ -s "$BODY_TOP_FILE" ] && [ -s "$BODY_REST_FILE" ] || { echo "Not composed: $BODY_TOP_FILE or $BODY_REST_FILE is empty, so the body was never written. Write both, then rerun." >&2; exit 1; }
~/.claude/skills/gstack/bin/gstack-prose-lint "$BODY_TOP_FILE" --sections 'Why,What changed,Blast radius' --gate >&2 || { echo "Not composed: fix what gstack-prose-lint printed above (a PROSE: line is a sentence to rewrite in the draft; a usage line means the draft lost a heading), then rerun." >&2; exit 1; }
~/.claude/skills/gstack/bin/gstack-plain-title check --body-file "$BODY_TOP_FILE" >&2 || { echo "Not composed: rewrite what the PLAIN_TITLE: and PLAIN_BODY: lines above name (at most three plain lines before the first ## heading, no listed word above the Agent notes section), then rerun." >&2; exit 1; }
{ awk 1 "$BODY_TOP_FILE" && cat -- "$DOCS_SECTION_FILE" && echo && awk 1 "$BODY_REST_FILE"; } > "$PR_BODY_FILE" || exit 1
rm "$BODY_TOP_FILE" "$BODY_REST_FILE"
echo "PR_BODY_FILE: $PR_BODY_FILE"
```

Handoff record first (identifiers survive truncation). Write Step 16 stage 4's
per-lane counts (`{"<lane>":{"pass":N,"fail":N,"skip":N}}`) to
`.gstack/tmp/ship-gate.json` with your file-write tool, then:

```bash
rm .gstack/tmp/review-loop.json 2>/dev/null || true
NS=$(~/.claude/skills/gstack/bin/gstack-no-stop list | sed -n 's/^NO_STOP_FILE: //p'); [ -s "$NS" ] || NS=
~/.claude/skills/gstack/bin/gstack-review-scope summary --since "$REVIEW_SINCE" --no-ledger --out .gstack/tmp/review-loop.json &&
~/.claude/skills/gstack/bin/gstack-ship-receipt write --pr <pr-number> --run <SESSION_ID> --base <base> --gate @.gstack/tmp/ship-gate.json --pregate .gstack/tmp/pregate.json --issues @.gstack/tmp/issues.json --review-loop @.gstack/tmp/review-loop.json --docs @.gstack/tmp/docs-audit.json $([ -s .gstack/tmp/targeted.json ] && echo --review-targeted @.gstack/tmp/targeted.json) $([ -s .gstack/tmp/outside-voice.json ] && echo --outside-voice @.gstack/tmp/outside-voice.json) ${NS:+--no-stop "@$NS"} --body "$PR_BODY_FILE"
```

`--outside-voice` binds the record a clean `verify --outside-voice-out` saved (crew/docs/troubleshooting.md#outside-voice-record-withheld).

If write refuses `review_targeted` for a docs claim added after the read, rerun Step 9's plan with `--range-base <its head>
--targeted-ran <its targeted_patch_id>`; on `NEXT: targeted`, run that one reader (`pass`, its voices stage,
`verify --targeted-out .gstack/tmp/targeted.json`) and write again.
If write refuses `RECEIPT_DOCS_AUDIT_READ` (Step 14.5 edited a doc the review read), run its one scoped reader without asking:
it is not a review round and needs no ruling. Give one reader the packet it names, save the clean record it prints the
shape of outside the worktree, and write again with `--docs-audit-read <record>`; a finding goes to the lane's Captain.
A Step 5 red-base pause adds `--base-red <pause file>` (a conditional receipt the queue
refuses, `QUEUE_RECEIPT_CONDITIONAL`). `--docs` reads the record Step 14.5 saved (`{status, scope[, exception]}`): the
receipt carries it as `docs`, and a `blocked` status without the owner's exception,
or a body missing the exception line, is `DOCS_AUDIT_BLOCKED` with nothing written.
There is no review-loop exception (GST-3562 part 4). After the round cap, a blocker goes to the lane's Captain,
whose ruling is a ruled note (below); never a prose line under `REVIEW_LOOP:`.
A finding the owner rules a disclosed note instead of a fix is closed only by the owner's
`gstack-approvals rule`, recorded outside this run, never by this run or a review-log field
(docs/ship-policy.md#ruled-notes); the receipt lists each one as `ruled_notes`.
When `gstack-review-dispatch verify` printed `REVIEW_EXCLUDE_RECORD: digest=<d>`, add `--review-exclude <d>`
and the last Step 14.5 audit's `--docs-post <audit-id>-post.json` and `--docs-pre <its Prepare snapshot>`; a digest that no longer matches HEAD is
`RECEIPT_INVALID field=review_exclude`: rerun the review, not the write, unless only the docs audit's
files under `review_exclude_paths` changed it, which `--docs-post` binds (`REVIEW_EXCLUDE_DOCS_AUDIT:`).

The summary reads this branch's review log for the invocation's passes (its
`REVIEW_LOOP:` line is the one the Pre-Landing Review section carries). Here every
finding reaches a row through Step 9.4 or Step 11's own row; a blocker still `open` there
makes write refuse (`RECEIPT_BLOCKER_OPEN`). A run whose readers were collected by
`gstack-review-dispatch` (ship/DRIVER.md) passes `--run <run dir>` instead. The `&&`
matters: a summary that refuses (no pass matched `REVIEW_SINCE`) must not let `write`
record a stale or empty loop file.

Add `--receipt .gstack/tmp/tree-receipt.json` only when Step 16 wrote it (gate-ahead).
New PR/MR: omit `--pr`, then rerun with the number after creation and repost the body.
Its `SHIP_RECEIPT:` line opens the completion message. The posted receipt is what
`gstack-ship-queue ready`, `train build` and `verify --train` require (`QUEUE_RECEIPT_MISSING`,
`QUEUE_RECEIPT_STALE`, no flag around them), so /gstack-ship runs before every READY and after any
push. `RECEIPT_INVALID` names the bad
field: fix that input file and rerun; nothing was written. `ISSUE_LINKS_MISSING`: add
the named line under `## Issues` and rerun. `PREGATE_STALE` means rerun
`gstack-pregate` on the stamped tree; `PREGATE_REMOTE_UNCLEARED` needs
`gstack-pregate clear` with the run URL. Both stop publication.

In each block below, restore the literal `PR_BODY_FILE` path and substitute Step 18's
title file name; `gstack-post` detects GitHub or GitLab from the remote and the repo's
visibility (an unavailable lookup, including on GitLab, uses the scanner's
public-strict policy). Never re-render the body: every retry sends the same files.

**Existing open PR/MR** (`<pr-number>` from the recheck):

```bash
TITLE_FILE="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/<title-file-name>"
~/.claude/skills/gstack/bin/gstack-post pr-body <pr-number> --body-file "${PR_BODY_FILE:?restore the composed body path}" && \
~/.claude/skills/gstack/bin/gstack-post pr-title <pr-number> --title-file "$TITLE_FILE"
```

It updates the body, then the title, retries a retired-GraphQL edit through REST and
reads the title back. Then resolve the draft state from Step 9's gate findings:

1. Step 5 (`EARLY_DRAFT_PR`) or Step 6.5 opened this PR as an early draft, the user did not ask for a draft, and no
   gate finding is `open`: mark it ready now with `gh pr ready <pr-number>` (on Capy, with the host's PR tool instead).
2. Step 5 (`EARLY_DRAFT_PR`) or Step 6.5 opened it as an early draft (recorded `EARLY_DRAFT_PR` or `EARLY_PR`) and any gate finding is `open`: leave it a
   draft; print `Draft kept: Gate edits: N open` and the open findings' `gate` and path.
3. The PR was already ready (not a draft) and any gate finding is `open`: publish only
   under Step 17's recorded human authorisation (option B there); the body already
   carries the `Gate edits: N open` banner. Without that record, STOP here and report.

Print the existing URL and continue to Step 20; skip the create command below.

**No open PR/MR:** add `--draft` when any gate finding is `open` (a later agent never
infers approval from the PR existing; the human marks it ready after dispositioning
the open items). Otherwise create it ready:

```bash
TITLE_FILE="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/<title-file-name>"
~/.claude/skills/gstack/bin/gstack-post pr-create --base <base> --title-file "$TITLE_FILE" --body-file "${PR_BODY_FILE:?restore the composed body path}"
```

With open gate findings the same command carries `--draft` before `--title-file`.

Branch on the exit code of either block:
- **0** posted. If `pr-body` printed `kept` sections, open each in the PR: keep one a person
  wrote. One an earlier /gstack-ship run wrote is stale: put the live body (it keeps the run history)
  minus those sections in `$PR_BODY_FILE`. Read the live body again: if it changed, stop and report;
  else rerun the body command with `--replace`. When unsure, keep it and name it in Step 22's report. Then remove `$PR_BODY_FILE` and the title file.
- **4** nothing was posted, title and body checked in one pass. For each `PLAIN_TITLE:` line, rewrite the
  title file's front the way it says (Step 18 item 5); for each `PLAIN_BODY:` line, rewrite `$PR_BODY_FILE`
  the way it says (docs/troubleshooting.md#plain-body-refused). Then rerun the same block.
- **1** HIGH finding: BLOCKED — do not publish. Rotate and redact at the source, then
  compose fresh files.
- **2** MEDIUM findings, printed as `RULE:` lines with a `TOKEN:`. AskUserQuestion per
  finding (sterner on public repos, no batch acknowledge). PII offers auto-redact:
  write `~/.claude/skills/gstack/bin/gstack-redact --from-file "$PR_BODY_FILE" --auto-redact <ids>`
  output back into the body file and rerun the block, which scans again. Only when the
  user accepts the findings unchanged, rerun the same block with
  `--confirm <confirm-token>` added to the command that printed it; any edit needs a new token.
- **64** with stderr saying the current body holds a title `more than once`: nothing was
  posted. STOP and report the duplicated titles; never rerun with `--replace` yourself,
  since a human picks which copy stays (docs/troubleshooting.md#gstack-post-pr-body-merge).
- **3** `gh`/`glab` failed, or any other **64** (no usable remote or CLI): print the error, branch,
  remote URL and the block to post by hand. Do not stop — the code is pushed — but never
  report a PR that was not created; Step 22 ends `status=refused`. With open gate findings,
  also say the gate edits were not disclosed and leave the Step 16 open-items report
  in the invocation record; never report the disclosure as done.
- Any other exit errors: it blocks publication until its cause is fixed.

**Output the PR/MR URL** — then proceed to Step 20.

---
