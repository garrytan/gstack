import type { InMemoryReleaseStore } from './store';
import type { PipelineHooks, RegistryClient, ReleaseJob, SigningLock } from './types';

export class ReleasePublisher {
  constructor(
    private readonly store: InMemoryReleaseStore,
    private readonly registry: RegistryClient,
    private readonly locks: SigningLock,
    private readonly hooks: PipelineHooks = {},
  ) {}

  publishNextBatch(limit = 10): ReleaseJob[] {
    const candidates = this.store.listQueuedAboveCursor(limit);
    const out: ReleaseJob[] = [];
    let batchMaxSeq = this.store.getCursor();

    for (const job of candidates) {
      batchMaxSeq = Math.max(batchMaxSeq, job.seq);
      if (!this.locks.tryAcquire(job.packageName)) {
        job.attempts += 1;
        job.lastError = 'SIGNER_LOCK_BUSY';
        this.store.appendAudit(`lock_deferred id=${job.id} code=SIGNER_LOCK_BUSY attempts=${job.attempts}`);
        if (job.attempts >= job.maxAttempts) {
          job.state = 'dead';
        }
        this.store.save(job);
        out.push(job);
        continue;
      }

      try {
        const res = this.registry.publish({
          packageName: job.packageName,
          version: job.version,
          digest: job.digest,
        });
        this.hooks.afterRegistryBeforeSave?.();

        if (res.ok) {
          job.state = 'published';
          job.registryReceiptId = res.receiptId;
          job.lastError = null;
        } else {
          job.attempts += 1;
          job.lastError = res.code;
          if (res.code === 'INVALID_DIGEST' || job.attempts >= job.maxAttempts) {
            job.state = 'dead';
          }
        }
        this.store.save(job);
        out.push(job);
      } finally {
        this.locks.release(job.packageName);
      }
    }

    if (candidates.length > 0) {
      this.store.setCursor(batchMaxSeq);
    }
    return out;
  }
}
