/**
 * outcome-lifecycle — Two-Level Anti-Shelving Lifecycle helper (Layer 1: local store,
 * CLI validation, and review-plan/dispatch guards).
 * Stores parent outcomes under <stateRoot>/projects/<slug>/outcomes/<key>.jsonl (mirrored on Capy),
 * enforcing 3-state stops, <= 1 Path A finish, fresh-PR cap-reset blocks, and explicit Path C authority.
 */
import { createHash } from 'node:crypto';
import type { Env, RecordError } from './approval-record';
import { ONE_LINE } from './gate-dispositions';
import { isGstackActor, openShipRun, OWNER_REF, OWNER_REF_SHAPE } from './ruled-notes';
import {
  CAP_FORK_PATHS,
  DEAD_END_KINDS,
  OUTCOME_STATUSES,
  SHA40,
  SHA_ARG,
  STOP_RUN_RE,
  appendOutcomeLocal,
  captureRevisionFingerprint,
  effectiveLatestOutcome,
  effectiveParentState,
  gitOut,
  hasRepoOutcomes,
  isAncestorCommit,
  isCleanBaseMergeDescendant,
  isOutcomeClosed,
  isSafeGitArg,
  isSyntheticBranch,
  isUnmergedAncestor,
  listRepoOutcomesStrict,
  locateOutcome,
  locateOutcomesRoot,
  outcomeErr,
  outcomesDirSignature,
  readJsonlStrict,
  readOutcomeRowsFromLoc,
  readOutcomeRowsStrict,
  resolveOutcomeBase,
  samePatchFingerprint,
  scanOutcomeFields,
  withOutcomeWriteLocks,
  writeMirrorAtomic,
  type CapForkPath,
  type DeadEndCondition,
  type OutcomeDispatchGuard,
  type OutcomeDispatchGuardOpts,
  type OutcomeInput,
  type OutcomeLocation,
  type OutcomeRecord,
  type OutcomeStatus,
  type RevisionFingerprint,
} from './outcome-lifecycle-store';

export {
  CAP_FORK_PATHS,
  DEAD_END_KINDS,
  OUTCOME_NEXT_CUE,
  OUTCOME_STATUSES,
  captureRevisionFingerprint,
  effectiveLatestOutcome,
  effectiveParentState,
  hasRepoOutcomes,
  isCleanBaseMergeDescendant,
  isOutcomeClosed,
  isSyntheticBranch,
  listRepoOutcomesStrict,
  locateOutcome,
  locateOutcomesRoot,
  outcomesDirSignature,
  readOutcomeRowsStrict,
  resolveOutcomeBase,
  samePatchFingerprint,
  type CapForkPath,
  type DeadEndCondition,
  type OutcomeDispatchGuard,
  type OutcomeDispatchGuardOpts,
  type OutcomeInput,
  type OutcomeLocation,
  type OutcomeRecord,
  type OutcomeStatus,
  type RevisionFingerprint,
} from './outcome-lifecycle-store';

const PLACEHOLDER = /^(none|n\/a|na|tbd|todo|unassigned|unknown|-+)$/i;
const ISO_TZ = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MAX_CHECKPOINT_DAYS = 90;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const optLine = (name: string, v: string | undefined, cap = 300): RecordError | null =>
  v && (!ONE_LINE.test(v.trim()) || v.trim().length > cap) ? outcomeErr('OUTCOME_RECORD_INVALID', `--${name} must be one line <= ${cap} chars`) : null;

function validCheckpoint(raw: string | undefined, now: Date): string | RecordError {
  const s = (raw ?? '').trim(), m = ISO_TZ.exec(s);
  if (!m) return outcomeErr('OUTCOME_RECORD_INVALID', '--checkpoint must be a future ISO-8601 timestamp with timezone (e.g. 2026-12-20T18:00:00Z)');
  const [y, mo, d] = m[1]!.split('-').map(Number);
  if (new Date(Date.UTC(y!, mo! - 1, d!)).toISOString().slice(0, 10) !== m[1]) return outcomeErr('OUTCOME_RECORD_INVALID', `--checkpoint is not a real calendar date: ${s}`);
  const ts = Date.parse(s);
  if (!Number.isFinite(ts) || ts <= now.getTime()) return outcomeErr('OUTCOME_RECORD_INVALID', `--checkpoint must be strictly in the future (got ${s})`);
  if (ts > now.getTime() + MAX_CHECKPOINT_DAYS * 86_400_000) return outcomeErr('OUTCOME_RECORD_INVALID', `--checkpoint exceeds ${MAX_CHECKPOINT_DAYS}-day bound (prevents disguised silent shelving): ${s}`);
  return new Date(ts).toISOString();
}

