import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding } from '../types';
import type { StaticCheckContext } from './ci01-premium-labels';

/**
 * CI-05 (static): inventory of paid-runner jobs that may be candidates for
 * free standard GitHub-hosted runners on public repositories. Explicitly
 * labeled candidate — never claims verified migration without runtime
 * repository visibility and account-wide concurrency checks.
 */
export function runCi05Static(ctx: StaticCheckContext): { summary: CheckSummary; findings: Finding[] } {
  if (ctx.repoVisibility === 'private') {
    return {
      summary: {
        id: 'CI-05',
        status: 'not_applicable',
        findings_count: 0,
        note: 'Private repositories do not get unlimited free standard GitHub-hosted runners.',
      },
      findings: [],
    };
  }

  const findings: Finding[] = [];
  for (const wf of ctx.workflows) {
    for (const job of Object.values(wf.jobs)) {
      if (job.uses && job.runsOn.kind === 'unknown') continue;
      for (const label of job.runsOn.labels) {
        const cls = classifyRunnerLabel(label, ctx.customRates);
        if (!cls.isPaidOnPublic) continue;
        const smallEnough = cls.vcpus !== null && cls.vcpus <= 8;
        const visNote = ctx.repoVisibility === 'public'
          ? 'Repository is configured as public'
          : 'Repository visibility is unknown offline';
        findings.push({
          id: 'CI-05',
          fingerprint: `CI-05:${wf.file}:jobs.${job.id}:${label}`,
          severity: smallEnough ? 'medium' : 'low',
          status: 'candidate',
          category: 'free-runner-candidate',
          title: `Paid runner candidate "${label}" in job "${job.id}" (static candidate only)`,
          file: wf.file,
          key_path: `jobs.${job.id}.runs-on`,
          line: job.runsOnLine ?? job.line,
          evidence: `Candidate only (static): job "${job.id}" uses paid runner "${label}"${cls.vcpus ? ` (${cls.vcpus} vCPU)` : ''}. ${visNote}.`,
          recommendation: 'Confirm the repository is public and combined account-wide standard runner concurrency fits your plan limit before migrating to standard ubuntu-24.04 (GitHub larger runners stay paid even on public repos).',
        });
      }
    }
  }

  return {
    summary: {
      id: 'CI-05',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: findings.length > 0
        ? 'Static findings are candidates only; runtime visibility and account-wide concurrency verification is required before migrating.'
        : 'All static runner labels already use standard GitHub-hosted SKUs.',
    },
    findings,
  };
}
