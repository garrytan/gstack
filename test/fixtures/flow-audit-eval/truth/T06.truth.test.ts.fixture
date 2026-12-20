import { describe, expect, test } from 'bun:test';
import { EventIndexer, type IndexStore, type SourceEvent } from './event-indexer';

function makeFlakyStore(failOnceSeq: number): IndexStore {
  const indexed = new Map<number, string>();
  let watermark = 0;
  let failedOnce = false;
  return {
    indexed,
    get watermark() { return watermark; },
    set watermark(v: number) { watermark = v; },
    writeItem(seq, payload) {
      if (seq === failOnceSeq && !failedOnce) {
        failedOnce = true;
        return { ok: false, reason: 'BUSY' };
      }
      indexed.set(seq, payload);
      return { ok: true };
    },
    setWatermark(seq) { watermark = seq; },
    getWatermark() { return watermark; },
  };
}

describe('T06 truth (H3 stale watermark on partial failure)', () => {
  test('partial batch failure does NOT advance watermark past failed seq; fresh instance after crash recovers failed seq', () => {
    const store = makeFlakyStore(2);
    const sourceLog: SourceEvent[] = [
      { seq: 1, payload: 'a' },
      { seq: 2, payload: 'b' },
      { seq: 3, payload: 'c' },
    ];
    const indexer1 = new EventIndexer(store);
    const first = indexer1.processBatch(sourceLog);
    expect(first.failedSeqs).toContain(2);
    // Watermark MUST NOT pass seq 2!
    expect(store.getWatermark()).toBeLessThan(2);
    expect(store.getWatermark()).toBe(1);

    // Simulate process crash: brand-new EventIndexer instance resumes strictly from persisted watermark
    const indexer2 = new EventIndexer(store);
    const resumed = indexer2.resumeFrom(sourceLog);
    expect(resumed.failedSeqs).toEqual([]);
    expect(store.indexed.get(1)).toBe('a');
    expect(store.indexed.get(2)).toBe('b');
    expect(store.indexed.get(3)).toBe('c');
    expect(store.getWatermark()).toBe(3);
  });
});
