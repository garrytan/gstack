---
important: blocker
---
Scoped `/gstack-ship` outside-voice briefs for docs-only diffs and added a fail-closed pre-dispatch incompatibility stop path. Pure documentation diffs (`REVIEW_CLASS: docs`, `runtime_lines=0`, no security or doc-credential triggers) now receive a hash-locked technical-documentation verification prompt while keeping mandatory cross-family review intact and leaving code and security-triggered diffs on the full defensive-security prompt. Pre-dispatch prompt incompatibility is now tracked distinctly from post-dispatch returned refusals across `gstack-review-dispatch` and `gstack-ship-receipt`, leaving review incomplete, refusing valid ship receipts, and recording local blocked stops with an explicit `next_action` instead of failing with `STOP_UNBOUND`.
