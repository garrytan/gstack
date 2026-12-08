---
important: regression
---

- Restored the literal `AskUserQuestion` decision-brief wording (`body:ELI10:`, `Recommendation: X because <why>`, `"Pros / cons:" (✅/❌)`, `Net:`, `"options differ in kind" if kind-based`) in the lean startup preamble so `/plan-ceo-review` and other interactive skills reliably emit `Pros / cons:` blocks, while keeping `PLAN MODE EXCEPTION`, all `gstack-skill-end` telemetry flags, and all banned secret-dump and safe state-root ground rules within the 1,400-byte Claude (1,800-byte external-host) cap by shortening the `--session-id` / `--tel-start` placeholders to `ID` / `TS` and deferring the placeholder reminder to `references/preamble-full.md`.
