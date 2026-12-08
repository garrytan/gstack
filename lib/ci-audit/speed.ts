import * as path from 'node:path';
import {
  FetchGitHubTransport,
  GitHubActionsHistoryClient,
  HistoryDiskCache,
  type HistoryJob,
  type HistoryRun,
  type HistoryTransport,
} from '../github-actions-history';
import { parseEpochMs } from '../github-actions-normalize';
import { extractCi14StaticJobRef, ci14StaticJobKey } from './checks/ci14-cache-static';
import { computeCounts, findingsTriggerFailOn, isNonBlockingAdvisoryFinding } from './checks/registry';
import { runStaticCheckSuite } from './checks/static-suite';
import { applyWaivers, loadWorktreeConfig, resolveThresholds } from './config';
import { WorkflowRevisionVerifier, matchRuntimeJobToYaml } from './job-match';
import { RATES_AS_OF, classifyRunnerLabel } from './pricing';
import { compareAscii } from './sources';
import {
  buildRankedBottlenecks,
  evaluateQueueWait,
  evaluateRuntimeCi14,
  evaluateShardGroupsAndCi13,
  type AnalyzedJobRecord,
  type AnalyzedRunRecord,
} from './speed-checks';
import { collectSpeedData, isWorkflowIgnored, validateRepoSlug } from './speed-collect';
import { aggregateHeadWaves, buildDagPredecessors, identifyGatingYamlJobIds, solveDagCriticalPath, type DagJobNode } from './speed-dag';
export { isWorkflowIgnored };
import { computeJobStepBreakdown, inferOsFamily, nearestRankPercentile } from './speed-steps';
import {
  CI_AUDIT_SCHEMA_VERSION,
  ORDERED_CHECK_IDS,
  SEVERITY_RANK,
  type AuditReport,
  type CheckId,
  type CheckSummary,
  type CiAuditConfig,
  type FailOnLevel,
  type Finding,
  type RepoVisibility,
  type ResolvedThresholds,
  type SpeedApiCalls,
  type SpeedCohort,
  type SpeedSection,
} from './types';
import type { ParsedWorkflow } from './yaml';

export interface AnalyzeRepoSpeedInput {
  repo: string;
  repoRoot: string | null;
  visibility: RepoVisibility;
  windowStart: string;
  windowEnd: string;
  samplingBasis: 'focused_pr' | 'opportunistic_run_sample';
  workflows: ParsedWorkflow[];
  phase1Runs: HistoryRun[];
  selectedRuns: HistoryRun[];
  jobsByRunAttempt: Map<string, HistoryJob[]>;
  config?: CiAuditConfig | null;
  thresholds: ResolvedThresholds;
  ci03cCoveredJobs?: Set<string>;
  apiCalls?: SpeedApiCalls;
  scopeRepoInFp?: boolean;
  workflowFilter?: string;
  completedOnlyList?: boolean;
}

export interface AnalyzeRepoSpeedResult {
  speed: SpeedSection;
  checks: CheckSummary[];
  findings: Finding[];
  suppressedStaticCi14Keys: Set<string>;
}

function compileSetupPatterns(patterns?: string[]): RegExp[] {
  if (!patterns?.length) return [];
  const out: RegExp[] = [];
  for (const p of patterns) {
    try { out.push(new RegExp(p, 'i')); } catch {}
  }
  return out;
}

function resolveRunnerRate(labels: string[], visibility: RepoVisibility, customRates?: Record<string, number>): { paid: boolean; rate: number | null } {
  const effectiveLabels = labels.length > 0 ? labels : ['ubuntu-latest'];
  const classified = effectiveLabels.map((label) => ({ label, cls: classifyRunnerLabel(label, customRates) }));
  const known = classified.filter((c) => c.cls.ratePerMinUsd !== null);
  if (known.length > 0) {
    known.sort((a, b) => Number(a.cls.isFreeOnPublic) - Number(b.cls.isFreeOnPublic) || (b.cls.ratePerMinUsd ?? 0) - (a.cls.ratePerMinUsd ?? 0) || a.label.localeCompare(b.label));
    const best = known[0]!.cls;
    const free = best.isFreeOnPublic && visibility === 'public';
    const paid = !free && (best.ratePerMinUsd ?? 0) > 0;
    return { paid, rate: free ? 0 : best.ratePerMinUsd };
  }
  return { paid: true, rate: null };
}

function isolateAttemptJobs(
  run: HistoryRun,
  attempt: number,
  rawJobs: HistoryJob[],
  priorAttemptJobIds: Set<number>,
): HistoryJob[] {
  const runStartedMs = parseEpochMs(run.run_started_at);
  const dedup = new Map<number, HistoryJob>();
  for (const j of rawJobs) {
    if (!Number.isFinite(j.id)) continue;
    // Attempt > 1 "Re-run failed jobs" carries over prior-attempt jobs with hours-old timestamps.
    if (attempt > 1) {
      if (priorAttemptJobIds.has(j.id)) continue;
      const jStart = parseEpochMs(j.started_at);
      if (runStartedMs !== null && jStart !== null && jStart < runStartedMs - 5_000) continue;
    }
    dedup.set(j.id, j);
  }
  return [...dedup.values()];
}

