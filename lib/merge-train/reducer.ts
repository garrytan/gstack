/**
 * Pure deterministic finite state machine for speculative merge planning.
 */
import {
  addRollbackTrigger, appendAuditEntry, cancelActiveSlots, clearFreezeRecord, finalizeMergedPendingOp,
  handleStartLandingCas, isFreezeRecordActive, isTrainFrozen, pushRollingRecord, requeueDisplacedSlots,
  safeMinutes, stripCandidateTree, validateFreezeRecord, type CasReduceResult,
} from './cas';
import { evaluateAdmission, isReleasePr, resolveMergeMethod } from './checks';
import { computeExpectedLandedTreeSha, computeRequiredChecksDigest, deterministicDigest } from './crypto';
import { evaluateDepthController } from './metrics';
import {
  DEFAULT_REPO_POLICY, defaultTrainConfig,
  type AncestorBinding, type PullRequestCandidate, type RepoPolicy, type RollingSlotRecord,
  type TrainConfig, type TrainErrorCode, type TrainEvent, type TrainSlot, type TrainState,
} from './types';

export { clearFreezeRecord, isFreezeRecordActive, isTrainFrozen, validateFreezeRecord };
export type ReduceOutput = CasReduceResult;

export function createInitialTrainState(params: {
  readonly repo?: string; readonly targetBranch?: string; readonly currentBaseSha: string;
  readonly currentBaseTreeSha: string; readonly currentWorkflowEnvDigest: string;
  readonly config?: Partial<TrainConfig>; readonly policy?: Partial<RepoPolicy>;
}): TrainState {
  const policy: RepoPolicy = Object.freeze({
    ...DEFAULT_REPO_POLICY, ...(params.policy ?? {}),
    ...(params.repo ? { repo: params.repo } : {}), ...(params.targetBranch ? { targetBranch: params.targetBranch } : {}),
  });
  const config = defaultTrainConfig(params.config);
  return {
    repo: policy.repo, targetBranch: policy.targetBranch,
    currentBaseSha: params.currentBaseSha, currentBaseTreeSha: params.currentBaseTreeSha,
    currentWorkflowEnvDigest: params.currentWorkflowEnvDigest, config, policy,
    effectiveDepth: config.trainEnabled ? config.configuredMaxDepth : 1,
    activeSlots: [], waitingQueue: [], heldDependencies: [], serialFallbackQueue: [], evictionBans: [],
    activeReleaseBarrierPr: null, releaseSnapshots: [],
    writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    freezeRecord: null, identityUncertain: false, halted: false, fallbackMode: config.trainEnabled ? 'train' : 'serial',
    rollbackTriggersFired: [], processedEventIds: [], emittedWakeIds: [], dependencyWakes: [], cancellations: [],
    rollingWindow: [], consecutiveChurnInvalidations: 0, consecutiveCleanLandings: 0, sustainedComputeBreachSlots: 0,
    lifetimeLandedCount: 0, lifetimeLandedCiMinutes: 0, lifetimeWastedSpecCiMinutes: 0,
    unknownOutcomesCount: 0, landedTreeMismatchCount: 0, unsafeDivergenceCount: 0, landedPrs: [], seq: 0, auditLog: [],
  };
}

function buildSlot(state: TrainState, candidate: PullRequestCandidate, slotIndex: 0 | 1 | 2, ancestors: readonly AncestorBinding[], atMs: number): TrainSlot {
  const rel = isReleasePr(candidate, state.policy);
  const mergeMethod = resolveMergeMethod(candidate, state.policy);
  const expectedLandedTreeSha = (ancestors.length === 0 ? candidate.observedExpectedLandedTreeSha : undefined)
    ?? computeExpectedLandedTreeSha(state.currentBaseTreeSha, ancestors, candidate.headSha, mergeMethod);
  const tierBReq = rel ? (state.policy.releaseTierBRequiredChecks ?? state.policy.tierBRequiredChecks) : state.policy.tierBRequiredChecks;
  const requiredChecksDigest = computeRequiredChecksDigest(
    state.policy.requiredChecks, state.policy.requiredIntegrationId, candidate.requiredChecks, tierBReq, candidate.tierBChecks,
  );
  return {
    slotIndex, pr: candidate.pr, headSha: candidate.headSha, priority: candidate.priority, isRelease: rel, mergeMethod,
    touchedFiles: [...candidate.touchedFiles], candidate: ancestors.length === 0 ? candidate : stripCandidateTree(candidate), status: 'validating',
    binding: { baseSha: state.currentBaseSha, orderedAncestors: ancestors, prHeadSha: candidate.headSha, expectedLandedTreeSha, mergeMethod, workflowEnvDigest: state.currentWorkflowEnvDigest, requiredChecksDigest },
    workerPidGroupId: `pgid-${deterministicDigest(`${state.currentBaseSha}:${candidate.pr}:${candidate.headSha}:${slotIndex}:${atMs}`).slice(0, 10)}`,
    mergedChecksMinutes: 0, startedAtMs: atMs, updatedAtMs: atMs,
  };
}

