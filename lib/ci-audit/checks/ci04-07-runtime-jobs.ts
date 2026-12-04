import type { HistoryRun } from '../../github-actions-history';
import type { CollectedRepoRuntime, JobAttemptMetric } from '../github';
import { classifyRunnerLabel } from '../pricing';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';
import type { SavingsAttributor } from './attribution';
import { detectSoakInStep } from './ci04-soak-paid-runner';

const MIN_CI07_RUNS = 5;
const MIN_CI07_MINUTES = 30;

function jobMatchesWorkflowJob(metric: JobAttemptMetric, jobId: string, jobName?: string): boolean {
  const mName = metric.jobName.toLowerCase();
  const idLow = jobId.toLowerCase();
  if (mName === idLow || mName.startsWith(`${idLow} (`)) return true;
  if (jobName) {
    const nameLow = jobName.toLowerCase();
    if (mName === nameLow || mName.startsWith(`${nameLow} (`)) return true;
  }
  return false;
}

/** CI-04 (runtime): resolve runtime-dynamic runs-on via job.labels and quantify soak/poll cost on paid >=8 vCPU runners. */
export function runCi04Runtime(
  collected: CollectedRepoRuntime,
  thresholds: ResolvedThresholds,
  customRates: Record<string, number> | undefined,
  attributor: SavingsAttributor,
): { summary: CheckSummary; findings: Finding[]; resolvedDynamicFingerprints: Set<string> } {
  const findings: Finding[] = [];
  const resolvedDynamicFingerprints = new Set<string>();
  let unresolvedDynamic = 0;

  for (const wf of collected.sources.workflows) {
    for (const job of Object.values(wf.jobs)) {
      const soakHits = job.steps
        .map((step) => ({ step, reason: detectSoakInStep(step, thresholds.soak_seconds_min) }))
        .filter((h): h is { step: typeof job.steps[number]; reason: string } => h.reason !== null);

      const matchingMetrics = collected.jobMetrics.filter(
        (m) => m.workflowPath === wf.file && jobMatchesWorkflowJob(m, job.id, job.name),
      );

      if (job.runsOn.unresolved) {
        const dynFp = `CI-04:${wf.file}:jobs.${job.id}:dynamic-runner`;
        if (matchingMetrics.length === 0) {
          unresolvedDynamic++;
          continue;
        }
        resolvedDynamicFingerprints.add(dynFp);
        if (soakHits.length === 0) continue;

        const paidBigMetrics = matchingMetrics.filter((m) => {
          const labels = m.labels.length > 0 ? m.labels : [m.primaryLabel];
          return labels.some((l) => {
            const cls = classifyRunnerLabel(l, customRates);
            return cls.isPaidOnPublic && (cls.vcpus ?? 0) >= thresholds.soak_vcpu_min;
          });
        });
        if (paidBigMetrics.length === 0) continue;

        let mins = 0;
        let usd = 0;
        const resolvedLabels = new Set<string>();
        for (const m of paidBigMetrics) {
          mins += m.minutes * m.weight;
          usd += m.estimatedUsd * m.weight;
          for (const l of m.labels) resolvedLabels.add(l);
          attributor.claimJob(m, 'CI-04');
        }
        findings.push({
          id: 'CI-04',
          fingerprint: `CI-04:${collected.repo}:${wf.file}:jobs.${job.id}:${soakHits[0]!.step.stableId}:runtime`,
          severity: 'high',
          status: 'open',
          category: 'runner-idle',
          title: `Dynamic runner in job "${job.id}" resolved to paid >= ${thresholds.soak_vcpu_min} vCPU during soak/poll`,
          file: wf.file,
          key_path: `jobs.${job.id}.runs-on`,
          line: job.runsOnLine ?? job.line,
          evidence: `Runtime job.labels resolved to [${[...resolvedLabels].join(', ')}] across ${paidBigMetrics.length} sampled job(s) (~${mins.toFixed(1)} min / $${usd.toFixed(2)}) executing ${soakHits[0]!.reason}.`,
          recommendation: 'Route wait/soak/poll steps onto a small or free standard runner instead of a paid >=8 vCPU runner.',
          savings_usd: Number(usd.toFixed(2)),
          savings_minutes: Number(mins.toFixed(2)),
        });
      } else if (soakHits.length > 0) {
        for (const m of matchingMetrics) {
          if (m.isPaidOnRepo && (m.vcpus ?? 0) >= thresholds.soak_vcpu_min) {
            attributor.claimJob(m, 'CI-04');
          }
        }
      }
    }
  }

  return {
    summary: {
      id: 'CI-04',
      status: findings.length > 0 ? 'findings' : unresolvedDynamic > 0 ? 'unverified_dynamic' : 'pass',
      findings_count: findings.length,
      note: unresolvedDynamic > 0 ? `${unresolvedDynamic} dynamic job(s) had zero sampled runs in window.` : undefined,
    },
    findings,
    resolvedDynamicFingerprints,
  };
}

