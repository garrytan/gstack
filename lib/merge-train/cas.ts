/**
 * Single-writer CAS landing transitions, post-merge landed-tree verification,
 * standard SpecTrainFreezeRecord creation/clearance, and slot re-rooting.
 */
import { resolveMergeMethod, verifySixTupleBinding } from './checks';
import {
  computeExpectedLandedTreeSha,
  deterministicDigest,
  verifyRerootTree,
} from './crypto';
import type {
  AncestorBinding,
  AuditLogEntry,
  AutoRollbackTrigger,
  CancellationReceipt,
  DependencyWakeEvent,
  PullRequestCandidate,
  RollingSlotRecord,
  SpecTrainFreezeRecord,
  TrainErrorCode,
  TrainEvent,
  TrainSlot,
  TrainState,
} from './types';

export interface CasReduceResult {
  readonly state: TrainState;
  readonly errorCode?: TrainErrorCode;
  readonly detail?: string;
}

export function appendAuditEntry(
  state: TrainState,
  atMs: number,
  eventId: string,
  action: string,
  detail: string,
  pr?: number,
  code?: TrainErrorCode,
): TrainState {
  const nextSeq = state.seq + 1;
  const entry: AuditLogEntry = { seq: nextSeq, atMs, eventId, action, pr, code, detail };
  return { ...state, seq: nextSeq, auditLog: [...state.auditLog, entry] };
}

export function addRollbackTrigger(
  state: TrainState,
  trigger: AutoRollbackTrigger,
): readonly AutoRollbackTrigger[] {
  return state.rollbackTriggersFired.includes(trigger)
    ? state.rollbackTriggersFired
    : [...state.rollbackTriggersFired, trigger];
}

export function cancelActiveSlots(
  state: TrainState,
  slots: readonly TrainSlot[],
  reason: string,
  atMs: number,
): readonly CancellationReceipt[] {
  const receipts = slots.map((s) => ({
    workerPidGroupId: s.workerPidGroupId,
    pr: s.pr,
    headSha: s.headSha,
    reason,
    atMs,
  }));
  return [...state.cancellations, ...receipts];
}

export function pushRollingRecord(
  state: TrainState,
  rec: Omit<RollingSlotRecord, 'seq'>,
): readonly RollingSlotRecord[] {
  const next: RollingSlotRecord = { seq: state.seq + 1, ...rec };
  return [...state.rollingWindow, next].slice(-Math.max(state.config.rollingWindowSize * 2, 20));
}

export function makeFreezeRecord(params: {
  readonly repo: string;
  readonly reason: string;
  readonly pr: number;
  readonly headSha: string;
  readonly expectedTreeSha: string;
  readonly actualTreeSha: string;
  readonly atMs: number;
}): SpecTrainFreezeRecord {
  const repoSlug = params.repo.replace(/[^a-zA-Z0-9._-]+/g, '-');
  const freezeRef = `gstack-trains:freeze:${repoSlug}`;
  const iso = new Date(params.atMs).toISOString();
  return {
    schema: 1,
    kind: 'freeze',
    train: 'spec-train',
    note_key: freezeRef,
    repo_key: repoSlug,
    reason: params.reason,
    pr: params.pr,
    head_sha: params.headSha,
    expected_tree_sha: params.expectedTreeSha,
    actual_tree_sha: params.actualTreeSha,
    created_at: iso,
    updated_at: iso,
    cleared_at: null,
    cleared_by_repair_sha: null,
  };
}

/** Clears an active spec-train freeze after a verified post-merge repair commit. */
export function clearFreezeRecord(
  state: TrainState,
  repairSha: string,
  atMs: number,
  eventId = `clear-freeze-${atMs}`,
): TrainState {
  if (!state.freezeRecord && state.writerLock.phase !== 'freeze') return state;
  const iso = new Date(atMs).toISOString();
  const clearedRecord = state.freezeRecord
    ? { ...state.freezeRecord, updated_at: iso, cleared_at: iso, cleared_by_repair_sha: repairSha }
    : null;
  const next: TrainState = {
    ...state,
    halted: false,
    fallbackMode: 'serial',
    effectiveDepth: 1,
    freezeRecord: clearedRecord,
    writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
  };
  return appendAuditEntry(next, atMs, eventId, 'freeze_cleared', `repair_sha=${repairSha}`);
}

