---
important: blocker
---
**Unblocked zero-risk light code reviews with dedicated reliability prompts and decoupled exact-tree review stages.**

### Fixed
- Unblocked zero-risk light code reviews that failed to complete under security-framed prompts by splitting zero-risk light diffs onto dedicated reliability and correctness checklists and briefs while keeping full-depth security prompts unchanged.
- Tightened linear-time security risk detection across HTTP/server/socket handlers, auth/session/permission checks, cryptography, subprocess execution, SQL queries, deserialization, filesystem path boundaries, and hardcoded credentials so risk-bearing diffs deterministically escalate to full security review.

### Added
- Added exact-tree review stage tracking, bounded single-stage resume (`gstack-review-dispatch stage-status` and `resume`), and ship-receipt refusal on incomplete or stale mandatory stages (`RECEIPT_REVIEW_INCOMPLETE`, `STAGE_RESUME_STALE_TREE`).