function countDistinctFailedMechanisms(existing: readonly OutcomeRecord[], closeStopKind?: 'code' | 'plan'): number {
  const hasCodeGoal = closeStopKind !== 'plan' || existing.some(r => r.outcome_status === 'implementation_rejected' && r.revision.head !== 'plan-only');
  const accepted: OutcomeRecord[] = [];
  const seenMechanisms = new Set<string>();
  const seenPlanEvidence = new Set<string>();
  for (const r of existing) {
    if (r.outcome_status !== 'implementation_rejected') continue;
    const mech = r.mechanism ? norm(r.mechanism) : '';
    if (!mech || PLACEHOLDER.test(mech) || seenMechanisms.has(mech)) continue;
    if (r.revision.head === 'plan-only') {
      if (hasCodeGoal) continue;
      const ek = norm(r.preserved_evidence_ref);
      if (seenPlanEvidence.has(ek)) continue;
      seenPlanEvidence.add(ek);
    } else if (accepted.some(a => samePatchFingerprint(a.revision, r.revision))) {
      continue;
    }
    seenMechanisms.add(mech);
    accepted.push(r);
  }
  return accepted.length;
}

function validateClosure(
  cwd: string,
  input: OutcomeInput,
  existing: readonly OutcomeRecord[],
): RecordError | { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } {
  const rationale = (input.rationale ?? '').trim(), authority = (input.authority ?? '').trim(), words = (input.words ?? '').trim(), deadEnd = (input.deadEnd ?? '').trim(), ownerRef = input.ownerRef?.trim();
  if (!rationale || PLACEHOLDER.test(rationale) || !ONE_LINE.test(rationale) || rationale.length > 500) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires a concrete one-line --rationale (<= 500 chars)');
  if (!authority || PLACEHOLDER.test(authority) || !ONE_LINE.test(authority) || authority.length > 120 || isGstackActor(authority)) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires a non-gstack human or delegated Captain --authority');
  if (!words || !ONE_LINE.test(words) || words.length > 2000) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'Path C / objective_invalidated requires --words quoting the authorizing owner or Captain');
  if (ownerRef !== undefined && !OWNER_REF.test(ownerRef)) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', `--owner-ref must match ${OWNER_REF_SHAPE}`);
  if (openShipRun(cwd) && !ownerRef) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'cannot close a parent outcome inside an open /gstack-ship run without --owner-ref relaying explicit authority');
  const isSup = deadEnd.startsWith('superseded_by:'), supTarget = isSup ? deadEnd.slice('superseded_by:'.length).trim() : '';
  if (!(DEAD_END_KINDS as readonly string[]).includes(deadEnd) && !(isSup && /^[A-Za-z0-9][A-Za-z0-9._#:/-]{1,119}$/.test(supTarget) && supTarget !== input.parentId.trim())) {
    return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', `--dead-end must be ${DEAD_END_KINDS.join('|')} or superseded_by:<other-id>`);
  }
  if (deadEnd === 'two_failed_mechanisms') {
    const distinct = countDistinctFailedMechanisms(existing, input.stopKind);
    if (distinct < 2) return outcomeErr('OUTCOME_DEAD_END_UNMET', `--dead-end two_failed_mechanisms requires >= 2 distinct non-empty rejected mechanisms in the outcome ledger (found ${distinct})`);
  }
  return { rationale, authority, words, ...(ownerRef ? { owner_ref: ownerRef } : {}), dead_end_condition: deadEnd as DeadEndCondition };
}

function resolvePathATargetHead(cwd: string, input: OutcomeInput): string | RecordError {
  const raw = input.targetHead?.trim();
  if (!raw) {
    return outcomeErr(
      'OUTCOME_RECORD_INVALID',
      'path_a_ruled_finish requires explicit --target-head <sha> naming the committed surgical ruled-edits head (commit the narrow ruled edits first so the stopped commit is not accidentally pinned)',
    );
  }
  if (!isSafeGitArg(raw) || !SHA_ARG.test(raw)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `invalid --target-head ${JSON.stringify(raw)}; expected a 7-64 hex commit SHA`);
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('OUTCOME_RECORD_INVALID', 'path_a_ruled_finish must run inside a git repository');
  const th = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])?.toLowerCase();
  if (!th || !SHA40.test(th)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `unable to resolve --target-head commit ${JSON.stringify(raw)} in this repository`);
  }
  const explicitBranch = input.branch?.trim();
  let branchTip: string | null = null;
  if (explicitBranch) {
    if (!isSafeGitArg(explicitBranch) || !gitOut(repoRoot, ['check-ref-format', '--branch', explicitBranch])) {
      return outcomeErr('OUTCOME_RECORD_INVALID', `invalid branch name for --branch ${JSON.stringify(explicitBranch)}`);
    }
    const ref = [`refs/heads/${explicitBranch}`, `refs/remotes/origin/${explicitBranch}`]
      .find(r => gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
    if (!ref) return outcomeErr('OUTCOME_RECORD_INVALID', `unable to resolve branch ${JSON.stringify(explicitBranch)} under refs/heads/ or refs/remotes/origin/`);
    branchTip = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase() ?? null;
  } else {
    branchTip = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase() ?? null;
  }
  if (branchTip && branchTip !== th && !isAncestorCommit(repoRoot, branchTip, th) && !isAncestorCommit(repoRoot, th, branchTip)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `--target-head ${th.slice(0, 12)} is unrelated to branch tip ${branchTip.slice(0, 12)}; commit ruled edits on the target branch first`);
  }
  return th;
}

