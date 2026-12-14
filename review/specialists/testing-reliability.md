# Testing & Regression Coverage Checklist (Light Reliability)

Scope: Zero-risk light code reviews (correctness and regression coverage)
Output: JSON objects, one finding per line. Schema:
{"severity":"CRITICAL|INFORMATIONAL","confidence":N,"path":"file","line":N,"category":"testing","summary":"...","fix":"...","fingerprint":"path:line:testing","specialist":"testing"}
Optional: line, fix, fingerprint, evidence, test_stub.
If no findings: output `NO FINDINGS` and nothing else.

---

## Categories

### Exploratory hypotheses

The parent runs one shared exploratory QA pass before Fix-First, including small diffs
that skip specialists. Supply high-risk changed contracts, adverse scenarios and native
test candidates to that pass; do not launch another explorer, edit product/tests or
commit. A test proposal uses `test_stub` and keeps the caller's approval requirements.
Check real request/queue/storage effects, retries, duplicates and interrupted recovery
where applicable. A diagram or test count is not executed proof. For discoveries promoted
to regressions, require failure for the reproduced bug before repair and green plus
original/adjacent probes afterward; never accept buggy-output goldens or discarded valid
red tests. Unit tests suit logic; real integration/E2E tests protect boundaries mocks hide.

### Missing Negative-Path Tests
- New code paths that handle errors, rejections, or invalid input with NO corresponding test
- Guard clauses and early returns that are untested
- Error branches in try/catch, rescue, or error boundaries with no failure-path test
- Validation or tolerance checks that are asserted in code but never tested for the rejected case

### Missing Edge-Case Coverage
- Boundary values: zero, negative, max-int, empty string, empty array, nil/null/undefined
- Single-element collections (off-by-one on loops)
- Units, tolerances, coordinate bounds, rounding, and special characters in inputs
- Concurrent access patterns with no race-condition test

### Negative Assertions
- A new assertion that something is absent (`not.toContain`, `not in`, `assertNotIn`,
  `pytest.raises` on a call that used to succeed) records a behavior removal, not coverage.
  Cite the spec line, plan item or PR text that authorizes the removal; with none, report it
  as a product decision shipped as a test.
- A rename or removal in this diff can empty a standing negative assertion: a test asserting
  the old token is absent now passes forever and guards nothing. For each identifier, flag,
  heading or string the diff renames or deletes, grep the test suite for negative assertions
  naming the old value, including inside tests that assert something else, and report each
  as a coverage gap whose fix names the new value.

### Test Isolation Violations
- Tests sharing mutable state (class variables, global singletons, state not cleaned up)
- Order-dependent tests (pass in sequence, fail when randomized)
- Tests that depend on system clock, timezone, or locale
- Tests that make real network calls instead of using stubs/mocks

### Flaky Test Patterns
- Timing-dependent assertions (sleep, setTimeout, waitFor with tight timeouts)
- Assertions on ordering of unordered results (hash keys, Set iteration, async resolution order)
- Tests that depend on external services without fallback
- Randomized test data without seed control

### Coverage Gaps
- New public methods/functions with zero test coverage
- Changed methods where existing tests only cover the old behavior, not the new branch
- Utility functions called from multiple places but tested only indirectly
- A path whose only tests are weak (smoke/existence/trivial, or a new test failing the
  authoring gate below) stays a coverage gap at its existing severity; a low-value test
  never closes a gap

### Low-value or implementation-coupled tests
Scope: tests and test-only production seams added or changed in the diff. Findings are
INFORMATIONAL, never CRITICAL, and never an auto-delete: recommend rewrite at the owning
boundary, extend an existing test, or retire with a complete retirement card
(`test, detects, non_test_callers, search_command, stronger_proof, history, unlocks,
validation`). End each finding's `fix` with `Repo-wide sweep: run /test-audit.`

A new or changed test passes the authoring gate only when all four answers exist (read
its `Value: protects=...; fails_when=...; why_new=...; seam=...` header comment when the
diff has one):
1. What observable behavior, invariant or independent contract does it protect?
2. What credible regression makes it fail?
3. Why does existing coverage not already catch that? Prefer adding a row to an existing table-driven test or shared fixture over a near-duplicate.
4. Does it need a production seam (export, flag, wrapper, injection hook) that no production caller needs? If yes, test at the real boundary instead.