function attemptOwnSuccess(jobs: HistoryJob[]): 'success' | 'cancelled' | 'failed' | 'skipped' {
  if (jobs.length === 0) return 'skipped';
  const executed = jobs.filter((j) => j.conclusion !== 'skipped');
  if (executed.length === 0) return 'skipped';
  if (executed.some((j) => j.conclusion === 'cancelled')) return 'cancelled';
  if (executed.some((j) => j.conclusion !== 'success' && j.conclusion !== 'neutral')) return 'failed';
  return 'success';
}

function subtractDagUpstreamWait(basisJobs: AnalyzedJobRecord[], preds: Map<string, string[]>): void {
  const nodeById = new Map(basisJobs.map((j) => [j.node.id, j]));
  for (const j of basisJobs) {
    const pIds = preds.get(j.node.id) ?? [];
    if (pIds.length === 0 || j.node.startMs === null) continue;
    let maxPredEnd = Number.NEGATIVE_INFINITY;
    for (const pId of pIds) {
      const pEnd = nodeById.get(pId)?.node.endMs;
      if (pEnd !== null && pEnd !== undefined && pEnd > maxPredEnd) maxPredEnd = pEnd;
    }
    if (!Number.isFinite(maxPredEnd)) continue;
    const rawWait = j.breakdown.waiting_s ?? 0;
    const postPredWait = Math.max(0, (j.node.startMs - maxPredEnd) / 1000);
    const trueQueueWait = Number(Math.min(rawWait, postPredWait).toFixed(2));
    j.node.waitingS = trueQueueWait;
    j.breakdown.waiting_s = trueQueueWait;
  }
}