function captureCloseRevision(cwd: string, input: OutcomeInput, stopRun: string | undefined): RevisionFingerprint | RecordError {
  if (input.stopKind === 'plan') {
    return captureRevisionFingerprint(cwd, { stopKind: 'plan', branch: input.branch, rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber });
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('OUTCOME_RECORD_INVALID', 'code outcome close must run inside a git repository (or pass --stop-kind plan)');
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const explicitBranch = input.branch?.trim();
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo && input.base !== undefined) return baseInfo;
  if (!explicitBranch && !('code' in baseInfo)) {
    const head = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase();
    const mb = head ? gitOut(repoRoot, ['merge-base', baseInfo.baseRef, head])?.toLowerCase() : null;
    if (currentBranch === baseInfo.resolvedBase || (head && mb && head === mb)) {
      return captureRevisionFingerprint(cwd, { stopKind: 'plan', rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber });
    }
  }
  return captureRevisionFingerprint(cwd, {
    stopKind: input.stopKind, base: input.base, branch: explicitBranch,
    rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber,
    requireNonEmptyBranch: Boolean(explicitBranch),
  });
}

function validateRecordInputs(
  cwd: string,
  input: OutcomeInput,
  now: Date,
): RecordError | {
  status: OutcomeStatus; forkPath: CapForkPath; parent_state: 'open' | 'closed';
  owner: string; evidence: string; stopRun?: string; mechanism?: string; nextStep?: string;
  writeup?: string; next_checkpoint_utc?: string; target_head?: string; rev: RevisionFingerprint;
} {
  const status = input.status.trim() as OutcomeStatus, forkPath = input.path.trim() as CapForkPath;
  if (!OUTCOME_STATUSES.includes(status)) return outcomeErr('OUTCOME_RECORD_INVALID', `--status must be one of ${OUTCOME_STATUSES.join('|')}`);
  if (!CAP_FORK_PATHS.includes(forkPath)) return outcomeErr('OUTCOME_RECORD_INVALID', `--path must be one of ${CAP_FORK_PATHS.join('|')}`);
  if ((status === 'objective_invalidated') !== (forkPath === 'path_c_abandon_supersede')) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'objective_invalidated and path_c_abandon_supersede must be paired together');
  if (status === 'temporarily_blocked' && forkPath === 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', 'temporarily_blocked cannot use path_a_ruled_finish (Path A applies only to cap-stopped implementation_rejected branches)');
  if (input.stopKind === 'plan' && forkPath === 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', 'path_a_ruled_finish applies only to code branches, not --stop-kind plan');
  if (input.targetHead !== undefined && forkPath !== 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', '--target-head is only valid with --path path_a_ruled_finish');
  const owner = input.owner.trim(), evidence = input.evidence.trim();
  if (!owner || PLACEHOLDER.test(owner) || !ONE_LINE.test(owner) || owner.length > 120 || isGstackActor(owner)) return outcomeErr('OUTCOME_RECORD_INVALID', '--owner must name a concrete non-gstack owner');
  if (!evidence || PLACEHOLDER.test(evidence) || !ONE_LINE.test(evidence) || evidence.length > 300) return outcomeErr('OUTCOME_RECORD_INVALID', '--evidence must name a preserved commit, reproducer, failing test, or report ref');
  const stopRun = input.stopRun?.trim();
  if (stopRun !== undefined && !STOP_RUN_RE.test(stopRun)) return outcomeErr('OUTCOME_RECORD_INVALID', '--stop-run must be 1-120 safe identifier chars');
  const optErr = optLine('mechanism', input.mechanism) ?? optLine('next-step', input.nextStep) ?? optLine('writeup', input.writeup);
  if (optErr) return optErr;
  const mechanism = input.mechanism?.trim() || undefined, nextStep = input.nextStep?.trim() || undefined, writeup = input.writeup?.trim() || undefined;
  if (status === 'temporarily_blocked' && (!nextStep || PLACEHOLDER.test(nextStep))) {
    return outcomeErr('OUTCOME_RECORD_INVALID', 'temporarily_blocked requires a concrete one-line --next-step describing the unblock condition');
  }
  const parent_state = status === 'objective_invalidated' ? 'closed' : 'open';
  let next_checkpoint_utc: string | undefined, target_head: string | undefined;
  if (parent_state === 'open') {
    const cp = validCheckpoint(input.checkpoint, now);
    if (typeof cp !== 'string') return cp;
    next_checkpoint_utc = cp;
    if (forkPath === 'path_a_ruled_finish') {
      const th = resolvePathATargetHead(cwd, input);
      if (typeof th !== 'string') return th;
      target_head = th;
    }
  }
  const rev = status === 'objective_invalidated'
    ? captureCloseRevision(cwd, input, stopRun)
    : captureRevisionFingerprint(cwd, {
        stopKind: input.stopKind, base: input.base, branch: input.branch, head: target_head,
        rounds: input.rounds ?? (status === 'implementation_rejected' ? 2 : 0),
        cap: input.cap, stopRun, prNumber: input.prNumber,
        requireNonEmptyBranch: input.stopKind !== 'plan',
        refuseBaseBranch: input.stopKind !== 'plan',
      });
  if ('code' in rev) return rev;
  return { status, forkPath, parent_state, owner, evidence, stopRun, mechanism, nextStep, writeup, next_checkpoint_utc, target_head, rev };
}

export function recordOutcome(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  now = new Date(),
): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: RecordError } | RecordError {
  const parentId = input.parentId.trim(), loc = locateOutcome(cwd, env, parentId, true);
  if ('code' in loc) return loc;
  const v = validateRecordInputs(cwd, input, now);
  if ('code' in v) return v;

  return withOutcomeWriteLocks(cwd, loc, (): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: RecordError } | RecordError => {
    const readExisting = readOutcomeRowsFromLoc(loc);
    if (readExisting.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read outcome ledger: ${readExisting.error}`);
    const existing = readExisting.rows;
    const closedAlready = isOutcomeClosed(existing);
    if (v.parent_state === 'open' && closedAlready) {
      return outcomeErr('OUTCOME_DEAD_END_UNMET', `parent outcome ${parentId} is closed (objective_invalidated); cannot add open states without explicit owner reopen`);
    }
    let closure: { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } | undefined;
    if (v.parent_state === 'closed') {
      const c = validateClosure(cwd, input, existing);
      if ('code' in c) return c;
      closure = c;
    }
    if (v.parent_state === 'open' && v.forkPath === 'path_a_ruled_finish' && v.target_head) {
      const repoAll = listRepoOutcomesStrict(cwd, env);
      if (repoAll.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read repo outcomes: ${repoAll.error}`);
      const closedAll = new Set(repoAll.rows.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
      const priorA = repoAll.rows.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === v.rev.branch);
      const closedPrior = priorA.find(r => closedAll.has(r.parent_outcome_id));
      if (closedPrior) {
        return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${v.rev.branch} belongs to closed parent ${closedPrior.parent_outcome_id} (objective_invalidated); cannot open a new Path A finish on a closed branch`);
      }
      const conflict = priorA.find(r => (r.target_head ?? r.revision.head).toLowerCase() !== v.target_head!.toLowerCase());
      if (conflict) {
        return outcomeErr('OUTCOME_PATH_A_EXHAUSTED', `branch ${v.rev.branch} already used its single Path A surgical finish (${(conflict.target_head ?? conflict.revision.head).slice(0, 12)}); retire the PR and take Path B or Path C`);
      }
    }
    const secretHit = scanOutcomeFields({
      parentId, branch: v.rev.branch, owner: v.owner, evidence: v.evidence, mechanism: v.mechanism,
      nextStep: v.nextStep, writeup: v.writeup, stopRun: v.stopRun,
      rationale: closure?.rationale, authority: closure?.authority, words: closure?.words,
      ownerRef: closure?.owner_ref, deadEnd: closure?.dead_end_condition,
    });
    if (secretHit) return secretHit;
    const id = 'o-' + createHash('sha256').update([
      parentId, v.status, v.forkPath, v.owner, v.next_checkpoint_utc ?? '', v.evidence, v.mechanism ?? '', v.nextStep ?? '',
      v.target_head ?? '', v.writeup ?? '', closure?.rationale ?? '', closure?.authority ?? '', closure?.words ?? '',
      closure?.owner_ref ?? '', closure?.dead_end_condition ?? '', v.rev.branch, v.rev.head, v.rev.stop_run ?? '',
      v.rev.pr_number !== undefined ? String(v.rev.pr_number) : '',
    ].join('\u0000')).digest('hex').slice(0, 12);
    const dup = existing.find(r => r.id === id);
    const closedOther = existing.some(r => r.id !== id && (r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated'));
    if ((!dup && closedAlready) || closedOther) {
      return outcomeErr('OUTCOME_DEAD_END_UNMET', `parent outcome ${parentId} is already closed (objective_invalidated); closures are immutable`);
    }
    const record: OutcomeRecord = dup ?? {
      schema_version: 1, id, recorded_at: now.toISOString(), parent_outcome_id: parentId, outcome_status: v.status,
      parent_state: v.parent_state, path: v.forkPath, named_owner: v.owner,
      ...(v.next_checkpoint_utc ? { next_checkpoint_utc: v.next_checkpoint_utc } : {}), preserved_evidence_ref: v.evidence,
      ...(v.mechanism ? { mechanism: v.mechanism } : {}), ...(v.nextStep ? { next_step: v.nextStep } : {}),
      ...(v.target_head ? { target_head: v.target_head } : {}), ...(v.writeup ? { writeup_ref: v.writeup } : {}),
      ...(closure ?? {}), revision: v.rev,
    };

    // Write mirror atomically BEFORE appending to local file so mirror failures/refusals never pollute local state.
    let mirrorError: RecordError | undefined;
    if (loc.mirror_refused) {
      mirrorError = outcomeErr('APPROVAL_RECORD_WRITE_FAILED', loc.mirror_refused);
    } else if (loc.mirror) {
      const mergedById = new Map<string, OutcomeRecord>();
      for (const row of existing) mergedById.set(row.id, row);
      mergedById.set(record.id, record);
      const mergedRows = [...mergedById.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
      const writeErr = writeMirrorAtomic(loc.mirror, mergedRows);
      if (writeErr) return writeErr;
    }

    const localRead = readJsonlStrict(loc.file);
    if (localRead.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read local outcome ledger: ${localRead.error}`);
    const localHasId = localRead.rows.some(r => r.id === record.id);
    if (!localHasId) {
      const localErr = appendOutcomeLocal(loc.file, record);
      if (localErr) return localErr;
    }
    return { record, loc, skipped: Boolean(dup), ...(mirrorError ? { mirrorError } : {}) };
  });
}

