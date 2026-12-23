### Fixed
- A critical or blocking finding from an earlier review can no longer drop out of a ship. It stays open under its own id until a regression test shows the fix or its owner accepts the risk. A lower severity, a note, a new run, a changed line or a clean review that never mentions it does not close it.
- A critical or blocking HIGH that its author logged as `fixed` or `auto-fixed` stays open until a test shows the fix, so a fix with a test needs no extra review.
- Reviewers are now shown each open finding by id and asked to answer it, and gstack records those answers when it saves the reply. Nobody copies them into the log. An answer closes a finding only when it says why no test can show the fix.
- `gstack-review-log` now refuses a row that calls a blocking finding `verified_closed` when no saved reviewer reply answers it for the current code.
- An open finding also survives a recorded branch rename, a review of uncommitted work, and an earlier review whose saved findings file was lost or edited.
- Confirming a fix with `action: "fixed"` and `status: "verified_closed"`, or confirming it again after its file changes, no longer stops the branch as a repeated finding or a failed fix.
- A false alarm closes with a test that passes on both the code it was raised on and `HEAD` (`gstack-review-log --not-a-bug '<finding id>' --test <file>`).
- A review that answers an earlier finding and also leaves notes is now recorded as clean, and an owner's ruling on an edit counts when the check runs from another branch's checkout.
