/**
 * Pure deterministic finite state machine for speculative merge validation.
 */
import {
  addRollbackTrigger,
  appendAuditEntry,
  cancelActiveSlots,
  clearFreezeRecord,
  finalizeMergedPendingOp,
  handleStartLandingCas,
  pushRollingRecord,
  type CasReduceResult,
} from './cas';
import { evaluateAdmission, isReleasePr, resolveMergeMethod } from './checks';
import {
  computeExpectedLandedTreeSha,
  computeRequiredChecksDigest,
  deterministicDigest,
} from './crypto';
import { evaluateDepthController } from './metrics';
import {
  DEFAULT_REPO_POLICY,
  defaultTrainConfig,
  type AncestorBinding,
  type PullRequestCandidate,
  type RepoPolicy,
  type RollingSlotRecord,
  type SixTupleBindingProof,
  type TrainConfig,
  type TrainDepth,
  type TrainErrorCode,
  type TrainEvent,
  type TrainSlot,
  type TrainState,
} from './types';

export { clearFreezeRecord };
export type ReduceOutput = CasReduceResult;

export function createInitialTrainState(params: {
  readonly repo?: string;
  readonly targetBranch?: string;
  readonly currentBaseSha: string;
  readonly currentBaseTreeSha: string;
  readonly currentWorkflowEnvDigest: string;
  readonly config?: Partial<TrainConfig>;
  readonly policy?: Partial<RepoPolicy>;
}): TrainState {
  const policy: RepoPolicy = Object.freeze({
    ...DEFAULT_REPO_POLICY,
    ...(params.policy ?? {}),
    ...(params.repo ? { repo: params.repo } : {}),
    ...(params.targetBranch ? { targetBranch: params.targetBranch } : {}),
  });
  const config = defaultTrainConfig(params.config);
  const initialDepth: TrainDepth = config.trainEnabled ? config.configuredMaxDepth : 1;
  return {
    repo: policy.repo,
    targetBranch: policy.targetBranch,
    currentBaseSha: params.currentBaseSha,
    currentBaseTreeSha: params.currentBaseTreeSha,
    currentWorkflowEnvDigest: params.currentWorkflowEnvDigest,
    config,
    policy,
    effectiveDepth: initialDepth,
    activeSlots: [],
    waitingQueue: [],
    heldDependencies: [],
    serialFallbackQueue: [],
    evictionBans: [],
    activeReleaseBarrierPr: null,
    releaseSnapshots: [],
    writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    freezeRecord: null,
    identityUncertain: false,
    halted: false,
    fallbackMode: config.trainEnabled ? 'train' : 'serial',
    rollbackTriggersFired: [],
    processedEventIds: [],
    emittedWakeIds: [],
    dependencyWakes: [],
    cancellations: [],
    rollingWindow: [],
    consecutiveChurnInvalidations: 0,
    consecutiveCleanLandings: 0,
    sustainedComputeBreachSlots: 0,
    lifetimeLandedCount: 0,
    lifetimeLandedCiMinutes: 0,
    lifetimeWastedSpecCiMinutes: 0,
    unknownOutcomesCount: 0,
    landedTreeMismatchCount: 0,
    unsafeDivergenceCount: 0,
    landedPrs: [],
    seq: 0,
    auditLog: [],
  };
}

