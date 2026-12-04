import * as path from 'node:path';
import {
  GitHubActionsHistoryClient,
  collectJobsForRuns,
  collectWorkflowRunsBisected,
  isDeadlineTruncated,
  type HistoryCacheEntry,
  type HistoryDiskCache,
  type HistoryJob,
  type HistoryPullRequest,
  type HistoryRun,
  type HistoryWorkflow,
} from '../github-actions-history';
import { spawnSync } from '../spawn-sync';
import { OFFLINE_GIT_FLAGS, offlineGitEnv } from './config';
import { classifyRunnerLabel } from './pricing';
import { discoverWorktreeSources, type DiscoveredSources } from './sources';
import type { RepoVisibility, UncoveredRangeSummary } from './types';
import { parseWorkflowYaml, type ParsedWorkflow } from './yaml';

export interface JobAttemptMetric {
  jobAttemptId: string;
  repo: string;
  runId: number;
  runAttempt: number;
  jobId: number;
  workflowPath: string;
  workflowName: string;
  jobName: string;
  event: string;
  headSha: string;
  headBranch: string;
  conclusion: string | null;
  labels: string[];
  primaryLabel: string;
  isStandardFreeOnPublic: boolean;
  isPaidOnRepo: boolean;
  vcpus: number | null;
  ratePerMinUsd: number;
  minutes: number;
  estimatedUsd: number;
  weight: number;
  startedAtMs: number | null;
  completedAtMs: number | null;
  isAvoidableRepeatOrCancel: boolean;
}

export interface WorkflowRuntimeSummary {
  workflowPath: string;
  workflowName: string;
  totalRuns: number;
  sampledRuns: number;
  totalMinutes: number;
  estimatedUsd: number;
  observedFailedMinutes: number;
  avoidableWasteMinutes: number;
  peakConcurrency: number;
  peakStandardConcurrency: number;
}

export interface CollectedRepoRuntime {
  repo: string;
  visibility: RepoVisibility;
  localCheckout: boolean;
  sources: DiscoveredSources;
  workflows: HistoryWorkflow[];
  runs: HistoryRun[];
  jobsByRunAttempt: Map<string, HistoryJob[]>;
  passBRunWeights: Map<number, number>;
  jobMetrics: JobAttemptMetric[];
  workflowSummaries: WorkflowRuntimeSummary[];
  mergedPrs: HistoryPullRequest[];
  caches: HistoryCacheEntry[];
  totalMinutes: number;
  estimatedUsd: number;
  ci95HalfWidthMinutes: number;
  sampleInsufficient: boolean;
  passAComplete: boolean;
  observedFailedMinutes: number;
  avoidableWasteMinutes: number;
  peakStandardConcurrency: number;
  standardIntervals: Array<{ start: number; end: number }>;
  peakConcurrencyByWorkflow: Map<string, number>;
  peakConcurrencyCoverage: 'exact' | 'lower_bound';
  coverage: 'exact' | 'lower_bound';
  truncated: boolean;
  uncoveredRanges: UncoveredRangeSummary[];
  truncationFlags: string[];
  listCallsUsed: number;
  jobCallsUsed: number;
}

export function inferLocalOriginRepo(repoRoot: string): string | null {
  const res = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', path.resolve(repoRoot), 'remote', 'get-url', 'origin'],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 10_000 },
  );
  if (res.status !== 0) return null;
  const url = (res.stdout ?? '').trim();
  const m = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
  return m ? m[1]! : null;
}

export function jobDurationMinutes(job: HistoryJob): number {
  if (!job.started_at || !job.completed_at) return 0;
  const s = Date.parse(job.started_at);
  const e = Date.parse(job.completed_at);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 0;
  // GitHub bills whole minutes per job (minimum 1 minute for executed jobs), using exact fractional seconds for fair estimates when >= 1s
  return Math.max(1 / 60, (e - s) / 60_000);
}

