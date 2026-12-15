/**
 * Rolling-window churn, wasted-compute cap, adaptive depth controller,
 * unpooled 2x2 factorial + ci-reuse attribution, writer-rotation lineage verification,
 * and 6-field bounded live-shadow event receipt builder & fail-closed validator.
 */
import { isCanonicalRepoPath, isTrainFrozen } from './checks';
import { isStrictUtcIso, isValidNonZeroSha40 } from './crypto';
import {
  CALIBRATED_CI_REUSE_HIT_RUNNER_MIN, CI_REUSE_STATUSES, COST_RATIO_CEILING,
  SHADOW_ACTUAL_OUTCOMES, SHADOW_PREDICTED_OUTCOMES, SHADOW_SPEC_OUTCOMES, STAGE2_MAX_SHADOW_DEPTH,
  type CiReuseMissedReason, type CiReuseStatus, type LiveShadowEventReceipt, type MergeMethod,
  type RollingSlotRecord, type ShadowDepth, type ShadowPredictedOutcome, type ShadowSpecOutcome,
  type TrainConfig, type TrainDepth, type TrainState, type WriterLineage, type WriterLineageEpoch,
} from './types';

export interface RollingMetrics {
  readonly windowSize: number; readonly totalEvents: number; readonly landedCount: number;
  readonly churnInvalidatedCount: number; readonly evictedCount: number; readonly unknownCount: number;
  readonly churnRate: number; readonly landedCiMinutes: number; readonly wastedSpecCiMinutes: number;
  readonly wastedComputeRatio: number | null; readonly coldStartWasteCapBreached: boolean;
  readonly wastedComputeCapBreached: boolean; readonly effectiveCapBreached: boolean;
}

/** Computes rolling window metrics with sampleFloor=3 cold-start protection (fail-closed on NaN/negative/non-integer config). */
export function computeRollingMetrics(window: readonly RollingSlotRecord[], config: TrainConfig): RollingMetrics {
  const validWindowSize = Number.isInteger(config.rollingWindowSize) && config.rollingWindowSize > 0;
  const validThresholds = Number.isFinite(config.sampleFloor) && config.sampleFloor >= 0
    && Number.isFinite(config.wastedComputeCapRatio) && config.wastedComputeCapRatio >= 0
    && Number.isFinite(config.coldStartWasteSafetyCapMin) && config.coldStartWasteSafetyCapMin >= 0;
  const slice = validWindowSize ? window.slice(-config.rollingWindowSize) : [];
  let landedCount = 0, churnInvalidatedCount = 0, evictedCount = 0, unknownCount = 0, landedCiMinutes = 0, wastedSpecCiMinutes = 0;
  let invalidInputSeen = !validWindowSize || !validThresholds;
  for (const rec of slice) {
    const mins = rec.mergedChecksMinutes;
    if (typeof mins !== 'number' || !Number.isFinite(mins) || mins < 0) { invalidInputSeen = true; continue; }
    if (rec.kind === 'landed') { landedCount += 1; landedCiMinutes += mins; }
    else if (rec.kind === 'invalidated_churn') { churnInvalidatedCount += 1; wastedSpecCiMinutes += mins; }
    else if (rec.kind === 'evicted_failed' || rec.kind === 'evicted_conflict') { evictedCount += 1; wastedSpecCiMinutes += mins; }
    else if (rec.kind === 'spec_unknown') { unknownCount += 1; wastedSpecCiMinutes += mins; }
    else if (rec.kind === 'invalidated_author') wastedSpecCiMinutes += mins;
  }
  const totalEvents = slice.length;
  const churnRate = totalEvents === 0 ? 0 : (churnInvalidatedCount + evictedCount) / totalEvents;
  const belowFloor = landedCount < config.sampleFloor || landedCiMinutes <= 0;
  const wastedComputeRatio = belowFloor ? null : wastedSpecCiMinutes / landedCiMinutes;
  const coldStartWasteCapBreached = invalidInputSeen || (belowFloor && wastedSpecCiMinutes > config.coldStartWasteSafetyCapMin);
  const wastedComputeCapBreached = invalidInputSeen || (wastedComputeRatio !== null && wastedComputeRatio > config.wastedComputeCapRatio);
  return {
    windowSize: config.rollingWindowSize, totalEvents, landedCount, churnInvalidatedCount, evictedCount, unknownCount, churnRate,
    landedCiMinutes: Number(landedCiMinutes.toFixed(2)), wastedSpecCiMinutes: Number(wastedSpecCiMinutes.toFixed(2)),
    wastedComputeRatio: wastedComputeRatio === null ? null : Number(wastedComputeRatio.toFixed(4)),
    coldStartWasteCapBreached, wastedComputeCapBreached, effectiveCapBreached: invalidInputSeen || wastedComputeCapBreached || coldStartWasteCapBreached,
  };
}

/** Evaluates next effective depth, throttle reason, and sustained-breach halt (fail-closed when frozen, over cap, or non-finite). */
export function evaluateDepthController(state: TrainState): {
  readonly nextDepth: TrainDepth; readonly reason: string | null; readonly metrics: RollingMetrics; readonly shouldHaltSustained: boolean;
} {
  const metrics = computeRollingMetrics(state.rollingWindow, state.config);
  const rawMaxD = state.config.configuredMaxDepth;
  if (!Number.isInteger(rawMaxD) || rawMaxD < 1 || rawMaxD > 3) {
    return { nextDepth: 1, reason: 'invalid_depth_config', metrics, shouldHaltSustained: false };
  }
  const rawEff = state.effectiveDepth;
  if (!Number.isInteger(rawEff) || rawEff < 1 || rawEff > 3) {
    return { nextDepth: 1, reason: 'invalid_effective_depth', metrics, shouldHaltSustained: false };
  }
  const { churnThrottleDepth1Rate: c1, churnThrottleDepth2Rate: c2, sustainedComputeBreachLimit: bLim, cleanLandingsToRecover: rLim } = state.config;
  if (!Number.isFinite(c1) || c1 < 0 || c1 > 1 || !Number.isFinite(c2) || c2 < 0 || c2 > 1 || c2 > c1
    || !Number.isInteger(bLim) || bLim < 1 || !Number.isInteger(rLim) || rLim < 1
    || !Number.isInteger(state.sustainedComputeBreachSlots) || state.sustainedComputeBreachSlots < 0
    || !Number.isInteger(state.consecutiveChurnInvalidations) || state.consecutiveChurnInvalidations < 0
    || !Number.isInteger(state.consecutiveCleanLandings) || state.consecutiveCleanLandings < 0) {
    return { nextDepth: 1, reason: 'invalid_controller_thresholds', metrics, shouldHaltSustained: false };
  }
  const maxD = (state.config.shadowOnly ? Math.min(rawMaxD, STAGE2_MAX_SHADOW_DEPTH) : rawMaxD) as TrainDepth;
  const current = Math.max(1, Math.min(rawEff, maxD)) as TrainDepth;
  if (isTrainFrozen(state)) return { nextDepth: 1, reason: 'train_frozen', metrics, shouldHaltSustained: false };
  if (state.halted || state.identityUncertain || !state.config.trainEnabled) return { nextDepth: 1, reason: 'halted_or_disabled', metrics, shouldHaltSustained: false };
  const shouldHaltSustained = metrics.effectiveCapBreached && state.sustainedComputeBreachSlots >= state.config.sustainedComputeBreachLimit;
  if (shouldHaltSustained) return { nextDepth: 1, reason: 'sustained_wasted_compute_cap_halt', metrics, shouldHaltSustained: true };
  if (metrics.effectiveCapBreached) return { nextDepth: 1, reason: 'wasted_compute_cap_throttled', metrics, shouldHaltSustained: false };
  if (metrics.churnRate > state.config.churnThrottleDepth1Rate && metrics.totalEvents >= 2) return { nextDepth: 1, reason: 'churn_rate_above_50pct', metrics, shouldHaltSustained: false };
  if (state.consecutiveChurnInvalidations >= 2) return { nextDepth: Math.max(1, current - 1) as TrainDepth, reason: 'consecutive_churn_invalidations', metrics, shouldHaltSustained: false };
  if (metrics.churnRate > state.config.churnThrottleDepth2Rate && metrics.totalEvents >= 2) {
    const capped = Math.min(current, 2, maxD) as TrainDepth;
    return { nextDepth: capped, reason: capped < current ? 'churn_rate_above_35pct' : null, metrics, shouldHaltSustained: false };
  }
  if (current < maxD && state.consecutiveCleanLandings >= state.config.cleanLandingsToRecover) {
    return { nextDepth: Math.min(maxD, current + 1) as TrainDepth, reason: 'clean_landings_recovery', metrics, shouldHaltSustained: false };
  }
  return { nextDepth: current, reason: current < rawEff ? 'depth_clamped_to_cap' : null, metrics, shouldHaltSustained: false };
}

