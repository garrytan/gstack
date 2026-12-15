/**
 * Rolling-window churn, wasted-compute cap, cold-start safety ceiling,
 * adaptive depth throttling/recovery, 2x2 factorial + ci-reuse attribution,
 * and 6-field bounded live-shadow event receipt builder & fail-closed validator.
 */
import {
  COST_RATIO_CEILING,
  type CiReuseMissedReason, type LiveShadowEventReceipt, type MergeMethod,
  type RollingSlotRecord, type ShadowDepth, type TrainConfig, type TrainDepth, type TrainState,
} from './types';

export interface RollingMetrics {
  readonly windowSize: number; readonly totalEvents: number; readonly landedCount: number;
  readonly churnInvalidatedCount: number; readonly evictedCount: number; readonly unknownCount: number;
  readonly churnRate: number; readonly landedCiMinutes: number; readonly wastedSpecCiMinutes: number;
  readonly wastedComputeRatio: number | null; readonly coldStartWasteCapBreached: boolean;
  readonly wastedComputeCapBreached: boolean; readonly effectiveCapBreached: boolean;
}

/** Computes rolling window metrics with sampleFloor=3 cold-start protection. */
export function computeRollingMetrics(window: readonly RollingSlotRecord[], config: TrainConfig): RollingMetrics {
  const slice = window.slice(-config.rollingWindowSize);
  let landedCount = 0, churnInvalidatedCount = 0, evictedCount = 0, unknownCount = 0;
  let landedCiMinutes = 0, wastedSpecCiMinutes = 0;

  for (const rec of slice) {
    if (rec.kind === 'landed') { landedCount += 1; landedCiMinutes += rec.mergedChecksMinutes; }
    else if (rec.kind === 'invalidated_churn') { churnInvalidatedCount += 1; wastedSpecCiMinutes += rec.mergedChecksMinutes; }
    else if (rec.kind === 'evicted_failed' || rec.kind === 'evicted_conflict') { evictedCount += 1; wastedSpecCiMinutes += rec.mergedChecksMinutes; }
    else if (rec.kind === 'spec_unknown') { unknownCount += 1; wastedSpecCiMinutes += rec.mergedChecksMinutes; }
    else if (rec.kind === 'invalidated_author') wastedSpecCiMinutes += rec.mergedChecksMinutes;
  }

  const totalEvents = slice.length;
  const churnRate = totalEvents === 0 ? 0 : (churnInvalidatedCount + evictedCount) / totalEvents;
  const belowFloor = landedCount < config.sampleFloor || landedCiMinutes <= 0;
  const wastedComputeRatio = belowFloor ? null : wastedSpecCiMinutes / landedCiMinutes;
  const coldStartWasteCapBreached = belowFloor && wastedSpecCiMinutes > config.coldStartWasteSafetyCapMin;
  const wastedComputeCapBreached = wastedComputeRatio !== null && wastedComputeRatio > config.wastedComputeCapRatio;

  return {
    windowSize: config.rollingWindowSize, totalEvents, landedCount, churnInvalidatedCount, evictedCount, unknownCount, churnRate,
    landedCiMinutes: Number(landedCiMinutes.toFixed(2)), wastedSpecCiMinutes: Number(wastedSpecCiMinutes.toFixed(2)),
    wastedComputeRatio: wastedComputeRatio === null ? null : Number(wastedComputeRatio.toFixed(4)),
    coldStartWasteCapBreached, wastedComputeCapBreached, effectiveCapBreached: wastedComputeCapBreached || coldStartWasteCapBreached,
  };
}

/** Evaluates next effective depth, throttle reason, and sustained-breach halt. */
export function evaluateDepthController(state: TrainState): {
  readonly nextDepth: TrainDepth; readonly reason: string | null;
  readonly metrics: RollingMetrics; readonly shouldHaltSustained: boolean;
} {
  const metrics = computeRollingMetrics(state.rollingWindow, state.config);
  const maxD = state.config.configuredMaxDepth, current = state.effectiveDepth;
  if (state.halted || state.identityUncertain || !state.config.trainEnabled) {
    return { nextDepth: 1, reason: 'halted_or_disabled', metrics, shouldHaltSustained: false };
  }
  const shouldHaltSustained = metrics.effectiveCapBreached && state.sustainedComputeBreachSlots >= state.config.sustainedComputeBreachLimit;
  if (shouldHaltSustained) return { nextDepth: 1, reason: 'sustained_wasted_compute_cap_halt', metrics, shouldHaltSustained: true };
  if (metrics.effectiveCapBreached) return { nextDepth: 1, reason: 'wasted_compute_cap_throttled', metrics, shouldHaltSustained: false };
  if (metrics.churnRate > state.config.churnThrottleDepth1Rate && metrics.totalEvents >= 2) {
    return { nextDepth: 1, reason: 'churn_rate_above_50pct', metrics, shouldHaltSustained: false };
  }
  if (state.consecutiveChurnInvalidations >= 2) {
    return { nextDepth: Math.max(1, current - 1) as TrainDepth, reason: 'consecutive_churn_invalidations', metrics, shouldHaltSustained: false };
  }
  if (metrics.churnRate > state.config.churnThrottleDepth2Rate && metrics.totalEvents >= 2) {
    const capped = Math.min(current, 2, maxD) as TrainDepth;
    return { nextDepth: capped, reason: capped < current ? 'churn_rate_above_35pct' : null, metrics, shouldHaltSustained: false };
  }
  if (current < maxD && state.consecutiveCleanLandings >= state.config.cleanLandingsToRecover) {
    return { nextDepth: Math.min(maxD, current + 1) as TrainDepth, reason: 'clean_landings_recovery', metrics, shouldHaltSustained: false };
  }
  return { nextDepth: current, reason: null, metrics, shouldHaltSustained: false };
}

