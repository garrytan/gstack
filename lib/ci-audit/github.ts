import * as path from 'node:path';
import {
  GitHubActionsHistoryClient,
  collectJobsForRuns,
  collectWorkflowRunsBisected,
  isDeadlineTruncated,
  jobAttemptCacheKey,
  type HistoryCacheEntry,
  type HistoryDiskCache,
  type HistoryJob,
  type HistoryPullRequest,
  type HistoryRun,
  type HistoryWorkflow,
} from '../github-actions-history';
import { spawnSync } from '../spawn-sync';
import { OFFLINE_GIT_FLAGS, offlineGitEnv } from './config';
import { classifyRunnerLabel, safeExtractIsoDate, type RunnerProvider } from './pricing';
import {
  computeStratifiedCi95HalfWidth,
  expectedAttemptCalls,
  reconcileFetchedRunWeights,
  selectPassBAndPassARuns,
  type StratumSample,
} from './sampling';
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
  provider: RunnerProvider;
  isStandardFreeOnPublic: boolean;
  isPaidOnRepo: boolean;
  vcpus: number | null;
  jobDate?: string;
  publishedRatePerMinUsd: number | null;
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
  publishedListUsd: number;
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

/** Map the audited GitHub Actions API base URL (default api.github.com) to its canonical git host, or null if unknown. */
export function resolveAuditedGitHubHost(apiBaseUrl = process.env.GSTACK_CI_AUDIT_GH_API_URL): string | null {
  const raw = apiBaseUrl?.trim();
  if (!raw) return 'github.com';
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!host) return null;
  if (host === 'api.github.com') return 'github.com';
  if (host.startsWith('api.') && host.length > 4) return host.slice(4);
  return host;
}