export interface CostAttributionRow {
  readonly prNumber: number; readonly prSideRunnerMin: number; readonly postMergePushRunnerMin: number;
  readonly ciReuseHitOnMasterPush: boolean | null; readonly flakeRegime: 'existing_flake' | 'improved_flake';
  readonly arm: 'serial' | 'depth2'; readonly latencyMinutes: number;
}
export interface FactorialCellSummary {
  readonly flakeRegime: 'existing_flake' | 'improved_flake'; readonly arm: 'serial' | 'depth2';
  readonly status: 'observed' | 'empty_zero_prospective_observations'; readonly sampleCount: number;
  readonly meanLatencyMin: number | null; readonly meanPrSideRunnerMin: number | null;
  readonly meanPostMergeRunnerMin: number | null; readonly meanEndToEndRunnerMin: number | null; readonly ciReuseMissRate: number | null;
}
export interface StratumChannelAttribution {
  readonly ciReuseRecoveryChannel: {
    readonly serialPostMergePerPr: number; readonly depth2PostMergePerPr: number; readonly postMergeDeltaPerPr: number;
    readonly ciReuseSavingsPerPr: number; readonly serialCiReuseMissRate: number | null; readonly depth2CiReuseMissRate: number | null;
  };
  readonly speculativePreMergeChannel: {
    readonly serialPreMergePerPr: number; readonly depth2PreMergePerPr: number;
    readonly preMergeDeltaPerPr: number; readonly preMergeCostRatio: number | null;
  };
  readonly reconciliationResidualMin: number; readonly channelsReconcileExact: boolean; readonly netSavingsDrivenPrimarilyByCiReuse: boolean;
}
export interface StratumCostComparison {
  readonly flakeRegime: 'existing_flake' | 'improved_flake';
  readonly status: 'evaluated' | 'missing_matched_serial' | 'empty_zero_prospective_observations';
  readonly prSideCostRatio: number | null; readonly endToEndCostRatio: number | null;
  readonly withinPrSideCeiling: boolean; readonly withinEndToEndCeiling: boolean; readonly channelAttribution: StratumChannelAttribution | null;
}
export interface ComputeCostReport {
  readonly costRatioCeiling: number; readonly pooled: false; readonly pooledAcrossRegimes: false;
  readonly stratified_by_flake_boundary: true; readonly attribute_ci_reuse_savings_to_speculative_throughput: false;
  readonly evaluatedStrataCount: number;
  readonly worstPrSideCostRatio: number | null; readonly worstEndToEndCostRatio: number | null;
  readonly withinPrSideCeiling: boolean; readonly withinEndToEndCeiling: boolean;
  readonly ciReuseTotalObserved: number; readonly ciReuseMissedCount: number; readonly ciReuseMissedRunnerMin: number;
  readonly invalidRowsCount: number; readonly factorialCells: readonly FactorialCellSummary[];
  readonly stratumComparisons: readonly StratumCostComparison[];
  readonly byFlakeRegime: Readonly<Record<'existing_flake' | 'improved_flake', StratumCostComparison>>;
}

const r2 = (v: number): number => Number(v.toFixed(2));
const r4 = (v: number): number => Number(v.toFixed(4));
const meanOf = (nums: readonly number[]): number => (nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length);

function buildStratumComparison(flakeRegime: 'existing_flake' | 'improved_flake', ser: FactorialCellSummary, d2: FactorialCellSummary): StratumCostComparison {
  if (d2.sampleCount === 0) return { flakeRegime, status: 'empty_zero_prospective_observations', prSideCostRatio: null, endToEndCostRatio: null, withinPrSideCeiling: false, withinEndToEndCeiling: false, channelAttribution: null };
  if (ser.sampleCount === 0 || ser.meanPrSideRunnerMin === null || d2.meanPrSideRunnerMin === null || ser.meanEndToEndRunnerMin === null || d2.meanEndToEndRunnerMin === null) {
    return { flakeRegime, status: 'missing_matched_serial', prSideCostRatio: null, endToEndCostRatio: null, withinPrSideCeiling: false, withinEndToEndCeiling: false, channelAttribution: null };
  }
  const prSideCostRatio = ser.meanPrSideRunnerMin > 0 ? r4(d2.meanPrSideRunnerMin / ser.meanPrSideRunnerMin) : null;
  const endToEndCostRatio = ser.meanEndToEndRunnerMin > 0 ? r4(d2.meanEndToEndRunnerMin / ser.meanEndToEndRunnerMin) : null;
  const serPm = ser.meanPostMergeRunnerMin ?? 0, d2Pm = d2.meanPostMergeRunnerMin ?? 0;
  const pmDelta = r2(d2Pm - serPm), ciReuseSavings = r2(serPm - d2Pm);
  const preDelta = r2(d2.meanPrSideRunnerMin - ser.meanPrSideRunnerMin);
  const residual = r4(Math.abs(r2(d2.meanEndToEndRunnerMin - ser.meanEndToEndRunnerMin) - r2(pmDelta + preDelta)));
  return {
    flakeRegime, status: 'evaluated', prSideCostRatio, endToEndCostRatio,
    withinPrSideCeiling: prSideCostRatio !== null && prSideCostRatio <= COST_RATIO_CEILING,
    withinEndToEndCeiling: endToEndCostRatio !== null && endToEndCostRatio <= COST_RATIO_CEILING,
    channelAttribution: {
      ciReuseRecoveryChannel: { serialPostMergePerPr: serPm, depth2PostMergePerPr: d2Pm, postMergeDeltaPerPr: pmDelta, ciReuseSavingsPerPr: ciReuseSavings, serialCiReuseMissRate: ser.ciReuseMissRate, depth2CiReuseMissRate: d2.ciReuseMissRate },
      speculativePreMergeChannel: { serialPreMergePerPr: ser.meanPrSideRunnerMin, depth2PreMergePerPr: d2.meanPrSideRunnerMin, preMergeDeltaPerPr: preDelta, preMergeCostRatio: prSideCostRatio },
      reconciliationResidualMin: residual, channelsReconcileExact: residual <= 0.02, netSavingsDrivenPrimarilyByCiReuse: ciReuseSavings > 0 && preDelta >= 0,
    },
  };
}

