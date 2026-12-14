---
important: blocker
---

- Fix six false two-round review cap lockouts during `/gstack-ship`: allow fully ruled-dispositioned round-2 passes to advance to Step 11 voices and write a ship receipt, normalize non-canonical `--pass` IDs and deduplicate single-round stub history, avoid counting zero-reader pre-dispatch aborts or cancelled zero-reader passes, honor an explicitly authorized read-only final verification pass without adding fix-round churn, and prevent stopped or commit-moved review rows from stealing historical voice blockers.
