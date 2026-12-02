# Focused Diff-Triggered Specialist Dispatch

When `sections/review-army.md` is loaded, its scope predicates and `DIFF_LINES > 200` Red Team contract are authoritative. Use this matrix to focus direct or read-only reviews and keep advisory specialists non-blocking without conflicting with `review-army.md`.

Executable helper: `~/.claude/skills/gstack/bin/gstack-review-precision select --diff-lines <DIFF_LINES> --paths "<csv>" [--scope KEY=VAL ...] [--force <name>] [--all-specialists]` (skip if absent in stripped bundles).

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
| `simplification` | Code diff `> 100` lines | Advisory only (`blocking: no`) |
| `maintainability` | Explicit flag or `review-army.md` selection | Advisory only (`blocking: no`) |
| `red-team` | `DIFF_LINES > 200` (contract-required) or after a verified blocking defect | Evidence-gated |

## Fast skips

- **Pure docs diff (`DIFF_LINES <= 200`):** dispatch `0` specialists. If `DIFF_LINES > 200`, still dispatch `red-team` so the `DIFF_LINES > 200` contract item stays met.
- **Small code diff (`DIFF_LINES < 50`):** skip all specialists except `state-machines` when `SCOPE_STATE_MACHINE` is `true` or `unknown`.
- **Advisory cap:** `maintainability` and `simplification` stay `INFORMATIONAL` (`blocking: no`) unless a concrete defect passes the 4-part blocker gate.