const activeSlotFiles = (slots: readonly TrainSlot[]): string[] => [...new Set(slots.flatMap((s) => s.touchedFiles))];

const syncReleaseBarrier = (state: TrainState): number | null => {
  if (state.activeReleaseBarrierPr === null) return null;
  const alive = state.activeSlots.some((s) => s.pr === state.activeReleaseBarrierPr) || state.writerLock.pendingOp?.pr === state.activeReleaseBarrierPr;
  return alive ? state.activeReleaseBarrierPr : null;
};

const isProtectedPendingSlot = (state: TrainState, slot: TrainSlot): boolean =>
  state.writerLock.pendingOp?.pr === slot.pr || slot.status === 'landing_cas' || slot.status === 'reconcile_required';

function insertByPriority(queue: readonly PullRequestCandidate[], candidate: PullRequestCandidate): readonly PullRequestCandidate[] {
  if (candidate.priority !== 'hotfix') return [...queue, candidate];
  const idx = queue.findIndex((q) => q.priority !== 'hotfix');
  return idx === -1 ? [...queue, candidate] : [...queue.slice(0, idx), candidate, ...queue.slice(idx)];
}

function applyDepthPolicy(state: TrainState, atMs: number, eventId: string): TrainState {
  const evalRes = evaluateDepthController(state);
  let next: TrainState = state;
  if (evalRes.shouldHaltSustained) {
    const kept = next.activeSlots.filter((s) => isProtectedPendingSlot(next, s));
    const dropped = next.activeSlots.filter((s) => !isProtectedPendingSlot(next, s));
    next = {
      ...next, halted: true, fallbackMode: isTrainFrozen(next) ? 'frozen' : 'serial', effectiveDepth: 1,
      activeSlots: kept, waitingQueue: requeueDisplacedSlots(dropped, next.waitingQueue),
      cancellations: cancelActiveSlots(next, dropped, 'sustained_compute_halt', atMs),
      rollbackTriggersFired: addRollbackTrigger(next, 'WASTED_COMPUTE_SUSTAINED'),
    };
    next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
    return appendAuditEntry(next, atMs, eventId, 'sustained_compute_halt', `wasted_ratio=${evalRes.metrics.wastedComputeRatio ?? 'cold_start'} breached for ${next.sustainedComputeBreachSlots} slots`, undefined, 'TRAIN_COMPUTE_CAP_EXCEEDED');
  }
  if (evalRes.nextDepth !== next.effectiveDepth) {
    const recovered = evalRes.nextDepth > state.effectiveDepth;
    if (!recovered && next.activeSlots.length > evalRes.nextDepth) {
      const kept = next.activeSlots.filter((s, i) => i < evalRes.nextDepth || isProtectedPendingSlot(next, s));
      const trimmed = next.activeSlots.filter((s) => !kept.includes(s));
      next = {
        ...next, activeSlots: kept, waitingQueue: requeueDisplacedSlots(trimmed, next.waitingQueue),
        cancellations: cancelActiveSlots(next, trimmed, `depth_throttled_${evalRes.nextDepth}`, atMs),
      };
    }
    next = {
      ...next, effectiveDepth: evalRes.nextDepth,
      consecutiveCleanLandings: recovered ? 0 : next.consecutiveCleanLandings,
      consecutiveChurnInvalidations: recovered ? next.consecutiveChurnInvalidations : 0,
    };
    next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
    return appendAuditEntry(next, atMs, eventId, recovered ? 'depth_restored' : 'depth_throttled', `${state.effectiveDepth}->${evalRes.nextDepth} (${evalRes.reason ?? 'policy'})`);
  }
  return next;
}

