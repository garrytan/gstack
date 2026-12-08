---
important: regression
---

- Restored the six omitted `gstack-skill-end` telemetry flags (`--error-message`, `--failed-step`, `--exit-reason`, `--invoked`, `--model-family`, `--checks`) and best-effort `2>/dev/null || true` redirection in the lean hot-path preamble stub while staying within every host byte and token budget.
- Hardened `gstack-skill-end` and `gstack-telemetry-log`: added fail-closed secret and path redaction for `--failed-step`, prevented hangs and flag swallowing when a flag value is omitted, normalized unexpanded stub placeholders before all telemetry sinks, and added deterministic `exit_reason` / `checks` / `model_family` fallbacks (including provider-prefixed and versioned model IDs, scoped to unambiguous Claude hosts for `ANTHROPIC_MODEL`).
