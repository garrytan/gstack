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
  activeOverrides?: Map<string, number>,
): DagSolveResult {
  const nodeMap = new Map<string, DagJobNode>(gatingNodes.map((n) => [n.id, n]));
  const finishTimes = new Map<string, number>();
  const criticalPred = new Map<string, string[]>();
  const visiting = new Set<string>();
  let hasCycle = false;

  const effDur = (n: DagJobNode): number => {
    const act = activeOverrides?.has(n.id) ? activeOverrides.get(n.id)! : n.activeS;
    return Math.max(0, act) + Math.max(0, n.waitingS);
  };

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

/**
 * Evaluate exact per-run counterfactual critical-path savings for the nodes isTarget selects.
 * Supports either per-node local reductions or work-conserving shard rebalancing (averaging
 * total work across shards in the run so savings never exceed max_shard - mean_shard).
 */
export function evaluateRunCounterfactual(
  gatingNodes: DagJobNode[],
  preds: Map<string, string[]>,
  isTarget: (node: DagJobNode) => boolean,
  localReductionFn: (node: DagJobNode) => number,
  opts?: { rebalanceShards?: boolean },
): { criticalPathSavedS: number; jobLocalSavedS: number; onCriticalPath: boolean } {
  if (gatingNodes.length === 0) {
    return { criticalPathSavedS: 0, jobLocalSavedS: 0, onCriticalPath: false };
  }
  const base = solveDagCriticalPath(gatingNodes, preds);
  const matching = gatingNodes.filter(isTarget);
  if (matching.length === 0) {
    return { criticalPathSavedS: 0, jobLocalSavedS: 0, onCriticalPath: false };
  }

  const onCriticalPath = matching.some((n) => base.criticalNodeIds.has(n.id));
  const overrides = new Map<string, number>();
  let maxLocalSaved = 0;

  if (opts?.rebalanceShards && matching.length >= 2) {
    const totalWork = matching.reduce((s, n) => s + Math.max(0, n.activeS), 0);
    const balancedS = totalWork / matching.length;
    const maxShardS = Math.max(...matching.map((n) => Math.max(0, n.activeS)));
    maxLocalSaved = Math.max(0, maxShardS - balancedS);
    for (const n of matching) overrides.set(n.id, balancedS);
  } else {
    for (const n of matching) {
      const red = Math.max(0, Math.min(n.activeS, localReductionFn(n)));
      if (red > maxLocalSaved) maxLocalSaved = red;
      overrides.set(n.id, Math.max(0, n.activeS - red));
    }
  }

  const after = solveDagCriticalPath(gatingNodes, preds, overrides);
  const criticalPathSavedS = Math.max(0, base.spanS - after.spanS);
  return {
    criticalPathSavedS: Number(criticalPathSavedS.toFixed(2)),
    jobLocalSavedS: Number(maxLocalSaved.toFixed(2)),
    onCriticalPath,
  };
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
      const ctrl = cluster.reduce((best, cur) =>
        cur.wallS > best.wallS
          || (cur.wallS === best.wallS && (cur.workflowPath.localeCompare(best.workflowPath) < 0 || cur.runId < best.runId))
          ? cur
          : best,
      );
      let spanS = ctrl.wallS;
      if (ctrl.originMs !== null && ctrl.endMs !== null) {
        let waveStart = ctrl.originMs;
        let waveEnd = ctrl.endMs;
        let changed = true;
        while (changed) {
          changed = false;
          for (const r of cluster) {
            if (r.originMs === null || r.endMs === null) continue;
            if (r.originMs <= waveEnd + WAVE_OVERLAP_TOLERANCE_MS && r.endMs >= waveStart - WAVE_OVERLAP_TOLERANCE_MS) {
              if (r.originMs < waveStart) { waveStart = r.originMs; changed = true; }
              if (r.endMs > waveEnd) { waveEnd = r.endMs; changed = true; }
            }
          }
        }
        const observedSpanS = Math.max(0, (waveEnd - waveStart) / 1000);
        if (observedSpanS > spanS) spanS = observedSpanS;
      }
      waves.push({
        headKey,
        wallS: Number(spanS.toFixed(2)),
        controllingRun: ctrl,
        runs: cluster,
      });
    }
  }
  return waves;
}

/**
 * Longest wall time among the other workflow runs in each run's PR head wave (0 when the run
 * is alone). A PR waits for its slowest workflow, so shortening a run only shortens the PR
 * down to this floor.
 */
export function siblingWaveWallByRun<T extends HeadWaveRunLike>(runs: T[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const wave of aggregateHeadWaves(runs)) {
    for (const run of wave.runs) {
      let sibling = 0;
      for (const other of wave.runs) {
        if (other !== run && other.wallS > sibling) sibling = other.wallS;
      }
      out.set(run.runId, sibling);
    }
  }
  return out;
}
