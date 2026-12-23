### Changed
- **Two quick edits to a pull request in this repository no longer leave a cancelled "Plain title" check beside the good one.** The check runs on every new commit and every edit.

### Fixed
- **A skipped workflow run no longer hides an earlier failed one.** `gstack-ship-queue ready` and the merge queue used to count a failed run that never started a job as replaced by any later run of the same workflow, even one that skipped all its jobs.
