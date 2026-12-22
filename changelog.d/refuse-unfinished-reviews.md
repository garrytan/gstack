---
important: security
---
**gstack no longer lands a change while a review of it is still unfinished.**

### Fixed
- `gstack-ship-queue ready`, `verify --pin` and `land` now all refuse while a review that started on that machine has neither finished nor been cancelled, even if it started after the pull request was marked ready. The refusal names the review and says how to finish or cancel it.
- A review logged as not completed, or whose reviewers still owe an answer, also counts as unfinished.

### Added
- `gstack-review-log --cancel <token or run folder> --reason "<why>"` cancels a review that won't finish and records why. A review that already reported a serious finding can't be cancelled.
- When a review's files are gone for good, the owner can ship one commit without its result. The refusal prints the exact `gstack-approvals add` command. The approval covers only that review and that commit, and doesn't close any recorded finding.

### Known limits
- A review started on another machine isn't seen by the machine that lands the change.
