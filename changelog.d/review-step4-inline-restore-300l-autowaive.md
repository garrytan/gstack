### Fixed
- `/review` now inlines its core severity rules (verified silent safety/upgrade-gate bypasses and broken CLI contracts stay blocking; same-root-cause findings merge into one canonical blocker) directly in `review/SKILL.md`, restores full `>300`-line specialist dispatch, and auto-waives the `outside-voice` contract item when `codex_reviews=disabled` or `--no-voice` is set.
