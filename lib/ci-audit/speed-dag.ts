import type { HistoryRun } from '../github-actions-history';
import { parseEpochMs } from '../github-actions-normalize';
import { isDeployOrReleaseJob } from './checks/pr-scope';
import type { ParsedWorkflow, WorkflowJob } from './yaml';

export interface DagJobNode {
  id: string;
  workflowPath: string;
  jobName: string;
  yamlJobId: string | null;
  logicalKey: string;
  activeS: number;
  waitingS: number;
  setupS: number | null;
  runningS: number | null;
  startMs: number | null;
  endMs: number | null;
  needsYamlIds: string[];
  isGating: boolean;
  isPaidOnRepo: boolean;
  ratePerMinUsd: number | null;
}

const ADVISORY_JOB_RE = /\b(?:learning(?:[- ]only)?|advisory|telemetry|nightly|shadow|dry[- ]?run)\b/i;

function isNonGatingJob(job: WorkflowJob): boolean {
  if (job.continueOnError === true || job.continueOnError === 'true') return true;
  if (isDeployOrReleaseJob(job)) return true;
  if (ADVISORY_JOB_RE.test(job.id) || (job.name && ADVISORY_JOB_RE.test(job.name))) return true;
  return false;
}

/**
 * Identify gating YAML job IDs by retaining every non-advisory terminal job and
 * its transitive needs ancestors (so independent required checks are never dropped).
 * hasTerminalAggregator is true only when all gating jobs converge into a single gate aggregator.
 */
export function identifyGatingYamlJobIds(wf: ParsedWorkflow): {
  gatingIds: Set<string>;
  hasTerminalAggregator: boolean;
} {
  const jobs = Object.values(wf.jobs);
  const gatingCandidates = jobs.filter((j) => !isNonGatingJob(j));
  if (gatingCandidates.length === 0) {
    return { gatingIds: new Set<string>(), hasTerminalAggregator: false };
  }

  const dependedOn = new Set<string>();
  for (const j of gatingCandidates) {
    for (const n of j.needs) dependedOn.add(n);
  }

  // Keep every non-advisory terminal job so independent checks (e.g. integration alongside package) stay in scope.
  // Once a terminal is selected, retain ALL transitive needs ancestors (even advisory/continue-on-error ones)
  // because GitHub Actions still waits for explicit needs dependencies to finish before starting the terminal.
  const terminals = gatingCandidates.filter((j) => !dependedOn.has(j.id));
  const roots = terminals.length > 0 ? terminals : gatingCandidates;
  const gatingIds = new Set<string>();
  const stack = roots.map((t) => t.id);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (gatingIds.has(id)) continue;
    if (!Object.hasOwn(wf.jobs, id)) continue;
    const job = wf.jobs[id];
    if (!job) continue;
    gatingIds.add(id);
    for (const needId of job.needs) {
      if (!gatingIds.has(needId)) stack.push(needId);
    }
  }
  const hasTerminalAggregator = terminals.length === 1 && terminals[0]!.needs.length >= 2;
  return { gatingIds, hasTerminalAggregator };
}

/** Build predecessor adjacency list resolving each YAML needs ID to all matching runtime shards. */
export function buildDagPredecessors(nodes: DagJobNode[]): Map<string, string[]> {
  const byYamlId = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.yamlJobId) continue;
    const arr = byYamlId.get(n.yamlJobId) ?? [];
    arr.push(n.id);
    byYamlId.set(n.yamlJobId, arr);
  }
  const preds = new Map<string, string[]>();
  for (const n of nodes) {
    const resolved: string[] = [];
    for (const needId of n.needsYamlIds) {
      const matches = byYamlId.get(needId);
      if (matches) {
        for (const mId of matches) {
          if (mId !== n.id) resolved.push(mId);
        }
      }
    }
    preds.set(n.id, resolved);
  }
  return preds;
}

export interface DagSolveResult {
  spanS: number;
  criticalNodeIds: Set<string>;
  singleCriticalPathNodeIds: Set<string>;
  finishTimes: Map<string, number>;
  hasCycle: boolean;
}

/**
 * Cycle-safe longest-path DAG solver. Computes total gate completion time and
 * the set of nodes lying on a critical path.
 */
