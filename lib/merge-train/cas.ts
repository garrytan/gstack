/**
 * Single-writer CAS landing transitions, post-merge landed-tree verification,
 * FreezeRecord-compatible spec-train freeze validation/creation/clearance,
 * and slot re-rooting.
 */
import {
  hasNoMergeOrBinaryOverlap, isCanonicalRepoPath, isReleasePr, resolveMergeMethod, verifySixTupleBinding,
} from './checks';
import { computeExpectedLandedTreeSha, computeSha256Hex, deterministicDigest, verifyRerootTree } from './crypto';
import { computeRollingMetrics } from './metrics';
import type {
  AncestorBinding, AuditLogEntry, AutoRollbackTrigger, CancellationReceipt, DependencyWakeEvent,
  PullRequestCandidate, RollingSlotRecord, SpecTrainFreezeRecord, TrainErrorCode, TrainEvent, TrainSlot, TrainState,
} from './types';

export interface CasReduceResult {
  readonly state: TrainState;
  readonly errorCode?: TrainErrorCode;
  readonly detail?: string;
}

const VALID_SHA40_RE = /^[0-9a-f]{40}$/i;
const ZERO_SHA40_RE = /^0{40}$/;

export const safeMinutes = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

export function stripCandidateTree(c: PullRequestCandidate): PullRequestCandidate {
  if (c.observedExpectedLandedTreeSha === undefined) return c;
  const { observedExpectedLandedTreeSha: _stale, ...clean } = c;
  return clean;
}

export function requeueDisplacedSlots(
  displaced: readonly TrainSlot[],
  waitingQueue: readonly PullRequestCandidate[],
  stripExistingWaiting = false,
): readonly PullRequestCandidate[] {
  const seen = new Set<number>();
  const out: PullRequestCandidate[] = [];
  for (const s of displaced) {
    if (!seen.has(s.candidate.pr)) { seen.add(s.candidate.pr); out.push(stripCandidateTree(s.candidate)); }
  }
  for (const w of waitingQueue) {
    if (!seen.has(w.pr)) { seen.add(w.pr); out.push(stripExistingWaiting ? stripCandidateTree(w) : w); }
  }
  return out;
}

export function appendAuditEntry(
  state: TrainState, atMs: number, eventId: string, action: string, detail: string, pr?: number, code?: TrainErrorCode,
): TrainState {
  const nextSeq = state.seq + 1;
  const entry: AuditLogEntry = { seq: nextSeq, atMs, eventId, action, pr, code, detail };
  return { ...state, seq: nextSeq, auditLog: [...state.auditLog, entry] };
}

export function addRollbackTrigger(state: TrainState, trigger: AutoRollbackTrigger): readonly AutoRollbackTrigger[] {
  return state.rollbackTriggersFired.includes(trigger) ? state.rollbackTriggersFired : [...state.rollbackTriggersFired, trigger];
}

export function cancelActiveSlots(state: TrainState, slots: readonly TrainSlot[], reason: string, atMs: number): readonly CancellationReceipt[] {
  return [...state.cancellations, ...slots.map((s) => ({ workerPidGroupId: s.workerPidGroupId, pr: s.pr, headSha: s.headSha, reason, atMs }))];
}

export function pushRollingRecord(state: TrainState, rec: Omit<RollingSlotRecord, 'seq'>): readonly RollingSlotRecord[] {
  return [...state.rollingWindow, { seq: state.seq + 1, ...rec, mergedChecksMinutes: safeMinutes(rec.mergedChecksMinutes) }]
    .slice(-Math.max(state.config.rollingWindowSize * 2, 20));
}

/** Computes the 16-hex SHA-256 repository identity key matching ship-queue FreezeRecord. */
export function computeRepoIdentityKey(repo: string): string {
  return computeSha256Hex(`https://github.com/${repo.trim().toLowerCase().replace(/^\/+|\/+$/g, '')}`).slice(0, 16);
}

