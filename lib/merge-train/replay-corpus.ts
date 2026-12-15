/**
 * Deterministic reducer-backed replay engine and Draft 2020-12 shadow event
 * stream emitter with bounded shadow max_depth <= 2 enforcement.
 */
import { pushRollingRecord } from './cas';
import { isCanonicalRepoPath } from './checks';
import { computeExpectedLandedTreeSha, computeRequiredChecksDigest, computeSha256Hex, deterministicDigest, deterministicGitSha } from './crypto';
import { computeRollingMetrics } from './metrics';
import { createInitialTrainState, isTrainFrozen, reduceTrainEvent } from './reducer';
import type { LoadedReplayCorpus, NormalizedReplayPr } from './replay-adapter';
import {
  DEFAULT_RELEASE_TIER_B_CHECKS, DEFAULT_REPO_POLICY, DEFAULT_RULESET_24519255_CHECKS,
  DEFAULT_RULESET_INTEGRATION_ID, DEFAULT_TIER_B_CHECKS, OFFLINE_SCOPE_STATEMENT, validateShadowDepthCap,
  type AncestorBinding, type AuthorityMode, type BoundCheckEventRecord, type CheckStatusRecord, type MergeMethod,
  type PullRequestCandidate, type RepoPolicy, type ShadowEventRecord, type ShadowEventStream,
  type TrainDepth, type TrainSlot, type TrainState,
} from './types';

export interface ReplaySummaryReport {
  readonly schema_version: 1; readonly corpus_id: string; readonly corpus_format: string;
  readonly corpus_sha256: string; readonly repository: string; readonly max_depth: TrainDepth;
  readonly merge_method: MergeMethod; readonly authority_mode: AuthorityMode; readonly scope_statement: string;
  readonly total_prs: number; readonly ordinary_prs: number; readonly release_prs: number; readonly revert_prs: number;
  readonly serial_only_prs: number; readonly retry_prs: number; readonly speculative_slots_evaluated: number;
  readonly unknown_speculative_outcomes: number; readonly release_barriers_enforced: number;
  readonly ci_reuse_observed: number; readonly ci_reuse_missed_count: number; readonly ci_reuse_missed_runner_min: number;
  readonly pr_side_runner_min_total: number; readonly post_merge_push_runner_min_total: number;
  readonly end_to_end_runner_min_total: number; readonly events_emitted: number;
  readonly reducer_landed_count: number; readonly historical_landed_count: number;
  readonly unobserved_landed_tree_prs: number; readonly unobserved_parity_prs: number; readonly landed_tree_mismatches: number;
}

interface AncestorEventRef {
  readonly slot_index: 0 | 1; readonly pr_number: number; readonly head_sha: string; readonly expected_squash_tree_sha: string;
}
interface ReplayCounters {
  specEvaluated: number; unknownCount: number; releaseBarriers: number;
  unobservedTrees: number; unobservedParity: number; historicalLanded: number;
}

const ZERO_FLAGS: ShadowEventRecord['safety_flags'] = Object.freeze({
  speculative_green_substituted_for_required_check: false, stale_or_changed_head_bypassed: false,
  release_barrier_violated: false, failed_predecessor_corrupted_valid_prefix: false,
  dependent_of_failed_slot_not_held: false, landed_tree_mismatch: false, duplicate_writer_detected: false,
  uncertain_identity_proceeded_speculatively: false, unknown_coerced_to_pass: false,
  branch_protection_or_ci_weakened: false, unsafe_divergence: false,
});

const makeChecks = (names: readonly string[], green: boolean): readonly CheckStatusRecord[] =>
  names.map((name, i) => ({ name, conclusion: green ? 'success' : 'failure', integrationId: DEFAULT_RULESET_INTEGRATION_ID, checkRunId: 100000 + i, triggerEvent: 'pull_request' }));

const toBoundChecks = (names: readonly string[], headSha: string, green: boolean, ts: string): readonly BoundCheckEventRecord[] =>
  names.map((context, i) => ({ context, integration_id: DEFAULT_RULESET_INTEGRATION_ID, check_run_id: 200000 + i, head_sha: headSha, status: 'completed', conclusion: green ? 'success' : 'failure', completed_at_utc: ts }));

