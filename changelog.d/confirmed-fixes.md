### Fixed
- **A fixed finding stops blocking.** `gstack-approvals fixed` closes a serious
  review finding by its test: gstack runs the test on a commit that still has the
  bug, where it has to fail, and on the current commit, where it has to pass. You
  don't need another review or a ruling for it, and it works on findings in older
  records too. It opens again if that test's file changes, until you run the command
  again, or if a reviewer raises it again. A count of serious findings that has no
  ID still needs a finished review.
- **A reviewer who confirms a fix no longer adds a finding.** When a later review
  said an earlier finding was fixed and gave no review ID, `gstack-ship-receipt
  write` counted that answer as a new open finding and refused with
  `REVIEW_UNRECORDED_BLOCKERS`.