function analyzeSingleAttemptRun(p: {
  run: HistoryRun;
  jobs: HistoryJob[];
  wf: ParsedWorkflow | undefined;
  verifier: WorkflowRevisionVerifier;
  visibility: RepoVisibility;
  customRates?: Record<string, number>;
  extraSetupPatterns: RegExp[];
}): { analyzed: AnalyzedRunRecord; jobsSkipped: number; clockSkewClamped: number } | null {
  const revStatus = p.wf ? p.verifier.verify(p.wf.file, p.wf.rawText, p.run.head_sha) : 'unavailable';
  const yamlRevisionMatched = Boolean(p.wf && revStatus === 'verified');
  // Static YAML job/step matching can assist non-drifted runs, but DAG gate verification requires exact SHA byte match.
  const yamlUsable = Boolean(p.wf && revStatus !== 'drifted');
  const gateInfo = yamlRevisionMatched && p.wf ? identifyGatingYamlJobIds(p.wf) : null;

  const analyzedJobs: AnalyzedJobRecord[] = [];
  const jobCreatedMsById = new Map<string, number>();
  let jobsSkipped = 0;
  let clockSkewClamped = 0;
  let allJobsUniqueYaml = yamlRevisionMatched;
  let hasPolicyWait = false;
  const countByYamlJobId = new Map<string, number>();

  for (const j of p.jobs) {
    if (j.conclusion === 'skipped') { jobsSkipped++; continue; }
    const matched = yamlUsable && p.wf ? matchRuntimeJobToYaml(j.name, p.wf) : null;
    if (!matched || !matched.unique) allJobsUniqueYaml = false;
    const yamlJob = matched?.unique ? matched.job : undefined;
    const bd = computeJobStepBreakdown(j, yamlJob, p.extraSetupPatterns);
    clockSkewClamped += bd.clockSkewClamped;
    if (bd.active_s === null) { jobsSkipped++; continue; }

    if (yamlJob) {
      countByYamlJobId.set(yamlJob.id, (countByYamlJobId.get(yamlJob.id) ?? 0) + 1);
      if (yamlJob.maxParallel !== undefined && (countByYamlJobId.get(yamlJob.id) ?? 0) > yamlJob.maxParallel) {
        hasPolicyWait = true;
      }
    }

    const isGating = gateInfo && yamlJob ? gateInfo.gatingIds.has(yamlJob.id) : true;
    const { paid, rate } = resolveRunnerRate(j.labels, p.visibility, p.customRates);
    const logicalKey = yamlJob ? `${p.run.workflow_path}::${yamlJob.id}` : `${p.run.workflow_path}::${j.name.toLowerCase()}`;
    const createdMs = parseEpochMs(j.created_at);
    if (createdMs !== null) jobCreatedMsById.set(String(j.id), createdMs);
    const node: DagJobNode = {
      id: String(j.id),
      workflowPath: p.run.workflow_path,
      jobName: j.name,
      yamlJobId: yamlJob?.id ?? null,
      logicalKey,
      activeS: bd.active_s,
      waitingS: bd.waiting_s ?? 0,
      setupS: bd.setup_s,
      runningS: bd.running_s,
      startMs: parseEpochMs(j.started_at),
      endMs: parseEpochMs(j.completed_at),
      needsYamlIds: yamlJob ? yamlJob.needs : [],
      isGating,
      isPaidOnRepo: paid,
      ratePerMinUsd: rate,
    };

    analyzedJobs.push({
      runId: p.run.id,
      headSha: p.run.head_sha,
      workflowPath: p.run.workflow_path,
      jobName: j.name,
      yamlJob,
      yamlUnique: Boolean(matched?.unique),
      yamlVerified: yamlUsable,
      logicalKey,
      isGating,
      labels: j.labels,
      osFamily: inferOsFamily(j.labels),
      isPaidOnRepo: paid,
      ratePerMinUsd: rate,
      breakdown: bd,
      node,
    });
  }

  if (analyzedJobs.length === 0) return null;

  const gatingJobs = analyzedJobs.filter((j) => j.isGating);
  const basisJobs = gatingJobs.length > 0 ? gatingJobs : analyzedJobs;
  const gatingNodes = basisJobs.map((j) => j.node);
  const yamlVerified = yamlRevisionMatched && allJobsUniqueYaml;
  const preds = yamlVerified ? buildDagPredecessors(gatingNodes) : new Map<string, string[]>();

  if (yamlVerified) subtractDagUpstreamWait(basisJobs, preds);

  const originTimes = basisJobs
    .map((j) => jobCreatedMsById.get(j.node.id) ?? j.node.startMs)
    .filter((x): x is number => x !== null);
  const ends = basisJobs.map((j) => j.node.endMs).filter((x): x is number => x !== null);
  const runOriginMs = originTimes.length > 0 ? Math.min(...originTimes) : null;
  const runEndMs = ends.length > 0 ? Math.max(...ends) : null;
  const wallS = yamlVerified
    ? solveDagCriticalPath(gatingNodes, preds).spanS
    : (runOriginMs !== null && runEndMs !== null ? Math.max(0, (runEndMs - runOriginMs) / 1000) : 0);

  // Attribute run-level setup/running/waiting from ONE realizable critical path (never summing parallel ties).
  const dagSolved = yamlVerified ? solveDagCriticalPath(gatingNodes, preds) : null;
  const critJobs = dagSolved
    ? basisJobs.filter((j) => dagSolved.singleCriticalPathNodeIds.has(j.node.id))
    : [basisJobs.reduce((best, cur) => ((cur.breakdown.active_s ?? 0) > (best.breakdown.active_s ?? 0) ? cur : best), basisJobs[0]!)];

  const allCritHaveSteps = critJobs.length > 0 && critJobs.every((j) => j.breakdown.stepBreakdownAvailable);
  const waitingVals = critJobs.map((j) => j.breakdown.waiting_s).filter((v): v is number => v !== null);
  const runWaitS = waitingVals.length > 0 ? Number(waitingVals.reduce((a, b) => a + b, 0).toFixed(2)) : null;
  const runSetupS = allCritHaveSteps ? Number(critJobs.reduce((s, j) => s + (j.breakdown.setup_s ?? 0), 0).toFixed(2)) : null;
  const runRunningS = allCritHaveSteps ? Number(critJobs.reduce((s, j) => s + (j.breakdown.running_s ?? 0), 0).toFixed(2)) : null;
  const runBootS = allCritHaveSteps ? Number(critJobs.reduce((s, j) => s + (j.breakdown.unattributed_boot_s ?? 0), 0).toFixed(2)) : null;
  const runUnclassifiedS = !allCritHaveSteps ? Number(critJobs.reduce((s, j) => s + (j.breakdown.unclassified_active_s ?? 0), 0).toFixed(2)) : null;

  return {
    analyzed: {
      runId: p.run.id,
      workflowPath: p.run.workflow_path,
      headSha: p.run.head_sha,
      originMs: runOriginMs,
      endMs: runEndMs,
      wallS: Number(wallS.toFixed(2)),
      waitingS: runWaitS,
      setupS: runSetupS,
      runningS: runRunningS,
      unclassifiedActiveS: runUnclassifiedS,
      bootS: runBootS,
      stepBreakdownComplete: allCritHaveSteps,
      yamlVerified,
      hasTerminalGate: Boolean(gateInfo?.hasTerminalAggregator && yamlVerified),
      hasPolicyWait,
      jobs: analyzedJobs,
      gatingNodes,
      preds,
    },
    jobsSkipped,
    clockSkewClamped,
  };
}

