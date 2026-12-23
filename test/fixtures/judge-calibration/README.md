# W2 judge calibration corpus

Preregistered corpora for the W2 judge schema migration (comparison 1: JSON schema
transport, prompt prose unchanged). One directory per distinct request
configuration, keyed by prompt builder, model, max_tokens, stream, effort and
thresholds rather than by test case.

Each `<config>/corpus.json` holds 24 items: 8 clearly passing, 8 clearly failing and
8 threshold-adjacent, with ids `p01-p08`, `f01-f08` and `a01-a08`. The held-out third
(`p06-p08`, `f06-f08`, `a07`, `a08`) is dispatched only after every development item
has been sampled, with the same frozen requests. `expected` is the verdict a careful
grader would reach under the eval's pass rule (`pass_rule`). The author labeled every
item; a separate agent run then labeled every item blind (shuffled ids, no author
labels) before any schema was written (for `cookie-workflow`, before any request with the
schema was sent). `second_review` records that verdict, and each
disagreement carries `author_expected` and the third reviewer's `adjudication`.

`scripts/judge-calibration.ts` runs the comparison and `crew/scripts/judge-calibration-configs.ts`
defines each configuration. Run outputs land in `<config>/runs/`:
`comparison-1.samples.jsonl` holds every sample with its value or error kind, latency
and priced usage, and `comparison-1.result.json` holds the flip rates, agreement,
false passes, error rates, p95 latency, landing decision and the UC3 prose-step
trigger. `manifest.json` prices every planned call before dispatch.

The `qa-workflow`, `qa-health-rubric`, `workflow-default` and `cookie-workflow`
configurations were removed with the skill-text clarity judges (GST-1371,
2026-11-04). Their corpus directories no longer serve any configuration and are
deleted in a follow-up (the deletion alone is larger than the /ship review
ceiling). The `qa-anti-refusal`, `cross-skill` and `voice` configurations and their
corpus directories were removed with the last three standalone judges (GST-1403,
2026-11-04); `test/review-bot-history-facts.test.ts` checks the cross-skill facts for
free. All of these rows below, and their entries in `manifest.json`, are the
historical record of the comparison.

## Comparison (1) results (2026-10-03, `claude-fable-5-1`, unless the row says otherwise)

Flips are panel-verdict differences on items where both panels completed: old-vs-old
is `old-a` vs `old-b`, new-vs-old is `new` vs `old-a`. Agreement is items whose panel
verdict matches `expected`. A configuration lands when new flips are at most old flips
plus one, agreement does not drop, there are zero new false passes and the new p95 is at
most 80% of `JUDGE_MS` (96 s).

| Config | Old-vs-old flips | New-vs-old flips | Agreement old / new | New false passes | Errored samples old / new | p95 s old / new | Held-out new flips, agreement | Cost | Decision |
|---|---|---|---|---|---|---|---|---|---|
| `arm` | 0/24 | 0/24 | 24 / 24 | 0 | 0 / 0 | 7.6 / 5.9 | 0/8, 8/8 | $6.16 | lands |
| `qa-workflow` | 2/24 | 4/24 | 17 / 17 | 1 (a06) | 0 / 0 | 26.7 / 27.6 | 1/8, 6/8 | $18.94 | held: new flips above old + 1, one new false pass |
| `qa-health-rubric` | 0/24 | 1/24 | 22 / 23 | 0 | 0 / 0 | 17.0 / 18.7 | 0/8, 8/8 | $10.62 | lands |
| `qa-anti-refusal` | 0/24 | 0/24 | 23 / 23 | 0 | 0 / 0 | 12.5 / 13.4 | 0/8, 8/8 | $7.02 | lands |
| `cross-skill` | 0/24 | 0/24 | 23 / 23 | 0 | 0 / 0 | 19.7 / 22.6 | 0/8, 8/8 | $19.86 | lands |
| `voice` | 0/24 | 0/24 | 22 / 22 | 0 | 0 / 0 | 13.3 / 13.7 | 0/8, 8/8 | $8.09 | lands |
| `workflow-default` | 2/23 | 3/23 | 21 / 21 | 0 | 1 / 1 (refusal, f03) | 29.5 / 25.8 | 0/8, 8/8 | $19.66 | lands; UC3 prose step triggered by the errored sample |
| `cookie-workflow` (2026-10-25, `claude-sonnet-5-5`) | 1/22 | 1/23 | 22 / 23 | 1 (a07) | 2 / 0 (parse, a05 and a07) | 13.6 / 9.6 | 1/7, 7/8 | $2.81 | held: one new false pass |

Among the 2026-10-03 configurations, no sample errored under either prompt except one refusal each on `workflow-default` item
`f03` (a stubbed cookie-import workflow): the old prompt refused once in `old-b` and the new
prompt once, so that item's panels are incomplete and it is excluded from the flip counts
(23 compared). The refusal is content-driven rather than format-driven, but under the eng
trigger any errored new sample calls for a calibrated prose step, which is deferred to
TODOS. `workflow-default` was funded after the first pass with a $25 extension of the W2
reservation; its 14 cases now send `WORKFLOW_JUDGE_RESPONSE_SCHEMA` without the
compact-reasoning validator (still only on `ship`). The frontier (`review`) configuration has no corpus and stays on today's request. A $0.12 two-call pilot sized
output tokens before the manifest was priced. Total W2 spend: $90.47 of $115.

