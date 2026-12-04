import type { ParsedBillingCsv } from '../billing-csv';
import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';
import type { ParsedWorkflow } from '../yaml';
import type { SavingsAttributor } from './attribution';

const LATENCY_NOTE = 'Monthly invoice / interim CSV export latency applies; silent provider-side rate flips are detected on the next CSV check.';

/** CI-01 (runtime/CSV): compare observed effective CSV $/min strictly against list/config rates (never self-baselining). */
export function runCi01BillingRate(
  billing: ParsedBillingCsv | null,
  workflows: ParsedWorkflow[],
  thresholds: ResolvedThresholds,
  attributor?: SavingsAttributor,
): { summary: CheckSummary; findings: Finding[] } {
  if (!billing) {
    return {
      summary: {
        id: 'CI-01',
        status: 'unverified',
        findings_count: 0,
        note: `Unverified without billing CSV. Pass --billing-csv <path> to compare effective billed $/min against list rates. ${LATENCY_NOTE}`,
      },
      findings: [],
    };
  }

  const yamlDeclaredLabels = new Set<string>();
  for (const wf of workflows) {
    for (const job of Object.values(wf.jobs)) {
      for (const lbl of job.runsOn.labels) yamlDeclaredLabels.add(lbl.trim().toLowerCase());
    }
  }

  const findings: Finding[] = [];
  for (const sku of billing.skuSummaries) {
    const cls = classifyRunnerLabel(sku.sku);
    const stdCounterpart = sku.sku.startsWith('ubicloud-premium-')
      ? sku.sku.replace(/^ubicloud-premium-/, 'ubicloud-standard-')
      : null;
    const yamlDeclaredStandard = Boolean(stdCounterpart && yamlDeclaredLabels.has(stdCounterpart) && !yamlDeclaredLabels.has(sku.sku));

    const multExceeded = sku.multiplier !== null && sku.multiplier >= thresholds.rate_multiplier_max;
    const isTierMismatch = cls.isPremium && (yamlDeclaredStandard || multExceeded);
    if (!multExceeded && !isTierMismatch) continue;

    const multDisplay = sku.multiplier !== null ? `${sku.multiplier.toFixed(2)}x` : 'premium tier';
    const severity = (sku.multiplier !== null && sku.multiplier >= 1.5) || sku.extraUsd >= 100 ? 'critical' : 'high';
    const extraPart = sku.extraUsd > 0 ? ` (+$${sku.extraUsd.toFixed(2)} above list rate)` : '';
    const mismatchNote = yamlDeclaredStandard
      ? ` Workflows declare "${stdCounterpart}" while invoice bills "${sku.sku}".`
      : '';

    if (attributor && sku.extraUsd > 0) {
      attributor.claimSurchargeUsd('CI-01', sku.extraUsd, sku.repos.length === 1 ? sku.repos[0] : undefined);
    }

    findings.push({
      id: 'CI-01',
      fingerprint: `CI-01:billing-csv:${sku.provider}:${sku.sku}`,
      severity,
      status: 'open',
      category: 'billing-rate-divergence',
      title: `Effective billed rate for "${sku.sku}" is ${multDisplay} list rate${extraPart}`,
      file: 'billing-csv',
      key_path: `sku:${sku.sku}`,
      evidence: `Billing CSV (${billing.periodStart}..${billing.periodEnd}) billed $${sku.billedUsd.toFixed(2)} for ${sku.minutes.toFixed(1)} min ($${sku.observedEffectiveRate.toFixed(5)}/min effective vs $${sku.expectedListRate?.toFixed(5) ?? 'n/a'}/min ${sku.expectedSource} baseline = ${multDisplay}).${mismatchNote}`,
      recommendation: 'Verify provider account runner-tier settings (for example Standard vs Premium toggle), confirm whether the surcharge is intentional, and update runner configuration or .gstack/ci-audit.json rates.',
      savings_usd: sku.extraUsd > 0 ? sku.extraUsd : undefined,
    });
  }

  return {
    summary: {
      id: 'CI-01',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: `Checked ${billing.skuSummaries.length} billed SKU(s) across ${billing.periodStart}..${billing.periodEnd}. ${LATENCY_NOTE}`,
    },
    findings,
  };
}