export interface CostAttributionRow {
  readonly prNumber: number; readonly prSideRunnerMin: number; readonly postMergePushRunnerMin: number;
  readonly ciReuseHitOnMasterPush: boolean | null; readonly flakeRegime: 'existing_flake' | 'improved_flake';
  readonly arm: 'serial' | 'depth2'; readonly latencyMinutes: number;
}
export interface FactorialCellSummary {
  readonly flakeRegime: 'existing_flake' | 'improved_flake'; readonly arm: 'serial' | 'depth2';
  readonly status: 'observed' | 'empty_zero_prospective_observations'; readonly sampleCount: number;
  readonly meanLatencyMin: number | null; readonly meanPrSideRunnerMin: number | null; readonly meanEndToEndRunnerMin: number | null;
}
export interface ComputeCostReport {
  readonly costRatioCeiling: number; readonly prSideCostRatio: number | null; readonly endToEndCostRatio: number | null;
  readonly withinPrSideCeiling: boolean; readonly withinEndToEndCeiling: boolean;
  readonly ciReuseTotalObserved: number; readonly ciReuseMissedCount: number; readonly ciReuseMissedRunnerMin: number;
  readonly factorialCells: readonly FactorialCellSummary[];
}

/** Separates PR-side compute from post-merge ci-reuse misses across 2x2 strata with unrelaxed 1.05x ceiling. */
export function evaluateCostAndFactorialAttribution(rows: readonly CostAttributionRow[]): ComputeCostReport {
  const mean = (nums: readonly number[]): number => (nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length);
  let ciReuseTotalObserved = 0, ciReuseMissedCount = 0, ciReuseMissedRunnerMin = 0;
  for (const r of rows) {
    if (r.ciReuseHitOnMasterPush !== null) {
      ciReuseTotalObserved += 1;
      if (!r.ciReuseHitOnMasterPush) { ciReuseMissedCount += 1; ciReuseMissedRunnerMin += r.postMergePushRunnerMin; }
    }
  }
  const cells: FactorialCellSummary[] = [];
  for (const flakeRegime of ['existing_flake', 'improved_flake'] as const) {
    for (const arm of ['serial', 'depth2'] as const) {
      const sub = rows.filter((r) => r.flakeRegime === flakeRegime && r.arm === arm);
      cells.push({
        flakeRegime, arm,
        status: sub.length === 0 ? 'empty_zero_prospective_observations' : 'observed',
        sampleCount: sub.length,
        meanLatencyMin: sub.length === 0 ? null : Number(mean(sub.map((r) => r.latencyMinutes)).toFixed(2)),
        meanPrSideRunnerMin: sub.length === 0 ? null : Number(mean(sub.map((r) => r.prSideRunnerMin)).toFixed(2)),
        meanEndToEndRunnerMin: sub.length === 0 ? null : Number(mean(sub.map((r) => r.prSideRunnerMin + r.postMergePushRunnerMin)).toFixed(2)),
      });
    }
  }
  let sPr = 0, d2Pr = 0, sE2e = 0, d2E2e = 0, strata = 0;
  for (const regime of ['existing_flake', 'improved_flake'] as const) {
    const ser = cells.find((c) => c.flakeRegime === regime && c.arm === 'serial');
    const d2 = cells.find((c) => c.flakeRegime === regime && c.arm === 'depth2');
    if (ser && d2 && ser.sampleCount > 0 && d2.sampleCount > 0 && ser.meanPrSideRunnerMin !== null && d2.meanPrSideRunnerMin !== null && ser.meanEndToEndRunnerMin !== null && d2.meanEndToEndRunnerMin !== null) {
      sPr += ser.meanPrSideRunnerMin; d2Pr += d2.meanPrSideRunnerMin; sE2e += ser.meanEndToEndRunnerMin; d2E2e += d2.meanEndToEndRunnerMin; strata += 1;
    }
  }
  const prSideCostRatio = strata > 0 && sPr > 0 ? Number((d2Pr / sPr).toFixed(4)) : null;
  const endToEndCostRatio = strata > 0 && sE2e > 0 ? Number((d2E2e / sE2e).toFixed(4)) : null;
  return {
    costRatioCeiling: COST_RATIO_CEILING, prSideCostRatio, endToEndCostRatio,
    withinPrSideCeiling: prSideCostRatio !== null && prSideCostRatio <= COST_RATIO_CEILING,
    withinEndToEndCeiling: endToEndCostRatio !== null && endToEndCostRatio <= COST_RATIO_CEILING,
    ciReuseTotalObserved, ciReuseMissedCount, ciReuseMissedRunnerMin: Number(ciReuseMissedRunnerMin.toFixed(2)),
    factorialCells: cells,
  };
}

