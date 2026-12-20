export interface Lease {
  resource: string;
  ownerId: string;
  fenceToken: number;
  expiresAt: number;
}

export interface LeaseStore {
  values: Map<string, string>;
}

export class LeaseLockManager {
  private nextFence = 1;
  private leases = new Map<string, Lease>();
  private committedFence = new Map<string, number>();

  constructor(private readonly store: LeaseStore) {}

  acquire(resource: string, ownerId: string, nowMs: number, ttlMs: number): Lease | null {
    if (ttlMs <= 0) throw new RangeError('ttlMs must be positive');
    const existing = this.leases.get(resource);
    if (existing && nowMs < existing.expiresAt) {
      return null;
    }
    const lease: Lease = {
      resource,
      ownerId,
      fenceToken: this.nextFence++,
      expiresAt: nowMs + ttlMs,
    };
    this.leases.set(resource, lease);
    return { ...lease };
  }

  commitWithLease(lease: Lease, value: string, nowMs: number): boolean {
    const active = this.leases.get(lease.resource);
    if (!active) return false;
    if (nowMs >= active.expiresAt) {
      this.leases.delete(lease.resource);
      return false;
    }
    if (active.ownerId !== lease.ownerId || active.fenceToken !== lease.fenceToken) {
      return false;
    }
    const lastFence = this.committedFence.get(lease.resource) ?? 0;
    if (lease.fenceToken < lastFence) {
      return false;
    }
    this.committedFence.set(lease.resource, lease.fenceToken);
    this.store.values.set(lease.resource, value);
    return true;
  }

  release(lease: Lease): boolean {
    const active = this.leases.get(lease.resource);
    if (!active) return false;
    if (active.ownerId !== lease.ownerId || active.fenceToken !== lease.fenceToken) {
      return false;
    }
    this.leases.delete(lease.resource);
    return true;
  }

  activeLease(resource: string, nowMs: number): Lease | null {
    const active = this.leases.get(resource);
    if (!active || nowMs >= active.expiresAt) return null;
    return { ...active };
  }
}
