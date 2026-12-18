---
bump: minor
important: blocker
---
### Fixed
- **Zero-reader orphan review-start recovery (`gstack-review-log --abort-start`):** Added a fail-closed `--abort-start TOKEN [--reason TEXT]` recovery path in `bin/gstack-review-log` and `lib/branch-review-rounds.ts` (with `head` and `tree` recorded on `gstack-review-log --start` in `lib/review-evidence.ts`) so a dangling `in_progress` start token left behind when a dispatch fails before any reader starts no longer locks the branch under `AMBIGUOUS_REVIEW_START`. Recovery appends a durable audit record before removing the token, resumes idempotently across crashes, and unconditionally refuses when the token does not match the exact repository, branch, `HEAD`, tree, and working tree or when any dispatch, `voice_slot`, `superseded_attempts` entry, or review-log row on `(head, tree)` has dispatched readers or an unreadable, missing, or corrupt manifest or ledger.
