---
bump: minor
---
### Removed
- **gstack no longer keeps review records.** Round counts, review receipts and their carries, the matching of findings from one round to the next, extra-round grants, reviewer plans and budgets, and the skill steps and checks that only served them are gone. Before a merge gstack asks its three questions and nothing else.
- These commands are gone: `gstack-review-plan`, `gstack-review-dispatch`, `gstack-review-scope`, `gstack-review-continuity`, `gstack-receipt-count`, `gstack-state-matrix`, `gstack-built-verify`, `gstack-vendored-verify` and what was left of `gstack-simple-review`. `gstack-ship-receipt` only checks documentation sizes (`docs-caps`) now. Its other commands, `gstack-approvals rule` and `gate`, and `gstack-ship-queue ready --base-red` refuse and say what to do instead.
- The ship policy keys `review`, `review_scope`, `review_content_patterns`, `review_vendored`, `review_built`, `bookkeeping` and `mechanical_retake` do nothing. gstack warns when it finds one; you can delete it.
- The pull request description no longer gets a gstack footer.

### Changed
- **Old records block nothing, except an owner's stop.** A stop somebody typed, on this machine or in a pull request's description, and an approval the owner rejected still hold a merge. Set new ones with `gstack-land-check hold`. A stop kept only on one machine is seen only there.
- `.gstack/approval-classes.json` is now read by `gstack-land-check`, before a merge. An approval has to name its class and digest (`for <class>@<digest>`); a plan's digest alone no longer counts.
