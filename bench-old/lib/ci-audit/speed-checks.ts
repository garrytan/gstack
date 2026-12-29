import { ci14StaticJobKey } from './checks/ci14-cache-static';
import { distinctHeadCount, solveDagCriticalPath, type DagJobNode } from './speed-dag';
import {
  aggregateTopSteps,
  nearestRankPercentile,
  parseShardIdentityLinear,
  type JobStepBreakdown,
  type StepDurationSample,
} from './speed-steps';
import type {
  CheckId,
  CheckSummary,
  Finding,
  ResolvedThresholds,
  SpeedBottleneck,
  SpeedCacheLead,
  SpeedQueueWait,
  SpeedShardGroup,
  SpeedStepHotspot,
} from './types';
import type { WorkflowJob } from './yaml';

export interface AnalyzedJobRecord {
  runId: number;
  headSha: string;
  workflowPath: string;
  jobName: string;
  yamlJob?: WorkflowJob;
  yamlUnique: boolean;
  yamlVerified: boolean;
  logicalKey: string;
  isGating: boolean;
  labels: string[];
  osFamily: 'linux' | 'macos' | 'windows' | 'unknown';
  isPaidOnRepo: boolean;
  ratePerMinUsd: number | null;
  breakdown: JobStepBreakdown;
  node: DagJobNode;
}

export interface AnalyzedRunRecord {
  runId: number;
  workflowPath: string;
  headSha: string;
  originMs: number | null;
  endMs: number | null;
  wallS: number;
  waitingS: number | null;
  setupS: number | null;
  runningS: number | null;
  unclassifiedActiveS: number | null;
  bootS: number | null;
  stepBreakdownComplete: boolean;
  yamlVerified: boolean;
  hasTerminalGate: boolean;
  hasPolicyWait: boolean;
  jobs: AnalyzedJobRecord[];
  gatingNodes: DagJobNode[];
  preds: Map<string, string[]>;
}

interface ShardGroupStats {
  workflow: string;
  group: string;
  osFamily: string;
  classification: 'explicit_axis' | 'config_group';
  byShard: Map<string, number[]>;
  sampleRuns: Set<number>;
  sampleHeads: Set<string>;
  logicalKeys: Set<string>;
}

/** One shard group's YAML jobs, and the distinct PR commits it was measured on. */
export interface ShardGroupMembers {
  logicalKeys: Set<string>;
  headCount: number;
}

function headKeyOf(run: { runId: number; headSha: string }): string {
  return run.headSha ? run.headSha : `run:${run.runId}`;
}

export function shardGroupKey(workflow: string, group: string, osFamily: string): string {
  return `${workflow}::${group}::${osFamily}`;
}

