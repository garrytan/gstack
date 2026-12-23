# Model panel on the newest models (series model-panel-2026-12)

kind: quick look
question: do all eight arms run cleanly with the newest Opus and Sonnet, and is the panel still near ceiling
decision: whether to open a counted run on harder tasks with its own preregistration
stop: at the spend cap, or after 3 trials of each task on each arm
cap: $15
proceed: write a counted preregistration on tasks with room to improve
revise: fix the harness fault, then look once more inside the same cap
kill: close the question; keep the panel as a harness check

Written 2026-12-22, before any run on these models. It starts a new series. PREREG.md beside it is the frozen plan for the Opus 5.5 and Sonnet 5.5 panel and is not edited or rerun; results of the two never share a table or a trend. The tasks, fixtures, hidden checks, limits and INFRA rules are the ones PREREG.md describes. No judge is used.

## Arms
- claude-opus-5-6 Anthropic route, build-discipline skill and its CLAUDE.md routing line, reserve $2.00 per cell
- claude-opus-5-6#no-gstack Anthropic route, plain CLAUDE.md, no skill, reserve $2.00 per cell
- claude-sonnet-5-6 Anthropic route, build-discipline skill and routing line, reserve $1.00 per cell
- claude-sonnet-5-6#no-gstack Anthropic route, plain CLAUDE.md, no skill, reserve $1.00 per cell
- particle-ai/particle-1 OpenRouter route with no Anthropic credential, build-discipline skill and routing line, reserve $0.15 per cell
- particle-ai/particle-1#no-gstack OpenRouter route with no Anthropic credential, plain CLAUDE.md, no skill, reserve $0.15 per cell
- deepseek/deepseek-v4.1-flash-1017 OpenRouter route with no Anthropic credential, build-discipline skill and routing line, reserve $0.15 per cell
- deepseek/deepseek-v4.1-flash-1017#no-gstack OpenRouter route with no Anthropic credential, plain CLAUDE.md, no skill, reserve $0.15 per cell

## Notes on the arms
The no-gstack arms are the simple baseline. A previous-release arm is not included: the skill text under test is byte-identical at v1.113.2.0, v1.113.3.0 and this commit, so it would measure only noise.

particle-1 and DeepSeek V4.1 Flash are the low-cost models this panel measures. They were not rechecked for newer releases.

## Estimated spend
120 cells, about $4.19: per skill cell, Opus $0.0876, Sonnet $0.0373, particle-1 $0.0070 and DeepSeek $0.0078 (measured 2026-10-30), 30 cells each. Opus 5.6 and Sonnet 5.6 cost the same per token as 5.5. No-gstack cells were never measured and are assumed to cost the same; the newest models may use more or fewer tokens.
