### Fixed
- A serious finding is no longer lost when a review's run folder is deleted before the review is logged. gstack keeps a copy of each collected reply beside its other state, so the finding still blocks until a reviewer answers it.
- A review that was interrupted and whose run folder was then deleted no longer blocks every later review of the branch with `AMBIGUOUS_REVIEW_START`.
