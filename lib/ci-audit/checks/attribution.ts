import type { JobAttemptMetric } from '../github';
import type { CheckId } from '../types';

const PRECEDENCE: Readonly<Record<string, number>> = {
  'CI-01': 1,
  'CI-02': 2,
  'CI-06': 3,
  'CI-07': 4,
  'CI-04': 5,
  'CI-05': 6,
};

export interface AttributionClaim {
  checkId: CheckId;
  minutes: number;
  usd: number;
}

/** Single-cause deduplicated job-attempt attribution guaranteeing deduplicated_savings <= observed_total. */
export class SavingsAttributor {
  private readonly jobClaims = new Map<string, AttributionClaim>();
  private readonly surchargeByCheck = new Map<string, number>();
  private readonly observedTotalUsd: number;
  private readonly observedTotalMinutes: number;

  constructor(jobMetrics: JobAttemptMetric[], billedTotalUsd?: number) {
    const estUsd = jobMetrics.reduce((s, m) => s + m.estimatedUsd * m.weight, 0);
    this.observedTotalUsd = Math.max(estUsd, billedTotalUsd ?? 0);
    this.observedTotalMinutes = jobMetrics.reduce((s, m) => s + m.minutes * m.weight, 0);
  }

  /** Claim a job attempt for a specific savings cause under strict single-cause precedence. */
  claimJob(metric: JobAttemptMetric, checkId: CheckId, share = 1): void {
    if (!metric.isPaidOnRepo || metric.minutes <= 0) return;
    const clampedShare = Math.max(0, Math.min(1, share));
    const mins = metric.minutes * metric.weight * clampedShare;
    const usd = metric.estimatedUsd * metric.weight * clampedShare;
    if (mins <= 0 && usd <= 0) return;

    const existing = this.jobClaims.get(metric.jobAttemptId);
    if (existing) {
      const oldPrio = PRECEDENCE[existing.checkId] ?? 99;
      const newPrio = PRECEDENCE[checkId] ?? 99;
      if (newPrio >= oldPrio) return;
    }
    this.jobClaims.set(metric.jobAttemptId, { checkId, minutes: mins, usd });
  }

  /** Record billing-CSV rate surcharge delta (CI-01), kept separate from runtime job minutes to avoid double-counting. */
  claimSurchargeUsd(checkId: CheckId, extraUsd: number): void {
    if (!Number.isFinite(extraUsd) || extraUsd <= 0) return;
    this.surchargeByCheck.set(checkId, (this.surchargeByCheck.get(checkId) ?? 0) + extraUsd);
  }

  summarize(): {
    deduplicatedSavingsUsd: number;
    deduplicatedSavingsMinutes: number;
    byCheckUsd: Record<string, number>;
    byCheckMinutes: Record<string, number>;
  } {
    const byCheckUsd: Record<string, number> = {};
    const byCheckMinutes: Record<string, number> = {};
    let totalUsd = 0;
    let totalMin = 0;

    for (const [checkId, surcharge] of this.surchargeByCheck.entries()) {
      byCheckUsd[checkId] = (byCheckUsd[checkId] ?? 0) + surcharge;
      totalUsd += surcharge;
    }
    for (const claim of this.jobClaims.values()) {
      byCheckUsd[claim.checkId] = (byCheckUsd[claim.checkId] ?? 0) + claim.usd;
      byCheckMinutes[claim.checkId] = (byCheckMinutes[claim.checkId] ?? 0) + claim.minutes;
      totalUsd += claim.usd;
      totalMin += claim.minutes;
    }

    if (this.observedTotalUsd > 0 && totalUsd > this.observedTotalUsd) {
      const scale = this.observedTotalUsd / totalUsd;
      for (const k of Object.keys(byCheckUsd)) byCheckUsd[k] = Number((byCheckUsd[k]! * scale).toFixed(2));
      totalUsd = this.observedTotalUsd;
    } else {
      for (const k of Object.keys(byCheckUsd)) byCheckUsd[k] = Number(byCheckUsd[k]!.toFixed(2));
    }
    if (this.observedTotalMinutes > 0 && totalMin > this.observedTotalMinutes) {
      const scale = this.observedTotalMinutes / totalMin;
      for (const k of Object.keys(byCheckMinutes)) byCheckMinutes[k] = Number((byCheckMinutes[k]! * scale).toFixed(2));
      totalMin = this.observedTotalMinutes;
    } else {
      for (const k of Object.keys(byCheckMinutes)) byCheckMinutes[k] = Number(byCheckMinutes[k]!.toFixed(2));
    }

    return {
      deduplicatedSavingsUsd: Number(totalUsd.toFixed(2)),
      deduplicatedSavingsMinutes: Number(totalMin.toFixed(2)),
      byCheckUsd,
      byCheckMinutes,
    };
  }
}