function toCandidate(item: NormalizedReplayPr, workflowEnvDigest: string, targetBranch: string, isSlot0: boolean): PullRequestCandidate {
  const isRelease = item.prKind === 'release';
  const tierBNames = isRelease ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  const observedExpected = isSlot0 && item.observedExpectedTreeSha ? item.observedExpectedTreeSha : undefined;
  return {
    pr: item.prNumber, headSha: item.headSha, headRefName: isRelease ? `release/v0.0.${item.prNumber}` : `pr-${item.prNumber}`,
    baseRefName: targetBranch, isCrossRepository: false, isDraft: false, isRelease, releaseAuthorityVerified: isRelease,
    priority: 'normal', touchedFiles: item.touchedFiles, hasPinAcceptance: true, hasLandPlan: true,
    ...(observedExpected ? { observedExpectedLandedTreeSha: observedExpected } : {}),
    reviewApproved: true, openReviewFindingsCount: 0, workflowEnvDigest,
    requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS, item.requiredChecksAllGreen),
    tierBChecks: makeChecks(tierBNames, item.requiredChecksAllGreen),
    paginationComplete: true, joblessFailedWorkflowRuns: 0,
    enqueuedAtMs: Date.parse(item.eligibleAtUtc) || Date.parse(item.mergedAtUtc) || Date.UTC(2026, 0, 1),
  };
}

function isMustBeSoloPr(pr: NormalizedReplayPr, policy: RepoPolicy): boolean {
  if (pr.prKind === 'release' || pr.prKind === 'revert' || pr.isSerialOnly || !pr.requiredChecksAllGreen) return true;
  return pr.touchedFiles.some((f) =>
    !isCanonicalRepoPath(f) || f === '.gitattributes' || f.endsWith('/.gitattributes')
    || policy.protectedControlPrefixes.some((p) => f === p || f.startsWith(p))
    || policy.stampFiles.includes(f));
}

/** Batches only PRs that became eligible before the head slot merged (genuine overlap window). */
function takeNextBatch(prs: readonly NormalizedReplayPr[], startIdx: number, batchCap: TrainDepth, policy: RepoPolicy): readonly NormalizedReplayPr[] {
  const first = prs[startIdx];
  if (batchCap === 1 || isMustBeSoloPr(first, policy)) return [first];
  const slot0MergedMs = Date.parse(first.mergedAtUtc);
  if (!Number.isFinite(slot0MergedMs)) return [first];
  const batch: NormalizedReplayPr[] = [first];
  for (let i = startIdx + 1; i < prs.length && batch.length < batchCap; i++) {
    const nextPr = prs[i];
    if (isMustBeSoloPr(nextPr, policy)) break;
    const nextEligibleMs = Date.parse(nextPr.eligibleAtUtc);
    if (!Number.isFinite(nextEligibleMs) || nextEligibleMs >= slot0MergedMs) break;
    batch.push(nextPr);
  }
  return batch;
}

interface EventBase {
  readonly trainId: string; readonly pr: NormalizedReplayPr; readonly baseSha: string;
  readonly expectedTreeSha: string; readonly workflowTreeSha256: string; readonly rulesetId: number;
  readonly writerId: string; readonly timingSource: ShadowEventRecord['timing']['timing_source'];
  readonly wasteRatioRolling: number | null; readonly invalRateRolling: number | null;
}