function buildSlot(
  state: TrainState,
  candidate: PullRequestCandidate,
  slotIndex: 0 | 1 | 2,
  ancestors: readonly AncestorBinding[],
  atMs: number,
): TrainSlot {
  const rel = isReleasePr(candidate, state.policy);
  const mergeMethod = resolveMergeMethod(candidate, state.policy);
  const expectedLandedTreeSha = computeExpectedLandedTreeSha(
    state.currentBaseTreeSha,
    ancestors,
    candidate.headSha,
    mergeMethod,
  );
  const tierBReq = rel
    ? (state.policy.releaseTierBRequiredChecks ?? state.policy.tierBRequiredChecks)
    : state.policy.tierBRequiredChecks;
  const requiredChecksDigest = computeRequiredChecksDigest(
    state.policy.requiredChecks,
    state.policy.requiredIntegrationId,
    candidate.requiredChecks,
    tierBReq,
    candidate.tierBChecks,
  );
  const binding: SixTupleBindingProof = {
    baseSha: state.currentBaseSha,
    orderedAncestors: ancestors,
    prHeadSha: candidate.headSha,
    expectedLandedTreeSha,
    mergeMethod,
    workflowEnvDigest: state.currentWorkflowEnvDigest,
    requiredChecksDigest,
  };
  const workerPidGroupId = `pgid-${deterministicDigest(`${state.currentBaseSha}:${candidate.pr}:${candidate.headSha}:${slotIndex}:${atMs}`).slice(0, 10)}`;
  return {
    slotIndex,
    pr: candidate.pr,
    headSha: candidate.headSha,
    priority: candidate.priority,
    isRelease: rel,
    mergeMethod,
    touchedFiles: [...candidate.touchedFiles],
    status: 'validating',
    binding,
    workerPidGroupId,
    mergedChecksMinutes: 0,
    startedAtMs: atMs,
    updatedAtMs: atMs,
  };
}

function activeSlotFiles(slots: readonly TrainSlot[]): string[] {
  const seen = new Set<string>();
  for (const s of slots) {
    for (const f of s.touchedFiles) seen.add(f);
  }
  return [...seen];
}

function syncReleaseBarrier(state: TrainState): number | null {
  if (state.activeReleaseBarrierPr === null) return null;
  const stillActive = state.activeSlots.some((s) => s.pr === state.activeReleaseBarrierPr);
  const stillPending = state.writerLock.pendingOp?.pr === state.activeReleaseBarrierPr;
  return stillActive || stillPending ? state.activeReleaseBarrierPr : null;
}

function isProtectedPendingSlot(state: TrainState, slot: TrainSlot): boolean {
  return (
    state.writerLock.pendingOp?.pr === slot.pr ||
    slot.status === 'landing_cas' ||
    slot.status === 'reconcile_required'
  );
}

function insertByPriority(
  queue: readonly PullRequestCandidate[],
  candidate: PullRequestCandidate,
): readonly PullRequestCandidate[] {
  if (candidate.priority !== 'hotfix') return [...queue, candidate];
  const idx = queue.findIndex((q) => q.priority !== 'hotfix');
  if (idx === -1) return [...queue, candidate];
  return [...queue.slice(0, idx), candidate, ...queue.slice(idx)];
}

function applyDepthPolicy(state: TrainState, atMs: number, eventId: string): TrainState {
  const evalRes = evaluateDepthController(state);
  let next: TrainState = state;
  if (evalRes.shouldHaltSustained) {
    const kept = next.activeSlots.filter((s) => isProtectedPendingSlot(next, s));
    const dropped = next.activeSlots.filter((s) => !isProtectedPendingSlot(next, s));
    next = {
      ...next,
      halted: true,
      fallbackMode: 'serial',
      effectiveDepth: 1,
      activeSlots: kept,
      cancellations: cancelActiveSlots(next, dropped, 'sustained_compute_halt', atMs),
      rollbackTriggersFired: addRollbackTrigger(next, 'WASTED_COMPUTE_SUSTAINED'),
    };
    next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
    return appendAuditEntry(
      next,
      atMs,
      eventId,
      'sustained_compute_halt',
      `wasted_ratio=${evalRes.metrics.wastedComputeRatio ?? 'cold_start'} breached for ${next.sustainedComputeBreachSlots} slots`,
      undefined,
      'TRAIN_COMPUTE_CAP_EXCEEDED',
    );
  }
  if (evalRes.nextDepth !== next.effectiveDepth) {
    const recovered = evalRes.nextDepth > state.effectiveDepth;
    next = {
      ...next,
      effectiveDepth: evalRes.nextDepth,
      consecutiveCleanLandings: recovered ? 0 : next.consecutiveCleanLandings,
    };
    return appendAuditEntry(
      next,
      atMs,
      eventId,
      recovered ? 'depth_restored' : 'depth_throttled',
      `${state.effectiveDepth}->${evalRes.nextDepth} (${evalRes.reason ?? 'policy'})`,
    );
  }
  return next;
}

