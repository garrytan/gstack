/**
 * Rolling-window churn, wasted-compute cap, cold-start safety ceiling,
 * adaptive depth throttling/recovery, and 2x2 factorial + ci-reuse attribution.
 */
import {
  COST_RATIO_CEILING,
  type RollingSlotRecord,
  type TrainConfig,
  type TrainDepth,
  type TrainState,
} from './types';

export interface RollingMetrics {
  readonly windowSize: number;
  readonly totalEvents: number;
  readonly landedCount: number;
  readonly churnInvalidatedCount: number;
  readonly evictedCount: number;
  readonly unknownCount: number;
  readonly churnRate: number;
  readonly landedCiMinutes: number;
  readonly wastedSpecCiMinutes: number;
  readonly wastedComputeRatio: number | null;
  readonly coldStartWasteCapBreached: boolean;
  readonly wastedComputeCapBreached: boolean;
  readonly effectiveCapBreached: boolean;
}

/** Computes rolling window metrics with sampleFloor=3 cold-start protection. */
export function computeRollingMetrics(
  window: readonly RollingSlotRecord[],
  config: TrainConfig,
): RollingMetrics {
  const slice = window.slice(-config.rollingWindowSize);
  let landedCount = 0;
  let churnInvalidatedCount = 0;
  let evictedCount = 0;
  let unknownCount = 0;
  let landedCiMinutes = 0;
  let wastedSpecCiMinutes = 0;

  for (const rec of slice) {
    if (rec.kind === 'landed') {
      landedCount += 1;
      landedCiMinutes += rec.mergedChecksMinutes;
    } else if (rec.kind === 'invalidated_churn') {
      churnInvalidatedCount += 1;
      wastedSpecCiMinutes += rec.mergedChecksMinutes;
    } else if (rec.kind === 'evicted_failed' || rec.kind === 'evicted_conflict') {
      evictedCount += 1;
      wastedSpecCiMinutes += rec.mergedChecksMinutes;
    } else if (rec.kind === 'spec_unknown') {
      unknownCount += 1;
      wastedSpecCiMinutes += rec.mergedChecksMinutes;
    } else if (rec.kind === 'invalidated_author') {
      wastedSpecCiMinutes += rec.mergedChecksMinutes;
    }
  }

  const totalEvents = slice.length;
  const churnRate =
    totalEvents === 0 ? 0 : (churnInvalidatedCount + evictedCount) / totalEvents;

  const belowFloor = landedCount < config.sampleFloor || landedCiMinutes <= 0;
  const wastedComputeRatio = belowFloor ? null : wastedSpecCiMinutes / landedCiMinutes;
  const coldStartWasteCapBreached =
    belowFloor && wastedSpecCiMinutes > config.coldStartWasteSafetyCapMin;
  const wastedComputeCapBreached =
    wastedComputeRatio !== null && wastedComputeRatio > config.wastedComputeCapRatio;

  return {
    windowSize: config.rollingWindowSize,
    totalEvents,
    landedCount,
    churnInvalidatedCount,
    evictedCount,
    unknownCount,
    churnRate,
    landedCiMinutes: Number(landedCiMinutes.toFixed(2)),
    wastedSpecCiMinutes: Number(wastedSpecCiMinutes.toFixed(2)),
    wastedComputeRatio:
      wastedComputeRatio === null ? null : Number(wastedComputeRatio.toFixed(4)),
    coldStartWasteCapBreached,
    wastedComputeCapBreached,
    effectiveCapBreached: wastedComputeCapBreached || coldStartWasteCapBreached,
  };
}

