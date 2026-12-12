# Codex Persistent mode rollout fixtures

Untrimmed JSONL rollouts captured locally from `@openai/codex@0.177.3` against a
local stub Responses endpoint (zero API spend). Home and checkout paths are
normalized to `/home/dev/.codex` and `/home/dev/repo`; all JSONL records and
`base_instructions` lengths are preserved untrimmed.

| File | How it ran | Key verified fields |
| --- | --- | --- |
| `tui-persistent.jsonl` | Interactive `codex` TUI started at `effort: high`, switched session-only via `/model --reasoning=persistent`, then continued with `codex resume` | `source: "cli"`, `originator: "codex-tui"`, `cli_version: "0.177.3"`, `model_provider: "openai"`, latest `turn_context` has `model: "gpt-6.3-astra"`, `effort: "persistent"` |
| `tui-high.jsonl` | Interactive `codex` TUI at `effort: high` | `source: "cli"`, `originator: "codex-tui"`, `effort: "high"`, includes `ns: clock` in `additional_tools` (proving `clock` availability does not indicate Persistent mode) |
| `tui-plan-mode.jsonl` | Interactive `codex` TUI switched to `/plan` | `turn_context.collaboration_mode.mode: "plan"`, `effort: "medium"` |
| `exec-persistent.jsonl` | Non-interactive `codex exec` with `model_reasoning_effort="persistent"` | `source: "exec"`, `originator: "codex_exec"` (rejected by the interactive root allowlist) |
