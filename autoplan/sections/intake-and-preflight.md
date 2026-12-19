<!-- AUTO-GENERATED from intake-and-preflight.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Step 0: Detect platform and base branch

First, detect the git hosting platform from the remote URL:

```bash
git remote get-url origin 2>/dev/null
```

- If the URL contains "github.com" → platform is **GitHub**
- If the URL contains "gitlab" → platform is **GitLab**
- Otherwise, check CLI availability:
  - `gh auth status 2>/dev/null` succeeds → platform is **GitHub** (covers GitHub Enterprise)
  - `glab auth status 2>/dev/null` succeeds → platform is **GitLab** (covers self-hosted)
  - Neither → **unknown** (use git-native commands only)

Determine which branch this PR/MR targets, or the repo's default branch if no
PR/MR exists. Use the result as "the base branch" in all subsequent steps.

**If GitHub:**
1. `gh pr view --json baseRefName -q .baseRefName` — if succeeds, use it
2. `gh repo view --json defaultBranchRef -q .defaultBranchRef.name` — if succeeds, use it

**If GitLab:**
1. `glab mr view -F json 2>/dev/null` and extract the `target_branch` field — if succeeds, use it
2. `glab repo view -F json 2>/dev/null` and extract the `default_branch` field — if succeeds, use it

**Git-native fallback (if unknown platform, or CLI commands fail):**
1. `git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|refs/remotes/origin/||'`
2. If that fails: `git rev-parse --verify origin/main 2>/dev/null` → use `main`
3. If that fails: `git rev-parse --verify origin/master 2>/dev/null` → use `master`

If all fail, fall back to `main`.

Print the detected base branch name. In every subsequent `git diff`, `git log`,
`git fetch`, `git merge`, and PR/MR creation command, substitute the detected
branch name wherever the instructions say "the base branch" or `<default>`.

---

## Design Doc Check

```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null || true)
[ -n "$SLUG" ] || SLUG=$(basename "$(git rev-parse --show-toplevel 2>/dev/null || pwd)")
BRANCH=$(~/.claude/skills/gstack/bin/gstack-slug --get BRANCH 2>/dev/null || true)
[ -n "$BRANCH" ] || BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null | tr '/' '-' || echo 'no-branch')
DESIGN=$(~/.claude/skills/gstack/bin/gstack-design-doc-find "$SLUG" "$BRANCH")
[ -n "$DESIGN" ] && echo "Design doc found: $DESIGN" || echo "No design doc found"
```
If a design doc exists, read it; its problem statement, constraints and chosen
approach feed the pipeline.

## Prerequisite Skill Offer

When the design doc check above prints "No design doc found," offer the prerequisite
skill before proceeding.

Skip the offer and proceed with the standard review when the preamble echoed `SESSION_KIND` `spawned` or `headless`.

Say to the user via AskUserQuestion:

> "No design doc found for this branch. `/office-hours` produces a structured problem
> statement, premise challenge, and explored alternatives — it gives this review much
> sharper input to work with. Takes about 10 minutes. The design doc is per-feature,
> not per-product — it captures the thinking behind this specific change."

Options:
- A) Run /office-hours now (we'll pick up the review right after)
- B) Skip — proceed with standard review

If they skip: "No worries — standard review. If you ever want sharper input, try
/office-hours first next time." Then proceed normally. Do not re-offer later in the session.

If they choose A:

Say: "Running /office-hours inline. Once the design doc is ready, I'll pick up
the review right where we left off."

Read the `/office-hours` skill file at `~/.claude/skills/gstack/office-hours/SKILL.md` using the Read tool.

**If unreadable:** Skip with "Could not load /office-hours — skipping." and continue.

Follow its instructions from top to bottom, **skipping these sections when present** (already handled by the parent skill):
- Preamble (run first)
- AskUserQuestion Format
- Shared preamble (load first)
- Search Before Building
- Contributor Mode
- Telemetry (run last)
- Step 0: Detect platform and base branch
- Review Readiness Dashboard
- Plan File Review Report
- Prerequisite Skill Offer
- Plan Status Footer

Execute every other section at full depth. When the loaded skill's instructions are complete, continue with the next step below.

After /office-hours completes, rerun the complete **Design Doc Check** block above.
This is a fresh execution: the prerequisite may have created a design doc.
Read the resulting doc if found; otherwise continue the standard review.
Do not rerun the preamble or re-offer the prerequisite.