/** Strict fail-closed validator for a SpecTrainFreezeRecord schema. */
export function validateFreezeRecord(
  raw: unknown,
): { readonly ok: true; readonly active: boolean; readonly record: SpecTrainFreezeRecord } | { readonly ok: false; readonly cause: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, cause: 'freeze_record must be an object' };
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || r.kind !== 'freeze' || r.train !== 'spec-train') return { ok: false, cause: 'freeze_record header (schema/kind/train) invalid' };
  if (typeof r.note_key !== 'string' || !r.note_key.trim() || typeof r.repo_key !== 'string' || !r.repo_key.trim()) {
    return { ok: false, cause: 'freeze_record note_key/repo_key missing' };
  }
  if (typeof r.reason !== 'string' || !r.reason.trim()) return { ok: false, cause: 'freeze_record reason missing' };
  const main = r.main as Record<string, unknown> | undefined;
  if (!main || typeof main !== 'object' || typeof main.sha !== 'string' || !VALID_SHA40_RE.test(main.sha)) {
    return { ok: false, cause: 'freeze_record main.sha invalid' };
  }
  if (!('cleared_at' in r)) return { ok: false, cause: 'freeze_record cleared_at missing (fail closed)' };
  if (r.cleared_at === null) return { ok: true, active: true, record: raw as SpecTrainFreezeRecord };
  if (typeof r.cleared_at !== 'string' || !r.cleared_at.trim() || Number.isNaN(Date.parse(r.cleared_at))) {
    return { ok: false, cause: 'freeze_record cleared_at must be null or a valid ISO timestamp string' };
  }
  if (typeof r.cleared_by !== 'string' || !r.cleared_by.trim()) return { ok: false, cause: 'freeze_record cleared_by required when cleared_at is set' };
  return { ok: true, active: false, record: raw as SpecTrainFreezeRecord };
}

/** Returns true whenever a freeze record is active OR malformed (fail-closed). */
export function isFreezeRecordActive(record: unknown): boolean {
  if (record === null || record === undefined) return false;
  const check = validateFreezeRecord(record);
  return !check.ok || check.active;
}

/** Unified fail-closed freeze predicate covering both lock phase and freezeRecord state. */
export const isTrainFrozen = (state: TrainState): boolean =>
  state.writerLock.phase === 'freeze' || isFreezeRecordActive(state.freezeRecord);

export function makeFreezeRecord(params: {
  readonly repo: string; readonly reason: string; readonly pr: number; readonly headSha: string;
  readonly baseSha: string; readonly expectedTreeSha: string; readonly actualTreeSha: string; readonly atMs: number;
  readonly merged?: readonly string[];
  readonly unmerged?: readonly { readonly pr: string; readonly head: string }[];
}): SpecTrainFreezeRecord {
  const repoId = computeRepoIdentityKey(params.repo);
  const noteId = `gstack-trains:freeze:${repoId}`;
  const iso = new Date(params.atMs).toISOString();
  return {
    schema: 1, kind: 'freeze', train: 'spec-train', note_key: noteId, repo_key: repoId,
    merged: params.merged ?? [],
    unmerged: params.unmerged ?? [{ pr: String(params.pr), head: params.headSha }],
    main: { sha: params.baseSha, tree: params.actualTreeSha }, backstop: null, repair: null,
    reason: params.reason, pr: params.pr, head_sha: params.headSha, expected_tree_sha: params.expectedTreeSha,
    actual_tree_sha: params.actualTreeSha, created_at: iso, updated_at: iso,
    cleared_at: null, cleared_by: null, cleared_by_repair_sha: null,
  };
}

/**
 * Clears an active spec-train freeze after a verified non-zero repair commit distinct from the frozen base.
 * Strict no-op when unfrozen; preserves in-flight pendingOp lock and unrelated revert/compute halts.
 */