function fillAvailableSlots(state: TrainState, atMs: number, eventId: string): TrainState {
  if (
    state.halted ||
    state.identityUncertain ||
    state.writerLock.phase === 'freeze' ||
    state.writerLock.held ||
    state.writerLock.pendingOp !== null ||
    !state.config.trainEnabled
  ) {
    return state;
  }
  if (state.activeReleaseBarrierPr !== null && state.activeSlots.length > 0) return state;

  const slots = [...state.activeSlots];
  const remainingWaiting: PullRequestCandidate[] = [];
  const nextSerial = [...state.serialFallbackQueue];
  const nextHeld = [...state.heldDependencies];
  let barrierPr = state.activeReleaseBarrierPr;
  let next = state;

  const activeFiles = new Set<string>(activeSlotFiles(slots));
  for (const cand of state.waitingQueue) {
    if (cand.dependsOnPr !== undefined && !next.landedPrs.includes(cand.dependsOnPr)) {
      if (!nextHeld.some((h) => h.pr === cand.pr)) nextHeld.push(cand);
      continue;
    }
    const maxSlots = barrierPr !== null ? 1 : next.effectiveDepth;
    if (slots.length >= maxSlots) {
      remainingWaiting.push(cand);
      continue;
    }
    const rel = isReleasePr(cand, next.policy);
    if (rel && slots.length > 0) {
      remainingWaiting.push(cand);
      continue;
    }
    const adm = evaluateAdmission(cand, next, [...activeFiles]);
    if (!adm.admitted) {
      if (adm.mode === 'serial_fallback') {
        nextSerial.push({ pr: cand.pr, headSha: cand.headSha, reason: adm.reason ?? 'serial_fallback' });
      }
      next = appendAuditEntry(next, atMs, eventId, 'admission_refused', adm.reason ?? 'refused', cand.pr, adm.code);
      continue;
    }
    const ancestors: AncestorBinding[] = slots.map((s) => ({
      pr: s.pr,
      headSha: s.headSha,
      expectedLandedTreeSha: s.binding.expectedLandedTreeSha,
      mergeMethod: s.mergeMethod,
    }));
    const slot = buildSlot(next, cand, slots.length as 0 | 1 | 2, ancestors, atMs);
    slots.push(slot);
    for (const f of cand.touchedFiles) activeFiles.add(f);
    if (rel) barrierPr = cand.pr;
    next = appendAuditEntry(next, atMs, eventId, 'slot_admitted', `slot=${slot.slotIndex} method=${slot.mergeMethod}`, cand.pr);
  }

  return {
    ...next,
    activeSlots: slots,
    waitingQueue: remainingWaiting,
    heldDependencies: nextHeld,
    serialFallbackQueue: nextSerial,
    activeReleaseBarrierPr: barrierPr,
  };
}

