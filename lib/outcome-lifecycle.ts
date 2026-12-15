/**
 * outcome-lifecycle — Two-Level Anti-Shelving Lifecycle helper (Layer 1A: local store & CLI).
 * Stores parent outcomes under <stateRoot>/projects/<slug>/outcomes/<key>.jsonl (mirrored on Capy),
 * enforcing 3-state stops, <= 1 Path A finish, fresh-PR cap-reset checks, and explicit Path C authority.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { Env } from './approval-record';
import { ONE_LINE } from './gate-dispositions';
import { isGstackActor, openShipRun, OWNER_REF, OWNER_REF_SHAPE } from './ruled-notes';
import {
  CAP_FORK_PATHS, DEAD_END_KINDS, OUTCOME_STATUSES, SHA40, SHA_ARG, STOP_RUN_RE,
  appendOutcomeLocal, captureRevisionFingerprint, gitOut, guardBaseNotStopped,
  isAncestorCommit, isOutcomeClosed, isSafeGitArg, isSyntheticBranch, isUnmergedAncestor,
  latestStoppedHeadOnBranch, listRepoOutcomesStrict, locateOutcome, outcomeErr,
  readJsonlStrict, readOutcomeRowsFromLoc, readOutcomeRowsStrict, recordRevisions,
  resolveOutcomeBase, samePatchFingerprint, scanOutcomeFields, withOutcomeWriteLocks,
  writeMirrorAtomic, effectiveLatestOutcome, effectiveParentState,
  type CapForkPath, type DeadEndCondition, type OutcomeError, type OutcomeInput,
  type OutcomeLocation, type OutcomeReason, type OutcomeRecord, type OutcomeStatus,
  type ResolvedBaseInfo, type RevisionFingerprint,
} from './outcome-lifecycle-store';

export {
  CAP_FORK_PATHS, DEAD_END_KINDS, OUTCOME_STATUSES, captureRevisionFingerprint,
  effectiveLatestOutcome, effectiveParentState, isOutcomeClosed, isSyntheticBranch,
  listRepoOutcomesStrict, locateOutcome, locateOutcomesRoot, readOutcomeRowsStrict,
  recordRevisions, resolveOutcomeBase, samePatchFingerprint,
  type CapForkPath, type DeadEndCondition, type OutcomeError, type OutcomeInput,
  type OutcomeLocation, type OutcomeReason, type OutcomeRecord, type OutcomeStatus,
  type ResolvedBaseInfo, type RevisionFingerprint,
} from './outcome-lifecycle-store';

export interface ParentOutcomeSummary {
  parent_outcome_id: string;
  parent_state: 'open' | 'closed';
  latest: OutcomeRecord;
  rows: number;
}

const PLACEHOLDER = /^(none|n\/a|na|tbd|todo|unassigned|unknown|-+)$/i;
const ISO_TZ = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const MAX_CHECKPOINT_DAYS = 90;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const optLine = (name: string, v: string | undefined, cap = 300): OutcomeError | null =>
  v && (!ONE_LINE.test(v.trim()) || v.trim().length > cap)
    ? outcomeErr('APPROVAL_RECORD_INVALID', `--${name} must be one line <= ${cap} chars`, 'outcome_record_invalid')
    : null;

function canonicalBaseOrUndefined(repoRoot: string | null): ResolvedBaseInfo | undefined {
  if (!repoRoot) return undefined;
  const info = resolveOutcomeBase(repoRoot);
  return 'code' in info ? undefined : info;
}

function validCheckpoint(raw: string | undefined, now: Date): string | OutcomeError {
  const s = (raw ?? '').trim();
  const m = ISO_TZ.exec(s);
  if (!m) {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--checkpoint must be a future ISO-8601 timestamp with timezone (e.g. 2026-12-20T18:00:00Z)', 'outcome_record_invalid');
  }
  const [y, mo, d] = m[1]!.split('-').map(Number);
  if (new Date(Date.UTC(y!, mo! - 1, d!)).toISOString().slice(0, 10) !== m[1]) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--checkpoint is not a real calendar date: ${s}`, 'outcome_record_invalid');
  }
  const ts = Date.parse(s);
  if (!Number.isFinite(ts) || ts <= now.getTime()) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--checkpoint must be strictly in the future (got ${s})`, 'outcome_record_invalid');
  }
  if (ts > now.getTime() + MAX_CHECKPOINT_DAYS * 86_400_000) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--checkpoint exceeds ${MAX_CHECKPOINT_DAYS}-day bound (prevents disguised silent shelving): ${s}`, 'outcome_record_invalid');
  }
  return new Date(ts).toISOString();
}

function recordsOverlapAttempt(
  a: OutcomeRecord,
  b: OutcomeRecord,
  repoRoot: string | null,
  canonicalBase: ResolvedBaseInfo | undefined,
  canonCache: Map<string, RevisionFingerprint | null>,
): boolean {
  if (!isSyntheticBranch(a.revision.branch) && a.revision.branch === b.revision.branch) return true;
  const canonicalCommit = canonicalBase?.baseCommit;
  const canonFp = (head: string): RevisionFingerprint | null => {
    if (!repoRoot || !canonicalBase) return null;
    const k = head.toLowerCase();
    if (canonCache.has(k)) return canonCache.get(k)!;
    const r = captureRevisionFingerprint(repoRoot, { base: canonicalBase.baseRef, head: k, needFullPatch: true });
    const val = 'code' in r ? null : r;
    canonCache.set(k, val);
    return val;
  };
  for (const ra of recordRevisions(a)) {
    for (const rb of recordRevisions(b)) {
      if (samePatchFingerprint(ra, rb)) return true;
      if (ra.head !== 'plan-only' && rb.head !== 'plan-only') {
        if (ra.head.toLowerCase() === rb.head.toLowerCase()) return true;
        if (repoRoot && (isUnmergedAncestor(repoRoot, canonicalCommit, ra.head, rb.head)
          || isUnmergedAncestor(repoRoot, canonicalCommit, rb.head, ra.head))) {
          return true;
        }
        const ca = canonFp(ra.head);
        const cb = canonFp(rb.head);
        if (ca && cb && (ca.product_patch_id !== 'none' || !!ca.full_patch_id) && samePatchFingerprint(ca, cb)) return true;
      }
    }
  }
  return false;
}

function countDistinctFailedMechanisms(
  existing: readonly OutcomeRecord[],
  closeStopKind: 'code' | 'plan' | undefined,
  closeIsPlanOnly: boolean,
  repoRoot: string | null,
  canonicalBase: ResolvedBaseInfo | undefined,
): number {
  const hasCodeGoal = closeStopKind === 'code'
    || (!closeIsPlanOnly && closeStopKind !== 'plan')
    || existing.some(r => r.revision.head !== 'plan-only');
  const accepted: OutcomeRecord[] = [];
  const seenMechanisms = new Set<string>();
  const seenPlanEvidence = new Set<string>();
  const canonCache = new Map<string, RevisionFingerprint | null>();
  for (const r of existing) {
    if (r.outcome_status !== 'implementation_rejected') continue;
    const mech = r.mechanism ? norm(r.mechanism) : '';
    if (!mech || PLACEHOLDER.test(mech) || seenMechanisms.has(mech)) continue;
    if (r.revision.head === 'plan-only') {
      if (hasCodeGoal) continue;
      const ek = norm(r.preserved_evidence_ref);
      if (seenPlanEvidence.has(ek)) continue;
      seenPlanEvidence.add(ek);
    } else if (accepted.some(a => recordsOverlapAttempt(a, r, repoRoot, canonicalBase, canonCache))) {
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
  repoRoot: string | null,
  canonicalBase: ResolvedBaseInfo | undefined,
): OutcomeError | { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } {
  const rationale = (input.rationale ?? '').trim();
  const authority = (input.authority ?? '').trim();
  const words = (input.words ?? '').trim();
  const deadEnd = (input.deadEnd ?? '').trim();
  const ownerRef = input.ownerRef?.trim();
  if (!rationale || PLACEHOLDER.test(rationale) || !ONE_LINE.test(rationale) || rationale.length > 500) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'Path C / objective_invalidated requires a concrete one-line --rationale (<= 500 chars)', 'outcome_abandon_unapproved');
  }
  if (!authority || PLACEHOLDER.test(authority) || !ONE_LINE.test(authority) || authority.length > 120 || isGstackActor(authority)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'Path C / objective_invalidated requires a non-gstack human or delegated Captain --authority', 'outcome_abandon_unapproved');
  }
  if (!words || !ONE_LINE.test(words) || words.length > 2000) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'Path C / objective_invalidated requires --words quoting the authorizing owner or Captain', 'outcome_abandon_unapproved');
  }
  if (ownerRef !== undefined && !OWNER_REF.test(ownerRef)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--owner-ref must match ${OWNER_REF_SHAPE}`, 'outcome_abandon_unapproved');
  }
  if (openShipRun(cwd) && !ownerRef) {
    return outcomeErr('APPROVAL_RULING_RUN_OPEN', 'cannot close a parent outcome inside an open /gstack-ship run without --owner-ref relaying explicit authority', 'outcome_abandon_unapproved');
  }
  const isSup = deadEnd.startsWith('superseded_by:');
  const supTarget = isSup ? deadEnd.slice('superseded_by:'.length) : '';
  if (!(DEAD_END_KINDS as readonly string[]).includes(deadEnd) && !(isSup && /^[A-Za-z0-9][A-Za-z0-9._#:/-]{1,119}$/.test(supTarget) && supTarget !== input.parentId.trim())) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--dead-end must be ${DEAD_END_KINDS.join('|')} or superseded_by:<other-id>`, 'outcome_abandon_unapproved');
  }
  if (deadEnd === 'two_failed_mechanisms') {
    const distinct = countDistinctFailedMechanisms(existing, input.stopKind, closeIsPlanOnly, repoRoot, canonicalBase);
    if (distinct < 2) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `--dead-end two_failed_mechanisms requires >= 2 distinct non-empty rejected mechanisms in the outcome ledger (found ${distinct})`, 'outcome_dead_end_unmet');
    }
  }
  return { rationale, authority, words, ...(ownerRef ? { owner_ref: ownerRef } : {}), dead_end_condition: deadEnd as DeadEndCondition };
}

function resolvePathATargetHead(cwd: string, input: OutcomeInput): string | OutcomeError {
  const raw = input.targetHead?.trim();
  if (!raw) {
    return outcomeErr(
      'APPROVAL_RECORD_INVALID',
      'path_a_ruled_finish requires explicit --target-head <sha> naming the committed surgical ruled-edits head (commit the narrow ruled edits first so the stopped commit is not accidentally pinned)',
      'outcome_record_invalid',
    );
  }
  if (!isSafeGitArg(raw) || !SHA_ARG.test(raw)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `invalid --target-head ${JSON.stringify(raw)}; expected a 7-64 hex commit SHA`, 'outcome_record_invalid');
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('APPROVAL_RECORD_INVALID', 'path_a_ruled_finish must run inside a git repository', 'outcome_record_invalid');
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo) return baseInfo;
  const th = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])?.toLowerCase();
  if (!th || !SHA40.test(th)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `unable to resolve --target-head commit ${JSON.stringify(raw)} in this repository`, 'outcome_record_invalid');
  }
  const explicitBranch = input.branch?.trim();
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branchName = explicitBranch || currentBranch;
  if (branchName && branchName === baseInfo.resolvedBase) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `refusing Path A on base branch ${baseInfo.resolvedBase}; pass --branch <feature-branch>`, 'outcome_record_invalid');
  }
  let branchTip: string | null = null;
  if (explicitBranch) {
    if (!isSafeGitArg(explicitBranch) || !gitOut(repoRoot, ['check-ref-format', '--branch', explicitBranch])) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `invalid branch name for --branch ${JSON.stringify(explicitBranch)}`, 'outcome_record_invalid');
    }
    const ref = [`refs/heads/${explicitBranch}`, `refs/remotes/origin/${explicitBranch}`]
      .find(r => gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${r}^{commit}`]));
    if (!ref) return outcomeErr('APPROVAL_RECORD_INVALID', `unable to resolve branch ${JSON.stringify(explicitBranch)} under refs/heads/ or refs/remotes/origin/`, 'outcome_record_invalid');
    branchTip = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])?.toLowerCase() ?? null;
  } else {
    branchTip = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase() ?? null;
  }
  if (!branchTip || !SHA40.test(branchTip)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'unable to resolve branch tip commit for path_a_ruled_finish', 'outcome_record_invalid');
  }
  const tipMb = gitOut(repoRoot, ['merge-base', baseInfo.baseRef, branchTip])?.toLowerCase();
  if (branchTip === baseInfo.baseCommit || (tipMb && tipMb === branchTip)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `branch tip ${branchTip.slice(0, 12)} has no commits ahead of ${baseInfo.resolvedBase}; commit ruled edits on the stopped branch first`, 'outcome_record_invalid');
  }
  if (branchTip !== th && !isAncestorCommit(repoRoot, th, branchTip)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--target-head ${th.slice(0, 12)} is not on target branch tip ${branchTip.slice(0, 12)}; commit ruled edits on the target branch first`, 'outcome_record_invalid');
  }
  const thMb = gitOut(repoRoot, ['merge-base', baseInfo.baseRef, th])?.toLowerCase();
  if (th === baseInfo.baseCommit || (thMb && thMb === th)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--target-head ${th.slice(0, 12)} is already on base ${baseInfo.resolvedBase}`, 'outcome_record_invalid');
  }
  return th;
}

/**
 * Capture the distinct cap-stopped revision S when the recorded commit T moved past S.
 * Uses the authoritative review-rounds ledger across all code paths (A/B/C), and on Path A
 * falls back to targetHead^1 when no local review-rounds ledger is present.
 */