export function clearFreezeRecord(state: TrainState, repairSha: string, atMs: number, eventId = `clear-freeze-${atMs}`): TrainState {
  const cleanSha = repairSha.trim().toLowerCase();
  if (!VALID_SHA40_RE.test(cleanSha) || ZERO_SHA40_RE.test(cleanSha)) return state;
  if (!isTrainFrozen(state)) return state;
  const frozenMainSha = typeof state.freezeRecord?.main?.sha === 'string' ? state.freezeRecord.main.sha.toLowerCase() : null;
  if (frozenMainSha && cleanSha === frozenMainSha) return state;

  const iso = new Date(atMs).toISOString();
  let clearedRecord: SpecTrainFreezeRecord | null = null;
  if (state.freezeRecord) {
    const valid = validateFreezeRecord(state.freezeRecord);
    const baseRec = valid.ok
      ? valid.record
      : makeFreezeRecord({
          repo: state.repo, reason: 'replaced_malformed_freeze_record', pr: state.writerLock.pendingOp?.pr ?? 0,
          headSha: state.writerLock.pendingOp?.headSha ?? state.currentBaseSha, baseSha: state.currentBaseSha,
          expectedTreeSha: state.currentBaseTreeSha, actualTreeSha: state.currentBaseTreeSha, atMs, merged: [], unmerged: [],
        });
    clearedRecord = { ...baseRec, updated_at: iso, cleared_at: iso, cleared_by: cleanSha, cleared_by_repair_sha: cleanSha };
  }
  const pendingOp = state.writerLock.pendingOp;
  const hasNonFreezeHalt = state.rollbackTriggersFired.includes('ATTRIBUTABLE_REVERT')
    || state.rollbackTriggersFired.includes('WASTED_COMPUTE_SUSTAINED');
  const barrierStillActive = state.activeReleaseBarrierPr !== null
    && (state.activeSlots.some((s) => s.pr === state.activeReleaseBarrierPr) || pendingOp?.pr === state.activeReleaseBarrierPr);
  const next: TrainState = {
    ...state, halted: hasNonFreezeHalt, fallbackMode: 'serial', effectiveDepth: 1,
    activeReleaseBarrierPr: barrierStillActive ? state.activeReleaseBarrierPr : null,
    freezeRecord: clearedRecord,
    writerLock: pendingOp
      ? { held: true, ownerLaneId: state.writerLock.ownerLaneId ?? pendingOp.writerId, phase: 'between', pendingOp, expiresAt: null }
      : { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
  };
  return appendAuditEntry(next, atMs, eventId, 'freeze_cleared', `repair_sha=${cleanSha} halted=${hasNonFreezeHalt}`);
}

function validateLiveCandidateAdmission(pr: number, live: PullRequestCandidate, state: TrainState, liveIsRelease: boolean): string | null {
  const policy = state.policy;
  if (live.pr !== pr) return `live_candidate_pr_mismatch:${live.pr}!=${pr}`;
  if (live.isCrossRepository) return 'live_candidate_cross_repo_fork';
  if (live.isDraft) return 'live_candidate_draft';
  if (live.baseRefName !== policy.targetBranch) return `live_candidate_base_mismatch:${live.baseRefName}!=${policy.targetBranch}`;
  if (!live.hasPinAcceptance || !live.hasLandPlan) return 'live_candidate_missing_pin_or_plan';
  if (live.dependsOnPr !== undefined && !state.landedPrs.includes(live.dependsOnPr)) return `live_candidate_unmet_dependency:${live.dependsOnPr}`;
  if (live.touchedFiles.length === 0 || !live.touchedFiles.every(isCanonicalRepoPath)) return 'live_candidate_non_canonical_path';
  const ctrl = live.touchedFiles.find((f) => f === '.gitattributes' || f.endsWith('/.gitattributes') || policy.protectedControlPrefixes.some((p) => f === p || f.startsWith(p)));
  if (ctrl) return `live_candidate_protected_control_file:${ctrl}`;
  if (!liveIsRelease && live.touchedFiles.some((f) => policy.stampFiles.includes(f))) return 'live_candidate_pre_stamped_non_release';
  const overlap = hasNoMergeOrBinaryOverlap(live.touchedFiles, live.baseModifiedSinceMergeBaseFiles ?? [], policy);
  if (overlap) return `live_candidate_nomerge_overlap:${overlap}`;
  return null;
}

/** Pre-merge single-writer CAS guard, halt/enable/freeze check, TOCTOU check, and 6-tuple binding check. */
export function handleStartLandingCas(state: TrainState, event: Extract<TrainEvent, { type: 'START_LANDING_CAS' }>): CasReduceResult {
  const { pr, writerId, liveBaseSha, liveWorkflowEnvDigest, liveCandidate, liveExpectedLandedTreeSha, atMs, eventId } = event;
  const refuse = (action: string, detail: string, code: TrainErrorCode, st = state): CasReduceResult => ({
    state: appendAuditEntry(st, atMs, eventId, action, detail, pr, code), errorCode: code, detail,
  });

  if (writerId !== state.policy.soleWriterId) {
    const dupReason = `duplicate_writer_detected:${writerId}!=${state.policy.soleWriterId}`;
    const protectedSlots = state.activeSlots.filter((s) => state.writerLock.pendingOp?.pr === s.pr || s.status === 'landing_cas' || s.status === 'reconcile_required');
    const droppableSlots = state.activeSlots.filter((s) => !protectedSlots.includes(s));
    const existingFreeze = state.freezeRecord && isTrainFrozen(state) ? state.freezeRecord : null;
    const freezeRecord = existingFreeze ?? makeFreezeRecord({
      repo: state.repo, reason: dupReason, pr, headSha: liveCandidate.headSha, baseSha: state.currentBaseSha,
      expectedTreeSha: state.currentBaseTreeSha, actualTreeSha: state.currentBaseTreeSha, atMs,
      merged: [], unmerged: state.activeSlots.map((s) => ({ pr: String(s.pr), head: s.headSha })),
    });
    const next: TrainState = {
      ...state, halted: true, fallbackMode: 'frozen', effectiveDepth: 1, freezeRecord,
      activeSlots: protectedSlots, waitingQueue: requeueDisplacedSlots(droppableSlots, state.waitingQueue),
      cancellations: cancelActiveSlots(state, droppableSlots, 'duplicate_writer_freeze', atMs),
      writerLock: {
        held: true, ownerLaneId: state.writerLock.ownerLaneId ?? state.policy.soleWriterId,
        phase: 'freeze', pendingOp: state.writerLock.pendingOp, expiresAt: null,
        freezeReason: state.writerLock.freezeReason ?? dupReason,
      },
      rollbackTriggersFired: addRollbackTrigger(state, 'DUPLICATE_WRITER_DETECTED'),
    };
    return refuse('duplicate_writer_refused', dupReason, 'TRAIN_DUPLICATE_WRITER_DETECTED', next);
  }
  if (isTrainFrozen(state)) return refuse('cas_refused_frozen', state.writerLock.freezeReason ?? 'freeze_record_active', 'TRAIN_LOCK_FROZEN');
  if (state.halted) return refuse('cas_refused_halted', 'train_halted', 'TRAIN_COMPUTE_CAP_EXCEEDED');
  if (!state.config.trainEnabled) return refuse('cas_refused_disabled', 'train_disabled', 'TRAIN_ADMISSION_REFUSED');
  if (state.writerLock.held || state.writerLock.pendingOp !== null) return refuse('cas_refused_lock_held', 'lock_already_held', 'TRAIN_WRITER_LOCK_HELD');
  if (state.identityUncertain) {
    return refuse('cas_refused_identity_uncertain', 'identity_uncertain', 'TRAIN_IDENTITY_UNCERTAIN', { ...state, rollbackTriggersFired: addRollbackTrigger(state, 'BINDING_UNPROVABLE') });
  }
  if (state.activeReleaseBarrierPr !== null && state.activeReleaseBarrierPr !== pr) {
    return refuse('cas_refused_release_barrier', `barrier_pr=${state.activeReleaseBarrierPr}`, 'TRAIN_RELEASE_BARRIER_ACTIVE');
  }
  const headSlot = state.activeSlots[0];
  if (!headSlot || headSlot.pr !== pr) return refuse('cas_refused_not_head_slot', 'slot_0_mismatch', 'TRAIN_BINDING_MISMATCH');
  const liveIsRelease = isReleasePr(liveCandidate, state.policy);
  if (liveIsRelease !== headSlot.isRelease) {
    return refuse('cas_refused_release_authority_changed', `release_authority_changed:${headSlot.isRelease}->${liveIsRelease}`, 'TRAIN_ADMISSION_REFUSED');
  }
  const toctouErr = validateLiveCandidateAdmission(pr, liveCandidate, state, liveIsRelease);
  if (toctouErr) return refuse('cas_refused_toctou_admission', toctouErr, 'TRAIN_ADMISSION_REFUSED');

  const liveMethod = resolveMergeMethod(liveCandidate, state.policy);
  const liveExpectedTree = liveExpectedLandedTreeSha
    ?? liveCandidate.observedExpectedLandedTreeSha
    ?? computeExpectedLandedTreeSha(state.currentBaseTreeSha, [], liveCandidate.headSha, liveMethod);
  const check = verifySixTupleBinding(
    headSlot.binding,
    {
      baseSha: liveBaseSha, orderedAncestors: [], prHeadSha: liveCandidate.headSha,
      expectedLandedTreeSha: liveExpectedTree, mergeMethod: liveMethod, workflowEnvDigest: liveWorkflowEnvDigest,
      requiredChecks: liveCandidate.requiredChecks, tierBChecks: liveCandidate.tierBChecks,
      isRelease: liveIsRelease, paginationComplete: liveCandidate.paginationComplete,
      joblessFailedWorkflowRuns: liveCandidate.joblessFailedWorkflowRuns,
      openReviewFindingsCount: liveCandidate.openReviewFindingsCount,
      speculativeOutcome: headSlot.speculativeOutcome, reviewApproved: liveCandidate.reviewApproved,
    },
    state.policy,
  );
  if (!check.ok) {
    return refuse('cas_binding_refused', check.reasons.join('; '), check.code ?? 'TRAIN_BINDING_MISMATCH', { ...state, rollbackTriggersFired: addRollbackTrigger(state, 'BINDING_UNPROVABLE') });
  }
  const opId = `op-${deterministicDigest(`${pr}:${headSlot.headSha}:${liveBaseSha}:${atMs}`).slice(0, 12)}`;
  const next: TrainState = {
    ...state,
    activeSlots: state.activeSlots.map((s, i) => (i === 0 ? { ...s, status: 'landing_cas' as const, updatedAtMs: atMs } : s)),
    writerLock: {
      held: true, ownerLaneId: writerId, phase: 'between', expiresAt: null,
      pendingOp: { opId, pr, headSha: headSlot.headSha, baseSha: liveBaseSha, expectedLandedTreeSha: headSlot.binding.expectedLandedTreeSha, mergeMethod: headSlot.mergeMethod, writerId, startedAtMs: atMs },
    },
  };
  return { state: appendAuditEntry(next, atMs, eventId, 'cas_acquired', `op=${opId}`, pr) };
}

function rerootRemainingSlots(params: {
  readonly state: TrainState; readonly remaining: readonly TrainSlot[];
  readonly landedCommitSha: string; readonly landedTreeSha: string;
  readonly observedRerootNextTreeSha?: string; readonly observedRerootTreeByPr?: Readonly<Record<number, string>>;
  readonly atMs: number;
}): { readonly slots: readonly TrainSlot[]; readonly cancellations: readonly CancellationReceipt[]; readonly wastedMinutes: number; readonly invalidatedPr?: number } {
  const rerooted: TrainSlot[] = [];
  let runningAncestors: AncestorBinding[] = [];
  let cancellations = params.state.cancellations;
  let ancestorFailedReroot = false, wastedMinutes = 0;
  let invalidatedPr: number | undefined;

  for (let i = 0; i < params.remaining.length; i++) {
    const s = params.remaining[i];
    const observed = params.observedRerootTreeByPr?.[s.pr] ?? (i === 0 ? params.observedRerootNextTreeSha : undefined);
    const parentTree = runningAncestors.length > 0 ? runningAncestors[runningAncestors.length - 1].expectedLandedTreeSha : params.landedTreeSha;
    const verified = !ancestorFailedReroot && verifyRerootTree(parentTree, s.headSha, s.mergeMethod, s.binding.expectedLandedTreeSha, observed);
    if (!verified) {
      ancestorFailedReroot = true;
      wastedMinutes += safeMinutes(s.mergedChecksMinutes);
      invalidatedPr = invalidatedPr ?? s.pr;
    }
    const nextTree = verified
      ? s.binding.expectedLandedTreeSha
      : observed ?? computeExpectedLandedTreeSha(params.landedTreeSha, runningAncestors, s.headSha, s.mergeMethod);
    const workerPidGroupId = verified ? s.workerPidGroupId : `pgid-${deterministicDigest(`reroot:${s.pr}:${s.headSha}:${nextTree}:${params.atMs}`).slice(0, 10)}`;
    if (!verified) {
      cancellations = [...cancellations, {
        workerPidGroupId: s.workerPidGroupId, pr: s.pr, headSha: s.headSha,
        reason: observed && observed !== s.binding.expectedLandedTreeSha ? 'reroot_tree_mismatch' : 'ancestor_reroot_invalidated',
        atMs: params.atMs,
      }];
    }
    const nextSlot: TrainSlot = {
      ...s, candidate: verified ? s.candidate : stripCandidateTree(s.candidate), slotIndex: i as 0 | 1 | 2,
      status: verified && s.speculativeOutcome === 'pass' ? 'spec_green' : 'validating',
      speculativeOutcome: verified ? s.speculativeOutcome : undefined,
      mergedChecksMinutes: verified ? s.mergedChecksMinutes : 0,
      workerPidGroupId,
      binding: { ...s.binding, baseSha: params.landedCommitSha, orderedAncestors: [...runningAncestors], expectedLandedTreeSha: nextTree },
      updatedAtMs: params.atMs,
    };
    rerooted.push(nextSlot);
    runningAncestors = [...runningAncestors, { pr: nextSlot.pr, headSha: nextSlot.headSha, expectedLandedTreeSha: nextTree, mergeMethod: nextSlot.mergeMethod }];
  }
  return { slots: rerooted, cancellations, wastedMinutes: Number(wastedMinutes.toFixed(2)), invalidatedPr };
}

function wakeUnlockedDependents(state: TrainState, landedPr: number, landedCommitSha: string, atMs: number): {
  readonly waitingQueue: readonly PullRequestCandidate[]; readonly heldDependencies: readonly PullRequestCandidate[];
  readonly emittedWakeIds: readonly string[]; readonly dependencyWakes: readonly DependencyWakeEvent[];
} {
  const wakes = [...state.dependencyWakes], emittedWakeIds = [...state.emittedWakeIds];
  const stillHeld: PullRequestCandidate[] = [];
  const wokenWaiting: PullRequestCandidate[] = state.waitingQueue.map(stripCandidateTree);
  for (const dep of state.heldDependencies) {
    if (dep.dependsOnPr === landedPr) {
      const wakeId = `wake:${dep.pr}:by:${landedPr}:${landedCommitSha}`;
      if (!emittedWakeIds.includes(wakeId)) {
        emittedWakeIds.push(wakeId);
        wakes.push({ wakeId, dependentPr: dep.pr, unblockedByPr: landedPr, baseSha: landedCommitSha, atMs });
        wokenWaiting.push(stripCandidateTree(dep));
      }
    } else stillHeld.push(dep);
  }
  return { waitingQueue: wokenWaiting, heldDependencies: stillHeld, emittedWakeIds, dependencyWakes: wakes };
}

/** Verifies landed tree parity, freezes on mismatch, or advances cursor and re-roots suffix. */
export function finalizeMergedPendingOp(
  state: TrainState,
  params: {
    readonly atMs: number; readonly eventId: string; readonly landedCommitSha: string; readonly landedTreeSha: string;
    readonly observedRerootNextTreeSha?: string; readonly observedRerootTreeByPr?: Readonly<Record<number, string>>;
    readonly mergedChecksMinutes?: number;
  },
  postAdvance: (nextState: TrainState, atMs: number, eventId: string) => TrainState,
): CasReduceResult {
  const pending = state.writerLock.pendingOp;
  if (!pending) return { state: appendAuditEntry(state, params.atMs, params.eventId, 'complete_no_pending_op', 'no_pending_op') };
  const headSlot = state.activeSlots[0]?.pr === pending.pr ? state.activeSlots[0] : undefined;
  const remainingSlots = headSlot ? state.activeSlots.slice(1) : state.activeSlots;
  const wasRelease = headSlot?.isRelease ?? state.activeReleaseBarrierPr === pending.pr;
  const landedPrs = state.landedPrs.includes(pending.pr) ? state.landedPrs : [...state.landedPrs, pending.pr];

  if (params.landedTreeSha !== pending.expectedLandedTreeSha) {
    const freezeRecord = makeFreezeRecord({
      repo: state.repo, reason: `landed_tree_mismatch:expected=${pending.expectedLandedTreeSha},actual=${params.landedTreeSha}`,
      pr: pending.pr, headSha: pending.headSha, baseSha: params.landedCommitSha,
      expectedTreeSha: pending.expectedLandedTreeSha, actualTreeSha: params.landedTreeSha, atMs: params.atMs,
      merged: [String(pending.pr)],
      unmerged: remainingSlots.map((s) => ({ pr: String(s.pr), head: s.headSha })),
    });
    const next: TrainState = {
      ...state, currentBaseSha: params.landedCommitSha, currentBaseTreeSha: params.landedTreeSha, landedPrs,
      halted: true, fallbackMode: 'frozen', effectiveDepth: 1,
      activeReleaseBarrierPr: wasRelease ? null : state.activeReleaseBarrierPr, freezeRecord,
      landedTreeMismatchCount: state.landedTreeMismatchCount + 1, unsafeDivergenceCount: state.unsafeDivergenceCount + 1,
      rollbackTriggersFired: addRollbackTrigger({ ...state, rollbackTriggersFired: addRollbackTrigger(state, 'LANDED_TREE_MISMATCH') }, 'UNSAFE_DIVERGENCE'),
      writerLock: { held: true, ownerLaneId: pending.writerId, phase: 'freeze', pendingOp: null, expiresAt: null, freezeReason: freezeRecord.reason },
      cancellations: cancelActiveSlots(state, remainingSlots, 'landed_tree_mismatch_freeze', params.atMs),
      activeSlots: [], waitingQueue: requeueDisplacedSlots(remainingSlots, state.waitingQueue, true),
    };
    return {
      state: appendAuditEntry(next, params.atMs, params.eventId, 'landed_tree_mismatch', freezeRecord.reason, pending.pr, 'TRAIN_LANDED_TREE_MISMATCH'),
      errorCode: 'TRAIN_LANDED_TREE_MISMATCH', detail: freezeRecord.reason,
    };
  }

  const ciMin = safeMinutes(params.mergedChecksMinutes ?? headSlot?.mergedChecksMinutes ?? 0);
  const releaseSnapshots = wasRelease
    ? [...state.releaseSnapshots, { releasePr: pending.pr, releaseVersion: `pr-${pending.pr}`, previousBaseSha: state.currentBaseSha, releaseCommitSha: params.landedCommitSha, releaseTreeSha: params.landedTreeSha, recordedAtMs: params.atMs }]
    : state.releaseSnapshots;
  const woken = wakeUnlockedDependents(state, pending.pr, params.landedCommitSha, params.atMs);
  const preservedFreeze = isTrainFrozen(state);

  let nextSlots: readonly TrainSlot[] = [];
  let nextWaiting = woken.waitingQueue;
  let nextCancellations = state.cancellations;
  let rerootWasted = 0;
  let rerootInvalidatedPr: number | undefined;
  if (preservedFreeze) {
    nextCancellations = cancelActiveSlots(state, remainingSlots, 'frozen_pending_op_completed', params.atMs);
    nextWaiting = requeueDisplacedSlots(remainingSlots, woken.waitingQueue, true);
  } else {
    const reroot = rerootRemainingSlots({
      state, remaining: remainingSlots, landedCommitSha: params.landedCommitSha, landedTreeSha: params.landedTreeSha,
      observedRerootNextTreeSha: params.observedRerootNextTreeSha, observedRerootTreeByPr: params.observedRerootTreeByPr, atMs: params.atMs,
    });
    nextSlots = reroot.slots;
    nextCancellations = reroot.cancellations;
    rerootWasted = reroot.wastedMinutes;
    rerootInvalidatedPr = reroot.invalidatedPr;
  }

  let nextRolling = pushRollingRecord(state, { pr: pending.pr, kind: 'landed', mergedChecksMinutes: ciMin, speculativeDepth: state.effectiveDepth });
  if (rerootWasted > 0 && rerootInvalidatedPr !== undefined) {
    nextRolling = pushRollingRecord({ ...state, rollingWindow: nextRolling }, { pr: rerootInvalidatedPr, kind: 'invalidated_churn', mergedChecksMinutes: rerootWasted, speculativeDepth: state.effectiveDepth });
  }
  const postMetrics = computeRollingMetrics(nextRolling, state.config);
  const nextBreachSlots = !postMetrics.effectiveCapBreached
    ? 0
    : state.effectiveDepth > 1 || rerootWasted > 0
      ? state.sustainedComputeBreachSlots + 1
      : state.sustainedComputeBreachSlots;

  let next: TrainState = {
    ...state, currentBaseSha: params.landedCommitSha, currentBaseTreeSha: params.landedTreeSha,
    activeReleaseBarrierPr: wasRelease ? null : state.activeReleaseBarrierPr, releaseSnapshots,
    activeSlots: nextSlots, waitingQueue: nextWaiting, heldDependencies: woken.heldDependencies,
    emittedWakeIds: woken.emittedWakeIds, dependencyWakes: woken.dependencyWakes, cancellations: nextCancellations,
    writerLock: preservedFreeze ? { ...state.writerLock, pendingOp: null } : { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    rollingWindow: nextRolling,
    consecutiveChurnInvalidations: rerootWasted > 0 ? state.consecutiveChurnInvalidations + 1 : 0,
    consecutiveCleanLandings: rerootWasted > 0 ? 0 : state.consecutiveCleanLandings + 1,
    sustainedComputeBreachSlots: nextBreachSlots,
    lifetimeLandedCount: state.lifetimeLandedCount + 1,
    lifetimeLandedCiMinutes: Number((state.lifetimeLandedCiMinutes + ciMin).toFixed(2)),
    lifetimeWastedSpecCiMinutes: Number((state.lifetimeWastedSpecCiMinutes + rerootWasted).toFixed(2)),
    landedPrs,
  };
  next = appendAuditEntry(next, params.atMs, params.eventId, 'landed_tree_verified', `commit=${params.landedCommitSha} tree=${params.landedTreeSha}`, pending.pr);
  return { state: postAdvance(next, params.atMs, params.eventId) };
}
