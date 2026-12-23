<!-- AUTO-GENERATED from gate-and-completion.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Decision Audit Trail

Right after each auto-decision, append one row to the plan file using Edit:

```markdown
<!-- AUTONOMOUS DECISION LOG -->
## Decision Audit Trail

| # | Phase | Decision | Classification | Principle | Rationale | Rejected |
|---|-------|----------|----------------|-----------|-----------|----------|
```

## Pre-Gate Verification

Check the plan and conversation for each applicable deliverable:

| Phase | Required outputs |
|---|---|
| CEO | Premise challenges (`REALITY:` lines), section findings/no-findings, Error & Rescue + Failure Modes, NOT in scope, What already exists, dream delta, Summary, consensus table. |
| Design (if UI) | 7 dimension scores, decided issues, litmus scorecard. |
| DX (if DX) | 8 scores, journey map, empathy, TTHW, DX checklist, consensus table. |
| Eng (last) | Scope challenge (`REALITY:` lines), arch + test diagrams, test plan on disk at ~/.gstack/projects/$SLUG/, NOT in scope, What already exists, failure modes, Summary, consensus table. |

Verify per-phase voice status, cross-phase themes, and Decision Audit Trail rows; repair missing outputs before the gate (max 2 attempts, then warn).

Reality rows: each phase's `PLAN_REALITY: … verdict=complete` from
`~/.claude/skills/gstack/bin/gstack-plan-reality check --phase <ceo|eng> <review-file|->`. A missing applicable row is `incomplete`
in an unattended run, never a warning; interactive runs follow the repair rule above.

## Phase 4: Final Approval Gate

> **STOP.** Before presenting the Final Approval Gate (computes $AGGREGATED_TASKS), Read `~/.claude/skills/gstack/autoplan/sections/tasks-aggregator.md` and execute it
> in full. Do not work from memory — that section is the source of truth for this step.

**STOP here and present the one-page brief to the user.**

### Adaptive Crossfire Policy & What Actually Changed

- **Size/risk → distinct-family seats:** `small_reversible` = 1 cheap seat; `standard` = 2 parallel; `large_narrow` = 2 parallel + anti-scope-creep lock; `high_risk_irreversible` (data loss, privacy/PII, auth/security, billing, external side effects) = 3 parallel upfront even on tiny diffs.
- **Ambition (independent of size):** `--ambition narrow|standard|ambitious` (`ambitious` probes 10x outcome + simplest path; `narrow` stays crisp).
- **Evidence & honesty:** Blind review anchored to original user goal; verified file/diff evidence beats unverified majority; keep strongest dissent; never fake missing/offline/same-family seats (explicit `CROSSFIRE_COVERAGE:` warning).

Include the **What Actually Changed** block (plan line delta from original plan, key review deltas with verified-evidence provenance, strongest dissent, honest panel coverage banner when any seat was missing/capped/disabled, and advisory telemetry) right before final approval.

Write `$_AP/gate.json` (shape: `gstack-gate --help`): one item per User Challenge
(`uc<n>`, approval; `why` = you said / both recommend / why / blind spots / cost if
wrong), per taste decision (`d<n>`, auto; `why` = principle and the alternative's
impact) and `p1` (approval: a) approve as-is b) take the recommended changes c) interrogate
d) revise e) reject), recommending `b` if a recommended option changes the plan, else `a`.
Every `uc<n>`/`d<n>` option sets `changes_plan` (`true` if it changes the plan,
else `false`). Any narrowing/restrictive option must state its result/coverage cost and never be default recommended without concrete named harm beside that pick (so bulk `rec`/`do it` never adopts silent cuts or invented holds). Likewise, any optional adjacent extra surfaced as `d<n>` must set `recommended` to the keep-scope/skip option (`changes_plan: false`) and keep the add-extra option (`changes_plan: true`) opt-in only (the same rule governs any optional defensive hardening surfaced as `d<n>`), so bulk `rec`/`do it` never auto-adds unrequested extras or speculative hardening or triggers an Option B rerun. Run `~/.claude/skills/gstack/bin/gstack-gate render $_AP/gate.json`
and append its `decisions` output to `$_AP/decisions.jsonl`. Write the full review
to `$_AP/review-record.md` and its Plan Summary alone to `$_AP/summary.md`:

```
## /autoplan Review Complete

## URGENT, outside this plan
[`~/.claude/skills/gstack/bin/gstack-artifact urgent $_AP/findings.jsonl` output (security or data-loss
findings outside this plan, or `None.`); also written above `## Implementation plan` in ACTIVE_PLAN]

### Plan Summary
[1-3 sentence summary]

### Decisions Made: [N] total ([M] auto-decided, [K] taste choices, [J] user challenges)
Auto-decided: see the plan's Decision Audit Trail.

### Review Scores
CEO, Design, DX and Eng: phase summary plus Codex, Claude
and consensus status; say skipped where a phase did not run. Then the CYCLE line
from `~/.claude/skills/gstack/bin/gstack-autoplan-timing summary --run <RUN_ID> --out "$_AP"`.

### Cross-Phase Themes
Concerns raised independently in 2+ phases, or "None."

### Deferred to TODOS.md
[Explicitly approved deferrals only, or "None." — never auto-write unsolicited TODOs]

