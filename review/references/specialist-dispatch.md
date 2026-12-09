# Focused Diff-Triggered Specialist Dispatch

Standalone `/review` runs single-pass inline by default (**0 native subagents** — core checklist + inline `EDGE-CASE AUDIT (inline):`), while still printing informational `focus hints` from `gstack-review-precision select`. Passing `--army` (exact alias of `--deep`), `--all-specialists`, `--<specialist>`, `"full review"`, `"structured review"`, or `"P1 gate"` activates the multi-agent Review Army below (`/gstack-ship` keeps its own risk-tiered `gstack-review-plan` panel unchanged).

Executable helper: `~/.claude/skills/gstack/bin/gstack-review-precision select --diff-base <DIFF_BASE> [--scope KEY=VAL ...] [--force <name>] [--all-specialists] [--army] [--deep] [--markers]` (or explicit `--diff-lines <DIFF_LINES> [--prod-diff-lines <N>] [--test-diff-lines <N>] --paths "<csv>"`; unknown `--force` names exit 2 with the valid list; skip if absent in stripped bundles).

## Activation matrix (opt-in `--army` / `--deep` / `--all-specialists` / `--<specialist>`)

| Specialist | Trigger (in opt-in multi-agent mode) | Blocking? |
|---|---|---|
| `security` | `SCOPE_AUTH=true`, auth/token/session/secret/permission/shell/guard/policy/webhook paths, or (`SCOPE_BACKEND=true` and `DIFF_LINES > 300`) | Evidence-gated |
| `data-migration` | `SCOPE_MIGRATIONS=true` or migration/schema/SQL paths | Evidence-gated |
| `api-contract` | `SCOPE_API=true` or route/controller/handler/schema/OpenAPI/GraphQL/RPC paths | Evidence-gated |
| `design` | `SCOPE_FRONTEND=true` or UI/component/CSS/HTML paths under `--army`/`--deep` (or `--design`) | Evidence-gated |
| `performance` | Non-doc code `>= 50` lines touching queries/cache/pool/worker/queue/stream/database/repository/store/loader/search/perf | Evidence-gated |
| `state-machines` | `SCOPE_STATE_MACHINE=true`, workflow/state/transition paths, or (`SCOPE_STATE_MACHINE=unknown` on `DIFF_LINES > 300`); `unknown` on `<= 300` lines does not trigger alone | Evidence-gated |
| `testing` | Non-doc code `>= 50` lines under `--army`/`--deep` (or `--testing`) | Evidence-gated |
| `simplification` | Non-doc code `DIFF_LINES > 300` (or `--simplification`) | Advisory only (`blocking: no`) |
| `maintainability` | Explicit `--maintainability` / `--all-specialists` only | Advisory only (`blocking: no`) |
| `cross-cutting` | `DIFF_LINES > 200` in opt-in multi-agent mode or after a verified blocking defect | Evidence-gated |

## Fast skips

- **Lean default (standalone `/review` without `--army`/`--deep`/`--all-specialists`/`--<specialist>`):** dispatch `0` specialists (`reviewMode: "single-pass-inline"`, `edgeCaseAuditMode: "inline"`), apply any printed `focus hints` inline during Step 4, and run Step 4.8 edge-case audit inline in the main thread.
- **Pure docs diff (`DIFF_LINES <= 200` under `--army`):** dispatch `0` specialists. If `DIFF_LINES > 200` under `--army`, dispatch `cross-cutting`.
- **Tiny code diff (`DIFF_LINES < 50` under `--army`):** skip all specialists except `state-machines` when `SCOPE_STATE_MACHINE=true` or state-machine/workflow paths changed.
- **Focused code diff (`50 <= DIFF_LINES <= 300` under `--army`):** skip advisory-only specialists (`maintainability`, `simplification`), generic backend `security`, and generic `performance` unless concrete risk-trigger paths changed.
- **Large code diff (`DIFF_LINES > 300` under `--army`):** dispatch every matched specialist above with no fan-out cap.
- **Advisory cap:** `maintainability` and `simplification` stay `INFORMATIONAL` (`blocking: no`) unless a concrete defect passes the 4-part blocker gate.
