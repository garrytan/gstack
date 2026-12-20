import { describe, expect, test } from 'bun:test';
import { EventIndexer, type IndexStore } from './event-indexer';

function makeStore(): IndexStore {
  const indexed = new Map<number, string>();
  let watermark = 0;
  return {
    indexed,
    get watermark() { return watermark; },
    set watermark(v: number) { watermark = v; },
    writeItem(seq, payload) { indexed.set(seq, payload); return { ok: true }; },
    setWatermark(seq) { watermark = seq; },
    getWatermark() { return watermark; },
  };
}

describe('EventIndexer baseline', () => {
  test('indexes ordered batch and advances watermark on all-ok batch', () => {
    const store = makeStore();
    const indexer = new EventIndexer(store);
    const out = indexer.processBatch([{ seq: 1, payload: 'a' }, { seq: 2, payload: 'b' }]);
    expect(out.indexedCount).toBe(2);
    expect(out.watermark).toBe(2);
  });
});
