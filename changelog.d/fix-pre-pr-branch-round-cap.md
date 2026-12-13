---
important: blocker
---
**Enforce a mechanical pre-PR two-round branch review cap, fail closed on unconsumed unmatched review starts, and keep review evidence bound to exact commit and tree hashes.**

### Fixed
- **Mechanical pre-PR two-round review cap and exact-revision evidence retention**: Review dispatch (`gstack-review-plan`, `gstack-review-dispatch`, and `lib/capy-review-pass.js`) now tracks cumulative review rounds per branch in a durable ledger reconciled with the branch review log, stopping pre-PR `/gstack-ship` restarts with fresh `--run` IDs or retries from commissioning a third automated review round without a terminal disposition. Unconsumed review starts not bound to a recorded round fail closed (`AMBIGUOUS_REVIEW_START`) on new dispatches and unrelated manifests while allowing the original matching pass manifest to resume. Valid review evidence stays bound strictly to exact `HEAD` commit and `HEAD^{tree}` (plus working tree hash) so edits invalidate prior clean credit without resetting round counts, while unresolved blockers at the cap emit structured `PR_ROUND_CAP` / `STOP_RECORD` escalation and fail closed across `gstack-review-scope summary`, `gstack-ship-receipt write`/`verify`, and `gstack-ship-queue ready` until human disposition.