export function computeSweepPeak(intervals: Array<{ start: number; end: number }>): number {
  const events: Array<{ t: number; delta: number }> = [];
  for (const iv of intervals) {
    if (!Number.isFinite(iv.start) || !Number.isFinite(iv.end) || iv.end <= iv.start) continue;
    events.push({ t: iv.start, delta: 1 }, { t: iv.end, delta: -1 });
  }
  // End events (-1) before start events (+1) at identical millisecond so touching jobs do not double-count
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) peak = cur;
  }
  return peak;
}

function selectPassABurstRuns(runs: HistoryRun[], maxRuns: number): Set<number> {
  if (runs.length <= maxRuns) return new Set(runs.map((r) => r.id));
  // Score each run by how many other runs overlap its execution interval, pick highest-overlap burst window
  const spans = runs.map((r) => {
    const s = Date.parse(r.run_started_at || r.created_at);
    const e = Math.max(s + 60_000, Date.parse(r.updated_at || r.created_at));
    return { id: r.id, s, e };
  }).filter((x) => Number.isFinite(x.s) && Number.isFinite(x.e));

  const events: Array<{ t: number; delta: number; id: number }> = [];
  for (const sp of spans) {
    events.push({ t: sp.s, delta: 1, id: sp.id }, { t: sp.e, delta: -1, id: sp.id });
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);
  let peakT = spans[0]?.s ?? 0;
  let cur = 0;
  let peak = 0;
  for (const ev of events) {
    cur += ev.delta;
    if (cur > peak) { peak = cur; peakT = ev.t; }
  }
  // Rank runs by distance to peak burst timestamp (runs overlapping peakT first)
  const ranked = [...spans].sort((a, b) => {
    const aIn = a.s <= peakT && peakT <= a.e ? 0 : Math.min(Math.abs(a.s - peakT), Math.abs(a.e - peakT));
    const bIn = b.s <= peakT && peakT <= b.e ? 0 : Math.min(Math.abs(b.s - peakT), Math.abs(b.e - peakT));
    return aIn - bIn || a.id - b.id;
  });
  return new Set(ranked.slice(0, maxRuns).map((r) => r.id));
}

interface StratumSample {
  workflowPath: string;
  stratumSize: number;
  sampledRunIds: number[];
  weight: number;
}

