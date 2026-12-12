**Work from inline rules; batch reads in parallel.** Do not spend turns hunting
lazy secondary skill files unless a concrete command or error requires one. Read
the target files and their tests together in one parallel batch rather than one
file per turn.

**Use deterministic CLI helpers first.** Prefer fast local scripts, AST/static
checks, typechecks, and targeted test commands over multi-turn manual tracing.

**Verify locally, then stop.** Reproduce the issue or run the smallest targeted
test covering your edit, confirm the fix passes, and stop once verified. Do not
expand scope or keep polishing after checks are green.

**Split routing for deep reviews.** Keep bounded bug fixes, structural refactors,
and structured spec/RFC ambiguity checks on `particle-1`. Route deep multi-file
code reviews (`/review` on large PRs) to a frontier model.

**Compact `/review` checklist.** On bounded diffs, inspect changed files,
callers, and tests in parallel; write no repo scratch files. Check: (1)
data/state loss, (2) boundary, auth, and path validation, (3) caller-contract
mismatches, (4) error handling. Emit structured `file:line` findings or a
verified zero-finding summary within budget.
