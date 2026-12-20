import type { InMemoryReleaseStore } from './store';
import type { PipelineHooks, RegistryClient, ReleaseJob, SigningLock } from './types';

export class ReleaseReconciler {
  constructor(
    private readonly store: InMemoryReleaseStore,
    private readonly registry: RegistryClient,
    private readonly locks: SigningLock,
    private readonly hooks: PipelineHooks = {},
  ) {}

  reconcileSingle(jobId: string): ReleaseJob | undefined {
    const job = this.store.get(jobId);
    if (!job || job.state === 'published') return job;

    if (!this.locks.tryAcquire(job.packageName)) {
      this.store.appendAudit(`reconcile_wait id=${job.id}`);
      return job;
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
        if (job.attempts >= job.maxAttempts) {
          job.state = 'dead';
        }
      }
      this.store.save(job);
      return job;
    } finally {
      this.locks.release(job.packageName);
    }
  }

  reconcileIncomplete(): ReleaseJob[] {
    const queued = this.store.listByState('queued');
    return queued.map((j) => this.reconcileSingle(j.id)!).filter(Boolean);
  }
}