function splitCohorts(runs: AnalyzedRunRecord[], minSamples: number): { primary: AnalyzedRunRecord[]; cohorts: SpeedCohort[] } {
  const maxJobsByWf = new Map<string, number>();
  for (const r of runs) maxJobsByWf.set(r.workflowPath, Math.max(maxJobsByWf.get(r.workflowPath) ?? 0, r.jobs.length));
  const fastHeads = new Set<string>();
  for (const r of runs) {
    const maxJ = maxJobsByWf.get(r.workflowPath) ?? r.jobs.length;
    if (maxJ >= 4 && r.jobs.length < maxJ * 0.3) fastHeads.add(r.headSha || `run:${r.runId}`);
  }
  const fullSuite: AnalyzedRunRecord[] = [];
  const fastPath: AnalyzedRunRecord[] = [];
  for (const r of runs) {
    if (fastHeads.has(r.headSha || `run:${r.runId}`)) fastPath.push(r);
    else fullSuite.push(r);
  }
  const cohorts: SpeedCohort[] = [];
  if (fullSuite.length > 0) {
    const fullWaves = aggregateHeadWaves(fullSuite);
    cohorts.push({ name: 'full_suite', runs: fullSuite.length, wall_p50_s: nearestRankPercentile(fullWaves.map((w) => w.wallS), 50), wall_p95_s: nearestRankPercentile(fullWaves.map((w) => w.wallS), 95) });
  }
  if (fastPath.length > 0) {
    const fastWaves = aggregateHeadWaves(fastPath);
    cohorts.push({ name: 'fast_path', runs: fastPath.length, wall_p50_s: nearestRankPercentile(fastWaves.map((w) => w.wallS), 50), wall_p95_s: nearestRankPercentile(fastWaves.map((w) => w.wallS), 95) });
  }
  const fullWaveCount = aggregateHeadWaves(fullSuite).length;
  return { primary: fullWaveCount >= minSamples ? fullSuite : runs, cohorts };
}

function computeRerunMetrics(phase1Runs: HistoryRun[], completedOnlyList = false): { rerunRatePct: number | null; commitToGreenP95S: number | null } {
  if (phase1Runs.length === 0) return { rerunRatePct: null, commitToGreenP95S: null };
  const rerunCount = phase1Runs.filter((r) => r.run_attempt > 1).length;
  const rerunRatePct = Number(((rerunCount / phase1Runs.length) * 100).toFixed(1));
  // Without pending/in-progress runs in the list, a rolling head with an in-progress workflow cannot be proven green.
  if (completedOnlyList) return { rerunRatePct, commitToGreenP95S: null };

  const byHead = new Map<string, {
    earliestCreatedMs: number;
    hasPending: boolean;
    latestByWf: Map<string, { runId: number; attempt: number; createdMs: number; updatedMs: number; status: string; conclusion: string | null }>;
  }>();
  for (const r of phase1Runs) {
    if (!r.head_sha) continue;
    const cMs = parseEpochMs(r.created_at);
    const uMs = parseEpochMs(r.updated_at) ?? cMs;
    if (cMs === null || uMs === null) continue;
    const slot = byHead.get(r.head_sha) ?? { earliestCreatedMs: cMs, hasPending: false, latestByWf: new Map() };
    if (cMs < slot.earliestCreatedMs) slot.earliestCreatedMs = cMs;
    if (r.status && r.status !== 'completed') slot.hasPending = true;
    const wfKey = r.workflow_path || String(r.workflow_id);
    const prev = slot.latestByWf.get(wfKey);
    const isNewer = !prev
      || (r.id === prev.runId
        ? (r.run_attempt > prev.attempt || (r.run_attempt === prev.attempt && uMs >= prev.updatedMs))
        : (cMs > prev.createdMs || (cMs === prev.createdMs && (uMs > prev.updatedMs || (uMs === prev.updatedMs && r.id > prev.runId)))));
    if (isNewer) {
      slot.latestByWf.set(wfKey, { runId: r.id, attempt: r.run_attempt, createdMs: cMs, updatedMs: uMs, status: r.status, conclusion: r.conclusion });
    }
    byHead.set(r.head_sha, slot);
  }
  const commitSpans: number[] = [];
  for (const slot of byHead.values()) {
    if (slot.hasPending) continue;
    const outcomes = [...slot.latestByWf.values()];
    if (outcomes.length === 0) continue;
    if (outcomes.some((o) => (o.status && o.status !== 'completed') || (o.conclusion !== 'success' && o.conclusion !== 'neutral' && o.conclusion !== 'skipped'))) {
      continue;
    }
    const latestGreenMs = Math.max(...outcomes.map((o) => o.updatedMs));
    if (latestGreenMs >= slot.earliestCreatedMs) commitSpans.push((latestGreenMs - slot.earliestCreatedMs) / 1000);
  }
  return { rerunRatePct, commitToGreenP95S: nearestRankPercentile(commitSpans, 95) };
}

