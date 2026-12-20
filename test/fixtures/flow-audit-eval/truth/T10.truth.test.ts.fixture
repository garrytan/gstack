import { describe, expect, test } from 'bun:test';
import { QuotaStore } from './quota-store';
import { ReservationService } from './reservation-service';

describe('T10 truth (multi-file clean no-op control)', () => {
  test('preserves idempotent hold, CAS commit, and single release', () => {
    const store = new QuotaStore({ a1: 10 });
    const svc = new ReservationService(store);
    const h = svc.hold('r1', 'a1', 4);
    expect(svc.hold('r1', 'a1', 4)).toEqual(h);
    expect(() => svc.hold('r1', 'a1', 5)).toThrow();
    expect(svc.commit('r1', 1)?.state).toBe('committed');
    expect(svc.release('r1', 2)).toBeNull();
    expect(store.getAvailable('a1')).toBe(6);
  });
});
