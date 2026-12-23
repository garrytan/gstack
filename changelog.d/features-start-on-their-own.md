**Three gstack features now start by themselves once you have what they need.**

- **Checks before a turn ends:** add a `gstack:verify:` line to a repo's CLAUDE.md and trust it with `gstack-verify-gate --trust`, and Claude Code no longer ends a turn there while that check fails. Setup connects a check you trusted before this version. Without a trusted line nothing runs, and if you remove the hook it stays off.
- **`/autoplan` progress on Capy:** saved to your private project folder in Capy Drive, so a run survives a lost machine. It never picks a folder other people can read. Turn it off with `gstack-config set autoplan_checkpoint off`.
- **gbrain in the planning skills:** install gbrain after gstack and the next skill notices; the one after that uses it. No second setup, and nothing slower when nothing changed. Removing gbrain takes the steps out again.
