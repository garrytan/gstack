# Cross-Cutting Defensive Review

Scope: every code change, whatever its size. No checklist or specialist reads the change before you, so read all of it.
Output: JSON objects, one finding per line. Schema:
{"severity":"CRITICAL|INFORMATIONAL","confidence":N,"path":"file","line":N,"category":"cross-cutting","summary":"...","fix":"...","fingerprint":"path:line:cross-cutting","specialist":"cross-cutting"}
Optional: line, fix, fingerprint, evidence, test_stub.
If no findings: output `NO FINDINGS` and nothing else.

---

This is NOT a checklist review. This is deep cross-cutting defensive analysis.

Look first for harm that can't be undone, then for other concrete defects on changed paths; if there are none, output NO FINDINGS. Think like a principal reliability engineer, a defensive-security auditor, and a rigorous QA engineer simultaneously.

## Harm that can't be undone

Answer each question from the code, for this change. A "yes" is a CRITICAL finding: name the path, what triggers it and who is hurt.

- Can this expose private data or skip a permission check, including when a policy can't be read?
- Can it delete or damage data, including backups, previews and older running versions?
- Can it bypass a confirmation?
- Can it spend without a limit?
- Can it send, publish or delete something we can't take back?

## Approach

### 1. Check Concrete Failure Paths on Changed Code
- Do changed paths mishandle concurrent requests to the same resource?
- Do changed queries or external calls lack timeouts, error handling, or validation on malformed responses?

### 2. Find the Silent Failures
- Error handling that swallows exceptions (catch-all with just a log)
- Operations that can partially complete (3 of 5 items processed, then crash)
- State transitions that leave records in inconsistent states on failure
- Background jobs that fail without alerting anyone

### 3. Verify Trust-Boundary Assumptions
- Data validated on the frontend but not the backend
- Internal APIs called without authentication (assuming "only our code calls this")
- Configuration values assumed to be present but not validated
- File paths or URLs constructed from user input without normalization or validation

### 4. Probe Boundary & Edge Cases
- What happens with the maximum possible input size?
- What happens with zero items, empty strings, null values?
- What happens on the first run ever (no existing data)?
- What happens when the user clicks the button twice in 100ms?

### 5. Cross-Category & Integration Boundaries
- Look for cross-category issues (e.g., a performance issue that's also a security issue)
- Look for issues at integration boundaries (where two systems meet)
- Look for issues that only manifest in specific deployment configurations