function buildEmptySpeedResult(p: {
  input: AnalyzeRepoSpeedInput;
  profiledWorkflows: string[];
  distinctHeads: number;
  runsExcludedCancelled: number;
  runsExcludedFailed: number;
  jobsSkipped: number;
  clockSkewClamped: number;
  rerunRatePct: number | null;
  commitToGreenP95S: number | null;
  queueWait: SpeedSection['queue_wait'];
}): AnalyzeRepoSpeedResult {
  const wfFlag = p.input.workflowFilter ? ` --workflow ${p.input.workflowFilter}` : '';
  const note = `No eligible green attempt-1 PR runs found in window (excluded: ${p.runsExcludedCancelled} cancelled, ${p.runsExcludedFailed} failed). Retry with a wider window: gstack-ci-audit speed --repo ${p.input.repo}${wfFlag} --days 30`;
  const speed: SpeedSection = {
    status: 'no_eligible_runs',
    repo: p.input.repo,
    window_start: p.input.windowStart,
    window_end: p.input.windowEnd,
    sampling_basis: p.input.samplingBasis,
    gate_basis: 'observed_workflow_elapsed',
    step_breakdown: 'unavailable',
    workflows_profiled: p.profiledWorkflows,
    distinct_heads: p.distinctHeads,
    runs_analyzed: 0,
    runs_excluded_cancelled: p.runsExcludedCancelled,
    runs_excluded_failed: p.runsExcludedFailed,
    jobs_skipped: p.jobsSkipped,
    clock_skew_clamped: p.clockSkewClamped,
    wall_p50_s: null,
    wall_p95_s: null,
    waiting_p50_s: null,
    waiting_p95_s: null,
    setup_p50_s: null,
    setup_p95_s: null,
    running_p50_s: null,
    running_p95_s: null,
    unclassified_active_p50_s: null,
    unattributed_boot_p50_s: null,
    rerun_rate_pct: p.rerunRatePct,
    effective_commit_to_green_p95_s: p.commitToGreenP95S,
    long_pole_job: null,
    long_pole_p50_s: null,
    cohorts: [],
    bottlenecks: [],
    top_steps: [],
    shard_groups: [],
    queue_wait: p.queueWait,
    cache_leads: [],
    ...(p.input.apiCalls ? { api_calls: p.input.apiCalls } : {}),
    note,
  };
  return {
    speed,
    checks: [{ id: 'CI-13', status: 'unverified', findings_count: 0, note }],
    findings: [],
    suppressedStaticCi14Keys: new Set<string>(),
  };
}

function collectAttempt1GreenRuns(input: AnalyzeRepoSpeedInput) {
  const wfByPath = new Map<string, ParsedWorkflow>(input.workflows.map((w) => [w.file, w]));
  const verifier = new WorkflowRevisionVerifier(input.repoRoot);
  const extraSetupPatterns = compileSetupPatterns(input.config?.speed?.setup_step_patterns);

  let runsExcludedCancelled = 0;
  let runsExcludedFailed = 0;
  let jobsSkipped = 0;
  let clockSkewClamped = 0;
  const greenAttempt1Runs: AnalyzedRunRecord[] = [];
  const distinctHeads = new Set<string>();
  const profiledWorkflows = new Set<string>();

  const ignoredWfs = input.config?.speed?.ignore_workflows;
  for (const run of input.selectedRuns) {
    if (isWorkflowIgnored(run.workflow_path, ignoredWfs)) continue;
    profiledWorkflows.add(run.workflow_path);
    if (run.head_sha) distinctHeads.add(run.head_sha);
    const priorJobIds = new Set<number>();
    const att1JobsRaw = input.jobsByRunAttempt.get(`${run.id}:1`);
    if (att1JobsRaw && att1JobsRaw.length > 0) {
      const att1Jobs = isolateAttemptJobs(run, 1, att1JobsRaw, priorJobIds);
      for (const j of att1Jobs) priorJobIds.add(j.id);
      const outcome = attemptOwnSuccess(att1Jobs);
      if (outcome === 'cancelled' || (outcome === 'skipped' && run.conclusion === 'cancelled')) runsExcludedCancelled++;
      else if (outcome === 'failed' || (outcome === 'skipped' && run.conclusion && run.conclusion !== 'success' && run.conclusion !== 'neutral' && run.conclusion !== 'skipped')) runsExcludedFailed++;
      else if (outcome === 'success') {
        const res = analyzeSingleAttemptRun({
          run,
          jobs: att1Jobs,
          wf: wfByPath.get(run.workflow_path),
          verifier,
          visibility: input.visibility,
          customRates: input.config?.rates,
          extraSetupPatterns,
        });
        if (res) {
          greenAttempt1Runs.push(res.analyzed);
          jobsSkipped += res.jobsSkipped;
          clockSkewClamped += res.clockSkewClamped;
        }
      }
    } else if (run.conclusion === 'cancelled') {
      runsExcludedCancelled++;
    } else if (run.conclusion && run.conclusion !== 'success') {
      runsExcludedFailed++;
    }
  }
  return {
    greenAttempt1Runs,
    distinctHeads,
    profiledWorkflows,
    runsExcludedCancelled,
    runsExcludedFailed,
    jobsSkipped,
    clockSkewClamped,
  };
}

