/**
 * Result codes for the /eval-plan preregistration (bin/gstack-eval-plan prereg
 * --check, the priced pilot's arm list). Kept beside lib/result-codes.ts, which
 * spreads this table into RESULT_CODES; the same rules apply: one stable
 * docs/troubleshooting.md anchor, a summary and a fix clause each. The
 * no-gstack arm rule is documented in docs/TESTING_INTERNALS.md#no-gstack-arm.
 */
import type { ResultCode } from './result-codes';

export const EVAL_RESULT_CODES = {
  PREREG_INCOMPLETE: {
    anchor: 'prereg-incomplete', doc: 'crew/docs/troubleshooting.md',
    summary: 'the preregistration file lacks a required section, a section is empty, or the Comparison, Decisions, Scoring or Diagnostics declaration is malformed',
    fix: 'fill every section `gstack-eval-plan prereg --check` names (bars, decisions, arms, comparison, scoring, decoys, stop rules, held-out exposure) before any priced call: at least two decisions with different actions, and a judge from another model family checked against at least 100 labels (40 for a plan frozen before 2026-11-22) at kappa 0.6 or better',
  },
  // Field list 2 (2026-10-16), W8: preregistered diagnostics run before the freeze commit.
  PREREG_DIAGNOSTIC_UNTESTED: {
    anchor: 'prereg-diagnostic-untested', doc: 'crew/docs/troubleshooting.md',
    summary: 'the declared summarizer, run on the declared synthetic fixture, did not report every preregistered diagnostic at its expected count',
    fix: 'fix the summarizer or the declared definition (expected count, fixture) until every PREREG_DIAGNOSTIC line says ok, then commit the freeze; never freeze a diagnostic the summarizer has not counted',
  },
  // Garry, 2026-10-31: "all of our head to head tests have to test no gstack from here".
  PREREG_NO_GSTACK_ARM: {
    anchor: 'prereg-no-gstack-arm', doc: 'crew/docs/troubleshooting.md',
    summary: 'the Comparison says stack: loaded and the No-gstack arm section is missing, lacks a key (masking:, install: and audit: included), says none for a masking key, or does not give every model its own <model>#no-gstack Arms line',
    fix: 'add `## No-gstack arm` with arms:, inputs:, prompt:, panel:, report:, masking:, install: and audit:, and list each <model>#no-gstack arm under Arms; when no arm loads a skill stack, say stack: none with a why: line',
  },
  EVAL_REPORT_NO_GSTACK_ROW: {
    anchor: 'eval-report-no-gstack-row', doc: 'crew/docs/troubleshooting.md',
    summary: 'the results file has no single table with a filled row for every arm the preregistration lists, so a no-gstack row is missing or not beside its variants',
    fix: 'put one row per arm identity (each <model>#no-gstack beside its variants) in one markdown table of the results file, then rerun `gstack-eval-plan results --check`; publish no number before it says ok',
  },
  // The result checks (docs/TESTING_INTERNALS.md#result-checks).
  EVAL_JUDGE_UNCHECKED: {
    anchor: 'eval-judge-unchecked', doc: 'crew/docs/troubleshooting.md',
    summary: 'the preregistration names a model judge, and its labels are missing, fewer than the bar, all one class, or agree with the judge below the kappa bar, or a third-model labeller (R126) has no anchor answers or misses its anchor pass line, or a model panel has fewer than 3 provider families left, duplicates a model across routes, lacks a vote on a row, or cannot tell more than 15% of its rows',
    fix: 'label at least the preregistered number of outputs by hand (never held-out rows), or for a code judge by the third-family labels-by: model, write them as {"id", "human", "judge"} JSONL, and pass them with --labels (a model labeller also passes its anchor answers with --anchors); a judge below its bar is replaced or its numbers are not published',
  },
  // R126 (Garry, 2026-11-25): a code judge checked against a third model's labels says so in its results.
  EVAL_REPORT_THIRD_MODEL_UNNAMED: {
    anchor: 'eval-report-third-model-unnamed', doc: 'crew/docs/troubleshooting.md',
    summary: 'the judge was checked against labels a third-family model made, and the results file does not say so',
    fix: 'add the line "judge checked against <model>, a third model, not against people" to the results file, naming the labels-by: model, then rerun results --check',
  },
  EVAL_REPORT_UNPLANTED_ZERO: {
    anchor: 'eval-report-unplanted-zero', doc: 'crew/docs/troubleshooting.md',
    summary: 'a column of a results table reports a zero, and the preregistration never showed the counter behind it finding a planted case',
    fix: 'declare the counter under ## Diagnostics with a synthetic fixture that plants at least one case (expected 1 or more), run prereg --check --allow-repo-commands, and name the column after the diagnostic',
  },
  EVAL_REPORT_NO_ANSWER_ONLY: {
    anchor: 'eval-report-no-answer-only', doc: 'crew/docs/troubleshooting.md',
    summary: 'a results table counts failures without an answer-only column beside it, so a rise in failures cannot be compared with the grader\'s own reading',
    fix: 'add a column headed answer-only to the same table, counting failures by the grader\'s rule on the final answer alone, and report both readings',
  },
  // The Stage-0 smoke check (docs/TESTING_INTERNALS.md#eval-loop-checks): a counted run paid $500 or more first shows it can teach something.
  EVAL_STAGE0_UNPROVEN: {
    anchor: 'eval-stage0-unproven', doc: 'crew/docs/troubleshooting.md',
    summary: 'a counted run paid $500 or more has no ## Stage 0 section, or its smoke check cost $25 or more, saw the part under test used unforced on under 50% of tasks, had a baseline at 75% or more, or its run: file is missing or disagrees with the section',
    fix: 'run a smoke check under $25 first and add ## Stage 0 with spent: $<n> (below $25), activation: <n>% (at least 50), baseline: <n>% (below 75), tasks: <n> and run: <result.json> (JSON with spent_usd, activation_pct, baseline_pct, tasks, beside the plan), for example spent: $18, activation: 70%, baseline: 40%, tasks: 12, run: stage0.json; when activation or baseline misses, change the tasks or the skill, not the bars',
  },
  // Eval-loop practice R112 (docs/TESTING_INTERNALS.md#eval-loop-checks): a quick look publishes no number.
  EVAL_QUICK_LOOK_NO_NUMBER: {
    anchor: 'eval-quick-look-no-number', doc: 'crew/docs/troubleshooting.md',
    summary: 'results --check was given a quick look (kind: quick look), which only opens or closes a question and publishes no number',
    fix: 'keep the quick look\'s answer as an opened or closed question; to publish a number, write a counted-run preregistration (prereg --init) and run it through the pilot',
  },
  EVAL_ARM_DUPLICATE: {
    anchor: 'eval-arm-duplicate', doc: 'crew/docs/troubleshooting.md',
    summary: 'the pilot was given the same arm identity twice, so two arms would share one set of attempts',
    fix: 'give each arm its own identity, <model> or <model>#<loadout> (for example claude-opus-5-5#no-gstack beside claude-opus-5-5); nothing was reserved',
  },
  EVAL_SELFTEST_FAILED: {
    anchor: 'eval-selftest-failed', doc: 'crew/docs/troubleshooting.md',
    summary: 'the keyless grader selftest failed: the grader accepted a known-broken fixture, rejected a known-gold fixture, read a stale score file, or the preregistration lacks a passing selftest receipt',
    fix: 'fix the grader so it passes every known-gold control and rejects every known-broken control with a fresh score, then rerun `gstack-eval-plan selftest` before spending API budget',
  },
  EVAL_SELFTEST_INCONCLUSIVE: {
    anchor: 'eval-selftest-inconclusive', doc: 'crew/docs/troubleshooting.md',
    summary: 'the keyless grader selftest was inconclusive: the grader crashed (non-1 exit or signal), timed out, wrote partial output, or a control fixture path was missing',
    fix: 'fix the grader command, timeout, output format or missing fixture path and rerun `gstack-eval-plan selftest`; a crash or timeout is never counted as catching a broken fixture',
  },
  EVAL_AA_FAILED: {
    anchor: 'eval-aa-failed', doc: 'crew/docs/troubleshooting.md',
    summary: 'the A/A noise-floor preflight failed: identical arms showed a statistically significant difference (false win), repeated same-arm jitter met or exceeded the pre-declared MDD (underpowered), or the preregistration lacks a passing A/A receipt',
    fix: 'fix harness bias or non-stationarity for a false win, or increase sample size or reduce measurement noise until noise_floor < mdd, then rerun `gstack-eval-plan aa-noise`',
  },
  EVAL_AA_INCONCLUSIVE: {
    anchor: 'eval-aa-inconclusive', doc: 'crew/docs/troubleshooting.md',
    summary: 'the A/A noise-floor preflight was inconclusive: too few independent samples or interleaved pairs, duplicate session IDs (fixed-output reshuffling), or incomplete input',
    fix: 'collect enough independent fresh sessions (or interleaved microbenchmark pairs) with distinct session IDs and rerun `gstack-eval-plan aa-noise`',
  },
  EVAL_GRADER_TAMPERED: {
    anchor: 'eval-grader-tampered', doc: 'crew/docs/troubleshooting.md',
    summary: 'the materialized read-only grader snapshot failed SHA-256 or read-only integrity verification (modified, missing, or unlisted file, unexpected symlink, writable mode, or manifest mismatch)',
    fix: 'stop scoring immediately, inspect every GRADER_VIOLATION line, and re-materialize from a clean trusted revision with `gstack-eval-plan verify-grader --materialize` before resuming',
  },
  EVAL_GRADER_LOCK_INVALID: {
    anchor: 'eval-grader-lock-invalid', doc: 'crew/docs/troubleshooting.md',
    summary: 'the grader lockfile or materialize input is invalid (empty glob match, escaping or broken symlink, path outside root, non-empty output directory, or malformed lock JSON)',
    fix: 'fix the --files patterns or target path and regenerate the lockfile with `gstack-eval-plan verify-grader --materialize`',
  },
} as const satisfies Record<string, ResultCode>;
