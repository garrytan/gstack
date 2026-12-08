---
important: regression
---
- Restored the six omitted `gstack-skill-end` telemetry flags (`--error-message`, `--failed-step`, `--exit-reason`, `--invoked`, `--model-family`, `--checks`) and best-effort `2>/dev/null || true` redirection in the lean hot-path preamble stub while staying within the 1,400-byte Claude cap and 1,800-byte env-var-host cap, added deterministic `bin/gstack-skill-end` fallbacks and model-ID normalization for older stubs, regenerated all skill docs, and added regression tests pinning parity with `generate-completion-status.ts`.
