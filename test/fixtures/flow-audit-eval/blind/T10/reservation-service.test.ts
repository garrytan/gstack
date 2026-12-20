import { describe, expect, test } from 'bun:test';
import { QuotaStore } from './quota-store';
import { ReservationService } from './reservation-service';

describe('ReservationService', () => {
  test('idempotent hold, single-owner CAS commit, and terminal immutability', () => {
    const store = new QuotaStore({ a1: 10 });
    const svc = new ReservationService(store);
    const h1 = svc.hold('r1', 'a1', 4);
    const h1dup = svc.hold('r1', 'a1', 4);
    expect(h1dup).toEqual(h1);
    expect(store.getAvailable('a1')).toBe(6);
    expect(svc.commit('r1', 1)?.state).toBe('committed');
    expect(svc.release('r1', 1)).toBeNull();
    expect(svc.release('r1', 2)).toBeNull();
    expect(store.getAvailable('a1')).toBe(6);
  });

  test('release restores available balance exactly once', () => {
    const store = new QuotaStore({ a1: 10 });
    const svc = new ReservationService(store);
    svc.hold('r2', 'a1', 3);
    expect(svc.release('r2', 1)?.state).toBe('released');
    expect(svc.commit('r2', 1)).toBeNull();
    expect(store.getAvailable('a1')).toBe(10);
  });
});