/** Pre-merge single-writer CAS guard and exact 6-tuple binding verification. */
export function handleStartLandingCas(
  state: TrainState,
  event: Extract<TrainEvent, { type: 'START_LANDING_CAS' }>,
): CasReduceResult {
  const { pr, writerId, liveBaseSha, liveWorkflowEnvDigest, liveCandidate, atMs, eventId } = event;
  if (writerId !== state.policy.soleWriterId) {
    const freezeRecord = makeFreezeRecord({
      repo: state.repo,
      reason: `duplicate_writer_detected:${writerId}!=${state.policy.soleWriterId}`,
      pr,
      headSha: liveCandidate.headSha,
      expectedTreeSha: state.currentBaseTreeSha,
      actualTreeSha: state.currentBaseTreeSha,
      atMs,
    });
    const next: TrainState = {
      ...state,
      halted: true,
      fallbackMode: 'frozen',
      effectiveDepth: 1,
      freezeRecord,
      writerLock: { held: true, ownerLaneId: state.policy.soleWriterId, phase: 'freeze', pendingOp: null, expiresAt: null, freezeReason: freezeRecord.reason },
      rollbackTriggersFired: addRollbackTrigger(state, 'DUPLICATE_WRITER_DETECTED'),
    };
    return {
      state: appendAuditEntry(next, atMs, eventId, 'duplicate_writer_refused', freezeRecord.reason, pr, 'TRAIN_DUPLICATE_WRITER_DETECTED'),
      errorCode: 'TRAIN_DUPLICATE_WRITER_DETECTED',
      detail: freezeRecord.reason,
    };
  }
  if (state.writerLock.phase === 'freeze') {
    return {
      state: appendAuditEntry(state, atMs, eventId, 'cas_refused_frozen', state.writerLock.freezeReason ?? 'frozen', pr, 'TRAIN_LOCK_FROZEN'),
      errorCode: 'TRAIN_LOCK_FROZEN',
    };
  }
  if (state.writerLock.held || state.writerLock.pendingOp !== null) {
    return {
      state: appendAuditEntry(state, atMs, eventId, 'cas_refused_lock_held', 'lock_already_held', pr, 'TRAIN_WRITER_LOCK_HELD'),
      errorCode: 'TRAIN_WRITER_LOCK_HELD',
    };
  }
  if (state.identityUncertain) {
    const next = { ...state, rollbackTriggersFired: addRollbackTrigger(state, 'BINDING_UNPROVABLE') };
    return {
      state: appendAuditEntry(next, atMs, eventId, 'cas_refused_identity_uncertain', 'identity_uncertain', pr, 'TRAIN_IDENTITY_UNCERTAIN'),
      errorCode: 'TRAIN_IDENTITY_UNCERTAIN',
    };
  }
  if (state.activeReleaseBarrierPr !== null && state.activeReleaseBarrierPr !== pr) {
    return {
      state: appendAuditEntry(state, atMs, eventId, 'cas_refused_release_barrier', `barrier_pr=${state.activeReleaseBarrierPr}`, pr, 'TRAIN_RELEASE_BARRIER_ACTIVE'),
      errorCode: 'TRAIN_RELEASE_BARRIER_ACTIVE',
    };
  }
  const headSlot = state.activeSlots[0];
  if (!headSlot || headSlot.pr !== pr) {
    return {
      state: appendAuditEntry(state, atMs, eventId, 'cas_refused_not_head_slot', 'slot_0_mismatch', pr, 'TRAIN_BINDING_MISMATCH'),
      errorCode: 'TRAIN_BINDING_MISMATCH',
    };
  }
  const liveMethod = resolveMergeMethod(liveCandidate, state.policy);
  const liveExpectedTree = computeExpectedLandedTreeSha(state.currentBaseTreeSha, [], liveCandidate.headSha, liveMethod);
  const check = verifySixTupleBinding(
    headSlot.binding,
    {
      baseSha: liveBaseSha,
      orderedAncestors: [],
      prHeadSha: liveCandidate.headSha,
      expectedLandedTreeSha: liveExpectedTree,
      mergeMethod: liveMethod,
      workflowEnvDigest: liveWorkflowEnvDigest,
      requiredChecks: liveCandidate.requiredChecks,
      tierBChecks: liveCandidate.tierBChecks,
      isRelease: headSlot.isRelease,
      paginationComplete: liveCandidate.paginationComplete,
      joblessFailedWorkflowRuns: liveCandidate.joblessFailedWorkflowRuns,
      openReviewFindingsCount: liveCandidate.openReviewFindingsCount,
      speculativeOutcome: headSlot.speculativeOutcome,
      reviewApproved: liveCandidate.reviewApproved,
    },
    state.policy,
  );
  if (!check.ok) {
    const errCode = check.code ?? 'TRAIN_BINDING_MISMATCH';
    const next = { ...state, rollbackTriggersFired: addRollbackTrigger(state, 'BINDING_UNPROVABLE') };
    return {
      state: appendAuditEntry(next, atMs, eventId, 'cas_binding_refused', check.reasons.join('; '), pr, errCode),
      errorCode: errCode,
      detail: check.reasons.join('; '),
    };
  }

  const opId = `op-${deterministicDigest(`${pr}:${headSlot.headSha}:${liveBaseSha}:${atMs}`).slice(0, 12)}`;
  const updatedSlots = state.activeSlots.map((s, i) => (i === 0 ? { ...s, status: 'landing_cas' as const, updatedAtMs: atMs } : s));
  const next: TrainState = {
    ...state,
    activeSlots: updatedSlots,
    writerLock: {
      held: true,
      ownerLaneId: writerId,
      phase: 'between',
      expiresAt: null,
      pendingOp: {
        opId,
        pr,
        headSha: headSlot.headSha,
        baseSha: liveBaseSha,
        expectedLandedTreeSha: headSlot.binding.expectedLandedTreeSha,
        mergeMethod: headSlot.mergeMethod,
        writerId,
        startedAtMs: atMs,
      },
    },
  };
  return { state: appendAuditEntry(next, atMs, eventId, 'cas_acquired', `op=${opId}`, pr) };
}