export function checkOutcomeRetry(
  cwd: string,
  env: Env,
  opts: { parentId: string; mechanism: string; reproducer: string; base?: string; branch?: string; stopKind?: 'code' | 'plan' },
): { ok: true; parentId: string; attempt: number; priorRejected: number; mechanism: string; reproducer: string } | RecordError {
  const parentId = opts.parentId.trim(), mechanism = opts.mechanism.trim(), reproducer = opts.reproducer.trim();
  const read = readOutcomeRowsStrict(cwd, env, parentId);
  if (read.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read outcome ledger for ${parentId}: ${read.error}`);
  const rows = read.rows;
  if (!rows.length) return outcomeErr('OUTCOME_RECORD_INVALID', `no outcome record found for ${parentId}; record the cap stop first`);
  if (isOutcomeClosed(rows)) return outcomeErr('OUTCOME_DEAD_END_UNMET', `parent outcome ${parentId} is closed (objective_invalidated); cannot open a retry without explicit owner reopen`);
  if (!mechanism || PLACEHOLDER.test(mechanism) || !ONE_LINE.test(mechanism)) return outcomeErr('OUTCOME_RECORD_INVALID', '--mechanism must name a distinct hypothesis for Path B');
  if (!reproducer || PLACEHOLDER.test(reproducer) || !ONE_LINE.test(reproducer)) return outcomeErr('OUTCOME_RECORD_INVALID', '--reproducer must reference the failing test or preserved reproducer');
  const secretHit = scanOutcomeFields({ mechanism, reproducer });
  if (secretHit) return secretHit;
  const rejected = rows.filter(r => r.outcome_status === 'implementation_rejected');
  if (rejected.some(r => r.mechanism && norm(r.mechanism) === norm(mechanism))) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `--mechanism ${JSON.stringify(mechanism)} repeats a prior rejected mechanism under ${parentId}; propose a distinct approach`);
  }
  if (opts.stopKind === 'plan') {
    return { ok: true, parentId, attempt: rejected.length + 1, priorRejected: rejected.length, mechanism, reproducer };
  }
  const repoAll = listRepoOutcomesStrict(cwd, env);
  if (repoAll.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read repo outcomes: ${repoAll.error}`);
  const closedAll = new Set(repoAll.rows.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
  const allStopped = repoAll.rows.filter(r =>
    r.revision.head !== 'plan-only'
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedAll.has(r.parent_outcome_id)));
  const needFullPatch = allStopped.some(r => r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id);
  const cur = captureRevisionFingerprint(cwd, { base: opts.base, branch: opts.branch, needFullPatch, refuseBaseBranch: true });
  if ('code' in cur) return cur;
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const baseInfo = repoRoot ? resolveOutcomeBase(repoRoot, opts.base) : null;
  const baseCommit = baseInfo && !('code' in baseInfo) ? baseInfo.baseCommit : undefined;
  for (const r of allStopped) {
    if (r.revision.branch === cur.branch) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `cannot run Path B on stopped or closed branch ${cur.branch} (parent=${r.parent_outcome_id}); retire the PR and start a fresh branch`);
    }
    if (repoRoot && (isUnmergedAncestor(repoRoot, baseCommit, r.revision.head, cur.head) || (r.target_head ? isUnmergedAncestor(repoRoot, baseCommit, r.target_head, cur.head) : false))) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} descends from stopped/closed commit ${r.revision.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); start a fresh branch from base`);
    }
    if (samePatchFingerprint(cur, r.revision)) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} carries the same tree or patch-id as stopped/closed revision ${r.revision.head.slice(0, 12)} under ${r.parent_outcome_id}; opening a fresh PR with identical code cannot reset the two-round cap`);
    }
  }
  return { ok: true, parentId, attempt: rejected.length + 1, priorRejected: rejected.length, mechanism, reproducer };
}

