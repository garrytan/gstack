import type { QuotaStore } from './quota-store';
import type { Reservation } from './types';

export class ReservationService {
  constructor(private readonly store: QuotaStore) {}

  hold(id: string, accountId: string, units: number): Reservation {
    return this.store.createHold(id, accountId, units);
  }

  commit(id: string, expectedVersion: number): Reservation | null {
    return this.store.transitionHold(id, expectedVersion, 'committed');
  }

  release(id: string, expectedVersion: number): Reservation | null {
    return this.store.transitionHold(id, expectedVersion, 'released');
  }
}
