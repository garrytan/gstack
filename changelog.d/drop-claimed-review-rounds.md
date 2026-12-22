---
important: security
---
**gstack's landing checks now refuse in several cases where a serious review finding was still open.**

This is a partial fix, and more changes to these checks will follow. If you already marked a pull request ready, run `/gstack-ship` on it again after upgrading, on the machine that reviewed it.

### Fixed
- gstack could write a ship receipt, mark a pull request ready and land it even though a reviewer had logged a critical finding that nobody had fixed or ruled on. Writing the receipt, checking it, `gstack-ship-queue ready`, `verify --pin` and `land` now all refuse while the review log on that machine shows one open, even when the receipt was written earlier or by an older version. Upgrading fixes this.
- A later review of the same code no longer closes a serious finding by leaving it out or listing it as a note. The code has to change and be reviewed again, or the owner has to rule on the finding.
- Each receipt now lists the reviews behind it. gstack refuses to land when one of them isn't in the review log on the machine doing the landing, or when a receipt from an older version doesn't list any. Run it on the machine that did the review, or review the exact commit again in full on this one: a complete, clean review there replaces the earlier receipt. A record that isn't a finished review doesn't count as one, and neither does a review logged without its start or one the code changed under.
- A critical finding that `/review` or `/codex` logged now stops landing like one `/gstack-ship` logged, however that review was started. Fix it and have the change reviewed again, or have the owner rule on it.
- A code change with no review on record is refused unless its receipt says so. If undoing the change would put everything back, `gstack-ship-receipt write --not-reviewed "<how to undo it>"` records that, and every shipping step then prints `NOT REVIEWED: can be undone`. Docs-only changes land as before.
- Receipts and stops no longer add clean review rounds that never ran. Rounds that earlier versions added this way no longer count as reviews.

### Known limits
- To hold a pull request, type the hold. It blocks on every machine that reads the pull request, but it can't be lifted yet.
- A rejected `ship_hold` approval can be lifted, by approving it later. Use one only when the change will land on the machine that recorded it, or on one that shares its approvals folder (`GSTACK_APPROVALS_DIR`). Other machines won't see it.
- A complete, clean review of any later commit still closes an older critical finding without mentioning it, even if that finding was logged properly and never fixed.
- A finding that was never logged can still be missed.
- A critical finding that was logged as fixed or as minor doesn't stop landing, even if the code didn't change.
- A failed `/review`, or a failed second-model check inside it, doesn't stop landing when it was logged without a list of findings. If `/review` stops early or logs only a count, run it again before landing, or put a typed hold on the pull request.
- When a docs-only change has a broken citation fixed through the short citation re-check, landing refuses until the change gets one more full review.
- A critical finding logged on another machine after the pull request is marked ready isn't seen by the machine that lands it. Anyone who logs one from another machine must also put a typed hold on the pull request.
- A review started after a pull request was marked ready, and never finished, doesn't stop landing.
