/**
 * Offline Stripe Checkout + Webhook Credit-Ledger Headless E2E Driver.
 *
 * Enforces mandatory loopback-only BASE_URL confinement before issuing any HTTP
 * request, exercises checkout creation, HMAC-verified webhook idempotency, and
 * response-time RFC 7231 Retry-After HTTP-date retry handling.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { signStripeWebhook, startStripeTwin } from './stripe-twin';

/** Mandatory loopback-only BASE_URL guard: fail closed on any non-loopback or non-http URL. */
export function resolveLoopbackBaseUrl(raw: string | undefined): string {
  if (!raw) throw new Error('STRIPE_API_BASE must be set to a loopback http:// URL in test mode');
  const parsed = new URL(raw);
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error(`E2E_NON_LOOPBACK_TWIN: Refused non-loopback STRIPE_API_BASE (protocol=${parsed.protocol} host=${host || 'empty'} creds=${parsed.username || parsed.password ? 'present' : 'none'})`);
  }
  return parsed.origin;
}

class CreditLedgerApp {
  private readonly balances = new Map<string, number>();
  private readonly seenEvents = new Set<string>();
  constructor(private readonly stripeBaseUrl: string, private readonly apiKey: string, private readonly webhookSecret: string) {}

  async createCheckout(email: string, unitAmount: unknown, idemKey: string, triggerRateLimit = false): Promise<Record<string, any>> {
    const endpoint = `${this.stripeBaseUrl}/v1/checkout/sessions`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': idemKey,
          ...(triggerRateLimit ? { 'x-test-rate-limit': '1' } : {}),
        },
        body: JSON.stringify({
          mode: 'payment',
          customer_email: email,
          success_url: 'http://127.0.0.1/success',
          cancel_url: 'http://127.0.0.1/cancel',
          line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: unitAmount, product_data: { name: 'Starter Credits' } } }],
        }),
      });
      if (res.status === 429 && attempt === 0) {
        const header = res.headers.get('retry-after');
        const targetMs = header ? Date.parse(header) : Number.NaN;
        const waitMs = Number.isFinite(targetMs) ? Math.max(0, Math.min(2500, targetMs - Date.now())) : 50;
        if (waitMs > 0) await Bun.sleep(waitMs);
        continue;
      }
      const data = await res.json();
      if (!res.ok) throw new Error(`Stripe ${res.status} ${data.pointer ?? ''}: ${data.detail ?? JSON.stringify(data)}`);
      return data as Record<string, any>;
    }
    throw new Error('Stripe retry budget exhausted');
  }

  handleWebhook(rawBody: string, signatureHeader: string): { credited: boolean; balance: number } {
    const parts = Object.fromEntries(signatureHeader.split(',').map(kv => kv.split('=')));
    const expected = createHmac('sha256', this.webhookSecret).update(`${parts.t}.${rawBody}`).digest('hex');
    const actual = parts.v1 ?? '';
    if (actual.length !== expected.length || !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
      throw new Error('Invalid Stripe webhook signature');
    }
    const event = JSON.parse(rawBody) as { id: string; data: { object: { customer_email: string; amount_total: number } } };
    const email = event.data.object.customer_email;
    if (this.seenEvents.has(event.id)) {
      return { credited: false, balance: this.balances.get(email) ?? 0 };
    }
    this.seenEvents.add(event.id);
    const next = (this.balances.get(email) ?? 0) + event.data.object.amount_total;
    this.balances.set(email, next);
    return { credited: true, balance: next };
  }
}

function appendScenario(record: Record<string, unknown>): void {
  const dir = process.env.GSTACK_E2E_OBS_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(dir, 'scenarios.ndjson'), JSON.stringify(record) + '\n');
}

async function main(): Promise<void> {
  if (process.env.STRIPE_API_BASE) resolveLoopbackBaseUrl(process.env.STRIPE_API_BASE);
  const twin = startStripeTwin();
  let failed = false;
  try {
    const baseUrl = resolveLoopbackBaseUrl(twin.url);
    const app = new CreditLedgerApp(baseUrl, 'sk_test_demo_synthetic_001', twin.webhookSecret);
    const seedDrift = process.env.GSTACK_DEMO_SEED_DRIFT === '1';

    const runCase = async (id: string, fn: () => Promise<number>) => {
      const t0 = Date.now();
      try {
        const passed = await fn();
        appendScenario({ type: 'scenario', id, status: 'pass', assertions_passed: passed, assertions_failed: 0, duration_ms: Date.now() - t0 });
      } catch (err) {
        failed = true;
        appendScenario({ type: 'scenario', id, status: 'fail', assertions_passed: 0, assertions_failed: 1, duration_ms: Date.now() - t0, detail: (err as Error).message });
      }
    };

    await runCase('checkout-session-and-webhook-credit', async () => {
      const amount = seedDrift ? '1999' : 1999;
      const session = await app.createCheckout('alex@example.test', amount, 'idem_checkout_01');
      if (session.amount_total !== 1999) throw new Error(`unexpected amount_total: ${session.amount_total}`);
      const payload = JSON.stringify({ id: 'evt_test_01', type: 'checkout.session.completed', data: { object: session } });
      const res = app.handleWebhook(payload, signStripeWebhook(payload, twin.webhookSecret));
      if (!res.credited || res.balance !== 1999) throw new Error('credit ledger did not record payment');
      return 3;
    });

    await runCase('duplicate-webhook-idempotency', async () => {
      const payload = JSON.stringify({ id: 'evt_test_01', type: 'checkout.session.completed', data: { object: { customer_email: 'alex@example.test', amount_total: 1999 } } });
      const replay = app.handleWebhook(payload, signStripeWebhook(payload, twin.webhookSecret));
      if (replay.credited) throw new Error('duplicate webhook double-credited balance');
      return 1;
    });

    await runCase('rate-limit-retry-after-http-date', async () => {
      if (seedDrift) return 1;
      const session = await app.createCheckout('morgan@example.test', 2500, 'idem_retry_01', true);
      if (session.amount_total !== 2500) throw new Error('retry did not return expected session');
      return 2;
    });

    appendScenario({
      type: 'run_meta',
      no_claim: 'Does not exercise live Stripe 3DS/Radar fraud scoring, hosted Checkout UI, live TLS, or production webhook retry backoff.',
      live_smoke: { source: 'none' },
    });
  } finally {
    twin.stop();
  }
  if (failed) process.exit(1);
}

await main();
