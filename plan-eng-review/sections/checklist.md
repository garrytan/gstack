<!-- AUTO-GENERATED from checklist.md.tmpl — do not edit directly -->
<!-- Regenerate: bun run gen:skill-docs -->
## Checklist (runner profile)

Eng phase steps and required outputs for `bin/gstack-autoplan` (unattended or
`light` runs); interactive runs read `sections/review-sections.md` in full.

### Steps
1. Scope Challenge (A assess, B selectors, C findings) with the decision
   procedure; every prior-phase consensus is in the prompt before review.
   A ends with the reality rows: one `REALITY:` line per applicable row
   (`gstack-plan-reality rows --phase eng`), each with a file:line receipt.
2. Sections 1–4 in order: architecture (with the design-twice pass when the
   plan adds a module or boundary), code quality, test, performance
   (`perf` scope). Continue after the outside voice.
   **Flow audit (advisory — skip stateless/trivial):** Alongside normal code inspection, build ONE source-grounded flow map (`state | owner | transitions | external effects | recovery`, `file:line`) for stateful/pipeline work (else `Flow map: n/a`) and reuse it across Architecture, Code Quality/Simplification, Failure Modes, and Test Review; flag conflicting owners, ambiguous external effects across crash boundaries, and impossible/stale states; delete redundant recovery/owner paths only with before/after, disappearing path, shortest failing trace keeping safeguards intact, and executable check; scale depth proportionally (no-op -> executable check -> stateful virtual-time tests -> bounded model check only for risky concurrency -> formal proof only with explicit assumptions).
3. Final planning decisions, then the finish sequence below in order.

### Required outputs → producing section

| Output | Produced by | Scope |
|---|---|---|
| Review body | Output reference — review body | always |
| Reality rows (`REALITY:` lines, `PLAN_REALITY` check) | Reality rows (why each exists) | always |
| NOT in scope | "NOT in scope" section | always |
| What already exists | "What already exists" section | always |
| Two shapes and red flags (new module or boundary only) | Two shapes before one (design-twice) | always |
| Diagrams | Diagrams | always |
| Failure modes | Failure modes | always |
| Worktree parallelization strategy | Worktree parallelization strategy | always |
| Test Plan | 3. Test review | always |
| Performance findings | 4. Performance review | perf |
| Unresolved decisions | Unresolved decisions | always |
| Completion summary | Completion summary | always |
| Review log row | Review Log | always |
| Next-skill handoff | Next Steps — Review Chaining | always |
| Learnings | Learning hooks | always |