function handleEnqueuePr(
  state: TrainState,
  event: Extract<TrainEvent, { type: 'ENQUEUE_PR' }>,
): ReduceOutput {
  const { candidate, atMs, eventId } = event;
  if (state.landedPrs.includes(candidate.pr)) {
    return { state: appendAuditEntry(state, atMs, eventId, 'enqueue_already_landed_ignored', 'already_landed', candidate.pr) };
  }
  if (
    state.activeSlots.some((s) => s.pr === candidate.pr) ||
    state.waitingQueue.some((w) => w.pr === candidate.pr) ||
    state.heldDependencies.some((h) => h.pr === candidate.pr)
  ) {
    return { state: appendAuditEntry(state, atMs, eventId, 'enqueue_duplicate_ignored', 'already_present', candidate.pr) };
  }
  const rel = isReleasePr(candidate, state.policy);
  if (candidate.dependsOnPr !== undefined && !state.landedPrs.includes(candidate.dependsOnPr)) {
    return {
      state: appendAuditEntry(
        { ...state, heldDependencies: [...state.heldDependencies, candidate] },
        atMs,
        eventId,
        'dependent_held',
        `depends_on=${candidate.dependsOnPr}`,
        candidate.pr,
      ),
    };
  }
  const existingFiles = activeSlotFiles(state.activeSlots);
  const adm = evaluateAdmission(candidate, state, existingFiles);
  if (!adm.admitted) {
    const nextSerial =
      adm.mode === 'serial_fallback'
        ? [...state.serialFallbackQueue, { pr: candidate.pr, headSha: candidate.headSha, reason: adm.reason ?? 'serial_fallback' }]
        : state.serialFallbackQueue;
    const next = appendAuditEntry(
      { ...state, serialFallbackQueue: nextSerial },
      atMs,
      eventId,
      'admission_refused',
      adm.reason ?? 'refused',
      candidate.pr,
      adm.code,
    );
    return { state: next, errorCode: adm.code, detail: adm.reason };
  }

  if (rel) {
    const blocked =
      state.writerLock.held ||
      state.writerLock.pendingOp !== null ||
      state.writerLock.phase === 'freeze' ||
      state.halted ||
      state.identityUncertain ||
      !state.config.trainEnabled ||
      state.activeReleaseBarrierPr !== null ||
      state.activeSlots.some((s) => isProtectedPendingSlot(state, s));
    if (blocked) {
      const queued: TrainState = { ...state, waitingQueue: insertByPriority(state.waitingQueue, candidate) };
      return { state: appendAuditEntry(queued, atMs, eventId, 'release_queued_behind_active', `release_pr=${candidate.pr}`, candidate.pr) };
    }
    const cancellations = cancelActiveSlots(state, state.activeSlots, 'release_barrier_entered', atMs);
    const relSlot = buildSlot(state, candidate, 0, [], atMs);
    const next: TrainState = {
      ...state,
      activeReleaseBarrierPr: candidate.pr,
      activeSlots: [relSlot],
      cancellations,
    };
    return { state: appendAuditEntry(next, atMs, eventId, 'release_barrier_entered', `release_pr=${candidate.pr}`, candidate.pr) };
  }

  return { state: fillAvailableSlots({ ...state, waitingQueue: insertByPriority(state.waitingQueue, candidate) }, atMs, eventId) };
}

