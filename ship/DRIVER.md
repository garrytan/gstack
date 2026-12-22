<!-- AUTO-GENERATED from ship/DRIVER.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
# /gstack-ship driver

Read this (not `ship/SKILL.md`) for `/gstack-ship` (`SESSION_KIND: unattended`) in the PR thread, never a subagent. Bins `<root>/bin/`; source `. <GSTACK_LAUNCH_FILE>` (no `export $(...)`/`env`/`printenv`/bare `set`).

**Rules.** Each phase below is one call: `gstack-ship-phase run --dir <run dir> --phase <n> --record <rec> -- <cmds>`
runs its bins, reads, dispatches and waits, returning only result lines and reader
outputs verbatim. Model keeps judgment, fixes, CHANGELOG, PR prose, gates, report.
`STOP:` (exit 3) stops the call; `NEXT:` names the next act. Read sections only when sent, never
up front. A STOP or decision this file does not cover: read `ship/SKILL.md` at that step, return. Unattended: take rec options (logged); gates/approvals stay pending and end the run, except `gstack-no-stop`. Record (`--record`, write its six headings at Phase 1): **Checks** (Phases 2-4: lanes, pregate, evals, `Coverage:` and Step 8's `--audit` line), **Decisions** (any phase: Q&A), **Reviews** (Phases 3-5: plan, tokens, `Pre-Landing Review:`, `Gate edits:`, tree), **Release** (Phases 5-7: version, CHANGELOG, commits), **Documentation** (Step 14.5), **Next steps** (every phase).

**Reviewers are the sections' own.** Every reviewer brief, severity/confidence rule and gate comes verbatim from its section; this file never shortens a reviewer's brief. A blocking reader's prompt is its `gstack-review-dispatch render` file, unchanged; findings reach `merged.jsonl` only via `collect`; `judge` refuses a drop or downgrade. Audit readers cannot block (here only 14.5 runs): low effort on `AUDIT_MODEL:`, 14.5 once; findings go to the PR body.

**Calls.** One pass with no fixes is 9 calls: Phases 1-8 and the report; at most 12 with STOP/repeat, plus a keep-alive per 200 s waited under ~80 min (longer: one wait; no 10-15m polls).

**Budget: start and close only.** `gstack-ship-budget start --mode observe` logs start, Step 22 `close` end (R and C are host readings; Capy: `cost.tokens`, `cost.credits`). No note per program, no check per step, no reservation, no meter-only call, no handoff. No default cap; the pass note keeps the reader pair (`--dispatched-at <R>
--dispatched-credits <C> --readers <n>`) and, under explicit `--token-cap`, `verdict=stop`: the one stop check (audit evidence first; never an owner picker).

**Waits.** No call waits past 200 s: a program returns what still runs 200 s after its first line; the next
call resumes the poll. Lanes, pregate, `finish` run in background; after a restart, rerun the same command. Never end the turn while
readers run. Never hand-poll subagent_list/subagent_get/pr_get_checks across turns: use one wait for ops/CI or the pass program. A small waiting child saves nothing. Elapsed clock is observational (`CLOCK:`, never stops). Returns:
≤32 KB per program; split longer reads at headings, each byte once, before first use: phase programs
end with `gstack-ship-parts next --run <run dir> --phase <n+1> --room <32000 - its output>`; on
`NEXT: parts` run it alone.

**One program per pass.** Each review pass, Step 11 and the Step 14.5 audit is one program, and the
parent makes no other call while it runs: (1) `gstack-review-dispatch pass`: `gstack-review-plan --base <base>`
with Step 9's plan flags, then its staged manifest (Step 14.5: one reader, `docs`); (2) `gstack-review-log --start
<skill>` once per row the step logs (`mark --log-start`); (3) `BEFORE`; (4) `sent` (`BRIEF_MISMATCH` voids it), then one
subagent per reader on its rendered file;
(5) a poll until every reader settles (status `done` or `failed`, or a final summary; a fresh `idle`
has not run); (6) `note` with the reading pair; a later batch (the Red Team,
on the specialists' collected lines) repeats (3)-(6); (7) the collect: return only each reader's
final output and status, via `collect`; it never walks the dispatch steps call by call.

## 1. Load: Step 0

Install check, this file. Once local tests pass, open the PR and run `/gstack-ship` once against live CI and PR review instead of looping repeated local pre-PR multi-role review passes.

## 2. Preflight, tests, evals and reads: Steps 0.9, 1, 2, 3, 4, 5, 6, 6.5, 10

`gstack-ship-budget start --record <rec> --mode observe [--token-cap <n>] --reading R --credits C`, then
`gstack-ship-preflight --base <base> --run <run dir name> --lane <label>=<test command>...`. `CARRY: carried` ends the run on its `GSTACK_RESULT:`
line. `ship_lanes_from`: parent pushes early (`sections/tests.md#ci-carry`). Lane passes on `tests_ran: N`, exit 0 (`0` = ZERO-RUN; `unknown` = count unavailable).
In-branch fails stop; after repair rerun `--tests-only`.
`requires-remote` needs `gstack-pregate clear` before Step 18. Prompt/eval edits: eval selector + pre-merge (detached >30m); else `evals: none affected`.
Auto-escalate (opt-in, default off): `gstack-models classify --git-diff --base origin/<base> --builder-provider <p>` (keep review plan's outside voice; `review_model_id` if `review_cross_family`, explicit `--cap-usd` if set). Step 6.5 runs only if `gstack-greptile-early detect` finds
Greptile. Then `gstack-ship-preflight --audit --base <base> --out <run dir>` writes the diff once
(`CONTEXT:`) and the TODOS.md items on touched paths (`TODOS:`); prints the coverage map,
plan candidates and `READER: coverage=<needed|none> plan=<needed|none>`; Phase 3 never runs the coverage reader; the plan reader only on `plan=needed`.
A plan agreed only in conversation reads `plan=none`: before `--audit`, write it to `.gstack/plans/<branch>.md` naming the branch.
Never read TODOS.md or the full diff into the parent. A `PERSIST:` hint never replaces Step 9.

## 3. Audits and review: Steps 7, 8, 9, 9.1, 9.2, 9.2.1

One program: `--audit`'s lines and the pass (above): Steps 9-9.2 from `sections/review-army.md` as written. Skipped: the Step 7
reader (`sections/test-coverage.md`, GST-3562 K); on `plan=none` also Step 8's (`sections/plan-completion.md`) and 9.2.1 (L), else
both run as written. `Coverage:` and Step 8's line come from `--audit`.

## 4. Judgment: Steps 8.1, 8.2, 9.3, 9.4 and Step 11

On `plan=none` Steps 8.1, 8.2 and 9.2.1 are skipped (L). The core checklist, Steps
9.3, 9.4 and the repeat decision as written (`JUDGMENT: ok` before any fix), fixes and persistence in
one program. Prints `Pre-Landing Review:`, `Gate edits:`. `NEXT: stop` stops; `full`
(round 2+): one program runs the failing test, fix, `--tests-only` and Phase 3, each gated (`diffBase` RANGE_BASE on `full` R2+ only; uncapped by round count,
`NEXT: stop` stops on repeated identical findings, ineffective fix loop, scope drift, or explicit spend/human stops); `done` or `voices`: that program runs Step 11 from
`sections/adversarial.md` as written (above), only the last full-pass plan's voices (none:
`ADVERSARIAL: skipped (review plan)`).

## 5. Voices, bind and version: Steps 11, 11.5, 12

Judge the voices; missing outside coverage is `unavailable`, never clean; queued fixes rerun Phases
3-4 (unless stopped). On `REVIEW_BLOCKED:`: `stop --ledger <f>` + `result` (no receipt). Then `gstack-review-dispatch verify` (`VERIFY: clean`) and `gstack-review-read`: Step 9 and 11 native rows (or `CURRENT` freshness
after a planned skip) agree on one tree; save it (or `--stop`'s) + base `<b>`.
`gstack-ship-release version --base <base> [--bump micro|patch] --why '<line>'`; MINOR, MAJOR, `BUMP_ANSWER_REQUIRED`:
approvals; `VERSION: skipped|kept`: no write.

## 6. Notes and documentation: Steps 13, 14, 14.5

Step 13: user entry where `NEXT:` says;
`gstack-prose-lint <it> --base origin/<base> --gate` until `PROSE_LINT: ok`. Step 14 is skipped (L). Step 14.5, every ship: read `sections/documentation.md` and run its audit as written, as
one program (above), then `gstack-ship-receipt docs-caps --base <base>`; print `Documentation:`.
One re-audit at most. Edit discovered docs only, never `SKILL.md`/`.tmpl` (new round).

## 7. Release: Steps 15, 16, 17

Commit bisectably; `gstack-ship-release finish --base <base> --reviewed-tree <t> --reviewed-base <b>
--docs-post <post> --lane ... [--build <cmd>] --trailer '<t>' [--plan <line>]`: `PLAN:`, `ROUTE:`, `DOCS:`, `EVIDENCE:` (FRESH;
STALE or MISSING reruns once), `PREGATE:`; print them, the last `Gate edits:` and each `tests_ran`. Unattended (`UNATTENDED_SHIP:`): skip Step 17 push and guard block (`HOOK_STATE:`, `HOOKS_IN_GIT_DIR:`, `PREPUSH_PROMPTED:`); `gstack-ship-release push` refuses (`PUSH: failed`). Never force-push. After parent push, `EVIDENCE: DEFERRED` runs `accept` (`NEXT:`); final-head repo gates run with CI.

## 8. Publish: Steps 18, 19, 19-C, 20, 21, 22

- Step 18: the open-PR lookup; a plain `v<NEW_VERSION> ` title (`gstack-plain-title check`). `UNATTENDED_SHIP:` updates an open PR at HEAD only (no push/`pr-create`), else Step 18-H.
- Step 19 body: plain lead, `sections/pr-body.md`, led under `CAPY_PR: on` (Step 19-C) by What changed/Why/Blast radius; Agent notes last (receipt, `gstack-approvals render --plan`, `REVIEW_LOOP:`). `gstack-prose-lint <top> --sections 'Why,Summary,Blast radius' --gate`; `gstack-issue-links`; `gstack-review-scope summary --since "$REVIEW_SINCE" --run <dir> && gstack-ship-receipt write --pr <n> --run <run dir name> --base <base> --gate @<f> --pregate <f> --issues @<f> --review-loop @<f> --docs @<f> --budget-record <rec> [--review-exclude <d>] [--outside-voice @<f>] [--review-targeted @<f>] --body <body>`; `gstack-post pr-body` and `pr-title` (open PR at pushed HEAD only; no `pr-create`). `SHIP_RECEIPT:` opens your report.
- Steps 20-21 are skipped (L; no /retro row).
- Step 22: `gstack-ship-budget close --reading R --credits C` (report `BUDGET_FINAL:`, `BUDGET_TIMELINE:`, any `METER:` line), then `gstack-ship-receipt result --pr <n>`: `GSTACK_RESULT: skill=ship status=complete head=<sha> run=<dir>`. Merge queue: `gstack-ship-queue ready --pr <n> [--screen|--no-screen]` at pushed head; paste output.

## Where each STOP sends you (paths under `<root>/ship/`)

- `merge conflicts`: `sections/preflight.md#step-3-merge-the-base-branch-before-tests`
- `NEXT: carry route`: `sections/preflight.md#step-1-pre-flight`
- `DISTRIBUTION: candidates=`: `sections/preflight.md#step-2-distribution-pipeline-check`
- `APPLE:` with a store ask: `sections/apple-release.md#apple-app-store-release`
- `pregate fail` or `incomplete`: `sections/tests.md#step-5-run-tests-on-merged-code`
- a failed or zero-run lane: `sections/tests.md#test-failure-ownership-triage`
- a red eval or a failed free-suite shard: `sections/measure.md#measure-then-fix-loop-a-red-paid-eval-or-a-failed-free-suite-shard`
- Greptile found: `sections/greptile-early.md#step-65-early-greptile-pr-after-the-free-tests-pass`
- Step 10 with a PR: `sections/greptile.md#step-10-address-review-bot-comments-if-pr-exists`
- plan items NOT DONE or UNVERIFIABLE: `sections/plan-completion.md#gate-logic`
- `NEXT: stop`: `sections/review-army.md#decide-whether-to-repeat-step-9`
- a `REVIEW_SCOPE_*` refusal, the review-log row: `sections/review-army.md#step-94-fix-first-and-persistence`
- `REVIEW_BLOCKED:`, native incomplete, queued fixes: `sections/adversarial.md#finish-the-adversarial-phase`
- Step 11.5 mismatch: `sections/release-prep.md#step-115-bind-the-reviews`
- a `version` STOP: `sections/release-prep.md#step-12-version-bump-auto-decide`
- `Documentation: blocked` or a `DOCS_CAP:` over: `sections/documentation.md#blocked-recovery`
- finish: changed since review: `sections/verify-and-push.md#2-choose-the-change-route`
- finish: documentation inputs changed: `sections/verify-and-push.md#3-resolve-documentation-freshness`
- finish: build, lane or pregate STOP: `sections/verify-and-push.md#4-verify-the-frozen-candidate`
- a push STOP: `sections/verify-and-push.md#step-17-push`
- unattended, no open PR at HEAD: `sections/handoff.md#step-18-h-handoff-without-a-pr-automation-lanes`
- a receipt write or `gstack-post` refusal: `sections/pr-body.md#compose-the-body-then-publish-through-gstack-post`
- `verdict=stop` or `DELEGATE:`: `sections/budget-handoff.md#budget-and-context-handoff-read-when-a-cap-is-set-or-verdictdelegate-prints`
- `QUEUE_RECEIPT_STALE`: `../docs/ship-policy.md#ship-before-ready`
