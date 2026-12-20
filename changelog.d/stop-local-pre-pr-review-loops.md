### Changed
- Clarify in `/review` and the `/gstack-ship` driver that once local tests pass, contributors should open the PR and run `/gstack-ship` once against live CI and PR review instead of looping repeated local pre-PR multi-role review passes.

### Fixed
- Replace the stale `keep it and run /gstack-ship again` hint in `gstack-ship-release finish --review-loop-exception` with a direct pointer to ruled-edit disposition (`docs/ship-policy.md#ruled-edits`) while keeping `--review-loop-exception` and post-review edits fail-closed with exit code 3.