function buildPassBStratifiedSample(runs: HistoryRun[], maxRuns: number): { strata: StratumSample[]; weights: Map<number, number> } {
  const byWf = new Map<string, HistoryRun[]>();
  for (const r of runs) {
    const list = byWf.get(r.workflow_path) ?? [];
    list.push(r);
    byWf.set(r.workflow_path, list);
  }
  const strata: StratumSample[] = [];
  const weights = new Map<number, number>();
  const totalRuns = runs.length;
  if (totalRuns === 0) return { strata, weights };

  const wfEntries = [...byWf.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const quotas = new Map<string, number>();
  for (const [wfPath, wfRuns] of wfEntries) {
    const q = totalRuns <= maxRuns
      ? wfRuns.length
      : Math.max(1, Math.min(wfRuns.length, Math.round((wfRuns.length / totalRuns) * maxRuns)));
    quotas.set(wfPath, q);
  }
  let qSum = [...quotas.values()].reduce((s, n) => s + n, 0);
  while (qSum > maxRuns) {
    const largest = wfEntries.filter(([p]) => (quotas.get(p) ?? 0) > 1).sort((a, b) => (quotas.get(b[0]) ?? 0) - (quotas.get(a[0]) ?? 0))[0];
    if (!largest) break;
    quotas.set(largest[0], quotas.get(largest[0])! - 1);
    qSum--;
  }

  for (const [wfPath, wfRuns] of wfEntries) {
    const sorted = [...wfRuns].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
    const wfQuota = quotas.get(wfPath) ?? 1;
    const numStrata = Math.max(1, Math.min(7, Math.floor(wfQuota / 2) || 1));
    for (let h = 0; h < numStrata; h++) {
      const lo = Math.floor((h * sorted.length) / numStrata);
      const hi = Math.floor(((h + 1) * sorted.length) / numStrata);
      const bucket = sorted.slice(lo, hi);
      if (bucket.length === 0) continue;
      const nH = totalRuns <= maxRuns
        ? bucket.length
        : Math.max(1, Math.min(bucket.length, Math.round((bucket.length / sorted.length) * wfQuota)));
      const picked: number[] = [];
      if (nH >= bucket.length) {
        for (const r of bucket) picked.push(r.id);
      } else {
        // Deterministic systematic sample within chronological stratum
        const step = bucket.length / nH;
        for (let k = 0; k < nH; k++) {
          const idx = Math.min(bucket.length - 1, Math.floor((k + 0.5) * step));
          picked.push(bucket[idx]!.id);
        }
      }
      const weight = bucket.length / picked.length;
      strata.push({ workflowPath: wfPath, stratumSize: bucket.length, sampledRunIds: picked, weight });
      for (const id of picked) weights.set(id, weight);
    }
  }
  return { strata, weights };
}

function interleavePassAAndB(
  strata: StratumSample[],
  passAIds: Set<number>,
  runById: Map<number, HistoryRun>,
): HistoryRun[] {
  const passBOrdered: HistoryRun[] = [];
  const seenB = new Set<number>();
  const maxLen = strata.reduce((m, s) => Math.max(m, s.sampledRunIds.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const st of strata) {
      const id = st.sampledRunIds[i];
      if (id === undefined || seenB.has(id)) continue;
      const run = runById.get(id);
      if (run) { seenB.add(id); passBOrdered.push(run); }
    }
  }
  const passAOnly: HistoryRun[] = [];
  for (const id of passAIds) {
    if (seenB.has(id)) continue;
    const run = runById.get(id);
    if (run) passAOnly.push(run);
  }
  // Interleave ~2 Pass-B runs per 1 Pass-A-only burst run (matching the 65%/35% split)
  // so truncation degrades both proportionally rather than starving peak concurrency.
  const combined: HistoryRun[] = [];
  let bi = 0;
  let ai = 0;
  while (bi < passBOrdered.length || ai < passAOnly.length) {
    if (bi < passBOrdered.length) combined.push(passBOrdered[bi++]!);
    if (bi < passBOrdered.length) combined.push(passBOrdered[bi++]!);
    if (ai < passAOnly.length) combined.push(passAOnly[ai++]!);
  }
  return combined;
}

function reweightStrataForFetchedRuns(
  strata: StratumSample[],
  fetchedRunIds: Set<number>,
  repo: string,
  startIso: string,
  endIso: string,
  stopReason: 'deadline' | 'job_call_cap',
): {
  effectiveStrata: StratumSample[];
  effectiveWeights: Map<number, number>;
  uncoveredStrata: UncoveredRangeSummary[];
  sampleInsufficient: boolean;
} {
  const effectiveStrata: StratumSample[] = [];
  const effectiveWeights = new Map<number, number>();
  const uncoveredStrata: UncoveredRangeSummary[] = [];
  let sampleInsufficient = false;
  for (const st of strata) {
    const fetched = st.sampledRunIds.filter((id) => fetchedRunIds.has(id));
    if (fetched.length === 0) {
      sampleInsufficient = true;
      uncoveredStrata.push({
        repo,
        workflow: st.workflowPath,
        start_iso: startIso,
        end_iso: endIso,
        reason: stopReason,
        reported_total_count: st.stratumSize,
        fetched_count: 0,
      });
      continue;
    }
    if (fetched.length < 2 && st.stratumSize > 1) sampleInsufficient = true;
    const weight = st.stratumSize / fetched.length;
    effectiveStrata.push({ workflowPath: st.workflowPath, stratumSize: st.stratumSize, sampledRunIds: fetched, weight });
    for (const id of fetched) effectiveWeights.set(id, weight);
  }
  return { effectiveStrata, effectiveWeights, uncoveredStrata, sampleInsufficient };
}

function computeStratifiedCi95HalfWidth(
  strata: StratumSample[],
  runMinutesById: Map<number, number>,
): number {
  let totalVar = 0;
  for (const st of strata) {
    const n = st.sampledRunIds.length;
    const N = st.stratumSize;
    if (n <= 1 || n >= N) continue;
    const vals = st.sampledRunIds.map((id) => runMinutesById.get(id) ?? 0);
    const mean = vals.reduce((a, b) => a + b, 0) / n;
    const s2 = vals.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1);
    // Finite-population-corrected Horvitz-Thompson stratum total variance: N^2 * (1 - n/N) * s^2 / n
    const fpc = 1 - n / N;
    totalVar += (N * N) * fpc * (s2 / n);
  }
  return Number((1.96 * Math.sqrt(Math.max(0, totalVar))).toFixed(2));
}