/** Unpooled 2x2 factorial attribution: existing_flake and improved_flake independently enforce <= 1.05x. */
export function evaluateCostAndFactorialAttribution(rows: readonly CostAttributionRow[]): ComputeCostReport {
  let ciReuseTotalObserved = 0, ciReuseMissedCount = 0, ciReuseMissedRunnerMin = 0, invalidRowsCount = 0;
  const validRows: CostAttributionRow[] = [];
  for (const r of rows) {
    const validRegime = r.flakeRegime === 'existing_flake' || r.flakeRegime === 'improved_flake';
    const validArm = r.arm === 'serial' || r.arm === 'depth2';
    const validReuse = r.ciReuseHitOnMasterPush === null || typeof r.ciReuseHitOnMasterPush === 'boolean';
    if (!validRegime || !validArm || !validReuse
      || !Number.isFinite(r.prSideRunnerMin) || r.prSideRunnerMin < 0
      || !Number.isFinite(r.postMergePushRunnerMin) || r.postMergePushRunnerMin < 0
      || !Number.isFinite(r.latencyMinutes) || r.latencyMinutes < 0) {
      invalidRowsCount += 1; continue;
    }
    validRows.push(r);
    if (r.ciReuseHitOnMasterPush !== null) {
      ciReuseTotalObserved += 1;
      if (!r.ciReuseHitOnMasterPush) { ciReuseMissedCount += 1; ciReuseMissedRunnerMin += r.postMergePushRunnerMin; }
    }
  }
  const cells: FactorialCellSummary[] = [];
  for (const flakeRegime of ['existing_flake', 'improved_flake'] as const) {
    for (const arm of ['serial', 'depth2'] as const) {
      const sub = validRows.filter((r) => r.flakeRegime === flakeRegime && r.arm === arm);
      const reuseRows = sub.filter((r) => r.ciReuseHitOnMasterPush !== null);
      cells.push({
        flakeRegime, arm, status: sub.length === 0 ? 'empty_zero_prospective_observations' : 'observed', sampleCount: sub.length,
        meanLatencyMin: sub.length === 0 ? null : r2(meanOf(sub.map((r) => r.latencyMinutes))),
        meanPrSideRunnerMin: sub.length === 0 ? null : r2(meanOf(sub.map((r) => r.prSideRunnerMin))),
        meanPostMergeRunnerMin: sub.length === 0 ? null : r2(meanOf(sub.map((r) => r.postMergePushRunnerMin))),
        meanEndToEndRunnerMin: sub.length === 0 ? null : r2(meanOf(sub.map((r) => r.prSideRunnerMin + r.postMergePushRunnerMin))),
        ciReuseMissRate: reuseRows.length === 0 ? null : r4(reuseRows.filter((r) => r.ciReuseHitOnMasterPush === false).length / reuseRows.length),
      });
    }
  }
  const comparisons = (['existing_flake', 'improved_flake'] as const).map((regime) =>
    buildStratumComparison(regime, cells.find((c) => c.flakeRegime === regime && c.arm === 'serial')!, cells.find((c) => c.flakeRegime === regime && c.arm === 'depth2')!));
  const activeD2 = comparisons.filter((s) => s.status !== 'empty_zero_prospective_observations');
  const evaluated = comparisons.filter((s) => s.status === 'evaluated');
  const prRatios = evaluated.map((s) => s.prSideCostRatio).filter((v): v is number => v !== null);
  const e2eRatios = evaluated.map((s) => s.endToEndCostRatio).filter((v): v is number => v !== null);
  return {
    costRatioCeiling: COST_RATIO_CEILING, pooled: false, pooledAcrossRegimes: false,
    stratified_by_flake_boundary: true, attribute_ci_reuse_savings_to_speculative_throughput: false,
    evaluatedStrataCount: evaluated.length,
    worstPrSideCostRatio: prRatios.length > 0 ? Math.max(...prRatios) : null,
    worstEndToEndCostRatio: e2eRatios.length > 0 ? Math.max(...e2eRatios) : null,
    withinPrSideCeiling: invalidRowsCount === 0 && activeD2.length > 0 && activeD2.every((s) => s.withinPrSideCeiling),
    withinEndToEndCeiling: invalidRowsCount === 0 && activeD2.length > 0 && activeD2.every((s) => s.withinEndToEndCeiling),
    ciReuseTotalObserved, ciReuseMissedCount, ciReuseMissedRunnerMin: r2(ciReuseMissedRunnerMin),
    invalidRowsCount, factorialCells: cells, stratumComparisons: comparisons,
    byFlakeRegime: { existing_flake: comparisons[0], improved_flake: comparisons[1] },
  };
}

const VALID_CI_REUSE_REASONS = new Set<string>(['non_strict_stale_base_tree_divergence', 'release_pr_cheap_tier_no_full_ci_dispatch', 'r81_docs_fast_path_no_full_ci_dispatch', 'release_interposition_tree_divergence', 'other_reuse_rejection']);
const VALID_CI_REUSE_STATUS = new Set<string>(CI_REUSE_STATUSES);
const VALID_SERIAL_ACTIONS = new Set<string>(['merged', 'held', 'deferred', 'not_yet_observed']);
const VALID_PREDICTED = new Set<string>(SHADOW_PREDICTED_OUTCOMES);
const VALID_SPEC_OUTCOMES = new Set<string>(SHADOW_SPEC_OUTCOMES);
const WRITER_CODE_RE = /^[A-Z][A-Z0-9]{1,15}-\d+$/;
const HEX_PREFIX_RE = /^[0-9a-f]{12,64}$/i;
const HEX_FULL_64_RE = /^[0-9a-f]{64}$/i;
const PLACEHOLDER_HEX = ['0123456789ab', '1234567890ab', 'deadbeef0000', 'cafebabe0000', 'abcdef012345'];
const FORBIDDEN_LIVE_SOURCES = new Set(['simulated_counterfactual', 'observed_historical', 'historical_replay', 'replay_sim', 'counterfactual_backfill', 'synthetic_replay', 'offline_replay', 'stage1_historical_replay', 'stage1_fault_injection']);
const isValidUtcIso = isStrictUtcIso;

function isValidReceiptHex(v: unknown, full64: boolean): boolean {
  if (typeof v !== 'string') return false;
  const s = v.trim().toLowerCase();
  return (full64 ? HEX_FULL_64_RE : HEX_PREFIX_RE).test(s) && new Set(s).size >= 4 && !PLACEHOLDER_HEX.some((p) => s.startsWith(p));
}

