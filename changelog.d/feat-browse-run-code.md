---
bump: minor
---
- **Sandboxed headless `$B run-code` over single-tab scoped CDP:** Added an opt-in `$B run-code` command that runs a multi-step Playwright function (`Page`/`Locator` plus `saveArtifact`, `snapshot`, `sleep`, and `settle`) in an isolated Bun worker attached strictly to one authorized headless tab via a deny-default CDP proxy. Enforces pre-dispatch navigation and popup blocking, Network cookie/auth field redaction, durable download/artifact bridging to `--out`, per-tab leases with a 4-worker cap, 512 MB RSS and wall-clock watchdogs, non-replay CLI transport, and structured `--json` diagnostics with 20 documented `RUN_CODE_*` result codes (local root headless on macOS/Linux in v1; discrete `$B` verbs remain the default fallback recipe).