async function discoverRepoSources(
  client: GitHubActionsHistoryClient,
  repo: string,
  repoRoot: string,
  defaultBranch: string,
  localCheckout: boolean,
): Promise<DiscoveredSources> {
  if (localCheckout) return discoverWorktreeSources(repoRoot);
  const rawFiles = await client.fetchRemoteWorkflowRawFiles(repo, defaultBranch);
  const workflows: ParsedWorkflow[] = [];
  const workflowsFailed: Array<{ file: string; error: string }> = [];
  for (const f of rawFiles) {
    if (f.error || f.content === undefined) {
      workflowsFailed.push({ file: f.relPath, error: f.error ?? 'empty remote workflow' });
      continue;
    }
    try {
      workflows.push(parseWorkflowYaml(f.relPath, f.content));
    } catch (err) {
      workflowsFailed.push({ file: f.relPath, error: (err as Error).message });
    }
  }
  return {
    workflows,
    workflowsDiscovered: rawFiles.length,
    workflowsFailed,
    scriptFiles: [],
    skippedScripts: [],
  };
}

export interface CollectRepoRuntimeOptions {
  repo: string;
  repoRoot: string;
  startIso: string;
  endIso: string;
  client: GitHubActionsHistoryClient;
  cache?: HistoryDiskCache | null;
  customRates?: Record<string, number>;
  maxListCalls: number;
  maxJobCalls: number;
  deadlineMs: number;
  forceRemote?: boolean;
  nowMs?: () => number;
}

