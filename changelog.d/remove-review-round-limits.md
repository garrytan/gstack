---
important: blocker
---
### Changed
- Review rounds no longer have a limit. `/gstack-ship` and `/review` dispatch round 3, 10 or 100 on the same terms as round 1; the count is only reported. A round that finds more than it closes no longer stops the review either.
- `/autoplan` no longer stops an unattended review after two rounds (or a lean one after one) and closes it with findings still open. `--max-rounds` still sets a cap when you want one, and a run an older gstack started drops the default it saved.
- The old switches for a two-round cap (`review_cap_mode: fixed2`, `GSTACK_REVIEW_CAP_MODE`, `GSTACK_REVIEW_CONVERGENCE_ROLLBACK`, `GSTACK_REVIEW_CONVERGENCE_PILOT=0`) are accepted and do nothing.
- A small, low-risk change gets fewer repeat reviewers. Fixing its blocker no longer adds the Red Team and a second-model review to the next pass; an open blocker, a new critical finding or a risky change still does. A small change at standard depth gets the Red Team only for those reasons or above 200 runtime lines.
- `/gstack-ship` launches exactly the reviewers its plan lists. The older size and scope rules in its instructions, which could name others, are gone.

### Fixed
- Explicit spend and time ceilings, scope drift and a rejected `read_only_review` now stop a review from the first round, not only after the second.
- A review that does not mention an earlier serious finding no longer locks the branch. The next review runs in full, the finding stays listed by its id, and shipping stays blocked until a reviewer closes that id.
- When a review reports the same finding again, or a closed one comes back, another review of the same code is still refused, but a new commit is reviewed. Shipping stays blocked until the finding is closed.
- One dispatch with a wrong `--prior-rounds` or `--prior-full` no longer locks the branch out of every later review.
- A stop an older gstack recorded only because of a round count no longer blocks dispatch, the receipt or the queue. A stop that also names a safety, spend, owner or critical-defect reason still does, and every record stays in the ledger as written.
- An interrupted, unlogged, unavailable or damaged review pass no longer stops a branch for good, whatever the round count. The commit gets a fresh full review, and earlier findings stay open until it answers them, including findings only that pass's own files hold.
- A stop you type after one of gstack's own prefixes, such as `PR_ROUND_CAP: owner hold`, is recorded as your stop and keeps blocking.
- A fix a review already confirmed no longer counts as a finding that came back when a later review confirms it again. A finding that really returns still reopens and blocks shipping.
- A finding logged with `"disposition":"closed"`, which does not say how it was settled, no longer leaves the open list. `gstack-review-log` refuses the value in a new row and names the ones it accepts.
- An old log row that matches no review round, and any other record gstack cannot match or read, no longer stops a branch for good. Only a fixed list of reasons can refuse a review, and each refusal now ends with a `CLEARED_BY:` line saying what clears it.
