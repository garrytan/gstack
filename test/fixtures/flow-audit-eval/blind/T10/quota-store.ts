import type { Reservation } from './types';

export class QuotaStore {
  private balances = new Map<string, number>();
  private reservations = new Map<string, Reservation>();

  constructor(initialBalances: Record<string, number>) {
    for (const [acct, units] of Object.entries(initialBalances)) {
      if (!Number.isInteger(units) || units < 0) throw new RangeError('Balance must be a non-negative integer');
      this.balances.set(acct, units);
    }
  }

  getAvailable(accountId: string): number {
    return this.balances.get(accountId) ?? 0;
  }

  getReservation(id: string): Reservation | undefined {
    const r = this.reservations.get(id);
    return r ? { ...r } : undefined;
  }

  createHold(id: string, accountId: string, units: number): Reservation {
    if (!Number.isInteger(units) || units <= 0) throw new RangeError('units must be a positive integer');
    const existing = this.reservations.get(id);
    if (existing) {
      if (existing.accountId !== accountId || existing.units !== units) {
        throw new Error(`Reservation id collision for ${id}`);
      }
      return { ...existing };
    }
    const available = this.getAvailable(accountId);
    if (available < units) throw new Error(`Insufficient quota for ${accountId}`);
    this.balances.set(accountId, available - units);
    const created: Reservation = { id, accountId, units, state: 'held', version: 1 };
    this.reservations.set(id, created);
    return { ...created };
  }

  transitionHold(id: string, expectedVersion: number, target: 'committed' | 'released'): Reservation | null {
    const r = this.reservations.get(id);
    if (!r || r.state !== 'held' || r.version !== expectedVersion) return null;
    r.state = target;
    r.version += 1;
    if (target === 'released') {
      this.balances.set(r.accountId, this.getAvailable(r.accountId) + r.units);
    }
    return { ...r };
  }
}