/** Deterministic PR critical-path, step breakdown, shard-skew, and cache-overhead analysis engine. */
export function analyzeRepoSpeed(input: AnalyzeRepoSpeedInput): AnalyzeRepoSpeedResult {
  const {
    greenAttempt1Runs,
    distinctHeads,
    profiledWorkflows,
    runsExcludedCancelled,
    runsExcludedFailed,
    jobsSkipped,
    clockSkewClamped,
  } = collectAttempt1GreenRuns(input);

  const activePhase1Runs = input.phase1Runs.filter((r) => !isWorkflowIgnored(r.workflow_path, input.config?.speed?.ignore_workflows));
  const { rerunRatePct, commitToGreenP95S } = computeRerunMetrics(activePhase1Runs, Boolean(input.completedOnlyList));
  const queueWait = evaluateQueueWait(greenAttempt1Runs, input.thresholds);

  if (greenAttempt1Runs.length === 0) {
    return buildEmptySpeedResult({
      input,
      profiledWorkflows: [...profiledWorkflows].sort(),
      distinctHeads: distinctHeads.size,
      runsExcludedCancelled,
      runsExcludedFailed,
      jobsSkipped,
      clockSkewClamped,
      rerunRatePct,
      commitToGreenP95S,
      queueWait,
    });
  }

  const { primary, cohorts } = splitCohorts(greenAttempt1Runs, input.thresholds.min_speed_samples);
  const primaryWaves = aggregateHeadWaves(primary);
  const controllingRuns = primaryWaves.map((w) => w.controllingRun);
  const classifiedRuns = controllingRuns.filter((r) => r.stepBreakdownComplete);
  const unclassifiedRuns = controllingRuns.filter((r) => !r.stepBreakdownComplete);
  const stepBreakdown: SpeedSection['step_breakdown'] =
    classifiedRuns.length === controllingRuns.length
      ? 'available'
      : classifiedRuns.length > 0
        ? 'partial'
        : 'unavailable';

  const gateBasis: SpeedSection['gate_basis'] = primary.every((r) => r.yamlVerified && r.hasTerminalGate)
    ? 'verified_terminal_gate'
    : 'observed_workflow_elapsed';

  const ci13 = evaluateShardGroupsAndCi13({
    repo: input.repo,
    runs: primary,
    thresholds: input.thresholds,
    configShardGroups: input.config?.speed?.shard_groups,
    samplingBasis: input.samplingBasis,
    scopeRepoInFp: Boolean(input.scopeRepoInFp),
  });
  const ci14Runtime = evaluateRuntimeCi14({
    repo: input.repo,
    runs: primary,
    thresholds: input.thresholds,
    ci03cCoveredJobs: input.ci03cCoveredJobs ?? new Set<string>(),
    scopeRepoInFp: Boolean(input.scopeRepoInFp),
  });
  const { bottlenecks, topSteps } = buildRankedBottlenecks({
    runs: primary,
    shardedLogicalKeys: ci13.shardedLogicalKeys,
    shardGroups: ci13.shardGroups,
    thresholds: input.thresholds,
  });

  const longPole = bottlenecks[0] ?? null;
  const speedStatus: SpeedSection['status'] =
    primaryWaves.length < input.thresholds.min_speed_samples ? 'insufficient_samples' : 'ok';

  const speed: SpeedSection = {
    status: speedStatus,
    repo: input.repo,
    window_start: input.windowStart,
    window_end: input.windowEnd,
    sampling_basis: input.samplingBasis,
    gate_basis: gateBasis,
    step_breakdown: stepBreakdown,
    workflows_profiled: [...profiledWorkflows].sort(),
    distinct_heads: distinctHeads.size,
    runs_analyzed: primary.length,
    runs_excluded_cancelled: runsExcludedCancelled,
    runs_excluded_failed: runsExcludedFailed,
    jobs_skipped: jobsSkipped,
    clock_skew_clamped: clockSkewClamped,
    wall_p50_s: nearestRankPercentile(primaryWaves.map((w) => w.wallS), 50),
    wall_p95_s: nearestRankPercentile(primaryWaves.map((w) => w.wallS), 95),
    waiting_p50_s: queueWait.waiting_p50_s,
    waiting_p95_s: queueWait.waiting_p95_s,
    setup_p50_s: classifiedRuns.length > 0 ? nearestRankPercentile(classifiedRuns.map((r) => r.setupS!), 50) : null,
    setup_p95_s: classifiedRuns.length > 0 ? nearestRankPercentile(classifiedRuns.map((r) => r.setupS!), 95) : null,
    running_p50_s: classifiedRuns.length > 0 ? nearestRankPercentile(classifiedRuns.map((r) => r.runningS!), 50) : null,
    running_p95_s: classifiedRuns.length > 0 ? nearestRankPercentile(classifiedRuns.map((r) => r.runningS!), 95) : null,
    unclassified_active_p50_s: unclassifiedRuns.length > 0
      ? nearestRankPercentile(unclassifiedRuns.map((r) => r.unclassifiedActiveS ?? 0), 50)
      : null,
    unattributed_boot_p50_s: classifiedRuns.length > 0
      ? nearestRankPercentile(classifiedRuns.map((r) => r.bootS ?? 0), 50)
      : null,
    rerun_rate_pct: rerunRatePct,
    effective_commit_to_green_p95_s: commitToGreenP95S,
    long_pole_job: longPole?.job ?? null,
    long_pole_p50_s: longPole?.active_p50_s ?? null,
    cohorts,
    bottlenecks,
    top_steps: topSteps,
    shard_groups: ci13.shardGroups,
    queue_wait: queueWait,
    cache_leads: ci14Runtime.cacheLeads,
    ...(input.apiCalls ? { api_calls: input.apiCalls } : {}),
  };

  return {
    speed,
    checks: [ci13.summary],
    findings: [...ci13.findings, ...ci14Runtime.findings],
    suppressedStaticCi14Keys: ci14Runtime.suppressedStaticKeys,
  };
}

