import type { CheckSummary, CiAuditWeeklySnapshot, Finding, ResolvedThresholds } from '../types';

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function repoSetKey(repos: string[]): string {
  return [...repos].map((r) => r.trim().toLowerCase()).sort().join(',');
}

/** CI-00: Cause-agnostic weekly runner-minute and spend baseline jump alarm (>=+25% vs median of last 4 compatible snapshots). */
export function runCi00WeeklyDelta(
  current: CiAuditWeeklySnapshot,
  priorSnapshots: CiAuditWeeklySnapshot[],
  thresholds: ResolvedThresholds,
): { summary: CheckSummary; findings: Finding[] } {
  const currentRepoKey = repoSetKey(current.repos);
  const compatible = priorSnapshots
    .filter((s) => s.week_end < current.week_end && s.window_days === current.window_days && repoSetKey(s.repos) === currentRepoKey)
    .sort((a, b) => a.week_end.localeCompare(b.week_end));

  const exactMinutesHistory = compatible.filter((s) => s.coverage === 'exact' && !s.sample_insufficient).slice(-4);
  const billedHistory = compatible
    .filter((s) => typeof s.billed_usd === 'number' && (current.billed_scope !== 'actions_only' || s.billed_scope === 'actions_only'))
    .slice(-4);

  const basisNote = current.cost_basis === 'estimated_minutes_only'
    ? 'Cost basis: estimated_minutes_only (list-rate estimate; provider-console-only rate flips require --billing-csv).'
    : 'Cost basis: billed_csv (reconciled provider billing CSV).';

  const jumpThresholdPct = thresholds.weekly_jump_pct;

  // Evaluate billed CSV spend independently of job-duration sample uncertainty.
  const canEvaluateBilled = current.cost_basis === 'billed_csv' && typeof current.billed_usd === 'number' && billedHistory.length > 0;
  const baselineBilledUsd = canEvaluateBilled ? median(billedHistory.map((h) => h.billed_usd!)) : 0;
  const billedPct = canEvaluateBilled && baselineBilledUsd > 0
    ? ((current.billed_usd! - baselineBilledUsd) / baselineBilledUsd) * 100
    : 0;
  const triggeredBilled = canEvaluateBilled && baselineBilledUsd >= 1 && billedPct >= jumpThresholdPct;

  // Evaluate runner-minute / estimated-USD baseline on statistically supported windows.
  // A lower_bound current window cannot verify a pass, but if even the lower bound exceeds
  // the threshold against exact prior medians, the true jump is at least that large and fires.
  const baselineMinutes = exactMinutesHistory.length > 0 ? median(exactMinutesHistory.map((h) => h.total_minutes)) : 0;
  const halfThresholdMinutes = 0.5 * (jumpThresholdPct / 100) * Math.max(baselineMinutes, 1);
  const isOfflineCsvOnly = current.cost_basis === 'billed_csv' && current.runs_count === 0 && current.coverage !== 'exact';
  let minutesBlockReason: string | null = null;
  if (exactMinutesHistory.length === 0) {
    minutesBlockReason = 'no exact compatible prior weekly snapshots';
  } else if (isOfflineCsvOnly) {
    minutesBlockReason = 'offline CSV-only run has no live workflow-run minute history';
  } else if (current.sample_insufficient) {
    minutesBlockReason = 'insufficient_sample: one or more non-census strata had <2 sampled runs';
  } else if (baselineMinutes > 0 && current.ci95_half_width_minutes >= halfThresholdMinutes) {
    minutesBlockReason = `insufficient_sample: 95% CI half-width (+/- ${current.ci95_half_width_minutes} min) exceeds half the ${jumpThresholdPct}% threshold (${halfThresholdMinutes.toFixed(1)} min)`;
  }

  const isLowerBound = current.coverage !== 'exact';
  const effectiveCurrentMinutes = isLowerBound
    ? Math.max(0, current.total_minutes - Math.max(0, current.ci95_half_width_minutes))
    : current.total_minutes;
  const effectiveCurrentEstUsd = isLowerBound && current.total_minutes > 0 && current.ci95_half_width_minutes > 0
    ? current.estimated_usd * (effectiveCurrentMinutes / current.total_minutes)
    : current.estimated_usd;
  const minutesPct = !minutesBlockReason && baselineMinutes > 0
    ? ((effectiveCurrentMinutes - baselineMinutes) / baselineMinutes) * 100
    : (!minutesBlockReason && !isLowerBound && current.total_minutes > 0 ? 100 : 0);
  const baselineEstUsd = exactMinutesHistory.length > 0 ? median(exactMinutesHistory.map((h) => h.estimated_usd)) : 0;
  const estUsdPct = !minutesBlockReason && baselineEstUsd > 0
    ? ((effectiveCurrentEstUsd - baselineEstUsd) / baselineEstUsd) * 100
    : 0;

  const triggeredMinutes = !minutesBlockReason && baselineMinutes >= 10 && minutesPct >= jumpThresholdPct;
  // On a lower_bound window we have a 95% CI half-width for minutes, not estimated USD (a sampled mix of free/paid runners
  // can have zero minute variance with wide dollar variance), so lower_bound never triggers solely on estimated_usd.
  const triggeredEstUsd = !isLowerBound && !minutesBlockReason && !canEvaluateBilled && baselineEstUsd >= 1 && estUsdPct >= jumpThresholdPct;

  if (!triggeredBilled && !triggeredMinutes && !triggeredEstUsd) {
    const blockReason = minutesBlockReason
      ?? (isLowerBound ? 'lower_bound current window below jump threshold cannot be verified as pass against exact weekly medians' : null);
    if (blockReason && !canEvaluateBilled) {
      const label = exactMinutesHistory.length === 0
        ? `Baseline week recorded (${current.total_minutes} min, $${current.estimated_usd.toFixed(2)}); CI-00 triggers once compatible exact weekly snapshots exist.`
        : `${blockReason}.`;
      return {
        summary: { id: 'CI-00', status: 'unverified', findings_count: 0, note: `${label} ${basisNote}` },
        findings: [],
      };
    }
    const summaryMetric = canEvaluateBilled
      ? `Billed spend $${current.billed_usd!.toFixed(2)} vs $${baselineBilledUsd.toFixed(2)} median (${billedPct >= 0 ? '+' : ''}${billedPct.toFixed(1)}%)`
      : `Weekly runner-minutes ${current.total_minutes} vs ${baselineMinutes.toFixed(1)} median (${minutesPct >= 0 ? '+' : ''}${minutesPct.toFixed(1)}% over ${exactMinutesHistory.length} prior week(s))`;
    return {
      summary: { id: 'CI-00', status: 'pass', findings_count: 0, note: `${summaryMetric}. ${basisNote}` },
      findings: [],
    };
  }

  const lowerBoundTriggered = isLowerBound && !triggeredBilled && triggeredMinutes;
  const useBilledUsd = triggeredBilled || (canEvaluateBilled && !triggeredEstUsd);
  const currentUsd = useBilledUsd
    ? current.billed_usd!
    : (lowerBoundTriggered ? effectiveCurrentEstUsd : current.estimated_usd);
  const baselineUsd = useBilledUsd ? baselineBilledUsd : baselineEstUsd;
  const usdPct = useBilledUsd ? billedPct : estUsdPct;
  const maxPct = Math.max(triggeredMinutes ? minutesPct : 0, (triggeredBilled || triggeredEstUsd) ? usdPct : 0);
  const deltaUsd = Math.max(0, currentUsd - baselineUsd);
  const severity = maxPct >= 50 || (useBilledUsd && deltaUsd >= 100) ? 'critical' : 'high';
  const basisTag = current.cost_basis;
  const repoTag = current.repos.join(',') || 'repo';
  const priorCount = triggeredBilled ? billedHistory.length : exactMinutesHistory.length;
  const lowerBoundQualifier = lowerBoundTriggered ? 'at least ' : '';
  const lowerBoundMinutesNote = lowerBoundTriggered && current.ci95_half_width_minutes > 0
    ? ` (lower bound ${effectiveCurrentMinutes.toFixed(1)} min)`
    : '';
  const lowerBoundEvidence = lowerBoundTriggered ? '; coverage=lower_bound, true jump is at least this large' : '';

  const finding: Finding = {
    id: 'CI-00',
    fingerprint: `CI-00:${repoTag}:weekly-delta:${current.week_end}`,
    severity,
    status: 'open',
    category: 'weekly-spend-delta',
    title: `Weekly CI usage jumped ${lowerBoundQualifier}+${maxPct.toFixed(1)}% vs ${priorCount}-week median [${basisTag}]`,
    file: '.github/workflows',
    key_path: `weekly:${current.week_end}`,
    evidence: `Current week (${current.week_end}, ${basisTag}): ${current.total_minutes.toFixed(1)} min${lowerBoundMinutesNote} / $${currentUsd.toFixed(2)} vs ${priorCount}-week median ${baselineMinutes.toFixed(1)} min / $${baselineUsd.toFixed(2)} (${minutesPct >= 0 ? '+' : ''}${minutesPct.toFixed(1)}% min, ${usdPct >= 0 ? '+' : ''}${usdPct.toFixed(1)}% USD; 95% CI +/-${current.ci95_half_width_minutes} min${lowerBoundEvidence}).`,
    recommendation: current.cost_basis === 'estimated_minutes_only'
      ? 'Inspect top contributing workflows in this report (CI-02..CI-07) and run gstack-ci-audit run --billing-csv <path> against your next invoice export to rule out provider-side rate changes.'
      : 'Inspect top contributing workflows and SKU rate multipliers (CI-01..CI-07) driving the billed jump before next week.',
    savings_usd: Number(deltaUsd.toFixed(2)),
    savings_minutes: Number(Math.max(0, (lowerBoundTriggered ? effectiveCurrentMinutes : current.total_minutes) - baselineMinutes).toFixed(2)),
  };

  return {
    summary: {
      id: 'CI-00',
      status: 'findings',
      findings_count: 1,
      note: `${basisNote} Jump ${lowerBoundQualifier}+${maxPct.toFixed(1)}% over ${priorCount}-week median.`,
    },
    findings: [finding],
  };
}
