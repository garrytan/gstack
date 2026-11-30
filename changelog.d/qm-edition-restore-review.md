---
important: blocker
---
**QM's gstack edition includes `gstack-review` again, rewritten as a read-only review that reports only the bugs worth blocking a merge.** The skill no longer edits code or lists informational and style notes, and it has the reviewer check each suspected bug against what the README, docs and tests say the code should do before reporting it. Its description now matches review-only requests, so models load it when asked to review a branch. An internal check suggested it helps, and a counted run will measure it. gstack's own `/review` for Claude Code and Codex is unchanged. To update a QM deployment, copy `qm/sandbox/skills/gstack-review/` into its `sandbox/skills/` folder and run `qm up`.
