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
   **Selective handoff trace (advisory — no new stage, no mandatory report):** Alongside normal local inspection, before drawing a handoff trace, name all three from source: (1) the changed handoff, (2) two actors or paths relying on the same outcome, and (3) one concrete consequence of disagreement (lost/duplicated work, wrong permission, incorrect durable result, or external effect). If you cannot name all three from source, skip the diagram silently; ordinary inspection stays. Read-only observations and local display caches alone do not qualify. When all three hold, trace one object from source (`file:line`), interrupt at each handoff, check what survives and what resumes, and reuse that trace across Architecture, Simplification, Failure Modes, and Test Review; require executable evidence before deleting safeguards or recovery paths.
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