export function solveDagCriticalPath(
  gatingNodes: DagJobNode[],
  preds: Map<string, string[]>,
): DagSolveResult {
  const nodeMap = new Map<string, DagJobNode>(gatingNodes.map((n) => [n.id, n]));
  const finishTimes = new Map<string, number>();
  const criticalPred = new Map<string, string[]>();
  const visiting = new Set<string>();
  let hasCycle = false;

  const effDur = (n: DagJobNode): number => Math.max(0, n.activeS) + Math.max(0, n.waitingS);

  const dfs = (id: string): number => {
    const cached = finishTimes.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) {
      hasCycle = true;
      return 0; // Break cycles safely without infinite recursion.
    }
    const node = nodeMap.get(id);
    if (!node) return 0;
    visiting.add(id);

    let maxPred = 0;
    const bestPreds: string[] = [];
    for (const pId of preds.get(id) ?? []) {
      if (!nodeMap.has(pId)) continue;
      if (visiting.has(pId)) {
        hasCycle = true;
        continue;
      }
      const pFin = dfs(pId);
      if (pFin > maxPred + 1e-6) {
        maxPred = pFin;
        bestPreds.length = 0;
        bestPreds.push(pId);
      } else if (Math.abs(pFin - maxPred) <= 1e-6 && pFin > 0) {
        bestPreds.push(pId);
      }
    }
    visiting.delete(id);
    const fin = maxPred + effDur(node);
    finishTimes.set(id, fin);
    criticalPred.set(id, bestPreds);
    return fin;
  };

  let spanS = 0;
  for (const n of gatingNodes) {
    const fin = dfs(n.id);
    if (fin > spanS) spanS = fin;
  }

  // Backtrack from every terminal node achieving spanS to mark all critical-path nodes.
  const criticalNodeIds = new Set<string>();
  const terminalCritIds: string[] = [];
  const stack: string[] = [];
  for (const n of gatingNodes) {
    if (spanS > 0 && Math.abs((finishTimes.get(n.id) ?? 0) - spanS) <= 0.01) {
      terminalCritIds.push(n.id);
      stack.push(n.id);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (criticalNodeIds.has(cur)) continue;
    criticalNodeIds.add(cur);
    for (const p of criticalPred.get(cur) ?? []) {
      if (!criticalNodeIds.has(p)) stack.push(p);
    }
  }

  // Trace one deterministic realizable critical path so phase sums never double-count parallel ties.
  const singleCriticalPathNodeIds = new Set<string>();
  if (terminalCritIds.length > 0) {
    terminalCritIds.sort();
    let cur: string | undefined = terminalCritIds[0];
    while (cur && !singleCriticalPathNodeIds.has(cur)) {
      singleCriticalPathNodeIds.add(cur);
      const nextPreds = [...(criticalPred.get(cur) ?? [])].sort();
      cur = nextPreds[0];
    }
  }

  return { spanS, criticalNodeIds, singleCriticalPathNodeIds, finishTimes, hasCycle };
}

export interface HeadWaveRunLike {
  runId: number;
  workflowPath: string;
  headSha: string;
  wallS: number;
  originMs: number | null;
  endMs: number | null;
}

export interface AggregatedHeadWave<T extends HeadWaveRunLike> {
  headKey: string;
  wallS: number;
  controllingRun: T;
  runs: T[];
}

const WAVE_OVERLAP_TOLERANCE_MS = 60_000;

/** Among the runs of one wave, the one a PR head waited for: it finished last (the longest when no finish time is known). */
function compareControllingRun(a: HeadWaveRunLike, b: HeadWaveRunLike): number {
  const aEnd = a.endMs ?? Number.NEGATIVE_INFINITY;
  const bEnd = b.endMs ?? Number.NEGATIVE_INFINITY;
  if (aEnd !== bEnd) return bEnd > aEnd ? 1 : -1;
  return b.wallS - a.wallS || a.workflowPath.localeCompare(b.workflowPath) || a.runId - b.runId;
}

/**
 * Aggregate PR workflow runs into per-head completion waves so PR wall-clock percentiles
 * measure what a PR actually waited across concurrent workflows (never pooling a 20s lint
 * workflow beside a 200s test workflow as two separate PR observations).
 */