function captureStoppedRevision(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  rev: RevisionFingerprint,
  forkPath: CapForkPath,
): RevisionFingerprint | undefined {
  if (rev.head === 'plan-only') return undefined;
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return undefined;
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo) return undefined;
  const canonicalBase = canonicalBaseOrUndefined(repoRoot);
  const mergedIntoBase = (sha: string) =>
    isAncestorCommit(repoRoot, sha, baseInfo.baseCommit)
    || Boolean(canonicalBase && isAncestorCommit(repoRoot, sha, canonicalBase.baseCommit));

  let stoppedHead: string | undefined;
  const logged = latestStoppedHeadOnBranch(cwd, env, rev.branch, rev.head);
  if (logged && logged !== rev.head) {
    const resolved = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${logged}^{commit}`])?.toLowerCase();
    if (resolved && SHA40.test(resolved) && !mergedIntoBase(resolved)) {
      stoppedHead = resolved;
    }
  }
  if (!stoppedHead && forkPath === 'path_a_ruled_finish') {
    const parent = gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${rev.head}^1^{commit}`])?.toLowerCase();
    if (parent && SHA40.test(parent) && parent !== rev.head && !mergedIntoBase(parent)) {
      stoppedHead = parent;
    }
  }
  if (!stoppedHead) return undefined;
  const fp = captureRevisionFingerprint(cwd, {
    base: input.base, branch: rev.branch, head: stoppedHead,
    rounds: rev.rounds, cap: rev.cap, stopRun: rev.stop_run, prNumber: rev.pr_number,
    needFullPatch: true, requireNonEmptyBranch: true, refuseBaseBranch: true,
  });
  return 'code' in fp ? undefined : fp;
}

