---
important: blocker
---
- **`gstack-ship-receipt write` no longer refuses a valid pull request because git lined up a blank line two different ways.** The approval-class check compared git's added-line count, taken at git's default context, with a diff taken at zero context. On some edits git aligns a repeated line (usually a blank one) differently in those two modes, so the counts differed by one and the receipt failed with a message blaming an unresolvable `origin/<base>`. Both reads now use zero context, so git gives the same diff to each. When the branch's diff really can't be read, the check now says so with its own code, `APPROVAL_DIFF_UNREADABLE`, instead of telling you to fetch the base.
