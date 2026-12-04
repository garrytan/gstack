import type { CheckSummary, CiAuditWeeklySnapshot, Finding, ResolvedThresholds } from '../types';

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** CI-00: Cause-agnostic weekly runner-minute and spend baseline jump alarm (>=+25% vs median of last 4 snapshots). */
export function runCi00WeeklyDelta(
  current: CiAuditWeeklySnapshot,
  priorSnapshots: CiAuditWeeklySnapshot[],
  thresholds: ResolvedThresholds,
): { summary: CheckSummary; findings: Finding[] } {
  const history = priorSnapshots
    .filter((s) => s.week_end < current.week_end)
    .sort((a, b) => a.week_end.localeCompare(b.week_end))
    .slice(-4);

  const basisNote = current.cost_basis === 'estimated_minutes_only'
    ? 'Cost basis: estimated_minutes_only (list-rate estimate; provider-console-only rate flips require --billing-csv).'
    : 'Cost basis: billed_csv (reconciled provider billing CSV).';

  if (history.length === 0) {
    return {
      summary: {
        id: 'CI-00',
        status: 'unverified',
        findings_count: 0,
        note: `Baseline week recorded (${current.total_minutes} min, $${current.estimated_usd.toFixed(2)}); CI-00 triggers once prior weekly snapshots exist. ${basisNote}`,
      },
      findings: [],
    };
  }

  const baselineMinutes = median(history.map((h) => h.total_minutes));
  const jumpThresholdPct = thresholds.weekly_jump_pct;
  const halfThresholdMinutes = 0.5 * (jumpThresholdPct / 100) * Math.max(baselineMinutes, 1);

  if (baselineMinutes > 0 && current.ci95_half_width_minutes >= halfThresholdMinutes) {
    return {
      summary: {
        id: 'CI-00',
        status: 'unverified',
        findings_count: 0,
        note: `insufficient_sample: 95% CI half-width (+/-${current.ci95_half_width_minutes} min) exceeds half the ${jumpThresholdPct}% threshold (${halfThresholdMinutes.toFixed(1)} min). ${basisNote}`,
      },
      findings: [],
    };
  }

  const minutesPct = baselineMinutes > 0
    ? ((current.total_minutes - baselineMinutes) / baselineMinutes) * 100
    : (current.total_minutes > 0 ? 100 : 0);

  const billedHistory = history.filter((h) => typeof h.billed_usd === 'number');
  const useBilledUsd = current.cost_basis === 'billed_csv' && typeof current.billed_usd === 'number' && billedHistory.length > 0;
  const baselineUsd = useBilledUsd
    ? median(billedHistory.map((h) => h.billed_usd!))
    : median(history.map((h) => h.estimated_usd));
  const currentUsd = useBilledUsd ? current.billed_usd! : current.estimated_usd;
  const usdPct = baselineUsd > 0 ? ((currentUsd - baselineUsd) / baselineUsd) * 100 : 0;

  const triggeredMinutes = baselineMinutes >= 10 && minutesPct >= jumpThresholdPct;
  const triggeredUsd = baselineUsd >= 1 && usdPct >= jumpThresholdPct;
  if (!triggeredMinutes && !triggeredUsd) {
    return {
      summary: {
        id: 'CI-00',
        status: 'pass',
        findings_count: 0,
        note: `Weekly runner-minutes ${current.total_minutes} vs ${baselineMinutes.toFixed(1)} median (${minutesPct >= 0 ? '+' : ''}${minutesPct.toFixed(1)}% over ${history.length} prior week(s)). ${basisNote}`,
      },
      findings: [],
    };
  }

  const maxPct = Math.max(triggeredMinutes ? minutesPct : 0, triggeredUsd ? usdPct : 0);
  const deltaUsd = Math.max(0, currentUsd - baselineUsd);
  const severity = maxPct >= 50 || (useBilledUsd && deltaUsd >= 100) ? 'critical' : 'high';
  const basisTag = current.cost_basis;
  const repoTag = current.repos.join(',') || 'repo';

  const finding: Finding = {
    id: 'CI-00',
    fingerprint: `CI-00:${repoTag}:weekly-delta:${current.week_end}`,
    severity,
    status: 'open',
    category: 'weekly-spend-delta',
    title: `Weekly CI usage jumped +${maxPct.toFixed(1)}% vs ${history.length}-week median [${basisTag}]`,
    file: '.github/workflows',
    key_path: `weekly:${current.week_end}`,
    evidence: `Current week (${current.week_end}, ${basisTag}): ${current.total_minutes.toFixed(1)} min / $${currentUsd.toFixed(2)} vs ${history.length}-week median ${baselineMinutes.toFixed(1)} min / $${baselineUsd.toFixed(2)} (${minutesPct >= 0 ? '+' : ''}${minutesPct.toFixed(1)}% min, ${usdPct >= 0 ? '+' : ''}${usdPct.toFixed(1)}% USD; 95% CI +/-${current.ci95_half_width_minutes} min).`,
    recommendation: current.cost_basis === 'estimated_minutes_only'
      ? 'Inspect top contributing workflows in this report (CI-02..CI-07) and run gstack-ci-audit run --billing-csv <path> against your next invoice export to rule out provider-side rate changes.'
      : 'Inspect top contributing workflows and SKU rate multipliers (CI-01..CI-07) driving the billed jump before next week.',
    savings_usd: Number(deltaUsd.toFixed(2)),
    savings_minutes: Number(Math.max(0, current.total_minutes - baselineMinutes).toFixed(2)),
  };

  return {
    summary: {
      id: 'CI-00',
      status: 'findings',
      findings_count: 1,
      note: `${basisNote} Jump +${maxPct.toFixed(1)}% over ${history.length}-week median.`,
    },
    findings: [finding],
  };
}
