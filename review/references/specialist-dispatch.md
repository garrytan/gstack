# Focused Diff-Triggered Specialist Dispatch

`sections/review-army.md` and this matrix enforce the same risk-matched selection and `DIFF_LINES > 200` cross-cutting audit (`cross-cutting`) contract. Small/focused diffs (`<= 300` lines) dispatch only specialists whose concrete risk triggers match the changed files; large diffs (`> 300` lines) dispatch every matched specialist with no fan-out cap.

Executable helper: `~/.claude/skills/gstack/bin/gstack-review-precision select --diff-lines <DIFF_LINES> --paths "<csv>" [--scope KEY=VAL ...] [--force <name>] [--all-specialists]` (skip if absent in stripped bundles).

## Activation matrix

| Specialist | Trigger | Blocking? |
|---|---|---|
| `security` | `SCOPE_AUTH=true`, auth/token/session/secret/permission/shell/guard/policy/webhook paths, or (`SCOPE_BACKEND=true` and `DIFF_LINES > 300`) | Evidence-gated |
| `data-migration` | `SCOPE_MIGRATIONS=true` or migration/schema/SQL paths | Evidence-gated |
| `api-contract` | `SCOPE_API=true` or route/controller/handler/schema/OpenAPI/GraphQL/RPC paths | Evidence-gated |
| `design` | `SCOPE_FRONTEND=true` or UI/component/CSS/HTML paths | Evidence-gated |
| `performance` | Non-doc code `>= 50` lines touching queries/cache/pool/worker/queue/stream/database/repository/store/loader/search/perf | Evidence-gated |
| `state-machines` | `SCOPE_STATE_MACHINE=true` or `unknown`, or workflow/state/transition paths (runs even `< 50` lines) | Evidence-gated |
| `testing` | Non-doc code `>= 50` lines | Evidence-gated |
| `simplification` | Non-doc code `DIFF_LINES > 300` (or `--simplification`) | Advisory only (`blocking: no`) |
| `maintainability` | Explicit `--maintainability` / `--all-specialists` only | Advisory only (`blocking: no`) |
| `cross-cutting` | `DIFF_LINES > 200` (contract-required) or after a verified blocking defect | Evidence-gated |

## Fast skips

- **Pure docs diff (`DIFF_LINES <= 200`):** dispatch `0` specialists. If `DIFF_LINES > 200`, still dispatch `cross-cutting` so the `DIFF_LINES > 200` contract item stays met.
- **Tiny code diff (`DIFF_LINES < 50`):** skip all specialists except `state-machines` when `SCOPE_STATE_MACHINE` is `true` or `unknown`.
- **Small/focused code diff (`50 <= DIFF_LINES <= 300`):** skip advisory-only specialists (`maintainability`, `simplification`), generic backend `security`, and generic `performance` unless concrete risk-trigger paths changed.
- **Large code diff (`DIFF_LINES > 300`):** dispatch every matched specialist above with no fan-out cap.
- **Advisory cap:** `maintainability` and `simplification` stay `INFORMATIONAL` (`blocking: no`) unless a concrete defect passes the 4-part blocker gate.