## Sequential Execution — Detailed Gates & Compaction Recovery

Keep ONE phase active, completing these gates in order:
1. Load its phase instructions and full skill/sections, recording complete Read ranges.
   On Claude Code, enter through a native `Read` of the installed phase driver,
   then use native `Read` for its methodology ranges. The driver Read is the
   guarded entrypoint. If denied, finish or repair the preceding phase and retry
   the same Read; changing file-loading tools does not satisfy the boundary.
2. Complete the phase's required preliminary work (CEO: all Step 0, including its
   Spec Review Loop and its amendment checkpoint), then create the fresh snapshot
   and dispatch its nativeDispatchPrompt unchanged.
3. Consume the native terminal result and apply the phase's failure policy, then
   consume enabled outside results. Complete the phase's remaining primary review
   sections after these results.
4. At the phase's exit, load its `phase-close` section afresh. Execute its numbered
   operations: prepare the current packet, Read it completely, reconcile it
   semantically, then SEND the parent completion message. Publication is its own
   operation; an earlier Read is not this close.
5. Only after the message has been sent may the driver load/create/dispatch the
   next phase. Then continue to the next phase's tool calls in the same turn;
   after Eng, proceed to final synthesis/approval. Use the declared skip rule for
   an inapplicable phase; do not load its review or close steps.

Phase notifications, skips included, are progress updates: never end the turn
or wait for a "continue" reply there.
A missing gate keeps the current phase open, even if a reviewer finished.
Read requests/self-reports and INPUT hashes do not prove uptake or review quality.
Never draft future-phase reviews or outputs. Headings/promises are not completion.

After compaction, reload current phase instructions/skill/sections, then
reconcile saved artifacts and sent conversation messages separately. If closing,
reload `phase-close` and resume its first incomplete numbered operation;
regenerate and reread the full packet when the implementation or accepted decisions changed:
- If a verified phase lacks its announcement, resume the close procedure at step 6 (Publish) before advancing.
- If its reviewer is pending, wait for that same reviewer.
- If native dispatch has not happened, finish any incomplete preliminary work before recovering a voice input.
  If the final voice input does not exist, create it after the preliminary gates.
  Read `snapshot.json` beside that final `<PHASE_INPUT>` and use its `nativeDispatchPrompt` unchanged.
  Never dispatch `<CEO_STEP0_CHECKPOINT>`: it is the stable amendment baseline, not current review input.
  `nativePrompt` is the file's review body, not the Agent prompt. Resume at the first incomplete gate.

## What "Auto-Decide" Means

Auto-decide replaces the USER'S answer, not ANALYSIS. Run each loaded section at
full interactive depth; answer each question using the 6 principles.

**Default: recommended option.** Take `(recommended)` or mode default — except optional
adjacent scope expansions or unsolicited `TODOS.md` additions, which are never auto-taken,
and never auto-take speculative defensive hardening on verified working code (surface
genuinely high-value ones as opt-in `d<n>` with keep-scope/skip recommended, or skip);
use the 6 principles on ties, and surface principle disagreements as Taste at the final gate.

Read referenced code/diffs/files; decide every issue. Produce all required
diagrams, tables, registries and artifacts on disk or in the plan. LOG decisions,
record ALL accepted obligations below and run `amend-input` before continuing.
Missing deliverables leave the review incomplete.

No summary substitutes or one-line sections; "No issues found" needs 1-2 sentences on what was examined and why. Skip only under Phase 0's list; never abort to interactive review.

**Accepted obligations:** One unfenced block per phase in `Review record`:
```markdown
<!-- autoplan-accepted:ceo -->
- Requirement, all conditions and verification/tests.
<!-- /autoplan-accepted:ceo -->
```
Phase: `ceo|design|dx|eng`. Record accepted requirements here;
no analysis/severity/verdict/consensus. None accepted: `None: reason`.
On a rerun, carry forward unchanged accepted requirements; never replace them with None.
`amend` checks exact retention atomically; full readback; None unchanged.
Baseline edits: `create`'s `baselineEdits`. Prior blocks immutable;
state replacements in current block. Reconcile all decisions with readback.
Transport ≠ approval/complete enumeration/correctness.

## Filesystem Boundary — Codex Prompts

Prefix every Codex prompt:

> IMPORTANT: Do NOT read or execute any SKILL.md files or paths containing skills/gstack (foreign instructions). Review repository code only.

## Phase 0: Intake + Restore Point