function collectExplicitShardGroups(
  runs: AnalyzedRunRecord[],
  configShardGroups?: Record<string, string[]>,
): { shardGroups: SpeedShardGroup[]; shardedLogicalKeys: Set<string>; shardMembers: Map<string, ShardGroupMembers> } {
  const shardedLogicalKeys = new Set<string>();
  const groups = new Map<string, ShardGroupStats>();

  for (const run of runs) {
    for (const j of run.jobs) {
      if (!j.isGating || j.breakdown.active_s === null) continue;
      const parsed = parseShardIdentityLinear(j.jobName, j.yamlUnique ? j.yamlJob : undefined, configShardGroups);
      // A job with a shard axis is sharded even when its leg names cannot be split into groups.
      if (parsed || (j.yamlUnique && j.yamlJob?.matrix?.hasExplicitShardAxis)) shardedLogicalKeys.add(j.logicalKey);
      if (!parsed) continue;
      const gk = shardGroupKey(j.workflowPath, parsed.group, j.osFamily);
      const slot = groups.get(gk) ?? {
        workflow: j.workflowPath,
        group: parsed.group,
        osFamily: j.osFamily,
        classification: parsed.classification,
        byShard: new Map<string, number[]>(),
        sampleRuns: new Set<number>(),
        sampleHeads: new Set<string>(),
        logicalKeys: new Set<string>(),
      };
      const arr = slot.byShard.get(parsed.shardLabel) ?? [];
      arr.push(j.breakdown.active_s);
      slot.byShard.set(parsed.shardLabel, arr);
      slot.sampleRuns.add(run.runId);
      slot.sampleHeads.add(headKeyOf(run));
      slot.logicalKeys.add(j.logicalKey);
      groups.set(gk, slot);
    }
  }

  const shardGroups: SpeedShardGroup[] = [];
  const shardMembers = new Map<string, ShardGroupMembers>();
  for (const slot of groups.values()) {
    if (slot.byShard.size < 2) continue;
    const shardP50s: Array<{ label: string; p50: number }> = [];
    for (const [label, vals] of slot.byShard.entries()) {
      const med = nearestRankPercentile(vals, 50);
      if (med !== null) shardP50s.push({ label, p50: med });
    }
    if (shardP50s.length < 2) continue;
    shardP50s.sort((a, b) => b.p50 - a.p50 || a.label.localeCompare(b.label));
    const maxP50 = shardP50s[0]!.p50;
    const medianP50 = nearestRankPercentile(shardP50s.map((s) => s.p50), 50) ?? 0;
    const skewRatio = medianP50 > 0 ? Number((maxP50 / medianP50).toFixed(2)) : 1;
    const wastedTail = Number(Math.max(0, maxP50 - medianP50).toFixed(2));
    shardMembers.set(shardGroupKey(slot.workflow, slot.group, slot.osFamily), {
      logicalKeys: slot.logicalKeys,
      headCount: slot.sampleHeads.size,
    });
    shardGroups.push({
      workflow: slot.workflow,
      group: slot.group,
      os_family: slot.osFamily,
      shard_count: shardP50s.length,
      classification: slot.classification,
      max_shard_p50_s: maxP50,
      median_shard_p50_s: medianP50,
      skew_ratio_p50: skewRatio,
      wasted_tail_p50_s: wastedTail,
      slowest_shard: shardP50s[0]!.label,
      sample_count: slot.sampleRuns.size,
    });
  }
  shardGroups.sort((a, b) => b.wasted_tail_p50_s - a.wasted_tail_p50_s || b.skew_ratio_p50 - a.skew_ratio_p50 || a.group.localeCompare(b.group));
  return { shardGroups, shardedLogicalKeys, shardMembers };
}

/**
 * Logical jobs on the measured critical path, per run. A job counts only in the workflow run its
 * PR commit finished on, and only when the workflow file matched the run's commit, so the job
 * order is known.
 */
export function criticalLogicalKeysByRun(runs: AnalyzedRunRecord[], controllingRunIds: Set<number>): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>();
  for (const run of runs) {
    if (!run.yamlVerified || run.gatingNodes.length === 0 || !controllingRunIds.has(run.runId)) continue;
    const critical = solveDagCriticalPath(run.gatingNodes, run.preds).criticalNodeIds;
    out.set(run.runId, new Set(run.jobs.filter((j) => j.isGating && critical.has(j.node.id)).map((j) => j.logicalKey)));
  }
  return out;
}

