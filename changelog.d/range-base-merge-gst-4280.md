---
important: blocker
---
- **A second review round no longer reviews code you merged in from the base branch.** When a branch merged `main` (or `master`) between `/gstack-ship` review rounds, round 2 read everything since the first round, so its reviewers, the second-model reviewer included, flagged problems in the base branch's own files and could stop `/gstack-ship` at the round limit. Round 2 now reads the whole pull request from the current merge base after such a merge, and findings in files only the merge brought are left out of the fix list.
