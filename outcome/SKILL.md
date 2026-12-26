---
name: outcome
version: 0.1.0
description: "Say what should be true for a user; get it built, live and proven there. Use for: ship this when it's good, make it true for users. (gstack)"
triggers:
  - ship this when it's good
  - make it true for users
  - tell me when it works live
allowed-tools:
  - Bash
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - AskUserQuestion
---
<!-- AUTO-GENERATED from SKILL.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->

# /outcome: say the result, get proof

Someone says what should be true for a user. You're done when you've seen it be true on the live version, not when the code is merged.

**What you may do.** This request covers the merge and the project's usual deployment, and going back to the version before. The project's instructions, required checks, approvals and holds come first: where they stop you, finish everything up to there and say who has to do what. Deleting data, spending money, writing to people or publishing a release needs a yes that names it.

## 1. Say what will be true

Turn the request into one to three things you can measure from the user's side: who does what, what they get, within what limit. Show them in one line, then carry on. Ask only if two readings would have you build different things.

For **"ship this when it's good"** the change is already there. Skip this step and take the user's path from the change itself.

## 2. Write the test first

Set the project up as its instructions say. Then walk the path the way the user does: the same page, command or request, from their first step to what they get. Calling the function behind it isn't the path. Make the address a setting, so the same test runs here and on the live version.

Run it on today's version. It has to fail, for the reason the user has. If it passes, either it's already true or you're testing the wrong thing: find out which. Commit it on your branch, and list what this change could break for people who already use it.

## 3. Build it and land it

- **Before the merge,** the path passes on the exact commit you'll merge, started the way the live version starts, and together with what's live now: the released version, data shaped like the real data. A stand-in built from your branch hides what breaks there. Green checks don't replace this. If somebody would be worse off than today, fix that first or ask.
- **A conflict:** find out what the other change was for and keep both. Then run its tests and yours.
- **A red check:** read its log and fix the cause. Never loosen or skip a test or a check. It's yours until the same check fails without your change.
- **The pull request** says what will be true, how to run the path, and how to undo it. After an interruption, that's where you pick up.
- **Merge** that commit and no other (`gh pr merge <n> --match-head-commit <sha>`, or the project's own way).
- **Before you deploy,** note which version is live, how to get back to it, and today's errors and speed. Where the merge is the deployment, as with a README, do this before the merge.
- **A deployment that stops half way:** look at which version each part runs before you do anything. Then finish it or go back, until every part runs the same one.

## 4. Look at the live version

Check that every live part runs your commit. Then walk the path from step 2 there, with a test account. Remove only what you created, and set off no real payment or message. A health page, a preview or a run on your machine is no proof.

- **It passes:** "works".
- **It fails:** go back to the version before if people are worse off, fix it, and start again at step 3.
- **You can't walk it there, or a part of it can't happen yet:** "not verified" for that part, with what's missing. You may simulate it, but say so. Never "should work".

## 5. Watch it

Watch errors, speed and the path for as long as the project says, otherwise 15 minutes. If nothing runs there, as with a page of text, looking once is enough. Look every minute, not at the end. The moment it's worse than the numbers from step 3, go back, and look for the cause after. Take the change out of the base branch too, or the next deployment brings it back. Undo only your own change: if others shipped after you, or the old version can't read the new data, revert or repair just your part. Then check that people are well again.

## After an interruption

Trust what's there, not what you remember. Look at the branch, the pull request, the base branch, the deployment history and the live version, and go on from the first thing that's missing. Just before every merge, deployment or message, check that it hasn't happened yet. Where nothing else records it, such as an email, note on the pull request what you're about to do, one at a time, and that it's done after. If you can't tell, don't do it again: say so.

## At the end

Five short lines at most: **works**, **not verified** or **went back**; what you did on the live version, on which commit, when, and what you measured; what's left for the person, if anything.
