---
important: blocker
---

- **Do not burn the one-pass broad docs audit cap on stale or uncompleted attempts**: `gstack-docs-candidate result` now verifies that a broad documentation audit echoed a spawned session marker, actually reviewed documentation when blocked, and still matches its Prepare snapshot (unchanged HEAD/index and changed paths equal to `files_updated`) before recording broad-audit completion—preventing stale-input or missing-marker attempts from falsely triggering `DOCS_BROAD_AUDIT_CAP_REACHED` or forcing Attempt 2 into narrow `--verify-of` verification instead of a fresh broad re-audit.