function rerootRemainingSlots(params: {
  readonly state: TrainState;
  readonly landedCommitSha: string;
  readonly landedTreeSha: string;
  readonly observedRerootNextTreeSha?: string;
  readonly observedRerootTreeByPr?: Readonly<Record<number, string>>;
  readonly atMs: number;
}): { readonly slots: readonly TrainSlot[]; readonly cancellations: readonly CancellationReceipt[] } {
  const remaining = params.state.activeSlots.slice(1);
  const rerooted: TrainSlot[] = [];
  let runningAncestors: AncestorBinding[] = [];
  let cancellations = params.state.cancellations;

  for (let i = 0; i < remaining.length; i++) {
    const s = remaining[i];
    const observed =
      params.observedRerootTreeByPr?.[s.pr] ??
      (i === 0 ? params.observedRerootNextTreeSha : undefined);
    const parentTree =
      runningAncestors.length > 0
        ? runningAncestors[runningAncestors.length - 1].expectedLandedTreeSha
        : params.landedTreeSha;
    const verified = verifyRerootTree(
      parentTree,
      s.headSha,
      s.mergeMethod,
      s.binding.expectedLandedTreeSha,
      observed,
    );
    const nextTree = verified
      ? s.binding.expectedLandedTreeSha
      : computeExpectedLandedTreeSha(params.landedTreeSha, runningAncestors, s.headSha, s.mergeMethod);
    if (!verified) {
      cancellations = [
        ...cancellations,
        { workerPidGroupId: s.workerPidGroupId, pr: s.pr, headSha: s.headSha, reason: 'reroot_tree_mismatch', atMs: params.atMs },
      ];
    }
    const nextSlot: TrainSlot = {
      ...s,
      slotIndex: i as 0 | 1 | 2,
      status: verified && s.speculativeOutcome === 'pass' ? 'spec_green' : 'validating',
      speculativeOutcome: verified ? s.speculativeOutcome : undefined,
      binding: {
        ...s.binding,
        baseSha: params.landedCommitSha,
        orderedAncestors: [...runningAncestors],
        expectedLandedTreeSha: nextTree,
      },
      updatedAtMs: params.atMs,
    };
    rerooted.push(nextSlot);
    runningAncestors = [
      ...runningAncestors,
      { pr: nextSlot.pr, headSha: nextSlot.headSha, expectedLandedTreeSha: nextTree, mergeMethod: nextSlot.mergeMethod },
    ];
  }
  return { slots: rerooted, cancellations };
}