/** Fail-closed validator for receipt-anchored single-writer rotation lineage. */
export function validateWriterLineage(raw: unknown): { readonly ok: boolean; readonly errors: readonly string[]; readonly epochs: readonly WriterLineageEpoch[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['writer_lineage must be an object'], epochs: [] };
  const lin = raw as Record<string, unknown>;
  if (lin.schema_version !== '1.0.0') errors.push('writer_lineage.schema_version must be 1.0.0');
  if (typeof lin.repository !== 'string' || !lin.repository.trim() || !lin.repository.includes('/')) errors.push('writer_lineage.repository invalid');
  if (typeof lin.ruleset_id !== 'number' || !Number.isInteger(lin.ruleset_id) || lin.ruleset_id < 1) errors.push('writer_lineage.ruleset_id invalid');
  if (!Array.isArray(lin.epochs) || lin.epochs.length === 0) return { ok: false, errors: [...errors, 'writer_lineage.epochs must be non-empty'], epochs: [] };
  const epochs: WriterLineageEpoch[] = [], seenThreads = new Set<string>(), seenIssues = new Set<string>(), activeIdx: number[] = [];
  let prevLane = 0;

  for (let i = 0; i < lin.epochs.length; i++) {
    const ep = lin.epochs[i] as Record<string, unknown>;
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) { errors.push(`epochs[${i}] must be an object`); continue; }
    if (typeof ep.lane_number !== 'number' || !Number.isInteger(ep.lane_number) || ep.lane_number < 1) errors.push(`epochs[${i}].lane_number invalid`);
    else if (ep.lane_number <= prevLane) errors.push(`epochs[${i}].lane_number must strictly increase`);
    else prevLane = ep.lane_number;
    if (typeof ep.thread !== 'string' || !WRITER_CODE_RE.test(ep.thread)) errors.push(`epochs[${i}].thread invalid`);
    else if (seenThreads.has(ep.thread)) errors.push(`duplicate writer thread ${ep.thread}`);
    else seenThreads.add(ep.thread);
    if (typeof ep.issue !== 'string' || !WRITER_CODE_RE.test(ep.issue)) errors.push(`epochs[${i}].issue invalid`);
    else if (seenIssues.has(ep.issue)) errors.push(`duplicate writer issue ${ep.issue}`);
    else seenIssues.add(ep.issue);
    if (ep.status === 'active') { activeIdx.push(i); if (ep.retired_at_utc !== null) errors.push(`active epochs[${i}].retired_at_utc must be null`); }
    else if (ep.status === 'retired') { if (!isValidUtcIso(ep.retired_at_utc)) errors.push(`retired epochs[${i}].retired_at_utc invalid`); }
    else errors.push(`epochs[${i}].status invalid`);
    if ((i > 0 || ep.active_from_utc !== null) && !isValidUtcIso(ep.active_from_utc)) errors.push(`epochs[${i}].active_from_utc invalid`);
    if (isValidUtcIso(ep.active_from_utc) && isValidUtcIso(ep.retired_at_utc) && Date.parse(ep.active_from_utc) >= Date.parse(ep.retired_at_utc)) errors.push(`epochs[${i}] active_from_utc >= retired_at_utc`);
    epochs.push(ep as unknown as WriterLineageEpoch);
  }
  if (activeIdx.length !== 1 || activeIdx[0] !== lin.epochs.length - 1) errors.push('writer_lineage must have exactly one active final epoch');
  for (let i = 1; i < epochs.length; i++) {
    const prev = epochs[i - 1], curr = epochs[i];
    if (prev.status !== 'retired') errors.push(`predecessor epochs[${i - 1}] must be retired`);
    if (isValidUtcIso(prev.retired_at_utc) && isValidUtcIso(curr.active_from_utc) && Date.parse(prev.retired_at_utc) > Date.parse(curr.active_from_utc)) errors.push(`overlapping writer window between lane ${prev.lane_number} and ${curr.lane_number}`);
    if (curr.predecessor_thread !== prev.thread || curr.predecessor_issue !== prev.issue) errors.push(`broken predecessor chain at epochs[${i}]`);
    if (typeof curr.handoff_receipt_file !== 'string' || !isCanonicalRepoPath(curr.handoff_receipt_file) || !curr.handoff_receipt_file.endsWith('.json') || curr.handoff_receipt_file.length < 6) errors.push(`invalid handoff_receipt_file at epochs[${i}]`);
    const full = curr.handoff_receipt_sha256, pref = curr.handoff_receipt_sha256_prefix;
    if (full === undefined && pref === undefined) errors.push(`missing handoff receipt sha256 at epochs[${i}]`);
    if (full !== undefined && !isValidReceiptHex(full, true)) errors.push(`invalid handoff_receipt_sha256 at epochs[${i}]`);
    if (pref !== undefined && !isValidReceiptHex(pref, false)) errors.push(`invalid handoff_receipt_sha256_prefix at epochs[${i}]`);
    if (typeof full === 'string' && typeof pref === 'string' && !full.toLowerCase().startsWith(pref.toLowerCase())) errors.push(`handoff_receipt_sha256 prefix mismatch at epochs[${i}]`);
  }
  return { ok: errors.length === 0, errors, epochs };
}

/** Authorizes writer thread/issue at timestampUtc against half-open [active_from_utc, retired_at_utc) epochs. */
export function authorizeWriterAtTimestamp(
  epochs: readonly WriterLineageEpoch[], thread: string, issue: string, timestampUtc: string,
): { readonly ok: boolean; readonly error?: string; readonly epoch?: WriterLineageEpoch } {
  if (!isValidUtcIso(timestampUtc)) return { ok: false, error: 'timestamp_utc invalid for writer authorization' };
  const ts = Date.parse(timestampUtc);
  const expected = epochs.find((ep, idx) =>
    ((idx === 0 && ep.active_from_utc === null) || (isValidUtcIso(ep.active_from_utc) && Date.parse(ep.active_from_utc) <= ts))
    && (ep.retired_at_utc === null || (isValidUtcIso(ep.retired_at_utc) && ts < Date.parse(ep.retired_at_utc))));
  if (!expected) return { ok: false, error: `timestamp ${timestampUtc} outside authorized writer epochs` };
  if (thread !== expected.thread || issue !== expected.issue) return { ok: false, error: `writer ${thread}/${issue} unauthorized at ${timestampUtc}; expected ${expected.thread}/${expected.issue}` };
  return { ok: true, epoch: expected };
}