function captureCloseRevision(cwd: string, input: OutcomeInput, stopRun: string | undefined): RevisionFingerprint | OutcomeError {
  if (input.stopKind === 'plan') {
    return captureRevisionFingerprint(cwd, { stopKind: 'plan', branch: input.branch, rounds: input.rounds ?? 0, cap: input.cap, stopRun, prNumber: input.prNumber });
  }
  const repoRoot = gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoRoot) return outcomeErr('APPROVAL_RECORD_INVALID', 'code outcome close must run inside a git repository (or pass --stop-kind plan)', 'outcome_record_invalid');
  const currentBranch = gitOut(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const explicitBranch = input.branch?.trim();
  const baseInfo = resolveOutcomeBase(repoRoot, input.base);
  if ('code' in baseInfo && input.base !== undefined) return baseInfo;
  const canonicalBase = canonicalBaseOrUndefined(repoRoot);
  const baseMatchesCanonical = Boolean(canonicalBase && (input.base === undefined || (!('code' in baseInfo) && baseInfo.baseCommit === canonicalBase.baseCommit)));
  const allowPlanDowngrade = !explicitBranch && input.stopKind !== 'code' && baseMatchesCanonical;
  if (allowPlanDowngrade && canonicalBase) {
    const head = gitOut(repoRoot, ['rev-parse', 'HEAD'])?.toLowerCase();
    const mb = head ? gitOut(repoRoot, ['merge-base', canonicalBase.baseRef, head])?.toLowerCase() : null;
    const headTree = head ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
    const mbTree = mb ? gitOut(repoRoot, ['rev-parse', '--verify', '--quiet', `${mb}^{tree}`])?.toLowerCase() : null;
    if (currentBranch === canonicalBase.resolvedBase || (head && mb && head === mb) || (headTree && mbTree && headTree === mbTree)) {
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
): OutcomeError | {
  status: OutcomeStatus; forkPath: CapForkPath; parent_state: 'open' | 'closed';
  owner: string; evidence: string; stopRun?: string; mechanism?: string; nextStep?: string;
  writeup?: string; next_checkpoint_utc?: string; target_head?: string;
  rev: RevisionFingerprint; stopped_rev?: RevisionFingerprint;
} {
  const status = input.status.trim() as OutcomeStatus;
  const forkPath = input.path.trim() as CapForkPath;
  if (!OUTCOME_STATUSES.includes(status)) return outcomeErr('APPROVAL_RECORD_INVALID', `--status must be one of ${OUTCOME_STATUSES.join('|')}`, 'outcome_record_invalid');
  if (!CAP_FORK_PATHS.includes(forkPath)) return outcomeErr('APPROVAL_RECORD_INVALID', `--path must be one of ${CAP_FORK_PATHS.join('|')}`, 'outcome_record_invalid');
  if ((status === 'objective_invalidated') !== (forkPath === 'path_c_abandon_supersede')) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'objective_invalidated and path_c_abandon_supersede must be paired together', 'outcome_abandon_unapproved');
  }
  if (status === 'temporarily_blocked' && forkPath === 'path_a_ruled_finish') {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'temporarily_blocked cannot use path_a_ruled_finish (Path A applies only to cap-stopped implementation_rejected branches)', 'outcome_record_invalid');
  }
  if (input.stopKind === 'plan' && forkPath === 'path_a_ruled_finish') {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'path_a_ruled_finish applies only to code branches, not --stop-kind plan', 'outcome_record_invalid');
  }
  if (input.targetHead !== undefined && forkPath !== 'path_a_ruled_finish') {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--target-head is only valid with --path path_a_ruled_finish', 'outcome_record_invalid');
  }
  const owner = input.owner.trim();
  const evidence = input.evidence.trim();
  if (!owner || PLACEHOLDER.test(owner) || !ONE_LINE.test(owner) || owner.length > 120 || isGstackActor(owner)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--owner must name a concrete non-gstack owner', 'outcome_record_invalid');
  }
  if (!evidence || PLACEHOLDER.test(evidence) || !ONE_LINE.test(evidence) || evidence.length > 300) {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--evidence must name a preserved commit, reproducer, failing test, or report ref', 'outcome_record_invalid');
  }
  const badInt = (n: number | undefined) => n !== undefined && (!Number.isInteger(n) || n < 0);
  if (badInt(input.rounds) || badInt(input.cap) || badInt(input.prNumber)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--pr, --rounds, and --cap must be non-negative integers', 'outcome_record_invalid');
  }
  const stopRun = input.stopRun?.trim();
  if (stopRun !== undefined && !STOP_RUN_RE.test(stopRun)) {
    return outcomeErr('APPROVAL_RECORD_INVALID', '--stop-run must be 1-120 safe identifier chars', 'outcome_record_invalid');
  }
  const optErr = optLine('mechanism', input.mechanism) ?? optLine('next-step', input.nextStep) ?? optLine('writeup', input.writeup);
  if (optErr) return optErr;
  const mechanism = input.mechanism?.trim() || undefined;
  const nextStep = input.nextStep?.trim() || undefined;
  const writeup = input.writeup?.trim() || undefined;
  if (status === 'temporarily_blocked' && (!nextStep || PLACEHOLDER.test(nextStep))) {
    return outcomeErr('APPROVAL_RECORD_INVALID', 'temporarily_blocked requires a concrete one-line --next-step describing the unblock condition', 'outcome_record_invalid');
  }
  const parent_state = status === 'objective_invalidated' ? 'closed' : 'open';
  let next_checkpoint_utc: string | undefined;
  let target_head: string | undefined;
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
  const stopped_rev = status === 'implementation_rejected' || status === 'objective_invalidated'
    ? captureStoppedRevision(cwd, env, input, rev, forkPath)
    : undefined;
  return { status, forkPath, parent_state, owner, evidence, stopRun, mechanism, nextStep, writeup, next_checkpoint_utc, target_head, rev, stopped_rev };
}

