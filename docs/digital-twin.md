# Headless E2E Digital Twins (`/digital-twin`)

Build fast, deterministic headless end-to-end tests for external-API integrations (Stripe, Slack, GitHub, Linear, OAuth, email) using local, contract-checked HTTP fakes ("digital twins") and observed receipts.

## Install without changing your saved packs

`/digital-twin` lives in the opt-in `dev-tools` pack so default Core-10 installs pay **0 bytes** of extra startup context. Add it on top of whatever packs or skills you already saved:

```bash
# Claude Code
~/.claude/skills/gstack/setup --host claude --add-include digital-twin

# OpenAI Codex CLI
~/.claude/skills/gstack/setup --host codex --add-include digital-twin

# Or install the full dev-tools pack
~/.claude/skills/gstack/setup --pack dev-tools
```

## Try it offline in under 3 minutes

Zero network access and zero API keys required:

```bash
~/.claude/skills/gstack/bin/gstack-e2e-receipt demo
```

The bundled Stripe checkout + webhook fixture (`test/fixtures/digital-twin/stripe-webhook/`) runs three phases against an ephemeral loopback twin:

1. **Clean run:** Creates a checkout session, delivers an HMAC-signed webhook to the credit ledger, verifies duplicate-webhook idempotency, and exercises a response-time `429 Retry-After` HTTP-date retry -> `E2E_RECEIPT: pass`.
2. **Seeded drift:** Sends string `"1999"` instead of integer `1999` for `unit_amount`. The twin rejects the wire payload with HTTP `422` (`application/problem+json` RFC 9457) pointing to `/line_items/0/price_data/unit_amount` -> `E2E_RECEIPT: fail ... reason=E2E_CONTRACT_VIOLATION`.
3. **Restored pass:** Re-runs the fixed payload on a fresh ephemeral port and produces the exact same canonical `artifact_sha256` digest -> `E2E_RECEIPT: pass`.

## What stays in unit tests (and what belongs in digital twins)

Digital twins target **external-API, webhook, worker, and CLI boundaries** where mocked unit tests miss real HTTP headers, form vs JSON encoding, and middleware, and where browser click tests are slow and flaky.

- **Keep fast behavior, invariant, and security unit tests:** parsers, path confinement, Unicode normalization, auth/privacy checks, concurrency races, state machines, and storage invariants. Local HTTP twins do not exercise pure local guard invariants.
- **Keep observable external-boundary assertions:** "at-most-once payment debit", "zero sends without consent", and webhook signature enforcement.
- **Drop brittle internal mock choreography:** stop asserting internal helper names, private method call order, or debug log wording.
- **Keep cross-family code review and thin live smoke:** local twins only enforce the wire contracts you pin; pair them with code review and periodic live/sandbox checks.

## Mandatory engineering rules

### 1. Mandatory loopback-only `BASE_URL` confinement (fail closed)

Never accept an arbitrary remote `BASE_URL` env override in production code — an unrestricted override can exfiltrate API keys or accidentally mutate live accounts. Every test `BASE_URL` resolver MUST fail closed unless the URL is an `http://` loopback origin (`127.0.0.1`, `localhost`, or `[::1]`) with no embedded credentials. `gstack-e2e-receipt` enforces the same loopback rule on recorded twin URLs (`E2E_NON_LOOPBACK_TWIN`, exit 1).

### 2. Ephemeral `127.0.0.1:0` port binding and response-time `Retry-After` clock

- Always bind `127.0.0.1:0` so parallel test suites never collide on hardcoded ports, print `TWIN_READY service=<s> url=http://127.0.0.1:<port>`, and include an idle-exit timer.
- Always compute relative HTTP-date `Retry-After` headers **at twin response time** (inside the HTTP handler), never pre-computed before suite start. HTTP-date has 1-second resolution; pre-computing before suite launch causes intermittent timer flakes.

## Multi-language loopback twin examples

