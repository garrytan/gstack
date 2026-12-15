/**
 * Deterministic reducer-backed replay engine and Draft 2020-12 shadow event
 * stream emitter.
 */
import {
  computeExpectedLandedTreeSha,
  computeRequiredChecksDigest,
  computeSha256Hex,
  deterministicGitSha,
} from './crypto';
import { computeRollingMetrics } from './metrics';
import { createInitialTrainState, reduceTrainEvent } from './reducer';
import type { LoadedReplayCorpus, NormalizedReplayPr } from './replay-adapter';
import {
  DEFAULT_RELEASE_TIER_B_CHECKS,
  DEFAULT_REPO_POLICY,
  DEFAULT_RULESET_24519255_CHECKS,
  DEFAULT_RULESET_INTEGRATION_ID,
  DEFAULT_TIER_B_CHECKS,
  OFFLINE_SCOPE_STATEMENT,
  type AuthorityMode,
  type BoundCheckEventRecord,
  type CheckStatusRecord,
  type MergeMethod,
  type PullRequestCandidate,
  type ShadowEventRecord,
  type ShadowEventStream,
  type TrainDepth,
  type TrainSlot,
  type TrainState,
} from './types';

export interface ReplaySummaryReport {
  readonly schema_version: 1;
  readonly corpus_id: string;
  readonly corpus_format: string;
  readonly corpus_sha256: string;
  readonly repository: string;
  readonly max_depth: TrainDepth;
  readonly merge_method: MergeMethod;
  readonly authority_mode: AuthorityMode;
  readonly scope_statement: string;
  readonly total_prs: number;
  readonly ordinary_prs: number;
  readonly release_prs: number;
  readonly revert_prs: number;
  readonly serial_only_prs: number;
  readonly retry_prs: number;
  readonly speculative_slots_evaluated: number;
  readonly unknown_speculative_outcomes: number;
  readonly release_barriers_enforced: number;
  readonly ci_reuse_observed: number;
  readonly ci_reuse_missed_count: number;
  readonly ci_reuse_missed_runner_min: number;
  readonly pr_side_runner_min_total: number;
  readonly post_merge_push_runner_min_total: number;
  readonly end_to_end_runner_min_total: number;
  readonly events_emitted: number;
  readonly reducer_landed_count: number;
}

interface AncestorEventRef {
  readonly slot_index: 0 | 1;
  readonly pr_number: number;
  readonly head_sha: string;
  readonly expected_squash_tree_sha: string;
}

const ZERO_FLAGS: ShadowEventRecord['safety_flags'] = Object.freeze({
  speculative_green_substituted_for_required_check: false,
  stale_or_changed_head_bypassed: false,
  release_barrier_violated: false,
  failed_predecessor_corrupted_valid_prefix: false,
  dependent_of_failed_slot_not_held: false,
  landed_tree_mismatch: false,
  duplicate_writer_detected: false,
  uncertain_identity_proceeded_speculatively: false,
  unknown_coerced_to_pass: false,
  branch_protection_or_ci_weakened: false,
  unsafe_divergence: false,
});

function makeChecksWithConclusion(
  names: readonly string[],
  allGreen: boolean,
): readonly CheckStatusRecord[] {
  return names.map((name, idx) => ({
    name,
    conclusion: allGreen ? 'success' : 'failure',
    integrationId: DEFAULT_RULESET_INTEGRATION_ID,
    checkRunId: 100000 + idx,
    triggerEvent: 'pull_request',
  }));
}

function toBoundChecks(
  names: readonly string[],
  headSha: string,
  allGreen: boolean,
  completedAtUtc: string,
): readonly BoundCheckEventRecord[] {
  return names.map((context, i) => ({
    context,
    integration_id: DEFAULT_RULESET_INTEGRATION_ID,
    check_run_id: 200000 + i,
    head_sha: headSha,
    status: 'completed',
    conclusion: allGreen ? 'success' : 'failure',
    completed_at_utc: completedAtUtc,
  }));
}