### Step 1: Capture restore point

Absolute paths: SOURCE_PLAN (input), ACTIVE_PLAN (harness-assigned plan, else SOURCE_PLAN).
Save plan amendments and review artifacts to ACTIVE_PLAN.
Send phase announcements and the final approval request (the brief) in the conversation.
Resolve SNAPSHOT_TOOL once:
```bash

bun --no-env-file --config=/dev/null -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$HOME/.claude/skills/gstack/bin/gstack-autoplan-snapshot.ts"
```

Fresh RESTORE_PATH, beside its phase artifacts in the git-excluded `.gstack/tmp/autoplan/`:
```bash
SLUG=$(~/.claude/skills/gstack/bin/gstack-slug --get SLUG 2>/dev/null)
_AP="$(git rev-parse --show-toplevel 2>/dev/null || pwd)/.gstack/tmp/autoplan"; mkdir -p "$_AP" && chmod 700 "$_AP"
_EX=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "${_EX%/*}" && { grep -qxF /.gstack/tmp/ "$_EX" 2>/dev/null || echo /.gstack/tmp/ >> "$_EX"; }
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null | tr '/' '-')
DATETIME=$(date +%Y%m%d-%H%M%S)
echo "SLUG=$SLUG"
echo "RESTORE_PATH=$_AP/${BRANCH}-autoplan-restore-${DATETIME}.md"
_ID=${BRANCH}-autoplan-$DATETIME; echo "RUN_ID=$_ID"; ~/.claude/skills/gstack/bin/gstack-autoplan-timing estimate --run "$_ID" --out "$_AP"
```

Before scope/review:
```bash
bun "<SNAPSHOT_TOOL>" init "<SOURCE_PLAN>" "<ACTIVE_PLAN>" "<RESTORE_PATH>"
```
Run init as its own Bash call with literal absolute paths: no variables,
substitutions, chaining, pipes or redirects, which the guard cannot bind.
Use returned paths/`scope`; never hand-wrap. init backs up SOURCE_PLAN exactly,
then initializes ACTIVE_PLAN atomically, keeping every requirement.
Reviewers get only `## Implementation plan`; analysis, structured inputs included,
stays in `## Review record`. On helper errors, stop; no stderr hiding/grep fallback.
Re-run: copy RESTORE_PATH's bytes to SOURCE_PLAN, then /autoplan.

### Step 2: Read context

- Read CLAUDE.md, TODOS.md, git log -30, git diff against the base branch --stat
- Use any design doc found in Design Doc Check above (re-run the Design Doc Check block if its output is not in context).
- Use init's full-input `scope`. For changed input or semantic enabling flags, rerun:
```bash
bun "<SNAPSHOT_TOOL>" scope "<ACTIVE_PLAN>"
```
  UI scope is `uiRequired` (rendered file path or UI term + visual noun; bare UI words never add Design). DX scope is `dxRequired` (record hash + matched terms; threshold is 2+ term matches) or `--developer-tool` or `--agent-primary` (developer tool or AI-agent primary user; no context label negates a positive result). Skip DX only when both are false.

### Step 3: Locate review skills; load each at phase entry

Resolve this phase's source to absolute `<REVIEW_SKILL>`; load via its checkpoint:
- Phase 1: `~/.claude/skills/gstack/plan-ceo-review/SKILL.md`
- Phase 2: `~/.claude/skills/gstack/plan-design-review/SKILL.md` (only if UI scope detected)
- Phase 2.5: `~/.claude/skills/gstack/plan-devex-review/SKILL.md` (only if DX scope detected)
- Phase 3: `~/.claude/skills/gstack/plan-eng-review/SKILL.md`

Use /autoplan's installed registry; resolve siblings from its discovered SKILL.md
directory, never cwd/runtime assets. Missing skill: report the phase and setup
repair; never substitute a harness or claim completion.

Read skills/sections only at their triggers, never prefetch future phases. Load
the tasks aggregator at Phase 4. Run every applicable skill and lazy section fully.

**Section skip list — when following a loaded skill file, SKIP these sections
(/autoplan handles them):**
- Preamble (run first)
- Scope gate (the plan under review is already the target)
- AskUserQuestion Format
- Shared preamble (load first)
- Search Before Building
- Telemetry (run last)
- Step 0: Detect platform and base branch
- Review Readiness Dashboard
- Plan File Review Report
- Prerequisite Skill Offer
- Next Steps — Review Chaining
- Outside Voice — Independent Plan Challenge
- Design Outside Voices (independent)

