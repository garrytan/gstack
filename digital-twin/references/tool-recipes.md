# Digital Twin Tool Recipes & Observation Protocol

Deferred reference for `/digital-twin`. Read only when wiring a specific provider twin, RFC 9457 error payload, or `$GSTACK_E2E_OBS_DIR` NDJSON producer.

## 1. Mandatory Loopback-Only `BASE_URL` Confinement

Every production client that accepts a test `BASE_URL` override MUST fail closed unless the origin is plain `http://` on `127.0.0.1`, `localhost`, or `[::1]` with no embedded credentials:

- **Allow:** `http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`
- **Reject (throw before sending any request):** `https://*`, `http://0.0.0.0:*`, loopback URLs carrying embedded userinfo before `@`, `http://127.0.0.1.example.com`, `http://169.254.169.254`, or any public/private non-loopback IP/hostname.

This blocks credential exfiltration if an environment variable is misconfigured in production and prevents accidental calls to live external APIs during tests.

## 2. Ephemeral Port Binding & Response-Time Clock

- **Always bind `127.0.0.1:0`:** Let the OS kernel allocate an unused ephemeral port so parallel test shards and concurrent agents never collide. Print `TWIN_READY service=<name> url=http://127.0.0.1:<port>` once listening.
- **Idle-exit deadline:** Arm a resettable idle timer (e.g., 30s) inside every twin process so a crashed driver never orphans a background server.
- **Response-time clock for `Retry-After` HTTP-date headers:** HTTP-date headers (`Wed, 02 Dec 2026 20:00:02 GMT`) have 1-second resolution. Never pre-compute a `Retry-After` timestamp before the test or sync starts — by the time the request reaches the twin, the second boundary can roll over and flake backoff assertions. Always compute relative HTTP-date headers **inside the twin response handler** at response time (for example `new Date(Date.now() + 1000).toUTCString()`).

## 3. Provider Routing Recipes

| Provider | Tier 1 (Official) | Tier 2 (Spec / Proxy) | Tier 3/4 (Cassette / Custom Twin Gap) | Standard `BASE_URL` / Transport Seam |
|---|---|---|---|---|
| **Stripe** | `stripe-mock`, Stripe CLI (`stripe trigger` / `stripe listen`) | OpenAPI spec via Stoplight Prism / WireMock | Tier 4 for stateful idempotency-key replay, HMAC-signed webhooks (`Stripe-Signature`), and `429` `Retry-After` injection | `STRIPE_API_BASE` / SDK `host` + `protocol: "http"` (loopback-confined) |
| **Slack** | None (use Tier 2/4) | OpenAPI spec via Prism for `chat.postMessage`, `conversations.*` | Tier 4 for Events API signing (`X-Slack-Signature`), Slack Block Kit validation, and `429` `Retry-After` | `SLACK_API_BASE` / WebClient `slackApiUrl` (loopback-confined) |
| **GitHub** | GitHub CLI mock / Octokit custom fetch | GitHub REST OpenAPI subset via Prism / WireMock | Tier 4 for webhook `X-Hub-Signature-256` delivery, pagination `Link` headers, and ETag/conditional requests | `GITHUB_API_BASE` / Octokit `baseUrl` (loopback-confined) |
| **Linear** | None | GraphQL schema validator + WireMock/MSW | Tier 4 for GraphQL query/mutation state + webhook signature verification | `LINEAR_API_BASE` (loopback-confined) |
| **OAuth2 / OIDC** | Local OIDC provider / Dex | OpenAPI/RFC 6749 validator | Tier 4 for strict `application/x-www-form-urlencoded` token refresh (reject JSON bodies!), `401` rotation, and JWKS keys | `OAUTH_TOKEN_BASE` / `OIDC_ISSUER_BASE` (loopback-confined) |
| **SMTP / Email** | Mailpit / MailHog | Provider REST OpenAPI (Resend/Postmark/SendGrid) via Prism | Tier 4 for template schema checks and bounce/delivery webhooks | `SMTP_HOST=127.0.0.1` / `EMAIL_API_BASE` (loopback-confined) |

## 4. RFC 9457 Rejection Payload Format

Reject wire-contract mismatches with HTTP `422` and undeclared routes with HTTP `501`, setting `Content-Type: application/problem+json`:

```json
{
  "type": "https://gstack.dev/problems/contract-violation",
  "title": "Contract Violation",
  "status": 422,
  "detail": "unit_amount must be a positive integer in minor units (got string: \"1999\")",
  "pointer": "/line_items/0/price_data/unit_amount",
  "fix": "pass integer cents for unit_amount (for example 1999, never a string)"
}
```

## 5. `$GSTACK_E2E_OBS_DIR` NDJSON Record Format

`gstack-e2e-receipt run` sets `GSTACK_E2E_OBS_DIR` (private `0o700` directory) and `GSTACK_E2E_RUN_ID`. Append one JSON object per line to `<service>.ndjson` or `scenarios.ndjson`:

```json
{"type":"twin_meta","service":"stripe","engine":"custom-http","base_url_env":"STRIPE_API_BASE","base_url":"http://127.0.0.1:54321","expected_requests":">=1","strict_contract_validation":true,"contract_manifest":[{"kind":"json-schema","path":"tests/contracts/stripe/checkout-session.schema.json","sha256":""}],"contract_parity":{"status":"local-only","operations_verified":[]}}
{"type":"twin_request","service":"stripe","method":"POST","route":"/v1/checkout/sessions","status":200,"elapsed_ms":4}
{"type":"twin_violation","service":"stripe","method":"POST","route":"/v1/checkout/sessions","status":422,"pointer":"/line_items/0/price_data/unit_amount","detail":"unit_amount must be a positive integer"}
{"type":"twin_unmatched","service":"stripe","method":"GET","route":"/v1/unknown","status":501}
{"type":"scenario","id":"checkout-session-and-webhook-credit","status":"pass","assertions_passed":3,"assertions_failed":0,"duration_ms":24}
{"type":"run_meta","no_claim":"Does not exercise live Stripe 3DS/Radar fraud scoring, hosted Checkout UI, live TLS, or production webhook retry backoff.","live_smoke":{"source":"none"}}
```

When `contract_manifest[].sha256` is left empty, `gstack-e2e-receipt run` hashes the repo-confined LF-normalized contract file automatically. Leave `base_url` as the loopback origin; `artifact_sha256` excludes volatile ports so clean runs stay deterministic.