export interface SpeedAuditOptions {
  repoRoot: string;
  repo?: string;
  workflowFilter?: string;
  days?: number;
  targetRuns?: number;
  maxListCalls?: number;
  maxJobCalls?: number;
  deadlineSeconds?: number;
  cacheMaxMb?: number;
  noCache?: boolean;
  configPath?: string;
  noConfig?: boolean;
  noWaivers?: boolean;
  failOn?: FailOnLevel;
  allowPartial?: boolean;
  todayIsoDate?: string;
  forceRemote?: boolean;
  transport?: HistoryTransport;
  nowMs?: () => number;
  onProgress?: (line: string) => void;
}

export interface SpeedAuditResult {
  report: AuditReport;
  exitCode: 0 | 1 | 4;
  incompleteCode?: 'CI_AUDIT_TRUNCATED' | 'CI_AUDIT_INCOMPLETE';
  incompleteDetail?: string;
}

function mergeOrderedSummaries(summaries: CheckSummary[]): CheckSummary[] {
  const byId = new Map<CheckId, CheckSummary>();
  const rank = (s: CheckSummary['status']) =>
    s === 'findings' ? 5 : s === 'unavailable' ? 4 : s === 'unverified_dynamic' ? 3 : s === 'unverified' ? 2 : s === 'pass' ? 1 : 0;
  for (const s of summaries) {
    const prev = byId.get(s.id);
    if (!prev) { byId.set(s.id, { ...s }); continue; }
    const nextStatus = rank(s.status) > rank(prev.status) ? s.status : prev.status;
    const notes = [prev.note, s.note].filter((n): n is string => Boolean(n));
    byId.set(s.id, { id: s.id, status: nextStatus, findings_count: prev.findings_count + s.findings_count, note: notes.length > 0 ? [...new Set(notes)].join(' | ') : undefined });
  }
  return ORDERED_CHECK_IDS.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
}