function fillAvailableSlots(state: TrainState, atMs: number, eventId: string): TrainState {
  if (state.halted || state.identityUncertain || isTrainFrozen(state) || state.writerLock.held || state.writerLock.pendingOp !== null || !state.config.trainEnabled) {
    return state;
  }
  if (state.activeReleaseBarrierPr !== null && state.activeSlots.length > 0) return state;

  const waitingReleaseIdx = state.waitingQueue.findIndex(
    (c) => isReleasePr(c, state.policy) && (c.dependsOnPr === undefined || state.landedPrs.includes(c.dependsOnPr)),
  );
  if (waitingReleaseIdx !== -1 && state.activeSlots.length > 0) return state;

  const orderedQueue =
    waitingReleaseIdx > 0 && state.activeSlots.length === 0
      ? [state.waitingQueue[waitingReleaseIdx], ...state.waitingQueue.slice(0, waitingReleaseIdx), ...state.waitingQueue.slice(waitingReleaseIdx + 1)]
      : state.waitingQueue;

  const slots = [...state.activeSlots];
  const remainingWaiting: PullRequestCandidate[] = [];
  const nextSerial = [...state.serialFallbackQueue];
  const nextHeld = [...state.heldDependencies];
  let barrierPr = state.activeReleaseBarrierPr;
  let next = state;
  const activeFiles = new Set<string>(activeSlotFiles(slots));

  for (const cand of orderedQueue) {
    if (cand.dependsOnPr !== undefined && !next.landedPrs.includes(cand.dependsOnPr)) {
      if (!nextHeld.some((h) => h.pr === cand.pr)) nextHeld.push(cand);
      continue;
    }
    const maxSlots = barrierPr !== null ? 1 : next.effectiveDepth;
    if (slots.length >= maxSlots) { remainingWaiting.push(cand); continue; }
    const rel = isReleasePr(cand, next.policy);
    if (rel && slots.length > 0) { remainingWaiting.push(cand); continue; }
    const adm = evaluateAdmission(cand, next, [...activeFiles]);
    if (!adm.admitted) {
      if (adm.mode === 'serial_fallback' && !nextSerial.some((x) => x.pr === cand.pr && x.headSha === cand.headSha)) {
        nextSerial.push({ pr: cand.pr, headSha: cand.headSha, reason: adm.reason ?? 'serial_fallback' });
      }
      next = appendAuditEntry(next, atMs, eventId, 'admission_refused', adm.reason ?? 'refused', cand.pr, adm.code);
      continue;
    }
    const ancestors: AncestorBinding[] = slots.map((s) => ({ pr: s.pr, headSha: s.headSha, expectedLandedTreeSha: s.binding.expectedLandedTreeSha, mergeMethod: s.mergeMethod }));
    const slot = buildSlot(next, cand, slots.length as 0 | 1 | 2, ancestors, atMs);
    slots.push(slot);
    for (const f of cand.touchedFiles) activeFiles.add(f);
    if (rel) barrierPr = cand.pr;
    next = appendAuditEntry(next, atMs, eventId, 'slot_admitted', `slot=${slot.slotIndex} method=${slot.mergeMethod}`, cand.pr);
  }
  return { ...next, activeSlots: slots, waitingQueue: remainingWaiting, heldDependencies: nextHeld, serialFallbackQueue: nextSerial, activeReleaseBarrierPr: barrierPr };
}

