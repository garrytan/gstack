### Changed
- **This repository's "Plain title" check no longer runs when only a pull request's description changes.** It still runs on every new commit and when the title or base branch changes. Two quick edits no longer leave a cancelled check beside the good one.

### Fixed
- **A skipped workflow run no longer hides an earlier failed one.** `gstack-ship-queue ready` and the merge queue used to count a failed run that never started a job as replaced by any later run of the same workflow, even one that skipped all its jobs.
