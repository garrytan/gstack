---
important: security
---
### Fixed
- **gstack now refuses to push a key that you committed and then deleted in a later commit.** Deleting it left the key in the older commit, and the push published that commit too, but both of gstack's checks looked only at the final code. `/gstack-ship` and the optional pre-push hook now read every commit the remote doesn't have yet. If one holds a key, they stop, name the commit and the file without printing the key, and tell you how to take it out of every commit that holds it.
- `gstack-ship-release push` runs this check before every push, not only the early one, and prints the result as `SECRETS:`. Commits that came in with a merge of the base branch don't block you.
- Both checks ask the remote which commits it already has, instead of trusting this clone's last fetch. If the remote can't be asked, `/gstack-ship` doesn't push. If your fork is behind the project it came from, a refusal can name one of that project's commits; the message then tells you to update the fork instead of rewriting the commit.
- If a key of yours was pushed this way before this release, treat it as public and replace it. This release doesn't look through commits that are already on the remote.
- One gap stays as it was: a key is missed when the line that identifies it, such as a private key's `BEGIN` line, isn't added by the same commit as the key itself.