function handleEnqueuePr(state: TrainState, event: Extract<TrainEvent, { type: 'ENQUEUE_PR' }>): ReduceOutput {
  const { candidate, atMs, eventId } = event;
  if (state.landedPrs.includes(candidate.pr)) return { state: appendAuditEntry(state, atMs, eventId, 'enqueue_already_landed_ignored', 'already_landed', candidate.pr) };
  if (state.activeSlots.some((s) => s.pr === candidate.pr) || state.waitingQueue.some((w) => w.pr === candidate.pr) || state.heldDependencies.some((h) => h.pr === candidate.pr)) {
    return { state: appendAuditEntry(state, atMs, eventId, 'enqueue_duplicate_ignored', 'already_present', candidate.pr) };
  }
  const rel = isReleasePr(candidate, state.policy);
  if (candidate.dependsOnPr !== undefined && !state.landedPrs.includes(candidate.dependsOnPr)) {
    return { state: appendAuditEntry({ ...state, heldDependencies: [...state.heldDependencies, candidate] }, atMs, eventId, 'dependent_held', `depends_on=${candidate.dependsOnPr}`, candidate.pr) };
  }
  const adm = evaluateAdmission(candidate, state, activeSlotFiles(state.activeSlots));
  if (!adm.admitted) {
    const dupSerial = state.serialFallbackQueue.some((x) => x.pr === candidate.pr && x.headSha === candidate.headSha);
    const nextSerial = adm.mode === 'serial_fallback' && !dupSerial
      ? [...state.serialFallbackQueue, { pr: candidate.pr, headSha: candidate.headSha, reason: adm.reason ?? 'serial_fallback' }]
      : state.serialFallbackQueue;
    return { state: appendAuditEntry({ ...state, serialFallbackQueue: nextSerial }, atMs, eventId, 'admission_refused', adm.reason ?? 'refused', candidate.pr, adm.code), errorCode: adm.code, detail: adm.reason };
  }
  if (rel) {
    const blocked = state.writerLock.held || state.writerLock.pendingOp !== null || isTrainFrozen(state)
      || state.halted || state.identityUncertain || !state.config.trainEnabled
      || state.activeReleaseBarrierPr !== null || state.activeSlots.some((s) => isProtectedPendingSlot(state, s));
    if (blocked) {
      return { state: appendAuditEntry({ ...state, waitingQueue: insertByPriority(state.waitingQueue, candidate) }, atMs, eventId, 'release_queued_behind_active', `release_pr=${candidate.pr}`, candidate.pr) };
    }
    const displaced = state.activeSlots;
    const wasted = displaced.reduce((acc, s) => acc + safeMinutes(s.mergedChecksMinutes), 0);
    let next: TrainState = {
      ...state, activeReleaseBarrierPr: candidate.pr, activeSlots: [buildSlot(state, candidate, 0, [], atMs)],
      waitingQueue: requeueDisplacedSlots(displaced, state.waitingQueue),
      cancellations: cancelActiveSlots(state, displaced, 'release_barrier_entered', atMs),
      lifetimeWastedSpecCiMinutes: Number((state.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
      rollingWindow: wasted > 0 ? pushRollingRecord(state, { pr: displaced[0].pr, kind: 'invalidated_churn', mergedChecksMinutes: wasted, speculativeDepth: state.effectiveDepth }) : state.rollingWindow,
    };
    if (wasted > 0) {
      const m = evaluateDepthController(next).metrics;
      next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? state.sustainedComputeBreachSlots + 1 : 0 };
    }
    return { state: appendAuditEntry(next, atMs, eventId, 'release_barrier_entered', `release_pr=${candidate.pr} displaced=${displaced.length}`, candidate.pr) };
  }
  return { state: fillAvailableSlots({ ...state, waitingQueue: insertByPriority(state.waitingQueue, candidate) }, atMs, eventId) };
}

function handleSpecResult(state: TrainState, event: Extract<TrainEvent, { type: 'SPEC_RESULT' }>): ReduceOutput {
  const idx = state.activeSlots.findIndex((s) => s.pr === event.pr && s.headSha === event.headSha);
  if (idx === -1) return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_stale_ignored', 'slot_not_active', event.pr) };
  const slot = state.activeSlots[idx];
  if (slot.workerPidGroupId !== event.workerPidGroupId) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_stale_worker_ignored', `worker=${event.workerPidGroupId}!=${slot.workerPidGroupId}`, event.pr) };
  }
  if (event.expectedLandedTreeSha !== undefined && slot.binding.expectedLandedTreeSha !== event.expectedLandedTreeSha) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_stale_tree_ignored', `tree=${event.expectedLandedTreeSha}!=${slot.binding.expectedLandedTreeSha}`, event.pr) };
  }
  if (isProtectedPendingSlot(state, slot)) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'spec_result_landing_ignored', 'slot_owned_by_pending_op', event.pr) };
  }
  const runMin = safeMinutes(event.mergedChecksMinutes);
  if (event.outcome === 'pass') {
    const slots = state.activeSlots.map((s, i) => (i === idx ? { ...s, status: 'spec_green' as const, speculativeOutcome: 'pass' as const, mergedChecksMinutes: runMin, updatedAtMs: event.atMs } : s));
    return { state: appendAuditEntry({ ...state, activeSlots: slots }, event.atMs, event.eventId, 'spec_green', `ci_min=${runMin}`, event.pr) };
  }
  const prefix = state.activeSlots.slice(0, idx), suffix = state.activeSlots.slice(idx + 1);
  const downstreamMin = event.downstreamWastedMinutes !== undefined
    ? safeMinutes(event.downstreamWastedMinutes)
    : suffix.reduce((acc, s) => acc + Math.max(safeMinutes(s.mergedChecksMinutes), 1), 0);
  const totalWasted = runMin + downstreamMin;
  const kind: RollingSlotRecord['kind'] = event.outcome === 'unknown' ? 'spec_unknown' : event.outcome === 'conflict' ? 'evicted_conflict' : event.cause === 'churn' ? 'invalidated_churn' : 'evicted_failed';
  const rebuiltSuffix: TrainSlot[] = [];
  let runningAncestors: AncestorBinding[] = prefix.map((p) => ({ pr: p.pr, headSha: p.headSha, expectedLandedTreeSha: p.binding.expectedLandedTreeSha, mergeMethod: p.mergeMethod }));
  for (const s of suffix) {
    const newExpected = event.observedRebuildTreeByPr?.[s.pr]
      ?? computeExpectedLandedTreeSha(state.currentBaseTreeSha, runningAncestors, s.headSha, s.mergeMethod);
    const rebuilt: TrainSlot = {
      ...s, candidate: stripCandidateTree(s.candidate), slotIndex: (prefix.length + rebuiltSuffix.length) as 0 | 1 | 2,
      status: 'validating', speculativeOutcome: undefined, mergedChecksMinutes: 0,
      binding: { ...s.binding, orderedAncestors: [...runningAncestors], expectedLandedTreeSha: newExpected },
      workerPidGroupId: `pgid-${deterministicDigest(`rebuild:${s.pr}:${s.headSha}:${event.atMs}`).slice(0, 10)}`,
      updatedAtMs: event.atMs,
    };
    rebuiltSuffix.push(rebuilt);
    runningAncestors = [...runningAncestors, { pr: rebuilt.pr, headSha: rebuilt.headSha, expectedLandedTreeSha: newExpected, mergeMethod: rebuilt.mergeMethod }];
  }
  const requeuedWaiting = event.outcome === 'fail' && event.retryableFlake
    ? [...state.waitingQueue, stripCandidateTree(slot.candidate)]
    : state.waitingQueue;
  let next: TrainState = {
    ...state, activeSlots: [...prefix, ...rebuiltSuffix], waitingQueue: requeuedWaiting,
    cancellations: cancelActiveSlots(state, suffix, `predecessor_${event.pr}_${event.outcome}`, event.atMs),
    evictionBans: event.outcome === 'unknown' || event.retryableFlake ? state.evictionBans : [...state.evictionBans, { pr: event.pr, headSha: event.headSha, baseSha: state.currentBaseSha, reason: event.outcome }],
    serialFallbackQueue: event.outcome === 'unknown' ? [...state.serialFallbackQueue, { pr: event.pr, headSha: event.headSha, reason: 'spec_outcome_unknown' }] : state.serialFallbackQueue,
    rollingWindow: pushRollingRecord(state, { pr: event.pr, kind, mergedChecksMinutes: totalWasted, speculativeDepth: state.effectiveDepth }),
    consecutiveChurnInvalidations: kind === 'invalidated_churn' ? state.consecutiveChurnInvalidations + 1 : state.consecutiveChurnInvalidations,
    consecutiveCleanLandings: 0,
    lifetimeWastedSpecCiMinutes: Number((state.lifetimeWastedSpecCiMinutes + totalWasted).toFixed(2)),
    unknownOutcomesCount: event.outcome === 'unknown' ? state.unknownOutcomesCount + 1 : state.unknownOutcomesCount,
  };
  next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
  const m = evaluateDepthController(next).metrics;
  next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? state.sustainedComputeBreachSlots + 1 : 0 };
  const code: TrainErrorCode | undefined = event.outcome === 'unknown' ? 'TRAIN_SPEC_OUTCOME_UNKNOWN' : undefined;
  next = appendAuditEntry(next, event.atMs, event.eventId, `spec_${event.outcome}`, `prefix_kept=${prefix.length} suffix_rebuilt=${rebuiltSuffix.length}`, event.pr, code);
  return { state: fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId), errorCode: code };
}