/** CI-05 (runtime): verified free-standard-runner eligibility using runtime visibility + account-wide concurrency set. */
export interface OwnerConcurrencyHeadroom {
  owner: string;
  combinedPeak: number;
  repoCount: number;
}

export function runCi05Runtime(
  collected: CollectedRepoRuntime,
  thresholds: ResolvedThresholds,
  attributor: SavingsAttributor,
  ownerHeadroom?: OwnerConcurrencyHeadroom,
): { summary: CheckSummary; findings: Finding[] } {
  if (collected.visibility === 'private') {
    return {
      summary: {
        id: 'CI-05',
        status: 'not_applicable',
        findings_count: 0,
        note: 'Private repository: standard GitHub-hosted runners (ubuntu-latest/ubuntu-24.04) are billed/metered, not free.',
      },
      findings: [],
    };
  }
  if (collected.visibility !== 'public') {
    return {
      summary: {
        id: 'CI-05',
        status: 'unverified',
        findings_count: 0,
        note: 'Repository visibility could not be confirmed as public; free standard runner eligibility is unverified.',
      },
      findings: [],
    };
  }
  if (!collected.passAComplete) {
    return {
      summary: {
        id: 'CI-05',
        status: 'unverified',
        findings_count: 0,
        note: 'Pass-A burst runs were truncated before completion; free-standard concurrency headroom is unverified.',
      },
      findings: [],
    };
  }

  const byWf = new Map<string, { usd: number; mins: number; metrics: JobAttemptMetric[]; labels: Set<string> }>();
  for (const m of collected.jobMetrics) {
    if (!m.isPaidOnRepo) continue;
    // Only standard-sized workloads (<= 8 vCPU) are eligible for free standard GitHub-hosted SKUs; larger runners stay paid on public repos
    if (m.vcpus !== null && m.vcpus > 8) continue;
    const slot = byWf.get(m.workflowPath) ?? { usd: 0, mins: 0, metrics: [], labels: new Set<string>() };
    slot.usd += m.estimatedUsd * m.weight;
    slot.mins += m.minutes * m.weight;
    slot.metrics.push(m);
    slot.labels.add(m.primaryLabel);
    byWf.set(m.workflowPath, slot);
  }

  const candidates = [...byWf.entries()].sort((a, b) => b[1].usd - a[1].usd || a[0].localeCompare(b[0]));
  const limit = thresholds.github_standard_concurrency_limit;
  const headroom = ownerHeadroom ?? { owner: collected.repo.split('/')[0] ?? collected.repo, combinedPeak: collected.peakStandardConcurrency, repoCount: 1 };
  const scopeNote = headroom.repoCount > 1 ? `owner "${headroom.owner}" (${headroom.repoCount} audited repos)` : 'single-repo scope (pass all org repos for account-wide headroom)';
  const covLabel = collected.peakConcurrencyCoverage;
  const findings: Finding[] = [];

  for (const [wfPath, slot] of candidates) {
    if (slot.mins < 5 && slot.usd < 0.05) continue;
    const wfPeak = Math.max(1, collected.peakConcurrencyByWorkflow.get(wfPath) ?? 1);
    if (headroom.combinedPeak + wfPeak > limit) continue;
    const priorPeak = headroom.combinedPeak;
    headroom.combinedPeak += wfPeak;
    for (const m of slot.metrics) attributor.claimJob(m, 'CI-05');
    findings.push({
      id: 'CI-05',
      fingerprint: `CI-05:${collected.repo}:${wfPath}:free-standard-eligible`,
      severity: slot.usd >= 20 ? 'high' : 'medium',
      status: 'open',
      category: 'free-runner-migration',
      title: `Public workflow "${wfPath}" is eligible for free standard GitHub runners (~$${slot.usd.toFixed(2)}/window)`,
      file: wfPath,
      key_path: `workflow:${wfPath}`,
      evidence: `Public repo confirmed. Paid runner(s) [${[...slot.labels].join(', ')}] ran ${slot.mins.toFixed(1)} min ($${slot.usd.toFixed(2)}); workflow peak ${wfPeak} + observed standard peak ${priorPeak} = ${headroom.combinedPeak}/${limit} (${covLabel}; ${scopeNote}).`,
      recommendation: 'Migrate these low-concurrency jobs to free standard GitHub-hosted runners (ubuntu-24.04). Note: GitHub larger runners stay paid even on public repos.',
      savings_usd: Number(slot.usd.toFixed(2)),
      savings_minutes: Number(slot.mins.toFixed(2)),
    });
  }

  return {
    summary: {
      id: 'CI-05',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: `Public repo verified; observed standard peak concurrency ${headroom.combinedPeak}/${limit} (${covLabel}; ${scopeNote}).`,
    },
    findings,
  };
}

