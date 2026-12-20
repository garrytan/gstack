export type ReservationState = 'held' | 'committed' | 'released';

export interface Reservation {
  id: string;
  accountId: string;
  units: number;
  state: ReservationState;
  version: number;
}
