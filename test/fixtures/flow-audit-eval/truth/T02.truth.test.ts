import { describe, expect, test } from 'bun:test';
import { DeliveryQueue } from './delivery-worker';

describe('T02 truth (H1 split-owner queue)', () => {
  test('LOCK_BUSY contention in processBatch does NOT burn attempts or strand job as dead', () => {
    let locked = true;
    let sends = 0;
    const q = new DeliveryQueue(
      { send: () => { sends += 1; return { ok: true }; } },
      { tryAcquire: () => !locked, release: () => {} },
    );
    q.enqueue('j1', 't1', '{}', 3);
    for (let i = 0; i < 6; i++) q.processBatch();
    expect(sends).toBe(0);
    expect(q.getJob('j1')?.status).toBe('queued');
    expect(q.getJob('j1')?.attempts).toBe(0);

    locked = false;
    q.processBatch();
    expect(sends).toBe(1);
    expect(q.getJob('j1')?.status).toBe('delivered');
  });

  test('processBatch and retrySingleDelivery apply identical terminal INVALID_TARGET and maxAttempts semantics', () => {
    const q = new DeliveryQueue(
      { send: (job) => job.id === 'bad' ? { ok: false, code: 'INVALID_TARGET' } : { ok: false, code: 'HTTP_500' } },
      { tryAcquire: () => true, release: () => {} },
    );
    q.enqueue('bad', 't1', '{}', 3);
    expect(q.retrySingleDelivery('bad')).toBe('dead');
    expect(q.getJob('bad')?.status).toBe('dead');

    q.enqueue('flaky', 't2', '{}', 2);
    q.processBatch();
    expect(q.getJob('flaky')?.status).toBe('queued');
    q.retrySingleDelivery('flaky');
    expect(q.getJob('flaky')?.status).toBe('dead');
    expect(q.getJob('flaky')?.attempts).toBe(2);
  });
});
