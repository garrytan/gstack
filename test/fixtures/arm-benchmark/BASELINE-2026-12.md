# arm-benchmark on the newest models (series arm-benchmark-2026-12)

kind: quick look
question: do the harness, both arms and both judges run cleanly on the newest Opus and Neon, and do the two arms differ enough to be worth a counted run
decision: whether to open a counted run with its own preregistration
stop: at the spend cap, or after 3 pairs on each of the 3 tasks
cap: $25
proceed: write a counted preregistration with a judge from another model family and 100 hand labels
revise: fix the harness fault, then look once more inside the same cap
kill: close the question; the instrument stays a harness check

Written 2026-12-22, before any run on these models. It starts a new series. PREREG.md beside it is the frozen plan of the earlier runs (Opus 5.5 arms, Fable 5.1 judge) and is not edited or rerun; results of the two never share a table or a trend.

## Arms
- `claude-opus-5-6#build-discipline`: Claude Code `claude -p` with the build-discipline skill from this checkout installed, routed and invoked by the prompt; 40 turns, 8 minutes; $2.00 reserved per cell.
- `claude-opus-5-6#no-gstack`: the simple baseline. Same model, fixture, tools, limits and ticket; no skill folder, routing line or invocation line; $2.00 reserved per cell.

## Not included
A previous-release arm is not included: the two extracted sections are byte-identical at v1.113.2.0, v1.113.3.0 and this commit (sha256 prefix d863200b1118), so it would measure only noise. Add it, on the same model, when that text differs from the previous release.

## Models
| role | model | earlier series |
|---|---|---|
| both arms | claude-opus-5-6 | claude-opus-5-5 |
| per-diff and paired judge | gemini-4-neon | claude-fable-5-1 |

Use the same independent judge on both sides. Neon has not been calibrated: the saved `arm` and `arm-pair` calibrations measured Fable 5.1 only. The paired judge does not decide until its own calibration passes, and the per-diff score is a diagnostic. This look publishes no number.

## Estimated spend
| item | calls | estimate |
|---|---|---|
| cells | 18 | $1.58, at $0.0876 per Opus skill cell (model panel, 2026-10-30) |
| per-diff judge | 18 | $0.15, at 1,895 input and 191 output tokens per call |
| paired judge | 18 | $0.27, at 3,424 input and 319 output tokens per call |
| total | | about $2.00 |

Token counts per judge call come from the saved Fable 5.1 calibrations, priced at Neon's $3 and $15 per million tokens. Opus 5.6 costs $4 and $20. Token counts may differ, especially for thinking, and arm-benchmark cells were never measured on their own. Both labelled calibrations on Neon would cost about $4.01 combined. Neither has run.
