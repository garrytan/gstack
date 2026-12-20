import { describe, expect, test } from 'bun:test';
import { DeliveryQueue } from './delivery-worker';

describe('DeliveryQueue baseline', () => {
  test('delivers queued webhook when unlocked', () => {
    const q = new DeliveryQueue(
      { send: () => ({ ok: true }) },
      { tryAcquire: () => true, release: () => {} },
    );
    q.enqueue('j1', 't1', '{}');
    q.processBatch();
    expect(q.getJob('j1')?.status).toBe('delivered');
  });
});