function rollbackMirror(mirror: string, prev: Buffer | null): void {
  try {
    if (prev === null) { fs.rmSync(mirror, { force: true }); return; }
    const tmp = `${mirror}.${process.pid}.${randomUUID().slice(0, 8)}.rb.tmp`;
    fs.writeFileSync(tmp, prev, { mode: 0o600 });
    fs.renameSync(tmp, mirror);
  } catch { /* best-effort rollback */ }
}

function guardPathARecordWrite(
  repoRoot: string | null,
  canonicalBaseCommit: string | undefined,
  repoRows: readonly OutcomeRecord[],
  parentId: string,
  rev: RevisionFingerprint,
  stoppedRev: RevisionFingerprint | undefined,
  targetHead: string,
  canonicalRevs: readonly RevisionFingerprint[] = [],
): OutcomeError | null {
  const closedAll = new Set(repoRows.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
  const codeRows = repoRows.filter(r => r.revision.head !== 'plan-only');
  const candidateRevs = [rev, ...(stoppedRev ? [stoppedRev] : []), ...canonicalRevs];

  const relatesToTarget = (r: OutcomeRecord, allowReverseSameParent: boolean): boolean => {
    if (r.revision.branch === rev.branch) return true;
    const sameParent = r.parent_outcome_id === parentId;
    for (const rv of recordRevisions(r)) {
      if (repoRoot && canonicalBaseCommit && isAncestorCommit(repoRoot, rv.head, canonicalBaseCommit)) continue;
      for (const cand of candidateRevs) {
        if (repoRoot && isUnmergedAncestor(repoRoot, canonicalBaseCommit, rv.head, cand.head)) return true;
        if (allowReverseSameParent && sameParent && repoRoot && isUnmergedAncestor(repoRoot, canonicalBaseCommit, cand.head, rv.head)) return true;
        if (samePatchFingerprint(cand, rv)) return true;
      }
    }
    if (repoRoot && r.target_head) {
      for (const cand of candidateRevs) {
        if (isUnmergedAncestor(repoRoot, canonicalBaseCommit, r.target_head, cand.head)) return true;
        if (allowReverseSameParent && sameParent && isUnmergedAncestor(repoRoot, canonicalBaseCommit, cand.head, r.target_head)) return true;
      }
    }
    return false;
  };

  for (const r of codeRows) {
    const isClosed = closedAll.has(r.parent_outcome_id) || r.outcome_status === 'objective_invalidated';
    if (isClosed && relatesToTarget(r, true)) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${rev.branch} matches or descends from closed parent ${r.parent_outcome_id} (objective_invalidated); cannot open a new Path A finish`, 'outcome_cap_reset_refused');
    }
    if (r.outcome_status === 'implementation_rejected' && r.path === 'path_b_reproducer_retry' && relatesToTarget(r, true)) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${rev.branch} matches or descends from branch ${r.revision.branch} already retired for Path B (parent=${r.parent_outcome_id}); cannot record Path A`, 'outcome_cap_reset_refused');
    }
    if (r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch !== rev.branch && relatesToTarget(r, true)) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${rev.branch} clones or descends from existing Path A branch ${r.revision.branch} (parent=${r.parent_outcome_id}); cannot open a second Path A finish on a clone`, 'outcome_cap_reset_refused');
    }
  }
  const priorA = codeRows.filter(r => r.outcome_status === 'implementation_rejected' && r.path === 'path_a_ruled_finish' && r.revision.branch === rev.branch);
  const conflict = priorA.find(r => (r.target_head ?? r.revision.head).toLowerCase() !== targetHead.toLowerCase());
  if (conflict) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${rev.branch} already used its single Path A surgical finish (${(conflict.target_head ?? conflict.revision.head).slice(0, 12)}); retire the PR and take Path B or Path C`, 'outcome_path_a_exhausted');
  }
  return null;
}

