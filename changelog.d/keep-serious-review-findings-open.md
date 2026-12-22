### Fixed
- A critical or blocking finding from an earlier review can no longer drop out of a ship. It stays open under its own id until a later review confirms that finding is closed, with evidence, or its owner rules on it. A lower severity, a note, a new run, a changed line or a clean review that never mentions it does not close it.
- Reviewers are now shown each open finding by id and asked to answer it, so a real fix still clears in the review that runs anyway. If the review already ran without that question, `gstack-review-plan` sends one reader for those ids; this does not count as a review round.
- A review can now close a false alarm by recording it `verified_closed` with evidence. Before, the receipt was refused unless the row also said `action: "closed"`.
