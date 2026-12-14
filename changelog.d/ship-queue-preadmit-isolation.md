---
bump: minor
---

- **Proactive conflict detection and disposable pre-admission checks.** Added a read-only pre-admission module and CLI (`crew/lib/ship-queue-preadmit.ts`, `crew/lib/ship-queue-preadmit-isolation.ts`, `crew/bin/gstack-ship-preadmit`) that runs isolated `git merge-tree` checks against the latest base commit to classify pull requests as up to date, cleanly mergeable, or conflicting before queue admission. Clean behind-base merges are materialized and verified in a disposable isolated clone that is cleaned up in `finally`, host checkout paths and processes are guarded against tampering, head and base commits are revalidated before passing, and semantic conflicts or failed checks return structured handoff details without mutating live branches or remotes.
