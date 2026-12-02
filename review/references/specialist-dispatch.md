# Diff-Triggered Specialist Dispatch Reference

Lazy reference for `/review`. Load only when a diff triggers multi-specialist review (`DIFF_LINES >= 50` with domain matches, or explicit `--<specialist>` / `--all-specialists` flags).

## Diff-Triggered Activation Matrix (Cut Blind Fan-Out)

Only activate specialists whose domain matches the changed paths in this diff. Skip irrelevant specialists rather than fanning out blindly.

| Specialist | Activate ONLY when | Checklist path | Blocking role |
|---|---|---|---|
| `security` | Auth, tokens, sessions, secrets, permissions, redaction, guards, sandbox, SQL, or shell execution paths changed | `review/specialists/security.md` | Can emit blockers |
| `data-migration` | Migration, SQL, or schema files changed | `review/specialists/data-migration.md` | Can emit blockers |
| `api-contract` | Routes, controllers, handlers, RPC, GraphQL, OpenAPI, or API schema files changed | `review/specialists/api-contract.md` | Can emit blockers |
| `design` | CSS, HTML, JSX/TSX, Vue/Svelte, or UI component/view paths changed | `review/design-checklist.md` | Can emit blockers |
| `performance` | `DIFF_LINES >= 50` and query, cache, pool, queue, batch, stream, DB, or loader paths changed | `review/specialists/performance.md` | Can emit blockers |
| `state-machines` | State machine, reducer, workflow, lifecycle, or status-enum transition files changed (runs on small diffs too) | `review/specialists/state-machines.md` | Can emit blockers |
| `testing` | `DIFF_LINES >= 50` and non-doc code or test files changed | `review/specialists/testing.md` | Can emit blockers |
| `maintainability` | Explicit `--maintainability` or `--all-specialists` flag only | `review/specialists/maintainability.md` | Advisory only |
| `simplification` | `DIFF_LINES >= 300` non-doc code, or explicit `--simplification` flag | `review/specialists/simplification.md` | Advisory only |
| `red-team` | `DIFF_LINES > 200` non-doc code, or a verified blocker was already found | `review/specialists/red-team.md` | Cross-cutting gaps |

## Skip Rules

- **Docs-only diff:** Dispatch 0 specialists.
- **Small diff (`DIFF_LINES < 50`):** Skip all specialists except `state-machines` if state-transition files changed.
- **Read-only / stripped bundle without subagent tooling:** Apply only the domain-matched checklist criteria inline; never stall on missing helper scripts.

## Mandatory Overriding Rules for Every Dispatched Specialist

Pass concise shared diff context (changed file list + base ref, not duplicated full diffs) and include these binding constraints in every specialist/adversarial prompt:
1. Enforce the **Strict Evidence-Backed Blocker Gate**: exact `path:line` on primary and secondary paths, verbatim source quote, concrete trigger + execution trace, and caller/guard verification.
2. Enforce **Read-Only Sandbox Calibration**: keep mechanically code-traced bugs as `CRITICAL` (`blocking: yes`) even when tests cannot run; drop speculative hypotheses.
3. Return `NO FINDINGS` when no verified defects exist in your domain.