/** Collect unbiased runtime Actions telemetry for one repository (Pass A burst concurrency + Pass B stratified jobs). */
export async function collectRepoRuntimeData(opts: CollectRepoRuntimeOptions): Promise<CollectedRepoRuntime> {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const localOrigin = opts.forceRemote ? null : inferLocalOriginRepo(opts.repoRoot);
  const localCheckout = Boolean(localOrigin && localOrigin.toLowerCase() === opts.repo.toLowerCase());

  const emptySources: DiscoveredSources = { workflows: [], workflowsDiscovered: 0, workflowsFailed: [], scriptFiles: [], skippedScripts: [] };
  const deadlineEmpty = (): CollectedRepoRuntime => ({
    repo: opts.repo, visibility: 'unknown', localCheckout, sources: emptySources, workflows: [], runs: [],
    jobsByRunAttempt: new Map(), passBRunWeights: new Map(), jobMetrics: [], workflowSummaries: [], mergedPrs: [], caches: [],
    totalMinutes: 0, estimatedUsd: 0, ci95HalfWidthMinutes: 0, sampleInsufficient: true, passAComplete: false,
    observedFailedMinutes: 0, avoidableWasteMinutes: 0, peakStandardConcurrency: 0, standardIntervals: [], peakConcurrencyByWorkflow: new Map(),
    peakConcurrencyCoverage: 'lower_bound', coverage: 'lower_bound', truncated: true,
    uncoveredRanges: [{ repo: opts.repo, workflow: '*', start_iso: opts.startIso, end_iso: opts.endIso, reason: 'deadline' }],
    truncationFlags: ['--deadline-s'], listCallsUsed: 0, jobCallsUsed: 0,
  });
  if (nowMs() >= opts.deadlineMs) return deadlineEmpty();

  let meta: { visibility: RepoVisibility; defaultBranch: string };
  let sources: DiscoveredSources;
  let workflows: HistoryWorkflow[] & { truncated?: boolean };
  let prRes: { prs: HistoryPullRequest[]; truncated: boolean };
  let cacheRes: { caches: HistoryCacheEntry[]; truncated: boolean };
  try {
    meta = await opts.client.getRepoMetadata(opts.repo);
    [sources, workflows, prRes, cacheRes] = await Promise.all([
      discoverRepoSources(opts.client, opts.repo, opts.repoRoot, meta.defaultBranch, localCheckout),
      opts.client.listWorkflows(opts.repo),
      opts.client.listMergedPullRequests(opts.repo, opts.startIso, opts.endIso),
      opts.client.listActionsCaches(opts.repo),
    ]);
  } catch (err) {
    if (isDeadlineTruncated(err)) return deadlineEmpty();
    throw err;
  }

  const activeWorkflows = workflows.filter((w) => w.state !== 'deleted');
  const allRuns: HistoryRun[] = [];
  const uncoveredRanges: UncoveredRangeSummary[] = [];
  const truncationFlags = new Set<string>();
  const preflight = await opts.client.preflightWorkflowCounts(
    opts.repo,
    activeWorkflows,
    opts.startIso,
    opts.endIso,
    opts.maxJobCalls,
    { maxListCalls: opts.maxListCalls, deadlineMs: opts.deadlineMs, nowMs },
  );
  let totalListCallsUsed = preflight.listCallsUsed;
  let remainingListCalls = Math.max(0, opts.maxListCalls - preflight.listCallsUsed);
  uncoveredRanges.push(...preflight.uncoveredRanges);
  for (const f of preflight.truncationFlags) truncationFlags.add(f);

  for (const wf of activeWorkflows) {
    if ((preflight.countsByWorkflowId.get(wf.id) ?? 0) === 0) continue;
    const r = await collectWorkflowRunsBisected(opts.client.transport, {
      repo: opts.repo,
      workflowId: wf.id,
      workflowPath: wf.path,
      startIso: opts.startIso,
      endIso: opts.endIso,
      maxListCalls: remainingListCalls,
      deadlineMs: opts.deadlineMs,
      nowMs,
    });
    totalListCallsUsed += r.listCallsUsed;
    remainingListCalls = Math.max(0, remainingListCalls - r.listCallsUsed);
    allRuns.push(...r.runs);
    uncoveredRanges.push(...r.uncoveredRanges);
    for (const f of r.truncationFlags) truncationFlags.add(f);
  }

  const passBBudget = Math.max(1, Math.min(allRuns.length, Math.max(Math.ceil(opts.maxJobCalls * 0.65), opts.maxJobCalls - Math.floor(opts.maxJobCalls * 0.35))));
  const { strata, weights: passBRunWeights } = buildPassBStratifiedSample(allRuns, passBBudget);
  const passAOnlyCap = Math.max(0, opts.maxJobCalls - passBRunWeights.size);
  const rawPassA = selectPassABurstRuns(allRuns, Math.min(allRuns.length, Math.max(10, Math.floor(opts.maxJobCalls * 0.35))));
  const passAIds = new Set<number>();
  let addedAOnly = 0;
  for (const id of rawPassA) {
    if (passBRunWeights.has(id)) { passAIds.add(id); }
    else if (addedAOnly < passAOnlyCap) { passAIds.add(id); addedAOnly++; }
  }

  const runById = new Map<number, HistoryRun>(allRuns.map((r) => [r.id, r]));
  const selectedRuns = interleavePassAAndB(strata, passAIds, runById);
  const jobRes = await collectJobsForRuns(opts.client.transport, {
    repo: opts.repo,
    runs: selectedRuns,
    maxJobCalls: opts.maxJobCalls,
    deadlineMs: opts.deadlineMs,
    cache: opts.cache,
    nowMs,
  });
  uncoveredRanges.push(...jobRes.uncoveredRanges);
  for (const f of jobRes.truncationFlags) truncationFlags.add(f);

  const stopFlag = jobRes.truncationFlags.includes('--deadline-s') ? '--deadline-s' : '--max-job-calls';
  const stopReason: 'deadline' | 'job_call_cap' = stopFlag === '--deadline-s' ? 'deadline' : 'job_call_cap';
  const reweighted = reweightStrataForFetchedRuns(strata, jobRes.fetchedRunIds, opts.repo, opts.startIso, opts.endIso, stopReason);
  if (reweighted.uncoveredStrata.length > 0) {
    uncoveredRanges.push(...reweighted.uncoveredStrata);
    truncationFlags.add(stopFlag);
  }

  const allRunsFetched = allRuns.every((r) => jobRes.fetchedRunIds.has(r.id));
  const passAComplete = [...passAIds].every((id) => jobRes.fetchedRunIds.has(id));
  const built = aggregateJobMetrics(
    opts.repo,
    meta.visibility,
    allRuns,
    jobRes.jobsByRunAttempt,
    reweighted.effectiveWeights,
    reweighted.effectiveStrata,
    opts.customRates,
  );

  const truncated = uncoveredRanges.length > 0 || Boolean(workflows.truncated) || prRes.truncated || cacheRes.truncated;
  return {
    repo: opts.repo,
    visibility: meta.visibility,
    localCheckout,
    sources,
    workflows: activeWorkflows,
    runs: allRuns,
    jobsByRunAttempt: jobRes.jobsByRunAttempt,
    passBRunWeights: reweighted.effectiveWeights,
    jobMetrics: built.jobMetrics,
    workflowSummaries: built.workflowSummaries,
    mergedPrs: prRes.prs,
    caches: cacheRes.caches,
    totalMinutes: built.totalMinutes,
    estimatedUsd: built.estimatedUsd,
    ci95HalfWidthMinutes: allRunsFetched ? 0 : built.ci95HalfWidthMinutes,
    sampleInsufficient: !allRunsFetched && reweighted.sampleInsufficient,
    passAComplete,
    observedFailedMinutes: built.observedFailedMinutes,
    avoidableWasteMinutes: built.avoidableWasteMinutes,
    peakStandardConcurrency: built.peakStandardConcurrency,
    standardIntervals: built.standardIntervals,
    peakConcurrencyByWorkflow: built.peakConcurrencyByWorkflow,
    peakConcurrencyCoverage: allRunsFetched ? 'exact' : 'lower_bound',
    // Clean stratified Pass-B sampling with zero uncovered ranges stays 'exact' (guarded by ci95HalfWidthMinutes + sampleInsufficient);
    // only actual truncation (call caps, deadlines, list/cache/PR caps) degrades coverage to 'lower_bound'.
    coverage: truncated ? 'lower_bound' : 'exact',
    truncated,
    uncoveredRanges,
    truncationFlags: [...truncationFlags].sort(),
    listCallsUsed: totalListCallsUsed,
    jobCallsUsed: jobRes.jobCallsUsed,
  };
}