function handleHeadOrBaseMoved(baseState: TrainState, event: Extract<TrainEvent, { type: 'HEAD_MOVED' | 'BASE_MOVED_EXTERNAL' }>): ReduceOutput {
  if (event.type === 'HEAD_MOVED') {
    const waitingQueue = baseState.waitingQueue.filter((w) => w.pr !== event.pr);
    const heldDependencies = baseState.heldDependencies.filter((h) => h.pr !== event.pr);
    const idx = baseState.activeSlots.findIndex((s) => s.pr === event.pr);
    if (idx === -1) return { state: appendAuditEntry({ ...baseState, waitingQueue, heldDependencies }, event.atMs, event.eventId, 'head_moved_non_active', event.newHeadSha, event.pr) };
    if (isProtectedPendingSlot(baseState, baseState.activeSlots[idx])) {
      const protectedSlot = baseState.activeSlots[idx];
      const suffix = baseState.activeSlots.filter((s) => s !== protectedSlot && !isProtectedPendingSlot(baseState, s));
      const kept = baseState.activeSlots.filter((s) => !suffix.includes(s));
      const wasted = suffix.reduce((a, s) => a + safeMinutes(s.mergedChecksMinutes), 0);
      const pendingOp = baseState.writerLock.pendingOp?.pr === event.pr
        ? { ...baseState.writerLock.pendingOp, pendingHeadMovedSha: event.newHeadSha }
        : baseState.writerLock.pendingOp;
      const next: TrainState = {
        ...baseState, activeSlots: kept, waitingQueue: requeueDisplacedSlots(suffix, waitingQueue), heldDependencies,
        cancellations: cancelActiveSlots(baseState, suffix, 'head_moved_pending_suffix', event.atMs),
        writerLock: { ...baseState.writerLock, pendingOp },
        lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
      };
      return { state: appendAuditEntry(next, event.atMs, event.eventId, 'head_moved_landing_protected', event.newHeadSha, event.pr) };
    }
    const prefix = baseState.activeSlots.slice(0, idx), affected = baseState.activeSlots.slice(idx), displacedSuffix = baseState.activeSlots.slice(idx + 1);
    const wasted = affected.reduce((a, s) => a + safeMinutes(s.mergedChecksMinutes), 0);
    let next: TrainState = {
      ...baseState, activeSlots: prefix, waitingQueue: requeueDisplacedSlots(displacedSuffix, waitingQueue), heldDependencies,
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
  const wasted = droppableSlots.reduce((a, s) => a + safeMinutes(s.mergedChecksMinutes), 0);
  let next: TrainState = {
    ...baseState, currentBaseSha: event.newBaseSha, currentBaseTreeSha: event.newBaseTreeSha,
    currentWorkflowEnvDigest: event.newWorkflowEnvDigest ?? baseState.currentWorkflowEnvDigest,
    activeSlots: protectedSlots, waitingQueue: requeueDisplacedSlots(droppableSlots, baseState.waitingQueue, true),
    cancellations: cancelActiveSlots(baseState, droppableSlots, 'base_moved_external', event.atMs),
    consecutiveChurnInvalidations: droppableSlots.length > 0 ? baseState.consecutiveChurnInvalidations + 1 : baseState.consecutiveChurnInvalidations,
    consecutiveCleanLandings: 0,
    rollingWindow: droppableSlots.length > 0 ? pushRollingRecord(baseState, { pr: droppableSlots[0].pr, kind: 'invalidated_churn', mergedChecksMinutes: wasted, speculativeDepth: baseState.effectiveDepth }) : baseState.rollingWindow,
    lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
  };
  next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
  const m = evaluateDepthController(next).metrics;
  next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? baseState.sustainedComputeBreachSlots + 1 : 0 };
  next = appendAuditEntry(next, event.atMs, event.eventId, 'base_moved_external', event.newBaseSha);
  return { state: fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId) };
}

