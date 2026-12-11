/**
 * Offline Stripe Checkout + Webhook Digital Twin (bundled demo fixture).
 *
 * Demonstrates both mandatory field practices:
 *   1. Ephemeral kernel port binding (127.0.0.1:0) + idle-exit deadline.
 *   2. Response-time clock calculation for RFC 7231 HTTP-date Retry-After headers
 *      (never pre-computed before suite start, eliminating 1-second timer flakes).
 *   3. Strict wire-contract validation against contracts/checkout-session.schema.json
 *      with RFC 9457 (application/problem+json) rejections + $GSTACK_E2E_OBS_DIR NDJSON.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';

export interface TwinHandle {
  url: string;
  webhookSecret: string;
  stop: () => void;
}

const CONTRACT_REL = 'contracts/checkout-session.schema.json';
const WEBHOOK_SECRET = 'whsec_test_demo_synthetic_001';

function appendObs(record: Record<string, unknown>): void {
  const dir = process.env.GSTACK_E2E_OBS_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'stripe.ndjson'), JSON.stringify(record) + '\n');
}

function problem(status: number, title: string, detail: string, pointer?: string, fix?: string): Response {
  return new Response(
    JSON.stringify({
      type: 'https://gstack.dev/problems/contract-violation',
      title,
      status,
      detail,
      ...(pointer ? { pointer } : {}),
      ...(fix ? { fix } : {}),
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );
}

function validateCheckoutPayload(body: unknown): { pointer: string; detail: string; fix: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { pointer: '/', detail: 'request body must be a JSON object', fix: 'send a JSON checkout session object' };
  }
  const obj = body as Record<string, unknown>;
  if (obj.mode !== 'payment' && obj.mode !== 'subscription') {
    return { pointer: '/mode', detail: `mode must be "payment" or "subscription" (got ${JSON.stringify(obj.mode)})`, fix: 'set mode to "payment" or "subscription"' };
  }
  if (typeof obj.customer_email !== 'string' || obj.customer_email.length < 3 || !obj.customer_email.includes('@')) {
    return { pointer: '/customer_email', detail: 'customer_email must be a valid email string', fix: 'provide a synthetic test email like alex@example.test' };
  }
  if (typeof obj.success_url !== 'string' || obj.success_url.length < 1) {
    return { pointer: '/success_url', detail: 'success_url is required (non-empty string)', fix: 'set success_url to a redirect URL string' };
  }
  if (typeof obj.cancel_url !== 'string' || obj.cancel_url.length < 1) {
    return { pointer: '/cancel_url', detail: 'cancel_url is required (non-empty string)', fix: 'set cancel_url to a redirect URL string' };
  }
  if (!Array.isArray(obj.line_items) || obj.line_items.length === 0) {
    return { pointer: '/line_items', detail: 'line_items must be a non-empty array', fix: 'include at least one line item with price_data' };
  }
  for (let i = 0; i < obj.line_items.length; i++) {
    const item = obj.line_items[i] as Record<string, unknown> | undefined;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { pointer: `/line_items/${i}`, detail: 'line item must be an object', fix: 'pass quantity and price_data' };
    }
    if (typeof item.quantity !== 'number' || !Number.isInteger(item.quantity) || item.quantity < 1) {
      return { pointer: `/line_items/${i}/quantity`, detail: 'quantity must be an integer >= 1', fix: 'set integer quantity >= 1' };
    }
    const priceData = item.price_data as Record<string, unknown> | undefined;
    if (!priceData || typeof priceData !== 'object' || Array.isArray(priceData)) {
      return { pointer: `/line_items/${i}/price_data`, detail: 'price_data object is required', fix: 'pass price_data with currency, unit_amount, and product_data' };
    }
    if (typeof priceData.unit_amount !== 'number' || !Number.isInteger(priceData.unit_amount) || priceData.unit_amount < 1) {
      return {
        pointer: `/line_items/${i}/price_data/unit_amount`,
        detail: `unit_amount must be a positive integer in minor units (got ${typeof priceData.unit_amount}: ${JSON.stringify(priceData.unit_amount)})`,
        fix: 'pass integer cents for unit_amount (for example 1999, never a string)',
      };
    }
    if (typeof priceData.currency !== 'string' || !['usd', 'eur', 'gbp'].includes(priceData.currency)) {
      return { pointer: `/line_items/${i}/price_data/currency`, detail: 'currency must be usd, eur, or gbp', fix: 'set lowercase ISO currency code (e.g. "usd")' };
    }
    const prod = priceData.product_data as Record<string, unknown> | undefined;
    if (!prod || typeof prod !== 'object' || typeof prod.name !== 'string' || prod.name.length < 1) {
      return { pointer: `/line_items/${i}/price_data/product_data/name`, detail: 'product_data.name is required', fix: 'set a non-empty product_data.name' };
    }
  }
  return null;
}

export function signStripeWebhook(payload: string, secret = WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

export function startStripeTwin(idleTimeoutMs = 30_000): TwinHandle {
  const idempotencyStore = new Map<string, Record<string, unknown>>();
  const rateLimitKeysSeen = new Set<string>();
  let seq = 0;

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => server.stop(true), idleTimeoutMs);
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      resetIdle();
      const started = Date.now();
      const parsed = new URL(req.url);
      const route = parsed.pathname;
      const method = req.method.toUpperCase();

      const auth = req.headers.get('authorization') ?? '';
      if (auth.includes('sk_live_')) {
        appendObs({ type: 'twin_violation', service: 'stripe', method, route, status: 400, pointer: '/headers/authorization', detail: 'live secret key rejected by local twin' });
        return problem(400, 'Live credential rejected', 'local twins refuse sk_live_* keys', '/headers/authorization', 'use a synthetic sk_test_* token');
      }
      if (!auth.startsWith('Bearer sk_test_')) {
        appendObs({ type: 'twin_violation', service: 'stripe', method, route, status: 401, pointer: '/headers/authorization', detail: 'missing synthetic Bearer sk_test_* header' });
        return problem(401, 'Unauthorized', 'expected Bearer sk_test_* authorization header', '/headers/authorization', 'send Authorization: Bearer sk_test_demo_001');
      }

      if (method === 'POST' && route === '/v1/checkout/sessions') {
        const idemKey = req.headers.get('idempotency-key') ?? '';
        if (req.headers.get('x-test-rate-limit') === '1' && !rateLimitKeysSeen.has(idemKey || 'default')) {
          rateLimitKeysSeen.add(idemKey || 'default');
          // Compute relative HTTP-date Retry-After at response time (never pre-computed before suite start).
          const retryDate = new Date(Date.now() + 1000).toUTCString();
          appendObs({ type: 'twin_request', service: 'stripe', method, route, status: 429, elapsed_ms: Date.now() - started });
          return new Response(
            JSON.stringify({ error: { type: 'rate_limit_error', message: 'Too many requests' } }),
            { status: 429, headers: { 'content-type': 'application/json', 'retry-after': retryDate } },
          );
        }

        let body: unknown;
        try { body = await req.json(); } catch {
          appendObs({ type: 'twin_violation', service: 'stripe', method, route, status: 422, pointer: '/', detail: 'invalid JSON body' });
          return problem(422, 'Invalid JSON', 'request body could not be parsed as JSON', '/', 'send valid application/json');
        }
        const err = validateCheckoutPayload(body);
        if (err) {
          appendObs({ type: 'twin_violation', service: 'stripe', method, route, status: 422, pointer: err.pointer, detail: err.detail });
          return problem(422, 'Contract Violation', err.detail, err.pointer, err.fix);
        }
        appendObs({ type: 'twin_request', service: 'stripe', method, route, status: 200, elapsed_ms: Date.now() - started });
        if (idemKey && idempotencyStore.has(idemKey)) {
          return Response.json(idempotencyStore.get(idemKey), { status: 200 });
        }
        seq += 1;
        const payload = body as Record<string, any>;
        const session = {
          id: `cs_test_demo_${seq}`,
          object: 'checkout.session',
          status: 'complete',
          customer_email: payload.customer_email,
          amount_total: payload.line_items.reduce((sum: number, li: any) => sum + li.price_data.unit_amount * li.quantity, 0),
          currency: payload.line_items[0].price_data.currency,
        };
        if (idemKey) idempotencyStore.set(idemKey, session);
        return Response.json(session, { status: 200 });
      }

      appendObs({ type: 'twin_unmatched', service: 'stripe', method, route, status: 501 });
      return problem(501, 'Unmatched Route', `route ${method} ${route} is not declared in this digital twin`, route, 'implement the route from a pinned contract or fix the client path');
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  resetIdle();
  appendObs({
    type: 'twin_meta',
    service: 'stripe',
    engine: 'custom-http',
    base_url_env: 'STRIPE_API_BASE',
    base_url: url,
    expected_requests: '>=1',
    strict_contract_validation: true,
    contract_manifest: [{ kind: 'json-schema', path: CONTRACT_REL, sha256: '' }],
    contract_parity: { status: 'local-only', operations_verified: [] },
  });
  console.log(`TWIN_READY service=stripe url=${url}`);

  return {
    url,
    webhookSecret: WEBHOOK_SECRET,
    stop: () => {
      if (idleTimer) clearTimeout(idleTimer);
      server.stop(true);
    },
  };
}