function pathABlockedStep(opts: OutcomeDispatchGuardOpts): string | null {
  if (opts.voicesOnly) return 'voices';
  if (opts.nextStep === 'full' || opts.nextStep === 'scoped' || opts.nextStep === 'fix-check' || opts.nextStep === 'voices') return opts.nextStep;
  if (opts.kind === 'render' && opts.role !== 'targeted') return `render(${opts.role ?? 'unknown'})`;
  if (opts.kind === 'stage' && opts.isTargetedManifest !== true) return 'stage';
  if (opts.manifestNext !== undefined && opts.isTargetedManifest !== true) return `manifest(${opts.manifestNext})`;
  return null;
}

const guardBlock = (
  code: 'OUTCOME_CAP_RESET_REFUSED' | 'OUTCOME_PATH_A_EXHAUSTED',
  reason: string,
  branch: string | undefined,
  rev: { head: string; tree: string },
  nextLine?: string,
): OutcomeDispatchGuard => ({
  blocked: true,
  code,
  reason,
  lines: [
    reason,
    `STOP_RECORD: branch=${branch ?? 'unknown'} head=${rev.head} tree=${rev.tree} reason=${code}`,
    ...(nextLine ? [nextLine] : []),
  ],
});

function guardAncestryOnOtherBranch(
  cwd: string,
  baseCommit: string | undefined,
  outcomes: OutcomeRecord[],
  closedParents: Set<string>,
  branch: string,
  rev: { head: string; tree: string },
): OutcomeDispatchGuard | null {
  const otherCode = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && r.revision.branch !== branch
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  for (const r of otherCode) {
    const target = r.target_head ?? r.revision.head;
    const isOpenA = r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && !closedParents.has(r.parent_outcome_id);
    if (isOpenA) {
      if (rev.head.toLowerCase() !== target.toLowerCase()
        && (isUnmergedAncestor(cwd, baseCommit, target, rev.head) || isUnmergedAncestor(cwd, baseCommit, r.revision.head, rev.head))) {
        return guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} (${rev.head.slice(0, 12)}) descends from Path A target ${target.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); retire the PR for Path B or close with Path C`,
          branch, rev,
          `OUTCOME_NEXT: Path B (start a fresh branch from base and verify via gstack-approvals outcome check-retry --parent ${r.parent_outcome_id}) | Path C (explicit close via gstack-approvals outcome close)`);
      }
      continue;
    }
    if (isUnmergedAncestor(cwd, baseCommit, r.revision.head, rev.head)
      || (r.target_head ? isUnmergedAncestor(cwd, baseCommit, r.target_head, rev.head) : false)) {
      return guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: branch ${branch} (${rev.head.slice(0, 12)}) descends from retired/closed revision ${r.revision.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`,
        branch, rev);
    }
  }
  return null;
}