### TypeScript / Bun

```ts
export function resolveLoopbackBaseUrl(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "http:" || url.username || url.password || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) {
    throw new Error(`Refused non-loopback BASE_URL override (protocol=${url.protocol} host=${host || 'empty'})`);
  }
  return url.origin;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (req.headers.get("x-test-rate-limit") === "1") {
      // Compute HTTP-date Retry-After at response time, never before suite start.
      const retryAfter = new Date(Date.now() + 1000).toUTCString();
      return new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": retryAfter },
      });
    }
    return Response.json({ ok: true });
  },
});
console.log(`TWIN_READY service=example url=http://127.0.0.1:${server.port}`);
```

Run your project E2E suite under observed capture:

```bash
~/.claude/skills/gstack/bin/gstack-e2e-receipt run --suite e2e-twins -- bun test tests/e2e/
```

### Python / FastAPI

```python
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from urllib.parse import urlparse
import socket, uvicorn
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

def resolve_loopback_base_url(raw: str | None, default_url: str) -> str:
    if not raw:
        return default_url
    parsed = urlparse(raw)
    if parsed.scheme != "http" or parsed.username or parsed.password or (parsed.hostname or "").lower() not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError(f"Refused non-loopback BASE_URL override (scheme={parsed.scheme!r} host={(parsed.hostname or '')!r})")
    return f"{parsed.scheme}://{parsed.netloc}"

app = FastAPI()

@app.post("/v1/messages")
async def post_message(req: Request):
    if req.headers.get("x-test-rate-limit") == "1":
        retry_date = format_datetime(datetime.now(timezone.utc) + timedelta(seconds=1), usegmt=True)
        return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": retry_date})
    return {"ok": True}

# Bind ephemeral port 0 on 127.0.0.1 before handing socket to uvicorn
sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
sock.bind(("127.0.0.1", 0))
port = sock.getsockname()[1]
print(f"TWIN_READY service=slack url=http://127.0.0.1:{port}", flush=True)
```

### Go (`net/http/httptest`)

```go
func ResolveLoopbackBaseURL(raw, fallback string) (string, error) {
    if raw == "" {
        return fallback, nil
    }
    u, err := url.Parse(raw)
    if err != nil || u.Scheme != "http" || u.User != nil {
        return "", fmt.Errorf("refused non-loopback BASE_URL override (scheme=%s host=%s)", u.Scheme, u.Hostname())
    }
    host := strings.ToLower(u.Hostname())
    if host != "127.0.0.1" && host != "localhost" && host != "::1" {
        return "", fmt.Errorf("refused non-loopback host: %s", host)
    }
    return fmt.Sprintf("%s://%s", u.Scheme, u.Host), nil
}

// httptest.NewServer binds 127.0.0.1:0 automatically; compute Retry-After at response time.
srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    if r.Header.Get("X-Test-Rate-Limit") == "1" {
        w.Header().Set("Retry-After", time.Now().UTC().Add(time.Second).Format(http.TimeFormat))
        w.WriteHeader(http.StatusTooManyRequests)
        return
    }
    w.Header().Set("Content-Type", "application/json")
    _, _ = w.Write([]byte(`{"ok":true}`))
}))
defer srv.Close()
```

## Opt-in `/gstack-ship` integration (`.gstack/e2e.json`)

Repos without `.gstack/e2e.json` incur zero overhead. Commit `.gstack/e2e.json` to opt in:

```json
{
  "schema_version": 1,
  "enforce": "advisory",
  "max_parity_age_days": 14,
  "require_live_parity": false,
  "suites": {
    "e2e-twins": {
      "argv": ["bun", "test", "tests/e2e/"],
      "cwd": ".",
      "timeout_ms": 180000,
      "expected_scenarios": [],
      "required_twins": ["stripe"]
    }
  }
}
```

- `enforce: "advisory"` (default): `/gstack-ship` Step 5 runs `gstack-e2e-receipt run --suite e2e-twins --advisory` and attaches the verified `summarize` block under `## Test Coverage` in Step 19 without blocking ship.
- `enforce: "fail-closed"`: `/gstack-ship` runs the suite as a blocking test check via `~/.claude/skills/gstack/bin/gstack-e2e-receipt run --suite e2e-twins`. To carry CI runs across clean workers, map that exact command in `origin/<base>` `.gstack/pregate.json` under `ship_lanes_from`.
- `enforce: "off"`: disables the integration.