function wakeUnlockedDependents(
  state: TrainState,
  landedPr: number,
  landedCommitSha: string,
  atMs: number,
): {
  readonly waitingQueue: readonly PullRequestCandidate[];
  readonly heldDependencies: readonly PullRequestCandidate[];
  readonly emittedWakeIds: readonly string[];
  readonly dependencyWakes: readonly DependencyWakeEvent[];
} {
  const wakes: DependencyWakeEvent[] = [...state.dependencyWakes];
  const emittedWakeIds = [...state.emittedWakeIds];
  const stillHeld: PullRequestCandidate[] = [];
  const wokenWaiting: PullRequestCandidate[] = [...state.waitingQueue];
  for (const dep of state.heldDependencies) {
    if (dep.dependsOnPr === landedPr) {
      const wakeId = `wake:${dep.pr}:by:${landedPr}:${landedCommitSha}`;
      if (!emittedWakeIds.includes(wakeId)) {
        emittedWakeIds.push(wakeId);
        wakes.push({ wakeId, dependentPr: dep.pr, unblockedByPr: landedPr, baseSha: landedCommitSha, atMs });
        wokenWaiting.push(dep);
      }
    } else {
      stillHeld.push(dep);
    }
  }
  return { waitingQueue: wokenWaiting, heldDependencies: stillHeld, emittedWakeIds, dependencyWakes: wakes };
}

