---
important: data-loss
---
- Prevented JSONL append data loss when an existing log file's last line lacks a trailing newline, and unblocked the `v1.27.0.0` upgrade migration when a user's brain repository has a custom name (thanks @Barack-zero-to-one):
  - `appendJsonl` in `lib/jsonl-store.ts` now checks the last byte of an existing non-empty file over the same `O_APPEND` file descriptor and prepends a newline when missing, keeping both the previous record and the newly written record readable across decision logs, evidence stores, memory helpers, and redaction audit logs.
  - `gstack-upgrade/migrations/v1.27.0.0.sh` now inspects the repository name recorded in the remote URL before attempting a GitHub rename, skipping the rename when the repository uses a custom name so `./setup` and `/gstack-upgrade` finish cleanly and later migrations run.
