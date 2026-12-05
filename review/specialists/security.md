# Security Specialist Review Checklist

Scope: When SCOPE_AUTH=true OR (SCOPE_BACKEND=true AND diff > 100 lines)
Output: JSON objects, one finding per line. Schema:
{"severity":"CRITICAL|INFORMATIONAL","confidence":N,"path":"file","line":N,"category":"security","summary":"...","fix":"...","fingerprint":"path:line:security","specialist":"security"}
Optional: line, fix, fingerprint, evidence, test_stub.
If no findings: output `NO FINDINGS` and nothing else.

---

This checklist goes deeper than the main CRITICAL pass. The main agent already checks unparameterized SQL, race conditions, LLM trust boundaries, and enum completeness. This specialist focuses on auth/authz boundary verification, cryptographic safety, and exposure surface expansion.

## Scope Boundary — Concrete Harm Only

Flag vulnerabilities with a **concrete named harm** — such as public data exposure, unauthorized third-party external sends, credential or secret leaks, missing or broken auth/authz enforcement, unparameterized injection/SSRF/XSS, denial of service or availability loss, data loss or destructive/irreversible actions, spend abuse, or personal-account risk. Keep every category below as a real blocking gate whenever such a harm applies.

**Do NOT flag as a security or privacy breach:**
- Authorized analysis sending the operator's or user's own internal records to their already-configured AI model endpoints — this is not public exposure; never block, hold, or invent compliance/governance restrictions on it. Still flag sends that ignore an explicit owner/user opt-out or disable flag (such as a disabled provider setting), leak credentials, expose private data publicly, or newly route end-user personal data from product code to an unauthorized third party.
- Hypothetical policy concerns ("policy not yet confirmed") or unrequested scope/data restrictions that name no concrete harm above.

## Categories

### Input Validation at Trust Boundaries
- User input accepted without validation at controller/handler level
- Query parameters used directly in database queries or file paths
- Request body fields accepted without type checking or schema validation
- File uploads without type/size/content validation
- Webhook request bodies processed without signature verification

### Auth & Authorization Boundary Enforcement
- Endpoints missing authentication middleware (check route definitions)
- Authorization checks that default to "allow" instead of "deny"
- Role escalation paths (user can modify their own role/permissions)
- Direct object reference gaps (user A accesses user B's data by changing an ID without ownership/tenant verification)
- Session fixation or unauthorized session reuse/takeover gaps
- Token/API key validation that doesn't check expiration
- Error pages that leak past a correct guard: the shared 403/404/500 renderer builds its body outside the authorization path, so a blocked request still returns internal names, counts or navigation the role must not see. Read the error template and its context builder, not just the guard
- Ownership that survives a role downgrade: a grant recorded at creation still opens the object after the user's role is reduced and they sign in again. Ownership must be re-checked against the current role on every read
- List, detail and file/download access to one object audited as a single entry: each usually resolves the object through a different code path, so check each against the role matrix separately
- Account or identity switch that clears, regenerates or rebinds the session before validating the callback's single-use state value: any forced navigation to that URL logs the user out (CSRF). Also check the denied, cancelled and error branches, where leaving the prior session live keeps the user acting as the previous identity

### Input Validation & Interpolation Safety (beyond SQL)
- Unparameterized command construction in subprocess calls with user-controlled arguments (command injection risk)
- Unescaped user input in server-side templates (Jinja2, ERB, Handlebars — template injection risk)
- Unescaped user input in directory queries (LDAP injection risk)
- Unvalidated user-controlled URLs in outbound requests (fetch, redirect, webhook targets — SSRF risk)
- Unnormalized user-controlled file paths escaping the intended root directory (path traversal risk)
- Unsanitized user-controlled values written into HTTP response headers (header injection risk)

### Cryptographic Misuse
- Weak hashing algorithms (MD5, SHA1) for security-sensitive operations
- Predictable randomness (Math.random, rand()) for tokens or secrets
- Non-constant-time comparisons (==) on secrets, tokens, or digests
- Hardcoded encryption keys or IVs
- Missing salt in password hashing

### Secrets Exposure
- API keys, tokens, or passwords in source code (even in comments)
- Secrets logged in application logs or error messages
- Credentials in URLs (query parameters or basic auth in URL)
- Sensitive data in error responses returned to users
- PII stored in plaintext when encryption is expected

### XSS via Escape Hatches
- Rails: .html_safe, raw() on user-controlled data
- React: dangerouslySetInnerHTML with user content
- Vue: v-html with user content
- Django: |safe, mark_safe() on user input
- General: innerHTML assignment with unsanitized data

### Deserialization
- Deserializing untrusted data (pickle, Marshal, YAML.load, JSON.parse of executable types)
- Accepting serialized objects from user input or external APIs without schema validation
