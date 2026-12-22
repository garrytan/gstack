### Changed
- `gstack-simple-review` (off by default) now asks every reviewer whether a change could do harm that undoing it would not repair, such as deleting data for good or breaking when an older copy still runs beside the new one. A "yes", or no answer, brings in a second reviewer from another model family. Changes to deletion code, migrations, stored-format versions and preview checks bring one in automatically.

### Fixed
- `gstack-simple-review` no longer lets an approval from an experimental lab session, or one without the person's own words, lift an owner's refusal.
- An unrelated edit no longer asks both reviewers to look again just because the branch also contains a sensitive file.
- `gstack-simple-review settle --cost <usd>` adds the cost of reviews recorded without one, so a branch with a spend limit can continue.
