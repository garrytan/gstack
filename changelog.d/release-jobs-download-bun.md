### Changed
- **gstack's release jobs now download Bun fresh each time.** Before, they could reuse a copy that an earlier test run had saved, and only its version number was checked. We know of no case where one was changed. Nothing changes in an installed gstack.
- **Two quick edits to a pull request in this repository no longer leave a cancelled "Plain title" check beside the good one.**

### Fixed
- **A skipped workflow run no longer hides an earlier failed one.** `gstack-ship-queue ready` and the merge queue used to count a failed run that never started a job as replaced by any later run of the same workflow, even one that skipped all its jobs.