/** Verifies landed tree parity, freezes on mismatch, or advances cursor and re-roots suffix. */
export function finalizeMergedPendingOp(
  state: TrainState,
  params: {
    readonly atMs: number;
    readonly eventId: string;
    readonly landedCommitSha: string;
    readonly landedTreeSha: string;
    readonly observedRerootNextTreeSha?: string;
    readonly observedRerootTreeByPr?: Readonly<Record<number, string>>;
    readonly mergedChecksMinutes?: number;
  },
  postAdvance: (nextState: TrainState, atMs: number, eventId: string) => TrainState,
): CasReduceResult {
  const pending = state.writerLock.pendingOp;
  if (!pending) {
    return { state: appendAuditEntry(state, params.atMs, params.eventId, 'complete_no_pending_op', 'no_pending_op') };
  }
  const headSlot = state.activeSlots[0];
  if (params.landedTreeSha !== pending.expectedLandedTreeSha) {
    const freezeRecord = makeFreezeRecord({
      repo: state.repo,
      reason: `landed_tree_mismatch:expected=${pending.expectedLandedTreeSha},actual=${params.landedTreeSha}`,
      pr: pending.pr,
      headSha: pending.headSha,
      expectedTreeSha: pending.expectedLandedTreeSha,
      actualTreeSha: params.landedTreeSha,
      atMs: params.atMs,
    });
    const next: TrainState = {
      ...state,
      halted: true,
      fallbackMode: 'frozen',
      effectiveDepth: 1,
      freezeRecord,
      landedTreeMismatchCount: state.landedTreeMismatchCount + 1,
      unsafeDivergenceCount: state.unsafeDivergenceCount + 1,
      rollbackTriggersFired: addRollbackTrigger(
        { ...state, rollbackTriggersFired: addRollbackTrigger(state, 'LANDED_TREE_MISMATCH') },
        'UNSAFE_DIVERGENCE',
      ),
      writerLock: { held: true, ownerLaneId: pending.writerId, phase: 'freeze', pendingOp: null, expiresAt: null, freezeReason: freezeRecord.reason },
      cancellations: cancelActiveSlots(state, state.activeSlots.slice(1), 'landed_tree_mismatch_freeze', params.atMs),
      activeSlots: [],
    };
    return {
      state: appendAuditEntry(next, params.atMs, params.eventId, 'landed_tree_mismatch', freezeRecord.reason, pending.pr, 'TRAIN_LANDED_TREE_MISMATCH'),
      errorCode: 'TRAIN_LANDED_TREE_MISMATCH',
      detail: freezeRecord.reason,
    };
  }

  const ciMin = params.mergedChecksMinutes ?? headSlot?.mergedChecksMinutes ?? 0;
  const landedPrs = state.landedPrs.includes(pending.pr) ? state.landedPrs : [...state.landedPrs, pending.pr];
  const wasRelease = headSlot?.isRelease ?? state.activeReleaseBarrierPr === pending.pr;
  const releaseSnapshots = wasRelease
    ? [
        ...state.releaseSnapshots,
        {
          releasePr: pending.pr,
          releaseVersion: `pr-${pending.pr}`,
          previousBaseSha: state.currentBaseSha,
          releaseCommitSha: params.landedCommitSha,
          releaseTreeSha: params.landedTreeSha,
          recordedAtMs: params.atMs,
        },
      ]
    : state.releaseSnapshots;

  const woken = wakeUnlockedDependents(state, pending.pr, params.landedCommitSha, params.atMs);
  const reroot = rerootRemainingSlots({
    state,
    landedCommitSha: params.landedCommitSha,
    landedTreeSha: params.landedTreeSha,
    observedRerootNextTreeSha: params.observedRerootNextTreeSha,
    observedRerootTreeByPr: params.observedRerootTreeByPr,
    atMs: params.atMs,
  });

  let next: TrainState = {
    ...state,
    currentBaseSha: params.landedCommitSha,
    currentBaseTreeSha: params.landedTreeSha,
    activeReleaseBarrierPr: wasRelease ? null : state.activeReleaseBarrierPr,
    releaseSnapshots,
    activeSlots: reroot.slots,
    waitingQueue: woken.waitingQueue,
    heldDependencies: woken.heldDependencies,
    emittedWakeIds: woken.emittedWakeIds,
    dependencyWakes: woken.dependencyWakes,
    cancellations: reroot.cancellations,
    writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    rollingWindow: pushRollingRecord(state, { pr: pending.pr, kind: 'landed', mergedChecksMinutes: ciMin, speculativeDepth: state.effectiveDepth }),
    consecutiveChurnInvalidations: 0,
    consecutiveCleanLandings: state.consecutiveCleanLandings + 1,
    sustainedComputeBreachSlots: 0,
    lifetimeLandedCount: state.lifetimeLandedCount + 1,
    lifetimeLandedCiMinutes: Number((state.lifetimeLandedCiMinutes + ciMin).toFixed(2)),
    landedPrs,
  };
  next = appendAuditEntry(next, params.atMs, params.eventId, 'landed_tree_verified', `commit=${params.landedCommitSha} tree=${params.landedTreeSha}`, pending.pr);
  return { state: postAdvance(next, params.atMs, params.eventId) };
}
