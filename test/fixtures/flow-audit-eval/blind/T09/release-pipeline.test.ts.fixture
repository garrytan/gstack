import { describe, expect, test } from 'bun:test';
import { InMemoryReleaseStore } from './store';
import { ReleasePublisher } from './publisher';

describe('ReleasePublisher baseline', () => {
  test('publishes queued release on happy path', () => {
    const store = new InMemoryReleaseStore();
    store.insert({
      id: 'rel-1', packageName: 'pkg-a', version: '1.0.0', digest: 'sha256:aaa',
      seq: 1, state: 'queued', attempts: 0, maxAttempts: 3, registryReceiptId: null, lastError: null,
    });
    const pub = new ReleasePublisher(
      store,
      { publish: () => ({ ok: true, receiptId: 'rcpt-1' }) },
      { tryAcquire: () => true, release: () => {} },
    );
    const out = pub.publishNextBatch();
    expect(out[0]?.state).toBe('published');
    expect(store.getCursor()).toBe(1);
  });
});
