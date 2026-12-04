import type { HistoryPullRequest, HistoryRun } from '../../github-actions-history';
import type { JobAttemptMetric } from '../github';
import type { CheckSummary, Finding, ResolvedThresholds } from '../types';
import type { SavingsAttributor } from './attribution';
import type { ParsedWorkflow } from '../yaml';
import { buildWorkflowReuseHints, classifyReuseRunAttempt } from './ci03-runtime-cache';

const MIN_MERGED_PRS = 5;

function matchRunToPr(run: HistoryRun, prs: HistoryPullRequest[], byNumber: Map<number, HistoryPullRequest>, byMergeSha: Map<string, HistoryPullRequest>): HistoryPullRequest | null {
  for (const num of run.pull_requests) {
    const hit = byNumber.get(num);
    if (hit) return hit;
  }
  if (run.head_sha && byMergeSha.has(run.head_sha)) {
    return byMergeSha.get(run.head_sha)!;
  }
  const runCreatedMs = Date.parse(run.created_at);
  if (run.head_branch && Number.isFinite(runCreatedMs)) {
    for (const pr of prs) {
      if (pr.head_ref !== run.head_branch) continue;
      if (run.head_repository_full_name && pr.head_repo_full_name && run.head_repository_full_name.toLowerCase() !== pr.head_repo_full_name.toLowerCase()) {
        continue;
      }
      const mergedMs = Date.parse(pr.merged_at);
      if (Number.isFinite(mergedMs) && runCreatedMs <= mergedMs + 10 * 60_000 && runCreatedMs >= mergedMs - 14 * 86_400_000) {
        return pr;
      }
    }
  }
  return null;
}

/** CI-02 (runtime): redundant same-workflow full CI dispatches per merged PR (>1.5x, floor >=5 merged PRs). */
export function runCi02RedundantPrRuns(
  repo: string,
  runs: HistoryRun[],
  mergedPrs: HistoryPullRequest[],
  jobMetrics: JobAttemptMetric[],
  thresholds: ResolvedThresholds,
  reuseJobs: string[],
  attributor?: SavingsAttributor,
  workflows?: ParsedWorkflow[],
): { summary: CheckSummary; findings: Finding[] } {
  if (mergedPrs.length < MIN_MERGED_PRS) {
    return {
      summary: {
        id: 'CI-02',
        status: 'not_applicable',
        findings_count: 0,
        note: `Need >= ${MIN_MERGED_PRS} merged PRs in window (observed ${mergedPrs.length}).`,
      },
      findings: [],
    };
  }

  const reuseSet = new Set(reuseJobs.map((s) => s.toLowerCase()));
  const metricsByRun = new Map<number, JobAttemptMetric[]>();
  const byAttempt = new Map<string, JobAttemptMetric[]>();
  for (const m of jobMetrics) {
    const arr = metricsByRun.get(m.runId) ?? [];
    arr.push(m);
    metricsByRun.set(m.runId, arr);
    const ak = `${m.runId}:${m.runAttempt}`;
    const att = byAttempt.get(ak) ?? [];
    att.push(m);
    byAttempt.set(ak, att);
  }
  const hintsByWf = buildWorkflowReuseHints(workflows, reuseSet);
  const reusedRunIds = new Set<number>();
  for (const jobs of byAttempt.values()) {
    if (classifyReuseRunAttempt(jobs, reuseSet, hintsByWf.get(jobs[0]!.workflowPath)) === 'hit') {
      reusedRunIds.add(jobs[0]!.runId);
    }
  }

  const byNumber = new Map<number, HistoryPullRequest>(mergedPrs.map((p) => [p.number, p]));
  const byMergeSha = new Map<string, HistoryPullRequest>();
  for (const p of mergedPrs) {
    if (p.merge_commit_sha) byMergeSha.set(p.merge_commit_sha, p);
  }

  const wfPrRuns = new Map<string, Map<number, HistoryRun[]>>();
  for (const run of runs) {
    if (reusedRunIds.has(run.id)) continue;
    const pr = matchRunToPr(run, mergedPrs, byNumber, byMergeSha);
    if (!pr) continue;
    const byPr = wfPrRuns.get(run.workflow_path) ?? new Map<number, HistoryRun[]>();
    const list = byPr.get(pr.number) ?? [];
    list.push(run);
    byPr.set(pr.number, list);
    wfPrRuns.set(run.workflow_path, byPr);
  }

  const findings: Finding[] = [];
  for (const [wfPath, byPr] of [...wfPrRuns.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (byPr.size < MIN_MERGED_PRS) continue;
    let totalDispatches = 0;
    let redundantRunsCount = 0;
    let redundantUsd = 0;
    let redundantMin = 0;
    const redundantMetrics: JobAttemptMetric[] = [];

    for (const prRuns of byPr.values()) {
      const sorted = [...prRuns].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
      totalDispatches += sorted.length;
      if (sorted.length > 1) {
        const extra = sorted.slice(0, sorted.length - 1);
        redundantRunsCount += extra.length;
        for (const ex of extra) {
          for (const m of metricsByRun.get(ex.id) ?? []) {
            redundantUsd += m.estimatedUsd * m.weight;
            redundantMin += m.minutes * m.weight;
            redundantMetrics.push(m);
          }
        }
      }
    }

    const ratio = totalDispatches / byPr.size;
    if (ratio <= thresholds.redundant_pr_dispatch_max) continue;
    for (const m of redundantMetrics) attributor?.claimJob(m, 'CI-02');

    const severity = ratio > 2.0 ? 'high' : 'medium';
    findings.push({
      id: 'CI-02',
      fingerprint: `CI-02:${repo}:${wfPath}:redundant-pr-runs`,
      severity,
      status: 'open',
      category: 'redundant-dispatch',
      title: `Workflow "${wfPath}" averages ${ratio.toFixed(2)}x full dispatches per merged PR`,
      file: wfPath,
      key_path: `workflow:${wfPath}`,
      evidence: `${totalDispatches} full runs across ${byPr.size} merged PRs (${ratio.toFixed(2)}x > ${thresholds.redundant_pr_dispatch_max}x; ${redundantRunsCount} redundant dispatch(es), ~${redundantMin.toFixed(1)} min / $${redundantUsd.toFixed(2)}). Same-workflow duplicates only.`,
      recommendation: 'Enable PR concurrency cancellation, avoid duplicate push+pull_request triggers on feature branches, or reuse verified PR tree results on post-merge pushes.',
      savings_usd: redundantUsd > 0 ? Number(redundantUsd.toFixed(2)) : undefined,
      savings_minutes: redundantMin > 0 ? Number(redundantMin.toFixed(2)) : undefined,
    });
  }

  return {
    summary: {
      id: 'CI-02',
      status: findings.length > 0 ? 'findings' : 'pass',
      findings_count: findings.length,
      note: `Evaluated ${mergedPrs.length} merged PR(s) across ${wfPrRuns.size} workflow(s).`,
    },
    findings,
  };
}