/** CI-06 (runtime): detect active uncancelled overlapping PR runs on the same workflow and branch/PR. */
export function runCi06Runtime(
  collected: CollectedRepoRuntime,
  attributor: SavingsAttributor,
): { summary: CheckSummary; findings: Finding[] } {
  const prRunsByScope = new Map<string, HistoryRun[]>();
  for (const r of collected.runs) {
    if (r.event !== 'pull_request' && r.event !== 'pull_request_target') continue;
    const prKey = r.pull_requests[0] !== undefined ? `pr:${r.pull_requests[0]}` : `br:${r.head_branch}`;
    if (!prKey || prKey === 'br:') continue;
    const key = `${r.workflow_path}::${prKey}`;
    const arr = prRunsByScope.get(key) ?? [];
    arr.push(r);
    prRunsByScope.set(key, arr);
  }

  const metricsByRun = new Map<number, JobAttemptMetric[]>();
  for (const m of collected.jobMetrics) {
    const arr = metricsByRun.get(m.runId) ?? [];
    arr.push(m);
    metricsByRun.set(m.runId, arr);
  }

  const overlapByWf = new Map<string, { count: number; mins: number; usd: number }>();
  for (const [scopeKey, list] of prRunsByScope.entries()) {
    if (list.length < 2) continue;
    const wfPath = scopeKey.split('::')[0]!;
    const sorted = [...list].sort((a, b) => Date.parse(a.run_started_at || a.created_at) - Date.parse(b.run_started_at || b.created_at));
    for (let i = 0; i < sorted.length - 1; i++) {
      const earlier = sorted[i]!;
      const later = sorted[i + 1]!;
      if (earlier.conclusion === 'cancelled') continue;
      const eStart = Date.parse(earlier.run_started_at || earlier.created_at);
      const eEnd = Date.parse(earlier.updated_at || earlier.created_at);
      const lStart = Date.parse(later.run_started_at || later.created_at);
      if (Number.isFinite(eStart) && Number.isFinite(eEnd) && Number.isFinite(lStart) && lStart > eStart && eEnd > lStart + 30_000) {
        const earlierMetrics = metricsByRun.get(earlier.id) ?? [];
        let runAvoidMins = 0;
        let runAvoidUsd = 0;
        const claims: Array<{ m: JobAttemptMetric; share: number }> = [];
        for (const m of earlierMetrics) {
          let share = 1;
          if (m.startedAtMs !== null && m.completedAtMs !== null && m.completedAtMs > m.startedAtMs) {
            if (m.completedAtMs <= lStart) continue;
            share = (m.completedAtMs - Math.max(m.startedAtMs, lStart)) / (m.completedAtMs - m.startedAtMs);
          }
          runAvoidMins += m.minutes * m.weight * share;
          runAvoidUsd += m.estimatedUsd * m.weight * share;
          claims.push({ m, share });
        }
        if (earlierMetrics.length > 0 && claims.length === 0) continue;
        const slot = overlapByWf.get(wfPath) ?? { count: 0, mins: 0, usd: 0 };
        slot.count++;
        slot.mins += runAvoidMins;
        slot.usd += runAvoidUsd;
        for (const c of claims) attributor.claimJob(c.m, 'CI-06', c.share);
        overlapByWf.set(wfPath, slot);
      }
    }
  }

  const findings: Finding[] = [];
  for (const [wfPath, slot] of [...overlapByWf.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    findings.push({
      id: 'CI-06',
      fingerprint: `CI-06:${collected.repo}:${wfPath}:runtime-overlap`,
      severity: slot.count >= 3 || slot.usd >= 5 ? 'high' : 'medium',
      status: 'open',
      category: 'concurrency',
      title: `Observed ${slot.count} uncancelled overlapping PR run(s) in "${wfPath}"`,
      file: wfPath,
      key_path: `workflow:${wfPath}:concurrency`,
      evidence: `${slot.count} superseded PR run(s) kept executing past newer pushes (~${slot.mins.toFixed(1)} min / $${slot.usd.toFixed(2)}).`,
      recommendation: 'Add PR-scoped concurrency with cancel-in-progress: true (or dynamic PR event check on push+PR workflows).',
      savings_usd: slot.usd > 0 ? Number(slot.usd.toFixed(2)) : undefined,
      savings_minutes: slot.mins > 0 ? Number(slot.mins.toFixed(2)) : undefined,
    });
  }

  return {
    summary: {
      id: 'CI-06',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
    },
    findings,
  };
}

/** CI-07 (runtime): >15% failed or cancelled runner-minute waste per workflow (floor >=5 runs, >=30 min), deduplicated per job_attempt_id. */
export function runCi07FailedWaste(
  collected: CollectedRepoRuntime,
  thresholds: ResolvedThresholds,
  attributor: SavingsAttributor,
): { summary: CheckSummary; findings: Finding[] } {
  const byWf = new Map<string, { runs: number; totalMin: number; failMin: number; cancelMin: number; avoidableMin: number; avoidableUsd: number; avoidableMetrics: JobAttemptMetric[] }>();
  const runsByWf = new Map<string, number>();
  for (const r of collected.runs) runsByWf.set(r.workflow_path, (runsByWf.get(r.workflow_path) ?? 0) + 1);

  for (const m of collected.jobMetrics) {
    const slot = byWf.get(m.workflowPath) ?? { runs: runsByWf.get(m.workflowPath) ?? 0, totalMin: 0, failMin: 0, cancelMin: 0, avoidableMin: 0, avoidableUsd: 0, avoidableMetrics: [] };
    const wMin = m.minutes * m.weight;
    const wUsd = m.estimatedUsd * m.weight;
    slot.totalMin += wMin;
    if (m.conclusion === 'cancelled') {
      slot.cancelMin += wMin;
    } else if (m.conclusion === 'failure' || m.conclusion === 'timed_out') {
      slot.failMin += wMin;
    }
    if (m.isAvoidableRepeatOrCancel) {
      slot.avoidableMin += wMin;
      slot.avoidableUsd += wUsd;
      slot.avoidableMetrics.push(m);
    }
    byWf.set(m.workflowPath, slot);
  }

  const findings: Finding[] = [];
  for (const [wfPath, slot] of [...byWf.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (slot.runs < MIN_CI07_RUNS || slot.totalMin < MIN_CI07_MINUTES) continue;
    const combinedMin = slot.failMin + slot.cancelMin;
    const wastePct = (combinedMin / slot.totalMin) * 100;
    if (wastePct <= thresholds.failed_waste_max_pct) continue;

    for (const m of slot.avoidableMetrics) attributor.claimJob(m, 'CI-07');
    findings.push({
      id: 'CI-07',
      fingerprint: `CI-07:${collected.repo}:${wfPath}:failed-cancel-waste`,
      severity: wastePct >= 30 ? 'high' : 'medium',
      status: 'open',
      category: 'failed-waste',
      title: `${wastePct.toFixed(1)}% of runner-minutes failed or cancelled in "${wfPath}"`,
      file: wfPath,
      key_path: `workflow:${wfPath}:waste`,
      evidence: `${combinedMin.toFixed(1)} of ${slot.totalMin.toFixed(1)} min across ${slot.runs} runs (${wastePct.toFixed(1)}% > ${thresholds.failed_waste_max_pct}%): observed failed execution ${slot.failMin.toFixed(1)} min (includes bug-catching red PRs) + cancelled ${slot.cancelMin.toFixed(1)} min; avoidable cancelled/repeat waste ${slot.avoidableMin.toFixed(1)} min ($${slot.avoidableUsd.toFixed(2)}).`,
      recommendation: 'Enable fail-fast/concurrency cancellation for superseded runs, fix top flaky tests before retrying whole matrices, and split fast lint checks ahead of slow shards.',
      savings_usd: slot.avoidableUsd > 0 ? Number(slot.avoidableUsd.toFixed(2)) : undefined,
      savings_minutes: slot.avoidableMin > 0 ? Number(slot.avoidableMin.toFixed(2)) : undefined,
    });
  }

  return {
    summary: {
      id: 'CI-07',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: `Evaluated workflows with >= ${MIN_CI07_RUNS} runs and >= ${MIN_CI07_MINUTES} min (Pass B unbiased sample).`,
    },
    findings,
  };
}