function resolveJobRunnerClassification(labels: string[], customRates?: Record<string, number>) {
  const list = labels.length > 0 ? labels : ['ubuntu-latest'];
  const classified = list.map((label) => ({ label, cls: classifyRunnerLabel(label, customRates) }));
  const known = classified.filter((c) => c.cls.ratePerMinUsd !== null);
  if (known.length === 1) return known[0]!;
  if (known.length > 1) {
    known.sort((a, b) => Number(a.cls.isFreeOnPublic) - Number(b.cls.isFreeOnPublic) || (b.cls.ratePerMinUsd ?? 0) - (a.cls.ratePerMinUsd ?? 0) || a.label.localeCompare(b.label));
    return known[0]!;
  }
  return classified[0]!;
}

function aggregateJobMetrics(
  repo: string,
  visibility: RepoVisibility,
  allRuns: HistoryRun[],
  jobsByRunAttempt: Map<string, HistoryJob[]>,
  passBRunWeights: Map<number, number>,
  strata: StratumSample[],
  customRates?: Record<string, number>,
) {
  const runById = new Map<number, HistoryRun>(allRuns.map((r) => [r.id, r]));
  const jobMetrics: JobAttemptMetric[] = [];
  const runMinutesById = new Map<number, number>();
  const stdIntervals: Array<{ start: number; end: number }> = [];
  const wfIntervals = new Map<string, Array<{ start: number; end: number }>>();
  const wfStdIntervals = new Map<string, Array<{ start: number; end: number }>>();
  const wfStats = new Map<string, { name: string; totalRuns: number; sampledRuns: number; totalMin: number; estUsd: number; obsFailMin: number; avoidWasteMin: number }>();

  // Track same-workflow+SHA failed runs so repeat retries on identical SHA are counted as avoidable repeat waste
  const failedRunsByWfSha = new Map<string, number>();
  for (const r of allRuns) {
    const slot = wfStats.get(r.workflow_path) ?? { name: r.name, totalRuns: 0, sampledRuns: 0, totalMin: 0, estUsd: 0, obsFailMin: 0, avoidWasteMin: 0 };
    slot.totalRuns++;
    wfStats.set(r.workflow_path, slot);
    if (r.conclusion === 'failure') {
      const k = `${r.workflow_path}:${r.head_sha}`;
      failedRunsByWfSha.set(k, (failedRunsByWfSha.get(k) ?? 0) + 1);
    }
  }

  for (const [attemptKey, jobs] of jobsByRunAttempt.entries()) {
    const runId = Number(attemptKey.split(':')[0]);
    const run = runById.get(runId);
    if (!run) continue;
    const weight = passBRunWeights.get(runId) ?? 0;
    const wfSlot = wfStats.get(run.workflow_path);
    const isRepeatFailureOnSha = run.run_attempt > 1 || ((failedRunsByWfSha.get(`${run.workflow_path}:${run.head_sha}`) ?? 0) > 1);

    for (const job of jobs) {
      const minutes = jobDurationMinutes(job);
      const { label: primaryLabel, cls } = resolveJobRunnerClassification(job.labels, customRates);
      const isStandardFreeOnPublic = cls.isFreeOnPublic && visibility === 'public';
      const isPaidOnRepo = !isStandardFreeOnPublic && (cls.ratePerMinUsd === null ? true : cls.ratePerMinUsd > 0);
      const ratePerMinUsd = isStandardFreeOnPublic ? 0 : (cls.ratePerMinUsd ?? 0.006);
      const billedMinutes = cls.provider === 'github' && minutes > 0 ? Math.ceil(minutes) : minutes;
      const estUsd = billedMinutes * ratePerMinUsd;
      const sMs = job.started_at ? Date.parse(job.started_at) : null;
      const eMs = job.completed_at ? Date.parse(job.completed_at) : null;

      if (sMs !== null && eMs !== null && eMs > sMs) {
        const iv = { start: sMs, end: eMs };
        const arr = wfIntervals.get(run.workflow_path) ?? [];
        arr.push(iv);
        wfIntervals.set(run.workflow_path, arr);
        if (cls.isFreeOnPublic) {
          stdIntervals.push(iv);
          const sArr = wfStdIntervals.get(run.workflow_path) ?? [];
          sArr.push(iv);
          wfStdIntervals.set(run.workflow_path, sArr);
        }
      }

      if (weight > 0) {
        runMinutesById.set(runId, (runMinutesById.get(runId) ?? 0) + minutes);
        const isCancelled = job.conclusion === 'cancelled' || run.conclusion === 'cancelled';
        const isFailed = job.conclusion === 'failure' || job.conclusion === 'timed_out';
        const isAvoidable = isCancelled || (isFailed && isRepeatFailureOnSha);
        jobMetrics.push({
          jobAttemptId: `${run.id}:${job.run_attempt}:${job.id}`,
          repo,
          runId: run.id,
          runAttempt: job.run_attempt,
          jobId: job.id,
          workflowPath: run.workflow_path,
          workflowName: run.name,
          jobName: job.name,
          event: run.event,
          headSha: run.head_sha,
          headBranch: run.head_branch,
          conclusion: job.conclusion,
          labels: job.labels,
          primaryLabel,
          isStandardFreeOnPublic,
          isPaidOnRepo,
          vcpus: cls.vcpus,
          ratePerMinUsd,
          minutes,
          estimatedUsd: estUsd,
          weight,
          startedAtMs: sMs,
          completedAtMs: eMs,
          isAvoidableRepeatOrCancel: isAvoidable,
        });
        if (wfSlot) {
          wfSlot.totalMin += minutes * weight;
          wfSlot.estUsd += estUsd * weight;
          if (isFailed) wfSlot.obsFailMin += minutes * weight;
          if (isAvoidable) wfSlot.avoidWasteMin += minutes * weight;
        }
      }
    }
  }

  for (const runId of passBRunWeights.keys()) {
    const r = runById.get(runId);
    if (!r) continue;
    const wfSlot = wfStats.get(r.workflow_path);
    if (wfSlot) wfSlot.sampledRuns++;
  }

  const summary = finalizeWorkflowSummaries(wfStats, wfIntervals, wfStdIntervals, stdIntervals);
  return {
    jobMetrics,
    ...summary,
    ci95HalfWidthMinutes: computeStratifiedCi95HalfWidth(strata, runMinutesById),
  };
}

