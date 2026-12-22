### Changed
- `gstack-simple-review` (off by default) now asks every reviewer whether a change could do harm that undoing it would not repair, such as deleting data for good or breaking when an older copy still runs beside the new one. A "yes", or no answer, brings in a second reviewer from another model family. Changes to deletion code, migrations, stored-format versions and preview checks bring one in automatically.

### Fixed
- In `gstack-simple-review`, only a later approval in the person's own words, for the same commit or the same scope, lifts an owner's refusal. An approval from an experimental lab session never does, and a review recorded in one can raise a blocker but never counts as a pass.
- An unrelated edit no longer asks both reviewers to look again just because the branch also contains a sensitive file.
- `gstack-simple-review settle --through <run> --cost <usd>` adds the cost of reviews recorded without one, so a branch with a spend limit can continue. It stops if another review arrived meanwhile.
- `gstack-simple-review` refuses a reply whose last answer was cut off, and a cost that is not a real dollar amount.
- `gstack-simple-review` keeps the open blockers in a review record saved before this release and asks for the reviews again, because the old record could count a review from a lab session. An older gstack refuses a record saved by this one.