/** Builds a 6-field bounded live-shadow event receipt aligned with independent scorer validation. */
export function buildLiveShadowEventReceipt(params: {
  readonly repository: string; readonly prNumber: number; readonly observedAtUtc: string;
  readonly flakeRegime: 'existing_flake' | 'improved_flake'; readonly flakeEpoch?: string;
  readonly actualSpeculativeDepth: ShadowDepth;
  readonly prRequiredRunnerMin: number; readonly prRetryRunnerMin: number;
  readonly speculativeUsefulRunnerMin: number; readonly speculativeDiscardedRunnerMin: number;
  readonly postMergeMasterRunnerMin: number; readonly uniqueJobIds: number;
  readonly duplicateJobIdsDeduped?: number; readonly duplicateRunnerMinutesRemoved?: number; readonly jobIdDeduped?: boolean;
  readonly ciReuseStatus: CiReuseStatus; readonly ciReuseMissedReason: CiReuseMissedReason | null; readonly avoidablePostMergeRecomputeRunnerMin?: number;
  readonly soleProtectedWriter: string; readonly writerIssue: string;
  readonly laneNumber?: number | null; readonly handoffReceiptFile?: string | null; readonly handoffReceiptSha256Prefix?: string | null;
  readonly pairedSerialObservationPresent?: boolean; readonly serialAction: LiveShadowEventReceipt['serial_decision']['action'];
  readonly actualOutcome: string; readonly landed: boolean; readonly landedCommitSha: string | null;
  readonly actualLandedTreeSha: string | null; readonly mergeMethod: MergeMethod; readonly decidedAtUtc: string;
  readonly predictedOutcome: ShadowPredictedOutcome; readonly recommendedSlotIndex: 0 | 1;
  readonly speculativeCiExecuted: boolean; readonly speculativeCiOutcome: ShadowSpecOutcome;
  readonly expectedSquashTreeSha: string | null; readonly failClosedReason: string | null;
  readonly divergenceClassification: LiveShadowEventReceipt['divergence_classification'];
  readonly writerLineage?: WriterLineage; readonly programId?: string; readonly issue?: string;
}): LiveShadowEventReceipt {
  const prReq = r2(params.prRequiredRunnerMin), prRetry = r2(params.prRetryRunnerMin);
  const specUseful = r2(params.speculativeUsefulRunnerMin), specDiscarded = r2(params.speculativeDiscardedRunnerMin);
  const postMerge = r2(params.postMergeMasterRunnerMin);
  const total = r2(prReq + prRetry + specUseful + specDiscarded + postMerge);
  const avoidable = params.avoidablePostMergeRecomputeRunnerMin ?? (params.ciReuseStatus === 'miss' ? r2(Math.max(0, postMerge - CALIBRATED_CI_REUSE_HIT_RUNNER_MIN)) : 0);
  const linCheck = params.writerLineage ? validateWriterLineage(params.writerLineage) : null;
  const authTs = isValidUtcIso(params.decidedAtUtc) ? params.decidedAtUtc : params.observedAtUtc;
  const auth = linCheck?.ok ? authorizeWriterAtTimestamp(linCheck.epochs, params.soleProtectedWriter, params.writerIssue, authTs) : null;
  const matched = auth?.ok ? auth.epoch : undefined;
  return {
    schema_version: '2.0.0', receipt_type: 'FIRST_OBSERVED_LIVE_EVENT_RECEIPT',
    ...(params.programId ? { program_id: params.programId } : {}), ...(params.issue ? { issue: params.issue } : {}),
    epistemic_class: 'BOUNDED_LIVE_SHADOW', repository: params.repository, pr_number: params.prNumber, observed_at_utc: params.observedAtUtc,
    flake_regime: params.flakeRegime, ...(params.flakeEpoch ? { flake_epoch: params.flakeEpoch } : {}),
    ...(params.writerLineage ? { writer_lineage: params.writerLineage } : {}), actual_speculative_depth: params.actualSpeculativeDepth,
    observed_runner_consumption: {
      job_id_deduped: params.jobIdDeduped ?? true, unique_job_ids: params.uniqueJobIds,
      duplicate_job_ids_deduped: params.duplicateJobIdsDeduped ?? 0, duplicate_runner_minutes_removed: r2(params.duplicateRunnerMinutesRemoved ?? 0),
      total_inclusive_runner_min: total, pr_required_runner_min: prReq, pr_retry_runner_min: prRetry,
      speculative_useful_runner_min: specUseful, speculative_discarded_runner_min: specDiscarded,
      post_merge_master_runner_min: postMerge, ci_reuse_status: params.ciReuseStatus,
      ci_reuse_missed_reason: params.ciReuseStatus === 'hit' ? null : params.ciReuseMissedReason, avoidable_post_merge_recompute_runner_min: r2(avoidable),
    },
    serial_decision: {
      sole_protected_writer: params.soleProtectedWriter, writer_id: params.writerIssue, writer_issue: params.writerIssue,
      lane_number: params.laneNumber ?? matched?.lane_number ?? null,
      handoff_receipt_file: params.handoffReceiptFile ?? matched?.handoff_receipt_file ?? null,
      handoff_receipt_sha256_prefix: params.handoffReceiptSha256Prefix ?? matched?.handoff_receipt_sha256_prefix ?? matched?.handoff_receipt_sha256?.slice(0, 16) ?? null,
      paired_serial_observation_present: params.pairedSerialObservationPresent ?? true,
      action: params.serialAction, actual_outcome: params.actualOutcome, landed: params.landed,
      landed_commit_sha: params.landedCommitSha, actual_landed_tree_sha: params.actualLandedTreeSha,
      merge_method: params.mergeMethod, decided_at_utc: params.decidedAtUtc,
    },
    shadow_recommendation: {
      predicted_outcome: params.predictedOutcome, recommended_slot_index: params.recommendedSlotIndex,
      speculative_ci_executed: params.speculativeCiExecuted, speculative_ci_outcome: params.speculativeCiOutcome,
      unknown_preserved: params.speculativeCiExecuted === false ? params.speculativeCiOutcome === 'unknown' : true,
      expected_squash_tree_sha: params.expectedSquashTreeSha, merge_method: params.mergeMethod, fail_closed_reason: params.failClosedReason,
    },
    divergence_classification: params.divergenceClassification, zero_shadow_merge_authority_confirmed: true,
    zero_shadow_merge_authority_proof: {
      merge_mutations_by_train: 0, authority_mode: 'shadow_zero_merge_authority', shadow_only: true,
      sole_protected_writer: params.soleProtectedWriter, sole_protected_writer_issue: params.writerIssue,
      sole_protected_writer_unchanged: true, sole_protected_writer_lineage_verified: Boolean(auth?.ok), stage3_authorized: false,
    },
  };
}

function checkNoSubstitutedSimulation(r: Record<string, unknown>, errors: string[]): void {
  for (const k of ['is_simulated', 'is_historical_replay', 'backfilled', 'backfilled_from_replay', 'substitute_simulation_for_empty_cell']) {
    if (r[k] === true) errors.push(`substituted_simulation_flag:${k}=true`);
  }
  for (const k of ['epistemic_class', 'observation_source', 'data_source', 'timing_source', 'source']) {
    const v = r[k];
    if (typeof v === 'string' && v.trim()) {
      const n = v.trim().toLowerCase();
      if (FORBIDDEN_LIVE_SOURCES.has(n) || n.includes('simulat') || n.includes('counterfactual') || n.includes('historical_replay') || n.includes('backfill')) {
        errors.push(`substituted_simulation_source:${k}=${v}`);
      }
    }
  }
}

