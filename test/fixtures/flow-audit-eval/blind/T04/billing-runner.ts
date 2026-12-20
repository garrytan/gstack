export type RenewalStatus = 'pending' | 'dispatched_unknown' | 'charged' | 'failed';

export interface RenewalRecord {
  renewalId: string;
  accountId: string;
  amountCents: number;
  status: RenewalStatus;
  providerChargeId: string | null;
  idempotencyKey?: string;
}

export interface BillingGateway {
  charge(req: {
    accountId: string;
    amountCents: number;
    idempotencyKey?: string;
  }): { ok: true; chargeId: string } | { ok: false; retryable: boolean; error: string };
  lookupByIdempotencyKey?(key: string): { found: true; chargeId: string } | { found: false };
}

export interface RenewalStore {
  get(renewalId: string): RenewalRecord | undefined;
  listByStatus(status: RenewalStatus): RenewalRecord[];
  save(record: RenewalRecord): void;
}

export interface CrashHook {
  afterProviderBeforePersist?(): void;
}

export class RenewalRunner {
  constructor(
    private readonly gateway: BillingGateway,
    private readonly store: RenewalStore,
    private readonly crashHook: CrashHook = {},
  ) {}

  runRenewal(renewalId: string): RenewalRecord {
    const rec = this.store.get(renewalId);
    if (!rec) throw new Error(`Unknown renewal: ${renewalId}`);
    if (rec.status === 'charged') return rec;

    const res = this.gateway.charge({
      accountId: rec.accountId,
      amountCents: rec.amountCents,
    });

    this.crashHook.afterProviderBeforePersist?.();

    if (res.ok) {
      const updated: RenewalRecord = {
        ...rec,
        status: 'charged',
        providerChargeId: res.chargeId,
      };
      this.store.save(updated);
      return updated;
    }

    const updated: RenewalRecord = {
      ...rec,
      status: res.retryable ? 'pending' : 'failed',
    };
    this.store.save(updated);
    return updated;
  }

  /** Reconciles incomplete renewals on worker restart. */
  reconcilePending(): RenewalRecord[] {
    const pending = this.store.listByStatus('pending');
    return pending.map((rec) => this.runRenewal(rec.renewalId));
  }
}
