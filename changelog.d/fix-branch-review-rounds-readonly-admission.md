---
important: blocker
---
**Admit owner-authorized post-cap read-only verification reviews on descendant fix commits and harden review-round reconciliation against stale-blocker and timestamp bypasses.**

### Fixed
- **Post-cap `read_only_review <sha>` admission on descendant commits**: When a branch hits the 2-round review cap with blockers on an older commit and the author commits targeted fixes on a new descendant `HEAD` with an explicit owner `read_only_review <new-sha>` approval, `lib/branch-review-rounds.ts` now checks whether the current `HEAD` has no open blockers and whether every previously blocking file was modified or deleted on a descendant commit before admitting the single read-only verification pass, while keeping same-tree retries, unapproved runs, and current-head blockers fail-closed.
- **Review-round reconciliation, voice-blocker scanning, and intermediate stop enforcement**: Hardened `reconcileRounds` against pre-stop timestamp hijacking (with safe whole-second truncation handling), cross-head/cross-pass tree hijacking, voice-vs-review role confusion, and duplicate-pass clean overwrites; unified voice-blocker scanning across legacy numeric counts, `end_wtree`, derived `--findings` files, severity-less/high findings, and verified outside-deferred findings; enforced intermediate `rangeCommits` stops in `evaluateRuledEditsAt`; and prevented later `cap-refusal` stops from shadowing earlier unlocated `stop` blockers in `unresolvedCapStopAt`.
