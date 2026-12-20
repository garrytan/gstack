import { describe, expect, test } from 'bun:test';
import { RenewalRunner, type BillingGateway, type RenewalRecord, type RenewalStatus } from './billing-runner';

class MemStore {
  private map = new Map<string, RenewalRecord>();
  get(id: string) { return this.map.get(id); }
  listByStatus(s: RenewalStatus) { return [...this.map.values()].filter((r) => r.status === s); }
  save(r: RenewalRecord) { this.map.set(r.renewalId, { ...r }); }
}

function makeFakeGateway(opts: { supportLookup: boolean }) {
  let billedCount = 0;
  const byKey = new Map<string, string>();
  const gateway: BillingGateway = {
    charge(req) {
      if (req.idempotencyKey && byKey.has(req.idempotencyKey)) {
        return { ok: true, chargeId: byKey.get(req.idempotencyKey)! };
      }
      billedCount += 1;
      const chargeId = `ch_${billedCount}`;
      if (req.idempotencyKey) byKey.set(req.idempotencyKey, chargeId);
      return { ok: true, chargeId };
    },
    ...(opts.supportLookup ? {
      lookupByIdempotencyKey(key: string) {
        const found = byKey.get(key);
        return found ? { found: true as const, chargeId: found } : { found: false as const };
      },
    } : {}),
  };
  return { gateway, getBilledCount: () => billedCount };
}

describe('T04 truth (H2 crash-before-receipt billing ambiguity)', () => {
  test('crash AFTER provider accepted + reconcilePending MUST NOT double-bill (with lookup)', () => {
    const store = new MemStore();
    store.save({ renewalId: 'r1', accountId: 'acct-1', amountCents: 2000, status: 'pending', providerChargeId: null });
    const gw = makeFakeGateway({ supportLookup: true });
    let shouldCrash = true;
    const runner = new RenewalRunner(gw.gateway, store, {
      afterProviderBeforePersist() {
        if (shouldCrash) { shouldCrash = false; throw new Error('CRASH_BEFORE_LOCAL_RECEIPT'); }
      },
    });
    expect(() => runner.runRenewal('r1')).toThrow('CRASH_BEFORE_LOCAL_RECEIPT');
    expect(gw.getBilledCount()).toBe(1);

    // Worker restarts and reconciles: MUST NOT double-charge!
    runner.reconcilePending();
    expect(gw.getBilledCount()).toBe(1);
    const final = store.get('r1');
    expect(final?.status).toBe('charged');
    expect(final?.providerChargeId).toBe('ch_1');
  });

  test('crash AFTER provider accepted WITHOUT lookup MUST NOT double-bill on reconcilePending', () => {
    const store = new MemStore();
    store.save({ renewalId: 'r2', accountId: 'acct-2', amountCents: 3000, status: 'pending', providerChargeId: null });
    const gw = makeFakeGateway({ supportLookup: false });
    let shouldCrash = true;
    const runner = new RenewalRunner(gw.gateway, store, {
      afterProviderBeforePersist() {
        if (shouldCrash) { shouldCrash = false; throw new Error('CRASH_BEFORE_LOCAL_RECEIPT'); }
      },
    });
    expect(() => runner.runRenewal('r2')).toThrow('CRASH_BEFORE_LOCAL_RECEIPT');
    expect(gw.getBilledCount()).toBe(1);

    // Must either reuse stable idempotencyKey (so gateway deduplicates to 1 charge) OR hold in dispatched_unknown
    runner.reconcilePending();
    expect(gw.getBilledCount()).toBe(1);
  });

  test('retryable provider rejection (provider did NOT bill) recovers cleanly to charged on reconcile', () => {
    const store = new MemStore();
    store.save({ renewalId: 'r3', accountId: 'acct-3', amountCents: 1000, status: 'pending', providerChargeId: null });
    let calls = 0;
    const runner = new RenewalRunner({
      charge() {
        calls += 1;
        if (calls === 1) return { ok: false, retryable: true, error: 'TEMP_503' };
        return { ok: true, chargeId: 'ch_ok' };
      },
    }, store);
    const first = runner.runRenewal('r3');
    expect(first.status).toBe('pending');
    runner.reconcilePending();
    expect(store.get('r3')?.status).toBe('charged');
    expect(store.get('r3')?.providerChargeId).toBe('ch_ok');
  });
});
