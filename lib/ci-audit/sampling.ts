import * as crypto from 'node:crypto';
import type { HistoryRun } from '../github-actions-history';
import type { UncoveredRangeSummary } from './types';

export interface StratumSample {
  workflowPath: string;
  stratumSize: number;
  sampledRunIds: number[];
  weight: number;
}

export function expectedAttemptCalls(run: HistoryRun): number {
  return Math.max(1, Number.isFinite(run.run_attempt) ? Math.floor(run.run_attempt) : 1);
}

function hashRunOrderKey(workflowPath: string, stratumIndex: number, run: HistoryRun): string {
  return crypto
    .createHash('sha256')
    .update(`${workflowPath}\0${stratumIndex}\0${run.id}\0${run.created_at}`)
    .digest('hex');
}

function allocateStratumQuotas(bucketSizes: number[], target: number): number[] {
  const total = bucketSizes.reduce((s, n) => s + n, 0);
  if (target >= total) return [...bucketSizes];
  const exact = bucketSizes.map((sz) => (sz / total) * target);
  const alloc = bucketSizes.map((sz, i) => Math.max(1, Math.min(sz, Math.floor(exact[i]!))));
  let sum = alloc.reduce((s, n) => s + n, 0);
  while (sum < target) {
    let bestIdx = -1;
    let bestRem = -1;
    for (let i = 0; i < bucketSizes.length; i++) {
      if (alloc[i]! >= bucketSizes[i]!) continue;
      const rem = exact[i]! - alloc[i]!;
      if (rem > bestRem) { bestRem = rem; bestIdx = i; }
    }
    if (bestIdx < 0) break;
    alloc[bestIdx]!++;
    sum++;
  }
  while (sum > target) {
    let bestIdx = -1;
    let largest = 1;
    for (let i = 0; i < bucketSizes.length; i++) {
      if (alloc[i]! > largest) { largest = alloc[i]!; bestIdx = i; }
    }
    if (bestIdx < 0) break;
    alloc[bestIdx]!--;
    sum--;
  }
  return alloc;
}

export function selectPassABurstRuns(runs: HistoryRun[], maxRuns: number): Set<number> {
  if (runs.length <= maxRuns) return new Set(runs.map((r) => r.id));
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
  const ranked = [...spans].sort((a, b) => {
    const aIn = a.s <= peakT && peakT <= a.e ? 0 : Math.min(Math.abs(a.s - peakT), Math.abs(a.e - peakT));
    const bIn = b.s <= peakT && peakT <= b.e ? 0 : Math.min(Math.abs(b.s - peakT), Math.abs(b.e - peakT));
    return aIn - bIn || a.id - b.id;
  });
  return new Set(ranked.slice(0, maxRuns).map((r) => r.id));
}

export function buildCensusStrata(runs: HistoryRun[]): StratumSample[] {
  const byWf = new Map<string, number[]>();
  for (const r of runs) {
    const list = byWf.get(r.workflow_path) ?? [];
    list.push(r.id);
    byWf.set(r.workflow_path, list);
  }
  return [...byWf.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([workflowPath, ids]) => ({
      workflowPath,
      stratumSize: ids.length,
      sampledRunIds: ids,
      weight: 1,
    }));
}

export function buildPassBStratifiedSample(
  runs: HistoryRun[],
  maxRuns: number,
): { strata: StratumSample[]; weights: Map<number, number> } {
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
    const buckets: HistoryRun[][] = [];
    for (let h = 0; h < numStrata; h++) {
      const lo = Math.floor((h * sorted.length) / numStrata);
      const hi = Math.floor(((h + 1) * sorted.length) / numStrata);
      const bucket = sorted.slice(lo, hi);
      if (bucket.length > 0) buckets.push(bucket);
    }
    const bucketQuotas = totalRuns <= maxRuns
      ? buckets.map((b) => b.length)
      : allocateStratumQuotas(buckets.map((b) => b.length), Math.min(sorted.length, wfQuota));
    for (let h = 0; h < buckets.length; h++) {
      const bucket = buckets[h]!;
      const nH = bucketQuotas[h]!;
      const picked: number[] = [];
      if (nH >= bucket.length) {
        for (const r of bucket) picked.push(r.id);
      } else {
        // Deterministic hash-keyed SRSWOR within chronological stratum prevents aliasing on periodic workloads
        const ranked = bucket
          .map((r) => ({ id: r.id, key: hashRunOrderKey(wfPath, h, r) }))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id - b.id));
        for (let k = 0; k < nH; k++) picked.push(ranked[k]!.id);
      }
      const weight = bucket.length / picked.length;
      strata.push({ workflowPath: wfPath, stratumSize: bucket.length, sampledRunIds: picked, weight });
      for (const id of picked) weights.set(id, weight);
    }
  }
  return { strata, weights };
}

