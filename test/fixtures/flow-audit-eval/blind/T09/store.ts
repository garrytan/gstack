import type { ReleaseJob, ReleaseState } from './types';

export class InMemoryReleaseStore {
  private jobs = new Map<string, ReleaseJob>();
  private auditEvents: string[] = [];
  private cursorSeq = 0;

  insert(job: ReleaseJob): void {
    this.jobs.set(job.id, { ...job });
  }

  get(id: string): ReleaseJob | undefined {
    const j = this.jobs.get(id);
    return j ? { ...j } : undefined;
  }

  save(job: ReleaseJob): void {
    this.jobs.set(job.id, { ...job });
  }

  listByState(state: ReleaseState): ReleaseJob[] {
    return [...this.jobs.values()].filter((j) => j.state === state).map((j) => ({ ...j }));
  }

  listQueuedAboveCursor(limit: number): ReleaseJob[] {
    return [...this.jobs.values()]
      .filter((j) => j.state === 'queued' && j.seq >= this.cursorSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
      .map((j) => ({ ...j }));
  }

  getCursor(): number {
    return this.cursorSeq;
  }

  setCursor(seq: number): void {
    this.cursorSeq = seq;
  }

  appendAudit(entry: string): void {
    this.auditEvents.push(entry);
  }

  listAudit(): string[] {
    return [...this.auditEvents];
  }

  withdraw(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state === 'published' || job.state === 'withdrawn') return false;
    job.state = 'withdrawn';
    return true;
  }
}