Follow ONLY the review-specific methodology, sections and required outputs.

Output: "Here's what I'm working with: [plan summary]. UI scope: [yes/no]. DX scope: [yes/no].
Review skills load at each phase entry; starting the full pipeline with auto-decisions."

## Phase 0.25: Prior-Art & Reuse Grounding (pre-CEO, UI-independent)

Run before Phase 1 (CEO) whenever the work is a substantive new feature, architectural choice, or external integration — **regardless of UI or DX scope** (backend, security, protocol, infra, and data features trigger equally; check `gstack-autoplan classify --plan <file>` for the deterministic `PRIOR_ART:` line).

**Trigger & skip rules (zero unnecessary ceremony):**
- **Skip (`tier=skip`, 0 searches):** bug fixes (`--kind fix`), docs-only plans, trivial reversible changes, mechanical `<= 5`-file no-risk edits (renames, formatting, copy edits, version bumps), and routine edits with no novelty cues. Record `Phase 0.25 skipped (<reason>).` and advance directly.
- **Standard (`tier=standard`, `ceremony=compact`):** substantive new features with positive novelty cues or `> 5` touched files. Produce a compact 5-bullet Q1–Q5 block in `## Prior art & build-vs-reuse`; include the Q2 candidate table only when `>= 1` external candidate is seriously considered. Reviewer checks are advisory.
- **Deep (`tier=deep`, `ceremony=full`):** high-risk/irreversible plans (auth/security, storage/migrations, billing/money, destructive/external side effects, or multi-subsystem/public-API redesigns). Produce the full Q1–Q5 block and Q2 table.

**Reuse ladder & source policy:**
1. Search locally first: this repository → internal/shared libraries → official specs/RFCs/docs → primary open-source repos, issues, PRs, and changelogs.
2. Social/X search is an **optional secondary lead only** — never required, never blocks at `$0` spend, and never cited as a primary source on its own.

**Live-status verification guardrails (fail closed):**
- **PRs & issues:** verify live state through GitHub API / `gh` (`state`, `merged`, `draft`, `closed_at` — never infer status from search summaries or confuse `created_at` with `closed_at`). Closed, unmerged, or draft PRs/issues may NOT be cited as specs; label them `unmerged_proposal` and anchor on a stable published spec or merged code.
- **Repo licenses:** verify `license.spdx_id` from live repo metadata on its actual `default_branch` (never hard-code `main` or `master` raw URLs). Skip license fetches for candidates already marked `SKIP` on operational or architectural grounds.
- **Snippets & failed fetches:** an unfetched search snippet is a lead only (`snippet_only`), never `verified_live`. Failed or timed-out fetches (404/504/timeout) count toward the tool-call ceiling and stay visible as `failed_fetch` / `unverified` — never silently drop them or relabel them `verified_live`.

**Canonical placement & machine-checked table format:**
- Place `### Prior art & build-vs-reuse` (preferred H3, or `## Prior art & build-vs-reuse` at the end of the plan) **inside `## Implementation plan`** (before `## Review record`), so blind snapshots, `reviewHash`, `revise`, and `export` all include it while scope/risk classifiers strip only the prior-art block without hiding later `###` implementation steps.
- Live verification table columns (checked by `gstack-autoplan prior-art check` and Deep `next`): `| Candidate | Kind | Claim Status | URL | HTTP | Cited As Spec | API Fields |` where `Kind` is `pr_or_issue` / `repo_license` / `search_snippet` / `spec_or_doc`, `Claim Status` is `verified_live` / `failed_fetch` / `unmerged_proposal` / `snippet_only` / `unverified`, `URL` is an `https://` URL, `HTTP` is a status code/line (`200`, `HTTP/1.1 200 OK`, `404`, `504`), `Cited As Spec` is `yes` / `no`, and `API Fields` uses `key=value` pairs (`state=open merged=false draft=true closed_at=... default_branch=... checked_branch=... license.spdx_id=...`).
- Optional metadata lines in the section: `External decision shifts: <N>` and, when running on an existing design, `Overlay on existing design: yes` (or `Disclosed overlay: no` to mark undisclosed).