function handleSpecResult(
  state: TrainState,
  event: Extract<TrainEvent, { type: 'SPEC_RESULT' }>,
): ReduceOutput {
  const idx = state.activeSlots.findIndex((s) => s.pr === event.pr && s.headSha === event.headSha);
  if (idx === -1) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_stale_ignored', 'slot_not_active', event.pr) };
  }
  const targetSlot = state.activeSlots[idx];
  if (isProtectedPendingSlot(state, targetSlot)) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_landing_ignored', 'slot_owned_by_pending_op', event.pr) };
  }
  if (event.outcome === 'pass') {
    const updatedSlots = state.activeSlots.map((s, i) =>
      i === idx
        ? { ...s, status: 'spec_green' as const, speculativeOutcome: 'pass' as const, mergedChecksMinutes: event.mergedChecksMinutes, updatedAtMs: event.atMs }
        : s,
    );
    return {
      state: appendAuditEntry({ ...state, activeSlots: updatedSlots }, event.atMs, event.eventId, 'spec_green', `ci_min=${event.mergedChecksMinutes}`, event.pr),
    };
  }

  const prefix = state.activeSlots.slice(0, idx);
  const suffix = state.activeSlots.slice(idx + 1);
  const wastedDownstream = event.downstreamWastedMinutes ?? suffix.reduce((acc, s) => acc + Math.max(s.mergedChecksMinutes, 1), 0);
  const totalWasted = event.mergedChecksMinutes + wastedDownstream;
  const cancellations = cancelActiveSlots(state, suffix, `predecessor_${event.pr}_${event.outcome}`, event.atMs);

  const kind: RollingSlotRecord['kind'] =
    event.outcome === 'unknown'
      ? 'spec_unknown'
      : event.outcome === 'conflict'
        ? 'evicted_conflict'
        : event.cause === 'churn'
          ? 'invalidated_churn'
          : 'evicted_failed';

  const rollingWindow = pushRollingRecord(state, {
    pr: event.pr,
    kind,
    mergedChecksMinutes: totalWasted,
    speculativeDepth: state.effectiveDepth,
  });

  const nextBans =
    event.outcome === 'unknown' || event.retryableFlake
      ? state.evictionBans
      : [...state.evictionBans, { pr: event.pr, headSha: event.headSha, baseSha: state.currentBaseSha, reason: event.outcome }];

  const nextSerial =
    event.outcome === 'unknown'
      ? [...state.serialFallbackQueue, { pr: event.pr, headSha: event.headSha, reason: 'spec_outcome_unknown' }]
      : state.serialFallbackQueue;

  const rebuiltSuffix: TrainSlot[] = [];
  let runningAncestors: AncestorBinding[] = prefix.map((p) => ({
    pr: p.pr,
    headSha: p.headSha,
    expectedLandedTreeSha: p.binding.expectedLandedTreeSha,
    mergeMethod: p.mergeMethod,
  }));
  for (const s of suffix) {
    const newExpected = computeExpectedLandedTreeSha(state.currentBaseTreeSha, runningAncestors, s.headSha, s.mergeMethod);
    const rebuilt: TrainSlot = {
      ...s,
      slotIndex: (prefix.length + rebuiltSuffix.length) as 0 | 1 | 2,
      status: 'validating',
      speculativeOutcome: undefined,
      binding: { ...s.binding, orderedAncestors: [...runningAncestors], expectedLandedTreeSha: newExpected },
      workerPidGroupId: `pgid-${deterministicDigest(`rebuild:${s.pr}:${s.headSha}:${event.atMs}`).slice(0, 10)}`,
      updatedAtMs: event.atMs,
    };
    rebuiltSuffix.push(rebuilt);
    runningAncestors = [
      ...runningAncestors,
      { pr: rebuilt.pr, headSha: rebuilt.headSha, expectedLandedTreeSha: newExpected, mergeMethod: rebuilt.mergeMethod },
    ];
  }

  let next: TrainState = {
    ...state,
    activeSlots: [...prefix, ...rebuiltSuffix],
    cancellations,
    evictionBans: nextBans,
    serialFallbackQueue: nextSerial,
    rollingWindow,
    consecutiveChurnInvalidations: kind === 'invalidated_churn' ? state.consecutiveChurnInvalidations + 1 : state.consecutiveChurnInvalidations,
    consecutiveCleanLandings: 0,
    lifetimeWastedSpecCiMinutes: Number((state.lifetimeWastedSpecCiMinutes + totalWasted).toFixed(2)),
    unknownOutcomesCount: event.outcome === 'unknown' ? state.unknownOutcomesCount + 1 : state.unknownOutcomesCount,
  };
  next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
  const postMetrics = evaluateDepthController(next).metrics;
  next = { ...next, sustainedComputeBreachSlots: postMetrics.effectiveCapBreached ? state.sustainedComputeBreachSlots + 1 : 0 };
  const code: TrainErrorCode | undefined = event.outcome === 'unknown' ? 'TRAIN_SPEC_OUTCOME_UNKNOWN' : undefined;
  next = appendAuditEntry(next, event.atMs, event.eventId, `spec_${event.outcome}`, `prefix_kept=${prefix.length} suffix_rebuilt=${rebuiltSuffix.length}`, event.pr, code);
  next = applyDepthPolicy(next, event.atMs, event.eventId);
  return { state: fillAvailableSlots(next, event.atMs, event.eventId), errorCode: code };
}