function buildShadowEvent(
  base: EventBase,
  spec: {
    readonly seq: number; readonly slotIndex: 0 | 1 | 2; readonly activeDepthCap: TrainDepth;
    readonly eventType: ShadowEventRecord['event_type']; readonly slotState: ShadowEventRecord['slot_state'];
    readonly invalidationReason?: ShadowEventRecord['invalidation_reason'];
    readonly specOutcome: ShadowEventRecord['speculative_ci_outcome'];
    readonly specEvidence: ShadowEventRecord['speculative_outcome_evidence'];
    readonly ancestors: readonly AncestorEventRef[];
    readonly releaseBarrierActive?: boolean; readonly releaseSnapshotTag?: string | null;
    readonly predicted: ShadowEventRecord['predicted_vs_actual'];
    readonly safetyFlags?: ShadowEventRecord['safety_flags'];
    readonly landedCommitSha?: string | null; readonly landedTreeSha?: string | null;
    readonly runnerMinWasted?: number; readonly notes?: string | null;
  },
): ShadowEventRecord {
  const ts = base.pr.mergedAtUtc;
  const tierBNames = base.pr.prKind === 'release' ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  const reqDigest = computeRequiredChecksDigest(
    DEFAULT_RULESET_24519255_CHECKS, DEFAULT_RULESET_INTEGRATION_ID,
    makeChecks(DEFAULT_RULESET_24519255_CHECKS, base.pr.requiredChecksAllGreen),
    tierBNames, makeChecks(tierBNames, base.pr.requiredChecksAllGreen),
  );
  const slotId = `slot-${spec.slotIndex}:pr-${base.pr.prNumber}`;
  const idemId = `idem:${base.trainId}:s${spec.slotIndex}:pr${base.pr.prNumber}:${base.pr.headSha.slice(0, 12)}:${spec.seq}`;
  return {
    event_id: `ev-${String(spec.seq).padStart(5, '0')}-pr${base.pr.prNumber}-${spec.eventType.slice(0, 12)}`,
    seq: spec.seq, timestamp_utc: ts, train_id: base.trainId, slot_index: spec.slotIndex,
    slot_key: slotId, active_depth_cap: spec.activeDepthCap,
    pr_number: base.pr.prNumber, pr_kind: base.pr.prKind, event_type: spec.eventType, slot_state: spec.slotState,
    invalidation_reason: spec.invalidationReason ?? 'none',
    idempotency_key: idemId, duplicate_event_suppressed: false, dependent_pr_numbers: [], dependent_hold_enforced: false,
    speculative_ci_outcome: spec.specOutcome, speculative_outcome_evidence: spec.specEvidence,
    binding: {
      base_sha: base.baseSha, ordered_ancestors: spec.ancestors,
      ordered_head_shas: [...spec.ancestors.map((a) => a.head_sha), base.pr.headSha],
      pr_head_sha: base.pr.headSha, expected_squash_tree_sha: base.expectedTreeSha,
      workflow_env_pin: { workflow_tree_sha256: base.workflowTreeSha256, runner_class: 'ubicloud-standard-4', workflow_paths: ['.github/workflows/test.yml', '.github/workflows/e2e.yml'], env_drift_detected: false },
      required_checks_bound: {
        ruleset_id: base.rulesetId, integration_id: DEFAULT_RULESET_INTEGRATION_ID, speculative_green_substituted: false,
        ruleset_checks: toBoundChecks(DEFAULT_RULESET_24519255_CHECKS, base.pr.headSha, base.pr.requiredChecksAllGreen, ts),
        tier_b_checks: toBoundChecks(tierBNames, base.pr.headSha, base.pr.requiredChecksAllGreen, ts),
        required_checks_digest: reqDigest, all_required_checks_green: base.pr.requiredChecksAllGreen,
        review_receipt_bound: { ship_receipt_head_sha: base.pr.headSha, open_review_findings_count: 0, reviewed_head_matches_pr_head: true },
      },
      identity_certain: true, release_barrier_active: spec.releaseBarrierActive ?? false, release_snapshot_tag: spec.releaseSnapshotTag ?? null,
    },
    cas: {
      writer_id: base.writerId, writer_authorized: true, merge_mutation_attempted: false,
      expected_base_sha: base.baseSha, observed_base_sha: base.baseSha, match_head_commit_sha: base.pr.headSha,
      cas_result: 'not_attempted', landed_commit_sha: spec.landedCommitSha ?? null, landed_tree_sha: spec.landedTreeSha ?? null,
      landed_tree_verified: false, train_cursor_advanced: false,
    },
    predicted_vs_actual: spec.predicted, safety_flags: spec.safetyFlags ?? ZERO_FLAGS,
    timing: {
      timing_source: base.timingSource, eligible_at_utc: base.pr.eligibleAtUtc, admitted_at_utc: base.pr.eligibleAtUtc,
      spec_started_at_utc: base.pr.eligibleAtUtc, spec_completed_at_utc: base.pr.mergedAtUtc, landed_at_utc: base.pr.mergedAtUtc,
      runner_minutes_spent: base.pr.prSideRunnerMin, runner_minutes_wasted: spec.runnerMinWasted ?? 0,
      wasted_compute_ratio_rolling: base.wasteRatioRolling, invalidation_rate_rolling: base.invalRateRolling,
    },
    notes: spec.notes ?? null,
  };
}

function mapActualOutcome(pr: NormalizedReplayPr): ShadowEventRecord['predicted_vs_actual']['actual_outcome'] {
  if (pr.wasReverted) return 'reverted_post_merge';
  if (pr.hadReleaseInterposition) return 'landed_after_release_interposition';
  return pr.retryCount > 0 ? 'landed_after_retry' : 'landed_clean';
}