export function interleavePassAAndB(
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

function fitPassBWithinCap(
  allRuns: HistoryRun[],
  maxJobCalls: number,
  callsByRunId: Map<number, number>,
  sumExpectedCalls: (ids: Iterable<number>) => number,
): { strata: StratumSample[]; weights: Map<number, number> } {
  const byWf = new Map<string, HistoryRun[]>();
  for (const r of allRuns) {
    const k = r.workflow_path || r.name || String(r.workflow_id);
    const list = byWf.get(k) ?? [];
    list.push(r);
    byWf.set(k, list);
  }
  const affordableRuns: HistoryRun[] = [];
  const uncoveredStrata: StratumSample[] = [];
  for (const [wf, wfRuns] of [...byWf.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const hasUnaffordable = wfRuns.some((r) => (callsByRunId.get(r.id) ?? 0) > maxJobCalls);
    if (hasUnaffordable) {
      uncoveredStrata.push({ workflowPath: wf, stratumSize: wfRuns.length, sampledRunIds: [], weight: wfRuns.length });
    } else {
      affordableRuns.push(...wfRuns);
    }
  }

  if (affordableRuns.length > 0 && maxJobCalls > 0) {
    const affordableCalls = affordableRuns.reduce((s, r) => s + (callsByRunId.get(r.id) ?? 0), 0);
    if (affordableCalls <= maxJobCalls) {
      const fit = buildPassBStratifiedSample(affordableRuns, affordableRuns.length);
      return {
        strata: [...fit.strata, ...uncoveredStrata].sort((a, b) => a.workflowPath.localeCompare(b.workflowPath)),
        weights: fit.weights,
      };
    }
    const meanCalls = Math.max(1e-6, affordableCalls / affordableRuns.length);
    const targetCalls = Math.max(1, Math.ceil(maxJobCalls * 0.65));
    const hiStart = Math.max(1, Math.min(affordableRuns.length, Math.floor(targetCalls / meanCalls)));
    let lo = 1;
    let hi = hiStart;
    let best: { strata: StratumSample[]; weights: Map<number, number> } | null = null;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const cand = buildPassBStratifiedSample(affordableRuns, mid);
      if (sumExpectedCalls(cand.weights.keys()) <= maxJobCalls) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best) {
      return {
        strata: [...best.strata, ...uncoveredStrata].sort((a, b) => a.workflowPath.localeCompare(b.workflowPath)),
        weights: best.weights,
      };
    }
  }

  // More workflows than maxJobCalls (or every workflow exceeds cap): greedily cover largest strata that fit.
  const greedyStrata: StratumSample[] = [];
  const greedyWeights = new Map<number, number>();
  let usedCalls = 0;
  const wfEntries = [...byWf.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  for (const [wf, wfRuns] of wfEntries) {
    const one = buildPassBStratifiedSample(wfRuns, 1);
    const pickedId = one.strata[0]?.sampledRunIds[0];
    const pickedCalls = pickedId !== undefined ? (callsByRunId.get(pickedId) ?? 0) : Infinity;
    if (pickedId !== undefined && usedCalls + pickedCalls <= maxJobCalls) {
      greedyStrata.push(one.strata[0]!);
      greedyWeights.set(pickedId, one.strata[0]!.weight);
      usedCalls += pickedCalls;
    } else {
      greedyStrata.push({ workflowPath: wf, stratumSize: wfRuns.length, sampledRunIds: [], weight: wfRuns.length });
    }
  }
  greedyStrata.sort((a, b) => a.workflowPath.localeCompare(b.workflowPath));
  return { strata: greedyStrata, weights: greedyWeights };
}

export function selectPassBAndPassARuns(
  allRuns: HistoryRun[],
  maxJobCalls: number,
  expectedCallsForRun: (run: HistoryRun) => number = expectedAttemptCalls,
): {
  strata: StratumSample[];
  passBRunWeights: Map<number, number>;
  passAIds: Set<number>;
  requestedPassAIds: Set<number>;
  selectedRuns: HistoryRun[];
} {
  if (allRuns.length === 0) {
    return { strata: [], passBRunWeights: new Map(), passAIds: new Set(), requestedPassAIds: new Set(), selectedRuns: [] };
  }
  const runById = new Map<number, HistoryRun>(allRuns.map((r) => [r.id, r]));
  const callsByRunId = new Map<number, number>();
  let totalExpectedCalls = 0;
  for (const r of allRuns) {
    const raw = expectedCallsForRun(r);
    const calls = Math.max(0, Number.isFinite(raw) ? Math.floor(raw) : expectedAttemptCalls(r));
    callsByRunId.set(r.id, calls);
    totalExpectedCalls += calls;
  }
  const sumExpectedCalls = (ids: Iterable<number>): number => {
    let total = 0;
    for (const id of ids) total += callsByRunId.get(id) ?? 0;
    return total;
  };

  let strata: StratumSample[];
  let passBRunWeights: Map<number, number>;
  if (totalExpectedCalls <= maxJobCalls) {
    ({ strata, weights: passBRunWeights } = buildPassBStratifiedSample(allRuns, allRuns.length));
  } else {
    const meanAttemptCalls = totalExpectedCalls / allRuns.length;
    const passBCallTarget = Math.max(1, Math.ceil(maxJobCalls * 0.65));
    const initBudget = Math.max(1, Math.min(allRuns.length, Math.floor(passBCallTarget / meanAttemptCalls)));
    ({ strata, weights: passBRunWeights } = buildPassBStratifiedSample(allRuns, initBudget));
    if (sumExpectedCalls(passBRunWeights.keys()) > maxJobCalls) {
      let lo = 1;
      let hi = Math.max(0, initBudget - 1);
      let best: { strata: StratumSample[]; weights: Map<number, number> } | null = null;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const cand = buildPassBStratifiedSample(allRuns, mid);
        if (sumExpectedCalls(cand.weights.keys()) <= maxJobCalls) {
          best = cand;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      ({ strata, weights: passBRunWeights } = best ?? fitPassBWithinCap(allRuns, maxJobCalls, callsByRunId, sumExpectedCalls));
    }
  }

  const passBExpectedCalls = sumExpectedCalls(passBRunWeights.keys());
  const passAOnlyCallCap = Math.max(0, maxJobCalls - passBExpectedCalls);
  const rawPassA = selectPassABurstRuns(
    allRuns,
    Math.min(allRuns.length, Math.max(10, Math.floor(maxJobCalls * 0.35))),
  );
  const passAIds = new Set<number>();
  let addedAOnlyCalls = 0;
  for (const id of rawPassA) {
    if (passBRunWeights.has(id)) {
      passAIds.add(id);
    } else {
      const calls = callsByRunId.get(id);
      if (calls === undefined) continue;
      if (addedAOnlyCalls + calls <= passAOnlyCallCap) {
        passAIds.add(id);
        addedAOnlyCalls += calls;
      }
    }
  }

  const selectedRuns = interleavePassAAndB(strata, passAIds, runById);
  return { strata, passBRunWeights, passAIds, requestedPassAIds: rawPassA, selectedRuns };
}

export function reconcileFetchedRunWeights(
  allRuns: HistoryRun[],
  strata: StratumSample[],
  fetchedRunIds: Set<number>,
  repo: string,
  startIso: string,
  endIso: string,
  stopReason: 'deadline' | 'job_call_cap' | 'api_error',
): {
  allRunsFetched: boolean;
  effectiveStrata: StratumSample[];
  effectiveWeights: Map<number, number>;
  uncoveredStrata: UncoveredRangeSummary[];
  sampleInsufficient: boolean;
} {
  const allRunsFetched = allRuns.every((r) => fetchedRunIds.has(r.id));
  if (allRunsFetched) {
    return {
      allRunsFetched: true,
      effectiveStrata: buildCensusStrata(allRuns),
      effectiveWeights: new Map<number, number>(allRuns.map((r) => [r.id, 1])),
      uncoveredStrata: [],
      sampleInsufficient: false,
    };
  }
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
  return { allRunsFetched: false, effectiveStrata, effectiveWeights, uncoveredStrata, sampleInsufficient };
}

export function computeStratifiedCi95HalfWidth(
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
