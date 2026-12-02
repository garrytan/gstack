# Focused Diff-Triggered Specialist Dispatch

`sections/review-army.md` and this matrix enforce the same domain-triggered selection, `>300L` fan-out cap, and `DIFF_LINES > 200` Red Team contract.

Executable helper: `~/.claude/skills/gstack/bin/gstack-review-precision select --diff-lines <DIFF_LINES> --paths "<csv>" --scope "SCOPE_BACKEND=<val>" --scope "SCOPE_FRONTEND=<val>" --scope "SCOPE_MIGRATIONS=<val>" --scope "SCOPE_API=<val>" --scope "SCOPE_AUTH=<val>" --scope "SCOPE_STATE_MACHINE=<val>"` substituting Step 2 values and any prompt `--force <name>` / `--all-specialists` flags (skip if absent in stripped bundles).

## Activation matrix

| Specialist | Trigger | Blocking? |
|---|---|---|
| `security` | `SCOPE_AUTH=true`, auth/token/session/secret/permission/shell paths, or (`SCOPE_BACKEND=true` and `DIFF_LINES > 100`) | Evidence-gated |
| `data-migration` | `SCOPE_MIGRATIONS=true` or migration/schema/SQL paths | Evidence-gated |
| `api-contract` | `SCOPE_API=true` or route/controller/handler/schema/OpenAPI/GraphQL paths | Evidence-gated |
| `design` | `SCOPE_FRONTEND=true` or UI/component/CSS/HTML paths | Evidence-gated |
| `performance` | Non-doc code `>= 50` lines touching queries/cache/pool/worker/queue/stream/search/loader | Evidence-gated |
| `state-machines` | `SCOPE_STATE_MACHINE=true` or `unknown`, or workflow/state/transition paths (runs even `< 50` lines) | Evidence-gated |
| `testing` | Non-doc code `>= 50` lines | Evidence-gated |
| `simplification` | Code diff `> 100` lines AND a domain trigger matched (skipped when no domain trigger hits or cap is full unless `--simplification`) | Advisory only (`blocking: no`) |
| `maintainability` | Explicit `--maintainability` / `--all-specialists` flag only (opt-in; prevents blind fan-out) | Advisory only (`blocking: no`) |
| `red-team` | `DIFF_LINES > 200` (contract-required) or after a verified blocking defect | Evidence-gated |

## Fast skips & `>300L` fan-out cap

- **Pure docs diff (`DIFF_LINES <= 200`):** dispatch `0` specialists. If `DIFF_LINES > 200`, still dispatch `red-team` so the `DIFF_LINES > 200` contract item stays met.
- **Small code diff (`DIFF_LINES < 50`):** skip all specialists except `state-machines` when `SCOPE_STATE_MACHINE` is `true` or `unknown`.
- **Large-diff fan-out cap (`DIFF_LINES > 300`):** cap parallel dispatch at **`<= 4` matched domain specialists + `red-team`** (unless `--all-specialists` is passed). Prioritize blocking domains (`security`, `data-migration`, `state-machines`, `api-contract`, `performance`, `design`, `testing`) and drop advisory-only specialists first.
- **Advisory cap:** `maintainability` and `simplification` stay `INFORMATIONAL` (`blocking: no`) unless a concrete defect passes the 4-part blocker gate.