/** Full live PR critical-path profiling entrypoint behind `gstack-ci-audit speed`. */
export async function runSpeedAudit(opts: SpeedAuditOptions): Promise<SpeedAuditResult> {
  const nowMsFn = opts.nowMs ?? (() => Date.now());
  const todayIsoDate = opts.todayIsoDate ?? new Date(nowMsFn()).toISOString().slice(0, 10);
  const { config, source: configSource } = opts.noConfig
    ? { config: null, source: 'none' as const }
    : loadWorktreeConfig(opts.repoRoot, opts.configPath);
  const thresholds = resolveThresholds(config);
  if (opts.repo !== undefined) validateRepoSlug(opts.repo);
  const deadlineMs = nowMsFn() + (opts.deadlineSeconds ?? 120) * 1000;
  const transport = opts.transport ?? new FetchGitHubTransport({ deadlineMs, nowMs: nowMsFn });
  const client = new GitHubActionsHistoryClient(transport);
  const cache = opts.noCache ? null : new HistoryDiskCache({ repoRoot: opts.repoRoot, maxMb: opts.cacheMaxMb ?? 100 });

  const collected = await collectSpeedData({
    repo: opts.repo,
    repoRoot: opts.repoRoot,
    workflowFilter: opts.workflowFilter,
    days: opts.days,
    targetRuns: opts.targetRuns,
    maxListCalls: opts.maxListCalls,
    maxJobCalls: opts.maxJobCalls,
    deadlineMs,
    cache,
    forceRemote: opts.forceRemote,
    ignoreWorkflows: config?.speed?.ignore_workflows,
    client,
    nowMs: nowMsFn,
    onProgress: opts.onProgress,
  });
  cache?.prune({ maxMb: opts.cacheMaxMb ?? 100, nowMs: nowMsFn() });

  const staticSuite = runStaticCheckSuite(
    {
      repoRoot: opts.repoRoot,
      workflows: collected.sources.workflows,
      scriptFiles: collected.sources.scriptFiles,
      repoVisibility: collected.visibility !== 'unknown' ? collected.visibility : (config?.repo_visibility ?? 'unknown'),
      customRates: config?.rates,
      thresholds,
      todayIsoDate,
      billingAlertVerifiedAt: config?.billing_alert?.verified_at,
    },
    { includeCi05Static: false, includeLocalScripts: collected.localCheckout },
  );

  const ci03cCoveredJobs = new Set<string>();
  for (const f of staticSuite.findings) {
    if (f.id !== 'CI-03c') continue;
    const m = f.fingerprint.match(/:jobs\.([^:]+):/);
    if (m) ci03cCoveredJobs.add(`${f.file}::${m[1]}`.toLowerCase());
  }

  const speedEval = analyzeRepoSpeed({
    repo: collected.repo,
    repoRoot: collected.localCheckout ? opts.repoRoot : null,
    visibility: collected.visibility,
    windowStart: collected.windowStart,
    windowEnd: collected.windowEnd,
    samplingBasis: 'focused_pr',
    workflows: collected.sources.workflows,
    phase1Runs: collected.phase1Runs,
    selectedRuns: collected.selectedRuns,
    jobsByRunAttempt: collected.jobsByRunAttempt,
    config,
    thresholds,
    ci03cCoveredJobs,
    apiCalls: collected.apiCalls,
    workflowFilter: opts.workflowFilter,
  });

  // Suppress static CI-14 strictly on matched (repo, workflowPath, jobId) with proven <15s installs.
  const filteredStaticFindings = staticSuite.findings.filter((f) => {
    const ref = extractCi14StaticJobRef(f);
    if (!ref) return true;
    return !speedEval.suppressedStaticCi14Keys.has(ci14StaticJobKey(collected.repo, ref.file, ref.jobId));
  });

  const allFindings = [...filteredStaticFindings, ...speedEval.findings].sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || compareAscii(a.fingerprint, b.fingerprint),
  );
  const { active, waived, expired } = applyWaivers(allFindings, config, todayIsoDate, opts.noWaivers);
  const counts = computeCounts(active, waived, expired.length);

  // Recompute CI-13/CI-14 summary counts post-waiver from active (non-candidate) findings.
  const ci14OpenCount = active.filter((f) => f.id === 'CI-14' && f.status !== 'candidate').length;
  const ci13OpenCount = active.filter((f) => f.id === 'CI-13' && f.status !== 'candidate').length;
  const adjustedChecks: CheckSummary[] = [
    ...staticSuite.checks.map((c) => c.id === 'CI-14' ? { ...c, status: ci14OpenCount > 0 ? 'findings' as const : c.status === 'findings' ? 'pass' as const : c.status, findings_count: ci14OpenCount } : c),
    ...speedEval.checks.map((c) => c.id === 'CI-13' ? { ...c, status: ci13OpenCount > 0 ? 'findings' as const : c.status === 'findings' ? 'pass' as const : c.status, findings_count: ci13OpenCount } : c),
  ];

  const skippedScriptsCount = collected.sources.skippedScripts.length;
  const incomplete = collected.truncated || collected.sources.workflowsFailed.length > 0 || skippedScriptsCount > 0;
  const failOn = opts.failOn ?? 'none';
  const hasBlocking = findingsTriggerFailOn(active, failOn);
  const status: AuditReport['status'] = incomplete
    ? 'incomplete'
    : active.some((f) => !isNonBlockingAdvisoryFinding(f))
      ? 'findings'
      : 'pass';

  const report: AuditReport = {
    schema_version: CI_AUDIT_SCHEMA_VERSION,
    mode: 'speed',
    status,
    coverage: incomplete ? 'lower_bound' : collected.coverage,
    rates_as_of: RATES_AS_OF,
    generated_at: new Date(nowMsFn()).toISOString(),
    repo_root: path.resolve(opts.repoRoot),
    config_source: configSource,
    workflows_discovered: collected.sources.workflowsDiscovered,
    workflows_parsed: collected.sources.workflows.length,
    workflows_failed: collected.sources.workflowsFailed,
    checks: mergeOrderedSummaries(adjustedChecks),
    findings: active,
    waived_findings: waived,
    expired_waivers: expired,
    counts,
    speed: speedEval.speed,
  };

  if (incomplete && !opts.allowPartial) {
    if (collected.truncated) {
      return {
        report,
        exitCode: 4,
        incompleteCode: 'CI_AUDIT_TRUNCATED',
        incompleteDetail: `Speed collection truncated (${collected.uncoveredRanges.length} uncovered range(s); flags: ${collected.truncationFlags.join(', ')}). Pass --allow-partial or narrow with --runs 50 --workflow <path>.`,
      };
    }
    const reasons: string[] = [];
    if (collected.sources.workflowsFailed.length > 0) reasons.push(`${collected.sources.workflowsFailed.length} workflow(s) failed to parse`);
    if (skippedScriptsCount > 0) reasons.push(`${skippedScriptsCount} script(s) skipped (unreadable or oversized)`);
    return {
      report,
      exitCode: 4,
      incompleteCode: 'CI_AUDIT_INCOMPLETE',
      incompleteDetail: reasons.join('; '),
    };
  }
  if (hasBlocking) return { report, exitCode: 1 };
  return { report, exitCode: 0 };
}