function finalizeWorkflowSummaries(
  wfStats: Map<string, { name: string; totalRuns: number; sampledRuns: number; totalMin: number; estUsd: number; obsFailMin: number; avoidWasteMin: number }>,
  wfIntervals: Map<string, Array<{ start: number; end: number }>>,
  wfStdIntervals: Map<string, Array<{ start: number; end: number }>>,
  stdIntervals: Array<{ start: number; end: number }>,
) {
  const peakStandardConcurrency = computeSweepPeak(stdIntervals);
  const peakConcurrencyByWorkflow = new Map<string, number>();
  const workflowSummaries: WorkflowRuntimeSummary[] = [];
  let totalMinutes = 0;
  let estimatedUsd = 0;
  let observedFailedMinutes = 0;
  let avoidableWasteMinutes = 0;

  for (const [wfPath, slot] of [...wfStats.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const peak = computeSweepPeak(wfIntervals.get(wfPath) ?? []);
    const peakStd = computeSweepPeak(wfStdIntervals.get(wfPath) ?? []);
    peakConcurrencyByWorkflow.set(wfPath, peak);
    totalMinutes += slot.totalMin;
    estimatedUsd += slot.estUsd;
    observedFailedMinutes += slot.obsFailMin;
    avoidableWasteMinutes += slot.avoidWasteMin;
    workflowSummaries.push({
      workflowPath: wfPath,
      workflowName: slot.name,
      totalRuns: slot.totalRuns,
      sampledRuns: slot.sampledRuns,
      totalMinutes: Number(slot.totalMin.toFixed(2)),
      estimatedUsd: Number(slot.estUsd.toFixed(2)),
      observedFailedMinutes: Number(slot.obsFailMin.toFixed(2)),
      avoidableWasteMinutes: Number(slot.avoidWasteMin.toFixed(2)),
      peakConcurrency: peak,
      peakStandardConcurrency: peakStd,
    });
  }

  return {
    workflowSummaries,
    totalMinutes: Number(totalMinutes.toFixed(2)),
    estimatedUsd: Number(estimatedUsd.toFixed(2)),
    observedFailedMinutes: Number(observedFailedMinutes.toFixed(2)),
    avoidableWasteMinutes: Number(avoidableWasteMinutes.toFixed(2)),
    peakStandardConcurrency,
    standardIntervals: stdIntervals,
    peakConcurrencyByWorkflow,
  };
}