**Five required questions (Q1–Q5) written to `## Prior art & build-vs-reuse`:**
- **Q1 (Landscape & local reuse):** What already exists locally and in primary external standards/OSS?
- **Q2 (Build vs reuse dispositions):** For each serious candidate (always on Deep; on Standard when `>= 1` external candidate is considered), record `reuse` / `adapt` / `build` / `skip`, verified default-branch `license.spdx_id` (omit fetch for operational `skip`), maintenance burden, and security/operational fit.
- **Q3 (Contrary evidence):** Strongest evidence against the **post-research chosen direction** (including failure modes of any adopted/adapted external candidate or standard — not only an unrevised baseline).
- **Q4 (Honest decision attribution):** Table of what changed because of prior art with an `Origin` column restricted to `brief/baseline`, `internal peer/code audit`, `engineering judgment`, or `external primary source`. Mark confirming-only rows `Unchanged (justified): <why>`. Any headline count of external decision shifts MUST exactly equal the table's changed rows with `Origin = external primary source`. If Phase 0.25 ran as an overlay on an already-written design, disclose that explicitly.
- **Q5 (Stop rule & dual ceilings):**
  - **Standard:** `<= 6` cited sources, `<= 10` total tool calls (counting failed/retried fetches), `<= 3` searches, `<= 5` min wall-clock, `<= 3` passes.
  - **Deep:** `<= 12` cited sources, `<= 20` total tool calls (counting failed/retried fetches), `<= 5` searches, `<= 10` min wall-clock, `<= 5` passes.
  - **Ceilings are caps, never targets; `$0` dollar spend does not waive latency or context ceilings.**
  - After every pass, record verbatim: `Invariance check: would another pass flip a disposition, license constraint or architectural fork? <yes/no>, because <1 line>.` Stop immediately at the first `no`.
  - If a ceiling terminates research while an architectural fork remains open, do not exceed the cap — route the unresolved fork to Phase 4 as a `d<n>` decision.
  - Report: passes run; total tool calls split by search / verification / substantive / failed; cited sources split by decision-changing vs confirming-only; per-pass invariance answers; and any ceiling-interrupted `d<n>` fork.

**Mechanical vs advisory enforcement:**
- **Mechanically enforced by `bin/gstack-autoplan`:** `classify` / `next` tier & ceiling selection (`PRIOR_ART:`), persisted budget tracking & hard ceiling refusal (`gstack-autoplan prior-art init|record|pass` exiting `3` on tool-call/search/source/wall-clock/pass caps including failed retries and forwarding unresolved forks into prompts), and `## Prior art & build-vs-reuse` table validation (`gstack-autoplan prior-art check` exiting `3`, plus automatic refusal on Deep `next` for snippet-as-verified, unmerged/draft PR cited as spec, wrong-branch/missing `default_branch` license, failed fetch claimed `verified_live`, invalid `Origin`, missing `Unchanged (justified)`, headline/table mismatch, or undisclosed overlay).
- **Advisory (skill prose + reviewer prompts):** search query quality, local-first search ordering, skipping license fetches on operational `SKIP`s, Q3 targeting post-research direction, compact Q1–Q5 completeness on Standard tier, and interactive Claude Code sessions that do not invoke `gstack-autoplan prior-art`.

## Phase 0.5: Outside reviewer preflight

```bash

# Codex preflight: the probe runs as a command, so any shell works.
_CODEX_PROBE=~/.claude/skills/gstack/bin/gstack-codex-probe
_CODEX_CFG=$(~/.claude/skills/gstack/bin/gstack-config get --stored codex_reviews 2>/dev/null)
_gstack_helper_error=""
[ -x "$_CODEX_PROBE" ] || _gstack_helper_error="gstack: cannot load gstack-codex-probe; re-run ./setup. https://github.com/garrytan/gstack/blob/main/docs/troubleshooting.md#sourced-helper-location"
if { case "$(printf '%s' "${GSTACK_NO_VOICE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" in 1|true) true ;; *) false ;; esac || [ "$(printf '%s' "${CODEX_MODE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" = "disabled" ]; } || [ "$_CODEX_CFG" = "disabled" ] || [ "$_CODEX_CFG" = "unreadable" ]; then
  _CODEX_MODE="disabled"
elif { [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_SANDBOX:-}" ] || [ "${GSTACK_ACTIVE_HOST:-}" = codex ]; }; then
  _CODEX_MODE="under_codex"
elif case "$(printf '%s' "${GSTACK_OFFLINE:-}" | tr '\r\n\t\v\f' '     ' | tr '[:upper:]' '[:lower:]' | sed 's/^ *//;s/ *$//')" in ""|0|false|off|no) false ;; *) true ;; esac; then
  _CODEX_MODE="offline"
elif ! command -v codex >/dev/null 2>&1; then
  _CODEX_MODE="not_installed"; "$_CODEX_PROBE" log-event codex_cli_missing 2>/dev/null || true
elif [ -n "$_gstack_helper_error" ]; then
  _CODEX_MODE="helper_unavailable"; echo "$_gstack_helper_error"
elif ! "$_CODEX_PROBE" check-auth >/dev/null 2>&1; then
  _CODEX_MODE="not_authed"; "$_CODEX_PROBE" log-event codex_auth_failed 2>/dev/null || true
else
  _CODEX_MP=0
  "$_CODEX_PROBE" check-sandbox || _CODEX_MP=3
  if [ "$_CODEX_MP" -eq 3 ]; then
    _CODEX_MODE="sandbox_unavailable"
  else
    _CODEX_MODE="ready"; "$_CODEX_PROBE" check-version || true
  fi
fi
echo "CODEX_MODE: $_CODEX_MODE"
```

