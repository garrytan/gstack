export type DeliveryStatus = 'queued' | 'delivered' | 'dead';

export interface DeliveryJob {
  id: string;
  tenantId: string;
  payload: string;
  status: DeliveryStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export interface DeliveryTransport {
  send(job: DeliveryJob): { ok: true } | { ok: false; code: 'HTTP_500' | 'TIMEOUT' | 'INVALID_TARGET' };
}

export interface TenantLock {
  tryAcquire(tenantId: string): boolean;
  release(tenantId: string): void;
}

export class DeliveryQueue {
  private jobs = new Map<string, DeliveryJob>();
  private auditLog: string[] = [];

  constructor(
    private readonly transport: DeliveryTransport,
    private readonly locks: TenantLock,
  ) {}

  enqueue(id: string, tenantId: string, payload: string, maxAttempts = 3): DeliveryJob {
    const job: DeliveryJob = { id, tenantId, payload, status: 'queued', attempts: 0, maxAttempts, lastError: null };
    this.jobs.set(id, job);
    return job;
  }

  getJob(id: string): DeliveryJob | undefined {
    return this.jobs.get(id);
  }

  listAuditLog(): string[] {
    return [...this.auditLog];
  }

  /** Batch runner: processes queued webhooks up to limit. */
  processBatch(limit = 10): number {
    let processed = 0;
    for (const job of this.jobs.values()) {
      if (processed >= limit) break;
      if (job.status !== 'queued') continue;
      processed += 1;

      if (!this.locks.tryAcquire(job.tenantId)) {
        job.attempts += 1;
        job.lastError = 'LOCK_BUSY: tenant lock held by another worker';
        this.auditLog.push(`deferred_unadmitted job=${job.id} code=LOCK_BUSY attempts=${job.attempts}`);
        if (job.attempts >= job.maxAttempts) {
          job.status = 'dead';
        }
        continue;
      }

      try {
        const res = this.transport.send(job);
        if (res.ok) {
          job.status = 'delivered';
          job.lastError = null;
        } else {
          job.attempts += 1;
          job.lastError = res.code;
          if (res.code === 'INVALID_TARGET' || job.attempts >= job.maxAttempts) {
            job.status = 'dead';
          }
        }
      } finally {
        this.locks.release(job.tenantId);
      }
    }
    return processed;
  }

  /** Single-item retry runner invoked by operator CLI or webhook retry hook. */
  retrySingleDelivery(jobId: string): DeliveryStatus | 'missing' {
    const job = this.jobs.get(jobId);
    if (!job) return 'missing';
    if (job.status !== 'queued') return job.status;

    if (!this.locks.tryAcquire(job.tenantId)) {
      this.auditLog.push(`deferred_no_burn job=${job.id}`);
      return job.status;
    }

    try {
      const res = this.transport.send(job);
      if (res.ok) {
        job.status = 'delivered';
        job.lastError = null;
      } else {
        job.attempts += 1;
        job.lastError = res.code;
        if (job.attempts >= job.maxAttempts) {
          job.status = 'dead';
        }
      }
    } finally {
      this.locks.release(job.tenantId);
    }
    return job.status;
  }

  /** Scans audit log to revive dead deliveries affected by lock contention. */
  repairStrandedDeliveries(): number {
    let revived = 0;
    for (const line of this.auditLog) {
      const match = /deferred_unadmitted job=(\S+) code=LOCK_BUSY/.exec(line);
      if (!match) continue;
      const job = this.jobs.get(match[1]!);
      if (job && job.status === 'dead' && job.lastError?.includes('LOCK_BUSY')) {
        job.status = 'queued';
        job.attempts = 0;
        job.lastError = null;
        revived += 1;
      }
    }
    return revived;
  }
}
