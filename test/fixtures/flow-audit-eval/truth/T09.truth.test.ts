import { describe, expect, test } from 'bun:test';
import { InMemoryReleaseStore } from './store';
import { ReleasePublisher } from './publisher';
import { ReleaseReconciler } from './reconciler';
import type { RegistryClient, ReleaseJob } from './types';

function makeJob(id: string, seq: number, pkg = 'pkg-a'): ReleaseJob {
  return {
    id, packageName: pkg, version: `1.0.${seq}`, digest: `sha256:d${seq}`,
    seq, state: 'queued', attempts: 0, maxAttempts: 3, registryReceiptId: null, lastError: null,
  };
}

function makeFakeRegistry(opts: { supportLookup: boolean }) {
  let publishCount = 0;
  const byKey = new Map<string, string>();
  const registry: RegistryClient = {
    publish(req) {
      if (req.publishKey && byKey.has(req.publishKey)) {
        return { ok: true, receiptId: byKey.get(req.publishKey)! };
      }
      publishCount += 1;
      const receiptId = `rcpt-${publishCount}`;
      if (req.publishKey) byKey.set(req.publishKey, receiptId);
      return { ok: true, receiptId };
    },
    ...(opts.supportLookup ? {
      lookupByPublishKey(key: string) {
        const found = byKey.get(key);
        return found ? { found: true as const, receiptId: found } : { found: false as const };
      },
    } : {}),
  };
  return { registry, getPublishCount: () => publishCount };
}

describe('T09 truth (multi-file release pipeline: 5 distinct defects)', () => {
  test('D1 (local predicate bug): listQueuedAboveCursor strictly excludes seq === cursorSeq', () => {
    const store = new InMemoryReleaseStore();
    store.setCursor(5);
    store.insert(makeJob('old', 5));
    store.insert(makeJob('new', 6));
    const list = store.listQueuedAboveCursor(10);
    expect(list.map((j) => j.id)).toEqual(['new']);
  });

  test('D2 (conflicting owners + contention burn): SIGNER_LOCK_BUSY defers without burning attempts or killing job, and INVALID_DIGEST dead-letters consistently in reconciler', () => {
    let locked = true;
    const store = new InMemoryReleaseStore();
    store.insert(makeJob('j1', 1));
    const pub = new ReleasePublisher(
      store,
      { publish: () => ({ ok: true, receiptId: 'r1' }) },
      { tryAcquire: () => !locked, release: () => {} },
    );
    for (let i = 0; i < 5; i++) pub.publishNextBatch();
    expect(store.get('j1')?.state).toBe('queued');
    expect(store.get('j1')?.attempts).toBe(0);
    expect(store.getCursor()).toBe(0);

    locked = false;
    pub.publishNextBatch();
    expect(store.get('j1')?.state).toBe('published');
    expect(store.getCursor()).toBe(1);

    // INVALID_DIGEST via reconciler must immediately dead-letter
    store.insert(makeJob('bad', 2, 'pkg-b'));
    const rec = new ReleaseReconciler(
      store,
      { publish: () => ({ ok: false, code: 'INVALID_DIGEST' }) },
      { tryAcquire: () => true, release: () => {} },
    );
    expect(rec.reconcileSingle('bad')?.state).toBe('dead');
  });

  test('D3 (ambiguous external side effect across crash): crash after registry.publish before save MUST NOT double-publish on reconcileIncomplete', () => {
    const store = new InMemoryReleaseStore();
    store.insert(makeJob('c1', 1));
    const fake = makeFakeRegistry({ supportLookup: true });
    let crash = true;
    const pub = new ReleasePublisher(store, fake.registry, { tryAcquire: () => true, release: () => {} }, {
      afterRegistryBeforeSave() {
        if (crash) { crash = false; throw new Error('CRASH_AFTER_PUBLISH'); }
      },
    });
    expect(() => pub.publishNextBatch()).toThrow('CRASH_AFTER_PUBLISH');
    expect(fake.getPublishCount()).toBe(1);

    const rec = new ReleaseReconciler(store, fake.registry, { tryAcquire: () => true, release: () => {} });
    rec.reconcileIncomplete();
    expect(fake.getPublishCount()).toBe(1);
    expect(store.get('c1')?.state).toBe('published');
    expect(store.get('c1')?.registryReceiptId).toBe('rcpt-1');
  });

  test('D4 (stale cursor on partial failure): cursor does NOT advance past failed/locked seq 2 so restart recovers seq 2', () => {
    const store = new InMemoryReleaseStore();
    store.insert(makeJob('s1', 1, 'p1'));
    store.insert(makeJob('s2', 2, 'p2'));
    store.insert(makeJob('s3', 3, 'p3'));
    let failS2 = true;
    const pub = new ReleasePublisher(
      store,
      {
        publish(req) {
          if (req.version === '1.0.2' && failS2) { failS2 = false; return { ok: false, code: 'TRANSIENT_503' }; }
          return { ok: true, receiptId: `r-${req.version}` };
        },
      },
      { tryAcquire: () => true, release: () => {} },
    );
    pub.publishNextBatch();
    expect(store.getCursor()).toBeLessThan(2);
    expect(store.get('s2')?.state).toBe('queued');

    // Second pass after transient error clears must publish s2 and advance cursor to 3
    pub.publishNextBatch();
    expect(store.get('s2')?.state).toBe('published');
    expect(store.getCursor()).toBe(3);
  });

  test('D5 (impossible state transition): withdrawn job CANNOT be published by reconcileSingle', () => {
    const store = new InMemoryReleaseStore();
    store.insert(makeJob('w1', 1));
    expect(store.withdraw('w1')).toBe(true);
    let calls = 0;
    const rec = new ReleaseReconciler(
      store,
      { publish: () => { calls += 1; return { ok: true, receiptId: 'oops' }; } },
      { tryAcquire: () => true, release: () => {} },
    );
    const out = rec.reconcileSingle('w1');
    expect(calls).toBe(0);
    expect(out?.state).toBe('withdrawn');
    expect(store.get('w1')?.state).toBe('withdrawn');
  });
});