### Implementation Tasks (aggregated across phases)
[Substitute $AGGREGATED_TASKS. If empty: "_No per-phase task lists found in $TASKS_DIR for branch $BRANCH._"]
```

Present `~/.claude/skills/gstack/bin/gstack-owner-brief render --out "$_AP" --write`
verbatim (`--page N` for later pages), never the full review.

Parse the reply: `~/.claude/skills/gstack/bin/gstack-gate parse $_AP/gate.json --reply "<text>" --gate-rev <rev>`;
unparsed or stale replies are re-presented (`gate_rev`+1), never guessed. `rec` (alias
`all`), the one-word default, takes every recommendation, plan changes included; `as-is` keeps
the plan as first written. First match: any `pending` id = approve nothing (bare `p1a` leaves
`uc<n>` pending; re-parse the owner's whole reply);
`p1c`/`p1d`/`p1e` = C/D/E; a chosen `changes_plan` option (or an unflagged override)
= B on a `d<n>`, B2 on a `uc<n>`; else = A. Under `SESSION_KIND: unattended`
Read `sections/unattended.md` and settle the gate by its gate rule instead.

**Option handling:**
- A: mark APPROVED, run `~/.claude/skills/gstack/bin/gstack-owner-brief close --out "$_AP" --plan <ACTIVE_PLAN>`, write review logs, suggest /gstack-ship
- B: apply each chosen change, rerun as in D before re-presenting the gate.
- B2: apply each accepted User Challenge (rejected ones keep the user's direction), re-run Eng, re-present the gate.
- C: answer freeform, re-present the gate
- D: make changes, re-run affected phases (scope→1, design→2, dx→2.5, test plan→3, arch→3), then Eng. Repeat until a rerun changes nothing or raises nothing serious.
- E: start over

**Starting an affected-phase rerun:** Keep Implementation plan and prior accepted obligations intact. Move applied `autoplan-baseline-edits` verbatim into fenced history in Review record with original source SHA; create a fresh amendment checkpoint via `create`'s `baselineEdits.record` and `sourceSha256` (never projection hash, never replay old replacements or rewrite historical SHA). Compaction resumes this invocation and checkpoint.

## Completion: Write Review Logs

On approval, log each completed review for /gstack-ship's dashboard, substituting
TIMESTAMP, STATUS ("clean" or "issues_open") and N.

```bash
COMMIT=$(git rev-parse --short HEAD 2>/dev/null)
TIMESTAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"plan-ceo-review","timestamp":"'"$TIMESTAMP"'","status":"STATUS","unresolved":N,"critical_gaps":N,"mode":"SELECTIVE_EXPANSION","via":"autoplan","commit":"'"$COMMIT"'"}'
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"plan-eng-review","timestamp":"'"$TIMESTAMP"'","status":"STATUS","unresolved":N,"critical_gaps":N,"issues_found":N,"mode":"FULL_REVIEW","via":"autoplan","commit":"'"$COMMIT"'"}'
```

If Phase 2 ran (UI scope):
```bash
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"plan-design-review","timestamp":"'"$TIMESTAMP"'","status":"STATUS","unresolved":N,"via":"autoplan","commit":"'"$COMMIT"'"}'
```

If Phase 2.5 ran (DX scope):
```bash
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"plan-devex-review","timestamp":"'"$TIMESTAMP"'","status":"STATUS","initial_score":N,"overall_score":N,"product_type":"TYPE","tthw_current":"TTHW","tthw_target":"TARGET","unresolved":N,"dx_rubric":"agent-ready-v1","via":"autoplan","commit":"'"$COMMIT"'"}'
```

Dual voice logs: one record per PHASE (`ceo`, `design`, `dx`, `eng`) with that
phase's status/counts, sharing one AUTOPLAN_RUN_ID and TIMESTAMP.
```bash
~/.claude/skills/gstack/bin/gstack-review-log '{"skill":"autoplan-voices","run_id":"AUTOPLAN_RUN_ID","timestamp":"'"$TIMESTAMP"'","status":"STATUS","source":"SOURCE","host":"claude","outside_provider":"codex","outside_status":"OUTSIDE_STATUS","phase":"PHASE","via":"autoplan","consensus_confirmed":N,"consensus_disagree":N,"commit":"'"$COMMIT"'"}'
```

Log skipped Design/DX as status/outside_status "skipped", source "none", 0 consensus. SOURCE = "codex" only for completed external output (else "in-host"); OUTSIDE_STATUS = completed|unavailable|disabled|skipped. Never carry status across runs; preserve modelUsage.

Retain the historical review-log skill ID; add `"host":"claude","outside_provider":"codex","outside_status":"completed|unavailable|disabled|skipped","phase":"autoplan"`. Record differing attempt outcomes separately. `source:"codex"` requires completed CLI output; native uses `source:"in-host"` (historical `source:"claude"`: native Claude). Availability/native fallback is not outside completion. Preserve all reported modelUsage; unknown model identity stays unknown. Under `GSTACK_CODEX_NO_SANDBOX=1` add `"codex_sandbox":"danger-full-access"`.

Present a phase coverage table (CEO, design, DX, eng): host, outside provider/status,
native completion, findings, partial coverage, with actual counts.

**Implementation model:** relay model/source from `"$HOME/.claude/skills/gstack/bin/gstack-models" resolve --role implementation --provider anthropic`. gstack cannot change this session. Recommend only; no spawn or config edits unless asked. On error, relay its repair, not a model. [Policy setup](https://github.com/garrytan/gstack/blob/main/docs/model-policy.md).
