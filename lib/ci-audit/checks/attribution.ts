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
  repo: string;
  minutes: number;
  usd: number;
}

/** Single-cause deduplicated job-attempt attribution guaranteeing deduplicated_savings <= observed_total. */
export class SavingsAttributor {
  private readonly jobClaims = new Map<string, AttributionClaim>();
  private readonly surchargeByCheck = new Map<string, number>();
  private readonly surchargeByRepo = new Map<string, number>();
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
    this.jobClaims.set(metric.jobAttemptId, { checkId, repo: metric.repo, minutes: mins, usd });
  }

  /** Record billing-CSV rate surcharge delta (CI-01), kept separate from runtime job minutes to avoid double-counting. */
  claimSurchargeUsd(checkId: CheckId, extraUsd: number, repo?: string): void {
    if (!Number.isFinite(extraUsd) || extraUsd <= 0) return;
    this.surchargeByCheck.set(checkId, (this.surchargeByCheck.get(checkId) ?? 0) + extraUsd);
    if (repo) this.surchargeByRepo.set(repo, (this.surchargeByRepo.get(repo) ?? 0) + extraUsd);
  }

  summarize(): {
    deduplicatedSavingsUsd: number;
    deduplicatedSavingsMinutes: number;
    byCheckUsd: Record<string, number>;
    byCheckMinutes: Record<string, number>;
    byRepoUsd: Record<string, number>;
    byRepoMinutes: Record<string, number>;
  } {
    const byCheckUsd: Record<string, number> = {};
    const byCheckMinutes: Record<string, number> = {};
    const byRepoUsd: Record<string, number> = {};
    const byRepoMinutes: Record<string, number> = {};
    let totalUsd = 0;
    let totalMin = 0;

    for (const [checkId, surcharge] of this.surchargeByCheck.entries()) {
      byCheckUsd[checkId] = (byCheckUsd[checkId] ?? 0) + surcharge;
      totalUsd += surcharge;
    }
    for (const [repo, surcharge] of this.surchargeByRepo.entries()) {
      byRepoUsd[repo] = (byRepoUsd[repo] ?? 0) + surcharge;
    }
    for (const claim of this.jobClaims.values()) {
      byCheckUsd[claim.checkId] = (byCheckUsd[claim.checkId] ?? 0) + claim.usd;
      byCheckMinutes[claim.checkId] = (byCheckMinutes[claim.checkId] ?? 0) + claim.minutes;
      byRepoUsd[claim.repo] = (byRepoUsd[claim.repo] ?? 0) + claim.usd;
      byRepoMinutes[claim.repo] = (byRepoMinutes[claim.repo] ?? 0) + claim.minutes;
      totalUsd += claim.usd;
      totalMin += claim.minutes;
    }

    const usdScale = this.observedTotalUsd > 0 && totalUsd > this.observedTotalUsd ? this.observedTotalUsd / totalUsd : 1;
    if (usdScale < 1) totalUsd = this.observedTotalUsd;
    for (const k of Object.keys(byCheckUsd)) byCheckUsd[k] = Number((byCheckUsd[k]! * usdScale).toFixed(2));
    for (const k of Object.keys(byRepoUsd)) byRepoUsd[k] = Number((byRepoUsd[k]! * usdScale).toFixed(2));

    const minScale = this.observedTotalMinutes > 0 && totalMin > this.observedTotalMinutes ? this.observedTotalMinutes / totalMin : 1;
    if (minScale < 1) totalMin = this.observedTotalMinutes;
    for (const k of Object.keys(byCheckMinutes)) byCheckMinutes[k] = Number((byCheckMinutes[k]! * minScale).toFixed(2));
    for (const k of Object.keys(byRepoMinutes)) byRepoMinutes[k] = Number((byRepoMinutes[k]! * minScale).toFixed(2));

    return {
      deduplicatedSavingsUsd: Number(totalUsd.toFixed(2)),
      deduplicatedSavingsMinutes: Number(totalMin.toFixed(2)),
      byCheckUsd,
      byCheckMinutes,
      byRepoUsd,
      byRepoMinutes,
    };
  }
}