function handleCompleteOrReconcile(baseState: TrainState, event: Extract<TrainEvent, { type: 'COMPLETE_LANDING_CAS' | 'RECONCILE_PENDING_LAND' }>): ReduceOutput {
  const postAdvance = (s: TrainState, atMs: number, eventId: string) => fillAvailableSlots(applyDepthPolicy(s, atMs, eventId), atMs, eventId);
  const pending = baseState.writerLock.pendingOp;

  if (event.type === 'COMPLETE_LANDING_CAS') {
    if (!pending || pending.opId !== event.opId) {
      return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'complete_op_id_mismatch_ignored', `event_op=${event.opId} active_op=${pending?.opId ?? 'none'}`) };
    }
    const missingSha = event.status === 'merged' && (!event.landedCommitSha || !event.landedTreeSha);
    if (event.status === 'outcome_unknown' || missingSha) {
      const slots = baseState.activeSlots.map((s) => (s.pr === pending.pr ? { ...s, status: 'reconcile_required' as const, updatedAtMs: event.atMs } : s));
      const next: TrainState = { ...baseState, activeSlots: slots, unknownOutcomesCount: baseState.unknownOutcomesCount + 1 };
      return {
        state: appendAuditEntry(next, event.atMs, event.eventId, missingSha ? 'complete_missing_sha' : 'merge_outcome_unknown', missingSha ? 'missing_commit_or_tree' : `op=${event.opId} lock_retained=true`, pending.pr, 'TRAIN_MERGE_OUTCOME_UNKNOWN'),
        errorCode: 'TRAIN_MERGE_OUTCOME_UNKNOWN',
      };
    }
    return finalizeMergedPendingOp(baseState, {
      atMs: event.atMs, eventId: event.eventId, landedCommitSha: event.landedCommitSha!, landedTreeSha: event.landedTreeSha!,
      observedRerootNextTreeSha: event.observedRerootNextTreeSha, observedRerootTreeByPr: event.observedRerootTreeByPr, mergedChecksMinutes: event.mergedChecksMinutes,
    }, postAdvance);
  }

  if (!pending) return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'reconcile_noop', 'no_pending_op') };
  if (event.readback.kind === 'merged') {
    return finalizeMergedPendingOp(baseState, {
      atMs: event.atMs, eventId: event.eventId, landedCommitSha: event.readback.landedCommitSha,
      landedTreeSha: event.readback.landedTreeSha, observedRerootNextTreeSha: event.readback.observedRerootNextTreeSha,
    }, postAdvance);
  }
  if (event.readback.kind === 'open_base_unchanged') {
    const preservedFreeze = isTrainFrozen(baseState);
    const nextLock = preservedFreeze ? { ...baseState.writerLock, pendingOp: null } : { held: false, ownerLaneId: null, phase: 'between' as const, pendingOp: null, expiresAt: null };
    if (pending.pendingHeadMovedSha) {
      const evictedHead = baseState.activeSlots.filter((s) => s.pr === pending.pr);
      const displacedSuffix = baseState.activeSlots.filter((s) => s.pr !== pending.pr);
      const wasted = baseState.activeSlots.reduce((a, s) => a + safeMinutes(s.mergedChecksMinutes), 0);
      let next: TrainState = {
        ...baseState, activeSlots: [], waitingQueue: requeueDisplacedSlots(displacedSuffix, baseState.waitingQueue),
        cancellations: cancelActiveSlots(baseState, [...evictedHead, ...displacedSuffix], 'reconcile_head_moved', event.atMs),
        writerLock: nextLock,
        rollingWindow: wasted > 0 ? pushRollingRecord(baseState, { pr: pending.pr, kind: 'invalidated_author', mergedChecksMinutes: wasted, speculativeDepth: baseState.effectiveDepth }) : baseState.rollingWindow,
        lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      if (wasted > 0) {
        const m = evaluateDepthController(next).metrics;
        next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? baseState.sustainedComputeBreachSlots + 1 : 0 };
      }
      next = appendAuditEntry(next, event.atMs, event.eventId, 'reconcile_evicted_moved_head', `new_head=${pending.pendingHeadMovedSha}`, pending.pr);
      return { state: postAdvance(next, event.atMs, event.eventId) };
    }
    if (pending.baseSha !== baseState.currentBaseSha) {
      const staleSlots = baseState.activeSlots.filter((s) => s.binding.baseSha !== baseState.currentBaseSha);
      const freshSlots = baseState.activeSlots.filter((s) => s.binding.baseSha === baseState.currentBaseSha);
      const wasted = staleSlots.reduce((a, s) => a + safeMinutes(s.mergedChecksMinutes), 0);
      let next: TrainState = {
        ...baseState, activeSlots: freshSlots, waitingQueue: requeueDisplacedSlots(staleSlots, baseState.waitingQueue, true),
        cancellations: cancelActiveSlots(baseState, staleSlots, 'reconcile_stale_base', event.atMs), writerLock: nextLock,
        rollingWindow: wasted > 0 ? pushRollingRecord(baseState, { pr: staleSlots[0].pr, kind: 'invalidated_churn', mergedChecksMinutes: wasted, speculativeDepth: baseState.effectiveDepth }) : baseState.rollingWindow,
        lifetimeWastedSpecCiMinutes: Number((baseState.lifetimeWastedSpecCiMinutes + wasted).toFixed(2)),
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      if (wasted > 0) {
        const m = evaluateDepthController(next).metrics;
        next = { ...next, sustainedComputeBreachSlots: m.effectiveCapBreached ? baseState.sustainedComputeBreachSlots + 1 : 0 };
      }
      next = appendAuditEntry(next, event.atMs, event.eventId, 'reconcile_released_stale_base', `pending_base=${pending.baseSha} current_base=${baseState.currentBaseSha}`, pending.pr);
      return { state: postAdvance(next, event.atMs, event.eventId) };
    }
    const slots = baseState.activeSlots.map((s) => (s.pr === pending.pr ? { ...s, status: s.speculativeOutcome === 'pass' ? ('spec_green' as const) : ('validating' as const), updatedAtMs: event.atMs } : s));
    const next = appendAuditEntry({ ...baseState, activeSlots: slots, writerLock: nextLock }, event.atMs, event.eventId, 'reconcile_released_clean', 'pr_still_open_base_unchanged', pending.pr);
    return { state: postAdvance(next, event.atMs, event.eventId) };
  }
  return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'reconcile_still_unknown', 'lock_retained', pending.pr, 'TRAIN_MERGE_OUTCOME_UNKNOWN'), errorCode: 'TRAIN_MERGE_OUTCOME_UNKNOWN' };
}

