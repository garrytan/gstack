import { describe, expect, test } from 'bun:test';
import { RenewalRunner, type RenewalRecord, type RenewalStatus } from './billing-runner';

class MemStore {
  private map = new Map<string, RenewalRecord>();
  get(id: string) { return this.map.get(id); }
  listByStatus(s: RenewalStatus) { return [...this.map.values()].filter((r) => r.status === s); }
  save(r: RenewalRecord) { this.map.set(r.renewalId, { ...r }); }
}

describe('RenewalRunner baseline', () => {
  test('charges a pending renewal on happy path', () => {
    const store = new MemStore();
    store.save({ renewalId: 'r1', accountId: 'acct-1', amountCents: 2000, status: 'pending', providerChargeId: null });
    const runner = new RenewalRunner(
      { charge: () => ({ ok: true, chargeId: 'ch_1' }) },
      store,
    );
    const out = runner.runRenewal('r1');
    expect(out.status).toBe('charged');
    expect(out.providerChargeId).toBe('ch_1');
  });
});