function handleHeadOrBaseMoved(
  baseState: TrainState,
  event: Extract<TrainEvent, { type: 'HEAD_MOVED' | 'BASE_MOVED_EXTERNAL' }>,
): ReduceOutput {
  if (event.type === 'HEAD_MOVED') {
    const waitingQueue = baseState.waitingQueue.filter((w) => w.pr !== event.pr);
    const heldDependencies = baseState.heldDependencies.filter((h) => h.pr !== event.pr);
    const idx = baseState.activeSlots.findIndex((s) => s.pr === event.pr);
    if (idx === -1) {
      return {
        state: appendAuditEntry({ ...baseState, waitingQueue, heldDependencies }, event.atMs, event.eventId, 'head_moved_non_active', event.newHeadSha, event.pr),
      };
    }
    if (isProtectedPendingSlot(baseState, baseState.activeSlots[idx])) {
      return {
        state: appendAuditEntry({ ...baseState, waitingQueue, heldDependencies }, event.atMs, event.eventId, 'head_moved_landing_protected', event.newHeadSha, event.pr),
      };
    }
    const prefix = baseState.activeSlots.slice(0, idx);
    const affected = baseState.activeSlots.slice(idx);
    const wasted = affected.reduce((a, s) => a + s.mergedChecksMinutes, 0);
    let next: TrainState = {
      ...baseState,
      activeSlots: prefix,
      waitingQueue,
      heldDependencies,
      cancellations: cancelActiveSlots(baseState, affected, 'head_moved', event.atMs),
      rollingWindow: pushRollingRecord(baseState, { pr: event.pr, kind: 'invalidated_author', mergedChecksMinutes: wasted, speculativeDepth: baseState.effectiveDepth }),
      lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
    };
    next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
    const m = evaluateDepthController(next).metrics;
    next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? baseState.sustainedComputeBreachSlots + 1 : 0 };
    next = appendAuditEntry(next, event.atMs, event.eventId, 'head_moved_invalidated', event.newHeadSha, event.pr);
    return { state: fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId) };
  }

  const protectedSlots = baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s));
  const droppableSlots = baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s));
  const wasted = droppableSlots.reduce((a, s) => a + s.mergedChecksMinutes, 0);
  let next: TrainState = {
    ...baseState,
    currentBaseSha: event.newBaseSha,
    currentBaseTreeSha: event.newBaseTreeSha,
    currentWorkflowEnvDigest: event.newWorkflowEnvDigest ?? baseState.currentWorkflowEnvDigest,
    activeSlots: protectedSlots,
    cancellations: cancelActiveSlots(baseState, droppableSlots, 'base_moved_external', event.atMs),
    consecutiveChurnInvalidations: droppableSlots.length > 0 ? baseState.consecutiveChurnInvalidations + 1 : baseState.consecutiveChurnInvalidations,
    consecutiveCleanLandings: 0,
    rollingWindow:
      droppableSlots.length > 0
        ? pushRollingRecord(baseState, { pr: droppableSlots[0].pr, kind: 'invalidated_churn', mergedChecksMinutes: wasted, speculativeDepth: baseState.effectiveDepth })
        : baseState.rollingWindow,
    lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
  };
  next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
  const m = evaluateDepthController(next).metrics;
  next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? baseState.sustainedComputeBreachSlots + 1 : 0 };
  next = appendAuditEntry(next, event.atMs, event.eventId, 'base_moved_external', event.newBaseSha);
  return { state: fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId) };
}

