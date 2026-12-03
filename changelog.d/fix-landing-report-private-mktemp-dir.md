---
important: security
---
- **Private per-run temporary directory in `/landing-report`:** Replaced fixed `/tmp/landing-*.json` output files with an unpredictable mode-`0700` temporary directory created per run via `mktemp -d` (failing closed if directory creation fails), stopping concurrent worktree runs from overwriting each other's version-queue data and closing a shared-machine `/tmp` symlink clobber vulnerability.
