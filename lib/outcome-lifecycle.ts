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
  CAP_FORK_PATHS, DEAD_END_KINDS, OUTCOME_STATUSES, SHA40, SHA_ARG, STOP_RUN_RE,
  appendOutcomeLocal, captureRevisionFingerprint, gitOut, guardBaseNotStopped,
  isAncestorCommit, isCleanBaseMergeDescendant, isOutcomeClosed, isSafeGitArg,
  isSyntheticBranch, isUnmergedAncestor, latestStoppedHeadOnBranch, listRepoOutcomesStrict,
  locateOutcome, outcomeErr, readJsonlStrict, readOutcomeRowsFromLoc, readOutcomeRowsStrict,
  recordRevisions, resolveBaseCommitCached, resolveOutcomeBase, samePatchFingerprint,
  scanOutcomeFields, withOutcomeWriteLocks, writeMirrorAtomic,
  type CapForkPath, type DeadEndCondition, type OutcomeDispatchGuard, type OutcomeDispatchGuardOpts,
  type OutcomeInput, type OutcomeLocation, type OutcomeRecord, type OutcomeStatus, type RevisionFingerprint,
} from './outcome-lifecycle-store';
export {
  CAP_FORK_PATHS, DEAD_END_KINDS, OUTCOME_NEXT_CUE, OUTCOME_STATUSES, captureRevisionFingerprint,
  effectiveLatestOutcome, effectiveParentState, hasRepoOutcomes, isCleanBaseMergeDescendant,
  isOutcomeClosed, isSyntheticBranch, listRepoOutcomesStrict, locateOutcome, locateOutcomesRoot,
  outcomesDirSignature, readOutcomeRowsStrict, recordRevisions, resolveOutcomeBase, samePatchFingerprint,
  type CapForkPath, type DeadEndCondition, type OutcomeDispatchGuard, type OutcomeDispatchGuardOpts,
  type OutcomeInput, type OutcomeLocation, type OutcomeRecord, type OutcomeStatus, type RevisionFingerprint,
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

function countDistinctFailedMechanisms(
  existing: readonly OutcomeRecord[],
  closeStopKind?: 'code' | 'plan',
  closeIsPlanOnly = false,
): number {
  const hasCodeGoal = closeStopKind === 'code'
    || (!closeIsPlanOnly && closeStopKind !== 'plan')
    || existing.some(r => r.outcome_status === 'implementation_rejected' && r.revision.head !== 'plan-only');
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
  closeIsPlanOnly: boolean,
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
    const distinct = countDistinctFailedMechanisms(existing, input.stopKind, closeIsPlanOnly);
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
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo) return baseInfo;
  const th = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])?.toLowerCase();
  if (!th || !SHA40.test(th)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `unable to resolve --target-head commit ${JSON.stringify(raw)} in this repository`);
  }
  const explicitBranch = input.branch?.trim();
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branchName = explicitBranch || currentBranch;
  if (branchName && branchName === baseInfo.resolvedBase) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `refusing Path A on base branch ${baseInfo.resolvedBase}; pass --branch <feature-branch>`);
  }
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
  if (!branchTip || !SHA40.test(branchTip)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', 'unable to resolve branch tip commit for path_a_ruled_finish');
  }
  const tipMb = gitOut(repoRoot, ['merge-base', baseInfo.baseRef, branchTip])?.toLowerCase();
  if (branchTip === baseInfo.baseCommit || (tipMb && tipMb === branchTip)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `branch tip ${branchTip.slice(0, 12)} has no commits ahead of ${baseInfo.resolvedBase}; commit ruled edits on the stopped branch first`);
  }
  if (branchTip !== th && !isAncestorCommit(repoRoot, th, branchTip)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `--target-head ${th.slice(0, 12)} is not on target branch tip ${branchTip.slice(0, 12)}; commit ruled edits on the target branch first`);
  }
  const thMb = gitOut(repoRoot, ['merge-base', baseInfo.baseRef, th])?.toLowerCase();
  if (th === baseInfo.baseCommit || (thMb && thMb === th)) {
    return outcomeErr('OUTCOME_RECORD_INVALID', `--target-head ${th.slice(0, 12)} is already on base ${baseInfo.resolvedBase}`);
  }
  return th;
}