/** Parse a git remote URL only when it points to the audited GitHub host. */
export function parseGitHubOriginUrl(
  url: string,
  expectedHost: string | null = resolveAuditedGitHubHost(),
): string | null {
  const trimmed = url.trim();
  const host = expectedHost?.trim().toLowerCase();
  if (!trimmed || !host) return null;
  const scp = trimmed.match(/^[^@\s/:]+@([^:\s/]+):([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
  if (scp) return scp[1]!.toLowerCase() === host ? scp[2]! : null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!['https:', 'http:', 'ssh:', 'git:'].includes(parsed.protocol)) return null;
  if (parsed.hostname.toLowerCase() !== host) return null;
  const segs = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
  if (segs.length !== 2 || !segs[0] || !segs[1]) return null;
  const repoName = segs[1]!.replace(/\.git$/i, '');
  return repoName ? `${segs[0]}/${repoName}` : null;
}

/** Infer owner/repo from git origin only when every configured origin URL targets the same repo on the audited GitHub host. */
export function inferLocalGitHubOriginRepo(
  repoRoot: string,
  expectedHost: string | null = resolveAuditedGitHubHost(),
): string | null {
  if (!expectedHost) return null;
  // Read all remote.origin.url entries directly so url.*.insteadOf proxy rewrites do not mask the canonical
  // GitHub host and multi-URL origins cannot misattribute waivers to a secondary mirror.
  const res = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', path.resolve(repoRoot), 'config', '--get-all', 'remote.origin.url'],
    { encoding: 'utf8', env: offlineGitEnv(), timeout: 10_000 },
  );
  if (res.status !== 0) return null;
  const urls = (res.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (urls.length === 0) return null;
  const parsed = urls.map((u) => parseGitHubOriginUrl(u, expectedHost));
  if (parsed.some((r) => r === null)) return null;
  const distinct = new Set(parsed.map((r) => r!.toLowerCase()));
  return distinct.size === 1 ? parsed[0]! : null;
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
    totalMinutes: 0, estimatedUsd: 0, publishedListUsd: 0, ci95HalfWidthMinutes: 0, sampleInsufficient: true, passAComplete: false,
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

  const uncachedAttemptCalls = (run: HistoryRun): number => {
    const attempts = expectedAttemptCalls(run);
    if (!opts.cache || run.status !== 'completed') return attempts;
    const now = nowMs();
    if (now >= opts.deadlineMs) return attempts;
    let misses = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (!opts.cache.has(opts.repo, jobAttemptCacheKey(run.id, attempt), now)) misses++;
    }
    return misses;
  };
  const { strata, requestedPassAIds, selectedRuns } = selectPassBAndPassARuns(allRuns, opts.maxJobCalls, uncachedAttemptCalls);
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
  const reconciled = reconcileFetchedRunWeights(allRuns, strata, jobRes.fetchedRunIds, opts.repo, opts.startIso, opts.endIso, stopReason);
  if (reconciled.uncoveredStrata.length > 0) {
    uncoveredRanges.push(...reconciled.uncoveredStrata);
    truncationFlags.add(stopFlag);
  }

  const { allRunsFetched, effectiveWeights, effectiveStrata } = reconciled;
  const passAComplete = [...requestedPassAIds].every((id) => jobRes.fetchedRunIds.has(id));
  const built = aggregateJobMetrics(
    opts.repo,
    meta.visibility,
    allRuns,
    jobRes.jobsByRunAttempt,
    effectiveWeights,
    effectiveStrata,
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
    passBRunWeights: effectiveWeights,
    jobMetrics: built.jobMetrics,
    workflowSummaries: built.workflowSummaries,
    mergedPrs: prRes.prs,
    caches: cacheRes.caches,
    totalMinutes: built.totalMinutes,
    estimatedUsd: built.estimatedUsd,
    publishedListUsd: built.publishedListUsd,
    ci95HalfWidthMinutes: allRunsFetched ? 0 : built.ci95HalfWidthMinutes,
    sampleInsufficient: !allRunsFetched && reconciled.sampleInsufficient,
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

function resolveJobRunnerClassification(labels: string[], customRates?: Record<string, number>, asOfDate?: string) {
  const list = labels.length > 0 ? labels : ['ubuntu-latest'];
  const classified = list.map((label) => ({ label, cls: classifyRunnerLabel(label, customRates, asOfDate) }));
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
      const jobDate = safeExtractIsoDate(job.started_at)
        ?? safeExtractIsoDate(run.run_started_at)
        ?? safeExtractIsoDate(run.created_at);
      const { label: primaryLabel, cls } = resolveJobRunnerClassification(job.labels, customRates, jobDate);
      const isStandardFreeOnPublic = cls.isFreeOnPublic && visibility === 'public';
      const isPaidOnRepo = !isStandardFreeOnPublic && (cls.ratePerMinUsd === null ? true : cls.ratePerMinUsd > 0);
      const fallbackRate = classifyRunnerLabel('ubuntu-latest', undefined, jobDate).ratePerMinUsd ?? 0.006;
      const ratePerMinUsd = isStandardFreeOnPublic ? 0 : (cls.ratePerMinUsd ?? fallbackRate);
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
          provider: cls.provider,
          isStandardFreeOnPublic,
          isPaidOnRepo,
          vcpus: cls.vcpus,
          jobDate,
          publishedRatePerMinUsd: cls.ratePerMinUsd,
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

  let publishedListUsd = 0;
  for (const m of jobMetrics) {
    if (m.publishedRatePerMinUsd !== null) {
      const billedMin = m.provider === 'github' && m.minutes > 0 ? Math.ceil(m.minutes) : m.minutes;
      publishedListUsd += billedMin * m.publishedRatePerMinUsd * m.weight;
    }
  }
  const summary = finalizeWorkflowSummaries(wfStats, wfIntervals, wfStdIntervals, stdIntervals);
  return {
    jobMetrics,
    ...summary,
    publishedListUsd: Number(publishedListUsd.toFixed(2)),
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