function detectUnshardedLongPoleFindings(
  runs: AnalyzedRunRecord[],
  shardedLogicalKeys: Set<string>,
  thresholds: ResolvedThresholds,
  fpPrefix: string,
  criticalByRun: Map<number, Set<string>>,
): Finding[] {
  const byLogical = new Map<string, {
    workflow: string;
    jobName: string;
    byRun: Map<number, { maxActive: number; maxSetup: number | null }>;
    heads: Set<string>;
    rate: number | null;
    paid: boolean;
    yamlJobId?: string;
  }>();
  for (const run of runs) {
    for (const j of run.jobs) {
      if (!j.isGating || j.breakdown.active_s === null || shardedLogicalKeys.has(j.logicalKey)) continue;
      const slot = byLogical.get(j.logicalKey) ?? {
        workflow: j.workflowPath,
        jobName: j.yamlUnique && j.yamlJob ? j.yamlJob.id : j.jobName,
        byRun: new Map(),
        heads: new Set<string>(),
        rate: j.ratePerMinUsd,
        paid: j.isPaidOnRepo,
        yamlJobId: j.yamlUnique && j.yamlJob ? j.yamlJob.id : undefined,
      };
      if (slot.rate === null && j.ratePerMinUsd !== null) slot.rate = j.ratePerMinUsd;
      const prevRun = slot.byRun.get(run.runId);
      if (!prevRun || j.breakdown.active_s > prevRun.maxActive) {
        slot.byRun.set(run.runId, { maxActive: j.breakdown.active_s, maxSetup: j.breakdown.setup_s });
      }
      slot.heads.add(headKeyOf(run));
      byLogical.set(j.logicalKey, slot);
    }
  }

  const findings: Finding[] = [];
  const unshardedHighS = Math.max(180, 2 * thresholds.long_pole_unsharded_p50_s);
  for (const [logicalKey, slot] of [...byLogical.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    // The sample floor counts distinct PR commits: re-running one commit five times is one sample.
    if (slot.heads.size < thresholds.min_speed_samples) continue;
    const activeVals = [...slot.byRun.values()].map((v) => v.maxActive);
    const setupVals = [...slot.byRun.values()].map((v) => v.maxSetup).filter((v): v is number => v !== null);
    const p50 = nearestRankPercentile(activeVals, 50) ?? 0;
    if (p50 <= thresholds.long_pole_unsharded_p50_s) continue;
    const setupP50 = nearestRankPercentile(setupVals, 50) ?? 0;
    const runPart = Math.max(0, p50 - setupP50);
    const criticalRuns = [...slot.byRun.keys()].filter((runId) => criticalByRun.get(runId)?.has(logicalKey)).length;
    const deltaMin = Number((setupP50 / 60).toFixed(2));
    const deltaUsd = slot.paid ? (slot.rate !== null ? Number((deltaMin * slot.rate).toFixed(4)) : undefined) : 0;
    const sev: Finding['severity'] = p50 >= unshardedHighS && criticalRuns > 0 ? 'high' : 'medium';
    findings.push({
      id: 'CI-13',
      fingerprint: `${fpPrefix}${slot.workflow}:unsharded:${slot.yamlJobId ?? slot.jobName}`,
      severity: sev,
      status: 'open',
      category: 'unsharded-long-pole',
      title: `Unsharded PR job "${slot.jobName}" p50 ${p50}s exceeds ${thresholds.long_pole_unsharded_p50_s}s`,
      file: slot.workflow,
      key_path: slot.yamlJobId ? `jobs.${slot.yamlJobId}` : `workflow:${slot.workflow}`,
      evidence: `PR-gating job "${slot.jobName}" ran unsharded across ${slot.byRun.size} green runs on ${slot.heads.size} commits at p50 ${p50}s (setup ~${setupP50}s, running ~${runPart.toFixed(1)}s; on the measured critical path in ${criticalRuns} of those runs).`,
      recommendation: `Split "${slot.jobName}" into 2-4 balanced shards (adding ~${deltaMin} extra setup runner-min per added shard) or optimize its slowest steps.`,
      estimated_delta_runner_min: deltaMin,
      ...(deltaUsd !== undefined ? { estimated_delta_usd: deltaUsd } : {}),
    });
  }
  return findings;
}

/** Build explicit-axis / config-grouped shard skew diagnostics and CI-13 findings. */
export function evaluateShardGroupsAndCi13(p: {
  repo: string;
  runs: AnalyzedRunRecord[];
  thresholds: ResolvedThresholds;
  configShardGroups?: Record<string, string[]>;
  samplingBasis: 'focused_pr' | 'opportunistic_run_sample';
  scopeRepoInFp: boolean;
  criticalByRun: Map<number, Set<string>>;
}): {
  shardGroups: SpeedShardGroup[];
  findings: Finding[];
  summary: CheckSummary;
  shardedLogicalKeys: Set<string>;
  shardMembers: Map<string, ShardGroupMembers>;
} {
  const { shardGroups, shardedLogicalKeys, shardMembers } = collectExplicitShardGroups(p.runs, p.configShardGroups);
  // A PR commit is one sample however many workflows ran on it and however often it was re-run.
  const headCount = distinctHeadCount(p.runs);
  if (headCount < p.thresholds.min_speed_samples) {
    const basisNote = p.samplingBasis === 'opportunistic_run_sample'
      ? `Opportunistic run sample had ${headCount}/${p.thresholds.min_speed_samples} green attempt-1 PR head(s); run \`gstack-ci-audit speed\` for focused p50/p95 profiling.`
      : `Only ${headCount}/${p.thresholds.min_speed_samples} green attempt-1 PR head(s) in window; widen --days or --runs.`;
    return { shardGroups, findings: [], summary: { id: 'CI-13', status: 'unverified', findings_count: 0, note: basisNote }, shardedLogicalKeys, shardMembers };
  }

  const findings: Finding[] = [];
  const fpPrefix = p.scopeRepoInFp ? `CI-13:${p.repo}:` : 'CI-13:';
  const skewHighRatio = Math.max(2.0, p.thresholds.shard_skew_max + 0.5);

  for (const sg of shardGroups) {
    const members = shardMembers.get(shardGroupKey(sg.workflow, sg.group, sg.os_family));
    if (!members || members.headCount < p.thresholds.min_speed_samples) continue;
    if (sg.skew_ratio_p50 <= p.thresholds.shard_skew_max || sg.wasted_tail_p50_s < p.thresholds.shard_skew_min_tail_s) continue;
    findings.push({
      id: 'CI-13',
      fingerprint: `${fpPrefix}${sg.workflow}:shard-skew:${sg.group}:${sg.os_family}`,
      severity: sg.skew_ratio_p50 >= skewHighRatio && sg.wasted_tail_p50_s >= 30 ? 'high' : 'medium',
      status: 'open',
      category: 'shard-skew',
      title: `Shard skew ${sg.skew_ratio_p50}x in "${sg.group}" (${sg.os_family}, +${sg.wasted_tail_p50_s}s tail)`,
      file: sg.workflow,
      key_path: `workflow:${sg.workflow}:shards:${sg.group}`,
      evidence: `${sg.shard_count} ${sg.os_family} shards across ${sg.sample_count} green runs on ${members.headCount} commits: slowest "${sg.slowest_shard}" p50 ${sg.max_shard_p50_s}s vs median ${sg.median_shard_p50_s}s (${sg.skew_ratio_p50}x > ${p.thresholds.shard_skew_max}x; tail ${sg.wasted_tail_p50_s}s >= ${p.thresholds.shard_skew_min_tail_s}s).`,
      recommendation: 'Rebalance test shards by historical duration (longest-processing-time first) or split the slowest test files out of the heavy shard.',
    });
  }
  findings.push(...detectUnshardedLongPoleFindings(p.runs, shardedLogicalKeys, p.thresholds, fpPrefix, p.criticalByRun));

  return {
    shardGroups,
    findings,
    summary: { id: 'CI-13', status: findings.length > 0 ? 'findings' : 'pass', findings_count: findings.length },
    shardedLogicalKeys,
    shardMembers,
  };
}

/** Seconds a Post-cache step must run to count as a cache save instead of a no-op cleanup. */
const CACHE_SAVE_MIN_S = 2;

interface CacheRunObservation {
  activeS: number;
  restoreS: number;
  saveS: number;
}

interface CacheStepTracker {
  workflow: string;
  jobLabel: string;
  yamlJobId?: string;
  stepName: string;
  /** One observation per distinct run (its slowest leg), so matrix legs never count as separate runs. */
  byRun: Map<number, CacheRunObservation>;
  heads: Set<string>;
}

/**
 * Collect per-run cache-step observations for runtime CI-14 and compute matched
 * (repo, workflowPath, jobId) suppression keys for static CI-14.
 */
function collectCacheTrackers(repo: string, runs: AnalyzedRunRecord[], minSpeedSamples: number) {
  const suppressedStaticKeys = new Set<string>();
  // Aggregate install observations per distinct runId (never counting matrix legs as independent runs).
  const installByYamlJob = new Map<string, Map<number, { allComplete: boolean; sawInstall: boolean; maxInstallS: number }>>();
  const cacheTrackers = new Map<string, CacheStepTracker>();

  for (const run of runs) {
    for (const j of run.jobs) {
      if (!j.isGating) continue;
      if (j.yamlUnique && j.yamlJob) {
        const key = ci14StaticJobKey(repo, j.workflowPath, j.yamlJob.id);
        const byRun = installByYamlJob.get(key) ?? new Map<number, { allComplete: boolean; sawInstall: boolean; maxInstallS: number }>();
        const entry = byRun.get(run.runId) ?? { allComplete: true, sawInstall: false, maxInstallS: 0 };
        if (!j.breakdown.stepBreakdownAvailable) {
          entry.allComplete = false;
        } else if (j.breakdown.sawInstallStep) {
          entry.sawInstall = true;
          if (j.breakdown.install_s > entry.maxInstallS) entry.maxInstallS = j.breakdown.install_s;
        }
        byRun.set(run.runId, entry);
        installByYamlJob.set(key, byRun);
      }
      if (!j.breakdown.stepBreakdownAvailable) continue;

      const stripPost = (name: string) => name.replace(/^Post\s+/i, '').toLowerCase();
      const cacheSaveSteps = j.breakdown.steps.filter((s) => s.bucket === 'cache_save');
      const cacheRestoreSteps = j.breakdown.steps.filter((s) => s.bucket === 'cache_restore');
      const jobLabel = j.yamlUnique && j.yamlJob ? j.yamlJob.id : j.jobName;
      const stepNames = new Set<string>([
        ...cacheRestoreSteps.map((s) => s.name),
        ...cacheSaveSteps.map((s) => s.name.replace(/^Post\s+/i, '')),
      ]);

      for (const stName of stepNames) {
        const lower = stName.toLowerCase();
        const tk = `${j.workflowPath}::${jobLabel}::${lower}`;
        const tr = cacheTrackers.get(tk) ?? {
          workflow: j.workflowPath,
          jobLabel,
          yamlJobId: j.yamlUnique && j.yamlJob ? j.yamlJob.id : undefined,
          stepName: stName,
          byRun: new Map<number, CacheRunObservation>(),
          heads: new Set<string>(),
        };
        tr.heads.add(headKeyOf(run));
        const activeS = j.breakdown.active_s ?? 0;
        const prev = tr.byRun.get(run.runId);
        if (!prev || activeS > prev.activeS) {
          tr.byRun.set(run.runId, {
            activeS,
            restoreS: cacheRestoreSteps.filter((s) => s.name.toLowerCase() === lower).reduce((a, b) => a + b.duration_s, 0),
            saveS: cacheSaveSteps.filter((s) => stripPost(s.name) === lower).reduce((a, b) => a + b.duration_s, 0),
          });
        }
        cacheTrackers.set(tk, tr);
      }
    }
  }

  for (const [key, byRun] of installByYamlJob.entries()) {
    if (byRun.size < minSpeedSamples) continue;
    const entries = [...byRun.values()];
    if (!entries.every((e) => e.allComplete)) continue;
    const observedVals = entries.filter((e) => e.sawInstall).map((e) => e.maxInstallS);
    if (observedVals.length >= minSpeedSamples && (nearestRankPercentile(observedVals, 50) ?? Number.POSITIVE_INFINITY) < 15) {
      suppressedStaticKeys.add(key);
    }
  }
  return { suppressedStaticKeys, cacheTrackers };
}

/**
 * Runtime CI-14 reports measured cache-step durations only. Step timings cannot show whether a
 * restore was a hit or a miss (a restore-only step never saves), so no hit rate and no verdict
 * on whether a cache pays for itself is derived from them.
 */
export function evaluateRuntimeCi14(p: {
  repo: string;
  runs: AnalyzedRunRecord[];
  thresholds: ResolvedThresholds;
  ci03cCoveredJobs: Set<string>;
  scopeRepoInFp: boolean;
}): {
  findings: Finding[];
  cacheLeads: SpeedCacheLead[];
  suppressedStaticKeys: Set<string>;
} {
  const { suppressedStaticKeys, cacheTrackers } = collectCacheTrackers(p.repo, p.runs, p.thresholds.min_speed_samples);

  const findings: Finding[] = [];
  const cacheLeads: SpeedCacheLead[] = [];
  const fpPrefix = p.scopeRepoInFp ? `CI-14:${p.repo}:` : 'CI-14:';

  for (const tr of [...cacheTrackers.values()].sort((a, b) => a.workflow.localeCompare(b.workflow) || a.jobLabel.localeCompare(b.jobLabel) || a.stepName.localeCompare(b.stepName))) {
    const obs = [...tr.byRun.values()];
    const totalRuns = obs.length;
    if (tr.heads.size < p.thresholds.min_speed_samples) continue;
    const saves = obs.filter((o) => o.saveS >= CACHE_SAVE_MIN_S);
    const saveShare = saves.length / totalRuns;
    const saveP50 = nearestRankPercentile(saves.map((o) => o.saveS), 50) ?? 0;
    const restoreP50 = nearestRankPercentile(obs.filter((o) => o.restoreS > 0).map((o) => o.restoreS), 50) ?? 0;
    const stepSlug = tr.stepName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
    const ci03cDupKey = `${tr.workflow}::${tr.yamlJobId ?? tr.jobLabel}`.toLowerCase();

    // (a) PR-blocking cache-save tax (deduplicated against CI-03c).
    if (saveShare >= 0.5 && saveP50 >= p.thresholds.cache_save_pr_max_s && !p.ci03cCoveredJobs.has(ci03cDupKey)) {
      findings.push({
        id: 'CI-14',
        fingerprint: `${fpPrefix}${tr.workflow}:jobs.${tr.jobLabel}:${stepSlug}:save-tax`,
        severity: 'medium',
        status: 'open',
        category: 'cache-save-tax',
        title: `PR-blocking cache save "${tr.stepName}" takes ${saveP50}s on ${Math.round(saveShare * 100)}% of PR runs`,
        file: tr.workflow,
        key_path: `jobs.${tr.jobLabel}`,
        evidence: `The cache save for step "${tr.stepName}" in "${tr.jobLabel}" ran on ${saves.length}/${totalRuns} PR runs at p50 ${saveP50}s (>= ${p.thresholds.cache_save_pr_max_s}s).`,
        recommendation: 'Use actions/cache/restore on PR runs and populate the cache only on main/default-branch runs so PRs never pay cache-upload latency.',
      });
    }

    // (b) Slow restore: an advisory lead only, never a verdict on the cache.
    if (restoreP50 >= p.thresholds.cache_overhead_min_s) {
      const note = `Restore p50 ${restoreP50}s across ${totalRuns} PR runs. Step timings do not show cache hits or misses, so this audit cannot tell whether the cache pays for itself; benchmark a cold run before changing it.`;
      cacheLeads.push({ workflow: tr.workflow, job: tr.jobLabel, step: tr.stepName, cache_p50_s: restoreP50, save_p50_s: saves.length > 0 ? saveP50 : null, note });
      // Non-blocking candidate lead (excluded from findingsTriggerFailOn so --fail-on medium stays green).
      findings.push({
        id: 'CI-14',
        fingerprint: `${fpPrefix}${tr.workflow}:jobs.${tr.jobLabel}:${stepSlug}:warm-cache-lead`,
        severity: 'medium',
        status: 'candidate',
        category: 'cache-overhead-lead',
        title: `Advisory cache lead: "${tr.stepName}" restore p50 ${restoreP50}s in "${tr.jobLabel}" (unverified without cold baseline)`,
        file: tr.workflow,
        key_path: `jobs.${tr.jobLabel}`,
        evidence: note,
        recommendation: 'Benchmark one cold run before changing or removing this cache; healthy caches can still take >15s to restore large artifacts (e.g. browser binaries).',
      });
    }
  }

  return { findings, cacheLeads, suppressedStaticKeys };
}

/** Neutral queue-wait diagnostic (gating jobs only, >=5 distinct heads, zero vendor names). */
export function evaluateQueueWait(
  runs: AnalyzedRunRecord[],
  thresholds: ResolvedThresholds,
): SpeedQueueWait {
  const waits: number[] = [];
  const elevatedHeads = new Set<string>();
  let policyWaitDetected = false;

  for (const run of runs) {
    if (run.hasPolicyWait) policyWaitDetected = true;
    for (const j of run.jobs) {
      if (!j.isGating || j.breakdown.waiting_s === null) continue;
      waits.push(j.breakdown.waiting_s);
      if (j.breakdown.waiting_s > thresholds.queue_wait_p95_max_s && run.headSha) {
        elevatedHeads.add(run.headSha);
      }
    }
  }

  const p50 = nearestRankPercentile(waits, 50);
  const p95 = nearestRankPercentile(waits, 95);
  const elevated = p95 !== null && p95 > thresholds.queue_wait_p95_max_s && elevatedHeads.size >= 5;

  let note: string;
  if (waits.length === 0) {
    note = 'No job created_at/started_at queue timestamps were available for PR-gating jobs.';
  } else if (elevated) {
    note = policyWaitDetected
      ? `Elevated queue wait (p95 ${p95}s > ${thresholds.queue_wait_p95_max_s}s across ${elevatedHeads.size} distinct PR heads). Matrix max-parallel or workflow concurrency limits were observed in this cohort; separate policy queueing from runner capacity before scaling runners.`
      : `Elevated queue wait (p95 ${p95}s > ${thresholds.queue_wait_p95_max_s}s across ${elevatedHeads.size} distinct PR heads). Runner capacity or account concurrency limits cannot be separated from timestamps alone; inspect concurrent job peaks before changing runner capacity.`;
  } else if (p95 !== null && p95 > thresholds.queue_wait_p95_max_s) {
    note = `Queue wait p95 (${p95}s) exceeded ${thresholds.queue_wait_p95_max_s}s, but only ${elevatedHeads.size} distinct PR head(s) were affected (requires >=5 distinct heads to classify as elevated).`;
  } else {
    note = `PR-gating queue wait is within threshold (p50 ${p50}s, p95 ${p95}s <= ${thresholds.queue_wait_p95_max_s}s; ${elevatedHeads.size} head(s) above threshold).`;
  }

  return {
    waiting_p50_s: p50,
    waiting_p95_s: p95,
    distinct_heads_affected: elevatedHeads.size,
    gating_jobs_sampled: waits.length,
    elevated,
    policy_wait_detected: policyWaitDetected,
    note,
  };
}

function collectBottleneckSlots(runs: AnalyzedRunRecord[], criticalByRun: Map<number, Set<string>>) {
  const byLogical = new Map<string, {
    workflow: string;
    job: string;
    jobId?: string;
    activeVals: number[];
    setupVals: number[];
    runningVals: number[];
    steps: StepDurationSample[];
    criticalCount: number;
    runCount: number;
  }>();

  for (const run of runs) {
    const criticalInRun = criticalByRun.get(run.runId);
    const seenInRun = new Set<string>();
    for (const j of run.jobs) {
      if (j.breakdown.active_s === null) continue;
      const slot = byLogical.get(j.logicalKey) ?? {
        workflow: j.workflowPath,
        job: j.yamlUnique && j.yamlJob ? j.yamlJob.id : j.jobName,
        jobId: j.yamlUnique && j.yamlJob ? j.yamlJob.id : undefined,
        activeVals: [],
        setupVals: [],
        runningVals: [],
        steps: [],
        criticalCount: 0,
        runCount: 0,
      };
      slot.activeVals.push(j.breakdown.active_s);
      if (j.breakdown.setup_s !== null) slot.setupVals.push(j.breakdown.setup_s);
      if (j.breakdown.running_s !== null) slot.runningVals.push(j.breakdown.running_s);
      slot.steps.push(...j.breakdown.steps);
      if (!seenInRun.has(j.logicalKey)) {
        seenInRun.add(j.logicalKey);
        slot.runCount++;
        if (criticalInRun?.has(j.logicalKey)) slot.criticalCount++;
      }
      byLogical.set(j.logicalKey, slot);
    }
  }
  return byLogical;
}

/** Rank PR bottlenecks by how often each job lay on the measured critical path, then by active time. */
export function buildRankedBottlenecks(p: {
  runs: AnalyzedRunRecord[];
  shardedLogicalKeys: Set<string>;
  shardGroups: SpeedShardGroup[];
  shardMembers: Map<string, ShardGroupMembers>;
  thresholds: ResolvedThresholds;
  criticalByRun: Map<number, Set<string>>;
}): { bottlenecks: SpeedBottleneck[]; topSteps: SpeedStepHotspot[] } {
  const byLogical = collectBottleneckSlots(p.runs, p.criticalByRun);
  const membersOf = (sg: SpeedShardGroup) => p.shardMembers.get(shardGroupKey(sg.workflow, sg.group, sg.os_family));

  const bottlenecks: SpeedBottleneck[] = [];
  for (const [logicalKey, slot] of byLogical.entries()) {
    const activeP50 = nearestRankPercentile(slot.activeVals, 50) ?? 0;
    const activeP95 = nearestRankPercentile(slot.activeVals, 95) ?? activeP50;
    const setupP50 = nearestRankPercentile(slot.setupVals, 50);
    const runningP50 = nearestRankPercentile(slot.runningVals, 50);
    const isSharded = p.shardedLogicalKeys.has(logicalKey);
    // shardGroups is sorted worst tail first, so a job spanning several groups takes its worst one.
    const skewHit = p.shardGroups.find((sg) => membersOf(sg)?.logicalKeys.has(logicalKey));

    let lever = 'optimize slowest steps';
    let checkId: CheckId | undefined;
    if (skewHit && skewHit.skew_ratio_p50 > p.thresholds.shard_skew_max && skewHit.wasted_tail_p50_s >= p.thresholds.shard_skew_min_tail_s) {
      lever = `rebalance ${skewHit.shard_count} shards (${skewHit.skew_ratio_p50}x skew)`;
      checkId = 'CI-13';
    } else if (!isSharded && activeP50 > p.thresholds.long_pole_unsharded_p50_s) {
      lever = 'shard job (2x) or split slow tests';
      checkId = 'CI-13';
    } else if (setupP50 !== null && setupP50 >= 20 && setupP50 >= activeP50 * 0.35) {
      lever = 'trim checkout/install/cache setup overhead';
      checkId = 'CI-14';
    }

    const critShare = slot.runCount > 0 ? Number(((slot.criticalCount / slot.runCount) * 100).toFixed(1)) : 0;
    bottlenecks.push({
      rank: 0,
      workflow: slot.workflow,
      job: slot.job,
      job_id: slot.jobId,
      critical_path_share_pct: critShare,
      active_p50_s: activeP50,
      active_p95_s: activeP95,
      setup_p50_s: setupP50,
      running_p50_s: runningP50,
      on_critical_path: slot.criticalCount > 0,
      lever,
      check_id: checkId,
      top_steps: aggregateTopSteps(slot.steps, activeP50, 6),
      sample_count: slot.activeVals.length,
    });
  }

  bottlenecks.sort((a, b) =>
    b.critical_path_share_pct - a.critical_path_share_pct ||
    b.active_p50_s - a.active_p50_s ||
    a.job.localeCompare(b.job),
  );
  const top = bottlenecks.slice(0, 10).map((b, i) => ({ ...b, rank: i + 1 }));
  const topSteps = top[0]?.top_steps ?? [];
  return { bottlenecks: top, topSteps };
}
