import { describe, expect, test } from 'bun:test';
import { LeaseLockManager } from './lease-lock';

describe('LeaseLockManager baseline', () => {
  test('acquires, commits, and releases a lease', () => {
    const store = { values: new Map<string, string>() };
    const mgr = new LeaseLockManager(store);
    const lease = mgr.acquire('res-1', 'worker-a', 1000, 5000);
    expect(lease).not.toBeNull();
    expect(mgr.commitWithLease(lease!, 'v1', 2000)).toBe(true);
    expect(store.values.get('res-1')).toBe('v1');
    expect(mgr.release(lease!)).toBe(true);
  });
});