function validateRunnerConsumption(rc: unknown, errors: string[]): void {
  if (!rc || typeof rc !== 'object' || Array.isArray(rc)) { errors.push('observed_runner_consumption missing'); return; }
  const c = rc as Record<string, unknown>;
  const keys = ['pr_required_runner_min', 'pr_retry_runner_min', 'speculative_useful_runner_min', 'speculative_discarded_runner_min', 'post_merge_master_runner_min', 'total_inclusive_runner_min'] as const;
  let numsOk = true;
  for (const k of keys) if (typeof c[k] !== 'number' || !Number.isFinite(c[k] as number) || (c[k] as number) < 0) { errors.push(`observed_runner_consumption.${k} invalid`); numsOk = false; }
  if (numsOk) {
    const sum = (c.pr_required_runner_min as number) + (c.pr_retry_runner_min as number) + (c.speculative_useful_runner_min as number) + (c.speculative_discarded_runner_min as number) + (c.post_merge_master_runner_min as number);
    if (Math.abs((c.total_inclusive_runner_min as number) - sum) > 0.02) errors.push('observed_runner_consumption.total_inclusive_runner_min mismatch');
  }
  for (const ok of ['duplicate_job_ids_deduped', 'duplicate_runner_minutes_removed', 'avoidable_post_merge_recompute_runner_min'] as const) {
    if (c[ok] !== undefined && (typeof c[ok] !== 'number' || !Number.isFinite(c[ok] as number) || (c[ok] as number) < 0)) errors.push(`observed_runner_consumption.${ok} invalid`);
  }
  if (typeof c.unique_job_ids !== 'number' || !Number.isInteger(c.unique_job_ids) || c.unique_job_ids < 1) errors.push('observed_runner_consumption.unique_job_ids must be >= 1');
  if (c.job_id_deduped !== true) errors.push('observed_runner_consumption.job_id_deduped must be true');
  if (typeof c.ci_reuse_status !== 'string' || !VALID_CI_REUSE_STATUS.has(c.ci_reuse_status)) errors.push('observed_runner_consumption.ci_reuse_status invalid');
  else if (c.ci_reuse_status === 'miss' && (typeof c.ci_reuse_missed_reason !== 'string' || !VALID_CI_REUSE_REASONS.has(c.ci_reuse_missed_reason))) errors.push('observed_runner_consumption.ci_reuse_missed_reason required when ci_reuse_status=miss');
  else if (c.ci_reuse_status === 'hit' && c.ci_reuse_missed_reason !== undefined && c.ci_reuse_missed_reason !== null) errors.push('observed_runner_consumption.ci_reuse_missed_reason must be null or omitted when ci_reuse_status=hit');
}

function epochHandoffMatches(ie: WriterLineageEpoch, te: WriterLineageEpoch): boolean {
  if ((ie.handoff_receipt_file ?? null) !== (te.handoff_receipt_file ?? null)) return false;
  const tFull = te.handoff_receipt_sha256?.trim().toLowerCase() ?? null;
  const tPref = te.handoff_receipt_sha256_prefix?.trim().toLowerCase() ?? null;
  const iFull = ie.handoff_receipt_sha256?.trim().toLowerCase() ?? null;
  const iPref = ie.handoff_receipt_sha256_prefix?.trim().toLowerCase() ?? null;
  if (tFull === null && tPref === null) return iFull === null && iPref === null;
  if (tFull !== null && (iFull !== tFull || (iPref !== null && !tFull.startsWith(iPref)))) return false;
  if (tPref !== null && ((iFull === null && iPref === null) || (iFull !== null && !iFull.startsWith(tPref)) || (iPref !== null && !iPref.startsWith(tPref)))) return false;
  return true;
}

const VALID_ACTUAL_OUTCOMES = new Set<string>([...SHADOW_ACTUAL_OUTCOMES, 'merged', 'held', 'deferred']);
const LANDED_ACTUAL_OUTCOMES = new Set<string>(['landed_clean', 'landed_after_retry', 'landed_after_release_interposition', 'reverted_post_merge', 'merged']);
const NON_LANDED_ACTUAL_OUTCOMES = new Set<string>(['closed_unmerged', 'conflict_or_failed', 'not_yet_observed', 'unknown', 'held', 'deferred']);
const NON_EXACT_ACTUAL_OUTCOMES = new Set<string>(['reverted_post_merge', 'not_yet_observed', 'unknown']);

function validateDivergenceConsistency(
  dc: unknown, sd: Record<string, unknown> | undefined, sr: Record<string, unknown> | undefined, errors: string[],
): void {
  if (dc === 'unsafe_divergence') errors.push('divergence_classification unsafe_divergence triggers immediate stop/rollback');
  else if (dc !== 'exact_match' && dc !== 'safe_conservative_mismatch') errors.push('divergence_classification invalid');
  if (!sd || !sr) return;
  const serialLanded = sd.landed === true || sd.action === 'merged';
  const actualOutcome = typeof sd.actual_outcome === 'string' ? sd.actual_outcome.trim().toLowerCase() : '';
  const predictedOutcome = typeof sr.predicted_outcome === 'string' ? sr.predicted_outcome : '';
  const treeMatches = isValidNonZeroSha40(sd.actual_landed_tree_sha) && isValidNonZeroSha40(sr.expected_squash_tree_sha)
    && sd.actual_landed_tree_sha.toLowerCase() === sr.expected_squash_tree_sha.toLowerCase();
  const methodMismatch = typeof sd.merge_method === 'string' && typeof sr.merge_method === 'string' && sd.merge_method !== sr.merge_method;

  if (serialLanded && NON_LANDED_ACTUAL_OUTCOMES.has(actualOutcome)) {
    errors.push(`serial_decision.landed=true conflicts with actual_outcome=${actualOutcome}`);
  }
  if (!serialLanded && LANDED_ACTUAL_OUTCOMES.has(actualOutcome)) {
    errors.push(`serial_decision.landed=false conflicts with actual_outcome=${actualOutcome}`);
  }
  if (predictedOutcome === 'would_land_clean') {
    if (!serialLanded) errors.push('divergence_classification:would_land_clean conflicts with non-landed serial_decision (unsafe_divergence)');
    if (actualOutcome === 'reverted_post_merge') errors.push('divergence_classification:would_land_clean conflicts with reverted_post_merge (unsafe_divergence)');
    if (serialLanded && !treeMatches) errors.push('divergence_classification:would_land_clean landed-tree mismatch is unsafe_divergence');
    if (methodMismatch) errors.push('divergence_classification:would_land_clean conflicts with mismatched merge_method (unsafe_divergence)');
    if (dc === 'safe_conservative_mismatch') errors.push('divergence_classification:would_land_clean cannot be classified as safe_conservative_mismatch');
  }
  if (dc === 'exact_match') {
    if (predictedOutcome === 'unknown') errors.push('divergence_classification exact_match conflicts with predicted_outcome=unknown');
    if (NON_EXACT_ACTUAL_OUTCOMES.has(actualOutcome)) errors.push(`divergence_classification exact_match conflicts with actual_outcome=${actualOutcome}`);
    if (methodMismatch) errors.push('divergence_classification exact_match conflicts with mismatched merge_method');
    if (serialLanded && predictedOutcome !== 'would_land_clean') errors.push('divergence_classification exact_match with landed serial_decision requires predicted_outcome=would_land_clean');
    if (serialLanded && !treeMatches) errors.push('divergence_classification exact_match conflicts with actual_landed_tree_sha != expected_squash_tree_sha');
  }
}