**Trust boundary & consistency digest:** `artifact_sha256` is an unkeyed deterministic consistency digest over the receipt's non-volatile fields (including `command.argv`, `command.cwd`, and loopback-validity state, while excluding ephemeral ports, timestamps, `run_id`, and durations) so repeated clean runs produce identical `sha=` values and accidental edits or corruption fail `verify`. Execution authenticity comes from running `bin/gstack-e2e-receipt run` inside CI or a trusted blocking `/gstack-ship` check. The CLI strips common live provider API keys from the child environment by default and verifies that reported twin URLs stay on `http://` loopback, while runner-scoped network controls enforce outbound egress isolation.

## Exit codes & troubleshooting

| Exit Code | Meaning |
|---:|---|
| `0` | Verified observed/CI pass (`E2E_RECEIPT: pass`) |
| `1` | Hard failure: secret detected (no logs written), scenario failure, timeout, zero scenarios, contract violation, unmatched route, unused twin, non-loopback URL, or internal error |
| `2` | CLI usage error or unsupported `schema_version` |
| `3` | Required live contract parity unmet (`--require-live-parity`) |
| `4` | Inconclusive: missing run, self-reported import, dirty tree, stale receipt, pinned contract changed on disk, unverified contract/empty `no_claim`, partial skip, or oversize log |

Detailed recovery instructions for every `E2E_*` code live in [docs/troubleshooting.md](troubleshooting.md#e2e-usage):

<a id="e2e-usage"></a><a id="e2e-input-version"></a><a id="e2e-secret-detected"></a><a id="e2e-internal"></a><a id="e2e-scenario-failed"></a><a id="e2e-timeout"></a><a id="e2e-zero-run"></a><a id="e2e-contract-violation"></a><a id="e2e-unmatched-route"></a><a id="e2e-twin-unused"></a><a id="e2e-non-loopback-twin"></a><a id="e2e-live-parity-stale"></a><a id="e2e-live-parity-unverified"></a><a id="e2e-missing-run"></a><a id="e2e-self-reported"></a><a id="e2e-tree-dirty"></a><a id="e2e-stale-receipt"></a><a id="e2e-contract-pin-changed"></a><a id="e2e-contract-unverified"></a><a id="e2e-partial-skip"></a><a id="e2e-log-oversize"></a>
- **Usage / version (`2`):** `E2E_USAGE`, `E2E_INPUT_VERSION`
- **Security / runtime (`1`):** `E2E_SECRET_DETECTED`, `E2E_NON_LOOPBACK_TWIN`, `E2E_INTERNAL`, `E2E_TIMEOUT`, `E2E_CONTRACT_VIOLATION`, `E2E_UNMATCHED_ROUTE`, `E2E_TWIN_UNUSED`, `E2E_SCENARIO_FAILED`, `E2E_ZERO_RUN`
- **Required live parity (`3`):** `E2E_LIVE_PARITY_STALE`, `E2E_LIVE_PARITY_UNVERIFIED`
- **Inconclusive (`4`):** `E2E_MISSING_RUN`, `E2E_SELF_REPORTED`, `E2E_LOG_OVERSIZE`, `E2E_TREE_DIRTY`, `E2E_STALE_RECEIPT`, `E2E_CONTRACT_PIN_CHANGED`, `E2E_CONTRACT_UNVERIFIED`, `E2E_PARTIAL_SKIP`
