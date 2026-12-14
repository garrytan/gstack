---
important: blocker
---
**Keep finished reviews valid when doc wording edits leave existing numbers unchanged.**

### Fixed
- **Post-review doc wording edits around unchanged numbers**: When a post-review documentation edit rewrites plain prose on an existing line whose numeric tokens (such as ratios like `8/12` or durations like `(1.4 s)`) stay byte-for-byte unchanged within the same diff change block, `docsChangeSince` and `checkStageTreeCarry` now treat the edit as plain documentation instead of refusing with `docs_claim_changed` / `STAGE_RESUME_STALE_TREE`. Modified, newly added, duplicated, unit- or keyword-changed, or cross-hunk-moved numeric claims continue to fail closed.
- **Unified diff hunk parsing for `++`-prefixed doc lines**: `lib/review-stage-carry.ts` now tracks `@@` hunk boundaries when scanning added documentation lines for credential-printing patterns, so genuine added lines beginning with `++` (rendered as `+++...` in unified diffs) are inspected rather than skipped as `+++` file headers.