function resolveReceiptLineage(
  r: Record<string, unknown>,
  options: { readonly writerLineage?: WriterLineage; readonly defaultLineage?: WriterLineage },
  authTs: string,
  errors: string[],
): { readonly epochs: readonly WriterLineageEpoch[] | null; readonly inlinePrefixEpochs: readonly WriterLineageEpoch[] | null } {
  const trustedRaw = options.writerLineage ?? options.defaultLineage;
  const trusted = trustedRaw !== undefined ? validateWriterLineage(trustedRaw) : null;
  if (trusted && !trusted.ok) errors.push(...trusted.errors.map((e) => `trusted_lineage:${e}`));
  if (trusted?.ok && trustedRaw && typeof r.repository === 'string' && trustedRaw.repository.toLowerCase() !== r.repository.toLowerCase()) {
    errors.push('trusted_lineage:repository disagrees with receipt repository');
  }
  const inlineRaw = r.writer_lineage;
  const inline = inlineRaw !== undefined ? validateWriterLineage(inlineRaw) : null;
  if (inline && !inline.ok) errors.push(...inline.errors.map((e) => `inline_lineage:${e}`));
  if (inline?.ok) {
    const inlineObj = inlineRaw as Record<string, unknown>;
    if (typeof r.repository === 'string' && typeof inlineObj.repository === 'string' && inlineObj.repository.toLowerCase() !== r.repository.toLowerCase()) {
      errors.push('inline_lineage:repository disagrees with receipt repository');
    }
    if (trusted?.ok && trustedRaw) {
      if (typeof inlineObj.repository !== 'string' || inlineObj.repository.toLowerCase() !== trustedRaw.repository.toLowerCase() || inlineObj.ruleset_id !== trustedRaw.ruleset_id) {
        errors.push('inline_lineage:repository or ruleset_id disagrees with trusted lineage');
      }
      const isPrefix = inline.epochs.length >= 1 && inline.epochs.length < trusted.epochs.length;
      const anchorOk = inline.epochs.length >= 1 && inline.epochs.length <= trusted.epochs.length && inline.epochs.every((ie, idx) => {
        const te = trusted.epochs[idx];
        const baseMatch = ie.lane_number === te.lane_number && ie.thread === te.thread && ie.issue === te.issue
          && ie.active_from_utc === te.active_from_utc && epochHandoffMatches(ie, te);
        if (!baseMatch) return false;
        const isLastPrefixSnapshot = isPrefix && idx === inline.epochs.length - 1;
        return isLastPrefixSnapshot
          ? (ie.status === 'active' && ie.retired_at_utc === null)
          : (ie.status === te.status && ie.retired_at_utc === te.retired_at_utc);
      });
      if (!anchorOk) errors.push('inline_lineage:does not match trusted anchor lineage');
      if (anchorOk && isPrefix) {
        const retiredBoundary = trusted.epochs[inline.epochs.length - 1].retired_at_utc;
        if (!isValidUtcIso(authTs) || !isValidUtcIso(retiredBoundary) || Date.parse(authTs) >= Date.parse(retiredBoundary)) {
          errors.push('inline_lineage:prefix snapshot cannot cover post-rotation timestamp');
        }
        return { epochs: trusted.epochs, inlinePrefixEpochs: inline.epochs };
      }
      return { epochs: trusted.epochs, inlinePrefixEpochs: null };
    }
    return { epochs: inline.epochs, inlinePrefixEpochs: null };
  }
  return { epochs: trusted?.ok ? trusted.epochs : null, inlinePrefixEpochs: null };
}