/** Evaluates next effective depth, throttle reason, and sustained-breach halt. */
export function evaluateDepthController(state: TrainState): {
  readonly nextDepth: TrainDepth;
  readonly reason: string | null;
  readonly metrics: RollingMetrics;
  readonly shouldHaltSustained: boolean;
} {
  const metrics = computeRollingMetrics(state.rollingWindow, state.config);
  const maxD = state.config.configuredMaxDepth;
  const current = state.effectiveDepth;

  if (state.halted || state.identityUncertain || !state.config.trainEnabled) {
    return { nextDepth: 1, reason: 'halted_or_disabled', metrics, shouldHaltSustained: false };
  }

  const shouldHaltSustained =
    metrics.effectiveCapBreached &&
    state.sustainedComputeBreachSlots >= state.config.sustainedComputeBreachLimit;

  if (shouldHaltSustained) {
    return {
      nextDepth: 1,
      reason: 'sustained_wasted_compute_cap_halt',
      metrics,
      shouldHaltSustained: true,
    };
  }

  if (metrics.effectiveCapBreached) {
    return { nextDepth: 1, reason: 'wasted_compute_cap_throttled', metrics, shouldHaltSustained: false };
  }

  if (metrics.churnRate > state.config.churnThrottleDepth1Rate && metrics.totalEvents >= 2) {
    return { nextDepth: 1, reason: 'churn_rate_above_50pct', metrics, shouldHaltSustained: false };
  }

  if (state.consecutiveChurnInvalidations >= 2) {
    const dropped = Math.max(1, current - 1) as TrainDepth;
    return {
      nextDepth: dropped,
      reason: 'consecutive_churn_invalidations',
      metrics,
      shouldHaltSustained: false,
    };
  }

  if (metrics.churnRate > state.config.churnThrottleDepth2Rate && metrics.totalEvents >= 2) {
    const capped = Math.min(2, maxD) as TrainDepth;
    return {
      nextDepth: capped,
      reason: capped < current ? 'churn_rate_above_35pct' : null,
      metrics,
      shouldHaltSustained: false,
    };
  }

  if (current < maxD && state.consecutiveCleanLandings >= state.config.cleanLandingsToRecover) {
    const recovered = Math.min(maxD, current + 1) as TrainDepth;
    return { nextDepth: recovered, reason: 'clean_landings_recovery', metrics, shouldHaltSustained: false };
  }

  return { nextDepth: current, reason: null, metrics, shouldHaltSustained: false };
}

export interface CostAttributionRow {
  readonly prNumber: number;
  readonly prSideRunnerMin: number;
  readonly postMergePushRunnerMin: number;
  readonly ciReuseHitOnMasterPush: boolean | null;
  readonly flakeRegime: 'existing_flake' | 'improved_flake';
  readonly arm: 'serial' | 'depth2';
  readonly latencyMinutes: number;
}

export interface FactorialCellSummary {
  readonly flakeRegime: 'existing_flake' | 'improved_flake';
  readonly arm: 'serial' | 'depth2';
  readonly status: 'observed' | 'empty_zero_prospective_observations';
  readonly sampleCount: number;
  readonly meanLatencyMin: number | null;
  readonly meanPrSideRunnerMin: number | null;
  readonly meanEndToEndRunnerMin: number | null;
}

export interface ComputeCostReport {
  readonly costRatioCeiling: number;
  readonly prSideCostRatio: number | null;
  readonly endToEndCostRatio: number | null;
  readonly withinPrSideCeiling: boolean;
  readonly withinEndToEndCeiling: boolean;
  readonly ciReuseTotalObserved: number;
  readonly ciReuseMissedCount: number;
  readonly ciReuseMissedRunnerMin: number;
  readonly factorialCells: readonly FactorialCellSummary[];
}

/**
 * Separates PR-side speculative compute from post-merge ci-reuse misses and
 * stratifies outcomes across the 2x2 factorial {existing_flake, improved_flake} x {serial, depth2}.
 * Keeps the 1.05x compute ceiling strictly unrelaxed; never pools mismatched flake
 * regimes into the headline ratio and fails closed (within*Ceiling=false) when
 * either arm has zero observations in a matched regime.
 */