export function recordOutcome(
  cwd: string,
  env: Env,
  input: OutcomeInput,
  now = new Date(),
): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: OutcomeError } | OutcomeError {
  const parentId = input.parentId.trim();
  const loc = locateOutcome(cwd, env, parentId, true);
  if ('code' in loc) return loc;
  const v = validateRecordInputs(cwd, env, input, now);
  if ('code' in v) return v;

  return withOutcomeWriteLocks(cwd, loc, (): { record: OutcomeRecord; loc: OutcomeLocation; skipped: boolean; mirrorError?: OutcomeError } | OutcomeError => {
    const readExisting = readOutcomeRowsFromLoc(loc);
    if (readExisting.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read outcome ledger: ${readExisting.error}`);
    const existing = readExisting.rows;
    const closedAlready = isOutcomeClosed(existing);
    if (v.parent_state === 'open' && closedAlready) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `parent outcome ${parentId} is closed (objective_invalidated); cannot add open states without explicit owner reopen`, 'outcome_dead_end_unmet');
    }
    const hasExistingCode = existing.some(r => r.revision.head !== 'plan-only');
    if (v.parent_state === 'open' && v.status === 'implementation_rejected' && v.rev.head === 'plan-only' && hasExistingCode) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `parent outcome ${parentId} already has code revisions; --stop-kind plan cannot record an implementation_rejected attempt`, 'outcome_cap_reset_refused');
    }
    const needsGit = v.rev.head !== 'plan-only' || hasExistingCode || input.base !== undefined;
    const repoRoot = needsGit ? gitOut(cwd, ['rev-parse', '--show-toplevel']) : null;
    if (v.parent_state === 'closed' && hasExistingCode && !repoRoot) {
      return outcomeErr('APPROVAL_RECORD_INVALID', 'closing a code parent outcome requires running inside its git repository so commit lineage can be verified', 'outcome_record_invalid');
    }
    const canonicalBase = canonicalBaseOrUndefined(repoRoot);
    let closure: { rationale: string; authority: string; words: string; owner_ref?: string; dead_end_condition: DeadEndCondition } | undefined;
    if (v.parent_state === 'closed') {
      const c = validateClosure(cwd, input, existing, v.rev.head === 'plan-only', repoRoot, canonicalBase);
      if ('code' in c) return c;
      closure = c;
    }
    if (v.rev.head !== 'plan-only' || (repoRoot && input.base !== undefined)) {
      const repoAll = listRepoOutcomesStrict(cwd, env);
      if (repoAll.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read repo outcomes: ${repoAll.error}`);
      let callerBaseRes: ResolvedBaseInfo | undefined;
      if (repoRoot) {
        const res = resolveOutcomeBase(repoRoot, input.base);
        if ('code' in res) return res;
        callerBaseRes = res;
        const closedAll = new Set(repoAll.rows.filter(r => r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated').map(r => r.parent_outcome_id));
        const stoppedRows = repoAll.rows.filter(r =>
          r.revision.head !== 'plan-only'
          && (r.outcome_status === 'implementation_rejected' || r.outcome_status === 'objective_invalidated' || closedAll.has(r.parent_outcome_id)));
        const needFull = stoppedRows.some(r => recordRevisions(r).some(rv => rv.product_patch_id === 'none' && !!rv.full_patch_id));
        const baseErr = guardBaseNotStopped(repoRoot, callerBaseRes, canonicalBase, stoppedRows, needFull);
        if (baseErr) return baseErr;
      }
      if (v.rev.head !== 'plan-only' && v.parent_state === 'open' && v.forkPath === 'path_a_ruled_finish' && v.target_head) {
        const canonicalRevs: RevisionFingerprint[] = [];
        if (repoRoot && canonicalBase && callerBaseRes && canonicalBase.baseCommit !== callerBaseRes.baseCommit) {
          for (const h of [v.rev.head, ...(v.stopped_rev ? [v.stopped_rev.head] : [])]) {
            const cfp = captureRevisionFingerprint(repoRoot, { base: canonicalBase.baseRef, head: h, needFullPatch: true });
            if (!('code' in cfp) && (cfp.product_patch_id !== 'none' || !!cfp.full_patch_id)) canonicalRevs.push(cfp);
          }
        }
        const paErr = guardPathARecordWrite(repoRoot, canonicalBase?.baseCommit, repoAll.rows, parentId, v.rev, v.stopped_rev, v.target_head, canonicalRevs);
        if (paErr) return paErr;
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
      v.target_head ?? '', v.stopped_rev?.head ?? '', v.writeup ?? '', closure?.rationale ?? '', closure?.authority ?? '', closure?.words ?? '',
      closure?.owner_ref ?? '', closure?.dead_end_condition ?? '', v.rev.branch, v.rev.head, v.rev.stop_run ?? '',
      v.rev.pr_number !== undefined ? String(v.rev.pr_number) : '',
    ].join('\u0000')).digest('hex').slice(0, 12);
    const dup = existing.find(r => r.id === id);
    const closedOther = existing.some(r => r.id !== id && (r.parent_state === 'closed' || r.outcome_status === 'objective_invalidated'));
    if ((!dup && closedAlready) || closedOther) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `parent outcome ${parentId} is already closed (objective_invalidated); closures are immutable`, 'outcome_dead_end_unmet');
    }
    const record: OutcomeRecord = dup ?? {
      schema_version: 1, id, recorded_at: now.toISOString(), parent_outcome_id: parentId, outcome_status: v.status,
      parent_state: v.parent_state, path: v.forkPath, named_owner: v.owner,
      ...(v.next_checkpoint_utc ? { next_checkpoint_utc: v.next_checkpoint_utc } : {}), preserved_evidence_ref: v.evidence,
      ...(v.mechanism ? { mechanism: v.mechanism } : {}), ...(v.nextStep ? { next_step: v.nextStep } : {}),
      ...(v.target_head ? { target_head: v.target_head } : {}), ...(v.writeup ? { writeup_ref: v.writeup } : {}),
      ...(closure ?? {}), revision: v.rev, ...(v.stopped_rev ? { stopped_revision: v.stopped_rev } : {}),
    };

    let mirrorError: OutcomeError | undefined;
    let prevMirror: Buffer | null | undefined;
    let wroteMirror = false;
    if (loc.mirror_refused) {
      mirrorError = outcomeErr('APPROVAL_RECORD_WRITE_FAILED', loc.mirror_refused);
    } else if (loc.mirror) {
      try { prevMirror = fs.existsSync(loc.mirror) ? fs.readFileSync(loc.mirror) : null; }
      catch (e: unknown) { return outcomeErr('APPROVAL_RECORD_WRITE_FAILED', `mirror ${loc.mirror}: ${(e as Error).message}`); }
      const mergedById = new Map<string, OutcomeRecord>();
      for (const row of existing) mergedById.set(row.id, row);
      mergedById.set(record.id, record);
      const mergedRows = [...mergedById.values()].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
      const writeErr = writeMirrorAtomic(loc.mirror, mergedRows);
      if (writeErr) return writeErr;
      wroteMirror = true;
    }

    const localRead = readJsonlStrict(loc.file);
    if (localRead.error) {
      if (wroteMirror && loc.mirror && prevMirror !== undefined) rollbackMirror(loc.mirror, prevMirror);
      return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read local outcome ledger: ${localRead.error}`);
    }
    if (!localRead.rows.some(r => r.id === record.id)) {
      const localErr = appendOutcomeLocal(loc.file, record);
      if (localErr) {
        if (wroteMirror && loc.mirror && prevMirror !== undefined) rollbackMirror(loc.mirror, prevMirror);
        return localErr;
      }
    }
    return { record, loc, skipped: Boolean(dup), ...(mirrorError ? { mirrorError } : {}) };
  });
}

export function checkOutcomeRetry(
  cwd: string,
  env: Env,
  opts: { parentId: string; mechanism: string; reproducer: string; base?: string; branch?: string; stopKind?: 'code' | 'plan' },
): { ok: true; parentId: string; attempt: number; priorRejected: number; mechanism: string; reproducer: string } | OutcomeError {
  const parentId = opts.parentId.trim();
  const mechanism = opts.mechanism.trim();
  const reproducer = opts.reproducer.trim();
  const read = readOutcomeRowsStrict(cwd, env, parentId);
  if (read.error) return outcomeErr('APPROVAL_RECORD_UNAVAILABLE', `cannot read outcome ledger for ${parentId}: ${read.error}`);
  const rows = read.rows;
  if (!rows.length) return outcomeErr('APPROVAL_RECORD_INVALID', `no outcome record found for ${parentId}; record the cap stop first`, 'outcome_record_invalid');
  if (isOutcomeClosed(rows)) return outcomeErr('APPROVAL_RECORD_INVALID', `parent outcome ${parentId} is closed (objective_invalidated); cannot open a retry without explicit owner reopen`, 'outcome_dead_end_unmet');
  if (!mechanism || PLACEHOLDER.test(mechanism) || !ONE_LINE.test(mechanism)) return outcomeErr('APPROVAL_RECORD_INVALID', '--mechanism must name a distinct hypothesis for Path B', 'outcome_record_invalid');
  if (!reproducer || PLACEHOLDER.test(reproducer) || !ONE_LINE.test(reproducer)) return outcomeErr('APPROVAL_RECORD_INVALID', '--reproducer must reference the failing test or preserved reproducer', 'outcome_record_invalid');
  const secretHit = scanOutcomeFields({ parentId, branch: opts.branch, mechanism, reproducer });
  if (secretHit) return secretHit;
  const rejected = rows.filter(r => r.outcome_status === 'implementation_rejected');
  if (rejected.some(r => r.mechanism && norm(r.mechanism) === norm(mechanism))) {
    return outcomeErr('APPROVAL_RECORD_INVALID', `--mechanism ${JSON.stringify(mechanism)} repeats a prior rejected mechanism under ${parentId}; propose a distinct approach`, 'outcome_record_invalid');
  }
  if (opts.stopKind === 'plan') {
    if (opts.branch !== undefined || opts.base !== undefined) {
      return outcomeErr('APPROVAL_RECORD_INVALID', '--stop-kind plan cannot be combined with --branch or --base', 'outcome_cap_reset_refused');
    }
    if (rows.some(r => r.revision.head !== 'plan-only')) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `parent outcome ${parentId} already has code revisions; --stop-kind plan cannot bypass code retry checks`, 'outcome_cap_reset_refused');
    }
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
  const callerBaseRes = repoRoot ? resolveOutcomeBase(repoRoot, opts.base) : null;
  if (callerBaseRes && 'code' in callerBaseRes) return callerBaseRes;
  const callerBase = callerBaseRes ?? undefined;
  const canonicalBase = canonicalBaseOrUndefined(repoRoot);
  const baseErr = guardBaseNotStopped(repoRoot, callerBase, canonicalBase, allStopped, needFullPatch);
  if (baseErr) return baseErr;

  const anchorCommit = canonicalBase?.baseCommit ?? callerBase?.baseCommit;
  const curHasDiff = cur.head !== callerBase?.baseCommit && (cur.product_patch_id !== 'none' || !!cur.full_patch_id);
  const curVsCanonical = canonicalBase && callerBase && canonicalBase.baseCommit !== callerBase.baseCommit
    ? captureRevisionFingerprint(cwd, { base: canonicalBase.baseRef, branch: opts.branch, head: cur.head, needFullPatch })
    : undefined;
  const curHasCanonicalDiff = Boolean(
    curVsCanonical && !('code' in curVsCanonical)
    && canonicalBase && cur.head !== canonicalBase.baseCommit
    && (curVsCanonical.product_patch_id !== 'none' || !!curVsCanonical.full_patch_id),
  );

  for (const r of allStopped) {
    if (r.revision.branch === cur.branch) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `cannot run Path B on stopped or closed branch ${cur.branch} (parent=${r.parent_outcome_id}); retire the PR and start a fresh branch`, 'outcome_cap_reset_refused');
    }
    for (const rv of recordRevisions(r)) {
      if (repoRoot && isUnmergedAncestor(repoRoot, anchorCommit, rv.head, cur.head)) {
        return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${cur.branch} descends from stopped/closed commit ${rv.head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); start a fresh branch from base`, 'outcome_cap_reset_refused');
      }
      if (repoRoot && anchorCommit && isAncestorCommit(repoRoot, rv.head, anchorCommit)) continue;
      if ((curHasDiff && samePatchFingerprint(cur, rv))
        || (curHasCanonicalDiff && curVsCanonical && !('code' in curVsCanonical) && samePatchFingerprint(curVsCanonical, rv))) {
        return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${cur.branch} carries the same tree or patch-id as stopped/closed revision ${rv.head.slice(0, 12)} under ${r.parent_outcome_id}; opening a fresh PR with identical code cannot reset the two-round cap`, 'outcome_cap_reset_refused');
      }
    }
    if (repoRoot && r.target_head && isUnmergedAncestor(repoRoot, anchorCommit, r.target_head, cur.head)) {
      return outcomeErr('APPROVAL_RECORD_INVALID', `branch ${cur.branch} descends from Path A target ${r.target_head.slice(0, 12)} on ${r.revision.branch} (parent=${r.parent_outcome_id}); start a fresh branch from base`, 'outcome_cap_reset_refused');
    }
  }
  return { ok: true, parentId, attempt: rejected.length + 1, priorRejected: rejected.length, mechanism, reproducer };
}

export function summarizeRepoOutcomes(rows: readonly OutcomeRecord[]): ParentOutcomeSummary[] {
  const byParent = new Map<string, OutcomeRecord[]>();
  for (const r of rows) {
    const list = byParent.get(r.parent_outcome_id);
    if (list) list.push(r);
    else byParent.set(r.parent_outcome_id, [r]);
  }
  const out: ParentOutcomeSummary[] = [];
  for (const [parentId, group] of byParent) {
    const latest = effectiveLatestOutcome(group);
    const state = effectiveParentState(group);
    if (!latest || state === 'none') continue;
    out.push({ parent_outcome_id: parentId, parent_state: state, latest, rows: group.length });
  }
  return out.sort((a, b) => a.parent_outcome_id.localeCompare(b.parent_outcome_id));
}