const VALID_CI_REUSE_REASONS = new Set<string>([
  'non_strict_stale_base_tree_divergence', 'release_pr_cheap_tier_no_full_ci_dispatch',
  'r81_docs_fast_path_no_full_ci_dispatch', 'release_interposition_tree_divergence', 'other_reuse_rejection',
]);
const VALID_SERIAL_ACTIONS = new Set<string>(['merged', 'held', 'deferred', 'not_yet_observed']);
const VALID_PREDICTED = new Set<string>(['would_land_clean', 'would_invalidate', 'would_hold_dependent', 'would_fallback_serial', 'unknown']);
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const ZERO_SHA_RE = /^0{40}$/;
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/;
const isValidNonZeroSha = (v: unknown): v is string => typeof v === 'string' && GIT_SHA_RE.test(v) && !ZERO_SHA_RE.test(v);
function isValidUtcIso(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = v.match(UTC_ISO_RE);
  if (!m) return false;
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() + 1 === Number(m[2]) && d.getUTCDate() === Number(m[3])
    && d.getUTCHours() === Number(m[4]) && d.getUTCMinutes() === Number(m[5]) && d.getUTCSeconds() === Number(m[6]);
}

/** Builds a deterministic 6-field bounded live-shadow event receipt. */
export function buildLiveShadowEventReceipt(params: {
  readonly actualSpeculativeDepth: ShadowDepth;
  readonly prSideUsefulMin: number; readonly attempt1FlakeRetryMin: number;
  readonly postMergeMasterPushMin: number; readonly ciReuseHit: boolean;
  readonly ciReuseMissedReason: CiReuseMissedReason | null; readonly discardedSpeculativeMin: number;
  readonly writerId: string; readonly serialAction: LiveShadowEventReceipt['serial_decision']['action'];
  readonly landedCommitSha: string | null; readonly landedTreeSha: string | null;
  readonly mergeMethod: MergeMethod; readonly decidedAtUtc: string;
  readonly predictedOutcome: LiveShadowEventReceipt['shadow_recommendation']['predicted_outcome'];
  readonly recommendedSlotIndex: 0 | 1; readonly expectedSquashTreeSha: string | null;
  readonly failClosedReason: string | null; readonly divergenceClassification: LiveShadowEventReceipt['divergence_classification'];
}): LiveShadowEventReceipt {
  const total = Number((params.prSideUsefulMin + params.attempt1FlakeRetryMin + params.postMergeMasterPushMin + params.discardedSpeculativeMin).toFixed(2));
  return {
    actual_speculative_depth: params.actualSpeculativeDepth,
    observed_runner_consumption: {
      pr_side_useful_min: Number(params.prSideUsefulMin.toFixed(2)),
      attempt1_flake_retry_min: Number(params.attempt1FlakeRetryMin.toFixed(2)),
      post_merge_master_push_min: Number(params.postMergeMasterPushMin.toFixed(2)),
      ci_reuse_hit: params.ciReuseHit,
      ci_reuse_missed_reason: params.ciReuseHit ? null : params.ciReuseMissedReason,
      discarded_speculative_min: Number(params.discardedSpeculativeMin.toFixed(2)),
      total_observed_runner_min: total,
    },
    serial_decision: {
      writer_id: params.writerId, action: params.serialAction,
      landed_commit_sha: params.landedCommitSha, landed_tree_sha: params.landedTreeSha,
      merge_method: params.mergeMethod, decided_at_utc: params.decidedAtUtc,
    },
    shadow_recommendation: {
      predicted_outcome: params.predictedOutcome, recommended_slot_index: params.recommendedSlotIndex,
      expected_squash_tree_sha: params.expectedSquashTreeSha, merge_method: params.mergeMethod,
      fail_closed_reason: params.failClosedReason,
    },
    divergence_classification: params.divergenceClassification,
    zero_shadow_merge_authority_confirmed: true,
  };
}