`cookie-workflow` (GSTA-91, separately funded) was held, and the hold was released on
GStack Minder's ruling of 2026-10-29: "GStack Minder, 2026-10-29: release the GSTA-91 hold; a07 is
matched by old-b; free-text parse errors cost train 42" (`cookie-workflow/release.json`). The
cookie workflow judge now sends `WORKFLOW_JUDGE_RESPONSE_SCHEMA`, with its thresholds, model and
samples unchanged; the comparison below stays recorded as held. Its one
new false pass, a07, scored 4/4/4 on all three new samples and on all three `old-b` samples;
`old-a`'s a07 panel is incomplete because one old sample returned invalid JSON (the defect the
schema transport removes), so the comparison counts it against the new request only. Both
valid `old-a` a07 samples also scored 4/4/4. The old
request failed to parse 2 of 144 samples; the new one 0 of 72. The failed landing condition
triggers the UC3 prose step, which is deferred to TODOS. Its `manifest.json` entry was priced
separately (`priced_at`, `funding`) and was added by hand.

## Default judge on `claude-fable-5-2` (GST-3801, 2026-11-25)

The default judge (`CLAUDE_JUDGE_EVAL_MODEL`, `lib/eval-model.ts`) moved from
`claude-fable-5-1` to `claude-fable-5-2` in #4811. None of this directory's live
corpora served it: `arm` and `arm-pair` belong to the arm benchmark, whose judge
stays pinned to `claude-fable-5-1` (`ARM_JUDGE_MODEL`) for its frozen
preregistration, and the other corpora serve no configuration. So the check on
5.2 used the labelled controls that already exist next to the default judge's callers:

| Labelled controls | Items | `claude-fable-5-2` | `claude-fable-5-1` |
|---|---|---|---|
| `plan-decision-classification` (`test/fixtures/plan-decision-classification.ts`) | 4 calibrations | PASS 1/1 (4 judge calls, each recorded as `claude-fable-5-2`) | not rerun |
| `plan-devex-peer-comparison-classification` (`test/fixtures/devex-peer-comparison-classification.ts`) | 3 calibrations | PASS 1/1 | not rerun |
| `test/redact-semantic-pass.eval.ts` | 5 flag, 5 clean, 1 injection | 11/11 | 11/11 (same items, `GSTACK_EVAL_MODEL_JUDGE`) |

Every input agreed with its label on 5.2: 18 labelled inputs (4 + 3 + 11), one sample
each, and the 11 redaction inputs also agreed on 5.1 when run as a pair. That is not
a kappa estimate: it shows the new judge did not move on these controls and says
nothing finer. The runs were local (run id `gsta856-judge52`, 2026-11-25), outside CI.

The remaining callers of the default judge have no labelled outputs to replay, so
they were not recalibrated: `safety-ship-stale-evidence` (gate tier),
`outcomeJudge` (`qa-b6/b7/b8`), `judgePosture` (office-hours and plan-ceo energy
cases), the DESIGN.md quality judge, `diagram-authoring-quality`,
`safety-design-risk-stop`, the planning-wave judges, `office-hours-section-loading`
and `plan-ceo-split-overflow` (periodic or marathon). Calibrating any of them means
building a labelled corpus first. `test/helpers/benchmark-judge.ts` scores
`gstack-model-benchmark --judge` output for people and gates no test.

## Arm benchmark judge on `gemini-4-neon` (2026-12-23): not calibrated

New arm-benchmark runs use Neon (`ARM_JUDGE_MODEL`), independent of Claude, and start a new
series (`test/fixtures/arm-benchmark/BASELINE-2026-12.md`). The saved `arm` and
`arm-pair` runs above stay labelled `claude-fable-5-1` (`ARM_CALIBRATED_JUDGE_MODEL`)
and do not certify the new judge: `pairJudgeDecides` refuses a calibration made with
another model. Both 5.1 configs are now historical: `scripts/judge-calibration.ts` analyzes
them and refuses to price, run or resume them. The live configs read the same corpora
and save under their own directories:

| Live config | Corpus | Calls | Estimate |
|---|---|---|---|
| `arm-gemini-4-neon` | `arm` | 216 | $1.85 |
| `arm-pair-gemini-4-neon` | `arm-pair` | 144 | $2.17 |

Estimates use the saved token counts at $3 and $15 per million tokens. Neither run has
been made. `manifest` estimates live configs offline at 3 UTF-8 bytes per input token
and writes `<config>/manifest.json`; the root manifest is the October comparison.

Before each call, the runner reserves one input token per byte of prompt and schema,
256 more for message framing, and the full output limit. It replaces that reservation
with priced usage when reported. A row with `usage: null` keeps the reservation in
`cost_usd`, including on resume. This is a budget debit, not a measured charge.