function handleCompleteOrReconcile(
  baseState: TrainState,
  event: Extract<TrainEvent, { type: 'COMPLETE_LANDING_CAS' | 'RECONCILE_PENDING_LAND' }>,
): ReduceOutput {
  const postAdvance = (s: TrainState, atMs: number, eventId: string) =>
    fillAvailableSlots(applyDepthPolicy(s, atMs, eventId), atMs, eventId);

  if (event.type === 'COMPLETE_LANDING_CAS') {
    const pending = baseState.writerLock.pendingOp;
    if (!pending || pending.opId !== event.opId) {
      return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'complete_op_id_mismatch_ignored', `event_op=${event.opId} active_op=${pending?.opId ?? 'none'}`) };
    }
    if (event.status === 'outcome_unknown') {
      const slots = baseState.activeSlots.map((s) =>
        s.pr === pending.pr ? { ...s, status: 'reconcile_required' as const, updatedAtMs: event.atMs } : s,
      );
      const next: TrainState = { ...baseState, activeSlots: slots, unknownOutcomesCount: baseState.unknownOutcomesCount + 1 };
      return {
        state: appendAuditEntry(next, event.atMs, event.eventId, 'merge_outcome_unknown', `op=${event.opId} lock_retained=true`, pending.pr, 'TRAIN_MERGE_OUTCOME_UNKNOWN'),
        errorCode: 'TRAIN_MERGE_OUTCOME_UNKNOWN',
      };
    }
    if (!event.landedCommitSha || !event.landedTreeSha) {
      return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'complete_missing_sha', 'missing_commit_or_tree', pending.pr, 'TRAIN_MERGE_OUTCOME_UNKNOWN'), errorCode: 'TRAIN_MERGE_OUTCOME_UNKNOWN' };
    }
    return finalizeMergedPendingOp(
      baseState,
      {
        atMs: event.atMs,
        eventId: event.eventId,
        landedCommitSha: event.landedCommitSha,
        landedTreeSha: event.landedTreeSha,
        observedRerootNextTreeSha: event.observedRerootNextTreeSha,
        observedRerootTreeByPr: event.observedRerootTreeByPr,
        mergedChecksMinutes: event.mergedChecksMinutes,
      },
      postAdvance,
    );
  }

  const pending = baseState.writerLock.pendingOp;
  if (!pending) return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'reconcile_noop', 'no_pending_op') };
  if (event.readback.kind === 'merged') {
    return finalizeMergedPendingOp(
      baseState,
      {
        atMs: event.atMs,
        eventId: event.eventId,
        landedCommitSha: event.readback.landedCommitSha,
        landedTreeSha: event.readback.landedTreeSha,
        observedRerootNextTreeSha: event.readback.observedRerootNextTreeSha,
      },
      postAdvance,
    );
  }
  if (event.readback.kind === 'open_base_unchanged') {
    const slots = baseState.activeSlots.map((s) =>
      s.pr === pending.pr
        ? { ...s, status: s.speculativeOutcome === 'pass' ? ('spec_green' as const) : ('queued' as const), updatedAtMs: event.atMs }
        : s,
    );
    const next: TrainState = {
      ...baseState,
      activeSlots: slots,
      writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    };
    return { state: appendAuditEntry(next, event.atMs, event.eventId, 'reconcile_released_clean', 'pr_still_open_base_unchanged', pending.pr) };
  }
  return {
    state: appendAuditEntry(baseState, event.atMs, event.eventId, 'reconcile_still_unknown', 'lock_retained', pending.pr, 'TRAIN_MERGE_OUTCOME_UNKNOWN'),
    errorCode: 'TRAIN_MERGE_OUTCOME_UNKNOWN',
  };
}