/** Deterministic pure reducer for all speculative merge events. */
export function reduceTrainEvent(state: TrainState, event: TrainEvent): ReduceOutput {
  if (state.processedEventIds.includes(event.eventId)) {
    return { state: appendAuditEntry(state, event.atMs, event.eventId, 'duplicate_event_ignored', event.type) };
  }
  const baseState: TrainState = { ...state, processedEventIds: [...state.processedEventIds, event.eventId] };

  switch (event.type) {
    case 'ENQUEUE_PR': return handleEnqueuePr(baseState, event);
    case 'SPEC_RESULT': return handleSpecResult(baseState, event);
    case 'HEAD_MOVED':
    case 'BASE_MOVED_EXTERNAL': return handleHeadOrBaseMoved(baseState, event);
    case 'PRIORITY_REORDER': {
      const rank = new Map<number, number>(event.orderedWaitingPrs.map((p, i) => [p, i]));
      const reordered = [...baseState.waitingQueue].sort((a, b) => (rank.get(a.pr) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.pr) ?? Number.MAX_SAFE_INTEGER));
      return { state: appendAuditEntry({ ...baseState, waitingQueue: reordered }, event.atMs, event.eventId, 'priority_reordered', event.orderedWaitingPrs.join(',')) };
    }
    case 'START_LANDING_CAS': return handleStartLandingCas(baseState, event);
    case 'COMPLETE_LANDING_CAS':
    case 'RECONCILE_PENDING_LAND': return handleCompleteOrReconcile(baseState, event);
    case 'IDENTITY_STATUS': {
      const frozen = isTrainFrozen(baseState);
      const kept = event.uncertain ? baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s)) : baseState.activeSlots;
      const dropped = event.uncertain ? baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s)) : [];
      let next: TrainState = {
        ...baseState, identityUncertain: event.uncertain,
        activeSlots: kept, waitingQueue: requeueDisplacedSlots(dropped, baseState.waitingQueue),
        cancellations: dropped.length > 0 ? cancelActiveSlots(baseState, dropped, 'identity_uncertain', event.atMs) : baseState.cancellations,
        effectiveDepth: event.uncertain || baseState.halted || frozen ? 1 : baseState.effectiveDepth,
        fallbackMode: frozen ? 'frozen' : event.uncertain || baseState.halted || !baseState.config.trainEnabled ? 'serial' : 'train',
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      next = appendAuditEntry(next, event.atMs, event.eventId, event.uncertain ? 'identity_uncertain' : 'identity_restored', event.reason ?? 'status_update', undefined, event.uncertain ? 'TRAIN_IDENTITY_UNCERTAIN' : undefined);
      if (!event.uncertain && !frozen && !baseState.halted && baseState.config.trainEnabled) {
        next = fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId);
      }
      return { state: next, ...(event.uncertain ? { errorCode: 'TRAIN_IDENTITY_UNCERTAIN' as const } : {}) };
    }
    case 'KILL_SWITCH': {
      const nextConfig: TrainConfig = { ...baseState.config, trainEnabled: event.enabled };
      const frozen = isTrainFrozen(baseState);
      const isBlocked = frozen || baseState.halted || baseState.identityUncertain;
      const kept = event.enabled ? baseState.activeSlots : baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s));
      const dropped = event.enabled ? [] : baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s));
      let next: TrainState = {
        ...baseState, config: nextConfig, effectiveDepth: event.enabled && !isBlocked ? nextConfig.configuredMaxDepth : 1,
        fallbackMode: frozen ? 'frozen' : event.enabled && !isBlocked ? 'train' : 'serial',
        activeSlots: kept, waitingQueue: requeueDisplacedSlots(dropped, baseState.waitingQueue),
        cancellations: dropped.length > 0 ? cancelActiveSlots(baseState, dropped, 'kill_switch_off', event.atMs) : baseState.cancellations,
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      next = appendAuditEntry(next, event.atMs, event.eventId, 'kill_switch', `enabled=${event.enabled}`);
      if (event.enabled && !isBlocked) next = fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId);
      return { state: next };
    }
    case 'ATTRIBUTABLE_REVERT': {
      const kept = baseState.activeSlots.filter((s) => isProtectedPendingSlot(baseState, s));
      const dropped = baseState.activeSlots.filter((s) => !isProtectedPendingSlot(baseState, s));
      let next: TrainState = {
        ...baseState, halted: true, fallbackMode: isTrainFrozen(baseState) ? 'frozen' : 'serial', effectiveDepth: 1,
        activeSlots: kept, waitingQueue: requeueDisplacedSlots(dropped, baseState.waitingQueue),
        cancellations: cancelActiveSlots(baseState, dropped, 'attributable_revert_halt', event.atMs),
        rollbackTriggersFired: addRollbackTrigger(baseState, 'ATTRIBUTABLE_REVERT'),
      };
      next = { ...next, activeReleaseBarrierPr: syncReleaseBarrier(next) };
      return { state: appendAuditEntry(next, event.atMs, event.eventId, 'attributable_revert_halt', event.reason, event.pr) };
    }
    case 'CLEAR_HALT': {
      if (isTrainFrozen(baseState)) {
        return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'clear_halt_refused_frozen', event.reason, undefined, 'TRAIN_LOCK_FROZEN'), errorCode: 'TRAIN_LOCK_FROZEN' };
      }
      if (!baseState.halted) return { state: appendAuditEntry(baseState, event.atMs, event.eventId, 'clear_halt_noop', 'not_halted') };
      let next: TrainState = {
        ...baseState, halted: false, effectiveDepth: 1, sustainedComputeBreachSlots: 0,
        fallbackMode: baseState.identityUncertain || !baseState.config.trainEnabled ? 'serial' : 'train',
        rollbackTriggersFired: baseState.rollbackTriggersFired.filter((t) => t !== 'ATTRIBUTABLE_REVERT' && t !== 'WASTED_COMPUTE_SUSTAINED'),
      };
      next = appendAuditEntry(next, event.atMs, event.eventId, 'halt_cleared', event.reason);
      if (!next.identityUncertain && next.config.trainEnabled) {
        next = fillAvailableSlots(applyDepthPolicy(next, event.atMs, event.eventId), event.atMs, event.eventId);
      }
      return { state: next };
    }
  }
}