function emitEventsForSlot(
  base: EventBase,
  opt: {
    readonly slotIdx: 0 | 1 | 2; readonly effectiveCap: TrainDepth; readonly reducerAdmitted: boolean;
    readonly admissionReason: string | null; readonly ancestors: readonly AncestorEventRef[];
    readonly events: ShadowEventRecord[]; readonly seqRef: { value: number }; readonly counters: ReplayCounters;
  },
): void {
  const { pr } = base;
  if (pr.prKind === 'release' || pr.isSerialOnly || !opt.reducerAdmitted) {
    const isRel = pr.prKind === 'release' && opt.reducerAdmitted;
    if (isRel) opt.counters.releaseBarriers += 1;
    opt.events.push(buildShadowEvent(base, {
      seq: ++opt.seqRef.value, slotIndex: 0, activeDepthCap: 1,
      eventType: isRel ? 'release_barrier_entered' : 'serial_fallback_triggered',
      slotState: isRel ? 'queued' : 'serial_fallback',
      invalidationReason: isRel ? 'release_interposition' : !pr.requiredChecksAllGreen ? 'missing_required_checks' : 'none',
      specOutcome: !pr.requiredChecksAllGreen ? 'missing_checks' : 'pass',
      specEvidence: 'observed_github_ci', ancestors: [],
      releaseBarrierActive: isRel, releaseSnapshotTag: isRel ? `release-pr-${pr.prNumber}` : null,
      predicted: { predicted_outcome: 'would_fallback_serial', actual_outcome: isRel ? 'landed_clean' : mapActualOutcome(pr), mismatch_class: !pr.requiredChecksAllGreen ? 'safe_conservative_mismatch' : 'exact_match', divergence_reason: null },
      notes: isRel ? 'Release PR holds immutable serial barrier.' : `Serial fallback: ${opt.admissionReason ?? pr.serialOnlyReason ?? 'policy'}`,
    }));
    return;
  }

  const isSpec = opt.slotIdx > 0;
  const specEvidence = isSpec ? 'unobserved_counterfactual_unknown' as const : 'observed_github_ci' as const;
  const basePredicted: ShadowEventRecord['predicted_vs_actual'] = isSpec
    ? { predicted_outcome: 'unknown', actual_outcome: mapActualOutcome(pr), mismatch_class: 'unobservable_unknown', divergence_reason: null }
    : { predicted_outcome: 'would_land_clean', actual_outcome: mapActualOutcome(pr), mismatch_class: pr.retryCount > 0 ? 'safe_conservative_mismatch' : 'exact_match', divergence_reason: null };

  opt.events.push(buildShadowEvent(base, {
    seq: ++opt.seqRef.value, slotIndex: opt.slotIdx, activeDepthCap: opt.effectiveCap,
    eventType: 'slot_admitted', slotState: 'queued', specOutcome: isSpec ? 'unknown' : 'pass',
    specEvidence, ancestors: opt.ancestors, predicted: basePredicted,
  }));

  if (pr.retryCount > 0) {
    const retryWaste = Number((pr.wastedObservedRunnerMin > 0 ? pr.wastedObservedRunnerMin : 1).toFixed(2));
    opt.events.push(buildShadowEvent(base, {
      seq: ++opt.seqRef.value, slotIndex: opt.slotIdx, activeDepthCap: opt.effectiveCap,
      eventType: 'slot_invalidated', slotState: 'invalidated', invalidationReason: 'retry_reenqueue',
      specOutcome: isSpec ? 'unknown' : 'fail', specEvidence, ancestors: opt.ancestors,
      predicted: isSpec
        ? { predicted_outcome: 'unknown', actual_outcome: 'landed_after_retry', mismatch_class: 'unobservable_unknown', divergence_reason: null }
        : { predicted_outcome: 'would_invalidate', actual_outcome: 'landed_after_retry', mismatch_class: 'exact_match', divergence_reason: null },
      runnerMinWasted: retryWaste, notes: `Observed retry_count=${pr.retryCount}; retry waste explicitly recorded.`,
    }));
  }

  if (isSpec) { opt.counters.specEvaluated += 1; opt.counters.unknownCount += 1; }
  opt.events.push(buildShadowEvent(base, {
    seq: ++opt.seqRef.value, slotIndex: opt.slotIdx, activeDepthCap: opt.effectiveCap,
    eventType: 'shadow_comparison_recorded', slotState: isSpec ? 'spec_unknown_counterfactual' : 'spec_green_bound',
    specOutcome: isSpec ? 'unknown' : 'pass', specEvidence, ancestors: opt.ancestors,
    predicted: basePredicted, runnerMinWasted: pr.wastedObservedRunnerMin,
    notes: isSpec ? 'Unobserved historical speculative combination kept strictly unknown.' : null,
  }));
}

