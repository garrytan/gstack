### Fixed
- A critical or blocking finding from an earlier review can no longer drop out of a ship. It stays open under its own id until a later review confirms that finding is closed, with evidence, or its owner rules on it. A lower severity, a note, a new run, a changed line or a clean review that never mentions it does not close it.
- A critical or blocking HIGH that was only ever logged as `fixed` or `auto-fixed` by its author now needs a review to confirm it before the change ships. The review that already runs after a fix is asked about it, so an ordinary fix needs no extra review.
- Reviewers are now shown each open finding by id and asked to answer it, so a real fix still clears in the review that runs anyway. If the review already ran without that question, `gstack-review-plan` sends one reader for those ids; this does not count as a review round.
- An open finding also survives a recorded branch rename, a review of uncommitted work, and an earlier review whose saved findings file was lost or edited.
- Confirming a fix with `action: "fixed"` and `status: "verified_closed"`, or confirming it again after its file changes, no longer stops the branch as a repeated finding or a failed fix.
- A review can now close a false alarm by recording it `verified_closed` with evidence. Before, the receipt was refused unless the row also said `action: "closed"`.
