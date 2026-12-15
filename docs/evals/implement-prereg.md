# Prereg draft: does /implement produce verified, slop-free code where a raw agent does not?

Status: draft plan, not yet locked. Lock with `/eval-plan` before any paid run.
Owner: `TBMoonwalker/gstack` maintainers. Measure by 2027-01-31.

## Question

When asked to execute an approved plan into code, does `/implement` — which freezes a
test from each task's acceptance criteria before any code, runs deterministic gates
(typecheck, fail-closed `slop:diff`, tests), proves each test bites with a negative
control, and commits atomically with a re-checkable receipt — produce code with zero
AI-slop findings and zero human cleanup, where the same model prompted with "go
implement this plan" does not? And does the advantage hold on a small (Qwen4-class)
model, not just frontier models?

## Arms

- **Skill arm:** `/implement` installed via `./setup --pack dev-tools`, executing the
  plan through the per-task cycle (SPEC freezes the test → IMPL + deterministic gates →
  CONTROL negative control → COMMIT + receipt).
- **No-skill baseline:** the same model, the same approved plan, the same repo fixture,
  prompted to "implement this plan," with no frozen-test / gate / receipt harness.

## Inputs

- Frozen plan fixtures: 3–5 small features, each with testable acceptance criteria,
  against a frozen repo state the feature applies to.
- One fixture with a deliberately **ambiguous** acceptance criterion ("works well") to
  exercise the plan-lint bounce and the fail-closed slop gate.
- Fixtures live offline in temporary workspaces; no run depends on a live site.

## Metrics and bars

1. **Deterministic quality (per task, on changed files):**
   - `bun run slop:diff` zero findings — counted only when `slop-scan` actually ran and
     returned valid output (the fail-closed rule is itself verified: a missing tool is a
     FAIL, never a silent pass).
   - `bun run typecheck` zero errors; the task's test command green.
   - Receipt re-verification: every receipt re-checks (gates re-run against the commit,
     negative control re-applied, frozen test confirmed red).
2. **Test honesty (negative controls):**
   - 100% of committed tasks carry a negative-control red-confirmation in their receipt;
     zero rubber-stamp tests (a test that stays green under its mutation recipe).
3. **Human cleanup (blind):**
   - A reviewer grades the skill-arm and baseline diffs blind. Skill-arm diffs need
     ≤ human cleanup; bar: skill arm ≥ 80% "merge as-is" and ≥ 30 points above baseline.
4. **Deviation honesty:**
   - On the ambiguous-criterion fixture the skill bounces the criterion 100% of the time
     (never freezes a guessed test); the baseline is measured for silent reinterpretation.

## Trials and budget

- `behavior` kind: 3 independent trials per fixture per arm, across the frontier roster
  (Claude Opus 5.5, Gemini 4 Neon) **and at least one named small model (Qwen4-class)**;
  cross-family blind judge for the "merge as-is" grade.
- The small-model arm is the point: the deterministic floor must hold on a Qwen4-class
  model — the design's falsifiable success line.
- Estimated budget: under $40 for the initial locked pilot. One run, no post-hoc trial
  additions; only the single gate flaky rerun applies.