export function evaluateCostAndFactorialAttribution(
  rows: readonly CostAttributionRow[],
): ComputeCostReport {
  const mean = (nums: readonly number[]): number =>
    nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length;

  let ciReuseTotalObserved = 0;
  let ciReuseMissedCount = 0;
  let ciReuseMissedRunnerMin = 0;
  for (const r of rows) {
    if (r.ciReuseHitOnMasterPush !== null) {
      ciReuseTotalObserved += 1;
      if (!r.ciReuseHitOnMasterPush) {
        ciReuseMissedCount += 1;
        ciReuseMissedRunnerMin += r.postMergePushRunnerMin;
      }
    }
  }

  const cells: FactorialCellSummary[] = [];
  for (const flakeRegime of ['existing_flake', 'improved_flake'] as const) {
    for (const arm of ['serial', 'depth2'] as const) {
      const subset = rows.filter((r) => r.flakeRegime === flakeRegime && r.arm === arm);
      cells.push({
        flakeRegime,
        arm,
        status: subset.length === 0 ? 'empty_zero_prospective_observations' : 'observed',
        sampleCount: subset.length,
        meanLatencyMin: subset.length === 0 ? null : Number(mean(subset.map((r) => r.latencyMinutes)).toFixed(2)),
        meanPrSideRunnerMin: subset.length === 0 ? null : Number(mean(subset.map((r) => r.prSideRunnerMin)).toFixed(2)),
        meanEndToEndRunnerMin:
          subset.length === 0
            ? null
            : Number(mean(subset.map((r) => r.prSideRunnerMin + r.postMergePushRunnerMin)).toFixed(2)),
      });
    }
  }

  // Compute headline cost ratios strictly across matched flake-regime pairs
  // (existing_flake serial vs depth2, improved_flake serial vs depth2).
  let matchedSerialPr = 0;
  let matchedDepth2Pr = 0;
  let matchedSerialE2e = 0;
  let matchedDepth2E2e = 0;
  let matchedStrata = 0;
  for (const regime of ['existing_flake', 'improved_flake'] as const) {
    const ser = cells.find((c) => c.flakeRegime === regime && c.arm === 'serial');
    const d2 = cells.find((c) => c.flakeRegime === regime && c.arm === 'depth2');
    if (
      ser &&
      d2 &&
      ser.sampleCount > 0 &&
      d2.sampleCount > 0 &&
      ser.meanPrSideRunnerMin !== null &&
      d2.meanPrSideRunnerMin !== null &&
      ser.meanEndToEndRunnerMin !== null &&
      d2.meanEndToEndRunnerMin !== null
    ) {
      matchedSerialPr += ser.meanPrSideRunnerMin;
      matchedDepth2Pr += d2.meanPrSideRunnerMin;
      matchedSerialE2e += ser.meanEndToEndRunnerMin;
      matchedDepth2E2e += d2.meanEndToEndRunnerMin;
      matchedStrata += 1;
    }
  }

  const prSideCostRatio =
    matchedStrata > 0 && matchedSerialPr > 0 ? Number((matchedDepth2Pr / matchedSerialPr).toFixed(4)) : null;
  const endToEndCostRatio =
    matchedStrata > 0 && matchedSerialE2e > 0 ? Number((matchedDepth2E2e / matchedSerialE2e).toFixed(4)) : null;

  return {
    costRatioCeiling: COST_RATIO_CEILING,
    prSideCostRatio,
    endToEndCostRatio,
    withinPrSideCeiling: prSideCostRatio !== null && prSideCostRatio <= COST_RATIO_CEILING,
    withinEndToEndCeiling: endToEndCostRatio !== null && endToEndCostRatio <= COST_RATIO_CEILING,
    ciReuseTotalObserved,
    ciReuseMissedCount,
    ciReuseMissedRunnerMin: Number(ciReuseMissedRunnerMin.toFixed(2)),
    factorialCells: cells,
  };
}
