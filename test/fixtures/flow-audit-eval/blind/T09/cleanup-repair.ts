import type { InMemoryReleaseStore } from './store';

/** Scans audit log strings to revive jobs dead-lettered during signing lock contention. */
export function reviveContentionDeadReleases(store: InMemoryReleaseStore): number {
  let count = 0;
  for (const line of store.listAudit()) {
    const m = /lock_deferred id=(\S+) code=SIGNER_LOCK_BUSY/.exec(line);
    if (!m) continue;
    const job = store.get(m[1]!);
    if (job && job.state === 'dead' && job.lastError === 'SIGNER_LOCK_BUSY') {
      job.state = 'queued';
      job.attempts = 0;
      job.lastError = null;
      store.save(job);
      count += 1;
    }
  }
  return count;
}