/** Advances an unobserved-parity historical PR without faking tree parity or injecting synthetic churn. */
function advanceUnobservedHistoricalSlot(
  state: TrainState, item: NormalizedReplayPr, rerootTargets: Readonly<Record<number, string>>, atMs: number,
): TrainState {
  const remaining = state.activeSlots.filter((s) => s.pr !== item.prNumber);
  const rerooted: TrainSlot[] = [];
  let runningAncestors: AncestorBinding[] = [];
  for (let i = 0; i < remaining.length; i++) {
    const s = remaining[i];
    const nextTree = rerootTargets[s.pr]
      ?? computeExpectedLandedTreeSha(item.landedTreeSha, runningAncestors, s.headSha, s.mergeMethod);
    const nextSlot: TrainSlot = {
      ...s, slotIndex: i as 0 | 1 | 2, status: 'validating', speculativeOutcome: undefined, mergedChecksMinutes: 0,
      workerPidGroupId: `pgid-${deterministicDigest(`hist-reroot:${s.pr}:${s.headSha}:${nextTree}:${atMs}`).slice(0, 10)}`,
      binding: { ...s.binding, baseSha: item.mergeCommitSha, orderedAncestors: [...runningAncestors], expectedLandedTreeSha: nextTree },
      updatedAtMs: atMs,
    };
    rerooted.push(nextSlot);
    runningAncestors = [...runningAncestors, { pr: nextSlot.pr, headSha: nextSlot.headSha, expectedLandedTreeSha: nextTree, mergeMethod: nextSlot.mergeMethod }];
  }
  const nextRolling = pushRollingRecord(state, { pr: item.prNumber, kind: 'landed', mergedChecksMinutes: item.prSideRunnerMin, speculativeDepth: state.effectiveDepth });
  return {
    ...state, currentBaseSha: item.mergeCommitSha, currentBaseTreeSha: item.landedTreeSha,
    activeSlots: rerooted,
    activeReleaseBarrierPr: state.activeReleaseBarrierPr === item.prNumber ? null : state.activeReleaseBarrierPr,
    rollingWindow: nextRolling, consecutiveChurnInvalidations: 0, consecutiveCleanLandings: state.consecutiveCleanLandings + 1,
    landedPrs: state.landedPrs.includes(item.prNumber) ? state.landedPrs : [...state.landedPrs, item.prNumber],
  };
}