/** Fail-closed validator for all 6 mandatory fields of a live shadow event receipt. */
export function validateLiveShadowEventReceipt(raw: unknown): { readonly ok: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['receipt must be a JSON object'] };
  const r = raw as Record<string, unknown>;
  const depth = r.actual_speculative_depth;
  if (depth !== 1 && depth !== 2) errors.push('actual_speculative_depth must be 1 or 2');

  const rc = r.observed_runner_consumption as Record<string, unknown> | undefined;
  if (!rc || typeof rc !== 'object' || Array.isArray(rc)) errors.push('observed_runner_consumption missing');
  else {
    let numsOk = true;
    for (const k of ['pr_side_useful_min', 'attempt1_flake_retry_min', 'post_merge_master_push_min', 'discarded_speculative_min', 'total_observed_runner_min']) {
      if (typeof rc[k] !== 'number' || !Number.isFinite(rc[k] as number) || (rc[k] as number) < 0) {
        errors.push(`observed_runner_consumption.${k} must be a non-negative number`);
        numsOk = false;
      }
    }
    if (numsOk) {
      const sum = (rc.pr_side_useful_min as number) + (rc.attempt1_flake_retry_min as number) + (rc.post_merge_master_push_min as number) + (rc.discarded_speculative_min as number);
      if (Math.abs((rc.total_observed_runner_min as number) - sum) > 0.02) {
        errors.push('observed_runner_consumption.total_observed_runner_min does not equal sum of components');
      }
    }
    if (typeof rc.ci_reuse_hit !== 'boolean') errors.push('observed_runner_consumption.ci_reuse_hit must be boolean');
    else if (!rc.ci_reuse_hit && (typeof rc.ci_reuse_missed_reason !== 'string' || !VALID_CI_REUSE_REASONS.has(rc.ci_reuse_missed_reason))) {
      errors.push('observed_runner_consumption.ci_reuse_missed_reason required when ci_reuse_hit=false');
    } else if (rc.ci_reuse_hit && rc.ci_reuse_missed_reason !== null) {
      errors.push('observed_runner_consumption.ci_reuse_missed_reason must be null when ci_reuse_hit=true');
    }
  }

  const sd = r.serial_decision as Record<string, unknown> | undefined;
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) errors.push('serial_decision missing');
  else {
    if (typeof sd.writer_id !== 'string' || !sd.writer_id.trim()) errors.push('serial_decision.writer_id missing');
    if (typeof sd.action !== 'string' || !VALID_SERIAL_ACTIONS.has(sd.action)) errors.push('serial_decision.action invalid');
    if (sd.merge_method !== 'merge' && sd.merge_method !== 'squash') errors.push('serial_decision.merge_method invalid');
    if (!isValidUtcIso(sd.decided_at_utc)) errors.push('serial_decision.decided_at_utc invalid');
    const needSha = sd.action === 'merged';
    for (const k of ['landed_commit_sha', 'landed_tree_sha'] as const) {
      const v = sd[k];
      if (needSha ? !isValidNonZeroSha(v) : (v !== null && !isValidNonZeroSha(v))) {
        errors.push(`serial_decision.${k} invalid`);
      }
    }
  }

  const sr = r.shadow_recommendation as Record<string, unknown> | undefined;
  if (!sr || typeof sr !== 'object' || Array.isArray(sr)) errors.push('shadow_recommendation missing');
  else {
    if (typeof sr.predicted_outcome !== 'string' || !VALID_PREDICTED.has(sr.predicted_outcome)) errors.push('shadow_recommendation.predicted_outcome invalid');
    if ((sr.recommended_slot_index !== 0 && sr.recommended_slot_index !== 1) || (typeof depth === 'number' && sr.recommended_slot_index >= depth)) {
      errors.push('shadow_recommendation.recommended_slot_index out of bounds');
    }
    if (sr.merge_method !== 'merge' && sr.merge_method !== 'squash') errors.push('shadow_recommendation.merge_method invalid');
    if (sr.expected_squash_tree_sha !== null && !isValidNonZeroSha(sr.expected_squash_tree_sha)) {
      errors.push('shadow_recommendation.expected_squash_tree_sha invalid');
    }
    if (sr.fail_closed_reason !== null && (typeof sr.fail_closed_reason !== 'string' || !sr.fail_closed_reason.trim())) {
      errors.push('shadow_recommendation.fail_closed_reason invalid');
    }
  }

  if (r.divergence_classification !== 'exact_match' && r.divergence_classification !== 'safe_conservative_mismatch' && r.divergence_classification !== 'unsafe_divergence') {
    errors.push('divergence_classification invalid');
  }
  if (r.zero_shadow_merge_authority_confirmed !== true) errors.push('zero_shadow_merge_authority_confirmed must be true');
  return { ok: errors.length === 0, errors };
}
