---
bump: minor
---

- **Proactive conflict detection and disposable pre-admission checks.** Added a read-only pre-admission module and CLI (`crew/lib/ship-queue-preadmit.ts`, `crew/bin/gstack-ship-preadmit`) that runs `git merge-tree` against the latest base commit to classify pull requests as up to date, cleanly mergeable, or conflicting before queue admission. Clean behind-base merges are materialized and verified in a temporary detached worktree that is always removed in `finally`, head and base commits are revalidated before passing, and semantic conflicts or failed checks return structured handoff details without mutating live branches or remotes.