function guardKnownBranch(
  cwd: string,
  baseCommit: string | undefined,
  outcomes: OutcomeRecord[],
  closedParents: Set<string>,
  branch: string,
  rev: { head: string; tree: string; wtree?: string },
  opts: OutcomeDispatchGuardOpts,
  commitLocal: boolean,
): OutcomeDispatchGuard | null {
  const priorA = outcomes.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === branch);
  if (priorA.length) {
    const closedA = priorA.find(r => closedParents.has(r.parent_outcome_id));
    if (closedA) {
      return guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: parent ${closedA.parent_outcome_id} was closed as objective_invalidated; its former Path A branch ${branch} cannot dispatch or ship`,
        branch, rev);
    }
    const firstTarget = priorA[0]!.target_head ?? priorA[0]!.revision.head;
    const targetCheck = isCleanBaseMergeDescendant(cwd, opts.base, firstTarget, rev.head, rev.wtree);
    if (!targetCheck.ok) {
      return guardBlock('OUTCOME_PATH_A_EXHAUSTED',
        `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} already used its single Path A surgical finish at ${firstTarget.slice(0, 12)} (parent=${priorA[0]!.parent_outcome_id}; ${targetCheck.why}); retire the PR for Path B or close with Path C`,
        branch, rev,
        `OUTCOME_NEXT: Path B (retire PR + reproducer-first retry via gstack-approvals outcome check-retry --parent ${priorA[0]!.parent_outcome_id}) | Path C (explicit close via gstack-approvals outcome close)`);
    }
    const badStep = pathABlockedStep(opts);
    if (badStep) {
      return guardBlock('OUTCOME_PATH_A_EXHAUSTED',
        `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} is pinned to a single Path A ruled-edits finish (parent=${priorA[0]!.parent_outcome_id}); step ${badStep} is refused so Path A cannot start a third automated review round`,
        branch, rev, 'OUTCOME_NEXT: finish Path A via narrow ruled-edits (targeted/done) or retire for Path B / close via Path C');
    }
  }
  const retiredB = outcomes.find(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && r.revision.head !== 'plan-only' && r.revision.branch === branch);
  if (retiredB) {
    return guardBlock('OUTCOME_CAP_RESET_REFUSED',
      `OUTCOME_CAP_RESET_REFUSED: branch ${branch} was retired for Path B under parent=${retiredB.parent_outcome_id} (rejected revision ${retiredB.revision.head.slice(0, 12)}); start a fresh branch instead of continuing on the retired branch`,
      branch, rev,
      `OUTCOME_NEXT: start a fresh branch with a distinct mechanism backed by the preserved reproducer (${retiredB.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${retiredB.parent_outcome_id}`);
  }
  const closedCode = outcomes.find(r =>
    r.revision.head !== 'plan-only' && r.revision.branch === branch
    && (r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  if (closedCode) {
    return guardBlock('OUTCOME_CAP_RESET_REFUSED',
      `OUTCOME_CAP_RESET_REFUSED: branch ${branch} belongs to closed parent ${closedCode.parent_outcome_id} (objective_invalidated); closed code branches cannot dispatch or ship`,
      branch, rev);
  }
  if (commitLocal) {
    const ancBlock = guardAncestryOnOtherBranch(cwd, baseCommit, outcomes, closedParents, branch, rev);
    if (ancBlock) return ancBlock;
  }
  return null;
}

function guardUnknownBranch(
  cwd: string,
  baseCommit: string | undefined,
  outcomes: OutcomeRecord[],
  closedParents: Set<string>,
  rev: { head: string; tree: string; wtree?: string },
  opts: OutcomeDispatchGuardOpts,
  commitLocal: boolean,
): { blocked: OutcomeDispatchGuard | null; openPathAParents: Set<string> } {
  const openPathAParents = new Set<string>();
  const codeScoped = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  if (!codeScoped.length) return { blocked: null, openPathAParents };
  if (!commitLocal) {
    return {
      blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: cannot verify commit ${rev.head.slice(0, 12)} without a branch name while repository outcomes exist; check out the branch or fetch the commit`,
        undefined, rev),
      openPathAParents,
    };
  }
  const openA = codeScoped.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && !closedParents.has(r.parent_outcome_id));
  for (const r of openA) {
    const firstTarget = r.target_head ?? r.revision.head;
    if (isCleanBaseMergeDescendant(cwd, opts.base, firstTarget, rev.head, rev.wtree).ok) {
      const badStep = pathABlockedStep(opts);
      if (badStep) {
        return {
          blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
            `OUTCOME_PATH_A_EXHAUSTED: commit ${rev.head.slice(0, 12)} is pinned to a single Path A ruled-edits finish (parent=${r.parent_outcome_id}); step ${badStep} is refused`,
            undefined, rev),
          openPathAParents,
        };
      }
      openPathAParents.add(r.parent_outcome_id);
    } else if (isUnmergedAncestor(cwd, baseCommit, firstTarget, rev.head) || isUnmergedAncestor(cwd, baseCommit, r.revision.head, rev.head)) {
      return {
        blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: commit ${rev.head.slice(0, 12)} extends Path A target ${firstTarget.slice(0, 12)} (parent=${r.parent_outcome_id}); retire the PR for Path B or close with Path C`,
          undefined, rev),
        openPathAParents,
      };
    }
  }
  for (const r of codeScoped) {
    if (openPathAParents.has(r.parent_outcome_id) && r.path === 'path_a_ruled_finish') continue;
    if (isUnmergedAncestor(cwd, baseCommit, r.revision.head, rev.head)
      || (r.target_head ? isUnmergedAncestor(cwd, baseCommit, r.target_head, rev.head) : false)) {
      return {
        blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
          `OUTCOME_CAP_RESET_REFUSED: commit ${rev.head.slice(0, 12)} descends from retired/closed revision ${r.revision.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`,
          undefined, rev),
        openPathAParents,
      };
    }
  }
  return { blocked: null, openPathAParents };
}

function guardPatchClones(
  cwd: string,
  otherStopped: OutcomeRecord[],
  branch: string | undefined,
  rev: { head: string; tree: string },
  opts: OutcomeDispatchGuardOpts,
): OutcomeDispatchGuard {
  const needFullPatch = otherStopped.some(r => r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id);
  let liveFp: RevisionFingerprint | RecordError | null = null;
  for (const r of otherStopped) {
    let matched = SHA40.test(r.revision.tree) && SHA40.test(rev.tree) && r.revision.tree.toLowerCase() === rev.tree.toLowerCase();
    if (!matched && (SHA40.test(r.revision.product_patch_id) || (r.revision.product_patch_id === 'none' && !!r.revision.full_patch_id))) {
      liveFp ??= captureRevisionFingerprint(cwd, { base: opts.base, branch, head: rev.head, needFullPatch });
      if ('code' in liveFp) {
        return guardBlock('OUTCOME_CAP_RESET_REFUSED',
          `OUTCOME_CAP_RESET_REFUSED: unable to verify branch ${branch ?? 'unknown'} (${rev.head.slice(0, 12)}) against rejected revision ${r.revision.head.slice(0, 12)} (parent=${r.parent_outcome_id}): ${liveFp.message}`,
          branch, rev,
          `OUTCOME_NEXT: fetch the base branch or pass a valid --base so cap-reset verification can run against parent=${r.parent_outcome_id}`);
      }
      matched = samePatchFingerprint(liveFp, r.revision);
    }
    if (matched) {
      return guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: branch ${branch ?? 'unknown'} (${rev.head.slice(0, 12)}) matches stopped/closed revision ${r.revision.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); fresh PRs with the same code cannot reset the two-round cap`,
        branch, rev,
        `OUTCOME_NEXT: implement a distinct mechanism backed by the preserved reproducer (${r.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${r.parent_outcome_id}`);
    }
  }
  return { blocked: false };
}