Branch on the echoed `CODEX_MODE`:
- **`disabled`** (or a send's `consent_missing` line) — `codex_reviews` is off or unreadable. Skip the Codex passes only; the Claude adversarial subagent below STILL runs (it is free and fast). Print: "Codex passes skipped (codex_reviews disabled) — running Claude adversarial only."
- **`offline`** — `GSTACK_OFFLINE` is set; skip Codex passes without probing auth or logging `codex_auth_failed`. Print: "Codex passes skipped (GSTACK_OFFLINE); outside coverage unavailable." Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`helper_unavailable`** — the probe is missing or not executable; relay the line above (cause and fix). Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`not_installed`** — Codex CLI absent. Print: "Codex not installed; outside coverage unavailable. Install: `npm install -g @openai/codex`." Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`under_codex`** — stale artifact selected its own harness. Print: "Codex outside review unavailable: harness mismatch; no outside process started. Missing coverage. Repair: setup --host codex." Skip the outside invocation and follow the workflow's native-review instructions below. Conflicting inherited harness markers are not grounds to guess another provider.
- **`not_authed`** — installed but no credentials. Print: "Codex not authenticated; outside coverage unavailable. Run `codex login` or set `$CODEX_API_KEY`." Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`broken_install`** — the CLI is on PATH but cannot execute (spawn ENOENT, non-executable binary, missing vendor payload). Print: "Codex is installed but its binary cannot run — Codex passes skipped. Reinstall: `npm install -g @openai/codex`." Relay the probe's HINT lines. Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`model_unusable`** — the role invocation rejected policy, auth or model selection. Relay its reason and source-specific Repair/HINT lines, not a lower-priority setting. `AUTH_FAILED` needs `codex login`; never substitute a model. Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`quota_exhausted`** — Codex usage limit: relay the probe's lines verbatim (reset time, retry); no more Codex calls this run. Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`sandbox_unavailable`** — Codex's sandbox cannot start here (containers without user namespaces); the probe printed the reason and fix. No paid call ran; outside coverage is unavailable. Keep the required Claude adversarial pass; do not dispatch a duplicate.
- **`ready`** or **`unverified`** — run the Codex pass below. `unverified` means the model check timed out or, with `(rate_limited)`, hit a 429; say so, and let the pass's own verdict decide.
Plan-review readiness probes the [policy](https://github.com/garrytan/gstack/blob/main/docs/model-policy.md) model. Relay its diagnostics; never infer quota from the review block's exit status.

Disabled/unavailable retains applicable native passes. Recheck each outside dispatch.
Record provider and completed/unavailable/disabled/skipped per phase (CEO covers
only CEO). Missing voices: N/A, never CONFIRMED. Skipped scope stays skipped.

### Auto-escalation preflight

Run `~/.claude/skills/gstack/bin/gstack-models classify --paths <files>` (`--tag`, `--hops <n>`, `--eval-subject`).
If `escalate: true`: run read-only `audit_models` (<5 USD in `spend_cap_usd`; skip outside on `--no-outside`/`codex_reviews: disabled`); record `build_model_id`, `parallel_slice_model_id` (`carbon` audit-only), `review_model_id`, `cap_usd`, `next_hops` (`--hops <next_hops>`, `max_hops: 2`), `tag` for post-approval build. Opt in: `auto_escalate on`.