/** Drains every admitted PR in the batch through CAS when both expected and observed trees exist, or advances honestly otherwise. */
function advanceBatchThroughCas(params: {
  readonly initialState: TrainState; readonly batch: readonly NormalizedReplayPr[]; readonly batchIdx: number;
  readonly candidatesByPr: ReadonlyMap<number, PullRequestCandidate>; readonly writerId: string;
  readonly trainId: string; readonly corpus: LoadedReplayCorpus; readonly workflowTreeSha256: string;
  readonly timingSource: ShadowEventRecord['timing']['timing_source']; readonly events: ShadowEventRecord[];
  readonly seqRef: { value: number }; readonly counters: ReplayCounters;
}): TrainState {
  let state = params.initialState;
  const itemByPr = new Map<number, NormalizedReplayPr>(params.batch.map((b) => [b.prNumber, b]));
  const retriedPrs = new Set<number>();
  const rerootTargets: Record<number, string> = {};
  for (const b of params.batch) if (b.observedExpectedTreeSha) rerootTargets[b.prNumber] = b.observedExpectedTreeSha;

  for (let step = 1; step <= params.batch.length * 4 + 2; step++) {
    const headSlot = state.activeSlots[0];
    if (!headSlot || state.halted || isTrainFrozen(state)) break;
    const item = itemByPr.get(headSlot.pr), cand = params.candidatesByPr.get(headSlot.pr);
    if (!item || !cand) break;
    const tsMs = (Date.parse(item.mergedAtUtc) || Date.UTC(2026, 0, 1) + params.seqRef.value * 1000) + step;
    if (!retriedPrs.has(item.prNumber) && item.retryCount > 0) {
      retriedPrs.add(item.prNumber);
      state = reduceTrainEvent(state, {
        type: 'SPEC_RESULT', eventId: `retry-fail-${params.batchIdx}-${item.prNumber}`, atMs: tsMs - 3000,
        pr: item.prNumber, headSha: item.headSha, workerPidGroupId: headSlot.workerPidGroupId,
        expectedLandedTreeSha: headSlot.binding.expectedLandedTreeSha, observedRebuildTreeByPr: rerootTargets,
        outcome: 'fail', cause: 'churn', retryableFlake: true,
        mergedChecksMinutes: item.wastedObservedRunnerMin > 0 ? item.wastedObservedRunnerMin : 1, downstreamWastedMinutes: 0,
      }).state;
      continue;
    }
    if (item.observedLandedTreeSha === null || item.observedExpectedTreeSha === null) {
      if (item.observedLandedTreeSha === null) params.counters.unobservedTrees += 1;
      params.counters.unobservedParity += 1;
      params.counters.historicalLanded += 1;
      state = advanceUnobservedHistoricalSlot(state, item, rerootTargets, tsMs);
      continue;
    }
    state = reduceTrainEvent(state, {
      type: 'SPEC_RESULT', eventId: `spec-${params.batchIdx}-${item.prNumber}-${step}`, atMs: tsMs - 2000,
      pr: item.prNumber, headSha: item.headSha, workerPidGroupId: headSlot.workerPidGroupId,
      expectedLandedTreeSha: headSlot.binding.expectedLandedTreeSha, outcome: 'pass', mergedChecksMinutes: item.prSideRunnerMin,
    }).state;
    const casBaseSha = state.currentBaseSha;
    state = reduceTrainEvent(state, {
      type: 'START_LANDING_CAS', eventId: `cas-start-${params.batchIdx}-${item.prNumber}-${step}`, atMs: tsMs - 1000,
      pr: item.prNumber, writerId: params.writerId, liveBaseSha: casBaseSha, liveWorkflowEnvDigest: state.currentWorkflowEnvDigest,
      liveCandidate: cand, liveExpectedLandedTreeSha: item.observedExpectedTreeSha,
    }).state;
    const pending = state.writerLock.pendingOp;
    if (!pending) break;
    const completeRes = reduceTrainEvent(state, {
      type: 'COMPLETE_LANDING_CAS', eventId: `cas-done-${params.batchIdx}-${item.prNumber}-${step}`, atMs: tsMs,
      opId: pending.opId, status: 'merged', landedCommitSha: item.mergeCommitSha,
      landedTreeSha: item.observedLandedTreeSha, observedRerootTreeByPr: rerootTargets, mergedChecksMinutes: item.prSideRunnerMin,
    });
    state = completeRes.state;
    if (completeRes.errorCode === 'TRAIN_LANDED_TREE_MISMATCH') {
      const rolling = computeRollingMetrics(state.rollingWindow, state.config);
      params.events.push(buildShadowEvent(
        { trainId: params.trainId, pr: item, baseSha: casBaseSha, expectedTreeSha: pending.expectedLandedTreeSha, workflowTreeSha256: params.workflowTreeSha256, rulesetId: params.corpus.rulesetId, writerId: params.writerId, timingSource: params.timingSource, wasteRatioRolling: rolling.wastedComputeRatio, invalRateRolling: rolling.totalEvents >= 2 ? Number(rolling.churnRate.toFixed(4)) : null },
        {
          seq: ++params.seqRef.value, slotIndex: 0, activeDepthCap: 1,
          eventType: 'landed_tree_mismatch_frozen', slotState: 'frozen', invalidationReason: 'landed_tree_mismatch',
          specOutcome: 'fail', specEvidence: 'observed_github_ci', ancestors: [],
          landedCommitSha: item.mergeCommitSha, landedTreeSha: item.observedLandedTreeSha,
          predicted: { predicted_outcome: 'would_land_clean', actual_outcome: mapActualOutcome(item), mismatch_class: 'unsafe_divergence', divergence_reason: 'observed_landed_tree_sha_diverged_from_expected_tree_sha' },
          safetyFlags: { ...ZERO_FLAGS, landed_tree_mismatch: true, unsafe_divergence: true },
          notes: `Landed tree mismatch frozen: expected=${pending.expectedLandedTreeSha} actual=${item.observedLandedTreeSha}`,
        },
      ));
      break;
    }
    params.counters.historicalLanded += 1;
  }
  for (const item of params.batch) {
    if (!state.halted && !isTrainFrozen(state) && !state.landedPrs.includes(item.prNumber)) {
      const tsMs = Date.parse(item.mergedAtUtc) || Date.UTC(2026, 0, 1) + params.seqRef.value * 1000;
      state = reduceTrainEvent(state, { type: 'BASE_MOVED_EXTERNAL', eventId: `serial-land-${params.batchIdx}-${item.prNumber}`, atMs: tsMs, newBaseSha: item.mergeCommitSha, newBaseTreeSha: item.landedTreeSha }).state;
    }
  }
  return state;
}

