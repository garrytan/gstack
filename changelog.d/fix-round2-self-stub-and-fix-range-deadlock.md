---
important: regression
---
**Fix three Round-2 review-cap deadlocks so second review passes no longer self-block on Pass 1 stubs or multi-line `--fix-range` start tokens.**

### Fixed
- **Open-PR Pass 1 stub self-deduction**: `discoverOpenPrHistory` now returns `ext.unmatchedRounds` / `ext.unmatchedFull` when `prExternalPriorRounds` marks `selfStubDeducted: true`, preventing a lane's own in-flight Pass 1 PR stub from double-counting as an external prior round when no open ship-run marker is active while preserving all genuine external prior rounds.
- **`--fix-range` start token extraction**: The review pass driver (`lib/capy-review-pass.js`) now extracts and validates the first-line start UUID from `gstack-review-log --start review --fix-range` instead of writing the two-line `<uuid>\nFIX_BASE=<sha>` output into `pass-manifest.json`, and stops cleanly on malformed start output.
- **Active Round-2 manifest resumption at `rounds === cap`**: `matchesOriginalInterruptedManifest` now admits an active, unfinalized, ledger-matched in-progress Round-2 manifest on the exact current revision when `rounds === cap`, while continuing to reject finished Round-2 stops, `rounds > cap`, unadmitted manifests, and malformed multi-line `log_starts` entries.
