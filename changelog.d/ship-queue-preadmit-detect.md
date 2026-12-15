---
bump: minor
---

- **Detect-only pre-admission conflict and dependency-drift probing.** Added `crew/lib/ship-queue-preadmit.ts` and `crew/bin/gstack-ship-preadmit` to run zero-mutation `git merge-tree` conflict detection (Git >= 2.38, conservative bare-sandbox defaults without repo `.gitattributes` merge drivers), immutable-tree dependency-drift checks, and batch-wide local base/head ref revalidation without fetching, modifying the checkout, or running untrusted verification commands in-host.
