# Secondary Review Flows Index

Lazy index for optional `/review` workflows. Read a file ONLY when its trigger applies; never abort if an optional file or helper binary is absent in a stripped or read-only bundle.

| Trigger | File to read |
|---|---|
| PR has existing review-bot comments (e.g. Greptile) | `review/greptile-triage.md` |
| `TODOS.md` formatting when adding or updating TODOs | `review/TODOS-format.md` |
| Gate relaxation scan details (thresholds, skips, retries) | `review/gate-integrity.md` |
| Plan / PR scope drift & plan-completion audit | `review/sections/plan-completion.md` |
| Reuse of a skipped shared-code finding | `review/sections/shared-code-reuse.md` |
| Cross-cutting review prompt and merge | `review/sections/review-army.md` |
| Outside voice | `review/sections/edge-case-audit.md` |
| Full CLI base detect, diff scans, context, Step 4.7 Exploratory QA, Step 5 Fix-First edits, bot replies, re-review cycles & Step 5.8 persistence | `review/sections/full-workflow.md` |
