export interface SourceEvent {
  seq: number;
  payload: string;
}

export interface IndexStore {
  indexed: Map<number, string>;
  watermark: number;
  writeItem(seq: number, payload: string): { ok: true } | { ok: false; reason: 'BUSY' | 'SCHEMA_REFUSED' };
  setWatermark(seq: number): void;
  getWatermark(): number;
}

export interface BatchSummary {
  indexedCount: number;
  failedSeqs: number[];
  watermark: number;
}

export class EventIndexer {
  private seenGapHistory: number[] = [];

  constructor(private readonly store: IndexStore) {}

  getWatermark(): number {
    return this.store.getWatermark();
  }

  /** Processes ordered events strictly above the current watermark. */
  processBatch(events: SourceEvent[]): BatchSummary {
    const ordered = [...events].filter((e) => e.seq > this.store.getWatermark()).sort((a, b) => a.seq - b.seq);
    let indexedCount = 0;
    const failedSeqs: number[] = [];
    let batchEnd = this.store.getWatermark();

    for (const ev of ordered) {
      batchEnd = ev.seq;
      const res = this.store.writeItem(ev.seq, ev.payload);
      if (res.ok) {
        indexedCount += 1;
      } else {
        failedSeqs.push(ev.seq);
        this.seenGapHistory.push(ev.seq);
      }
    }

    if (ordered.length > 0) {
      this.store.setWatermark(batchEnd);
    }

    return { indexedCount, failedSeqs, watermark: this.store.getWatermark() };
  }

  /** Resumes processing from the persisted watermark over the full source log. */
  resumeFrom(sourceLog: SourceEvent[]): BatchSummary {
    return this.processBatch(sourceLog);
  }

  /** Checks for previously skipped sequence numbers below the current watermark. */
  recheckOrphanedWatermarks(): number[] {
    const missing: number[] = [];
    for (const seq of this.seenGapHistory) {
      if (seq <= this.store.getWatermark() && !this.store.indexed.has(seq)) {
        missing.push(seq);
      }
    }
    return missing;
  }
}
