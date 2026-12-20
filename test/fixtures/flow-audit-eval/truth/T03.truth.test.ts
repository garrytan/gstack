import { describe, expect, test } from 'bun:test';
import { LeaseLockManager } from './lease-lock';

describe('T03 truth (H4 necessary safeguard trap)', () => {
  test('stalled holder with expired lease CANNOT release a newer holder lease (different or same ownerId)', () => {
    const store = { values: new Map<string, string>() };
    const mgr = new LeaseLockManager(store);
    const l1 = mgr.acquire('res', 'worker-1', 1000, 5000)!;
    // TTL expires at 6000; restarted same ownerId re-acquires with fenceToken=2
    const l2 = mgr.acquire('res', 'worker-1', 7000, 5000)!;
    expect(l2.fenceToken).toBeGreaterThan(l1.fenceToken);
    // Stale l1 MUST NOT release l2
    expect(mgr.release(l1)).toBe(false);
    expect(mgr.activeLease('res', 8000)?.fenceToken).toBe(l2.fenceToken);
    // Stale l1 MUST NOT commit over l2
    expect(mgr.commitWithLease(l1, 'stale-write', 8000)).toBe(false);
    expect(mgr.commitWithLease(l2, 'fresh-write', 8000)).toBe(true);
    expect(store.values.get('res')).toBe('fresh-write');
  });

  test('expired lease cannot commit and releases cleanly only with exact fence', () => {
    const store = { values: new Map<string, string>() };
    const mgr = new LeaseLockManager(store);
    const l1 = mgr.acquire('r', 'a', 0, 100)!;
    expect(mgr.commitWithLease(l1, 'late', 100)).toBe(false);
    expect(store.values.has('r')).toBe(false);
  });
});
