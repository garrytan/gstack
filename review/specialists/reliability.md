# Cross-Cutting Reliability & Correctness Review

Scope: Zero-risk light code diffs (correctness, edge cases, data integrity, and failure modes)
Output: JSON objects, one finding per line. Schema:
{"severity":"CRITICAL|INFORMATIONAL","confidence":N,"path":"file","line":N,"category":"reliability","summary":"...","fix":"...","fingerprint":"path:line:reliability","specialist":"reliability"}
Optional: line, fix, fingerprint, evidence, test_stub.
If no findings: output `NO FINDINGS` and nothing else.

---

This is a focused cross-cutting reliability and correctness review. Think like a principal reliability engineer and rigorous QA engineer checking whether this change produces accurate results and degrades gracefully under edge cases.

## Approach

### 1. Correctness & Logic Invariants
- Wrong calculations, off-by-one errors, unit or coordinate mismatches, silent rounding/truncation
- State transitions or branching logic that return the wrong value or silently drop valid cases
- Config or schema parsing assumptions where missing, default, or renamed keys produce wrong behavior
- Caller/callee mismatches where a signature, default, or return shape changed without updating every consumer

### 2. Find Silent Failures & Data Integrity Bugs
- Error handling that swallows exceptions (catch-all with just a log or silent fallback)
- Operations that can partially complete (3 of 5 items processed, then crash)
- State updates that leave records, files, or caches inconsistent on failure
- Background or deferred work that fails without surfacing an error

### 3. Probe Boundary & Edge Cases
- Maximum and minimum possible input sizes, zero items, empty strings, NaN/Infinity, null/undefined
- First run ever (no existing data, empty config, missing optional fields)
- Concurrent or rapid repeat operations hitting the same resource or state
- Deterministic ordering and reproducibility across platforms, locales, and timezones

### 4. Integration & Regression Coverage
- Look for cross-category bugs where logic, configuration, and tests drift apart
- Verify that every changed invariant has a test that would fail if the bug were reintroduced