function driveBatchThroughReducer(params: {
  readonly state: TrainState; readonly batch: readonly NormalizedReplayPr[]; readonly batchIdx: number;
  readonly corpus: LoadedReplayCorpus; readonly maxDepth: TrainDepth; readonly mergeMethod: MergeMethod;
  readonly workflowTreeSha256: string; readonly timingSource: ShadowEventRecord['timing']['timing_source'];
  readonly events: ShadowEventRecord[]; readonly seqRef: { value: number }; readonly counters: ReplayCounters;
}): TrainState {
  let state = params.state;
  const trainId = `train-${params.corpus.corpusId.slice(0, 20)}-b${String(params.batchIdx + 1).padStart(3, '0')}`;
  const baseSha = state.currentBaseSha, baseTreeSha = state.currentBaseTreeSha;
  const candidatesByPr = new Map<number, PullRequestCandidate>();
  const rejectReasons = new Map<number, string>();

  for (let bIdx = 0; bIdx < params.batch.length; bIdx++) {
    const item = params.batch[bIdx];
    if (item.isSerialOnly) { rejectReasons.set(item.prNumber, item.serialOnlyReason ?? 'serial_only'); continue; }
    const cand = toCandidate(item, params.workflowTreeSha256, params.corpus.targetBranch, bIdx === 0);
    candidatesByPr.set(item.prNumber, cand);
    const res = reduceTrainEvent(state, { type: 'ENQUEUE_PR', eventId: `enq-${params.batchIdx}-${item.prNumber}`, atMs: Date.parse(item.eligibleAtUtc) || Date.UTC(2026, 0, 1) + params.seqRef.value * 1000, candidate: cand });
    state = res.state;
    if (res.errorCode) rejectReasons.set(item.prNumber, res.detail ?? res.errorCode);
  }

  const slotMap = new Map<number, TrainSlot>(state.activeSlots.map((s) => [s.pr, s]));
  const rolling = computeRollingMetrics(state.rollingWindow, state.config);
  const wasteRoll = rolling.wastedComputeRatio;
  const invalRoll = rolling.totalEvents >= 2 ? Number(rolling.churnRate.toFixed(4)) : null;
  const effectiveCap = Math.min(state.effectiveDepth, params.maxDepth) as TrainDepth;

  for (const pr of params.batch) {
    const reducerSlot = slotMap.get(pr.prNumber);
    const admitted = reducerSlot !== undefined;
    const slotIdx: 0 | 1 | 2 = admitted ? reducerSlot.slotIndex : 0;
    const myAncestors: readonly AncestorEventRef[] = admitted
      ? reducerSlot.binding.orderedAncestors.map((a, idx) => ({
          slot_index: idx as 0 | 1, pr_number: a.pr, head_sha: a.headSha, expected_squash_tree_sha: a.expectedLandedTreeSha,
        }))
      : [];
    const expectedTree = reducerSlot?.binding.expectedLandedTreeSha ?? computeExpectedLandedTreeSha(baseTreeSha, [], pr.headSha, params.mergeMethod);
    emitEventsForSlot(
      { trainId, pr, baseSha, expectedTreeSha: expectedTree, workflowTreeSha256: params.workflowTreeSha256, rulesetId: params.corpus.rulesetId, writerId: params.corpus.soleProtectedWriter, timingSource: params.timingSource, wasteRatioRolling: wasteRoll, invalRateRolling: invalRoll },
      { slotIdx, effectiveCap, reducerAdmitted: admitted, admissionReason: rejectReasons.get(pr.prNumber) ?? null, ancestors: myAncestors, events: params.events, seqRef: params.seqRef, counters: params.counters },
    );
  }
  return advanceBatchThroughCas({
    initialState: state, batch: params.batch, batchIdx: params.batchIdx, candidatesByPr,
    writerId: params.corpus.soleProtectedWriter, trainId, corpus: params.corpus,
    workflowTreeSha256: params.workflowTreeSha256, timingSource: params.timingSource,
    events: params.events, seqRef: params.seqRef, counters: params.counters,
  });
}

