---
bump: minor
---
### Changed
- **gstack asks three questions before it merges a pull request, and no longer checks review records.** Did the tests pass on this exact commit? Is a serious finding, a hold or a rejected approval still open? Did a change that can't be undone get its second look, by whom and on which commit? `gstack-land-check --pr <n> --sha <commit>` answers all three with yes or no and says how to fix each no.
- **A change you can undo gets tests and CI, and no reviewers.** `/gstack-ship` starts none and writes no review receipt. Say how to undo the change in the pull request's description.
- **A change that can delete data, leak something or send money gets readers.** Write `Can't be undone: <harm>` in the description, and `review/second-look.md` shows how to ask two models and put their answers on the pull request. One named, finished look is required; the page asks for two.
- **Findings live on the pull request, each with an ID.** Every machine and every agent sees the same list. A closed finding stays closed unless the lines that settled it change. An unfinished answer never counts as a look, but what it found still does. On a public repository the wording of a finding stays on your machine.
- **An app that posts for your agents can write on that list.** Name it in `.gstack/land-check.json` on the base branch: `{"trusted_accounts": ["capy-ai[bot]"]}`. What any other account without push access writes there shows as a warning and doesn't count. On Capy, `gstack-land-check` never posts as you; it hands the comment to Capy's own tool.
- `/land-and-deploy`, `/review`, `/codex review` and the merge commands `gstack-ship-queue land`, `ready`, `train` and `wave` ask the same questions. `/land-and-deploy` asks again right before it merges.

### Removed
- `gstack-ship-queue land --accept-gate-disposition`. Close the finding instead, with `gstack-land-check close --accepted-by <owner> --words '<their words>'`.
- Merges no longer refuse over a missing or old receipt, a round count or a review that ran against another commit. Records an older gstack wrote never block anything. If one still holds an open finding, add it with `gstack-land-check add`.