export function aggregateHeadWaves<T extends HeadWaveRunLike>(runs: T[]): Array<AggregatedHeadWave<T>> {
  const byHead = new Map<string, T[]>();
  for (const r of runs) {
    const key = r.headSha ? r.headSha : `run:${r.runId}`;
    const arr = byHead.get(key) ?? [];
    arr.push(r);
    byHead.set(key, arr);
  }

  const waves: Array<AggregatedHeadWave<T>> = [];
  for (const [headKey, headRuns] of byHead.entries()) {
    if (headRuns.length === 1) {
      const only = headRuns[0]!;
      waves.push({ headKey, wallS: only.wallS, controllingRun: only, runs: headRuns });
      continue;
    }

    const withTimes = headRuns.filter((r) => r.originMs !== null && r.endMs !== null);
    const withoutTimes = headRuns.filter((r) => r.originMs === null || r.endMs === null);
    const clusters: T[][] = [];

    if (withTimes.length > 0) {
      const sorted = [...withTimes].sort((a, b) => a.originMs! - b.originMs! || a.runId - b.runId);
      let cur: T[] = [sorted[0]!];
      let curEnd = sorted[0]!.endMs!;
      const curWfs = new Set<string>([sorted[0]!.workflowPath]);
      for (let i = 1; i < sorted.length; i++) {
        const r = sorted[i]!;
        const overlaps = r.originMs! <= curEnd + WAVE_OVERLAP_TOLERANCE_MS;
        if (overlaps || !curWfs.has(r.workflowPath)) {
          cur.push(r);
          curWfs.add(r.workflowPath);
          if (r.endMs! > curEnd) curEnd = r.endMs!;
        } else {
          clusters.push(cur);
          cur = [r];
          curEnd = r.endMs!;
          curWfs.clear();
          curWfs.add(r.workflowPath);
        }
      }
      clusters.push(cur);
    }
    if (withoutTimes.length > 0) {
      if (clusters.length > 0) clusters[0]!.push(...withoutTimes);
      else clusters.push(withoutTimes);
    }

    for (const cluster of clusters) {
      // Grow the wave from the cluster's longest sampled run over every run that overlaps it. A cluster
      // can also hold a different workflow that ran long after (a labeler on a later PR event): it is
      // outside the wave, so it neither stretches the wall time nor counts as the run the PR waited for.
      const unsampled = (r: T) => ('timingOnly' in r ? 1 : 0);
      const seed = [...cluster].sort((a, b) => unsampled(a) - unsampled(b) || b.wallS - a.wallS || compareControllingRun(a, b))[0]!;
      let ctrl = seed;
      let waveRuns = cluster;
      let spanS = seed.wallS;
      if (seed.originMs !== null && seed.endMs !== null) {
        let waveStart = seed.originMs;
        let waveEnd = seed.endMs;
        const inWave = (r: T) => r.originMs !== null && r.endMs !== null
          && r.originMs <= waveEnd + WAVE_OVERLAP_TOLERANCE_MS && r.endMs >= waveStart - WAVE_OVERLAP_TOLERANCE_MS;
        let changed = true;
        while (changed) {
          changed = false;
          for (const r of cluster) {
            if (!inWave(r)) continue;
            if (r.originMs! < waveStart) { waveStart = r.originMs!; changed = true; }
            if (r.endMs! > waveEnd) { waveEnd = r.endMs!; changed = true; }
          }
        }
        waveRuns = cluster.filter((r) => inWave(r) || r.originMs === null || r.endMs === null);
        ctrl = [...waveRuns].sort(compareControllingRun)[0] ?? seed;
        spanS = Math.max(spanS, (waveEnd - waveStart) / 1000);
      }
      waves.push({
        headKey,
        wallS: Number(spanS.toFixed(2)),
        controllingRun: ctrl,
        runs: waveRuns,
      });
    }
  }
  return waves;
}

/** Distinct PR commits in a run set; a run with no head SHA counts as its own commit. */
export function distinctHeadCount(runs: Array<{ runId: number; headSha: string }>): number {
  return new Set(runs.map((r) => (r.headSha ? r.headSha : `run:${r.runId}`))).size;
}

/** A sibling workflow run known only from the run list: it bounds a commit's wall time but has no job detail. */
export type TimingOnlyRun = HeadWaveRunLike & { timingOnly: true };

export function isAnalyzedWaveRun<T extends HeadWaveRunLike>(run: T | TimingOnlyRun): run is T {
  return !('timingOnly' in run);
}

/**
 * Green sibling workflow runs on the analyzed commits that got no job sample. A PR waits for every
 * workflow on its commit, so leaving these out would understate how long the commit took.
 */
export function collectTimingOnlySiblings(phase1Runs: HistoryRun[], analyzed: HeadWaveRunLike[]): TimingOnlyRun[] {
  const analyzedIds = new Set(analyzed.map((r) => r.runId));
  const analyzedHeads = new Set(analyzed.map((r) => r.headSha).filter(Boolean));
  const out: TimingOnlyRun[] = [];
  for (const r of phase1Runs) {
    if (!r.head_sha || !analyzedHeads.has(r.head_sha) || analyzedIds.has(r.id)) continue;
    // Attempt 1 only, like the analyzed runs: a re-run's list timing describes the re-run, not the first pass.
    if ((r.status && r.status !== 'completed') || r.conclusion !== 'success' || r.run_attempt > 1) continue;
    const originMs = parseEpochMs(r.run_started_at) ?? parseEpochMs(r.created_at);
    const endMs = parseEpochMs(r.updated_at);
    if (originMs === null || endMs === null || endMs < originMs) continue;
    out.push({ timingOnly: true, runId: r.id, workflowPath: r.workflow_path, headSha: r.head_sha, wallS: Number(((endMs - originMs) / 1000).toFixed(2)), originMs, endMs });
  }
  return out;
}

/** Per-commit completion waves over the given analyzed runs plus their timing-only siblings. */
export function headWavesWithSiblings<T extends HeadWaveRunLike>(runs: T[], siblings: TimingOnlyRun[]): Array<AggregatedHeadWave<T | TimingOnlyRun>> {
  const heads = new Set(runs.map((r) => r.headSha).filter(Boolean));
  const waveRuns: Array<T | TimingOnlyRun> = [...runs, ...siblings.filter((s) => heads.has(s.headSha))];
  // A wave holding only timing-only runs (a later re-dispatch, say) is not a sampled commit.
  return aggregateHeadWaves(waveRuns).filter((w) => w.runs.some((r) => isAnalyzedWaveRun<T>(r)));
}
