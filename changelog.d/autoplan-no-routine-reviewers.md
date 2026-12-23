---
bump: minor
---
### Changed
- **`/autoplan` no longer starts model reviewers on a normal run.** The agent writing the plan thinks it through once and brings you one plain-English approval step: the choices, the alternatives, the trade-offs, what can't be undone and what's still uncertain. That step says no model reviewed the plan. Nothing is built before you answer, and changing the plan afterwards starts no reviewer either.
- **One reader runs when a wrong plan would do lasting harm.** If the plan names data lost for good, private data exposed, access widened, or an outside effect that can't be taken back, one reader checks that harm and nothing else. When no reader can run, the approval step tells you and asks what to do.
- **You can still ask for reviews.** `/plan-ceo-review`, `/plan-eng-review`, `/plan-design-review` and `/plan-devex-review` are unchanged. `--full`, `--ceo-only` and `--crossfire 1|2|3` bring back the reviewers inside `/autoplan`. A reviewer an older gstack already started finishes the way it began.
- `gstack-autoplan next` now needs four sections in the plan (`### Alternatives`, `### Trade-offs`, `### What can't be undone`, `### What's still uncertain`) and names any that is missing (`PLAN_DISCLOSURES_MISSING`).
- **The approval step tells you where the plan's research falls short.** When a plan should have looked for existing work first, the step lists what is missing: no research section, a source that could not be checked, a claim its own rows don't support, or research that stopped at its limit. A question research left open becomes its own choice.

### Removed
- The four in-session review phases of `/autoplan`, the hook that policed their order, and the opt-in `/autoplan` stop gate. `./setup` removes the stop gate's hooks from `~/.claude/settings.json`, and `--autoplan-gate` is no longer a flag.

### Fixed
- `gstack-autoplan next --crossfire off --no-outside` on Capy no longer asks for a plan reviewer.
