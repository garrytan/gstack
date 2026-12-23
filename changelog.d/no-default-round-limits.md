<!-- important -->
### Removed
- **`/autoplan`, `/review` and `/office-hours` no longer stop after a set number of rounds.** Each used to stop after one, two or three. Now `/review` and `/office-hours` go on while something serious is open and the code or design keeps changing, and `/autoplan` reviews a changed plan as often as you ask. Saved `/autoplan` limits you didn't type yourself are ignored; in a run started before December 17, type yours again. `--max-rounds` still limits one `/autoplan` run. `gstack-office-hours-review` no longer takes `--max-rounds` or `--fixes`.

### Fixed
- **A wrong or missing round number no longer blocks a pull request or causes another review.** gstack matches each review to the code it read. A review of other code, a changed answer or an open serious finding still blocks.