function captureStoppedRevision(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  rev: RevisionFingerprint,
  targetHead: string,
): RevisionFingerprint | undefined | RecordError {
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return undefined;
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo) return undefined;
  const rawStopped = input.stoppedHead?.trim();
  let stoppedHead: string | undefined;
  if (rawStopped) {
    if (!isSafeGitArg(rawStopped) || !SHA_ARG.test(rawStopped)) {
      return outcomeErr('OUTCOME_RECORD_INVALID', `invalid --stopped-head ${JSON.stringify(rawStopped)}; expected a 7-64 hex commit SHA`);
    }
    const sh = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${rawStopped}^{commit}`])?.toLowerCase();
    if (!sh || !SHA40.test(sh)) {
      return outcomeErr('OUTCOME_RECORD_INVALID', `unable to resolve --stopped-head commit ${JSON.stringify(rawStopped)} in this repository`);
    }
    if (sh !== targetHead) {
      if (!isAncestorCommit(repoRoot, sh, targetHead)) {
        return outcomeErr('OUTCOME_RECORD_INVALID', `--stopped-head ${sh.slice(0, 12)} is not an ancestor of --target-head ${targetHead.slice(0, 12)}`);
      }
      stoppedHead = sh;
    }
  } else {
    const logged = latestStoppedHeadOnBranch(cwd, env, rev.branch);
    if (logged && logged !== targetHead && isUnmergedAncestor(repoRoot, baseInfo.baseCommit, logged, targetHead)) {
      stoppedHead = logged;
    } else {
      const parent = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${targetHead}^1^{commit}`])?.toLowerCase();
      if (parent && SHA40.test(parent) && parent !== targetHead && !isAncestorCommit(repoRoot, parent, baseInfo.baseCommit)) {
        stoppedHead = parent;
      }
    }
  }
  if (!stoppedHead) return undefined;
  const fp = captureRevisionFingerprint(cwd, {
    base: input.base, branch: rev.branch, head: stoppedHead,
    rounds: rev.rounds, cap: rev.cap, stopRun: rev.stop_run, prNumber: rev.pr_number,
    needFullPatch: true, requireNonEmptyBranch: true, refuseBaseBranch: true,
  });
  if ('code' in fp) return rawStopped ? fp : undefined;
  return fp;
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
  const allowPlanDowngrade = !explicitBranch && input.stopKind !== 'code';
  if (allowPlanDowngrade && !('code' in baseInfo)) {
    const head = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase();
    const mb = head ? gitOut(repoRoot, ['merge-base', baseInfo.baseRef, head])?.toLowerCase() : null;
    const headTree = head ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
    const mbTree = mb ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${mb}^{tree}`])?.toLowerCase() : null;
    if (currentBranch === baseInfo.resolvedBase || (head && mb && head === mb) || (headTree && mbTree && headTree === mbTree)) {
      return captureRevisionFingerprint(cwd, { stopKind: 'plan', rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber });
    }
  }
  const fp = captureRevisionFingerprint(cwd, {
    stopKind: input.stopKind, base: input.base, branch: explicitBranch,
    rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber,
    requireNonEmptyBranch: true,
  });
  if ('code' in fp && allowPlanDowngrade && fp.message.includes('no net diff')) {
    return captureRevisionFingerprint(cwd, { stopKind: 'plan', rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber });
  }
  return fp;
}

function validateRecordInputs(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  now: Date,
): RecordError | {
  status: OutcomeStatus; forkPath: CapForkPath; parent_state: 'open' | 'closed';
  owner: string; evidence: string; stopRun?: string; mechanism?: string; nextStep?: string;
  writeup?: string; next_checkpoint_utc?: string; target_head?: string;
  rev: RevisionFingerprint; stopped_rev?: RevisionFingerprint;
} {
  const status = input.status.trim() as OutcomeStatus, forkPath = input.path.trim() as CapForkPath;
  if (!OUTCOME_STATUSES.includes(status)) return outcomeErr('OUTCOME_RECORD_INVALID', `--status must be one of ${OUTCOME_STATUSES.join('|')}`);
  if (!CAP_FORK_PATHS.includes(forkPath)) return outcomeErr('OUTCOME_RECORD_INVALID', `--path must be one of ${CAP_FORK_PATHS.join('|')}`);
  if ((status === 'objective_invalidated') !== (forkPath === 'path_c_abandon_supersede')) return outcomeErr('OUTCOME_ABANDON_UNAPPROVED', 'objective_invalidated and path_c_abandon_supersede must be paired together');
  if (status === 'temporarily_blocked' && forkPath === 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', 'temporarily_blocked cannot use path_a_ruled_finish (Path A applies only to cap-stopped implementation_rejected branches)');
  if (input.stopKind === 'plan' && forkPath === 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', 'path_a_ruled_finish applies only to code branches, not --stop-kind plan');
  if (input.targetHead !== undefined && forkPath !== 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', '--target-head is only valid with --path path_a_ruled_finish');
  if (input.stoppedHead !== undefined && forkPath !== 'path_a_ruled_finish') return outcomeErr('OUTCOME_RECORD_INVALID', '--stopped-head is only valid with --path path_a_ruled_finish');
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
  let stopped_rev: RevisionFingerprint | undefined;
  if (forkPath === 'path_a_ruled_finish' && target_head) {
    const sr = captureStoppedRevision(cwd, env, input, rev, target_head);
    if (sr && 'code' in sr) return sr;
    stopped_rev = sr;
  }
  return { status, forkPath, parent_state, owner, evidence, stopRun, mechanism, nextStep, writeup, next_checkpoint_utc, target_head, rev, stopped_rev };
}

function guardPathARecordWrite(
  cwd: string,
  env: Env,
  rev: RevisionFingerprint,
  targetHead: string,
): RecordError | null {
  const repoAll = listRepoOutcomesStrict(cwd, env);
  if (repoAll.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read repo outcomes: ${repoAll.error}`);
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const baseCache = new Map<string, string | undefined>();
  const closedAll = new Set(repoAll.rows.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
  const codeRows = repoAll.rows.filter(r => r.revision.head !== 'plan-only');

  const relatesToTarget = (r: OutcomeRecord): boolean => {
    if (r.revision.branch === rev.branch) return true;
    const rBase = repoRoot ? resolveBaseCommitCached(repoRoot, r.revision.base_ref, baseCache) : undefined;
    for (const rv of recordRevisions(r)) {
      if (repoRoot && rBase && isAncestorCommit(repoRoot, rv.head, rBase)) continue;
      if (repoRoot && isUnmergedAncestor(repoRoot, rBase, rv.head, targetHead)) return true;
      if (samePatchFingerprint(rev, rv)) return true;
    }
    if (repoRoot && r.target_head && isUnmergedAncestor(repoRoot, rBase, r.target_head, targetHead)) return true;
    return false;
  };

  for (const r of codeRows) {
    const isClosed = closedAll.has(r.parent_outcome_id) || r.outcome_status === 'objective_invalidated';
    if (isClosed && relatesToTarget(r)) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${rev.branch} matches or descends from closed parent ${r.parent_outcome_id} (objective_invalidated); cannot open a new Path A finish`);
    }
    if (r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && relatesToTarget(r)) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${rev.branch} matches or descends from branch ${r.revision.branch} already retired for Path B (parent=${r.parent_outcome_id}); cannot record Path A`);
    }
    if (r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch !== rev.branch && relatesToTarget(r)) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${rev.branch} clones or descends from existing Path A branch ${r.revision.branch} (parent=${r.parent_outcome_id}); cannot open a second Path A finish on a clone`);
    }
  }
  const priorA = codeRows.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === rev.branch);
  const conflict = priorA.find(r => (r.target_head ?? r.revision.head).toLowerCase() !== targetHead.toLowerCase());
  if (conflict) {
    return outcomeErr('OUTCOME_PATH_A_EXHAUSTED', `branch ${rev.branch} already used its single Path A surgical finish (${(conflict.target_head ?? conflict.revision.head).slice(0, 12)}); retire the PR and take Path B or Path C`);
  }
  return null;
}

export function recordOutcome(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  now = new Date(),
): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: RecordError } | RecordError {
  const parentId = input.parentId.trim(), loc = locateOutcome(cwd, env, parentId, true);
  if ('code' in loc) return loc;
  const v = validateRecordInputs(cwd, env, input, now);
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
      const c = validateClosure(cwd, input, existing, v.rev.head === 'plan-only');
      if ('code' in c) return c;
      closure = c;
    }
    if (v.parent_state === 'open' && v.forkPath === 'path_a_ruled_finish' && v.target_head) {
      const paErr = guardPathARecordWrite(cwd, env, v.rev, v.target_head);
      if (paErr) return paErr;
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
      v.target_head ?? '', v.stopped_rev?.head ?? '', v.writeup ?? '', closure?.rationale ?? '', closure?.authority ?? '', closure?.words ?? '',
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
      ...(closure ?? {}), revision: v.rev, ...(v.stopped_rev ? { stopped_revision: v.stopped_rev } : {}),
    };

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
    if (!localRead.rows.some(r => r.id === record.id)) {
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
  const needFullPatch = allStopped.some(r => recordRevisions(r).some(rv => rv.product_patch_id === 'none' && !!rv.full_patch_id));
  const cur = captureRevisionFingerprint(cwd, { base: opts.base, branch: opts.branch, needFullPatch, refuseBaseBranch: true });
  if ('code' in cur) return cur;
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const baseInfo = repoRoot ? resolveOutcomeBase(repoRoot, opts.base) : null;
  const baseCommit = baseInfo && !('code' in baseInfo) ? baseInfo.baseCommit : undefined;
  const resolvedBase = baseInfo && !('code' in baseInfo) ? baseInfo.resolvedBase : undefined;
  const baseCache = new Map<string, string | undefined>();
  const baseErr = guardBaseNotStopped(repoRoot, resolvedBase, baseCommit, allStopped, baseCache);
  if (baseErr) return baseErr;

  const curHasDiff = cur.head !== baseCommit && (cur.product_patch_id !== 'none' || !!cur.full_patch_id);
  const fpByBase = new Map<string, RevisionFingerprint | RecordError>();
  if (resolvedBase) fpByBase.set(resolvedBase, cur);

  for (const r of allStopped) {
    if (r.revision.branch === cur.branch) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `cannot run Path B on stopped or closed branch ${cur.branch} (parent=${r.parent_outcome_id}); retire the PR and start a fresh branch`);
    }
    const rBaseCommit = repoRoot ? resolveBaseCommitCached(repoRoot, r.revision.base_ref, baseCache) : undefined;
    for (const rv of recordRevisions(r)) {
      if (repoRoot && (isUnmergedAncestor(repoRoot, baseCommit, rv.head, cur.head) || (rBaseCommit ? isUnmergedAncestor(repoRoot, rBaseCommit, rv.head, cur.head) : false))) {
        return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} descends from stopped/closed commit ${rv.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); start a fresh branch from base`);
      }
      if (!curHasDiff) continue;
      if (repoRoot && ((baseCommit && isAncestorCommit(repoRoot, rv.head, baseCommit)) || (rBaseCommit && isAncestorCommit(repoRoot, rv.head, rBaseCommit)))) continue;
      const targetBase = r.revision.base_ref ?? resolvedBase;
      let cmpCur: RevisionFingerprint | RecordError = cur;
      if (targetBase && targetBase !== resolvedBase) {
        if (!fpByBase.has(targetBase)) {
          fpByBase.set(targetBase, captureRevisionFingerprint(cwd, { base: targetBase, branch: opts.branch, head: cur.head, needFullPatch }));
        }
        cmpCur = fpByBase.get(targetBase)!;
      }
      if (!('code' in cmpCur) && samePatchFingerprint(cmpCur, rv)) {
        return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} carries the same tree or patch-id as stopped/closed revision ${rv.head.slice(0, 12)} under ${r.parent_outcome_id}; opening a fresh PR with identical code cannot reset the two-round cap`);
      }
    }
    if (repoRoot && r.target_head && (isUnmergedAncestor(repoRoot, baseCommit, r.target_head, cur.head) || (rBaseCommit ? isUnmergedAncestor(repoRoot, rBaseCommit, r.target_head, cur.head) : false))) {
      return outcomeErr('OUTCOME_CAP_RESET_REFUSED', `branch ${cur.branch} descends from Path A target ${r.target_head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); start a fresh branch from base`);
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
  retiredBranches: Set<string>,
  branch: string,
  rev: { head: string; tree: string },
): OutcomeDispatchGuard | null {
  const otherCode = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && r.revision.branch !== branch
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  for (const r of otherCode) {
    const target = r.target_head ?? r.revision.head;
    const isOpenA = r.outcome_status === 'implementation_rejected'
      && r.path === 'path_a_ruled_finish'
      && !closedParents.has(r.parent_outcome_id)
      && !retiredBranches.has(r.revision.branch);
    const revs = recordRevisions(r);
    if (isOpenA) {
      if (rev.head.toLowerCase() !== target.toLowerCase() && isUnmergedAncestor(cwd, baseCommit, target, rev.head)) {
        return guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} (${rev.head.slice(0, 12)}) descends from Path A target ${target.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); retire the PR for Path B or close with Path C`,
          branch, rev,
          `OUTCOME_NEXT: Path B (start a fresh branch from base and verify via gstack-approvals outcome check-retry --parent ${r.parent_outcome_id}) | Path C (explicit close via gstack-approvals outcome close)`);
      }
      const stoppedHit = revs.find(rv => rv.head.toLowerCase() !== target.toLowerCase() && isUnmergedAncestor(cwd, baseCommit, rv.head, rev.head));
      if (stoppedHit) {
        return guardBlock('OUTCOME_CAP_RESET_REFUSED',
          `OUTCOME_CAP_RESET_REFUSED: branch ${branch} (${rev.head.slice(0, 12)}) descends from cap-stopped revision ${stoppedHit.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`,
          branch, rev);
      }
      continue;
    }
    const ancHit = revs.find(rv => isUnmergedAncestor(cwd, baseCommit, rv.head, rev.head));
    if (ancHit || (r.target_head ? isUnmergedAncestor(cwd, baseCommit, r.target_head, rev.head) : false)) {
      return guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: branch ${branch} (${rev.head.slice(0, 12)}) descends from retired/closed revision ${(ancHit?.head ?? r.revision.head).slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`,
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
  retiredBranches: Set<string>,
  branch: string,
  rev: { head: string; tree: string; wtree?: string },
  opts: OutcomeDispatchGuardOpts,
  commitLocal: boolean,
): { blocked: OutcomeDispatchGuard | null; matchedOpenARecordIds: Set<string> } {
  const matchedOpenARecordIds = new Set<string>();
  const retiredB = outcomes.find(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && r.revision.head !== 'plan-only' && r.revision.branch === branch);
  if (retiredB) {
    return {
      blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: branch ${branch} was retired for Path B under parent=${retiredB.parent_outcome_id} (rejected revision ${retiredB.revision.head.slice(0, 12)}); start a fresh branch instead of continuing on the retired branch`,
        branch, rev,
        `OUTCOME_NEXT: start a fresh branch with a distinct mechanism backed by the preserved reproducer (${retiredB.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${retiredB.parent_outcome_id}`),
      matchedOpenARecordIds,
    };
  }
  const closedCode = outcomes.find(r =>
    r.revision.head !== 'plan-only' && r.revision.branch === branch
    && (r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  if (closedCode) {
    return {
      blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: branch ${branch} belongs to closed parent ${closedCode.parent_outcome_id} (objective_invalidated); closed code branches cannot dispatch or ship`,
        branch, rev),
      matchedOpenARecordIds,
    };
  }
  const priorA = outcomes.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === branch);
  if (priorA.length) {
    const first = priorA[0]!;
    const firstTarget = first.target_head ?? first.revision.head;
    const pinnedBase = first.revision.base_ref ?? opts.base;
    const targetCheck = isCleanBaseMergeDescendant(cwd, pinnedBase, firstTarget, rev.head, rev.wtree);
    if (!targetCheck.ok) {
      return {
        blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} already used its single Path A surgical finish at ${firstTarget.slice(0, 12)} (parent=${first.parent_outcome_id}; ${targetCheck.why}); retire the PR for Path B or close with Path C`,
          branch, rev,
          `OUTCOME_NEXT: Path B (retire PR + reproducer-first retry via gstack-approvals outcome check-retry --parent ${first.parent_outcome_id}) | Path C (explicit close via gstack-approvals outcome close)`),
        matchedOpenARecordIds,
      };
    }
    const badStep = pathABlockedStep(opts);
    if (badStep) {
      return {
        blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: branch ${branch} is pinned to a single Path A ruled-edits finish (parent=${first.parent_outcome_id}); step ${badStep} is refused so Path A cannot start a third automated review round`,
          branch, rev, 'OUTCOME_NEXT: finish Path A via narrow ruled-edits (targeted/done) or retire for Path B / close via Path C'),
        matchedOpenARecordIds,
      };
    }
    for (const r of priorA) matchedOpenARecordIds.add(r.id);
  }
  if (commitLocal) {
    const ancBlock = guardAncestryOnOtherBranch(cwd, baseCommit, outcomes, closedParents, retiredBranches, branch, rev);
    if (ancBlock) return { blocked: ancBlock, matchedOpenARecordIds };
  }
  return { blocked: null, matchedOpenARecordIds };
}

function guardUnknownBranch(
  cwd: string,
  baseCommit: string | undefined,
  outcomes: OutcomeRecord[],
  closedParents: Set<string>,
  retiredBranches: Set<string>,
  rev: { head: string; tree: string; wtree?: string },
  opts: OutcomeDispatchGuardOpts,
  commitLocal: boolean,
): { blocked: OutcomeDispatchGuard | null; matchedOpenARecordIds: Set<string> } {
  const matchedOpenARecordIds = new Set<string>();
  const codeScoped = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  if (!codeScoped.length) return { blocked: null, matchedOpenARecordIds };
  if (!commitLocal) {
    return {
      blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
        `OUTCOME_CAP_RESET_REFUSED: cannot verify commit ${rev.head.slice(0, 12)} without a branch name while repository outcomes exist; check out the branch or fetch the commit`,
        undefined, rev),
      matchedOpenARecordIds,
    };
  }
  const openA = codeScoped.filter(r =>
    r.outcome_status === 'implementation_rejected'
    && r.path === 'path_a_ruled_finish'
    && !closedParents.has(r.parent_outcome_id)
    && !retiredBranches.has(r.revision.branch));
  for (const r of openA) {
    const firstTarget = r.target_head ?? r.revision.head;
    const pinnedBase = r.revision.base_ref ?? opts.base;
    if (isCleanBaseMergeDescendant(cwd, pinnedBase, firstTarget, rev.head, rev.wtree).ok) {
      const badStep = pathABlockedStep(opts);
      if (badStep) {
        return {
          blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
            `OUTCOME_PATH_A_EXHAUSTED: commit ${rev.head.slice(0, 12)} is pinned to a single Path A ruled-edits finish (parent=${r.parent_outcome_id}); step ${badStep} is refused`,
            undefined, rev),
          matchedOpenARecordIds,
        };
      }
      matchedOpenARecordIds.add(r.id);
    } else if (isUnmergedAncestor(cwd, baseCommit, firstTarget, rev.head)
      || recordRevisions(r).some(rv => isUnmergedAncestor(cwd, baseCommit, rv.head, rev.head))) {
      return {
        blocked: guardBlock('OUTCOME_PATH_A_EXHAUSTED',
          `OUTCOME_PATH_A_EXHAUSTED: commit ${rev.head.slice(0, 12)} extends or repeats Path A revision ${firstTarget.slice(0, 12)} (parent=${r.parent_outcome_id}); retire the PR for Path B or close with Path C`,
          undefined, rev),
        matchedOpenARecordIds,
      };
    }
  }
  for (const r of codeScoped) {
    if (matchedOpenARecordIds.has(r.id)) continue;
    const ancHit = recordRevisions(r).find(rv => isUnmergedAncestor(cwd, baseCommit, rv.head, rev.head));
    if (ancHit || (r.target_head ? isUnmergedAncestor(cwd, baseCommit, r.target_head, rev.head) : false)) {
      return {
        blocked: guardBlock('OUTCOME_CAP_RESET_REFUSED',
          `OUTCOME_CAP_RESET_REFUSED: commit ${rev.head.slice(0, 12)} descends from retired/closed revision ${(ancHit?.head ?? r.revision.head).slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id})`,
          undefined, rev),
        matchedOpenARecordIds,
      };
    }
  }
  return { blocked: null, matchedOpenARecordIds };
}

function guardPatchClones(
  cwd: string,
  repoRoot: string | null,
  baseCommit: string | undefined,
  otherStopped: OutcomeRecord[],
  branch: string | undefined,
  rev: { head: string; tree: string },
  opts: OutcomeDispatchGuardOpts,
  baseCache: Map<string, string | undefined>,
): OutcomeDispatchGuard {
  const needFullPatch = otherStopped.some(r => recordRevisions(r).some(rv => rv.product_patch_id === 'none' && !!rv.full_patch_id));
  const fpByBase = new Map<string, RevisionFingerprint | RecordError>();
  const getFp = (baseName: string | undefined): RevisionFingerprint | RecordError => {
    const key = baseName ?? '__default__';
    if (!fpByBase.has(key)) fpByBase.set(key, captureRevisionFingerprint(cwd, { base: baseName, branch, head: rev.head, needFullPatch }));
    return fpByBase.get(key)!;
  };
  for (const r of otherStopped) {
    const rBaseName = r.revision.base_ref ?? opts.base;
    const rBaseCommit = repoRoot ? resolveBaseCommitCached(repoRoot, r.revision.base_ref, baseCache) : undefined;
    for (const rv of recordRevisions(r)) {
      if (repoRoot && ((baseCommit && isAncestorCommit(repoRoot, rv.head, baseCommit)) || (rBaseCommit && isAncestorCommit(repoRoot, rv.head, rBaseCommit)))) {
        continue;
      }
      if (baseCommit && rev.head.toLowerCase() === baseCommit.toLowerCase()) continue;
      let matched = SHA40.test(rv.tree) && SHA40.test(rev.tree) && rv.tree.toLowerCase() === rev.tree.toLowerCase();
      if (!matched && (SHA40.test(rv.product_patch_id) || (rv.product_patch_id === 'none' && !!rv.full_patch_id))) {
        const liveFp = getFp(rBaseName);
        if ('code' in liveFp) {
          return guardBlock('OUTCOME_CAP_RESET_REFUSED',
            `OUTCOME_CAP_RESET_REFUSED: unable to verify branch ${branch ?? 'unknown'} (${rev.head.slice(0, 12)}) against rejected revision ${rv.head.slice(0, 12)} (parent=${r.parent_outcome_id}): ${liveFp.message}`,
            branch, rev,
            `OUTCOME_NEXT: fetch the base branch or pass a valid --base so cap-reset verification can run against parent=${r.parent_outcome_id}`);
        }
        if (liveFp.product_patch_id === 'none' && !liveFp.full_patch_id) continue;
        matched = samePatchFingerprint(liveFp, rv);
      }
      if (matched) {
        return guardBlock('OUTCOME_CAP_RESET_REFUSED',
          `OUTCOME_CAP_RESET_REFUSED: branch ${branch ?? 'unknown'} (${rev.head.slice(0, 12)}) matches stopped/closed revision ${rv.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); fresh PRs with the same code cannot reset the two-round cap`,
          branch, rev,
          `OUTCOME_NEXT: implement a distinct mechanism backed by the preserved reproducer (${r.preserved_evidence_ref}) and verify with gstack-approvals outcome check-retry --parent ${r.parent_outcome_id}`);
      }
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
  const retiredBranches = new Set(outcomes.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && r.revision.head !== 'plan-only').map(r => r.revision.branch));
  const branch = isSyntheticBranch(rev.branch) ? undefined : rev.branch!.trim();
  const commitLocal = SHA40.test(rev.head) && Boolean(gitOut(cwd, ['rev-parse', '--verify', '--quiet', `${rev.head}^{commit}`]));
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  const baseInfo = repoRoot ? resolveOutcomeBase(repoRoot, opts.base) : null;
  if (opts.base !== undefined && baseInfo && 'code' in baseInfo) {
    return guardBlock('OUTCOME_CAP_RESET_REFUSED',
      `OUTCOME_CAP_RESET_REFUSED: unable to verify branch ${branch ?? 'unknown'} (${rev.head.slice(0, 12)}) against repository outcomes: ${baseInfo.message}`,
      rev.branch, rev, 'OUTCOME_NEXT: fetch the base branch or pass a valid --base so cap-reset verification can run');
  }
  const baseCommit = baseInfo && !('code' in baseInfo) ? baseInfo.baseCommit : undefined;
  const resolvedBase = baseInfo && !('code' in baseInfo) ? baseInfo.resolvedBase : undefined;
  const baseCache = new Map<string, string | undefined>();

  const stoppedCode = outcomes.filter(r =>
    r.revision.head !== 'plan-only'
    && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedParents.has(r.parent_outcome_id)));
  const baseErr = guardBaseNotStopped(repoRoot, resolvedBase, baseCommit, stoppedCode, baseCache);
  if (baseErr) {
    return guardBlock('OUTCOME_CAP_RESET_REFUSED', `OUTCOME_CAP_RESET_REFUSED: ${baseErr.message}`, rev.branch, rev);
  }

  let matchedOpenARecordIds = new Set<string>();
  if (branch) {
    const res = guardKnownBranch(cwd, baseCommit, outcomes, closedParents, retiredBranches, branch, rev, opts, commitLocal);
    if (res.blocked) return res.blocked;
    matchedOpenARecordIds = res.matchedOpenARecordIds;
  } else {
    const res = guardUnknownBranch(cwd, baseCommit, outcomes, closedParents, retiredBranches, rev, opts, commitLocal);
    if (res.blocked) return res.blocked;
    matchedOpenARecordIds = res.matchedOpenARecordIds;
  }

  const otherStopped = stoppedCode.filter(r => !matchedOpenARecordIds.has(r.id));
  return guardPatchClones(cwd, repoRoot, baseCommit, otherStopped, branch, rev, opts, baseCache);
}
