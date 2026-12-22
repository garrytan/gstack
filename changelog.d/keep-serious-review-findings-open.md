### Fixed
- A critical or blocking finding from an earlier review can no longer drop out of a ship. It stays open under its own id until a later reviewer confirms that finding is closed, with evidence, or its owner rules on it. A lower severity, a note, a new run, a changed line or a clean review that never mentions it does not close it.
- A critical or blocking HIGH that its author logged as `fixed` or `auto-fixed` now needs a reviewer to confirm it before the change ships. The review that already runs after a fix is asked about it, so an ordinary fix needs no extra review.
- Reviewers are now shown each open finding by id and asked to answer it, and gstack records those answers when it saves the reply. Nobody copies them into the log. If the review already ran without that question, `gstack-review-plan` sends one reader for those ids; this does not count as a review round.
- `gstack-review-log` now refuses a row that calls a blocking finding `verified_closed` when no saved reviewer reply answers it for the current code.
- An open finding also survives a recorded branch rename, a review of uncommitted work, and an earlier review whose saved findings file was lost or edited.
- Confirming a fix with `action: "fixed"` and `status: "verified_closed"`, or confirming it again after its file changes, no longer stops the branch as a repeated finding or a failed fix.
- A review can now close a false alarm by recording it `verified_closed` with evidence. Before, the receipt was refused unless the row also said `action: "closed"`.
- A review that answers an earlier finding and also leaves notes is now recorded as clean, and an owner's ruling on an edit counts when the check runs from another branch's checkout.