function toCandidate(
  item: NormalizedReplayPr,
  workflowEnvDigest: string,
  targetBranch: string,
): PullRequestCandidate {
  const isRelease = item.prKind === 'release';
  const tierBNames = isRelease ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  return {
    pr: item.prNumber,
    headSha: item.headSha,
    headRefName: isRelease ? `release/v0.0.${item.prNumber}` : `pr-${item.prNumber}`,
    baseRefName: targetBranch,
    isCrossRepository: false,
    isDraft: false,
    isRelease,
    priority: 'normal',
    touchedFiles: item.touchedFiles,
    hasPinAcceptance: true,
    hasLandPlan: true,
    reviewApproved: true,
    openReviewFindingsCount: 0,
    workflowEnvDigest,
    requiredChecks: makeChecksWithConclusion(DEFAULT_RULESET_24519255_CHECKS, item.requiredChecksAllGreen),
    tierBChecks: makeChecksWithConclusion(tierBNames, item.requiredChecksAllGreen),
    paginationComplete: true,
    joblessFailedWorkflowRuns: 0,
    enqueuedAtMs: Date.parse(item.eligibleAtUtc) || Date.parse(item.mergedAtUtc) || Date.UTC(2026, 0, 1),
  };
}

function buildShadowEvent(params: {
  readonly seq: number;
  readonly trainId: string;
  readonly pr: NormalizedReplayPr;
  readonly slotIndex: 0 | 1 | 2;
  readonly activeDepthCap: TrainDepth;
  readonly eventType: ShadowEventRecord['event_type'];
  readonly slotState: ShadowEventRecord['slot_state'];
  readonly invalidationReason: ShadowEventRecord['invalidation_reason'];
  readonly specOutcome: ShadowEventRecord['speculative_ci_outcome'];
  readonly specEvidence: ShadowEventRecord['speculative_outcome_evidence'];
  readonly baseSha: string;
  readonly ancestors: readonly AncestorEventRef[];
  readonly expectedTreeSha: string;
  readonly workflowTreeSha256: string;
  readonly rulesetId: number;
  readonly writerId: string;
  readonly timingSource: ShadowEventRecord['timing']['timing_source'];
  readonly releaseBarrierActive: boolean;
  readonly releaseSnapshotTag: string | null;
  readonly predicted: ShadowEventRecord['predicted_vs_actual'];
  readonly runnerMinSpent: number;
  readonly runnerMinWasted: number;
  readonly wasteRatioRolling: number | null;
  readonly invalRateRolling: number | null;
  readonly notes: string | null;
}): ShadowEventRecord {
  const ts = params.pr.mergedAtUtc;
  const tierBNames =
    params.pr.prKind === 'release' ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  const reqDigest = computeRequiredChecksDigest(
    DEFAULT_RULESET_24519255_CHECKS,
    DEFAULT_RULESET_INTEGRATION_ID,
    makeChecksWithConclusion(DEFAULT_RULESET_24519255_CHECKS, params.pr.requiredChecksAllGreen),
    tierBNames,
    makeChecksWithConclusion(tierBNames, params.pr.requiredChecksAllGreen),
  );
  const slotLabel = `slot-${params.slotIndex}:pr-${params.pr.prNumber}`;
  const dedupToken = `idem:${params.trainId}:s${params.slotIndex}:pr${params.pr.prNumber}:${params.pr.headSha.slice(0, 12)}:${params.seq}`;
  return {
    event_id: `ev-${String(params.seq).padStart(5, '0')}-pr${params.pr.prNumber}-${params.eventType.slice(0, 12)}`,
    seq: params.seq,
    timestamp_utc: ts,
    train_id: params.trainId,
    slot_index: params.slotIndex,
    slot_key: slotLabel,
    active_depth_cap: params.activeDepthCap,
    pr_number: params.pr.prNumber,
    pr_kind: params.pr.prKind,
    event_type: params.eventType,
    slot_state: params.slotState,
    invalidation_reason: params.invalidationReason,
    idempotency_key: dedupToken,
    duplicate_event_suppressed: false,
    dependent_pr_numbers: [],
    dependent_hold_enforced: false,
    speculative_ci_outcome: params.specOutcome,
    speculative_outcome_evidence: params.specEvidence,
    binding: {
      base_sha: params.baseSha,
      ordered_ancestors: params.ancestors,
      ordered_head_shas: [...params.ancestors.map((a) => a.head_sha), params.pr.headSha],
      pr_head_sha: params.pr.headSha,
      expected_squash_tree_sha: params.expectedTreeSha,
      workflow_env_pin: {
        workflow_tree_sha256: params.workflowTreeSha256,
        runner_class: 'ubicloud-standard-4',
        workflow_paths: ['.github/workflows/test.yml', '.github/workflows/e2e.yml'],
        env_drift_detected: false,
      },
      required_checks_bound: {
        ruleset_id: params.rulesetId,
        integration_id: DEFAULT_RULESET_INTEGRATION_ID,
        speculative_green_substituted: false,
        ruleset_checks: toBoundChecks(DEFAULT_RULESET_24519255_CHECKS, params.pr.headSha, params.pr.requiredChecksAllGreen, ts),
        tier_b_checks: toBoundChecks(tierBNames, params.pr.headSha, params.pr.requiredChecksAllGreen, ts),
        required_checks_digest: reqDigest,
        all_required_checks_green: params.pr.requiredChecksAllGreen,
        review_receipt_bound: {
          ship_receipt_head_sha: params.pr.headSha,
          open_review_findings_count: 0,
          reviewed_head_matches_pr_head: true,
        },
      },
      identity_certain: true,
      release_barrier_active: params.releaseBarrierActive,
      release_snapshot_tag: params.releaseSnapshotTag,
    },
    cas: {
      writer_id: params.writerId,
      writer_authorized: true,
      merge_mutation_attempted: false,
      expected_base_sha: params.baseSha,
      observed_base_sha: params.baseSha,
      match_head_commit_sha: params.pr.headSha,
      cas_result: 'not_attempted',
      landed_commit_sha: null,
      landed_tree_sha: null,
      landed_tree_verified: false,
      train_cursor_advanced: false,
    },
    predicted_vs_actual: params.predicted,
    safety_flags: ZERO_FLAGS,
    timing: {
      timing_source: params.timingSource,
      eligible_at_utc: params.pr.eligibleAtUtc,
      admitted_at_utc: params.pr.eligibleAtUtc,
      spec_started_at_utc: params.pr.eligibleAtUtc,
      spec_completed_at_utc: params.pr.mergedAtUtc,
      landed_at_utc: params.pr.mergedAtUtc,
      runner_minutes_spent: params.runnerMinSpent,
      runner_minutes_wasted: params.runnerMinWasted,
      wasted_compute_ratio_rolling: params.wasteRatioRolling,
      invalidation_rate_rolling: params.invalRateRolling,
    },
    notes: params.notes,
  };
}