/** Deterministic pure reducer for all speculative merge events. */
export function reduceTrainEvent(state: TrainState, event: TrainEvent): ReduceOutput {
  if (state.processedEventIds.includes(event.eventId)) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'duplicate_event_ignored', event.type) };
  }
  const baseState: TrainState = { ...state, processedEventIds: [...state.processedEventIds, event.eventId] };

  switch (event.type) {
    case 'ENQUEUE_PR':
      return handleEnqueuePr(baseState, event);
    case 'SPEC_RESULT':
      return handleSpecResult(baseState, event);
    case 'HEAD_MOVED':
    case 'BASE_MOVED_EXTERNAL':
      return handleHeadOrBaseMoved(baseState, event);
    case 'PRIORITY_REORDER': {
      const rank = new Map<number, number>();
      event.orderedWaitingPrs.forEach((p, i) => rank.set(p, i));
      const reordered = [...baseState.waitingQueue].sort(
        (a, b) => (rank.get(a.pr) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.pr) ?? Number.MAX_SAFE_INTEGER),
      );
      return { state: appendAuditEntry({ ...baseState, waitingQueue: reordered }, event.atMs, event.eventId, 'priority_reordered', event.orderedWaitingPrs.join(',')) };
    }
    case 'START_LANDING_CAS':
      return handleStartLandingCas(baseState, event);
    case 'COMPLETE_LANDING_CAS':
    case 'RECONCILE_PENDING_LAND':
      return handleCompleteOrReconcile(baseState, event);
    case 'IDENTITY_STATUS': {
      const isFrozen = baseState.writerLock.phase === 'freeze' || baseState.fallbackMode === 'frozen';
      const preservedFallback =
        isFrozen
          ? 'frozen'
          : event.uncertain || baseState.halted || !baseState.config.trainEnabled
            ? 'serial'
            : 'train';
      const next: TrainState = {
        ...baseState,
        identityUncertain: event.uncertain,
        effectiveDepth: event.uncertain || baseState.halted || isFrozen ? 1 : baseState.effectiveDepth,
        fallbackMode: preservedFallback,
      };
      return {
        state: appendAuditEntry(next, event.atMs, event.eventId, event.uncertain ? 'identity_uncertain' : 'identity_restored', event.reason ?? 'status_update', undefined, event.uncertain ? 'TRAIN_IDENTITY_UNCERTAIN' : undefined),
        ...(event.uncertain ? { errorCode: 'TRAIN_IDENTITY_UNCERTAIN' as const } : {}),
      };
    }
    case 'KILL_SWITCH': {
      const nextConfig: TrainConfig = { ...baseState.config, trainEnabled: event.enabled };
      const isFrozen = baseState.writerLock.phase === 'freeze' || baseState.fallbackMode === 'frozen';
      const isBlocked = isFrozen || baseState.halted || baseState.identityUncertain;
      const kept = event.enabled ? baseState.activeSlots : baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s));
      const dropped = event.enabled ? [] : baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s));
      let next: TrainState = {
        ...baseState,
        config: nextConfig,
        effectiveDepth: event.enabled && !isBlocked ? baseState.config.configuredMaxDepth : 1,
        fallbackMode: isFrozen ? 'frozen' : event.enabled && !isBlocked ? 'train' : 'serial',
        activeSlots: kept,
        cancellations: dropped.length > 0 ? cancelActiveSlots(baseState, dropped, 'kill_switch_off', event.atMs) : baseState.cancellations,
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      return { state: appendAuditEntry(next, event.atMs, event.eventId, 'kill_switch', `enabled=${event.enabled}`) };
    }
    case 'ATTRIBUTABLE_REVERT': {
      const kept = baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s));
      const dropped = baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s));
      let next: TrainState = {
        ...baseState,
        halted: true,
        fallbackMode: baseState.writerLock.phase === 'freeze' ? 'frozen' : 'serial',
        effectiveDepth: 1,
        activeSlots: kept,
        cancellations: cancelActiveSlots(baseState, dropped, 'attributable_revert_halt', event.atMs),
        rollbackTriggersFired: addRollbackTrigger(baseState, 'ATTRIBUTABLE_REVERT'),
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      return { state: appendAuditEntry(next, event.atMs, event.eventId, 'attributable_revert_halt', event.reason, event.pr) };
    }
  }
}
