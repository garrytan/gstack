---
important: blocker
---
**Decoupled exact-tree review stages and zero-risk light reliability review.**

### Added
- Split zero-risk light code reviews onto dedicated reliability and correctness checklists and briefs while keeping full-depth security prompts unchanged.
- Added exact-tree review stage tracking, fail-closed single-stage resume (`gstack-review-dispatch stage-status` and `resume`), and ship-receipt refusal on incomplete or stale mandatory stages (`RECEIPT_REVIEW_INCOMPLETE`, `STAGE_RESUME_STALE_TREE`).

### Fixed
- Tightened linear-time security risk detection across HTTP/server/socket handlers, auth/session/permission checks, cryptography, subprocess execution, SQL queries, deserialization, filesystem path boundaries, and hardcoded credentials so risk-bearing diffs deterministically escalate to full security review.