function mapActualOutcome(pr: NormalizedReplayPr): ShadowEventRecord['predicted_vs_actual']['actual_outcome'] {
  if (pr.wasReverted) return 'reverted_post_merge';
  if (pr.hadReleaseInterposition) return 'landed_after_release_interposition';
  if (pr.retryCount > 0) return 'landed_after_retry';
  return 'landed_clean';
}

function partitionBatches(
  prs: readonly NormalizedReplayPr[],
  maxDepth: TrainDepth,
): readonly (readonly NormalizedReplayPr[])[] {
  const batches: NormalizedReplayPr[][] = [];
  let current: NormalizedReplayPr[] = [];
  for (const pr of prs) {
    const mustBeSolo = maxDepth === 1 || pr.prKind === 'release' || pr.prKind === 'revert' || pr.isSerialOnly || !pr.requiredChecksAllGreen;
    if (mustBeSolo) {
      if (current.length > 0) {
        batches.push(current);
        current = [];
      }
      batches.push([pr]);
      continue;
    }
    current.push(pr);
    if (current.length >= maxDepth) {
      batches.push(current);
      current = [];
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function emitEventsForSlot(params: {
  readonly pr: NormalizedReplayPr;
  readonly trainId: string;
  readonly slotIdx: 0 | 1 | 2;
  readonly effectiveCap: TrainDepth;
  readonly reducerAdmitted: boolean;
  readonly admissionReason: string | null;
  readonly baseSha: string;
  readonly myAncestors: readonly AncestorEventRef[];
  readonly expectedTree: string;
  readonly workflowTreeSha256: string;
  readonly corpus: LoadedReplayCorpus;
  readonly timingSource: ShadowEventRecord['timing']['timing_source'];
  readonly wasteRatioRolling: number | null;
  readonly invalRateRolling: number | null;
  readonly events: ShadowEventRecord[];
  readonly seqRef: { value: number };
  readonly counters: { specEvaluated: number; unknownCount: number; releaseBarriers: number };
}): void {
  const { pr, slotIdx, effectiveCap } = params;
  const common = {
    trainId: params.trainId,
    pr,
    baseSha: params.baseSha,
    expectedTreeSha: params.expectedTree,
    workflowTreeSha256: params.workflowTreeSha256,
    rulesetId: params.corpus.rulesetId,
    writerId: params.corpus.soleProtectedWriter,
    timingSource: params.timingSource,
    wasteRatioRolling: params.wasteRatioRolling,
    invalRateRolling: params.invalRateRolling,
  };

  if (pr.prKind === 'release' || pr.isSerialOnly || !params.reducerAdmitted) {
    const isRel = pr.prKind === 'release' && params.reducerAdmitted;
    if (isRel) params.counters.releaseBarriers += 1;
    const reasonText = params.admissionReason ?? pr.serialOnlyReason ?? 'policy';
    params.events.push(
      buildShadowEvent({
        ...common,
        seq: ++params.seqRef.value,
        slotIndex: 0,
        activeDepthCap: 1,
        eventType: isRel ? 'release_barrier_entered' : 'serial_fallback_triggered',
        slotState: isRel ? 'queued' : 'serial_fallback',
        invalidationReason: isRel ? 'release_interposition' : !pr.requiredChecksAllGreen ? 'missing_required_checks' : 'none',
        specOutcome: !pr.requiredChecksAllGreen ? 'missing_checks' : 'pass',
        specEvidence: 'observed_github_ci',
        ancestors: [],
        releaseBarrierActive: isRel,
        releaseSnapshotTag: isRel ? `release-pr-${pr.prNumber}` : null,
        predicted: {
          predicted_outcome: 'would_fallback_serial',
          actual_outcome: isRel ? 'landed_clean' : mapActualOutcome(pr),
          mismatch_class: !pr.requiredChecksAllGreen ? 'safe_conservative_mismatch' : 'exact_match',
          divergence_reason: null,
        },
        runnerMinSpent: pr.prSideRunnerMin,
        runnerMinWasted: 0,
        notes: isRel ? 'Release PR holds immutable serial barrier.' : `Serial fallback: ${reasonText}`,
      }),
    );
    return;
  }

  const isSpec = slotIdx > 0;
  const basePredicted: ShadowEventRecord['predicted_vs_actual'] = isSpec
    ? { predicted_outcome: 'unknown', actual_outcome: mapActualOutcome(pr), mismatch_class: 'unobservable_unknown', divergence_reason: null }
    : { predicted_outcome: 'would_land_clean', actual_outcome: mapActualOutcome(pr), mismatch_class: pr.retryCount > 0 ? 'safe_conservative_mismatch' : 'exact_match', divergence_reason: null };

  params.events.push(
    buildShadowEvent({
      ...common,
      seq: ++params.seqRef.value,
      slotIndex: slotIdx,
      activeDepthCap: effectiveCap,
      eventType: 'slot_admitted',
      slotState: 'queued',
      invalidationReason: 'none',
      specOutcome: isSpec ? 'unknown' : 'pass',
      specEvidence: isSpec ? 'unobserved_counterfactual_unknown' : 'observed_github_ci',
      ancestors: params.myAncestors,
      releaseBarrierActive: false,
      releaseSnapshotTag: null,
      predicted: basePredicted,
      runnerMinSpent: pr.prSideRunnerMin,
      runnerMinWasted: 0,
      notes: null,
    }),
  );

  if (pr.retryCount > 0) {
    const retryWaste = pr.wastedObservedRunnerMin > 0 ? pr.wastedObservedRunnerMin : 1;
    params.events.push(
      buildShadowEvent({
        ...common,
        seq: ++params.seqRef.value,
        slotIndex: slotIdx,
        activeDepthCap: effectiveCap,
        eventType: 'slot_invalidated',
        slotState: 'invalidated',
        invalidationReason: 'retry_reenqueue',
        specOutcome: isSpec ? 'unknown' : 'fail',
        specEvidence: isSpec ? 'unobserved_counterfactual_unknown' : 'observed_github_ci',
        ancestors: params.myAncestors,
        releaseBarrierActive: false,
        releaseSnapshotTag: null,
        predicted: isSpec
          ? { predicted_outcome: 'unknown', actual_outcome: 'landed_after_retry', mismatch_class: 'unobservable_unknown', divergence_reason: null }
          : { predicted_outcome: 'would_invalidate', actual_outcome: 'landed_after_retry', mismatch_class: 'exact_match', divergence_reason: null },
        runnerMinSpent: pr.prSideRunnerMin,
        runnerMinWasted: Number(retryWaste.toFixed(2)),
        notes: `Observed retry_count=${pr.retryCount}; retry waste explicitly recorded.`,
      }),
    );
  }

  if (isSpec) {
    params.counters.specEvaluated += 1;
    params.counters.unknownCount += 1;
  }
  params.events.push(
    buildShadowEvent({
      ...common,
      seq: ++params.seqRef.value,
      slotIndex: slotIdx,
      activeDepthCap: effectiveCap,
      eventType: 'shadow_comparison_recorded',
      slotState: isSpec ? 'spec_unknown_counterfactual' : 'spec_green_bound',
      invalidationReason: 'none',
      specOutcome: isSpec ? 'unknown' : 'pass',
      specEvidence: isSpec ? 'unobserved_counterfactual_unknown' : 'observed_github_ci',
      ancestors: params.myAncestors,
      releaseBarrierActive: false,
      releaseSnapshotTag: null,
      predicted: basePredicted,
      runnerMinSpent: pr.prSideRunnerMin,
      runnerMinWasted: pr.wastedObservedRunnerMin,
      notes: isSpec ? 'Unobserved historical speculative combination kept strictly unknown.' : null,
    }),
  );
}

function advanceBatchThroughCas(
  initialState: TrainState,
  batch: readonly NormalizedReplayPr[],
  batchIdx: number,
  candidatesByPr: ReadonlyMap<number, PullRequestCandidate>,
  writerId: string,
  seqRef: { value: number },
): TrainState {
  let state = initialState;
  for (const item of batch) {
    const tsMs = Date.parse(item.mergedAtUtc) || Date.UTC(2026, 0, 1) + seqRef.value * 1000;
    const cand = candidatesByPr.get(item.prNumber);
    if (!cand) continue;

    // Feed observed retry waste into the reducer truthfully before final attempt
    const preSlot = state.activeSlots.find((s) => s.pr === item.prNumber);
    if (preSlot && item.retryCount > 0 && item.wastedObservedRunnerMin > 0) {
      state = reduceTrainEvent(state, {
        type: 'SPEC_RESULT',
        eventId: `retry-fail-${batchIdx}-${item.prNumber}`,
        atMs: tsMs - 3000,
        pr: item.prNumber,
        headSha: item.headSha,
        outcome: 'fail',
        cause: 'churn',
        retryableFlake: true,
        mergedChecksMinutes: item.wastedObservedRunnerMin,
        downstreamWastedMinutes: 0,
      }).state;
      state = reduceTrainEvent(state, {
        type: 'ENQUEUE_PR',
        eventId: `retry-enq-${batchIdx}-${item.prNumber}`,
        atMs: tsMs - 2500,
        candidate: cand,
      }).state;
    }

    const liveSlot = state.activeSlots[0];
    if (liveSlot && liveSlot.pr === item.prNumber) {
      state = reduceTrainEvent(state, {
        type: 'SPEC_RESULT',
        eventId: `spec-${batchIdx}-${item.prNumber}`,
        atMs: tsMs - 2000,
        pr: item.prNumber,
        headSha: item.headSha,
        outcome: 'pass',
        mergedChecksMinutes: item.prSideRunnerMin,
      }).state;
      state = reduceTrainEvent(state, {
        type: 'START_LANDING_CAS',
        eventId: `cas-start-${batchIdx}-${item.prNumber}`,
        atMs: tsMs - 1000,
        pr: item.prNumber,
        writerId,
        liveBaseSha: state.currentBaseSha,
        liveWorkflowEnvDigest: state.currentWorkflowEnvDigest,
        liveCandidate: cand,
      }).state;
      const pending = state.writerLock.pendingOp;
      if (pending) {
        state = reduceTrainEvent(state, {
          type: 'COMPLETE_LANDING_CAS',
          eventId: `cas-done-${batchIdx}-${item.prNumber}`,
          atMs: tsMs,
          opId: pending.opId,
          status: 'merged',
          landedCommitSha: item.mergeCommitSha,
          landedTreeSha: pending.expectedLandedTreeSha,
          mergedChecksMinutes: item.prSideRunnerMin,
        }).state;
      }
    } else {
      // Historical serial-fallback PR landed outside the speculative train; advance base cursor
      state = reduceTrainEvent(state, {
        type: 'BASE_MOVED_EXTERNAL',
        eventId: `serial-land-${batchIdx}-${item.prNumber}`,
        atMs: tsMs,
        newBaseSha: item.mergeCommitSha,
        newBaseTreeSha: item.landedTreeSha,
      }).state;
    }
  }
  return state;
}

function driveBatchThroughReducer(params: {
  readonly state: TrainState;
  readonly batch: readonly NormalizedReplayPr[];
  readonly batchIdx: number;
  readonly corpus: LoadedReplayCorpus;
  readonly maxDepth: TrainDepth;
  readonly mergeMethod: MergeMethod;
  readonly workflowTreeSha256: string;
  readonly timingSource: ShadowEventRecord['timing']['timing_source'];
  readonly events: ShadowEventRecord[];
  readonly seqRef: { value: number };
  readonly counters: { specEvaluated: number; unknownCount: number; releaseBarriers: number };
}): TrainState {
  let state = params.state;
  const trainId = `train-${params.corpus.corpusId.slice(0, 20)}-b${String(params.batchIdx + 1).padStart(3, '0')}`;
  const baseSha = state.currentBaseSha;
  const baseTreeSha = state.currentBaseTreeSha;
  const candidatesByPr = new Map<number, PullRequestCandidate>();
  const admissionRejectReason = new Map<number, string>();

  for (const item of params.batch) {
    const cand = toCandidate(item, params.workflowTreeSha256, params.corpus.targetBranch);
    candidatesByPr.set(item.prNumber, cand);
    const res = reduceTrainEvent(state, {
      type: 'ENQUEUE_PR',
      eventId: `enq-${params.batchIdx}-${item.prNumber}`,
      atMs: Date.parse(item.eligibleAtUtc) || Date.UTC(2026, 0, 1) + params.seqRef.value * 1000,
      candidate: cand,
    });
    state = res.state;
    if (res.errorCode) {
      admissionRejectReason.set(item.prNumber, res.detail ?? res.errorCode);
    }
  }

  const slotMap = new Map<number, TrainSlot>(state.activeSlots.map((s) => [s.pr, s]));
  const rolling = computeRollingMetrics(state.rollingWindow, state.config);
  const wasteRoll = rolling.wastedComputeRatio;
  const invalRoll = Number(rolling.churnRate.toFixed(4));
  let honestCap = Math.min(state.effectiveDepth, params.maxDepth) as TrainDepth;
  if ((wasteRoll !== null && wasteRoll > 0.25) || invalRoll > 0.5) honestCap = 1;
  else if (invalRoll > 0.35 && honestCap > 2) honestCap = 2;

  const ancestorsAccum: AncestorEventRef[] = [];
  for (let i = 0; i < params.batch.length; i++) {
    const pr = params.batch[i];
    const reducerSlot = slotMap.get(pr.prNumber);
    const admitted = reducerSlot !== undefined;
    const rejectReason = admissionRejectReason.get(pr.prNumber) ?? null;
    const slotIdx = (admitted ? Math.min(reducerSlot.slotIndex, honestCap - 1) : 0) as 0 | 1 | 2;
    const myAncestors = admitted ? ancestorsAccum.slice(0, slotIdx) : [];
    const expectedTree =
      reducerSlot?.binding.expectedLandedTreeSha ??
      computeExpectedLandedTreeSha(
        baseTreeSha,
        myAncestors.map((a) => ({
          pr: a.pr_number,
          headSha: a.head_sha,
          expectedLandedTreeSha: a.expected_squash_tree_sha,
          mergeMethod: params.mergeMethod,
        })),
        pr.headSha,
        params.mergeMethod,
      );

    emitEventsForSlot({
      pr,
      trainId,
      slotIdx,
      effectiveCap: honestCap,
      reducerAdmitted: admitted,
      admissionReason: rejectReason,
      baseSha,
      myAncestors,
      expectedTree,
      workflowTreeSha256: params.workflowTreeSha256,
      corpus: params.corpus,
      timingSource: params.timingSource,
      wasteRatioRolling: wasteRoll,
      invalRateRolling: invalRoll,
      events: params.events,
      seqRef: params.seqRef,
      counters: params.counters,
    });

    if (admitted && slotIdx < 2 && pr.prKind !== 'release' && !pr.isSerialOnly) {
      ancestorsAccum.push({
        slot_index: slotIdx as 0 | 1,
        pr_number: pr.prNumber,
        head_sha: pr.headSha,
        expected_squash_tree_sha: expectedTree,
      });
    }
  }

  return advanceBatchThroughCas(
    state,
    params.batch,
    params.batchIdx,
    candidatesByPr,
    params.corpus.soleProtectedWriter,
    params.seqRef,
  );
}

/** Runs reducer-backed replay over a loaded corpus and emits a Draft 2020-12 ShadowEventStream. */
export function runCorpusReplay(params: {
  readonly corpus: LoadedReplayCorpus;
  readonly maxDepth: TrainDepth;
  readonly mergeMethod: MergeMethod;
  readonly runMode?: ShadowEventStream['run_mode'];
}): { readonly stream: ShadowEventStream; readonly summary: ReplaySummaryReport } {
  const runMode = params.runMode ?? 'stage1_historical_replay';
  const authorityMode: AuthorityMode =
    runMode === 'stage2_bounded_live_shadow' ? 'shadow_zero_merge_authority' : 'read_only_replay';
  const epistemicClass: ShadowEventStream['epistemic_class'] =
    runMode === 'stage2_bounded_live_shadow'
      ? 'BOUNDED_LIVE_SHADOW'
      : params.maxDepth === 1
        ? 'OBSERVED_HISTORICAL'
        : 'SIMULATED_COUNTERFACTUAL';

  const initialBaseSha = params.corpus.prs[0]?.mergeBaseSha ?? deterministicGitSha(params.corpus.corpusSha256);
  const workflowTreeSha256 = computeSha256Hex(`wf:${params.corpus.repository}:${params.corpus.corpusSha256}`);
  let state = createInitialTrainState({
    repo: params.corpus.repository,
    targetBranch: params.corpus.targetBranch,
    currentBaseSha: initialBaseSha,
    currentBaseTreeSha: deterministicGitSha(`base-tree:${initialBaseSha}`),
    currentWorkflowEnvDigest: workflowTreeSha256,
    config: { configuredMaxDepth: params.maxDepth, shadowOnly: true, trainEnabled: true },
    policy: {
      ...DEFAULT_REPO_POLICY,
      repo: params.corpus.repository,
      targetBranch: params.corpus.targetBranch,
      history: params.mergeMethod === 'merge' ? 'merge-only' : 'no-rewrite',
      soleWriterId: params.corpus.soleProtectedWriter,
      rulesetId: params.corpus.rulesetId,
    },
  });

  const batches = partitionBatches(params.corpus.prs, params.maxDepth);
  const events: ShadowEventRecord[] = [];
  const seqRef = { value: 0 };
  const counters = { specEvaluated: 0, unknownCount: 0, releaseBarriers: 0 };

  for (let b = 0; b < batches.length; b++) {
    state = driveBatchThroughReducer({
      state,
      batch: batches[b],
      batchIdx: b,
      corpus: params.corpus,
      maxDepth: params.maxDepth,
      mergeMethod: params.mergeMethod,
      workflowTreeSha256,
      timingSource: epistemicClass,
      events,
      seqRef,
      counters,
    });
  }

  const stream: ShadowEventStream = {
    schema_version: '1.0.0',
    run_id: `replay-d${params.maxDepth}-${params.corpus.corpusSha256.slice(0, 12)}`,
    program_id: params.corpus.programId,
    generated_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    repository: params.corpus.repository,
    ruleset_id: params.corpus.rulesetId,
    run_mode: runMode,
    epistemic_class: epistemicClass,
    authority_mode: authorityMode,
    max_depth: params.maxDepth,
    sole_protected_writer: params.corpus.soleProtectedWriter,
    corpus_sha256: params.corpus.corpusSha256,
    contract_sha256: computeSha256Hex('gstack-merge-train-stage2-contract-v2'),
    events,
  };

  let prSideTotal = 0, postMergeTotal = 0, ordinary = 0, release = 0, revert = 0, serialOnly = 0, retryPrs = 0;
  for (const p of params.corpus.prs) {
    prSideTotal += p.prSideRunnerMin;
    postMergeTotal += p.postMergePushRunnerMin;
    if (p.prKind === 'release') release += 1;
    else if (p.prKind === 'revert') revert += 1;
    else ordinary += 1;
    if (p.isSerialOnly) serialOnly += 1;
    if (p.retryCount > 0) retryPrs += 1;
  }

  return {
    stream,
    summary: {
      schema_version: 1,
      corpus_id: params.corpus.corpusId,
      corpus_format: params.corpus.format,
      corpus_sha256: params.corpus.corpusSha256,
      repository: params.corpus.repository,
      max_depth: params.maxDepth,
      merge_method: params.mergeMethod,
      authority_mode: authorityMode,
      scope_statement: OFFLINE_SCOPE_STATEMENT,
      total_prs: params.corpus.prs.length,
      ordinary_prs: ordinary,
      release_prs: release,
      revert_prs: revert,
      serial_only_prs: serialOnly,
      retry_prs: retryPrs,
      speculative_slots_evaluated: counters.specEvaluated,
      unknown_speculative_outcomes: counters.unknownCount,
      release_barriers_enforced: counters.releaseBarriers,
      ci_reuse_observed: params.corpus.ciReuseSummary.totalObserved,
      ci_reuse_missed_count: params.corpus.ciReuseSummary.missedCount,
      ci_reuse_missed_runner_min: params.corpus.ciReuseSummary.missedPostMergeRunnerMin,
      pr_side_runner_min_total: Number(prSideTotal.toFixed(2)),
      post_merge_push_runner_min_total: Number(postMergeTotal.toFixed(2)),
      end_to_end_runner_min_total: Number((prSideTotal + postMergeTotal).toFixed(2)),
      events_emitted: events.length,
      reducer_landed_count: state.lifetimeLandedCount,
    },
  };
}