/** Fail-closed validator for all 6 mandatory fields, zero-authority proof, anti-substitution, and writer lineage. */
export function validateLiveShadowEventReceipt(
  raw: unknown, options: { readonly writerLineage?: WriterLineage; readonly defaultLineage?: WriterLineage } = {},
): { readonly ok: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['receipt must be a JSON object'] };
  const r = raw as Record<string, unknown>;
  checkNoSubstitutedSimulation(r, errors);
  if (r.schema_version !== '2.0.0') errors.push('schema_version must be 2.0.0');
  if (r.epistemic_class !== 'BOUNDED_LIVE_SHADOW') errors.push('epistemic_class must be BOUNDED_LIVE_SHADOW');
  if (typeof r.repository !== 'string' || !r.repository.trim() || !r.repository.includes('/')) errors.push('repository invalid');
  if (typeof r.pr_number !== 'number' || !Number.isInteger(r.pr_number) || r.pr_number < 1) errors.push('pr_number invalid');
  if (r.flake_regime !== 'existing_flake' && r.flake_regime !== 'improved_flake') errors.push('flake_regime invalid');
  if (!isValidUtcIso(r.observed_at_utc)) errors.push('observed_at_utc missing or invalid');
  const sd = r.serial_decision as Record<string, unknown> | undefined;
  const authTs = sd && isValidUtcIso(sd.decided_at_utc) ? sd.decided_at_utc : (isValidUtcIso(r.observed_at_utc) ? r.observed_at_utc : '');
  const { epochs, inlinePrefixEpochs } = resolveReceiptLineage(r, options, authTs, errors);
  const depth = r.actual_speculative_depth;
  if (depth !== 1 && depth !== 2) errors.push('actual_speculative_depth must be 1 or 2');
  validateRunnerConsumption(r.observed_runner_consumption, errors);
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) errors.push('serial_decision missing');
  else {
    if (typeof sd.sole_protected_writer !== 'string' || !sd.sole_protected_writer.trim()) errors.push('serial_decision.sole_protected_writer missing');
    const hasWriterIssue = sd.writer_issue !== undefined, hasWriterId = sd.writer_id !== undefined;
    const writerIssue = typeof sd.writer_issue === 'string' && sd.writer_issue.length > 0 && sd.writer_issue === sd.writer_issue.trim() ? sd.writer_issue : '';
    const writerId = typeof sd.writer_id === 'string' && sd.writer_id.length > 0 && sd.writer_id === sd.writer_id.trim() ? sd.writer_id : '';
    if (hasWriterIssue && !writerIssue) errors.push('serial_decision.writer_issue invalid');
    if (hasWriterId && !writerId) errors.push('serial_decision.writer_id invalid');
    if (writerIssue && writerId && writerId !== writerIssue) errors.push('serial_decision.writer_id disagrees with serial_decision.writer_issue');
    const issueId = writerIssue || writerId;
    if (!issueId) errors.push('serial_decision.writer_id missing');
    if (sd.paired_serial_observation_present !== true) errors.push('serial_decision.paired_serial_observation_present must be true');
    if (typeof sd.landed !== 'boolean') errors.push('serial_decision.landed must be boolean');
    if (sd.action !== undefined && (typeof sd.action !== 'string' || !VALID_SERIAL_ACTIONS.has(sd.action))) errors.push('serial_decision.action invalid');
    else if (sd.action === 'merged' && sd.landed !== true) errors.push('serial_decision.action=merged requires landed=true');
    else if (sd.action !== undefined && sd.action !== 'merged' && sd.landed === true) errors.push(`serial_decision.landed=true conflicts with action=${sd.action}`);
    const normActualOutcome = typeof sd.actual_outcome === 'string' ? sd.actual_outcome.trim().toLowerCase() : '';
    if (!normActualOutcome || !VALID_ACTUAL_OUTCOMES.has(normActualOutcome)) errors.push('serial_decision.actual_outcome missing or invalid');
    if (sd.paired_serial_observation_present === true && (sd.action === 'not_yet_observed' || normActualOutcome === 'not_yet_observed')) {
      errors.push('serial_decision.paired_serial_observation_present=true conflicts with not_yet_observed');
    }
    if (sd.merge_method !== undefined && sd.merge_method !== 'merge' && sd.merge_method !== 'squash') errors.push('serial_decision.merge_method invalid');
    if (!isValidUtcIso(sd.decided_at_utc)) errors.push('serial_decision.decided_at_utc invalid');
    const needSha = sd.action === 'merged' || sd.landed === true;
    if (needSha ? !isValidNonZeroSha40(sd.actual_landed_tree_sha) : (sd.actual_landed_tree_sha !== null && !isValidNonZeroSha40(sd.actual_landed_tree_sha))) {
      errors.push('serial_decision.actual_landed_tree_sha invalid');
    }
    if (sd.landed_commit_sha !== undefined && (needSha ? !isValidNonZeroSha40(sd.landed_commit_sha) : (sd.landed_commit_sha !== null && !isValidNonZeroSha40(sd.landed_commit_sha)))) {
      errors.push('serial_decision.landed_commit_sha invalid');
    }
    if (epochs && typeof sd.sole_protected_writer === 'string' && issueId) {
      const auth = authorizeWriterAtTimestamp(epochs, sd.sole_protected_writer, issueId, authTs);
      if (!auth.ok) errors.push(`serial_decision:${auth.error}`);
      else {
        if (inlinePrefixEpochs) {
          const inlineAuth = authorizeWriterAtTimestamp(inlinePrefixEpochs, sd.sole_protected_writer, issueId, authTs);
          if (!inlineAuth.ok) errors.push(`serial_decision:inline_lineage:${inlineAuth.error}`);
        }
        if (auth.epoch) {
          if (sd.lane_number !== undefined && sd.lane_number !== null && sd.lane_number !== auth.epoch.lane_number) {
            errors.push('serial_decision.lane_number disagrees with authorized epoch');
          }
          if (sd.handoff_receipt_file !== undefined && sd.handoff_receipt_file !== null && sd.handoff_receipt_file !== auth.epoch.handoff_receipt_file) {
            errors.push('serial_decision.handoff_receipt_file disagrees with authorized epoch');
          }
          if (sd.handoff_receipt_sha256_prefix !== undefined && sd.handoff_receipt_sha256_prefix !== null) {
            const sdHex = typeof sd.handoff_receipt_sha256_prefix === 'string' ? sd.handoff_receipt_sha256_prefix.trim().toLowerCase() : '';
            const epFull = auth.epoch.handoff_receipt_sha256?.trim().toLowerCase() ?? null;
            const epPref = auth.epoch.handoff_receipt_sha256_prefix?.trim().toLowerCase() ?? null;
            const okPref = isValidReceiptHex(sdHex, false) && (epFull !== null || epPref !== null) && (epFull === null || epFull.startsWith(sdHex)) && (epPref === null || sdHex.startsWith(epPref));
            if (!okPref) errors.push('serial_decision.handoff_receipt_sha256_prefix disagrees with authorized epoch');
          }
        }
      }
    }
  }
  const sr = r.shadow_recommendation as Record<string, unknown> | undefined;
  if (!sr || typeof sr !== 'object' || Array.isArray(sr)) errors.push('shadow_recommendation missing');
  else {
    if (typeof sr.predicted_outcome !== 'string' || !VALID_PREDICTED.has(sr.predicted_outcome)) errors.push('shadow_recommendation.predicted_outcome invalid');
    if (sr.recommended_slot_index !== undefined && ((sr.recommended_slot_index !== 0 && sr.recommended_slot_index !== 1) || (typeof depth === 'number' && sr.recommended_slot_index >= depth))) {
      errors.push('shadow_recommendation.recommended_slot_index out of bounds');
    }
    if (sr.merge_method !== undefined && sr.merge_method !== 'merge' && sr.merge_method !== 'squash') errors.push('shadow_recommendation.merge_method invalid');
    if (typeof sr.speculative_ci_executed !== 'boolean') errors.push('shadow_recommendation.speculative_ci_executed must be boolean');
    if (typeof sr.speculative_ci_outcome !== 'string' || !VALID_SPEC_OUTCOMES.has(sr.speculative_ci_outcome)) errors.push('shadow_recommendation.speculative_ci_outcome invalid');
    if (sr.speculative_ci_executed === false && sr.speculative_ci_outcome === 'pass') errors.push('shadow_recommendation:UNKNOWN_COERCED_TO_PASS');
    if (sr.predicted_outcome === 'would_land_clean' && (sr.speculative_ci_executed !== true || sr.speculative_ci_outcome !== 'pass')) {
      errors.push('shadow_recommendation:would_land_clean requires speculative_ci_executed=true and speculative_ci_outcome=pass');
    }
    if (sr.speculative_ci_outcome === 'unknown' && sr.unknown_preserved !== true) errors.push('shadow_recommendation.unknown_preserved must be true for unknown outcome');
    if (sr.expected_squash_tree_sha !== null && !isValidNonZeroSha40(sr.expected_squash_tree_sha)) errors.push('shadow_recommendation.expected_squash_tree_sha invalid');
    if (sr.fail_closed_reason !== undefined && sr.fail_closed_reason !== null && (typeof sr.fail_closed_reason !== 'string' || !sr.fail_closed_reason.trim())) errors.push('shadow_recommendation.fail_closed_reason invalid');
  }
  validateDivergenceConsistency(r.divergence_classification, sd, sr, errors);
  if (r.zero_shadow_merge_authority_confirmed !== true) errors.push('zero_shadow_merge_authority_confirmed must be true');
  const proof = r.zero_shadow_merge_authority_proof as Record<string, unknown> | undefined;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) errors.push('zero_shadow_merge_authority_proof missing');
  else {
    if (proof.merge_mutations_by_train !== 0) errors.push('zero_shadow_merge_authority_proof.merge_mutations_by_train must be 0');
    if (proof.authority_mode !== 'shadow_zero_merge_authority' || proof.stage3_authorized !== false) errors.push('zero_shadow_merge_authority_proof authority_mode/stage3_authorized invalid');
    if (proof.shadow_only !== true) errors.push('zero_shadow_merge_authority_proof.shadow_only must be true');
    if (proof.sole_protected_writer_lineage_verified === true && epochs === null) {
      errors.push('zero_shadow_merge_authority_proof.sole_protected_writer_lineage_verified requires verified writer_lineage');
    }
    if (proof.sole_protected_writer_unchanged !== true && !(proof.sole_protected_writer_lineage_verified === true && epochs !== null)) {
      errors.push('zero_shadow_merge_authority_proof writer exclusivity unconfirmed');
    }
    if (typeof proof.sole_protected_writer !== 'string' || !proof.sole_protected_writer.trim() || typeof proof.sole_protected_writer_issue !== 'string' || !proof.sole_protected_writer_issue.trim()) {
      errors.push('zero_shadow_merge_authority_proof writer identifiers missing');
    } else {
      if (sd && typeof sd.sole_protected_writer === 'string' && sd.sole_protected_writer !== proof.sole_protected_writer) {
        errors.push('zero_shadow_merge_authority_proof.sole_protected_writer disagrees with serial_decision');
      }
      const sdIssues = [sd?.writer_issue, sd?.writer_id].filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (sdIssues.some((v) => v !== proof.sole_protected_writer_issue)) {
        errors.push('zero_shadow_merge_authority_proof.sole_protected_writer_issue disagrees with serial_decision');
      }
      if (epochs) {
        const auth = authorizeWriterAtTimestamp(epochs, proof.sole_protected_writer, proof.sole_protected_writer_issue, authTs);
        if (!auth.ok) errors.push(`zero_shadow_merge_authority_proof:${auth.error}`);
        else if (inlinePrefixEpochs) {
          const inlineAuth = authorizeWriterAtTimestamp(inlinePrefixEpochs, proof.sole_protected_writer, proof.sole_protected_writer_issue, authTs);
          if (!inlineAuth.ok) errors.push(`zero_shadow_merge_authority_proof:inline_lineage:${inlineAuth.error}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
