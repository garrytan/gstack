import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';
import { isPaidOrNonStandardRunnerJob } from './pr-scope';

function describeInvalidTimeout(raw: number | string | undefined): string | null {
  if (raw === undefined) return 'omits timeout-minutes (defaults to 360 minutes / 6 hours)';
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return `sets non-positive timeout-minutes (${raw})`;
    }
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) return 'sets an empty timeout-minutes value';
  if (trimmed.includes('${{')) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return `sets invalid/non-positive timeout-minutes ("${trimmed}")`;
  }
  return null;
}

/**
 * CI-11 (static): non-reusable jobs missing or misconfiguring timeout-minutes.
 * Decision B1: high on paid/non-standard runners (>=8 vCPU or paid SKU), medium on standard free runners.
 */
export function runCi11Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  const findings: Finding[] = [];
  let checkedJobs = 0;

  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (job.uses) continue;
      checkedJobs++;

      const problem = describeInvalidTimeout(job.timeoutMinutes);
      if (!problem) continue;

      const paidOrLarge = isPaidOrNonStandardRunnerJob(job, ctx.customRates);
      const severity = paidOrLarge ? 'high' : 'medium';
      const runnerDesc = job.runsOn.labels.length > 0
        ? job.runsOn.labels.join(', ')
        : (job.runsOn.raw || 'unknown');

      findings.push({
        id: 'CI-11',
        fingerprint: `CI-11:${wf.file}:jobs.${job.id}:missing-timeout`,
        severity,
        status: 'open',
        category: 'job-timeout',
        title: `Job "${job.id}" missing valid timeout-minutes${paidOrLarge ? ' on paid/non-standard runner' : ''}`,
        file: wf.file,
        key_path: `jobs.${job.id}.timeout-minutes`,
        line: job.line,
        evidence: `Job "${job.id}" (runs-on: ${runnerDesc}) ${problem}.`,
        recommendation: 'Set an explicit timeout-minutes (for example 10-30 minutes, scaled to 2x-3x p95 job duration) so hung tests or network stalls fail fast instead of burning up to 6 hours.',
      });
    }
  }

  return {
    summary: {
      id: 'CI-11',
      status: checkedJobs === 0 ? 'not_applicable' : findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: checkedJobs === 0 ? 'No non-reusable workflow jobs found.' : undefined,
    },
    findings,
  };
}