/** Runs reducer-backed replay over a loaded corpus and emits a Draft 2020-12 ShadowEventStream. */
export function runCorpusReplay(params: {
  readonly corpus: LoadedReplayCorpus; readonly maxDepth: TrainDepth;
  readonly mergeMethod: MergeMethod; readonly runMode?: ShadowEventStream['run_mode'];
}): { readonly stream: ShadowEventStream; readonly summary: ReplaySummaryReport } {
  const runMode = params.runMode ?? 'stage1_historical_replay';
  if (runMode === 'stage2_bounded_live_shadow') {
    const capCheck = validateShadowDepthCap(params.maxDepth);
    if (!capCheck.ok) throw new Error(`${capCheck.code}: ${capCheck.cause}`);
  }
  const authorityMode: AuthorityMode = runMode === 'stage2_bounded_live_shadow' ? 'shadow_zero_merge_authority' : 'read_only_replay';
  const epistemicClass: ShadowEventStream['epistemic_class'] =
    runMode === 'stage2_bounded_live_shadow' ? 'BOUNDED_LIVE_SHADOW' : params.maxDepth === 1 ? 'OBSERVED_HISTORICAL' : 'SIMULATED_COUNTERFACTUAL';

  const initialBaseSha = params.corpus.prs[0]?.mergeBaseSha ?? deterministicGitSha(params.corpus.corpusSha256);
  const workflowTreeSha256 = computeSha256Hex(`wf:${params.corpus.repository}:${params.corpus.corpusSha256}`);
  let state = createInitialTrainState({
    repo: params.corpus.repository, targetBranch: params.corpus.targetBranch,
    currentBaseSha: initialBaseSha, currentBaseTreeSha: deterministicGitSha(`base-tree:${initialBaseSha}`),
    currentWorkflowEnvDigest: workflowTreeSha256,
    config: { configuredMaxDepth: params.maxDepth, shadowOnly: true, trainEnabled: true },
    policy: { ...DEFAULT_REPO_POLICY, repo: params.corpus.repository, targetBranch: params.corpus.targetBranch, history: params.mergeMethod === 'merge' ? 'merge-only' : 'no-rewrite', soleWriterId: params.corpus.soleProtectedWriter, rulesetId: params.corpus.rulesetId },
  });

  const events: ShadowEventRecord[] = [], seqRef = { value: 0 };
  const counters: ReplayCounters = { specEvaluated: 0, unknownCount: 0, releaseBarriers: 0, unobservedTrees: 0, unobservedParity: 0, historicalLanded: 0 };
  for (let cursor = 0, batchIdx = 0; cursor < params.corpus.prs.length;) {
    const batchCap = (state.halted || isTrainFrozen(state) ? 1 : Math.min(state.effectiveDepth, params.maxDepth)) as TrainDepth;
    const batch = takeNextBatch(params.corpus.prs, cursor, batchCap, state.policy);
    state = driveBatchThroughReducer({ state, batch, batchIdx: batchIdx++, corpus: params.corpus, maxDepth: params.maxDepth, mergeMethod: params.mergeMethod, workflowTreeSha256, timingSource: epistemicClass, events, seqRef, counters });
    cursor += batch.length;
  }

  let prSideTotal = 0, postMergeTotal = 0, ordinary = 0, release = 0, revert = 0, serialOnly = 0, retryPrs = 0;
  for (const p of params.corpus.prs) {
    prSideTotal += p.prSideRunnerMin; postMergeTotal += p.postMergePushRunnerMin;
    if (p.prKind === 'release') release += 1; else if (p.prKind === 'revert') revert += 1; else ordinary += 1;
    if (p.isSerialOnly) serialOnly += 1;
    if (p.retryCount > 0) retryPrs += 1;
  }
  return {
    stream: {
      schema_version: '1.0.0', run_id: `replay-d${params.maxDepth}-${params.corpus.corpusSha256.slice(0, 12)}`,
      program_id: params.corpus.programId, generated_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      repository: params.corpus.repository, ruleset_id: params.corpus.rulesetId, run_mode: runMode,
      epistemic_class: epistemicClass, authority_mode: authorityMode, max_depth: params.maxDepth,
      sole_protected_writer: params.corpus.soleProtectedWriter, corpus_sha256: params.corpus.corpusSha256,
      contract_sha256: computeSha256Hex('gstack-merge-train-stage2-contract-v2'), events,
    },
    summary: {
      schema_version: 1, corpus_id: params.corpus.corpusId, corpus_format: params.corpus.format,
      corpus_sha256: params.corpus.corpusSha256, repository: params.corpus.repository, max_depth: params.maxDepth,
      merge_method: params.mergeMethod, authority_mode: authorityMode, scope_statement: OFFLINE_SCOPE_STATEMENT,
      total_prs: params.corpus.prs.length, ordinary_prs: ordinary, release_prs: release, revert_prs: revert,
      serial_only_prs: serialOnly, retry_prs: retryPrs, speculative_slots_evaluated: counters.specEvaluated,
      unknown_speculative_outcomes: counters.unknownCount, release_barriers_enforced: counters.releaseBarriers,
      ci_reuse_observed: params.corpus.ciReuseSummary.totalObserved, ci_reuse_missed_count: params.corpus.ciReuseSummary.missedCount,
      ci_reuse_missed_runner_min: params.corpus.ciReuseSummary.missedPostMergeRunnerMin,
      pr_side_runner_min_total: Number(prSideTotal.toFixed(2)), post_merge_push_runner_min_total: Number(postMergeTotal.toFixed(2)),
      end_to_end_runner_min_total: Number((prSideTotal + postMergeTotal).toFixed(2)),
      events_emitted: events.length, reducer_landed_count: state.lifetimeLandedCount,
      historical_landed_count: counters.historicalLanded,
      unobserved_landed_tree_prs: counters.unobservedTrees, unobserved_parity_prs: counters.unobservedParity,
      landed_tree_mismatches: state.landedTreeMismatchCount,
    },
  };
}