export function checkOutcomeDispatchGuard(
  cwd: string,
  env: Env,
  rev: { branch?: string; head: string; tree: string; wtree?: string },
  opts: OutcomeDispatchGuardOpts = {},
): OutcomeDispatchGuard {
  const repoRead = listRepoOutcomesStrict(cwd, env);
  if (repoRead.error) {
    return guardBlock('OUTCOME_CAP_RESET_REFUSED',
      `OUTCOME_CAP_RESET_REFUSED: unable to read repository outcome ledger: ${repoRead.error}`,
      rev.branch, rev);
  }
  const outcomes = repoRead.rows;
  if (!outcomes.length) return { blocked: false };
  const closedParents = new Set(outcomes.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
  const branch = isSyntheticBranch(rev.branch) ? undefined : rev.branch!.trim();
  const commitLocal = SHA40.test(rev.head) && Boolean(gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${rev.head}^{commit}`]));
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const baseInfo = repoRoot ? resolveOutcomeBase(repoRoot, opts.base) : null;
  const baseCommit = baseInfo && !('code' in baseInfo) ? baseInfo.baseCommit : undefined;

  let openPathAParents = new Set<string>();
  if (branch) {
    const res = guardKnownBranch(cwd, baseCommit, outcomes, closedParents, branch, rev, opts, commitLocal);
    if (res) return res;
  } else {
    const res = guardUnknownBranch(cwd, baseCommit, outcomes, closedParents, rev, opts, commitLocal);
    if (res.blocked) return res.blocked;
    openPathAParents = res.openPathAParents;
  }

  const otherStopped = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id))
    && !(branch && r.revision.branch === branch && r.path === 'path_a_ruled_finish' && !closedParents.has(r.parent_outcome_id))
    && !(openPathAParents.has(r.parent_outcome_id) && r.path === 'path_a_ruled_finish' && !closedParents.has(r.parent_outcome_id)));
  return guardPatchClones(cwd, otherStopped, branch, rev, opts);
}
