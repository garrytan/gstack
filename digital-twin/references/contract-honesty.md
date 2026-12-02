# Digital Twin Contract Honesty, PII Projection & Parity Refresh

Deferred reference for `/digital-twin`. Read when bundling OpenAPI contracts offline, projecting cassettes safely, writing `no_claim` scope limits, or configuring scheduled sandbox parity verification.

## 1. Bundling Offline Contracts (No Network `$ref`s)

- Commit every contract manifest under a repo-relative path such as `tests/contracts/<service>/`.
- Dereference external `$ref` URLs before committing so validation runs with zero network access.
- Keep contract files regular single-link files inside the repository root (no symlinks, no `..`, no backslashes). `gstack-e2e-receipt` hashes contracts with LF-normalized line endings so Linux, macOS, and Windows produce identical SHA-256 digests.
- Editing a pinned contract after a run invalidates existing receipts with `E2E_CONTRACT_PIN_CHANGED` (exit 4); rerun the suite so runtime wire behavior is re-tested against the updated contract.

## 2. Synthetic & Allowlist-Projected Cassettes (Zero PII, Zero Live Keys)

Never check in scrubbed production dumps — benign personal text (names, notes, ticket descriptions, emails) bypasses regex scrubbers.

1. **Generate only from synthetic/sandbox accounts:** Refuse any recording session whose credentials match live prefixes (`sk_live_`, `rk_live_`, `pk_live_`, production OAuth tokens).
2. **Pre-write allowlist projection:** Before writing any cassette to `tests/contracts/`, project responses through an explicit per-route field allowlist (keeping status, protocol headers, schema shape, and synthetic IDs; dropping free-text customer fields, emails, IPs, and auth headers).
3. **Verify zero secrets:** `gstack-e2e-receipt run` scans stdout, stderr, NDJSON observations, and receipt metadata in bounded `<1 MiB` overlapping chunks before writing persistent files. Any high-severity secret aborts with `E2E_SECRET_DETECTED` (exit 1) and persists zero logs.

## 3. Semantic vs Shape `no_claim` Checklist

Every E2E receipt requires a non-empty `no_claim` string naming what the local twin does **not** prove (empty `no_claim` fails closed as `E2E_CONTRACT_UNVERIFIED`, exit 4). Check these four drift classes explicitly:

1. **Unannounced upstream schema or error-code changes** (new required parameters, renamed error reasons).
2. **Undocumented provider prose conventions** (for example client code parsing English error text instead of standard HTTP headers like `Retry-After`).
3. **Edge transport mechanics** (real TLS SNI/ALPN, HTTP/2 GOAWAY resets, corporate proxy timeouts, CDN chunking).
4. **Live account/provider policies** (3DS/Radar fraud scoring, hosted OAuth consent UI, per-org quota windows, production webhook retry timing).

## 4. Separating `contract_parity` from `live_smoke`

- **`twins[].contract_parity`** proves wire-contract alignment for specific operations (e.g. `POST /v1/checkout/sessions`) and is established ONLY by:
  - `sandbox-refresh`: scheduled CI job running the contract suite against a provider sandbox account
  - `pact-broker`: Pact provider verification against the real service
  - `spec-diff`: automated diff against the provider published OpenAPI/JSON Schema release
- **`live_smoke`** (`gstack-first-use`, `canary`, or `none`) records app-level health or user-flow smoke checks. It is tracked separately and NEVER satisfies `--require-live-parity`.
- `gstack-e2e-receipt verify` recomputes parity freshness from `checked_at` against `max_parity_age_days` (default 14 days, rejecting future timestamps) rather than trusting a self-claimed `status: "verified"`.

## 5. Scheduled Sandbox Contract-Refresh CI Pattern

Run a nightly or weekly scheduled workflow (never blocking offline PR loops) that:

1. Fetches or verifies pinned operations in `tests/contracts/<service>/` against a sandbox account or upstream OpenAPI release.
2. Emits a parity JSON file:
   ```json
   {
     "stripe": {
       "status": "verified",
       "operations_verified": ["POST /v1/checkout/sessions"],
       "upstream_api_version": "2026-10-28",
       "checked_at": "2026-12-02T18:00:00Z",
       "source": "sandbox-refresh",
       "evidence_sha256": "<sha256-of-sandbox-check-log>"
     }
   }
   ```
3. Passes `--parity parity.json` to `gstack-e2e-receipt run` or enforces `--require-live-parity` on release gates.
