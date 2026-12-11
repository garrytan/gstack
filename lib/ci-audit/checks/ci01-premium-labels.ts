import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';
import type { ParsedWorkflow } from '../yaml';

export interface StaticCheckContext {
  repoRoot: string;
  workflows: ParsedWorkflow[];
  scriptFiles: Array<{ relPath: string; content: string }>;
  repoVisibility: 'public' | 'private' | 'unknown';
  customRates?: Record<string, number>;
  thresholds: ResolvedThresholds;
  todayIsoDate: string;
  billingAlertVerifiedAt?: string;
}

/** CI-01 (static): explicit premium runner labels or >=32 vCPU runner labels in workflow YAML. */
export function runCi01Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (job.uses && job.runsOn.kind === 'unknown') continue;
      for (const label of job.runsOn.labels) {
        const cls = classifyRunnerLabel(label, ctx.customRates);
        if (cls.isPremium) {
          const severity = (cls.vcpus ?? 0) >= 16 ? 'critical' : 'high';
          findings.push({
            id: 'CI-01',
            fingerprint: `CI-01:${wf.file}:jobs.${job.id}:${label}`,
            severity,
            status: 'open',
            category: 'runner-pricing',
            title: `Explicit premium runner label "${label}" in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.runs-on`,
            line: job.runsOnLine ?? job.line,
            evidence: `Job "${job.id}" explicitly requests premium runner "${label}"${cls.ratePerMinUsd ? ` ($${cls.ratePerMinUsd}/min list)` : ''}.`,
            recommendation: 'Switch to a standard-tier runner unless single-core latency requires premium hardware, and verify the billed tier matches your budget.',
          });
        } else if (cls.vcpus !== null && cls.vcpus >= ctx.thresholds.premium_vcpu_min) {
          findings.push({
            id: 'CI-01',
            fingerprint: `CI-01:${wf.file}:jobs.${job.id}:${label}`,
            severity: 'high',
            status: 'open',
            category: 'runner-pricing',
            title: `Oversized >= ${ctx.thresholds.premium_vcpu_min} vCPU runner "${label}" in job "${job.id}"`,
            file: wf.file,
            key_path: `jobs.${job.id}.runs-on`,
            line: job.runsOnLine ?? job.line,
            evidence: `Job "${job.id}" requests "${label}" (${cls.vcpus} vCPUs${cls.ratePerMinUsd ? `, $${cls.ratePerMinUsd}/min list` : ''}).`,
            recommendation: 'Right-size to a smaller runner or shard across smaller runners unless sustained multi-core saturation justifies this SKU.',
          });
        }
      }
    }
  }

  return {
    summary: {
      id: 'CI-01',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: 'Static check covers explicit premium and >=32 vCPU labels; billing CSV reconciliation requires live billing data.',
    },
    findings,
  };
}
