---
bump: minor
---
- **Lean standalone `/review` by default:** Standalone `/review` now runs one fast single-pass inline review and inline edge-case audit with zero default subagents, while printing risk focus hints. Pass `/review --army` (alias of `--deep`) or `--<specialist>` whenever you want multi-agent specialist fanout; `/gstack-ship`'s multi-reviewer pull-request pipeline is unchanged.
- **Stop-hook skill contract check is now opt-in:** `skill_contracts` now defaults to `off` so default installs skip per-turn Stop-hook overhead and interruptions. Opt back in anytime with `./setup --skill-contracts` (or `./setup --host codex --skill-contracts` on Codex); offline verification via `gstack-skill-contract check` keeps working.
- **Explicit deadline guard for unattended runs:** Exporting `GSTACK_DEADLINE_EPOCH` (Unix epoch seconds) lets standalone `/review`, `/learn`, and standalone outside-voice calls cleanly abbreviate or skip wrap-up work before hitting a runner deadline (logging an honest incomplete/skipped review entry via `gstack-review-log --skip-record`). Set `GSTACK_TIME_BUDGET=off` to disable it; `/gstack-ship` is never affected.
