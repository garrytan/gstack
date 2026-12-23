/**
 * branch-review-rounds — durable branch-scoped review round ledger (counts are telemetry), exact-revision
 * evidence retention, structured human escalation, and downstream fail-closed checks.
 *
 * Persists cumulative review rounds and stop records under
 * <stateRoot>/projects/<slug>/review-rounds/<branchKey>.json, reconciles them with
 * <stateRoot>/projects/<slug>/<branch>-reviews.jsonl, binds clean evidence strictly to
 * exact (HEAD, HEAD^{tree}, working tree), and enforces the evidence, ceiling and approval stops
 * before dispatch across pre-PR and retry/resume/fresh --run invocations.
 *
 * A round count alone never stops a dispatch, a receipt or a landing.
 */
import { isRetiredRole } from './code-reviewers';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey, locate, readRecord, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { canRetryIncompleteRound, canonicalPath, classifyReviewLogRowStatus, discoverOpenPrHistory, extractPassNumber, formatAmbiguousStartLines, formatBranchPreflightLines, formatCapEscalationLines, formatEvidenceLine as formatEvidenceLineCore, hasPendingManifestVoices, hasStartedManifestVoices, hasUnlocatedVoiceBlockerAt, hasVoiceRowAt, isClaimedRound, isGateClassManifest, isGenuineTargetedManifest, isInFlightPass1Start, isSelfDeadlockCapRefusal, isZeroReaderCancelledLedger, isSupersededCapRefusal, makeLazyOutsideDiff, matchesAdmittedOut, matchesOriginalInterruptedManifest, MAX_INCOMPLETE_RETRIES, normalizePassId, passIdMatchesRowPass, readLedgerEvents, readLedgerFileJson, readManifestMeta, readShipReviewRows, readUnconsumedStarts, readVerifiedClosuresAt, readVoiceOpenBlockersAt, rowHasAnonymousOpenBlocker, rowOpenBlockers, updateLedgerFileJson, VOICE_BLOCKING_OPEN_SYM, VOICE_UNLOCATED_BLOCKING_SYM, withLedgerFileLock, writeLedgerFileJson, type BranchVoiceSlot, type LedgerLockOptions, type ManifestStartMeta, type UnconsumedReviewStart, resolveRowFindingsIfDerived } from './branch-review-starts';
export { MAX_INCOMPLETE_RETRIES, type UnconsumedReviewStart } from './branch-review-starts';
import { gateKey, readGateDispositions, type GateDisposition } from './gate-dispositions';
import { branchRoundsPath, resolveBranchName, resolveSlug } from './branch-rounds-path';
export { branchRoundsPath } from './branch-rounds-path';
import { extractRoundProvenance, isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, PROVENANCE_SPOOF_KEYS, retainStableOpenBlockers, stampToolProvenance, type ToolChannel } from './lab-provenance';
import { prExternalPriorRounds, prReviewHistory, stopRowTime } from './pr-review-history';
import { isNotReviewed, NOT_REVIEWED } from './not-reviewed';
import { classifyFindingState, findingBlocks, findingId, hasGateTag, resolveAuthoritativeRowFindings } from './review-finding-state';
import { checkActiveConvergenceGuard, checkExplicitConvergenceCeilings, evaluateLiveConvergenceGate, isActiveConvergenceRoundRecord, isTransientOrReversibleStop, isTransientOrReversibleStopReason, LEGACY_FIXED_ROUND_CAP, resolveReviewCapMode } from './review-convergence-bridge';
import { isPersistedRollbackActive, validatePersistedConvergenceState } from './review-convergence-log';
import { activeRejectedShipHolds, fromRecordedRefusal, isAttemptScopedStopReason, isOpenFindingStop, isOpenFindingStopBehind, isDerivedRetroactiveUnlockRefusal, isHardPermanentStopLock, isMachineLocalRefusalReason, isPermanentStopLock, isPreservedMachineLocalStopReason, isStaleCapOnlyStop, isTransientRefusalReason, repeatsEarlierStop, type ConvergenceDecision, type RejectedShipHold } from './review-convergence-types';
export type { RejectedShipHold } from './review-convergence-types';
import { isHardReceiptStop, isLegacyReasonlessCapStopReconciled, isReceiptStopPermanentWithLedger, isStopPermanentWithLedger, mirrorsLocalOpenFindingStop } from './review-convergence-voices';
import { claimsOpenCritical, findingClosureAt, findingKey, loggedAs, loggedFindingsOf, namedBefore, openBlockerList, readBranchShipRows, unloggedPassFindings, type FindingClosure, type FindingClosureInput, type UnloggedPass, type UnprovenFinding } from './review-finding-closure';
import { keptPassFiles } from './kept-pass-files';
import { FINDING_PROOF } from './finding-proof';
import { fingerprintAliases, isGstackActor, lapsedRuling, readRuledNotes, rulingHolds, shiftedFinding, type RuledNote } from './ruled-notes';
import { bodyWithoutLiftedHolds, holdId, liftedHolds, liftHint, REJECTION_RUN, rejectionHoldId, withoutLiftedHold, type LiftedHolds } from './owner-hold-lift';
import { isTypedStop } from './review-stop-policy';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { isUnavailable, loadPolicyFromBase, resolveBaseBranch } from './ship-policy';
import { ruledLostReviews } from './lost-review';
import { pregateMirrorPath, readPregateFile } from './pregate';
import { convergenceStatePath } from './review-convergence-approvals';
import { clearsRefusal } from './review-refusals';
import { latestReviewScopeDriftStop } from './review-scope-drift';
import { rowsFromOtherMachines, shownFindings } from './shared-finding-rows';
import { extractReceipt, receiptRuns, sameRun, type ReceiptRun } from './ship-receipt';
import { baseMovedSince, hasDocsClaimSince, needsNoReader, ownChangeSince, receiptReviewAtHead, ruledEditsSince, targetedClassesAtHead, targetedClassesSince, type ReviewTargeted } from './ship-receipt-depth';
import type { ShipReceipt } from './headless-artifacts';
import { clearByReview, clearByTrailer } from './review-trailer-clearing';
import { productPatchAgainstBase, productRules, verifiedOutputs } from './ship-receipt-patch';
import { readRunRecord, withGateLock } from './ship-run-record';
import { continuityPaths, evaluateTaskContinuity, formatTaskContinuityLine, inspectBoundContinuityOutsideRepo, withContinuityProjectLock, type TaskContinuityEvaluation } from './review-task-continuity';
import { cancelReview, unfinishedReviewProblem, unfinishedReviews, type DispatchedPass, type ReviewHistory } from './unfinished-review';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';
import { isAuthorizedNonBlockingNote, isCatastrophicOrOneWayFinding, isGateFinding as isGateFindingRow, isNonBlockingBelowFloor, isOpenFinding, isRank4Severity, isReopenedFinding } from './review-finding-state';
import { isVerifiedOutsideDeferred } from './review-outside-defer';
import {
  ABORT_UUID_RE, ABORTABLE_START_SKILLS, findingsFileCitesStartToken,
  isPlainRecord, isSeparateClosedDispatchRoundForAbort, isSeparateClosedReviewLogRowForAbort,
  isSeparateClosedVoiceSlotForAbort, parseStrictAbortIsoMs, readRegularFileSafe,
  uniqueResolvedPaths, verifyTokenFindingsDirZeroEvidence,
} from './branch-review-abort';

/** The `cap` older ledgers and stop records carry; kept so their history reads back unchanged. Nothing stops on it. */
export const BRANCH_ROUND_CAP = LEGACY_FIXED_ROUND_CAP;

const SHA40 = /^[0-9a-f]{40,64}$/i;
const HEX_COMMIT = /^[0-9a-f]{7,64}$/i;

export interface ExactRevision { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string; }

export interface BranchReviewRound {
  id: string; round_kind: 'full' | 'scoped'; source: 'dispatch' | 'review-log' | 'stop';
  run?: string; pass_id?: string; log_skill?: string; out?: string; ledger?: string; merged?: string; voices_only?: true;
  read_only?: true; read_only_approval?: string; fix_range?: true;
  convergence_mode?: true; convergence_round?: number; convergence_r4_approval?: string;
  head: string; tree: string; wtree?: string; base?: string; merge_base?: string; base_sha?: string; started_at: string; completed_at?: string;
  status: 'in_progress' | 'clean' | 'issues_found' | 'stopped'; blocking_open: string[]; non_blocking_open?: string[]; unlocated_blocking?: true; ruled_certifiable?: true; evidence_paths: string[];
  /** Its row says the review did not finish, or that the code it read is unknown or moved: it can raise a finding and never close one. */
  unfinished?: true;
  superseded_attempts?: Array<{ pass_id?: string; out?: string; ledger?: string; started_at?: string; at: string; reason: string }>;
  /** In memory only: its log row never completed, so what the pass found is only in its own files. */
  log_row_incomplete?: true;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}

export interface BranchRoundStop {
  at: string; run?: string; head: string; tree: string; rounds: number; cap: number; reason: string;
  unresolved_blockers: string[]; evidence_paths: string[]; source: 'stop' | 'cap-refusal';
  reversible_opt_out?: true;
  transient_refusal?: true;
  soft_stop_refusal?: true;
  explicit_human_stop?: true;
  tool_channel?: ToolChannel; lab_name?: string; tool_sha?: string;
}

export interface BranchRoundLedger {
  v: 1; branch: string; slug: string; updated_at: string;
  rounds: BranchReviewRound[]; stops: BranchRoundStop[];
  voice_slots?: BranchVoiceSlot[];
  external_prior_rounds?: number; external_prior_full?: number;
  external_prior_stop_locked?: true;
  external_prior_hard_stop_locked?: boolean;
}

export interface HostedPrSnapshot {
  prNumber: number | null;
  prBody?: string;
  hasStopLock: boolean;
  hasHardStopLock?: boolean;
  holds?: ReceiptRun[];
  authoritative?: boolean;
  hostedError?: string;
  queried: boolean;
}

export interface ExactRevisionEvidence {
  valid: boolean; reason: string; head: string; tree: string; wtree: string; dirty: boolean;
  reviewed_head: string | null; reviewed_tree: string | null; round_count: number;
  matching_round?: number; preserved_paths: string[]; invalidated_by_tree_change: boolean;
}

export interface BranchRoundSummary {
  branch: string; slug: string; file: string; review_log: string; revision: ExactRevision;
  cap: number; rounds: number; full: number; scoped: number; runs: number;
  external_prior_rounds?: number; external_prior_full?: number; has_external_rounds?: boolean; external_prior_stop_locked?: true; external_prior_hard_stop_locked?: boolean;
  records: BranchReviewRound[]; stops: BranchRoundStop[];
  preserved_evidence: string[]; unresolved_blockers: string[];
  /** Blocking findings no later full review of changed code read clean and no reviewer answered by id (`?::` when one has no location). */
  unanswered_findings: string[];
  gate_blocker_ids?: string[];
  unlocated_blocking: boolean;
  unconsumed_starts: UnconsumedReviewStart[];
  rejected_ship_holds: RejectedShipHold[];
  /** Typed holds the owner lifted, by hold id, and how the owner lifts the ones that still block. */
  lifted_holds?: LiftedHolds; hold_hint?: string;
  /** Markers the pull request shows for blocking findings a machine logged. */
  shown_findings?: ReceiptRun[];
  evidence: ExactRevisionEvidence;
  task_continuity?: TaskContinuityEvaluation;
  carried_record_ids?: string[];
  open_by_id?: string[]; unreadable_passes?: string[]; unlogged_passes?: UnloggedPass[];
  carried_lineage_logs?: ReadonlyArray<{ branch: string; review_log_path: string; convergence_path: string }>;
  carried_costs?: { review_cost_usd: number; implementation_cost_usd: number; total_cost_usd: number; elapsed_wall_seconds: number };
}

export interface DispatchGateResult {
  allowed: boolean;
  mode: 'normal' | 'resume' | 'retry-incomplete' | 'non-round' | 'read-only-verify' | 'convergence-continue' | 'blocked';
  summary: BranchRoundSummary;
  supersedes?: string;
  convergenceRound?: number;
  convergenceApprovalId?: string;
  convergenceDecision?: ConvergenceDecision;
  reversibleOptOut?: boolean;
  transientRefusal?: boolean;
  softStopOnly?: boolean;
  liveShipHoldRefusal?: boolean;
  lines: string[];
  reason?: string;
}

export interface DispatchGateOptions {
  kind: 'plan' | 'pass' | 'stage' | 'render';
  out?: string; passId?: string; manifestPath?: string; stage?: string; role?: string;
  voicesOnly?: boolean; auditOnly?: boolean; isResume?: boolean; postReview?: boolean; nextStep?: string; readOnly?: boolean;
  pass?: number; last?: 'none' | 'full'; priorRounds?: number; priorFull?: number;
  blockingOpen?: boolean; branch?: string; base?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[];
  summary?: BranchRoundSummary;
  prBody?: string;
  hosted?: HostedPrSnapshot;
  claimedTaskId?: string;
  probeOnly?: boolean;
}

function git(cwd: string, args: string[], timeout = 15_000): string | null {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  if (!SHA40.test(ancestor) || !SHA40.test(descendant)) return false;
  if (ancestor.toLowerCase() === descendant.toLowerCase()) return true;
  return spawnSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, encoding: 'utf8', timeout: 15_000 }).status === 0;
}

/** Claim bucket .repo-identity BEFORE creating any file under projects/<slug>/ so gstack-slug never disambiguates later. */
function claimSlugForWrite(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  return slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository', env }) || resolveSlug(cwd, env);
}

const VALID_APPROVAL_OUTCOMES = new Set(['approved', 'rejected', 'pending', 'standing']);

function probePath(p: string): 'exists' | 'absent' | 'unreadable' {
  try {
    fs.lstatSync(p);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  try {
    fs.statSync(p);
    return 'exists';
  } catch {
    return 'unreadable';
  }
}

function probeDirEntryKind(p: string): 'dir' | 'file' | 'absent' | 'unreadable' {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(p);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'unreadable';
  }
  if (!lstat.isSymbolicLink()) return lstat.isDirectory() ? 'dir' : 'file';
  try {
    return fs.statSync(p).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'unreadable';
  }
}

function probeAncestors(filePath: string, anchorRoots: readonly string[]): string | null {
  const stopSet = new Set(anchorRoots.filter(Boolean).map(r => path.resolve(r)));
  let cur = path.resolve(path.dirname(filePath));
  for (let depth = 0; depth < 16; depth += 1) {
    const state = probePath(cur);
    if (state === 'unreadable') {
      return `unreadable approval store ancestor ${cur} for ${path.basename(filePath)}`;
    }
    if (state === 'exists') {
      try {
        if (!fs.statSync(cur).isDirectory()) {
          return `approval store ancestor ${cur} is not a directory`;
        }
      } catch {
        return `unreadable approval store ancestor ${cur} for ${path.basename(filePath)}`;
      }
    }
    if (stopSet.has(cur)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolvedNearestPath(p: string): string {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p);
      rest.push(path.basename(cur));
    }
  }
}

function probeCapyDriveApprovalMirrors(
  cwd: string,
  env: Env,
  slug: string,
  branch: string,
): { files: string[]; anchorRoots: string[] } | { error: string } {
  if (env.GSTACK_CAPY !== '1' || env.GSTACK_APPROVALS_MIRROR === '0') {
    return { files: [], anchorRoots: [] };
  }
  const drive = path.join(env.HOME || os.homedir(), '.capy', 'drive');
  const tmpRoot = resolvedNearestPath(os.tmpdir());
  const stateRoot = resolveStateRoot(env);
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  const underTmp = (p: string) => p === tmpRoot || p.startsWith(tmpRoot + path.sep);
  const isFixture = env.NODE_ENV === 'test'
    || underTmp(resolvedNearestPath(stateRoot))
    || Boolean(top && underTmp(resolvedNearestPath(top)));
  if (isFixture && !underTmp(resolvedNearestPath(drive))) {
    return { files: [], anchorRoots: [] };
  }
  const driveState = probePath(drive);
  if (driveState === 'absent') return { files: [], anchorRoots: [] };
  if (driveState === 'unreadable') return { error: `unreadable Capy Drive directory ${drive}` };
  let entries: string[];
  try {
    entries = fs.readdirSync(drive);
  } catch (err) {
    return { error: `unreadable Capy Drive directory ${drive} (${err instanceof Error ? err.message : String(err)})` };
  }
  const files: string[] = [];
  const anchorRoots: string[] = [drive];
  const fileName = `${branchKey(branch)}.jsonl`;
  const captainDirs: string[] = [];
  const allProjectUsers = entries.filter(n => n.startsWith('project-user-'));
  const repoBase = top ? path.basename(top) : undefined;
  const targetProjectUsers = allProjectUsers.length > 1 && repoBase
    ? allProjectUsers.filter(n => n.startsWith(`project-user-${repoBase}-`))
    : allProjectUsers;
  for (const name of entries) {
    if (!name.startsWith('captain-')) continue;
    const capPath = path.join(drive, name);
    const kind = probeDirEntryKind(capPath);
    if (kind === 'unreadable') return { error: `unreadable Captain Drive entry ${capPath}` };
    if (kind === 'dir') captainDirs.push(capPath);
  }
  for (const name of targetProjectUsers) {
    const puPath = path.join(drive, name);
    const kind = probeDirEntryKind(puPath);
    if (kind === 'unreadable') return { error: `unreadable project-user Drive entry ${puPath}` };
    if (kind === 'dir') {
      const appDir = path.join(puPath, 'approvals');
      const appState = probeDirEntryKind(appDir);
      if (appState === 'unreadable' || appState === 'file') {
        return { error: `unreadable approvals directory ${appDir}` };
      }
      if (appState === 'dir') {
        anchorRoots.push(appDir);
        files.push(path.join(appDir, slug, fileName));
      }
    }
  }
  if (captainDirs.length === 1) {
    const appDir = path.join(captainDirs[0]!, 'approvals');
    const appState = probeDirEntryKind(appDir);
    if (appState === 'unreadable' || appState === 'file') {
      return { error: `unreadable Captain approvals directory ${appDir}` };
    }
    if (appState === 'dir') {
      anchorRoots.push(appDir);
      files.push(path.join(appDir, slug, fileName));
    }
  }
  return { files, anchorRoots };
}

function hasApprovalsSource(stateRoot: string, slug: string, branch: string, env: Env): boolean {
  const file = `${branchKey(branch)}.jsonl`;
  if (probePath(stateRoot) === 'unreadable') return true;
  const projectsDir = path.join(stateRoot, 'projects');
  const projState = probePath(projectsDir);
  if (projState === 'unreadable') return true;
  const slugDir = path.join(projectsDir, slug);
  if (probePath(slugDir) === 'unreadable') return true;
  const primaryDir = path.join(slugDir, 'approvals');
  if (probePath(primaryDir) === 'unreadable' || probePath(path.join(primaryDir, file)) !== 'absent') return true;
  if (env.GSTACK_APPROVALS_DIR) {
    const dirState = probePath(env.GSTACK_APPROVALS_DIR);
    if (dirState === 'unreadable') return true;
    if (dirState === 'exists') {
      const envSlugDir = path.join(env.GSTACK_APPROVALS_DIR, slug);
      if (probePath(envSlugDir) === 'unreadable' || probePath(path.join(envSlugDir, file)) !== 'absent') return true;
      try {
        for (const ent of fs.readdirSync(env.GSTACK_APPROVALS_DIR)) {
          const entPath = path.join(env.GSTACK_APPROVALS_DIR, ent);
          const entKind = probeDirEntryKind(entPath);
          if (entKind === 'unreadable') return true;
          if (entKind !== 'dir') continue;
          if (probePath(path.join(entPath, file)) !== 'absent') return true;
        }
      } catch { return true; }
    }
  }
  if (projState === 'exists') {
    try {
      for (const ent of fs.readdirSync(projectsDir)) {
        const entPath = path.join(projectsDir, ent);
        const entKind = probeDirEntryKind(entPath);
        if (entKind === 'unreadable') return true;
        if (entKind !== 'dir') continue;
        const entAppDir = path.join(entPath, 'approvals');
        if (probePath(entAppDir) === 'unreadable' || probePath(path.join(entAppDir, file)) !== 'absent') return true;
      }
    } catch { return true; }
  }
  return env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0';
}

function reviewWtree(cwd: string, env: Env, headTree: string): string {
  const clean = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd, encoding: 'utf8', timeout: 10_000, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
  if (clean.status === 0 && !(clean.stdout ?? '').trim()) return headTree;
  let tmpObjDir: string;
  let usedWin32Fallback = false;
  const primaryTmp = env.TMPDIR || os.tmpdir();
  try {
    tmpObjDir = fs.mkdtempSync(path.join(primaryTmp, 'gstack-wtree-objects-'));
  } catch {
    if (process.platform !== 'win32' || primaryTmp === os.tmpdir()) return 'dirty';
    try {
      tmpObjDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-wtree-objects-'));
      usedWin32Fallback = true;
    } catch { return 'dirty'; }
  }
  try {
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmpObjDir, 0o700); } catch { return 'dirty'; }
    }
    const wtreeEnv: Env = {
      ...env,
      GIT_OPTIONAL_LOCKS: '0',
      GSTACK_WTREE_OBJECT_DIR: tmpObjDir,
      ...(usedWin32Fallback ? { TMPDIR: os.tmpdir() } : {}),
    };
    const r = runScriptSync(path.join(BIN_DIR, 'gstack-wtree'), ['--review'], { cwd, encoding: 'utf8', timeout: 30_000, env: wtreeEnv });
    const out = (r.stdout ?? '').trim().toLowerCase();
    return r.status === 0 && SHA40.test(out) ? out : 'dirty';
  } finally {
    if (process.platform === 'win32') {
      const unlock = (dir: string): void => {
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e: unknown) { console.error(`reviewWtree: cleanup readdir warning: ${(e as Error)?.message ?? String(e)}`); return; }
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) unlock(full);
          else { try { fs.chmodSync(full, 0o666); } catch (e: unknown) { console.error(`reviewWtree: cleanup chmod warning: ${(e as Error)?.message ?? String(e)}`); } }
        }
      };
      unlock(tmpObjDir);
    }
    try { fs.rmSync(tmpObjDir, { recursive: true, force: true, maxRetries: 3 }); }
    catch (e: unknown) { console.error(`reviewWtree: cleanup rm warning: ${(e as Error)?.message ?? String(e)}`); }
  }
}

export function readExactRevision(cwd: string, env: Env = process.env, explicitBranch?: string): ExactRevision | null {
  const head = git(cwd, ['rev-parse', 'HEAD'])?.toLowerCase();
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}'])?.toLowerCase();
  if (!head || !tree || !SHA40.test(head) || !SHA40.test(tree)) return null;
  const branch = resolveBranchName(cwd, explicitBranch);
  const slug = resolveSlug(cwd, env);
  const wtree = reviewWtree(cwd, env, tree);
  return { head, tree, wtree, dirty: wtree !== tree, branch, slug };
}

export const readBranchRoundLedger = (file: string, branch: string, slug: string): BranchRoundLedger =>
  readLedgerFileJson<BranchRoundLedger>(file, branch, slug);
const writeBranchRoundLedger = (file: string, ledger: BranchRoundLedger, env: Env = process.env): void => writeLedgerFileJson(file, ledger, env);

function withBranchLedgerLock<T>(cwd: string, env: Env, branch: string | undefined, fn: () => T, lockOpts?: LedgerLockOptions): T {
  claimSlugForWrite(cwd, env);
  return withLedgerFileLock(branchRoundsPath(cwd, env, branch).file, fn, lockOpts);
}

function withExistingBranchLedgerLock<T>(
  cwd: string,
  env: Env,
  branch: string | undefined,
  missingValue: T,
  fn: (loc: ReturnType<typeof branchRoundsPath>) => T,
  lockOpts?: LedgerLockOptions,
): T {
  const loc = branchRoundsPath(cwd, env, branch);
  if (!fs.existsSync(loc.file)) return missingValue;
  return withLedgerFileLock(loc.file, () => (fs.existsSync(loc.file) ? fn(loc) : missingValue), lockOpts);
}

type DispatchState = 'completed' | 'incomplete_retryable' | 'in_progress' | 'cancelled_zero_readers';

function inspectDispatchRound(r: BranchReviewRound): { state: DispatchState; judgedClean?: boolean } {
  if (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped') return { state: 'completed' };
  const manifestFile = r.out ? path.join(r.out, 'pass-manifest.json') : undefined;
  let manifest: {
    readers?: Array<{ role?: string; stage?: string; state?: string; path?: string; output?: string; quarantined?: unknown }>;
    log_starts?: Record<string, unknown>;
    sweeps?: Record<string, { attempt?: number; start?: unknown; end?: { verdict?: string }; history?: unknown[] }>;
  } | null = null;
  if (manifestFile && fs.existsSync(manifestFile)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { manifest = null; }
  }
  if (!manifest?.readers) return { state: 'in_progress' };
  const active = manifest.readers.filter(x => !x.quarantined && x.stage !== 'voices' && (x.state === 'collected' || !isRetiredRole(x.role)));
  if (active.some(x => x.state === 'failed')) return { state: 'incomplete_retryable' };
  if (manifest.sweeps && Object.values(manifest.sweeps).some(s => (s.attempt ?? 0) > 1 && s.end?.verdict === 'violation')) {
    return { state: 'incomplete_retryable' };
  }
  const events = readLedgerEvents(r.ledger ?? '');
  const outputs = events.filter(e => e.event === 'output');
  const nothingRaised = (): boolean => outputs.every(e => !Array.isArray(e.ids) || e.ids.length === 0)
    && (!r.merged || !fs.existsSync(r.merged) || !fs.readFileSync(r.merged, 'utf8').trim());
  if (r.ledger && fs.existsSync(r.ledger)) {
    if (events.some(e => e.event === 'judge' && e.ok === true)) {
      return { state: 'completed', judgedClean: nothingRaised() };
    }
    if (!r.completed_at && isZeroReaderCancelledLedger(r.ledger, manifest, events)) {
      return { state: 'cancelled_zero_readers' };
    }
    const latestByReader = new Map<string, string>();
    for (const e of events) if (typeof e.reader === 'string') latestByReader.set(e.reader, String(e.event ?? ''));
    if ([...latestByReader.values()].some(ev => ev === 'cancelled')) return { state: 'incomplete_retryable' };
  }
  if (active.length > 0 && active.every(x => x.state === 'collected')) {
    return { state: 'completed', judgedClean: new Set(outputs.map(e => e.reader)).size >= active.length && nothingRaised() };
  }
  return { state: 'in_progress' };
}

function isFindingClosed(cwd: string, head: string, finding: string, ruled: readonly RuledNote[], gated: readonly GateDisposition[], gateIds?: ReadonlySet<string>): boolean {
  if (!gateIds?.has(finding)) {
    const fpMatch = /^(.+):[1-9]\d*:([^:\s]+)$/.exec(finding);
    for (const n of ruled) {
      const moved = n.finding !== finding;
      if (moved && !(fpMatch && n.finding.startsWith(`${fpMatch[1]}:`) && n.finding.endsWith(`:${fpMatch[2]}`))) continue;
      if (!isAncestor(cwd, n.head, head) || !rulingHolds(cwd, n, head)) continue;
      if (!moved || shiftedFinding(cwd, n.finding, n.head, head) === finding) {
        return true;
      }
    }
  }
  return gated.some(d => (d.finding === finding || gateKey(d.finding, d.gate_id) === finding) && isAncestor(cwd, d.head, head));
}

/** A review logged with no start token, or one the code changed under: gstack cannot tell what it read. */
const isUnboundRow = (row: Record<string, any>): boolean => /^(?:uncaptured|changed)$/i.test(String(row.review_binding?.state ?? '').trim());

function resolveCommit(cwd: string, commit: string, fallbackTree: string): { head: string; tree: string } {
  const head = SHA40.test(commit)
    ? commit.toLowerCase()
    : (git(cwd, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])?.toLowerCase() ?? commit.toLowerCase());
  const resolvedTree = HEX_COMMIT.test(head) ? git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
  return { head, tree: resolvedTree && SHA40.test(resolvedTree) ? resolvedTree : fallbackTree };
}

function reconcileRounds(cwd: string, ledger: BranchRoundLedger, reviewLogPath: string, rev: ExactRevision, stateRoot: string, base?: string, env: Env = process.env, targetHead: string = rev.head) {
  const baseRecords = ledger.rounds.map(r => {
    const copy: BranchReviewRound = { ...r, blocking_open: [...r.blocking_open], evidence_paths: [...r.evidence_paths] };
    delete copy.non_blocking_open;
    return copy;
  });
  const origWtree = baseRecords.map(r => r.wtree);
  const matchedIdx = new Set<number>();
  const promotableFoldIdx = new Set<number>();
  const ownIssuesIdx = new Set<number>(baseRecords.flatMap((r, i) => (r.status === 'issues_found' ? [i] : [])));
  const dispatchedCommits = new Set<string>(), dispatchedTrees = new Set<string>();
  for (const r of baseRecords) if (r.source === 'dispatch') {
    const pfx = isLabOriginatedRecord(r) ? 'lab:' : 'stable:';
    dispatchedCommits.add(pfx + r.head); dispatchedCommits.add(pfx + r.head.slice(0, 7));
    if (r.tree) dispatchedTrees.add(pfx + r.tree);
    if (r.wtree) dispatchedTrees.add(pfx + r.wtree);
  }
  const expectedBranchId = createHash('sha256').update(rev.branch).digest('hex');
  const extPrior = Math.max(0, ledger.external_prior_rounds ?? 0);
  const outsideDiff = makeLazyOutsideDiff(cwd, base, env, targetHead);
  const gateBlockerIds = new Set<string>();
  for (const row of readShipReviewRows(reviewLogPath, { dispatchedCommits, dispatchedTrees, stateRoot, cwd, base, env, branchId: expectedBranchId, targetHead })) {
    const rawCommit = typeof row.commit_full === 'string' && SHA40.test(row.commit_full) ? row.commit_full : String(row.commit ?? '');
    const rowTree = typeof row.tree === 'string' && SHA40.test(row.tree) ? row.tree.toLowerCase() : '';
    const { head: commitFull, tree } = resolveCommit(cwd, rawCommit, rowTree || rev.tree);
    const wtree = typeof row.review_binding?.end_wtree === 'string' && SHA40.test(row.review_binding.end_wtree)
      ? row.review_binding.end_wtree.toLowerCase()
      : (typeof row.wtree === 'string' && SHA40.test(row.wtree) ? row.wtree.toLowerCase() : tree);
    const startWtree = typeof row.review_binding?.start_wtree === 'string' && SHA40.test(row.review_binding.start_wtree)
      ? row.review_binding.start_wtree.toLowerCase() : undefined;
    const bindingState = typeof row.review_binding?.state === 'string' ? row.review_binding.state.trim().toLowerCase() : '';
    const isChangedStart = !!startWtree && (bindingState === 'changed' || startWtree !== tree);
    const unfinished = row.completed !== true || isUnboundRow(row);
    const rawBid = typeof row.review_binding?.branch_id === 'string' ? row.review_binding.branch_id : typeof (row as Record<string, unknown>).logged_branch_id === 'string' ? String((row as Record<string, unknown>).logged_branch_id) : undefined;
    const rowBranchId = rawBid ? rawBid.toLowerCase() : undefined;
    const branchBindingOk = !rowBranchId || rowBranchId === expectedBranchId;
    if (!branchBindingOk) continue;
    const isVoiceRow = row.skill !== 'review';
    let effectiveRow = row;
    let derivedFileFailed = false;
    let scalarUnlocatedBlocking = false;
    if (row.status_source === 'derived' || (row.findings_file !== undefined && row.findings_file !== null) || (row.findings_sha256 !== undefined && row.findings_sha256 !== null)) {
      const resolvedFile = resolveAuthoritativeRowFindings(row, stateRoot, cwd);
      if (resolvedFile.ok && resolvedFile.findings.length > 0) effectiveRow = { ...row, findings: resolvedFile.findings };
      else if (!resolvedFile.ok) derivedFileFailed = true;
    } else if (typeof row.findings === 'number') {
      const resolvedScalar = resolveAuthoritativeRowFindings(row, stateRoot, cwd);
      if (!resolvedScalar.ok || resolvedScalar.findings.length > 0) scalarUnlocatedBlocking = true;
    }
    const open = rowOpenBlockers(effectiveRow, outsideDiff);
    for (const f of Array.isArray(effectiveRow.findings) ? effectiveRow.findings : []) {
      if (!f || typeof f !== 'object' || !hasGateTag(f)) continue;
      if (classifyFindingState(f, { mode: 'disposition', outsideDiff }).isOpen) {
        const fid = findingId(f);
        if (fid) gateBlockerIds.add(fid);
      }
    }
    const rawVoiceOpen = (row as Record<string | symbol, unknown>)[VOICE_BLOCKING_OPEN_SYM];
    const voiceOpen = Array.isArray(rawVoiceOpen)
      ? rawVoiceOpen.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0 && x !== '?::')
      : [];
    const mergedOpen = voiceOpen.length ? [...new Set([...open, ...voiceOpen])] : open;
    const hasOwnUnlocatedBlocking = derivedFileFailed || scalarUnlocatedBlocking || rowHasAnonymousOpenBlocker(effectiveRow, outsideDiff);
    const hasVoiceUnlocatedBlocking = (row as Record<string | symbol, unknown>)[VOICE_UNLOCATED_BLOCKING_SYM] === true;
    const hasUnlocatedBlocking = hasOwnUnlocatedBlocking || hasVoiceUnlocatedBlocking;
    const isFixRangeRow = row.scope === 'fix-range' || row.review_scope === 'fix-range' || bindingState === 'fix-range';
    const rawRowStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const canPromoteFoldedVoiceBlocker = !isFixRangeRow
      && !isVoiceRow
      && row.completed === true
      && (rawRowStatus === 'clean' || rawRowStatus === 'passed' || rawRowStatus === 'issues_found' || rawRowStatus === 'issues_open')
      && bindingState === 'changed'
      && !!startWtree && startWtree !== wtree;
    const baseStatus = hasOwnUnlocatedBlocking ? 'issues_found' : classifyReviewLogRowStatus(effectiveRow, open, outsideDiff);
    const rowHasOwnIssues = baseStatus === 'issues_found';
    const status = baseStatus === 'stopped' && canPromoteFoldedVoiceBlocker && (mergedOpen.length > 0 || hasVoiceUnlocatedBlocking)
      ? 'issues_found'
      : (baseStatus === 'clean' && hasVoiceUnlocatedBlocking ? 'issues_found' : baseStatus);
    const rowRuledCertifiable = !isFixRangeRow
      && row.completed === true
      && baseStatus !== 'stopped'
      && !hasUnlocatedBlocking
      && (bindingState === 'verified' || bindingState === 'incomplete')
      && branchBindingOk
      && !isChangedStart
      && !!startWtree && startWtree === tree
      && wtree === tree;
    const nonBlockingOpen = extractCertifiableNonBlockingOpen(row, effectiveRow, {
      status, rowRuledCertifiable, hasUnlocatedBlocking, derivedFileFailed, scalarUnlocatedBlocking, mergedOpen, stateRoot, cwd, outsideDiff,
    });
    const rowAt = typeof row.timestamp === 'string' ? row.timestamp : new Date().toISOString();
    const rowAtMs = Date.parse(rowAt);
    const rowPass = typeof row.pass === 'number' && Number.isInteger(row.pass) && row.pass > 0 ? row.pass : undefined;
    const passTag = rowPass !== undefined ? `p${rowPass}` : undefined;
    const isLegacyRow = row.via !== 'ship';
    const eligibleAny = (r: BranchReviewRound, idx: number) => {
      if (matchedIdx.has(idx)) return false;
      if (isLabOriginatedRecord(r) !== isLabOriginatedRecord(row)) return false;
      const st = inspectDispatchRound(r).state;
      if (st === 'incomplete_retryable' || st === 'cancelled_zero_readers') return false;
      if (isLegacyRow && r.status === 'in_progress' && !r.completed_at) {
        const rStartMs = Date.parse(r.started_at);
        if (Number.isFinite(rowAtMs) && Number.isFinite(rStartMs) && rowAtMs < rStartMs - 5_000) return false;
      }
      return true;
    };
    const eligible = (r: BranchReviewRound, idx: number) =>
      eligibleAny(r, idx) && Boolean(r.voices_only) === isVoiceRow;

    let match = -1;
    if (isFixRangeRow) {
      match = -1;
    } else if (!isChangedStart) {
      match = baseRecords.findIndex((r, idx) =>
        eligible(r, idx) && r.head === commitFull && r.tree === tree
        && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
        && passIdMatchesRowPass(r.pass_id, rowPass, extPrior),
      );
      if (match < 0) {
        match = baseRecords.findIndex((r, idx) =>
          eligibleAny(r, idx) && r.head === commitFull && r.tree === tree
          && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
          && passIdMatchesRowPass(r.pass_id, rowPass, extPrior),
        );
      }
      if (match < 0) {
        match = baseRecords.findIndex((r, idx) =>
          eligibleAny(r, idx) && r.source === 'dispatch' && r.tree === tree
          && (!startWtree || startWtree === r.tree || startWtree === r.wtree),
        );
      }
    } else if (branchBindingOk && startWtree) {
      const fitsStart = (r: BranchReviewRound, idx: number) => {
        if (!eligible(r, idx) || r.source !== 'dispatch') return false;
        if (r.tree !== startWtree && r.wtree !== startWtree) return false;
        if (!passIdMatchesRowPass(r.pass_id, rowPass, extPrior)) return false;
        const rStartMs = Date.parse(r.started_at);
        return !Number.isFinite(rowAtMs) || !Number.isFinite(rStartMs) || rowAtMs >= rStartMs - 5_000;
      };
      match = baseRecords.findIndex((r, idx) => fitsStart(r, idx) && isAncestor(cwd, r.head, commitFull));
      if (match < 0) match = baseRecords.findIndex((r, idx) => fitsStart(r, idx));
    }

    if (match >= 0) {
      matchedIdx.add(match);
      if (canPromoteFoldedVoiceBlocker) promotableFoldIdx.add(match);
      else promotableFoldIdx.delete(match);
      if (rowHasOwnIssues) ownIssuesIdx.add(match);
      else ownIssuesIdx.delete(match);
      const target = baseRecords[match]!;
      target.status = status;
      if (unfinished) target.unfinished = true;
      else delete target.unfinished;
      target.blocking_open = mergedOpen;
      if (nonBlockingOpen) target.non_blocking_open = nonBlockingOpen;
      else delete target.non_blocking_open;
      if (hasUnlocatedBlocking) target.unlocated_blocking = true;
      else delete target.unlocated_blocking;
      if (rowRuledCertifiable) target.ruled_certifiable = true;
      else delete target.ruled_certifiable;
      if (row.completed === false) target.log_row_incomplete = true;
      else delete target.log_row_incomplete;
      target.completed_at = rowAt;
      target.wtree = isChangedStart && startWtree && wtree === target.tree ? startWtree : wtree;
      if (!target.base_sha && typeof row.base_sha === 'string' && SHA40.test(row.base_sha)) target.base_sha = row.base_sha.toLowerCase();
      Object.assign(target, extractRoundProvenance(row));
      if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
    } else {
      const coveredIdx = isVoiceRow
        ? baseRecords.findIndex((r, idx) =>
            matchedIdx.has(idx)
            && !r.voices_only
            && isLabOriginatedRecord(r) === isLabOriginatedRecord(row)
            && passIdMatchesRowPass(r.pass_id, rowPass, extPrior)
            && (
              (r.head === commitFull && r.tree === tree)
              || (!!startWtree && (r.tree === startWtree || origWtree[idx] === startWtree))
            ),
          )
        : -1;
      const dupPassIdx = !isFixRangeRow && coveredIdx < 0 && rowPass !== undefined
        ? baseRecords.findLastIndex((r, idx) => {
            if (Boolean(r.voices_only) !== isVoiceRow) return false;
            if (isLabOriginatedRecord(r) !== isLabOriginatedRecord(row)) return false;
            if (extractPassNumber(r.pass_id) !== rowPass) return false;
            const samePoint = r.head === commitFull && r.tree === tree;
            const sameChangedStart = isChangedStart && branchBindingOk && !!startWtree
              && r.source === 'dispatch'
              && (r.tree === startWtree || origWtree[idx] === startWtree);
            if (!samePoint && !sameChangedStart) return false;
            if (r.source === 'dispatch') {
              const st = inspectDispatchRound(r).state;
              if (st === 'incomplete_retryable' || st === 'cancelled_zero_readers') return false;
            }
            return true;
          })
        : -1;
      if (coveredIdx >= 0) {
        const target = baseRecords[coveredIdx]!;
        if (mergedOpen.length) {
          target.blocking_open = [...new Set([...target.blocking_open, ...mergedOpen])];
          if (target.status === 'stopped' && promotableFoldIdx.has(coveredIdx)) target.status = 'issues_found';
        }
        if (hasUnlocatedBlocking) {
          if (target.status !== 'stopped' || promotableFoldIdx.has(coveredIdx)) target.status = 'issues_found';
          target.unlocated_blocking = true;
        }
        if (hasUnlocatedBlocking || row.completed === false) {
          delete target.ruled_certifiable;
          delete target.non_blocking_open;
        } else if (target.blocking_open.length > 0) {
          delete target.non_blocking_open;
        } else if (nonBlockingOpen?.length && target.non_blocking_open?.length) {
          target.non_blocking_open = [...new Set([...target.non_blocking_open, ...nonBlockingOpen])];
        } else if (status === 'issues_found' && !nonBlockingOpen?.length) {
          delete target.non_blocking_open;
        }
        if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
      } else if (dupPassIdx >= 0) {
        const target = baseRecords[dupPassIdx]!;
        const unionOpen = [...new Set([...target.blocking_open, ...mergedOpen])];
        const unionUnlocated = Boolean(target.unlocated_blocking || hasUnlocatedBlocking);
        if (row.completed !== false) delete target.log_row_incomplete;
        const dupCanPromote = canPromoteFoldedVoiceBlocker;
        const prevUncertifiableEmpty = ownIssuesIdx.has(dupPassIdx) && target.blocking_open.length === 0 && !target.non_blocking_open?.length;
        const hasOwnIssues = ownIssuesIdx.has(dupPassIdx) || rowHasOwnIssues;
        if (hasOwnIssues) ownIssuesIdx.add(dupPassIdx);
        if (dupCanPromote) promotableFoldIdx.add(dupPassIdx);
        else promotableFoldIdx.delete(dupPassIdx);
        target.status = hasOwnIssues
          || ((dupCanPromote || baseStatus === 'clean') && (unionOpen.length > 0 || unionUnlocated))
          ? 'issues_found'
          : baseStatus;
        target.blocking_open = unionOpen;
        if (unfinished) target.unfinished = true;
        else delete target.unfinished;
        if (unionUnlocated) target.unlocated_blocking = true;
        if (rowRuledCertifiable && !unionUnlocated) target.ruled_certifiable = true;
        else delete target.ruled_certifiable;
        if (target.status !== 'issues_found' || unionOpen.length > 0 || unionUnlocated || !rowRuledCertifiable || prevUncertifiableEmpty || (rowHasOwnIssues && !nonBlockingOpen?.length)) {
          delete target.non_blocking_open;
        } else {
          const unionNonBlocking = [...new Set([...(target.non_blocking_open ?? []), ...(nonBlockingOpen ?? [])])];
          if (unionNonBlocking.length > 0) target.non_blocking_open = unionNonBlocking;
          else delete target.non_blocking_open;
        }
        target.completed_at = rowAt;
        target.wtree = isChangedStart && startWtree && wtree === target.tree ? startWtree : wtree;
        if (!target.base_sha && typeof row.base_sha === 'string' && SHA40.test(row.base_sha)) target.base_sha = row.base_sha.toLowerCase();
        if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
      } else {
        baseRecords.push({
          id: `review-log:${commitFull.slice(0, 12)}:${row.pass ?? row.skill ?? 'x'}:${stopRowTime(row) || rowAt}`,
          round_kind: (row.scope === 'scoped' || row.scope === 'fix-range' || row.review_scope === 'scoped' || row.review_scope === 'fix-range' || isFixRangeRow || (typeof row.fix_base === 'string' && row.fix_base.trim().length > 0)) ? 'scoped' : 'full',
          source: 'review-log',
          ...(isFixRangeRow ? { fix_range: true as const } : {}),
          ...(isVoiceRow && typeof row.skill === 'string' ? { log_skill: row.skill } : {}),
          pass_id: passTag ?? (typeof row.skill === 'string' && row.skill !== 'review' ? row.skill : undefined),
          head: commitFull,
          tree,
          wtree: isChangedStart && startWtree && wtree === tree ? startWtree : wtree,
          ...(typeof row.merge_base === 'string' && SHA40.test(row.merge_base) ? { merge_base: row.merge_base.toLowerCase() } : {}),
          ...(typeof row.base_sha === 'string' && SHA40.test(row.base_sha) ? { base_sha: row.base_sha.toLowerCase() } : {}),
          started_at: typeof row.review_binding?.started_at === 'string' ? row.review_binding.started_at : rowAt,
          completed_at: rowAt,
          status,
          ...(unfinished ? { unfinished: true as const } : {}),
          blocking_open: mergedOpen,
          ...(nonBlockingOpen ? { non_blocking_open: nonBlockingOpen } : {}),
          ...(hasUnlocatedBlocking ? { unlocated_blocking: true as const } : {}),
          ...(rowRuledCertifiable ? { ruled_certifiable: true as const } : {}),
          ...extractRoundProvenance(row),
          evidence_paths: [reviewLogPath],
        });
        const pushedIdx = baseRecords.length - 1;
        origWtree.push(isChangedStart && startWtree ? startWtree : wtree);
        matchedIdx.add(pushedIdx);
        if (canPromoteFoldedVoiceBlocker) promotableFoldIdx.add(pushedIdx);
        if (rowHasOwnIssues) ownIssuesIdx.add(pushedIdx);
      }
    }
  }

  const records: BranchReviewRound[] = [];
  const retryable: BranchReviewRound[] = [];
  for (const r of baseRecords) {
    if (r.source === 'dispatch') {
      if ((!r.merge_base || !r.base_sha) && r.out) {
        const mfPath = path.join(r.out, 'pass-manifest.json');
        if (fs.existsSync(mfPath)) {
          try {
            const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as { merge_base?: unknown; base_sha?: unknown; diff_base?: unknown; range_base?: unknown };
            if (!r.merge_base) {
              let mb: string | undefined;
              if (typeof mf.merge_base === 'string' && SHA40.test(mf.merge_base)) {
                mb = mf.merge_base.toLowerCase();
              } else if (r.round_kind !== 'scoped' && !mf.range_base && typeof mf.diff_base === 'string' && SHA40.test(mf.diff_base)) {
                const candidate = mf.diff_base.toLowerCase();
                const expectedMb = resolveBaseMergeBase(cwd, r.base ?? base, r.head);
                if (expectedMb && candidate === expectedMb) mb = candidate;
              }
              if (mb) r.merge_base = mb;
            }
            if (!r.base_sha && typeof mf.base_sha === 'string' && SHA40.test(mf.base_sha)) {
              r.base_sha = mf.base_sha.toLowerCase();
            }
          } catch {}
        }
      }
      const inspected = inspectDispatchRound(r);
      if (inspected.state === 'cancelled_zero_readers') continue;
      if (inspected.state === 'incomplete_retryable' && canRetryIncompleteRound(r, rev)) { retryable.push(r); continue; }
      if (inspected.state === 'completed' && r.status === 'in_progress' && inspected.judgedClean) r.status = 'clean';
    }
    records.push(r);
  }
  records.sort((a, b) => (Date.parse(a.started_at) || 0) - (Date.parse(b.started_at) || 0));
  return { records, retryable, gateBlockerIds };
}

const isCleanWithoutOpen = (r: BranchReviewRound): boolean =>
  r.status === 'clean' && !r.unlocated_blocking && !r.blocking_open.some(b => b && b !== '?::');

/**
 * Extract concrete located non-blocking finding IDs from a completed authoritative issues_found
 * row with zero blocking findings. Fails closed (undefined) on any blocker, gate/catastrophic/reopened
 * finding, open-action finding, missing/corrupt/scalar/empty/unlocated evidence, or count mismatch.
 */
const CERT_NON_BLOCKING_COUNT_KEYS = [
  'unrecorded', 'blocking_found', 'blocking_count', 'critical', 'critical_gaps',
  'findings_open', 'issues_open', 'unresolved', 'issues_found', 'findings_total',
] as const;
const RULABLE_NON_BLOCKING_ACTIONS = new Set(['noted', 'deferred', 'skipped']);

function extractCertifiableNonBlockingOpen(
  rawRow: Record<string, any>,
  effectiveRow: Record<string, any>,
  ctx: {
    status: 'clean' | 'issues_found' | 'stopped';
    rowRuledCertifiable: boolean;
    hasUnlocatedBlocking: boolean;
    derivedFileFailed: boolean;
    scalarUnlocatedBlocking: boolean;
    mergedOpen: readonly string[];
    stateRoot: string;
    cwd: string;
    outsideDiff?: (p: string) => boolean;
  },
): string[] | undefined {
  if (
    ctx.status !== 'issues_found' || !ctx.rowRuledCertifiable || ctx.hasUnlocatedBlocking
    || ctx.derivedFileFailed || ctx.scalarUnlocatedBlocking || ctx.mergedOpen.length > 0
  ) return undefined;
  if (typeof rawRow.gate === 'string' && /^(?:fail|failed)$/i.test(rawRow.gate.trim())) return undefined;
  for (const k of CERT_NON_BLOCKING_COUNT_KEYS) {
    const v = rawRow[k];
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) return undefined;
  }
  if ((typeof rawRow.unrecorded === 'number' && rawRow.unrecorded > 0) || (typeof rawRow.blocking_count === 'number' && rawRow.blocking_count > 0)) return undefined;
  const isDerived = rawRow.status_source === 'derived';
  const isFileBackedOrDerived = isDerived
    || (rawRow.findings_file !== undefined && rawRow.findings_file !== null)
    || (rawRow.findings_sha256 !== undefined && rawRow.findings_sha256 !== null);
  let resolvedFindings: unknown[];
  if (isFileBackedOrDerived) {
    if (!Array.isArray(effectiveRow.findings) || effectiveRow.findings.length === 0) return undefined;
    resolvedFindings = effectiveRow.findings;
  } else {
    const validatedInline = resolveAuthoritativeRowFindings(rawRow, ctx.stateRoot, ctx.cwd);
    if (!validatedInline.ok || validatedInline.findings.length === 0) return undefined;
    resolvedFindings = validatedInline.findings;
  }
  const ids = new Set<string>();
  const seenAllBlocking = new Set<string>();
  const seenAllCrit = new Set<string>();
  const seenOutsideOpen = new Set<string>();
  const seenOutsideCrit = new Set<string>();
  let allNonBlocking = 0;
  let openNonBlocking = 0;
  for (let idx = 0; idx < resolvedFindings.length; idx++) {
    const rawItem = resolvedFindings[idx];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return undefined;
    const f = rawItem as Record<string, any>;
    if ((f.blocking !== undefined && typeof f.blocking !== 'boolean') || (f.status !== undefined && typeof f.status !== 'string') || (f.disposition !== undefined && typeof f.disposition !== 'string')) return undefined;
    const blocks = findingBlocks(f) || isGateFindingRow(f) || isCatastrophicOrOneWayFinding(f) || isReopenedFinding(f);
    const crit = isRank4Severity(f.severity) || isRank4Severity(f.severity_tier);
    const rawFid = findingId(f);
    const fid = rawFid || `__idx:${idx}`;
    if (crit) seenAllCrit.add(fid);
    const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
    const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
    const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
    if (blocks) {
      seenAllBlocking.add(fid);
      if (classifyFindingState(f, { mode: 'disposition', outsideDiff: ctx.outsideDiff }).isOpen) return undefined;
      if (isDerived && act === 'deferred' && (!disp || disp === 'deferred') && (!st || st === 'deferred') && isVerifiedOutsideDeferred(f, ctx.outsideDiff)) {
        seenOutsideOpen.add(fid);
        if (crit) seenOutsideCrit.add(fid);
      }
      continue;
    }
    allNonBlocking++;
    if (!isOpenFinding(f)) continue;
    openNonBlocking++;
    if (crit || act === 'open' || st === 'open' || disp === 'open') return undefined;
    const consistentState = (!st || st === act) && (!disp || disp === act);
    if (!(isAuthorizedNonBlockingNote(f) || (isNonBlockingBelowFloor(f) && RULABLE_NON_BLOCKING_ACTIONS.has(act) && consistentState))) return undefined;
    if (!rawFid || rawFid === '?::' || rawFid.startsWith('?:')) return undefined;
    ids.add(rawFid);
  }
  const distinctFindings = seenAllBlocking.size + allNonBlocking;
  if (
    openNonBlocking === 0 || ids.size === 0
    || (typeof rawRow.issues_found === 'number' && rawRow.issues_found > distinctFindings)
    || (typeof rawRow.findings_total === 'number' && rawRow.findings_total > distinctFindings)
    || (typeof rawRow.blocking_found === 'number' && rawRow.blocking_found > seenAllBlocking.size)
    || (typeof rawRow.critical === 'number' && rawRow.critical > seenAllCrit.size)
    || (typeof rawRow.critical_gaps === 'number' && rawRow.critical_gaps > seenOutsideCrit.size)
    || (typeof rawRow.findings_open === 'number' && rawRow.findings_open > openNonBlocking + seenOutsideOpen.size)
    || (typeof rawRow.unresolved === 'number' && rawRow.unresolved > openNonBlocking + seenOutsideOpen.size)
    || (typeof rawRow.issues_open === 'number' && rawRow.issues_open > openNonBlocking)
  ) return undefined;
  return [...ids];
}

/** True ONLY when an owner ruling matches the round's exact reviewed commit (never a stale ancestor or unrelated head). */
function isNoteRuledForRound(
  cwd: string,
  targetHead: string,
  r: BranchReviewRound,
  finding: string,
  ruled: readonly RuledNote[],
): boolean {
  if (!SHA40.test(r.head)) return false;
  const roundHead = r.head.toLowerCase();
  if (roundHead !== targetHead.toLowerCase() && !isAncestor(cwd, roundHead, targetHead)) return false;
  const aliases = new Set(fingerprintAliases(finding));
  return ruled.some(n => SHA40.test(n.head) && n.head.toLowerCase() === roundHead && aliases.has(n.finding));
}

/** True ONLY when an issues_found round had concrete blocking findings (all closed by verified owner rulings/gate dispositions) OR verified non-blocking informational findings (all closed by exact-head owner rulings). */
function isRuledDispositionedRound(
  cwd: string,
  head: string,
  r: BranchReviewRound,
  ruled: readonly RuledNote[],
  gated: readonly GateDisposition[],
  gateIds?: ReadonlySet<string>,
): boolean {
  if (r.status !== 'issues_found' || r.unlocated_blocking || r.ruled_certifiable !== true) return false;
  const realOpen = r.blocking_open.filter(b => b && b !== '?::');
  if (realOpen.length > 0) return realOpen.every(b => isFindingClosed(cwd, head, b, ruled, gated, gateIds));
  const nonBlocking = (r.non_blocking_open ?? []).filter(b => b && b !== '?::' && !b.startsWith('?:'));
  return nonBlocking.length > 0 && nonBlocking.every(b => isNoteRuledForRound(cwd, head, r, b, ruled));
}

const STANDALONE_VOICE_SKILL_IDS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit', 'outside-voice']);

/** True when a round record represents a standalone voice/audit row rather than a full/scoped Step 9 review pass. */
export function isStandaloneVoiceRow(r: BranchReviewRound): boolean {
  return Boolean(
    r.voices_only
    || (r.source === 'review-log' && (
      (typeof r.log_skill === 'string' && STANDALONE_VOICE_SKILL_IDS.has(r.log_skill))
      || (typeof r.pass_id === 'string' && STANDALONE_VOICE_SKILL_IDS.has(r.pass_id))
    )),
  );
}

/** True when a round record is a full substantive review pass eligible to supersede earlier blockers or stops. */
function isFullSupersedingRound(r: BranchReviewRound): boolean {
  return !isStandaloneVoiceRow(r) && !r.fix_range && r.round_kind !== 'scoped';
}

export function isCompletedLocalReadOnlyStep9(r: BranchReviewRound, env: Env): boolean {
  return Boolean(
    r.read_only === true
    && !r.voices_only
    && !isStandaloneVoiceRow(r)
    && !r.fix_range
    && isAuthoritativeForChannel(r, env)
    && (r.status === 'clean' || r.status === 'issues_found'),
  );
}

/** True only when a clean voices_only dispatch round carries a verified citation-correction manifest bound to the exact head/tree. */
function isVerifiedCitationDispatchRound(r: BranchReviewRound): boolean {
  if (r.source !== 'dispatch' || r.voices_only !== true || r.fix_range || r.round_kind === 'scoped' || !r.out) return false;
  try {
    if (fs.lstatSync(r.out).isSymbolicLink()) return false;
    const mfPath = path.join(r.out, 'pass-manifest.json');
    if (fs.lstatSync(mfPath).isSymbolicLink()) return false;
    const m = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as {
      version?: unknown; voices_only?: unknown; next?: unknown; citation?: { base?: unknown };
      readers?: Array<{ docs_only?: unknown; role?: unknown; stage?: unknown; slice?: unknown; retry_of?: unknown }>;
      bound_head?: unknown; bound_tree?: unknown;
    };
    const reader = Array.isArray(m.readers) && m.readers.length === 1 ? m.readers[0] : null;
    return Boolean(
      m.version === 1
      && m.voices_only === true
      && m.next === 'full'
      && m.citation && typeof m.citation === 'object' && typeof m.citation.base === 'string' && SHA40.test(m.citation.base)
      && reader && reader.docs_only === true && reader.role === 'outside-voice' && reader.stage === 'voices' && !reader.slice && !reader.retry_of
      && typeof m.bound_head === 'string' && m.bound_head.toLowerCase() === r.head.toLowerCase()
      && typeof m.bound_tree === 'string' && m.bound_tree.toLowerCase() === r.tree.toLowerCase(),
    );
  } catch {
    return false;
  }
}

/** True when a round may clear a same-head stop: any full non-scoped Step 9 round, or a verified citation-only dispatch round clearing a cap-refusal stop when no Step 9 or external rounds exist. */
function isStopClearingRound(
  r: BranchReviewRound,
  stop: { source: string },
  hasStep9Round: boolean,
  hasExternalRounds: boolean,
): boolean {
  if (isFullSupersedingRound(r)) return true;
  return stop.source === 'cap-refusal' && !hasStep9Round && !hasExternalRounds && isVerifiedCitationDispatchRound(r);
}

/** True when a raw review-log JSONL row is scoped, fix-range, or standalone-voice and must not supersede full-round blockers. */
function isNonSupersedingReviewLogRow(row: Record<string, any>): boolean {
  return Boolean(
    row.scope === 'scoped'
    || row.scope === 'fix-range'
    || row.review_scope === 'scoped'
    || row.review_scope === 'fix-range'
    || row.round_kind === 'scoped'
    || (typeof row.fix_base === 'string' && row.fix_base.trim().length > 0)
    || row.review_binding?.state === 'fix-range'
    || (typeof row.skill === 'string' && STANDALONE_VOICE_SKILL_IDS.has(row.skill)),
  );
}

/** True ONLY when a round is cleanly verified on a clean tree with 0 open blockers, or is a ruled-dispositioned issues_found round whose every blocker is closed by verified owner rulings/gate dispositions at targetHead. */
export function isVerifiedResolvedRound(
  cwd: string,
  env: Env,
  branch: string,
  targetHead: string,
  r: BranchReviewRound,
  gateIds?: ReadonlySet<string>,
): boolean {
  if (r.fix_range) return false;
  if (r.wtree && r.wtree !== r.tree) return false;
  if (isCleanWithoutOpen(r)) return true;
  if (r.status !== 'issues_found' || r.unlocated_blocking || r.ruled_certifiable !== true) return false;
  const slug = resolveSlug(cwd, env);
  if (!hasApprovalsSource(resolveStateRoot(env), slug, branch, env)) return false;
  return isRuledDispositionedRound(cwd, targetHead, r, readRuledNotes(cwd, env, branch), readGateDispositions(cwd, env, branch), gateIds);
}

/** True when a scoped round (excluding unverified fix-range rows) is anchored by an earlier completed full round on a strict ancestor commit with matching merge base. */
export function hasAnchoredFullPrior(
  cwd: string,
  records: readonly BranchReviewRound[],
  scopedRec: BranchReviewRound,
  base?: string,
): boolean {
  if (scopedRec.round_kind !== 'scoped' || scopedRec.fix_range) return false;
  const effBase = resolveBaseBranch(cwd, base);
  const scopedMb = scopedRec.merge_base && SHA40.test(scopedRec.merge_base)
    ? scopedRec.merge_base.toLowerCase()
    : resolveBaseMergeBase(cwd, effBase, scopedRec.head);
  if (!scopedMb) return false;
  return records.some(r => {
    if (
      r === scopedRec
      || r.fix_range
      || isStandaloneVoiceRow(r)
      || r.read_only
      || r.round_kind === 'scoped'
      || (r.wtree && r.wtree !== r.tree)
      || (r.status !== 'clean' && r.status !== 'issues_found')
      || r.head === scopedRec.head
      || !isAncestor(cwd, r.head, scopedRec.head)
    ) return false;
    const anchorMb = r.merge_base && SHA40.test(r.merge_base)
      ? r.merge_base.toLowerCase()
      : (!scopedRec.merge_base ? resolveBaseMergeBase(cwd, effBase, r.head) : null);
    return Boolean(anchorMb && anchorMb === scopedMb);
  });
}

const READ_ONLY_REVIEW_SCOPE = /^read_only_review\s+([0-9a-f]{40})$/i;

/**
 * Verify an explicit Captain/owner authorization in gstack-approvals for one non-mutating
 * read-only final verification review bound to the exact 40-hex HEAD.
 * Fails closed on missing store, non-approved rows, gstack self-actor, agent-paraphrased words,
 * or any HEAD mismatch (including commits after authorization).
 */
function locateWithEnvSlug(cwd: string, branch: string, env: Env): ReturnType<typeof locate> {
  const needSlugSync = env !== process.env && (env.GSTACK_PROJECT_SLUG ?? '') !== (process.env.GSTACK_PROJECT_SLUG ?? '');
  if (!needSlugSync) return locate({ cwd, branch, env });
  const prevSlug = process.env.GSTACK_PROJECT_SLUG;
  try {
    if (env.GSTACK_PROJECT_SLUG === undefined) delete process.env.GSTACK_PROJECT_SLUG;
    else process.env.GSTACK_PROJECT_SLUG = env.GSTACK_PROJECT_SLUG;
    return locate({ cwd, branch, env });
  } finally {
    if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
    else process.env.GSTACK_PROJECT_SLUG = prevSlug;
  }
}

export function readAuthorizedReadOnlyReview(
  cwd: string,
  env: Env,
  branch: string,
  head: string,
): { id: string; by: string; head: string; words: string } | null {
  if (!SHA40.test(head)) return null;
  const slug = resolveSlug(cwd, env);
  if (!hasApprovalsSource(resolveStateRoot(env), slug, branch, env)) return null;
  const loc = locateWithEnvSlug(cwd, branch, env);
  if ('code' in loc) return null;
  const target = head.toLowerCase();
  let match: { id: string; by: string; head: string; words: string } | null = null;
  for (const r of readRecord(loc).rows) {
    if (!isAuthoritativeForChannel(r, env)) continue;
    if (r.outcome !== 'approved') continue;
    if (!r.by?.trim() || isGstackActor(r.by)) continue;
    if (!r.words?.trim() || r.words_by) continue;
    const m = READ_ONLY_REVIEW_SCOPE.exec(r.scope.trim());
    if (!m || m[1]!.toLowerCase() !== target) continue;
    match = { id: r.id, by: r.by.trim(), head: target, words: r.words.trim() };
  }
  return match;
}

function checkReadOnlyReviewRejection(
  cwd: string,
  env: Env,
  branch: string,
  head: string,
  opts?: { floorHead?: string; floorCompletedMs?: number; predecessorBranch?: string },
): { rejectedAtHead: boolean; rejectedSinceFloor: boolean; storeError?: string } {
  if (!SHA40.test(head)) return { rejectedAtHead: false, rejectedSinceFloor: false };
  const slug = resolveSlug(cwd, env);
  const stateRoot = resolveStateRoot(env);
  const branches = opts?.predecessorBranch && opts.predecessorBranch !== branch
    ? [opts.predecessorBranch, branch]
    : [branch];
  const target = head.toLowerCase();
  const floor = opts?.floorHead && SHA40.test(opts.floorHead) ? opts.floorHead.toLowerCase() : null;
  const floorMs = opts?.floorCompletedMs;
  const latestByHead = new Map<string, { outcome: 'approved' | 'rejected'; ts: number; nonFiniteTs: boolean }>();
  for (const b of branches) {
    if (!hasApprovalsSource(stateRoot, slug, b, env)) continue;
    const loc = locateWithEnvSlug(cwd, b, env);
    if ('code' in loc) return { rejectedAtHead: false, rejectedSinceFloor: false, storeError: loc.message };
    // diff-guard-ok: bounded 1-2 branch approval mirror probe (current + optional predecessor)
    const capyMirrors = probeCapyDriveApprovalMirrors(cwd, env, loc.slug || slug, b);
    if ('error' in capyMirrors) return { rejectedAtHead: false, rejectedSinceFloor: false, storeError: capyMirrors.error };
    const storeFiles = [...new Set([...(loc.read_also ?? []), loc.mirror, loc.file, ...capyMirrors.files].filter((f): f is string => Boolean(f)))];
    const anchorRoots = [stateRoot, ...(env.GSTACK_APPROVALS_DIR ? [env.GSTACK_APPROVALS_DIR] : []), ...capyMirrors.anchorRoots];
    const parsedRows = readValidatedApprovalHoldRows(storeFiles, env, anchorRoots);
    if ('error' in parsedRows) return { rejectedAtHead: false, rejectedSinceFloor: false, storeError: parsedRows.error };
    for (const r of parsedRows.rows) {
      if (!isAuthoritativeForChannel(r, env)) continue;
      if (!r.by?.trim() || isGstackActor(r.by)) continue;
      const m = READ_ONLY_REVIEW_SCOPE.exec(r.scope.trim());
      if (!m) continue;
      if (r.outcome === 'approved' && (!r.words?.trim() || r.words_by)) continue;
      if (r.outcome !== 'approved' && r.outcome !== 'rejected') continue;
      const sha = m[1]!.toLowerCase();
      const ts = Date.parse(r.recorded_at ?? r.date ?? '');
      const nonFiniteTs = !Number.isFinite(ts);
      const effTs = nonFiniteTs
        ? (r.outcome === 'rejected' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY)
        : ts;
      const prev = latestByHead.get(sha);
      // Equal-timestamp ties break fail-closed in favor of rejected.
      if (!prev || effTs > prev.ts || (effTs === prev.ts && (r.outcome === 'rejected' || prev.outcome !== 'rejected'))) {
        latestByHead.set(sha, { outcome: r.outcome, ts: effTs, nonFiniteTs });
      }
    }
  }
  const rejectedAtHead = latestByHead.get(target)?.outcome === 'rejected';
  let rejectedSinceFloor = false;
  if (floor || (floorMs !== undefined && Number.isFinite(floorMs))) {
    for (const [sha, entry] of latestByHead) {
      if (entry.outcome !== 'rejected' || sha === target) continue;
      // diff-guard-ok: bounded per-branch rejected read_only_review approval rows
      const matchesFloorAncestry = Boolean(floor && (sha === floor || isAncestor(cwd, floor, sha)));
      // diff-guard-ok: bounded per-branch check for strictly older pre-floor rejections
      const strictlyPredatesFloor = Boolean(floor && sha !== floor && isAncestor(cwd, sha, floor));
      const matchesFloorTime = entry.nonFiniteTs
        ? !strictlyPredatesFloor
        : Boolean(floorMs !== undefined && Number.isFinite(floorMs) && entry.ts >= floorMs);
      if (matchesFloorAncestry || matchesFloorTime) {
        rejectedSinceFloor = true;
        break;
      }
    }
  }
  return { rejectedAtHead, rejectedSinceFloor };
}

function guardActiveConvergence(
  cwd: string,
  env: Env,
  args: Parameters<typeof checkActiveConvergenceGuard>[2] & { summary: BranchRoundSummary },
): ReturnType<typeof checkActiveConvergenceGuard> {
  const rej = checkReadOnlyReviewRejection(cwd, env, args.summary.branch, args.summary.revision.head, {
    predecessorBranch: args.summary.task_continuity?.predecessor_branch ?? undefined,
  });
  if (rej.storeError || rej.rejectedAtHead) {
    return {
      allowed: false,
      reason: rej.storeError
        ? `approval store unreadable or malformed (${rej.storeError})`
        : 'Captain rejected read_only_review for this HEAD',
    };
  }
  return checkActiveConvergenceGuard(cwd, env, args);
}

type ReadOnlyReviewAuth =
  | { kind: 'approved'; id: string; by: string; head: string; words: string }
  | { kind: 'self-verified'; head: string };

type ReadOnlyReviewAuthResult =
  | { ok: true; auth: ReadOnlyReviewAuth }
  | { ok: false; refusalReason?: string; suppressHint?: boolean };

function persistedCheckBranches(summary: BranchRoundSummary): string[] {
  return [...new Set([
    summary.branch,
    ...(summary.task_continuity?.predecessor_branch ? [summary.task_continuity.predecessor_branch] : []),
    ...(summary.carried_lineage_logs ?? []).map(p => p.branch),
  ])];
}

function checkPersistedConvergenceRefusal(env: Env, summary: BranchRoundSummary): string | null {
  if (summary.task_continuity?.carried_history?.persisted_convergence_rollback === true) {
    return 'convergence rollback is active (persisted_rollback_active)';
  }
  const checkBranches = persistedCheckBranches(summary);
  for (const checkBranch of checkBranches) {
    const persisted = isPersistedRollbackActive(env, summary.slug, checkBranch);
    if (persisted.active) {
      if (persisted.reason && persisted.reason !== 'persisted_rollback_active') {
        return `convergence fail-closed: ${persisted.reason}`;
      }
      return 'convergence rollback is active (persisted_rollback_active)';
    }
    if (persisted.state) {
      const val = validatePersistedConvergenceState(persisted.state, Date.now());
      if (!val.ok) return 'convergence fail-closed: persisted convergence state invalid';
      if (val.data.priorStopLocked) return 'permanent persisted convergence stop lock (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)';
    }
  }
  return null;
}

function hasPersistedPriorStopLock(env: Env, summary: BranchRoundSummary): boolean {
  const checkBranches = persistedCheckBranches(summary);
  for (const checkBranch of checkBranches) {
    const persisted = isPersistedRollbackActive(env, summary.slug, checkBranch);
    if (persisted.state) {
      const val = validatePersistedConvergenceState(persisted.state, Date.now());
      if (val.ok && val.data.priorStopLocked) return true;
    }
  }
  return false;
}

/**
 * Evaluate exact-HEAD read-only final verification authorization.
 * Honors explicit Captain/owner approval first (including under fixed2 opt-out and soft PR_ROUND_CAP
 * stops), and under default-ON convergence mode allows owning PR lanes to self-proceed on AT MOST ONE
 * non-mutating post-review exact-HEAD verification pass (or continue that already-admitted same-head
 * pass across stage/render/voices) after a clean or fully-ruled local branch review round, a clean
 * descendant tree, zero unresolved blockers, zero prior stop locks or convergence/churn refusals,
 * zero prior non-cancelled read-only passes, zero ship/continuity holds, no Captain read_only_review
 * rejection at HEAD or since the latest reviewed commit, and satisfied explicit cost/elapsed ceilings.
 */
function evaluateReadOnlyReviewAuth(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  ledger: BranchRoundLedger,
  opts: DispatchGateOptions,
  allowSameHeadActive = false,
): ReadOnlyReviewAuthResult {
  const rev = summary.revision;
  const predBranch = summary.task_continuity?.predecessor_branch ?? undefined;
  const rejAtHead = checkReadOnlyReviewRejection(cwd, env, summary.branch, rev.head, { predecessorBranch: predBranch });
  if (rejAtHead.storeError) {
    return { ok: false, refusalReason: `approval store unreadable or malformed (${rejAtHead.storeError})` };
  }
  if (rejAtHead.rejectedAtHead) {
    return { ok: false, refusalReason: 'Captain rejected read_only_review for this HEAD', suppressHint: true };
  }
  if (hasPersistedPriorStopLock(env, summary)) {
    return { ok: false, refusalReason: 'permanent persisted convergence stop lock (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)', suppressHint: true };
  }
  const explicit = readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head);
  if (explicit) return { ok: true, auth: { kind: 'approved', ...explicit } };
  if (!allowSameHeadActive && !opts.postReview) return { ok: false };
  const capMode = resolveReviewCapMode(env);
  if (capMode.resolved === 'invalid_fail_closed') {
    return { ok: false, refusalReason: `convergence fail-closed: invalid_fail_closed (${capMode.source})`, suppressHint: true };
  }
  if (capMode.mode !== 'convergence') return { ok: false };
  const persistedRefusal = checkPersistedConvergenceRefusal(env, summary);
  if (persistedRefusal) return { ok: false, refusalReason: persistedRefusal, suppressHint: true };
  const ceilingHit = checkExplicitConvergenceCeilings(env, summary);
  if (ceilingHit) return { ok: false, refusalReason: ceilingHit, suppressHint: true };
  if (!SHA40.test(rev.head) || rev.dirty || rev.wtree !== rev.tree) return { ok: false };
  if ((!allowSameHeadActive && opts.blockingOpen) || opts.hosted?.hostedError) return { ok: false };
  if (summary.rejected_ship_holds.length > 0 || summary.task_continuity?.active_holds.blocking_dispatch) return { ok: false };
  if (summary.unconsumed_starts.length > 0) return { ok: false };
  if (isExternalStopLocked(summary, ledger, opts, false, env)) return { ok: false };
  const authStops = summary.stops.filter(s => isAuthoritativeForChannel(s, env));
  const authRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const activeRoRound = allowSameHeadActive
    ? (authRecs.findLast(r => r.read_only === true && r.head === rev.head && r.tree === rev.tree && !r.voices_only && inspectDispatchRound(r).state !== 'cancelled_zero_readers')
      ?? ledger.rounds.findLast(r => isAuthoritativeForChannel(r, env) && r.read_only === true && r.head === rev.head && r.tree === rev.tree && !r.voices_only && inspectDispatchRound(r).state !== 'cancelled_zero_readers'))
    : undefined;
  const activeRoStartMs = activeRoRound ? Date.parse(activeRoRound.started_at) : NaN;
  const isDuplicateSameHeadStopForActiveRo = (s: BranchRoundStop): boolean => {
    if (!allowSameHeadActive || !activeRoRound) return false;
    if (s.source !== 'cap-refusal' || s.head !== rev.head || s.tree !== rev.tree) return false;
    if (isHardPermanentStopLock(s) || isPreservedMachineLocalStopReason(s.reason)) return false;
    const stopMs = Date.parse(s.at ?? '');
    return !Number.isFinite(activeRoStartMs) || !Number.isFinite(stopMs) || stopMs >= activeRoStartMs;
  };
  if (authStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env))) return { ok: false };
  if (authStops.some(s => isActiveCapRefusalAt(s, rev, summary, env) && isPreservedMachineLocalStopReason(s.reason))) return { ok: false };
  if (authStops.some(s => isStopPermanentWithLedger(s, authStops, authRecs) && !isClearedForReview(s, rev, summary, env) && !isDuplicateSameHeadStopForActiveRo(s))) return { ok: false };
  if (!allowSameHeadActive && authStops.some(s =>
    !isTransientOrReversibleStop(s)
    && !isClearedForReview(s, rev, summary, env)
    && !(s.source === 'cap-refusal' && s.head !== rev.head && /persisted_state_corrupt_json/i.test(s.reason ?? ''))
  )) return { ok: false };
  if (!allowSameHeadActive && authStops.some(s =>
    isActiveCapRefusalAt(s, rev, summary, env)
    && s.reversible_opt_out !== true
    && s.transient_refusal !== true
    && !isTransientRefusalReason(s.reason)
  )) return { ok: false };
  if (allowSameHeadActive) {
    if (!activeRoRound) return { ok: false };
  } else {
    if (summary.unresolved_blockers.length > 0 || summary.unlocated_blocking) return { ok: false };
    const hasAnyReadOnlyRound =
      authRecs.some(r => r.read_only === true && !r.voices_only && inspectDispatchRound(r).state !== 'cancelled_zero_readers')
      || ledger.rounds.some(r => isAuthoritativeForChannel(r, env) && r.read_only === true && !r.voices_only && inspectDispatchRound(r).state !== 'cancelled_zero_readers');
    if (hasAnyReadOnlyRound) return { ok: false };
  }
  const carriedIds = new Set(summary.carried_record_ids ?? []);
  if (
    summary.has_external_rounds
    || (summary.external_prior_rounds ?? 0) > 0
    || (summary.task_continuity?.carried_history?.external_prior_rounds ?? 0) > 0
  ) return { ok: false };
  const localFixRecs = authRecs.filter(r => !r.read_only && !r.voices_only && !r.log_skill && !r.fix_range && !carriedIds.has(r.id));
  if (localFixRecs.length === 0) return { ok: false };
  const latestLocalFix = localFixRecs.at(-1)!;
  const floorCompletedMs = Date.parse(latestLocalFix.completed_at ?? latestLocalFix.started_at ?? '');
  const rejSinceFix = checkReadOnlyReviewRejection(cwd, env, summary.branch, rev.head, {
    ...(SHA40.test(latestLocalFix.head) ? { floorHead: latestLocalFix.head } : {}),
    floorCompletedMs: Number.isFinite(floorCompletedMs) ? floorCompletedMs : undefined,
    predecessorBranch: predBranch,
  });
  if (rejSinceFix.storeError) {
    return { ok: false, refusalReason: `approval store unreadable or malformed (${rejSinceFix.storeError})` };
  }
  if (rejSinceFix.rejectedSinceFloor) {
    return { ok: false, refusalReason: 'Captain rejected read_only_review after the latest reviewed commit; explicit Captain authorization is required' };
  }
  const nonReadOnlyAuthCount = authRecs.filter(r => !r.read_only).length;
  if (summary.rounds > nonReadOnlyAuthCount) return { ok: false };
  const gateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
  if (!isVerifiedResolvedRound(cwd, env, summary.branch, rev.head, latestLocalFix, gateIds)) return { ok: false };
  if (!SHA40.test(latestLocalFix.head) || latestLocalFix.head === rev.head || latestLocalFix.tree === rev.tree) return { ok: false };
  if (!isAncestor(cwd, latestLocalFix.head, rev.head)) return { ok: false };
  return { ok: true, auth: { kind: 'self-verified', head: rev.head.toLowerCase() } };
}

function resolveReadOnlyReviewAuth(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  ledger: BranchRoundLedger,
  opts: DispatchGateOptions,
  allowSameHeadActive = false,
): ReadOnlyReviewAuth | null {
  const res = evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, allowSameHeadActive);
  return res.ok ? res.auth : null;
}

/**
 * Read active rejected shipping/merge/owner hold approvals for this branch.
 * Fails closed when an explicit owner rejection applies (across follow-up commits),
 * and only clears a hold when a later genuine non-gstack owner approval in the owner's
 * own words explicitly approves the same scope.
 */
function readValidatedApprovalHoldRows(
  storeFiles: readonly string[],
  env: Env,
  anchorRoots: readonly string[] = [],
): { rows: Array<ReturnType<typeof readRecord>['rows'][number]> } | { error: string } {
  const rows: Array<ReturnType<typeof readRecord>['rows'][number]> = [];
  const seenExact = new Set<string>();
  for (const file of storeFiles) {
    const fileState = probePath(file);
    if (fileState === 'unreadable') return { error: `unreadable approval store path ${file}` };
    if (fileState === 'absent') {
      const ancestorErr = probeAncestors(file, anchorRoots);
      if (ancestorErr) return { error: ancestorErr };
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const rawLines = raw.split('\n');
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const line = rawLines[idx]!;
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        return { error: `corrupt JSONL at ${file}:${idx + 1} (${err instanceof Error ? err.message : String(err)}); inspect and repair or remove the malformed line` };
      }
      const row = parsed as Record<string, unknown> | null;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return { error: `malformed approval row at ${file}:${idx + 1}; inspect and repair or remove the malformed line` };
      }
      if (typeof row.schema_version === 'number' && Number.isInteger(row.schema_version) && row.schema_version > 1) {
        continue;
      }
      if (
        row.schema_version !== 1
        || typeof row.id !== 'string' || !row.id.trim()
        || typeof row.scope !== 'string'
        || typeof row.recorded_at !== 'string'
        || typeof row.outcome !== 'string' || !VALID_APPROVAL_OUTCOMES.has(row.outcome)
      ) {
        return { error: `malformed approval row at ${file}:${idx + 1}; inspect and repair or remove the malformed line` };
      }
      const typed = row as unknown as ReturnType<typeof readRecord>['rows'][number];
      if (!isAuthoritativeForChannel(typed, env)) continue;
      const dedupKey = JSON.stringify([typed.id, typed.scope, typed.outcome, typed.recorded_at, typed.by ?? '', typed.words ?? '', typed.source ?? '', (typed as any).words_by ?? '']);
      if (seenExact.has(dedupKey)) continue;
      seenExact.add(dedupKey);
      rows.push(typed);
    }
  }
  return { rows };
}

type HoldRows = { rows: ReturnType<typeof readRecord>['rows'][number][] } | { refused: RejectedShipHold[] };

export function readShipHoldRows(cwd: string, env: Env, effectiveBranch: string): HoldRows {
  const stateRoot = resolveStateRoot(env);
  const slug = resolveSlug(cwd, env);
  const predBound = inspectBoundContinuityOutsideRepo(env, slug, effectiveBranch);
  if (predBound.error) {
    return { refused: [{
      id: 'APPROVAL_RECORD_UNREADABLE',
      scope: 'ship_hold',
      by: 'approval-store',
      ask: `approval store continuity check failed (${predBound.error}); refusing to skip shipping hold check`,
      words: predBound.error,
      recorded_at: '',
    }] };
  }
  const holdBranches = predBound.predecessorBranch && predBound.predecessorBranch !== effectiveBranch ? [predBound.predecessorBranch, effectiveBranch] : [effectiveBranch];
  const allRows: ReturnType<typeof readRecord>['rows'][number][] = [];
  const needSlugSync = env !== process.env && (env.GSTACK_PROJECT_SLUG ?? '') !== (process.env.GSTACK_PROJECT_SLUG ?? '');
  for (const holdBranch of holdBranches) {
    if (!hasApprovalsSource(stateRoot, slug, holdBranch, env)) continue;
    let loc: ReturnType<typeof locate>;
    if (needSlugSync) {
      const prevSlug = process.env.GSTACK_PROJECT_SLUG;
      try {
        if (env.GSTACK_PROJECT_SLUG === undefined) delete process.env.GSTACK_PROJECT_SLUG;
        else process.env.GSTACK_PROJECT_SLUG = env.GSTACK_PROJECT_SLUG;
        loc = locate({ cwd, branch: holdBranch, env });
      } finally {
        if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
        else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      }
    } else {
      loc = locate({ cwd, branch: holdBranch, env });
    }
    if ('code' in loc) {
      return { refused: [{
        id: loc.code,
        scope: 'ship_hold',
        by: 'approval-store',
        ask: loc.message,
        words: loc.message,
        recorded_at: '',
      }] };
    }
    const capyMirrors = probeCapyDriveApprovalMirrors(cwd, env, loc.slug || slug, holdBranch);
    if ('error' in capyMirrors) {
      return { refused: [{
        id: 'APPROVAL_RECORD_UNREADABLE',
        scope: 'ship_hold',
        by: 'approval-store',
        ask: `approval store integrity check failed (${capyMirrors.error}); refusing to skip shipping hold check`,
        words: capyMirrors.error,
        recorded_at: '',
      }] };
    }
    const storeFiles = [...new Set([...(loc.read_also ?? []), loc.mirror, loc.file, ...capyMirrors.files].filter((f): f is string => Boolean(f)))];
    const anchorRoots = [stateRoot, ...(env.GSTACK_APPROVALS_DIR ? [env.GSTACK_APPROVALS_DIR] : []), ...capyMirrors.anchorRoots];
    const parsedRows = readValidatedApprovalHoldRows(storeFiles, env, anchorRoots);
    if ('error' in parsedRows) {
      return { refused: [{
        id: 'APPROVAL_RECORD_UNREADABLE',
        scope: 'ship_hold',
        by: 'approval-store',
        ask: `approval store integrity check failed (${parsedRows.error}); refusing to skip shipping hold check`,
        words: parsedRows.error,
        recorded_at: '',
      }] };
    }
    allRows.push(...parsedRows.rows);
  }
  return { rows: allRows };
}

/** The lost reviews the owner ruled this branch may ship without. */
export function lostReviewRulings(cwd: string, env: Env, branch: string): ReadonlySet<string> {
  const read = readShipHoldRows(cwd, env, branch);
  return 'rows' in read ? ruledLostReviews(cwd, read.rows.filter(r => isAuthoritativeForChannel(r, env))) : new Set();
}

/** The typed holds the owner lifted on this branch. The approval record is read only when there is a typed hold to lift. */
function liftsFor(cwd: string, env: Env, branch: string | undefined, stops: readonly BranchRoundStop[], ...bodies: Array<string | undefined>): LiftedHolds {
  const held = stops.some(isTypedStop) || bodies.some(b => b && receiptRuns(b).some(r => r.mark === 'stop' && isTypedStop({ ...r, source: 'stop' })));
  const read = held && branch ? readShipHoldRows(cwd, env, branch) : undefined;
  return read && 'rows' in read ? liftedHolds(read.rows.filter(r => isAuthoritativeForChannel(r, env))) : new Map();
}

/** The branch ledger as every check reads it, with lifted holds taken off. Never write it back: the record keeps what was typed. */
function liveBranchRoundLedger(cwd: string, env: Env, file: string, branch: string, slug: string): BranchRoundLedger {
  const ledger = readBranchRoundLedger(file, branch, slug);
  const lifted = liftsFor(cwd, env, branch, ledger.stops);
  return lifted.size ? { ...ledger, stops: ledger.stops.map(s => withoutLiftedHold(s, lifted)) } : ledger;
}

/** A typed hold read from a pull request, kept in this machine's ledger as itself, so an approval can still name it. */
function saveHolds(ledger: BranchRoundLedger, holds: readonly ReceiptRun[] = []): boolean {
  const fresh = holds.filter(h => h.run !== REJECTION_RUN && !ledger.stops.some(s => isTypedStop(s) && holdId(s) === holdId(h)));
  for (const h of fresh) ledger.stops.push({
    at: h.at!, ...(h.run ? { run: h.run } : {}), head: h.head.toLowerCase(), tree: (h.tree ?? '').toLowerCase(), rounds: 0, cap: BRANCH_ROUND_CAP, reason: h.reason ?? 'PR_ROUND_CAP',
    unresolved_blockers: [], evidence_paths: [], source: 'stop', explicit_human_stop: true, ...(h.tool_channel ? { tool_channel: h.tool_channel } : {}), ...(h.lab_name ? { lab_name: h.lab_name } : {}), ...(h.tool_sha ? { tool_sha: h.tool_sha } : {}),
  });
  return fresh.length > 0;
}

export function readActiveRejectedShipHolds(
  cwd: string,
  env: Env = process.env,
  branch?: string,
  opts?: { requireBranch?: boolean; requireResolvedBranch?: boolean },
): RejectedShipHold[] {
  const explicitBranch = branch?.trim() || '';
  if (opts?.requireBranch && !explicitBranch) {
    return [{
      id: 'MISSING_BRANCH_NAME',
      scope: 'ship_hold',
      by: 'approval-store',
      ask: 'PR headRefName is empty; refusing to skip shipping hold check',
      words: 'missing branch name',
      recorded_at: '',
    }];
  }
  const effectiveBranch = explicitBranch || git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) || '';
  if (!effectiveBranch) {
    if (opts?.requireResolvedBranch) {
      return [{
        id: 'MISSING_BRANCH_NAME',
        scope: 'ship_hold',
        by: 'approval-store',
        ask: 'HEAD is detached and no branch name was provided; refusing to skip shipping hold check',
        words: 'detached HEAD without branch name',
        recorded_at: '',
      }];
    }
    return [];
  }
  const read = readShipHoldRows(cwd, env, effectiveBranch);
  if ('refused' in read) return read.refused;
  return activeRejectedShipHolds(read.rows, by => !isGstackActor(by));
}

export function formatRejectedShipHoldsReason(holds: readonly RejectedShipHold[], branch?: string): string {
  const clean = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/[\[\]]/g, '').replace(/\s+/g, ' ').trim();
  const detail = holds
    .map(h => `${clean(h.id)}[scope=${clean(h.scope)}]`)
    .join('; ');
  const safeBranch = branch ? clean(branch) : '';
  return `explicit rejected shipping authorization hold active${safeBranch ? ` on branch=${safeBranch}` : ''} (${detail}; outcome=rejected)`;
}

export function checkOutsideRepoHoldsAndStops(
  cwd: string,
  env: Env = process.env,
  opts: { branch?: string; requireBranch?: boolean; requireResolvedBranch?: boolean; head?: string; tree?: string; body?: string } = {},
): { blocked: true; reason: string; blockers: string[] } | { blocked: false } {
  const holds = readActiveRejectedShipHolds(cwd, env, opts.branch, {
    requireBranch: opts.requireBranch,
    requireResolvedBranch: opts.requireResolvedBranch,
  });
  if (holds.length > 0) {
    return { blocked: true, reason: formatRejectedShipHoldsReason(holds, opts.branch), blockers: [] };
  }
  const head = (opts.head ?? '').toLowerCase();
  const tree = (opts.tree ?? '').toLowerCase();
  const body = bodyWithoutLiftedHolds(opts.body ?? '', liftsFor(cwd, env, opts.branch, [], opts.body));
  const permRun = receiptRuns(body)
    .filter(r => isAuthoritativeForChannel(r, env) && r.mark === 'stop' && isHardPermanentStopLock({ source: 'stop', mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop }))
    .at(-1);
  if (permRun) {
    return {
      blocked: true,
      reason: `permanent PR-body stop lock${head ? ` at ${head.slice(0, 12)}` : ''} (${permRun.reason ?? 'stop'}; stop_retroactive_unlock_forbidden)`,
      blockers: [],
    };
  }
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  const effBranch = opts.branch?.trim() || '';
  if (envSlug && envSlug !== '.' && envSlug !== '..' && effBranch) {
    const stateRoot = resolveStateRoot(env);
    const cont = inspectBoundContinuityOutsideRepo(env, envSlug, effBranch);
    if (cont.error) {
      return { blocked: true, reason: `TASK_CONTINUITY_HOLD: ${cont.error}`, blockers: [] };
    }
    if (cont.holdReason) {
      return { blocked: true, reason: cont.holdReason, blockers: [] };
    }
    const checkBranches = cont.predecessorBranch && cont.predecessorBranch !== effBranch ? [effBranch, cont.predecessorBranch] : [effBranch];
    for (const checkBranch of checkBranches) {
      const persisted = isPersistedRollbackActive(env, envSlug, checkBranch);
      if (persisted.active) {
        return {
          blocked: true,
          reason: `persisted convergence state lock on ${checkBranch} (${persisted.reason ?? 'persisted_rollback_active'})`,
          blockers: [],
        };
      }
      if (persisted.state) {
        const vState = validatePersistedConvergenceState(persisted.state, Date.now());
        if (!vState.ok || vState.data.priorStopLocked) {
          return {
            blocked: true,
            reason: !vState.ok
              ? `persisted convergence state lock on ${checkBranch} (${vState.reason})`
              : `permanent persisted convergence stop lock on ${checkBranch} (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)`,
            blockers: [],
          };
        }
      }
      const ledgerFile = path.join(stateRoot, 'projects', envSlug, 'review-rounds', `${branchKey(checkBranch)}.json`);
      const ancestorErr = probeAncestors(ledgerFile, [stateRoot]);
      if (ancestorErr) {
        return { blocked: true, reason: `unreadable branch review ledger ancestor on ${checkBranch} (${ancestorErr})`, blockers: [] };
      }
      const ledgerState = probeDirEntryKind(ledgerFile);
      if (ledgerState === 'unreadable' || ledgerState === 'dir') {
        return { blocked: true, reason: `unreadable branch review ledger on ${checkBranch} (${path.basename(ledgerFile)})`, blockers: [] };
      }
      if (ledgerState === 'file') {
        let l: BranchRoundLedger;
        try {
          l = liveBranchRoundLedger(cwd, env, ledgerFile, checkBranch, envSlug);
        } catch (err) {
          return {
            blocked: true,
            reason: `unreadable branch review ledger on ${checkBranch} (${err instanceof Error ? err.message : String(err)})`,
            blockers: [],
          };
        }
        if (l.external_prior_hard_stop_locked === true) {
          return {
            blocked: true,
            reason: `permanent external PR stop lock on ${checkBranch} (prior PR hard stop; stop_retroactive_unlock_forbidden)`,
            blockers: [],
          };
        }
        const authStops = l.stops.filter(s => isAuthoritativeForChannel(s, env));
        const hardStop = authStops.filter(s => isHardPermanentStopLock(s)).at(-1);
        if (hardStop) {
          return {
            blocked: true,
            reason: `permanent stop lock on ${checkBranch} (${hardStop.reason}; stop_retroactive_unlock_forbidden)`,
            blockers: [],
          };
        }
        if (head || tree) {
          const sameRevPreserved = authStops.filter(s =>
            isPreservedMachineLocalStopReason(s.reason)
            && (
              (head && (s.head === head || (head.length >= 12 && s.head.startsWith(head)) || (s.head.length >= 12 && head.startsWith(s.head))))
              || (tree && s.tree === tree)
            ),
          ).at(-1);
          if (sameRevPreserved) {
            return {
              blocked: true,
              reason: `preserved stop lock on ${checkBranch}${head ? ` at ${head.slice(0, 12)}` : ''} (${sameRevPreserved.reason})`,
              blockers: [],
            };
          }
        }
      }
    }
  }
  return { blocked: false };
}

function resolveBaseMergeBase(cwd: string, base: string | undefined, targetHead: string): string | null {
  if (!base?.trim()) return null;
  const b = base.trim();
  const candidates = b.startsWith('origin/') ? [b, b.slice('origin/'.length)] : [`origin/${b}`, b];
  for (const ref of candidates) {
    const mb = git(cwd, ['merge-base', ref, targetHead])?.trim().toLowerCase();
    if (mb && SHA40.test(mb)) return mb;
  }
  return null;
}

function buildExactEvidence(
  cwd: string,
  rev: ExactRevision,
  completed: readonly BranchReviewRound[],
  unresolved: readonly string[],
  rounds: number,
  preserved: string[],
  hasUnlocatedOpen = false,
  isRuledAtHead: (r: BranchReviewRound) => boolean = () => false,
  env: Env = process.env,
  baseCheck?: { base?: string; mergeBase?: string | null },
): ExactRevisionEvidence {
  const normBase = (b: string | undefined) => b?.trim().replace(/^origin\//, '') ?? '';
  const matchesBase = (r: BranchReviewRound): boolean => {
    if (!baseCheck?.base && !baseCheck?.mergeBase) return true;
    if (baseCheck.mergeBase && r.merge_base && SHA40.test(r.merge_base)) {
      return r.merge_base.toLowerCase() === baseCheck.mergeBase.toLowerCase();
    }
    if (baseCheck.base && r.base) {
      return normBase(r.base) === normBase(baseCheck.base);
    }
    return true;
  };
  const isAnchored = (r: BranchReviewRound, pool: readonly BranchReviewRound[]): boolean =>
    r.round_kind !== 'scoped' || hasAnchoredFullPrior(cwd, pool, r, baseCheck?.base);
  const authCompleted = completed.filter(r => isAuthoritativeForChannel(r, env));
  const exactIdx = authCompleted.findLastIndex(
    r => !isStandaloneVoiceRow(r) && !r.fix_range && r.head === rev.head && r.tree === rev.tree && !rev.dirty && (!r.wtree || r.wtree === rev.wtree) && matchesBase(r) && isAnchored(r, authCompleted),
  );
  const exactRecord = exactIdx >= 0 ? authCompleted[exactIdx]! : undefined;
  const labOnlyExactClean = exactIdx < 0 && !isLabSession(env) && completed.some(
    r => !isStandaloneVoiceRow(r) && !r.fix_range && isLabOriginatedRecord(r) && r.status === 'clean' && r.head === rev.head && r.tree === rev.tree && !rev.dirty && (!r.wtree || r.wtree === rev.wtree) && matchesBase(r) && isAnchored(r, completed),
  );
  const exactClean = !!exactRecord && exactRecord.status === 'clean' && !exactRecord.unlocated_blocking && !hasUnlocatedOpen && unresolved.length === 0;
  const exactRuled = !!exactRecord && !exactClean && !hasUnlocatedOpen && unresolved.length === 0 && isRuledAtHead(exactRecord);
  const valid = exactClean || exactRuled;
  const lastValid = authCompleted.findLast(r => !isStandaloneVoiceRow(r) && !r.fix_range && isAnchored(r, authCompleted) && (r.status === 'clean' || isRuledAtHead(r)));
  const invalidated = !valid && !!lastValid && (
    lastValid.head !== rev.head || lastValid.tree !== rev.tree || rev.dirty || (!!lastValid.wtree && lastValid.wtree !== rev.wtree) || !matchesBase(lastValid)
  );
  const reason = exactClean
    ? `clean review evidence matches exact HEAD ${rev.head.slice(0, 12)} and tree ${rev.tree.slice(0, 12)}`
    : exactRuled
      ? `ruled-dispositioned review evidence matches exact HEAD ${rev.head.slice(0, 12)} and tree ${rev.tree.slice(0, 12)} (all blocking findings closed via verified owner rulings)`
      : invalidated
        ? `working tree or HEAD changed from reviewed ${lastValid!.head.slice(0, 12)}/${lastValid!.tree.slice(0, 12)} to ${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}; prior clean credit invalidated while cumulative branch round count (${rounds}/${BRANCH_ROUND_CAP}) is preserved`
        : unresolved.length > 0
          ? `unresolved blocking findings remain on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}: ${unresolved.join(', ')}`
          : hasUnlocatedOpen
            ? `unresolved unlocated blocking finding(s) remain on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}`
            : labOnlyExactClean
              ? 'lab-originated review evidence cannot certify a stable checkout; run a stable review pass'
              : 'no completed clean review bound to this exact HEAD and tree';
  return {
    valid, reason, head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    reviewed_head: exactRecord?.head ?? lastValid?.head ?? authCompleted.at(-1)?.head ?? null,
    reviewed_tree: exactRecord?.tree ?? lastValid?.tree ?? authCompleted.at(-1)?.tree ?? null,
    round_count: rounds,
    ...(valid ? { matching_round: exactIdx + 1 } : {}),
    preserved_paths: preserved,
    invalidated_by_tree_change: invalidated,
  };
}

export function readBranchRoundSummary(
  cwd: string, env: Env = process.env,
  opts: { branch?: string; head?: string; tree?: string; prBody?: string; base?: string; priorRounds?: number; priorFull?: number; unmatchedRounds?: number; unmatchedFull?: number; externalStopLocked?: boolean; externalHardStopLocked?: boolean; pass?: number; last?: 'none' | 'full'; includeRunPasses?: boolean; claimedTaskId?: string; skipContinuity?: boolean } = {},
): BranchRoundSummary | null {
  const rev = readExactRevision(cwd, env, opts.branch);
  if (!rev) return null;
  const loc = branchRoundsPath(cwd, env, rev.branch);
  const stored = readBranchRoundLedger(loc.file, rev.branch, rev.slug);
  const lifted = liftsFor(cwd, env, rev.branch, stored.stops, opts.prBody);
  const ledger = lifted.size ? { ...stored, stops: stored.stops.map(s => withoutLiftedHold(s, lifted)) } : stored;
  const prBody = opts.prBody && bodyWithoutLiftedHolds(opts.prBody, lifted);
  const targetHead = opts.head && SHA40.test(opts.head) ? opts.head.toLowerCase() : rev.head;
  const { records, gateBlockerIds } = reconcileRounds(cwd, ledger, loc.reviewLog, rev, resolveStateRoot(env), opts.base, env, targetHead);

  const fixRecords = records.filter(r => !r.read_only && isAuthoritativeForChannel(r, env));
  const roStep9Records = records.filter(r => isCompletedLocalReadOnlyStep9(r, env));
  const extR = Math.max(0, ledger.external_prior_rounds ?? 0);
  const extF = Math.max(0, ledger.external_prior_full ?? 0);
  const prh = opts.prBody ? prReviewHistory(opts.prBody, env) : null;
  const prExt = opts.prBody ? prExternalPriorRounds(opts.prBody, { localRecords: [...fixRecords, ...roStep9Records], isAncestor: (a, d) => isAncestor(cwd, a, d), env }) : null;
  const prNonRoR = Math.max(0, (prh?.rounds ?? 0) - (prExt?.matchedReadOnlyRounds ?? 0));
  const prNonRoF = Math.max(0, (prh?.full ?? 0) - (prExt?.matchedReadOnlyFull ?? 0));
  const effExtF = Math.max(extF, prExt?.unmatchedFull ?? 0, opts.unmatchedFull ?? 0);
  const effExtR = Math.max(extR, effExtF, prExt?.unmatchedRounds ?? 0, opts.unmatchedRounds ?? 0);
  const optTreeRo = opts.tree && SHA40.test(opts.tree) ? opts.tree.toLowerCase() : '';
  const targetTreeRo = targetHead === rev.head
    ? rev.tree
    : (optTreeRo || (git(cwd, ['rev-parse', '--verify', '--quiet', `${targetHead}^{tree}`]) ?? '').toLowerCase());
  const { run: activeRunRo, startMs: activeRunStartMs } = openRunMeta(cwd, env);
  const roStep9InRunRecs = roStep9Records.filter(r =>
    activeRunRo
      ? ((r.run && sameRun(r.run, activeRunRo)) || (!r.run && r.head === targetHead && r.tree === targetTreeRo))
      : (r.head === targetHead && r.tree === targetTreeRo),
  );
  const roStep9InRun = roStep9InRunRecs.length;
  const roRun = roStep9InRunRecs.find(r => r.run)?.run;
  const fixInRun = fixRecords.filter(r => {
    if (isStandaloneVoiceRow(r) || r.fix_range) return false;
    if (!activeRunRo) return roRun ? Boolean(r.run && sameRun(r.run, roRun)) : !r.run;
    return isFixInOpenRun(r, activeRunRo, activeRunStartMs);
  }).length;
  const rawPassedInRun = opts.last === 'full' ? Math.max(0, opts.pass ?? 0) : 0;
  const roDeduct = Math.min(roStep9InRun, Math.max(0, rawPassedInRun - fixInRun));
  const passedInRun = rawPassedInRun - roDeduct;
  const flagPriorR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0);
  const flagPriorF = Math.max(opts.priorFull ?? 0);
  const fromHistR = flagPriorR > 0 || opts.includeRunPasses ? flagPriorR + passedInRun : 0;
  const fromHistF = flagPriorF > 0 || opts.includeRunPasses ? flagPriorF + passedInRun : 0;
  const full = Math.max(fixRecords.filter(r => r.round_kind === 'full').length + effExtF, fromHistF, prNonRoF);
  const rounds = Math.max(fixRecords.length + effExtR, full, fromHistR, fromHistF, prNonRoR);
  const scoped = Math.max(fixRecords.filter(r => r.round_kind === 'scoped').length, prh?.scoped ?? 0);

  const preservedSet = new Set<string>();
  for (const r of records) if (isAuthoritativeForChannel(r, env)) for (const p of r.evidence_paths) if (p) preservedSet.add(p);
  for (const s of ledger.stops) if (isAuthoritativeForChannel(s, env)) for (const p of s.evidence_paths) if (p) preservedSet.add(p);
  if (fs.existsSync(loc.reviewLog)) preservedSet.add(loc.reviewLog);
  if (fs.existsSync(loc.file)) preservedSet.add(loc.file);
  const preserved_evidence = [...preservedSet].sort();

  const completed = records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const authCompleted = completed.filter(r => isAuthoritativeForChannel(r, env));
  const latestCompleted = authCompleted.at(-1);
  const latestSubstantive = authCompleted.findLast(
    r => !isStandaloneVoiceRow(r) && !r.fix_range && (r.status === 'clean' || r.status === 'issues_found'),
  );
  const optTree = opts.tree && SHA40.test(opts.tree) ? opts.tree.toLowerCase() : '';
  const targetTree = targetHead === rev.head
    ? rev.tree
    : (optTree || (git(cwd, ['rev-parse', '--verify', '--quiet', `${targetHead}^{tree}`]) ?? '').toLowerCase());
  const blockerCandidates = new Set<string>();
  let hasLineageUnlocated = false;
  let branchTrees: Set<string> | undefined;
  const supersedesPrior = (prior: Pick<BranchReviewRound, 'head'>, later: BranchReviewRound): boolean => {
    if (later.unlocated_blocking || later.unfinished || !isFullSupersedingRound(later)) return false;
    if (later.status !== 'clean' && later.status !== 'issues_found') return false;
    if (later.head === targetHead && (!targetTree || later.tree === targetTree)) return true;
    if (targetTree && later.tree === targetTree) return true;
    if (!later.head || (prior.head && !isAncestor(cwd, prior.head, later.head))) return false;
    // A squash or rebase keeps the reviewed tree under a new commit, so that review still read this history.
    return isAncestor(cwd, later.head, targetHead)
      || (branchTrees ??= new Set((git(cwd, ['log', '--format=%T', '-n', '1000', targetHead]) ?? '').split('\n'))).has(later.tree);
  };
  for (let i = 0; i < authCompleted.length; i++) {
    const r = authCompleted[i]!;
    const hasOwnBlockers = r.blocking_open.some(b => b && b !== '?::');
    const hasOwnUnlocated = Boolean(r.unlocated_blocking);
    if (!hasOwnBlockers && !hasOwnUnlocated) continue;
    const clearedByLater = authCompleted.slice(i + 1).some(c => supersedesPrior(r, c));
    if (!clearedByLater) {
      for (const b of r.blocking_open) {
        if (!b || b === '?::') hasLineageUnlocated = true;
        else blockerCandidates.add(b);
      }
      if (hasOwnUnlocated) hasLineageUnlocated = true;
    }
  }
  const branchHasStep9 = records.some(r => isAuthoritativeForChannel(r, env) && !isStandaloneVoiceRow(r));
  const branchHasExternalRounds = effExtR > 0 || effExtF > 0 || fromHistR > 0 || fromHistF > 0 || (prh?.rounds ?? 0) > 0;
  for (const stop of ledger.stops) {
    if (!isAuthoritativeForChannel(stop, env)) continue;
    if (stop.head !== targetHead && stop.tree !== targetTree) continue;
    const clearedLater = latestCompleted
      && isStopClearingRound(latestCompleted, stop, branchHasStep9, branchHasExternalRounds)
      && latestCompleted.head === targetHead && latestCompleted.tree === targetTree
      && Date.parse(latestCompleted.completed_at ?? latestCompleted.started_at) >= Date.parse(stop.at)
      && (isCleanWithoutOpen(latestCompleted) || ((isTransientOrReversibleStop(stop) || isAttemptScopedStopReason(stop.reason)) && (latestCompleted.status === 'clean' || latestCompleted.status === 'issues_found')));
    if (!clearedLater) for (const b of stop.unresolved_blockers) if (b && b !== '?::') blockerCandidates.add(b);
  }
  const { hasStableUnlocatedOpen } = retainStableOpenBlockers(
    completed,
    completed.findLast(r => !isStandaloneVoiceRow(r) && !r.fix_range && (r.status === 'clean' || r.status === 'issues_found')),
    blockerCandidates,
    targetHead,
    targetTree,
    env,
  );
  const fCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  const branchIdHex = createHash('sha256').update(rev.branch).digest('hex');
  for (const b of readVoiceOpenBlockersAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex)) blockerCandidates.add(b);
  const hasUnlocatedOpen = Boolean(
    hasStableUnlocatedOpen
    || hasLineageUnlocated
    || (latestSubstantive && latestSubstantive.unlocated_blocking && latestSubstantive.head === targetHead && latestSubstantive.tree === targetTree)
    || (latestCompleted && latestCompleted.unlocated_blocking && latestCompleted.head === targetHead && latestCompleted.tree === targetTree)
    || hasUnlocatedVoiceBlockerAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex),
  );
  const canCheckApprovals = hasApprovalsSource(resolveStateRoot(env), rev.slug, rev.branch, env);
  let ruledCache: readonly RuledNote[] | null = null;
  let gatedCache: readonly GateDisposition[] | null = null;
  const getRuled = () => (ruledCache ??= canCheckApprovals ? readRuledNotes(cwd, env, rev.branch) : []);
  const getGated = () => (gatedCache ??= canCheckApprovals ? readGateDispositions(cwd, env, rev.branch) : []);
  const unresolved_blockers = blockerCandidates.size > 0
    ? (canCheckApprovals
        ? [...blockerCandidates].filter(b => !isFindingClosed(cwd, targetHead, b, getRuled(), getGated(), gateBlockerIds)).sort()
        : [...blockerCandidates].sort())
    : [];
  const isStaleZeroReaderStart = (start: { token: string; skill: string; head: string; tree: string; wtree: string; started_at: string }): boolean => {
    if (!ABORTABLE_START_SKILLS.has(start.skill)) return false;
    const tokenStartedMs = parseStrictAbortIsoMs(start.started_at);
    if (tokenStartedMs === null) return false;
    if (rev.dirty || rev.wtree !== rev.tree || start.head === rev.head || start.tree === rev.tree || start.wtree === rev.tree) return false;
    if (!isAncestor(cwd, start.head, rev.head)) return false;
    const actualStartTree = git(cwd, ['rev-parse', '--verify', '--quiet', `${start.head}^{tree}`])?.toLowerCase();
    if (!actualStartTree || actualStartTree !== start.tree) return false;
    const startRev: ExactRevision = { ...rev, head: start.head, tree: start.tree, wtree: start.wtree, dirty: start.wtree !== start.tree };
    const tokenLower = start.token.toLowerCase();
    const sr = resolveStateRoot(env);
    if (!verifyTokenFindingsDirZeroEvidence(sr, start.token, tokenLower).ok) return false;
    const rawLedger = readRegularFileSafe(loc.file);
    if (!rawLedger.ok && !rawLedger.missing) return false;
    let strictRounds: unknown[] = [];
    let strictVoices: unknown[] | undefined;
    if (rawLedger.ok) {
      const strictParsed = parseBranchRoundLedgerStrict(rawLedger.text);
      if (!strictParsed.ok) return false;
      strictRounds = strictParsed.rounds;
      strictVoices = strictParsed.voiceSlots;
    }
    const startsDir = path.join(sr, 'projects', rev.slug, '.review-starts');
    const ledgerCheck = verifyLedgerZeroReadersForAbort(strictRounds, strictVoices, start.token, tokenLower, startRev, {
      tokenStartedMs, startsDir, isPriorHead: true, tokenSkill: start.skill, env,
    });
    if (!ledgerCheck.ok) return false;
    const isDetachedHead = !opts.branch && !git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const detachedLog = isDetachedHead ? path.join(sr, 'projects', rev.slug, 'HEAD-reviews.jsonl') : undefined;
    for (const rlPath of uniqueResolvedPaths([loc.reviewLog, detachedLog])) {
      if (!scanReviewLogForAbort(rlPath, tokenLower, startRev, cwd, start.started_at, {
        tokenSkill: start.skill, isPriorHead: true, env, ...ledgerCheck.closedCoverage,
      }).ok) return false;
    }
    return true;
  };
  const unconsumed_starts = readUnconsumedStarts(cwd, env, rev, [
    ...ledger.rounds.filter(r => isAuthoritativeForChannel(r, env)),
    ...(ledger.voice_slots ?? []).filter(v => isAuthoritativeForChannel(v, env)),
  ], { isStaleZeroReaderStart });
  const rejected_ship_holds = readActiveRejectedShipHolds(cwd, env, rev.branch);
  const evidenceRev: ExactRevision = targetHead === rev.head
    ? rev
    : { ...rev, head: targetHead, tree: targetTree, wtree: targetTree, dirty: false };
  const currentMergeBase = resolveBaseMergeBase(cwd, opts.base, targetHead);
  const evidence = buildExactEvidence(
    cwd,
    evidenceRev,
    completed,
    unresolved_blockers,
    rounds,
    preserved_evidence,
    hasUnlocatedOpen,
    r => canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated(), gateBlockerIds),
    env,
    opts.base || currentMergeBase ? { base: opts.base, mergeBase: currentMergeBase } : undefined,
  );

  const bodyRuns = prBody ? receiptRuns(prBody).filter(r => isAuthoritativeForChannel(r, env)) : [];
  const authLedgerStops = ledger.stops.filter(s => isAuthoritativeForChannel(s, env));
  const authRecords = records.filter(r => isAuthoritativeForChannel(r, env));
  const runIds = new Set(authRecords.map(r => r.run).filter((x): x is string => typeof x === 'string' && x.length > 0));
  const bodyStopLock = bodyRuns.some(r => isReceiptStopPermanentWithLedger(r, authLedgerStops, authRecords));
  const bodyStops = bodyRuns.filter(r => r.mark === 'stop');
  const externalIsMirror = bodyStops.length > 0 && bodyStops.every(r => mirrorsLocalOpenFindingStop(r, authLedgerStops));
  const bodyHardStopLock = bodyRuns.some(r => isHardReceiptStop(r, authLedgerStops));

  const isLocalSubstantiveCleanAtHead = (subList: readonly BranchReviewRound[]) => {
    const latest = subList.at(-1);
    const clean = Boolean(
      latest && latest.head === targetHead && latest.tree === targetTree && !evidenceRev.dirty
      && (!latest.wtree || latest.wtree === evidenceRev.wtree)
      && unresolved_blockers.length === 0 && !hasUnlocatedOpen
      && (isCleanWithoutOpen(latest) || (canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, latest, getRuled(), getGated(), gateBlockerIds))),
    );
    return { clean, fullClean: Boolean(clean && !latest!.fix_range && (latest!.round_kind !== 'scoped' || hasAnchoredFullPrior(cwd, subList, latest!, opts.base))) };
  };
  const preContLocalSub = authCompleted.filter(r => !r.read_only && !isStandaloneVoiceRow(r));
  const preContClean = isLocalSubstantiveCleanAtHead(preContLocalSub);
  const isUnruledEmptyIssues = (r: BranchReviewRound) =>
    r.status === 'issues_found'
    && r.blocking_open.length === 0
    && !(canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated(), gateBlockerIds));
  const hasLocalEmptyIssuesAtHead = Boolean(
    (latestCompleted && latestCompleted.head === targetHead && latestCompleted.tree === targetTree && isUnruledEmptyIssues(latestCompleted))
    || authCompleted.some(r => r.head === targetHead && r.tree === targetTree && (r.read_only || isStandaloneVoiceRow(r)) && isUnruledEmptyIssues(r)),
  );
  const taskContinuity = opts.skipContinuity ? undefined : (evaluateTaskContinuity(cwd, env, { base: opts.base, branch: rev.branch, rev: evidenceRev, claimedTaskId: opts.claimedTaskId, localFullCleanAtHead: preContClean.fullClean, localHasOpen: unresolved_blockers.length > 0 || hasUnlocatedOpen || hasLocalEmptyIssuesAtHead || unconsumed_starts.length > 0 || rejected_ship_holds.length > 0 }) ?? undefined);
  const verifiedCarried = taskContinuity && (taskContinuity.status === 'verified_unchanged' || taskContinuity.status === 'verified_changed') ? taskContinuity.carried_history : null;
  const carried = verifiedCarried ?? (taskContinuity?.status === 'ambiguous_fail_closed' ? taskContinuity.carried_history : null);
  const carriedStep9Keys = new Set((carried?.records ?? []).filter(r => !r.read_only && !isStandaloneVoiceRow(r)).map(r => `${r.head}:${r.tree}`));
  const carriedStep9Trees = new Set((verifiedCarried?.records ?? []).filter(r => !r.read_only && !isStandaloneVoiceRow(r)).map(r => r.tree));
  const carriedSharedFileKeys = new Set(
    (carried?.records ?? [])
      .filter(r => r.evidence_paths.includes(loc.reviewLog))
      .map(r => `${r.head}:${r.tree}:${r.round_kind}:${Boolean(r.read_only)}:${r.completed_at ?? r.started_at}`),
  );
  const isLocalVoiceOnCarried = (r: BranchReviewRound) => Boolean(
    carried && (carriedStep9Keys.has(`${r.head}:${r.tree}`) || carriedStep9Trees.has(r.tree)) && isStandaloneVoiceRow(r),
  );
  const isSharedLogDup = (r: BranchReviewRound) => Boolean(
    carried && r.source === 'review-log' && r.evidence_paths.includes(loc.reviewLog)
    && carriedSharedFileKeys.has(`${r.head}:${r.tree}:${r.round_kind}:${Boolean(r.read_only)}:${r.completed_at ?? r.started_at}`),
  );
  const foldedCarriedRecords = carried ? carried.records.map(r => ({ ...r, blocking_open: [...r.blocking_open], ...(r.non_blocking_open ? { non_blocking_open: [...r.non_blocking_open] } : {}), evidence_paths: [...r.evidence_paths] })) : [];
  const foldedByLocalVoice = new Set<BranchReviewRound>();
  const foldedWithLocalMutation = new Set<BranchReviewRound>();
  if (carried) {
    for (const r of records) {
      if (!isAuthoritativeForChannel(r, env) || isSharedLogDup(r) || !isLocalVoiceOnCarried(r)) continue;
      const target = [...foldedCarriedRecords].reverse().find(cr => !cr.read_only && !isStandaloneVoiceRow(cr) && ((cr.head === r.head && cr.tree === r.tree) || cr.tree === r.tree));
      if (!target) continue;
      foldedByLocalVoice.add(target);
      if (r.blocking_open.length > 0 || r.unlocated_blocking || r.status === 'issues_found' || r.status === 'stopped') {
        foldedWithLocalMutation.add(target);
        const targetPrevUncertifiableEmpty = target.status === 'issues_found' && target.blocking_open.length === 0 && !target.non_blocking_open?.length;
        target.blocking_open = [...new Set([...target.blocking_open, ...r.blocking_open])];
        if (r.unlocated_blocking) target.unlocated_blocking = true;
        if (r.status === 'stopped') {
          target.status = 'stopped';
          delete target.ruled_certifiable;
          delete target.non_blocking_open;
        } else if (target.status === 'stopped') {
          delete target.ruled_certifiable;
          delete target.non_blocking_open;
        } else {
          if (target.status !== 'issues_found') target.status = 'issues_found';
          if (target.blocking_open.length > 0 || r.unlocated_blocking || targetPrevUncertifiableEmpty) {
            delete target.non_blocking_open;
          } else if (r.status === 'issues_found') {
            if (r.non_blocking_open?.length) {
              target.non_blocking_open = [...new Set([...(target.non_blocking_open ?? []), ...r.non_blocking_open])];
            } else {
              delete target.non_blocking_open;
            }
          }
        }
      }
      for (const p of r.evidence_paths) if (!target.evidence_paths.includes(p)) target.evidence_paths.push(p);
    }
  }
  const localUniqueRecords = carried ? records.filter(r => !isSharedLogDup(r) && !isLocalVoiceOnCarried(r)) : records;
  const localUniqueCompletedSub = authCompleted.filter(r => !r.read_only && !isStandaloneVoiceRow(r) && !isSharedLogDup(r));
  const localFullCleanAtHead = isLocalSubstantiveCleanAtHead(localUniqueCompletedSub).fullClean;
  const localUniqueFixRecords = localUniqueRecords.filter(r => !r.read_only && isAuthoritativeForChannel(r, env));
  const carriedExtR = carried?.external_prior_rounds ?? 0;
  const carriedExtF = carried?.external_prior_full ?? 0;
  const effRounds = carried ? Math.max(carried.rounds + localUniqueFixRecords.length, carriedExtR + localUniqueFixRecords.length, localUniqueFixRecords.length + effExtR, fromHistR, prNonRoR) : rounds;
  const effFull = carried ? Math.max(carried.full + localUniqueFixRecords.filter(r => r.round_kind === 'full').length, carriedExtF + localUniqueFixRecords.filter(r => r.round_kind === 'full').length, localUniqueFixRecords.filter(r => r.round_kind === 'full').length + effExtF, fromHistF, prNonRoF) : full;
  const effScoped = carried ? Math.max(carried.scoped + localUniqueFixRecords.filter(r => r.round_kind === 'scoped').length, prh?.scoped ?? 0) : scoped;
  const effRecords = carried ? (localUniqueRecords.length > 0 ? [...foldedCarriedRecords, ...localUniqueRecords] : [...foldedCarriedRecords]) : records;
  const effPreserved = carried ? [...new Set([...preserved_evidence, carried.review_log_path, carried.ledger_path, ...carried.lineage_logs.map(l => l.review_log_path)])].sort() : preserved_evidence;
  const isUnchangedReuseCheck = Boolean(verifiedCarried && taskContinuity?.status === 'verified_unchanged' && !localFullCleanAtHead);
  const isOpenBlocker = (b: string) => Boolean(b && b !== '?::' && !(canCheckApprovals && isFindingClosed(cwd, targetHead, b, getRuled(), getGated(), gateBlockerIds)));
  const openCarriedBlockers = carried && !localFullCleanAtHead
    ? carried.unresolved_blockers.filter(isOpenBlocker)
    : [];
  const latestCarriedSub = [...foldedCarriedRecords].reverse().find(r => !r.read_only && !isStandaloneVoiceRow(r));
  const checkedCarried = [...new Set([...foldedByLocalVoice, ...(latestCarriedSub ? [latestCarriedSub] : [])])];
  let predRuledCache: RuledNote[] | undefined;
  let predGatedCache: GateDisposition[] | undefined;
  const predCanCheckApprovals = Boolean(verifiedCarried?.predecessor_branch && hasApprovalsSource(resolveStateRoot(env), rev.slug, verifiedCarried.predecessor_branch, env));
  const getPredRuled = () => (predRuledCache ??= verifiedCarried?.predecessor_branch ? readRuledNotes(cwd, env, verifiedCarried.predecessor_branch) : []);
  const getPredGated = () => (predGatedCache ??= verifiedCarried?.predecessor_branch ? readGateDispositions(cwd, env, verifiedCarried.predecessor_branch) : []);
  const isCarriedBlockerClosed = (b: string, unmodifiedCarried: boolean) => Boolean(
    unmodifiedCarried && verifiedCarried?.latest_certified && predCanCheckApprovals && isFindingClosed(cwd, targetHead, b, getPredRuled(), getPredGated(), gateBlockerIds),
  );
  const sameTreeExtraBlockers = isUnchangedReuseCheck
    ? [
        ...checkedCarried.filter(r => r.tree === targetTree).flatMap(r => r.blocking_open.filter(b => !isCarriedBlockerClosed(b, !foldedWithLocalMutation.has(r)))),
        ...localUniqueRecords.filter(r => isAuthoritativeForChannel(r, env) && r.tree === targetTree).flatMap(r => r.blocking_open),
        ...readVoiceOpenBlockersAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex, 'tree'),
      ].filter(isOpenBlocker)
    : [];
  const effBlockers = (openCarriedBlockers.length > 0 || sameTreeExtraBlockers.length > 0)
    ? [...new Set([...openCarriedBlockers, ...sameTreeExtraBlockers, ...unresolved_blockers])].sort()
    : unresolved_blockers;
  const raised = effRecords.filter(r => isAuthoritativeForChannel(r, env) && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'));
  const unanswered = [...new Set([
    ...raised.flatMap((r, i) => raised.slice(i + 1).some(c => c.tree !== r.tree && supersedesPrior(r, c)) ? [] : [...r.blocking_open, ...(r.unlocated_blocking ? ['?::'] : [])]),
    ...ledger.stops.filter(s => isAuthoritativeForChannel(s, env) && s.tree === targetTree).flatMap(s => s.unresolved_blockers.filter(b => b !== '?::')),
  ])].filter(b => b === '?::' || isOpenBlocker(b)).sort();
  const sameTreeRecUnhealthy = (r: BranchReviewRound, unmodifiedCarried = false) => Boolean(
    r.tree === targetTree && (
      r.status === 'stopped'
      || r.unlocated_blocking
      || r.blocking_open.some(b => isOpenBlocker(b) && !isCarriedBlockerClosed(b, unmodifiedCarried))
      || (r.status === 'issues_found' && !(
        (canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated(), gateBlockerIds))
        || (unmodifiedCarried && Boolean(verifiedCarried?.latest_certified) && predCanCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getPredRuled(), getPredGated(), gateBlockerIds))
      ))
    ),
  );
  const hasSameTreeUnchangedFail = Boolean(
    isUnchangedReuseCheck && (
      hasUnlocatedVoiceBlockerAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex, 'tree')
      || checkedCarried.some(r => sameTreeRecUnhealthy(r, !foldedWithLocalMutation.has(r)))
      || localUniqueRecords.some(r => isAuthoritativeForChannel(r, env) && sameTreeRecUnhealthy(r, false))
    ),
  );
  const carriedUnlocatedActive = Boolean(carried?.unlocated_blocking && !localFullCleanAtHead);
  const carriedStartsActive = Boolean(carried && (carried.unconsumed_starts?.length ?? 0) > 0 && !localFullCleanAtHead);
  const sharedDupRemovedClean = Boolean(carried && evidence.valid && authCompleted.some(r => isSharedLogDup(r)) && !isLocalSubstantiveCleanAtHead(authCompleted.filter(r => !isSharedLogDup(r) && !isLocalVoiceOnCarried(r))).clean);
  const effTaskContinuity = taskContinuity && carried && !localFullCleanAtHead && (carried.unresolved_blockers.length > 0 || carried.unlocated_blocking || (carried.unconsumed_starts?.length ?? 0) > 0 || sameTreeExtraBlockers.length > 0 || hasSameTreeUnchangedFail) && (!taskContinuity.active_holds.blocking_ship || taskContinuity.decision.review_action === 'reuse_verified_review')
    ? { ...taskContinuity, active_holds: { ...taskContinuity.active_holds, blocking_ship: true }, exact_head_approval: { ...taskContinuity.exact_head_approval, valid: false }, decision: { ...taskContinuity.decision, review_action: taskContinuity.decision.review_action === 'blocked_by_hold' ? 'blocked_by_hold' as const : 'full_review_required' as const, gratuitous_full_review_avoided: false, approval_transferred: false, ship_allowed: false } }
    : taskContinuity;
  const continuityBlocksReviewEvidence = Boolean(
    effTaskContinuity && (effTaskContinuity.active_holds.blocking_dispatch || (effTaskContinuity.status === 'ambiguous_fail_closed' && effTaskContinuity.active_holds.blocking_ship)),
  );
  const baseEvidence = (effBlockers.length > 0 || carriedUnlocatedActive || carriedStartsActive || sharedDupRemovedClean || continuityBlocksReviewEvidence || hasSameTreeUnchangedFail) && evidence.valid
    ? { ...evidence, valid: false, reason: continuityBlocksReviewEvidence ? `TASK_CONTINUITY_HOLD: ${taskContinuity!.reason}` : carriedStartsActive ? 'carried predecessor unconsumed review starts remain pending' : sharedDupRemovedClean ? 'shared review-log clean row belongs to predecessor branch' : 'carried or local unresolved/unlocated blockers remain open on this tree' }
    : evidence;
  const effEvidence: ExactRevisionEvidence = verifiedCarried
    && taskContinuity!.status === 'verified_unchanged'
    && effTaskContinuity!.decision.review_action === 'reuse_verified_review'
    && !continuityBlocksReviewEvidence
    && !hasUnlocatedOpen
    && !hasLocalEmptyIssuesAtHead
    && !hasSameTreeUnchangedFail
    && effBlockers.length === 0
    && !carriedUnlocatedActive
    && localUniqueFixRecords.length === 0
    ? { valid: true, reason: taskContinuity!.reason, head: evidenceRev.head, tree: evidenceRev.tree, wtree: evidenceRev.wtree, dirty: evidenceRev.dirty, reviewed_head: taskContinuity!.predecessor_head, reviewed_tree: taskContinuity!.predecessor_tree, round_count: effRounds, matching_round: effRounds, preserved_paths: effPreserved, invalidated_by_tree_change: false }
    : baseEvidence;
  const stops = carried?.stops?.length ? [...carried.stops.filter(cs => !ledger.stops.some(ls => ls.at === cs.at && ls.head === cs.head && ls.tree === cs.tree && ls.source === cs.source && ls.reason === cs.reason)), ...ledger.stops] : ledger.stops;
  const holdHint = liftHint([...stops.filter(s => isAuthoritativeForChannel(s, env)), ...bodyRuns.filter(r => r.mark === 'stop' && !rejected_ship_holds.some(h => rejectionHoldId(h.id) === holdId(r)))], rev.branch);
  const summary: BranchRoundSummary = {
    branch: rev.branch, slug: rev.slug, file: loc.file, review_log: loc.reviewLog, revision: rev,
    cap: BRANCH_ROUND_CAP, rounds: effRounds, full: effFull, scoped: effScoped, runs: runIds.size || (effRecords.some(r => isAuthoritativeForChannel(r, env)) ? 1 : 0),
    external_prior_rounds: effExtR, external_prior_full: effExtF,
    ...((() => {
      const localSub = localUniqueFixRecords.filter(r => !isStandaloneVoiceRow(r) && !r.fix_range);
      const knownR = (carried ? carried.rounds : 0) + localSub.length;
      const knownF = (carried ? carried.full : 0) + localSub.filter(r => r.round_kind === 'full').length;
      const effFlagR = flagPriorR + passedInRun;
      const effFlagF = flagPriorF > 0 ? flagPriorF + passedInRun : 0;
      return effExtR > 0 || effExtF > 0 || carriedExtR > 0 || carriedExtF > 0
        || effFlagR > knownR || effFlagF > knownF
        || prNonRoR > knownR || prNonRoF > knownF
        ? { has_external_rounds: true }
        : {};
    })()),
    ...((ledger.external_prior_stop_locked && !externalIsMirror) || bodyStopLock || opts.externalStopLocked || carried?.permanent_stop_locked ? { external_prior_stop_locked: true as const } : {}),
    ...((ledger.external_prior_hard_stop_locked === true && !externalIsMirror) || bodyHardStopLock || opts.externalHardStopLocked || carried?.hard_stop_locked ? { external_prior_hard_stop_locked: true } : (ledger.external_prior_hard_stop_locked === false ? { external_prior_hard_stop_locked: false } : {})),
    records: effRecords, stops, ...(lifted.size ? { lifted_holds: lifted } : {}), ...(holdHint ? { hold_hint: holdHint } : {}), ...(bodyRuns.some(r => r.mark === 'finding') ? { shown_findings: shownFindings(prBody!, env) } : {}), preserved_evidence: effPreserved, unresolved_blockers: effBlockers,
    ...(gateBlockerIds.size > 0 ? { gate_blocker_ids: [...gateBlockerIds].sort() } : {}),
    unanswered_findings: unanswered,
    unlocated_blocking: Boolean(hasUnlocatedOpen || carriedUnlocatedActive || hasSameTreeUnchangedFail),
    unconsumed_starts: carried?.unconsumed_starts?.length ? [...unconsumed_starts, ...carried.unconsumed_starts.filter(u => !unconsumed_starts.some(lu => lu.token === u.token))] : unconsumed_starts,
    rejected_ship_holds, evidence: effEvidence,
    ...(effTaskContinuity && (effTaskContinuity.status !== 'none' || effTaskContinuity.active_holds.blocking_ship || effTaskContinuity.active_holds.blocking_dispatch) ? { task_continuity: effTaskContinuity } : {}),
    ...(carried?.lineage_logs?.length ? { carried_lineage_logs: carried.lineage_logs } : {}),
    ...(carried?.costs ? { carried_costs: carried.costs } : {}),
    ...(carried?.records?.length ? { carried_record_ids: carried.records.map(r => r.id) } : {}),
  };
  summary.stops = summary.stops.map(s => fromRecordedRefusal(s, summary.stops));
  summary.unlogged_passes = findUnloggedPasses(cwd, env, summary, ledger.voice_slots ?? []);
  const unlogged = unloggedPassFindings(summary.unlogged_passes, env);
  if (unlogged.unreadable.length) summary.unreadable_passes = unlogged.unreadable;
  const proved = effBlockers.length > 0 && [loc.reviewLog, ...(carried?.lineage_logs ?? []).map(l => l.review_log_path)].some(f => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(`"${FINDING_PROOF}"`));
  if (unlogged.rows.length || unanswered.length || proved) {
    const { open, answered, tested } = closureAt(cwd, env, summary, { head: targetHead, base: opts.base });
    if (unlogged.rows.length) summary.open_by_id = open.map(f => f.finding);
    summary.unanswered_findings = unanswered.filter(b => !answered.has(b));
    summary.unresolved_blockers = effBlockers.filter(b => !tested.has(b));
  }
  return summary;
}

/** Dispatched passes, and separate voices passes, with no completed review-log row, or one that leaves out what they found: that is only in their own files. */
function findUnloggedPasses(cwd: string, env: Env, summary: BranchRoundSummary, slots: readonly BranchVoiceSlot[]): UnloggedPass[] {
  const branchId = createHash('sha256').update(summary.branch).digest('hex');
  const isUnlogged = (r: BranchReviewRound) => r.log_row_incomplete || ((r.status === 'in_progress' || r.status === 'stopped') && !r.evidence_paths.some(p => p.endsWith('-reviews.jsonl')));
  let rows: ReturnType<typeof readBranchShipRows> | undefined;
  const readRows = () => (rows ??= readBranchShipRows(cwd, env, resolveStateRoot(env), { file: summary.review_log, branchId }));
  /** A logged pass whose files can still be read, with what its rows say. */
  const logged = (p: UnloggedPass): UnloggedPass[] | undefined => {
    const named = loggedFindingsOf(readRows(), p);
    return Array.isArray(named) && p.ledger && (fs.existsSync(p.ledger) || keptPassFiles(p.ledger, env)) ? [{ ...p, named, earlier: namedBefore(readRows(), p.started_at) }] : undefined;
  };
  return [
    ...summary.records.filter(r => r.source === 'dispatch' && isAuthoritativeForChannel(r, env)).flatMap((r): UnloggedPass[] => {
      if (isUnlogged(r)) return [r];
      const named = loggedFindingsOf(readRows(), r);
      if (named === 'no-row') return [{ ...r, known: r.blocking_open }];
      if (!named) return [{ ...r, known: r.blocking_open, claimsCritical: claimsOpenCritical(readRows(), r) }];
      return logged(r) ?? [];
    }),
    ...slots.filter(v => isAuthoritativeForChannel(v, env) && !summary.records.some(r => r.out && matchesAdmittedOut(v.out, r.out))).flatMap((v): UnloggedPass[] => {
      const pass = { ...v, ledger: path.join(v.out, 'review-ledger.jsonl'), merged: path.join(v.out, 'merged.jsonl') };
      return hasVoiceRowAt(summary.review_log, v, c => resolveCommit(cwd, c, ''), Date.parse(v.started_at), env, branchId, true) ? logged(pass) ?? [] : [pass];
    }),
  ];
}

/** The unlogged passes a reader rendered into `out` is told about: never its own, and a render outside every pass on record belongs to the ones still open on this commit. */
function unloggedPassesFor(summary: BranchRoundSummary, out?: string): UnloggedPass[] {
  const all = summary.unlogged_passes ?? [];
  if (!out) return all;
  const own = canonicalPath(out), isOwn = (p: UnloggedPass) => !!p.out && matchesAdmittedOut(own, p.out);
  const registered = all.some(isOwn) || summary.records.some(r => r.out && matchesAdmittedOut(own, r.out));
  return all.filter(p => !isOwn(p) && (registered || p.head !== summary.revision.head));
}

const formatRoundBrief = (records: readonly BranchReviewRound[]) => records.length
  ? records.map((r, i) => `r${i + 1}[run=${r.run ?? 'none'},pass=${r.pass_id ?? 'none'},head=${r.head.slice(0, 12)},tree=${r.tree.slice(0, 12)},status=${r.status}]`).join(' ')
  : 'none';

export function formatEvidenceLine(ev: ExactRevisionEvidence): string {
  return formatEvidenceLineCore(ev, BRANCH_ROUND_CAP);
}

export function formatCapEscalation(
  summary: BranchRoundSummary,
  extraReason?: string,
  env: Env = process.env,
  opts?: { readOnlyAuthEligible?: boolean },
): string[] {
  const rev = summary.revision;
  const authRecords = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  return formatCapEscalationLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap,
    head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    evidenceValid: summary.evidence.valid, roundBrief: formatRoundBrief(authRecords),
    evidenceLine: formatEvidenceLine(summary.evidence), holdHint: summary.hold_hint,
    preserved: summary.preserved_evidence.length ? summary.preserved_evidence.join(', ') : 'none',
    unresolvedBlockers: openBlockerList(summary), extraReason,
    readOnlyAuthEligible: opts?.readOnlyAuthEligible,
  });
}

export function formatAmbiguousStartEscalation(summary: BranchRoundSummary, extraReason?: string, env: Env = process.env): string[] {
  const rev = summary.revision;
  const authRecords = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  return formatAmbiguousStartLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap,
    head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    starts: summary.unconsumed_starts, roundBrief: formatRoundBrief(authRecords), evidenceLine: formatEvidenceLine(summary.evidence),
    preserved: summary.preserved_evidence.length ? summary.preserved_evidence.join(', ') : 'none',
    blockers: openBlockerList(summary).join(', ') || 'none',
    extraReason,
  });
}

/**
 * True when a recorded stop no longer refuses a review at `rev`. On top of superseded refusals, a stop that names only an
 * open critical finding lets the review of a later commit check the fix. Shipping never uses this: see openFindingStopRelease.
 */
const isClearedForReview = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
  env: Env = process.env,
): boolean => isSupersededCapRefusal(s, rev, summary, env) || isOpenFindingStopBehind(s, summary.stops, rev);

/**
 * The critical-only stops that no longer block shipping `rev`: the latest full review of exactly that commit came back clean
 * after the stop, and its log row lists every finding the stop recorded as verified_closed. A stop that recorded no finding
 * id, or names any other reason, is never released.
 */
export function openFindingStopRelease(cwd: string, env: Env, summary: BranchRoundSummary, rev: { head: string; tree: string }): (s: BranchRoundStop) => boolean {
  let closures: Array<{ id: string; at: number }> | null = null;
  const readClosures = (): Array<{ id: string; at: number }> => {
    const latest = summary.records.filter(r => isAuthoritativeForChannel(r, env) && isFullSupersedingRound(r) && r.status !== 'in_progress' && r.head === rev.head && r.tree === rev.tree).at(-1);
    if (!latest || !isCleanWithoutOpen(latest) || (latest.wtree && latest.wtree !== latest.tree)) return [];
    return readVerifiedClosuresAt(summary.review_log, rev, { stateRoot: resolveStateRoot(env), cwd }, env, createHash('sha256').update(summary.branch).digest('hex'));
  };
  return s => {
    if (!isOpenFindingStopBehind(s, summary.stops, rev)) return false;
    const recorded = (x: BranchRoundStop): string[] => x.unresolved_blockers.filter(Boolean);
    const at = Date.parse(s.at);
    const ids = recorded(s).length > 0 || !repeatsEarlierStop(s) ? recorded(s) : summary.stops.filter(x => isOpenFindingStop(x) && !repeatsEarlierStop(x)).flatMap(recorded);
    if (!Number.isFinite(at) || ids.length === 0 || ids.includes('?::')) return false;
    closures ??= readClosures();
    return ids.every(id => closures!.some(c => c.id === id && c.at >= at));
  };
}

const isActivePreservedStopAt = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
  env: Env = process.env,
): boolean => isAuthoritativeForChannel(s, env)
  && isPreservedMachineLocalStopReason(s.reason)
  && (s.head === rev.head || (Boolean(rev.tree) && s.tree === rev.tree))
  && !isSupersededCapRefusal(s, rev, summary, env);

const isActiveCapRefusalAt = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
  env: Env = process.env,
): boolean => isAuthoritativeForChannel(s, env)
  && s.source === 'cap-refusal'
  && ((s.head === rev.head && s.tree === rev.tree) || isActivePreservedStopAt(s, rev, summary, env))
  && !isClearedForReview(s, rev, summary, env);

const isActiveConvergenceSupersedingStop = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
  retryable: readonly BranchReviewRound[],
  env: Env = process.env,
): boolean => {
  if (!isAuthoritativeForChannel(s, env) || s.source !== 'cap-refusal' || (!isTransientOrReversibleStop(s) && !isAttemptScopedStopReason(s.reason)) || s.head !== rev.head || s.tree !== rev.tree) return false;
  const hasActiveOrRetryConv = (list: readonly BranchReviewRound[]) => list.some(r =>
    isAuthoritativeForChannel(r, env) && r.source === 'dispatch' && !r.voices_only && r.convergence_mode === true
    && r.head === rev.head && r.tree === rev.tree,
  );
  return hasActiveOrRetryConv(summary.records.filter(r => r.status === 'in_progress' && !r.completed_at)) || hasActiveOrRetryConv(retryable);
};

type RuledEditsCheck =
  | { ok: true; reviewed: BranchReviewRound; base: string; carried: string[]; excluded?: ReadonlySet<string>; ruled: RuledNote[] }
  | { ok: false; reason: string };

function evaluateRuledEditsAt(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  head: string,
  opts: { base?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[] } = {},
): RuledEditsCheck {
  if (summary.unresolved_blockers.length > 0) {
    return { ok: false, reason: `unresolved blockers remain: ${summary.unresolved_blockers.join(', ')}` };
  }
  if (head === summary.revision.head && (summary.revision.dirty || summary.revision.wtree !== summary.revision.tree)) {
    return { ok: false, reason: 'working tree has uncommitted edits' };
  }
  const carriedIds = new Set(summary.carried_record_ids ?? []);
  const localCompletedNonVoice = summary.records.filter(
    r => isAuthoritativeForChannel(r, env) && !carriedIds.has(r.id) && !isStandaloneVoiceRow(r) && !r.read_only && !r.fix_range
      && (!r.wtree || r.wtree === r.tree)
      && (r.status === 'clean' || r.status === 'issues_found')
      && SHA40.test(r.head) && isAncestor(cwd, r.head, head),
  );
  const completedNonVoice = localCompletedNonVoice.filter(
    r => r.round_kind !== 'scoped' || hasAnchoredFullPrior(cwd, localCompletedNonVoice, r, opts.base),
  );
  if (completedNonVoice.length === 0) {
    return { ok: false, reason: 'no prior completed review round on branch history' };
  }
  const maximal = completedNonVoice.filter((r, i) =>
    !completedNonVoice.some((o, j) => i !== j && o.head !== r.head && isAncestor(cwd, r.head, o.head)),
  );
  const reviewed = maximal.at(-1)!;
  if (reviewed.head === head) {
    return { ok: false, reason: 'latest completed review is already on this head' };
  }
  if (!hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env)) {
    return { ok: false, reason: 'no approvals store available to verify owner rulings' };
  }
  const ruledList = readRuledNotes(cwd, env, summary.branch);
  const gatedList = readGateDispositions(cwd, env, summary.branch);
  const rangeCommits = commitsInRange(cwd, reviewed.head, head);
  const reviewedBlockers = new Set<string>();
  const fCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  for (const rc of rangeCommits) {
    for (const b of readVoiceOpenBlockersAt(summary.review_log, rc, c => resolveCommit(cwd, c, ''), fCtx, env)) reviewedBlockers.add(b);
    const recsAtC = summary.records.filter(r => isAuthoritativeForChannel(r, env) && r.head === rc.head && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'));
    const lastCleanIdx = recsAtC.findLastIndex(r => isFullSupersedingRound(r) && isCleanWithoutOpen(r));
    const postCleanAtC = recsAtC.slice(Math.max(0, lastCleanIdx + 1));
    for (const r of postCleanAtC) {
      for (const b of r.blocking_open) if (b && b !== '?::') reviewedBlockers.add(b);
      if (r.unlocated_blocking) {
        return { ok: false, reason: `unresolved unlocated blocking finding(s) at ${rc.head.slice(0, 12)}` };
      }
    }
    if (hasUnlocatedVoiceBlockerAt(summary.review_log, rc, c => resolveCommit(cwd, c, ''), fCtx, env)) {
      return { ok: false, reason: `unresolved unlocated voice blocking finding(s) at ${rc.head.slice(0, 12)}` };
    }
  }
  for (const stop of summary.stops) {
    if (!isAuthoritativeForChannel(stop, env)) continue;
    if (stop.head !== reviewed.head && stop.tree !== reviewed.tree) continue;
    const clearedLater = isFullSupersedingRound(reviewed) && isCleanWithoutOpen(reviewed)
      && Date.parse(reviewed.completed_at ?? reviewed.started_at) >= Date.parse(stop.at);
    if (!clearedLater) for (const b of stop.unresolved_blockers) if (b && b !== '?::') reviewedBlockers.add(b);
  }
  const summaryGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
  const unclosedReviewed = [...reviewedBlockers].filter(b => !isFindingClosed(cwd, head, b, ruledList, gatedList, summaryGateIds));
  if (unclosedReviewed.length > 0) {
    return { ok: false, reason: `unresolved blockers from reviewed head ${reviewed.head.slice(0, 12)}: ${unclosedReviewed.join(', ')}` };
  }
  const base = resolveBaseBranch(cwd, opts.base);
  const moved = baseMovedSince(cwd, reviewed.head, head, base, opts.scoped ?? []);
  if (!moved) return { ok: false, reason: `could not compute base diff since ${reviewed.head.slice(0, 12)}` };
  if (moved.uncovered.length > 0) {
    return { ok: false, reason: `unreviewed spliced base-merge hunks in ${moved.uncovered.join(', ')}` };
  }
  let excluded = opts.excluded;
  if (excluded === undefined) {
    const loaded = loadPolicyFromBase(cwd, base);
    if (!isUnavailable(loaded) && loaded.errors.length === 0 && loaded.policy.review_exclude_paths.length > 0) {
      const reviewAt = receiptReviewAtHead(cwd, base, BIN_DIR, head, [], { env, useCommitGateScan: true });
      if (reviewAt.exclude.state === 'active') excluded = reviewAt.exclude.excluded;
    }
  }
  const ruledRes = ruledEditsSince(cwd, reviewed.head, head, base, moved.carried, excluded, {
    env, branch: summary.branch, allowDocsClaim: true,
  });
  if (!ruledRes || ruledRes.ruled.length === 0 || ruledRes.unruled.length > 0) {
    const why = ruledRes?.unruled.length
      ? `unruled path(s) since ${reviewed.head.slice(0, 12)}: ${ruledRes.unruled.join(', ')}`
      : `changed paths since ${reviewed.head.slice(0, 12)} lack verified owner edit:<path> rulings`;
    return { ok: false, reason: why };
  }
  return { ok: true, reviewed, base, carried: moved.carried, excluded, ruled: ruledRes.ruled };
}

function commitsInRange(cwd: string, fromHead: string, toHead: string): Array<{ head: string; tree: string }> {
  const out: Array<{ head: string; tree: string }> = [];
  const seen = new Set<string>();
  const add = (h: string, t: string) => {
    const hl = h.toLowerCase();
    const tl = t.toLowerCase();
    if (!SHA40.test(hl) || seen.has(hl)) return;
    seen.add(hl);
    out.push({ head: hl, tree: SHA40.test(tl) ? tl : '' });
  };
  add(fromHead, git(cwd, ['rev-parse', '--verify', '--quiet', `${fromHead}^{tree}`]) ?? '');
  if (fromHead.toLowerCase() !== toHead.toLowerCase()) {
    const revOut = git(cwd, ['rev-list', '--reverse', '--format=%H %T', `${fromHead}..${toHead}`]);
    if (revOut) {
      for (const line of revOut.split('\n')) {
        const m = /^([0-9a-f]{40})\s+([0-9a-f]{40})$/i.exec(line.trim());
        if (m) add(m[1]!, m[2]!);
      }
    }
    add(toHead, git(cwd, ['rev-parse', '--verify', '--quiet', `${toHead}^{tree}`]) ?? '');
  }
  return out;
}

function resolveBaseRefForPatch(cwd: string, base: string): string | null {
  const b = base.replace(/^origin\//, '');
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}^{commit}`])) return `origin/${b}`;
  if (git(cwd, ['rev-parse', '--verify', '--quiet', `${b}^{commit}`])) return b;
  return null;
}

function verifyCarriedTargetedAncestor(
  cwd: string,
  env: Env,
  fromSha: string,
  head: string,
  base: string,
  prClasses: readonly string[],
  excluded: ReadonlySet<string> | undefined,
  scoped: readonly string[] | undefined,
): string | null {
  if (!isAncestor(cwd, fromSha, head)) return `${fromSha.slice(0, 12)} is not an ancestor of ${head.slice(0, 12)}`;
  const mv = baseMovedSince(cwd, fromSha, head, base, scoped ?? []);
  if (!mv) return `could not compute base diff since ${fromSha.slice(0, 12)}`;
  if (mv.uncovered.length > 0) return `unreviewed spliced base-merge hunks in ${mv.uncovered.join(', ')}`;
  const dc = targetedClassesSince(cwd, fromSha, head, base, excluded, mv.carried, env);
  if (dc === null) return `targeted classes since ${fromSha.slice(0, 12)} could not be computed`;
  const hit = dc.filter(c => prClasses.includes(c));
  if (hit.length > 0) return `targeted class(es) (${hit.join(',')}) changed after ${fromSha.slice(0, 12)}`;
  if (hasDocsClaimSince(cwd, fromSha, head, base, mv.carried, excluded)) return `docs claim changed after ${fromSha.slice(0, 12)}`;
  return null;
}

function verifyReceiptBodyProductPatch(
  cwd: string,
  env: Env,
  branch: string,
  base: string,
  baseRef: string,
  head: string,
  tree: string,
  receiptFromBody: NonNullable<ReturnType<typeof extractReceipt>['receipt']>,
  rt: ReviewTargeted,
): string | null {
  if (typeof receiptFromBody.product_patch_id !== 'string' || !receiptFromBody.product_patch_id.trim()) {
    return `branch ${branch} receipt at ${head.slice(0, 12)} lacks product_patch_id; fail closed`;
  }
  if (rt.product_patch_id !== receiptFromBody.product_patch_id) {
    return `branch ${branch} receipt review_targeted.product_patch_id does not match receipt.product_patch_id at ${head.slice(0, 12)}`;
  }
  const livePatch = productPatchAgainstBase(cwd, productRules(cwd, base, []), baseRef, head);
  if (typeof livePatch !== 'string') {
    return `branch ${branch} live product_patch_id at ${head.slice(0, 12)} could not be computed; fail closed`;
  }
  const liveNorm = livePatch || 'none';
  if (liveNorm === rt.product_patch_id) return null;
  if (receiptFromBody.pregate && tree) {
    const candidates = [path.join(cwd, '.gstack', 'tmp', isLabSession(env) ? 'pregate.lab.json' : 'pregate.json'), ...(isLabSession(env) ? [path.join(cwd, '.gstack', 'tmp', 'pregate.json')] : []), pregateMirrorPath(tree, env)];
    for (const pf of candidates) {
      if (!fs.existsSync(pf)) continue;
      const parsed = readPregateFile(pf);
      if (!parsed.file || parsed.errors.length || parsed.file.tree.toLowerCase() !== tree || !isAuthoritativeForChannel(parsed.file, env)) continue;
      const regenPaths = verifiedOutputs(cwd, base, pf, env);
      if (!regenPaths.length) continue;
      const regenPatch = productPatchAgainstBase(cwd, productRules(cwd, base, regenPaths), baseRef, head);
      if (typeof regenPatch === 'string' && (regenPatch || 'none') === rt.product_patch_id) return null;
    }
  }
  return `branch ${branch} receipt review_targeted.product_patch_id (${rt.product_patch_id.slice(0, 12)}) does not match live product patch at ${head.slice(0, 12)} (${liveNorm.slice(0, 12)})`;
}

function checkRuledEditsCapClear(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  head: string,
  tree: string,
  opts: { base?: string; body?: string; reviewTargeted?: ReviewTargeted; targetedReadHead?: string; productPatchId?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[] },
): { cleared: true } | { cleared: false; reason?: string } {
  const disp = evaluateRuledEditsAt(cwd, env, summary, head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped });
  if (!disp.ok) return { cleared: false };
  // No receipt needs a targeted record any more, but one that claims a targeted read still has to be about this code.
  const claimed = opts.body ? extractReceipt(opts.body).receipt : undefined;
  const rt = claimed && isAuthoritativeForChannel(claimed, env) && claimed.head.toLowerCase() === head ? claimed.review_targeted : undefined;
  if (!claimed || !rt) return { cleared: true };
  const baseRef = resolveBaseRefForPatch(cwd, disp.base);
  if (!baseRef) return { cleared: false, reason: `branch ${summary.branch} base ref (${disp.base}) could not be resolved to check the receipt's targeted record at ${head.slice(0, 12)}; fail closed` };
  const reads = [rt.read, claimed.carry?.from].filter((r): r is string => typeof r === 'string' && r.toLowerCase() !== head);
  const reason = reads.map(r => verifyCarriedTargetedAncestor(cwd, env, r, head, disp.base, rt.classes, disp.excluded, opts.scoped)).find(Boolean)
    ?? verifyReceiptBodyProductPatch(cwd, env, summary.branch, disp.base, baseRef, head, tree, claimed, rt);
  return reason ? { cleared: false, reason } : { cleared: true };
}

function isExternalStopLocked(summary: BranchRoundSummary, ledger: BranchRoundLedger, opts: DispatchGateOptions, hardOnly = false, env: Env = process.env): boolean {
  const bodies = [opts.prBody, opts.hosted?.prBody].filter((b): b is string => typeof b === 'string' && b.length > 0);
  const allBodyRuns = bodies.flatMap(b => receiptRuns(b)).filter(r => isAuthoritativeForChannel(r, env));
  const isHardRun = (r: ReturnType<typeof receiptRuns>[number]) =>
    isHardReceiptStop(r, summary.stops.filter(s => isAuthoritativeForChannel(s, env)));
  if (hardOnly) {
    if (summary.external_prior_hard_stop_locked === true || ledger.external_prior_hard_stop_locked === true || opts.hosted?.hasHardStopLock === true) return true;
    if (allBodyRuns.some(isHardRun)) return true;
    if (!ledger.external_prior_stop_locked && !opts.hosted?.hasStopLock) return false;
    if (opts.hosted?.prBody) return !allBodyRuns.some(r => r.mark === 'stop');
    if (opts.hosted?.hasStopLock) return true;
    if (ledger.external_prior_hard_stop_locked === false || summary.external_prior_hard_stop_locked === false) return false;
    return true;
  }
  return Boolean(
    summary.external_prior_stop_locked
    || ledger.external_prior_stop_locked
    || opts.hosted?.hasStopLock
    || allBodyRuns.some(r => isReceiptStopPermanentWithLedger(r, summary.stops.filter(s => isAuthoritativeForChannel(s, env)), summary.records.filter(x => isAuthoritativeForChannel(x, env)))),
  );
}

function buildRetryExtraRecords(retryable: readonly BranchReviewRound[], activeId?: string): Array<BranchReviewRound & { superseded?: true }> {
  return retryable
    .filter(r => isActiveConvergenceRoundRecord(r) || (activeId !== undefined && r.id === activeId))
    .map(r => (activeId !== undefined && r.id === activeId ? r : { ...r, superseded: true as const }));
}

function hasMovedHeadVerifiedStep9(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  opts: DispatchGateOptions,
): boolean {
  const rev = summary.revision;
  if (opts.nextStep === 'full') return false;
  if (rev.dirty || rev.wtree !== rev.tree || summary.unresolved_blockers.length > 0 || summary.unlocated_blocking) return false;
  if (summary.task_continuity?.status === 'ambiguous_fail_closed' || summary.task_continuity?.decision?.review_action === 'blocked_by_hold') return false;
  if (evaluateRuledEditsAt(cwd, env, summary, rev.head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped }).ok) {
    return true;
  }
  const carriedIds = new Set(summary.carried_record_ids ?? []);
  const gateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
  const authNonVoice = summary.records.filter(
    r => isAuthoritativeForChannel(r, env) && !carriedIds.has(r.id) && !isStandaloneVoiceRow(r) && !r.read_only && !r.fix_range
      && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'),
  );
  const lastReviewed = authNonVoice.at(-1);
  const base = resolveBaseBranch(cwd, opts.base);
  if (
    !lastReviewed
    || lastReviewed.head === rev.head
    || !SHA40.test(lastReviewed.head)
    || (lastReviewed.wtree && lastReviewed.wtree !== lastReviewed.tree)
    || lastReviewed.unlocated_blocking
    || !isAncestor(cwd, lastReviewed.head, rev.head)
    || (lastReviewed.round_kind === 'scoped' && !hasAnchoredFullPrior(cwd, authNonVoice, lastReviewed, base))
    || !isVerifiedResolvedRound(cwd, env, summary.branch, rev.head, lastReviewed, gateIds)
  ) return false;
  const fCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  const branchIdHex = createHash('sha256').update(summary.branch).digest('hex');
  const canCheckMovedApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
  const movedRuled = canCheckMovedApprovals ? readRuledNotes(cwd, env, summary.branch) : [];
  const movedGated = canCheckMovedApprovals ? readGateDispositions(cwd, env, summary.branch) : [];
  const voiceBlockersOpenAt = (target: { head: string; tree: string }): boolean => {
    if (hasUnlocatedVoiceBlockerAt(summary.review_log, target, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex)) return true;
    const raw = readVoiceOpenBlockersAt(summary.review_log, target, c => resolveCommit(cwd, c, ''), fCtx, env, branchIdHex);
    if (raw.length === 0) return false;
    return !canCheckMovedApprovals || raw.some(b => !isFindingClosed(cwd, rev.head, b, movedRuled, movedGated, gateIds));
  };
  if (voiceBlockersOpenAt({ head: lastReviewed.head, tree: lastReviewed.tree }) || voiceBlockersOpenAt(rev)) return false;
  const currentMb = resolveBaseMergeBase(cwd, base, rev.head);
  const priorMb = lastReviewed.merge_base && SHA40.test(lastReviewed.merge_base) ? lastReviewed.merge_base.toLowerCase() : null;
  const refPriorMb = resolveBaseMergeBase(cwd, base, lastReviewed.head);
  if (!currentMb || !priorMb || refPriorMb !== priorMb || !isAncestor(cwd, priorMb, currentMb)) return false;
  const movedOwn = ownChangeSince(cwd, base, lastReviewed.head, rev.head);
  if (!movedOwn) return false;
  const ownDiff = git(cwd, ['diff', '--name-only', lastReviewed.head, movedOwn]);
  if (ownDiff === null || ownDiff.trim() !== '') return false;
  const moved = baseMovedSince(cwd, lastReviewed.head, rev.head, base, []);
  return moved !== null && moved.uncovered.length === 0;
}

function checkManifestGate(cwd: string, env: Env, summary: BranchRoundSummary, ledger: BranchRoundLedger, manifestPath: string, meta: ManifestStartMeta, opts: DispatchGateOptions, retryable: readonly BranchReviewRound[]): DispatchGateResult {
  const rev = summary.revision;
  const inLab = isLabSession(env);
  const mfDir = path.dirname(manifestPath);
  const matched = ledger.rounds.find(r => isLabOriginatedRecord(r) === inLab && r.head === rev.head && r.tree === rev.tree && matchesAdmittedOut(mfDir, r.out) && (!meta.out || matchesAdmittedOut(meta.out, r.out)) && ((meta.round_id && r.id === meta.round_id) || (!meta.pass || !r.pass_id || normalizePassId(r.pass_id) === normalizePassId(meta.pass))));
  const isReadOnlyManifest = meta.read_only === true || matched?.read_only === true;
  const manifestReadOnlyAuth = isReadOnlyManifest && !rev.dirty && rev.wtree === rev.tree
    ? resolveReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
    : null;
  const authorizedReadOnlyManifest = manifestReadOnlyAuth?.kind === 'approved';
  const externalStopLocked = isExternalStopLocked(summary, ledger, opts, authorizedReadOnlyManifest, env);
  const authLedgerStops = summary.stops.filter(s => isAuthoritativeForChannel(s, env));
  const authSummaryRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const localPermanentStopLocked = authLedgerStops.some(s => (authorizedReadOnlyManifest ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, authLedgerStops, authSummaryRecs)) && !isClearedForReview(s, rev, summary, env));
  if (externalStopLocked || localPermanentStopLocked) {
    const hardExt = authorizedReadOnlyManifest ? externalStopLocked : isExternalStopLocked(summary, ledger, opts, true, env);
    const hardLoc = authorizedReadOnlyManifest ? localPermanentStopLocked : authLedgerStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env));
    const softStopOnly = !hardExt && !hardLoc;
    const why = externalStopLocked
      ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
      : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    const lines = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, ...(softStopOnly ? { softStopOnly: true } : {}) };
  }
  if (opts.hosted?.hostedError) {
    const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
    const esc = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: summary.rounds >= summary.cap ? esc[0]! : why, lines: summary.rounds >= summary.cap ? esc : [why, ...esc] };
  }
  const activeVoice = (ledger.voice_slots ?? []).find(v => isLabOriginatedRecord(v) === inLab && v.head === rev.head && v.tree === rev.tree);
  const manifestLedger = typeof meta.ledger === 'string' && meta.ledger.trim()
    ? meta.ledger
    : path.join(mfDir, 'review-ledger.jsonl');
  const isRetiredZero = !meta.voices_only && !isGenuineTargetedManifest(meta) && (meta.retired_zero_readers === true || isZeroReaderCancelledLedger(manifestLedger, meta));
  const matchedRecord = matched ? summary.records.find(r => isLabOriginatedRecord(r) === inLab && r.id === matched.id) : undefined;
  const matchedVoiceLogged = matched?.voices_only === true && hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), Date.parse(matched.started_at), env, createHash('sha256').update(summary.branch).digest('hex'));
  const matchedStartMs = matched ? Date.parse(matched.started_at) : NaN;
  const matchedFinalized = !!matched && ((!!matchedRecord && !!matchedRecord.completed_at && (!Number.isFinite(matchedStartMs) || Date.parse(matchedRecord.completed_at) >= matchedStartMs) && (matchedRecord.status === 'clean' || matchedRecord.status === 'issues_found' || matchedRecord.status === 'stopped')) || matchedVoiceLogged);
  const unchangedPredHead = summary.task_continuity?.status === 'verified_unchanged' && summary.task_continuity.predecessor_tree === rev.tree ? summary.task_continuity.predecessor_head : null;
  const matchesHeadOrUnchangedPred = (h: string, t: string) => t === rev.tree && (h === rev.head || (Boolean(unchangedPredHead) && h === unchangedPredHead));
  const sameHeadConvStep9Early = summary.records.some(r => isAuthoritativeForChannel(r, env) && matchesHeadOrUnchangedPred(r.head, r.tree) && !r.voices_only && r.convergence_mode === true);
  const boundCleanEarly = !rev.dirty && rev.wtree === rev.tree
    && (!meta.bound_head || meta.bound_head.toLowerCase() === rev.head)
    && (!meta.bound_tree || meta.bound_tree.toLowerCase() === rev.tree);
  const preservedManifestStop = summary.stops.findLast(s => isActiveCapRefusalAt(s, rev, summary, env) && isPreservedMachineLocalStopReason(s.reason));
  if (preservedManifestStop) {
    return { allowed: false, mode: 'blocked', summary, reason: preservedManifestStop.reason, lines: formatCapEscalation(summary, preservedManifestStop.reason, env) };
  }
  if (summary.unconsumed_starts.length > 0) {
    const admittedConvForResume = !isRetiredZero && !isReadOnlyManifest
      && ((matched?.convergence_mode === true && !matchedFinalized) || (meta.voices_only === true && sameHeadConvStep9Early));
    const convResumeGuard = admittedConvForResume
      ? guardActiveConvergence(cwd, env, {
          summary,
          ledger,
          prBody: opts.hosted?.prBody ?? opts.prBody,
          isSupersededStop: s => isClearedForReview(s as BranchRoundStop, rev, summary, env) || isActiveConvergenceSupersedingStop(s as BranchRoundStop, rev, summary, retryable, env),
          effectiveRound: Math.max(LEGACY_FIXED_ROUND_CAP + 1, summary.rounds, matched?.convergence_round ?? 0),
          cleanUnchangedTree: boundCleanEarly,
          externalStopLocked,
          hostedError: opts.hosted?.hostedError,
          extraRecords: buildRetryExtraRecords(retryable, matched?.id),
        })
      : null;
    const convResume = convResumeGuard?.allowed === true;
    const admittedInProgress = Boolean(!isRetiredZero && !isReadOnlyManifest && boundCleanEarly && matched && !matchedFinalized && !admittedConvForResume);
    if (!isReadOnlyManifest && matchesOriginalInterruptedManifest(cwd, manifestPath, meta, summary.rounds, summary.cap, summary.unconsumed_starts, { admittedVoiceOut: activeVoice?.out, convergenceAllowed: convResume, admittedInProgress })) return { allowed: true, mode: 'resume', summary, lines: [] };
    if (convResumeGuard && !convResumeGuard.allowed && convResumeGuard.reason && matchesOriginalInterruptedManifest(cwd, manifestPath, meta, summary.rounds, summary.cap, summary.unconsumed_starts, { admittedVoiceOut: activeVoice?.out, convergenceAllowed: true, admittedInProgress })) {
      return { allowed: false, mode: 'blocked', summary, reason: convResumeGuard.reason, lines: formatCapEscalation(summary, convResumeGuard.reason, env) };
    }
    const why = `manifest ${manifestPath} does not match the unconsumed unmatched review start(s) on branch ${summary.branch} (verified rounds=${summary.rounds}/${summary.cap}); refusing unrelated manifest dispatch`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatAmbiguousStartEscalation(summary, why, env) };
  }
  if (isRetiredZero) {
    const why = `manifest ${manifestPath} was cancelled with zero dispatched readers and retired; start a fresh pass with gstack-review-dispatch pass instead of resuming it`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
  }
  const capRefusedHere = summary.stops.some(s => isActiveCapRefusalAt(s, rev, summary, env));
  const blockerCapRefusalAtHead = summary.unresolved_blockers.length > 0
    && summary.stops.some(s => isActiveCapRefusalAt(s, rev, summary, env) && s.unresolved_blockers.some(b => b && b !== '?::'));
  const sameStep9 = summary.records.some(r => isAuthoritativeForChannel(r, env) && matchesHeadOrUnchangedPred(r.head, r.tree) && !r.voices_only && r.pass_id !== 'codex-review') || hasMovedHeadVerifiedStep9(cwd, env, summary, opts);
  const voiceDone = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), undefined, env, createHash('sha256').update(summary.branch).digest('hex')) || Boolean(summary.task_continuity?.status === 'verified_unchanged' && summary.task_continuity.predecessor_tree === rev.tree && summary.task_continuity.carried_history?.voice_covered);
  const matchedVoice = !!activeVoice && matchesAdmittedOut(mfDir, activeVoice.out) && (!meta.out || matchesAdmittedOut(meta.out, activeVoice.out));
  const activeVoiceLive = !!activeVoice && fs.existsSync(path.join(activeVoice.out, 'pass-manifest.json'));
  if (meta.voices_only && sameStep9 && activeVoice && !matchedVoice) {
    const why = `an active Step-11 voices pass (${activeVoice.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice manifest ${manifestPath}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
  }
  const isVoicesCall = (opts.kind === 'pass' && opts.voicesOnly === true) || (opts.kind === 'stage' && opts.stage === 'voices');
  const cleanUnchangedTree = !rev.dirty && rev.wtree === rev.tree
    && (!meta.bound_head || meta.bound_head.toLowerCase() === rev.head)
    && (!meta.bound_tree || meta.bound_tree.toLowerCase() === rev.tree)
    && (!matched?.wtree || matched.wtree === rev.wtree)
    && (!matchedRecord?.wtree || matchedRecord.wtree === rev.wtree);
  const otherSharedStarted = ledger.rounds.some(r =>
    isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out
    && !matchesAdmittedOut(mfDir, r.out)
    && hasStartedManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))),
  );
  const canCheckManifestApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
  let manifestRuled: readonly RuledNote[] | null = null;
  let manifestGated: readonly GateDisposition[] | null = null;
  const getManifestRuled = () => (manifestRuled ??= canCheckManifestApprovals ? readRuledNotes(cwd, env, summary.branch) : []);
  const getManifestGated = () => (manifestGated ??= canCheckManifestApprovals ? readGateDispositions(cwd, env, summary.branch) : []);
  const stopClearedForVoices = (s: BranchRoundStop): boolean => {
    if (isPreservedMachineLocalStopReason(s.reason)) return false;
    if (isSelfDeadlockCapRefusal(s, rev) || isClearedForReview(s, rev, summary, env)) return true;
    const stopMs = Date.parse(s.at);
    if (
      s.source === 'cap-refusal'
      && !isHardPermanentStopLock(s)
      && s.head === rev.head
      && s.tree === rev.tree
      && summary.evidence.valid
      && summary.unresolved_blockers.length === 0
      && Number.isFinite(stopMs)
      && summary.records.some(r =>
        isAuthoritativeForChannel(r, env)
        && !r.voices_only && r.head === rev.head && r.tree === rev.tree && r.status === 'clean'
        && !!r.completed_at && Date.parse(r.completed_at) >= stopMs,
      )
    ) return true;
    const real = s.unresolved_blockers.filter(b => b && b !== '?::');
    if (real.length === 0) return s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree;
    const mGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
    return canCheckManifestApprovals && real.every(b => isFindingClosed(cwd, rev.head, b, getManifestRuled(), getManifestGated(), mGateIds));
  };
  const exactValidForVoices = summary.evidence.valid
    && summary.evidence.head === rev.head
    && summary.evidence.tree === rev.tree
    && summary.unresolved_blockers.length === 0
    && cleanUnchangedTree;
  const capRefusedVoices = summary.stops.some(s =>
    isActiveCapRefusalAt(s, rev, summary, env)
    && !(exactValidForVoices && hasPendingManifestVoices(meta) && !voiceDone && stopClearedForVoices(s))
    && !(cleanUnchangedTree && hasPendingManifestVoices(meta) && !voiceDone && (isTransientOrReversibleStop(s) || isAttemptScopedStopReason(s.reason)) && s.unresolved_blockers.filter(b => b && b !== '?::').length === 0),
  );
  const manifestGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
  const matchedRuledDispositioned = Boolean(
    matchedRecord
    && matchedRecord.status === 'issues_found'
    && exactValidForVoices
    && canCheckManifestApprovals
    && isRuledDispositionedRound(cwd, rev.head, matchedRecord, getManifestRuled(), getManifestGated(), manifestGateIds),
  );
  const step9AllowsVoices = matchedRecord?.status === 'clean'
    || matchedRuledDispositioned
    || (matchedRecord?.status === 'issues_found' && isGateClassManifest(meta) && !opts.isResume);
  const sharedVoicesContinue = Boolean(
    matched && !matched.voices_only && !meta.voices_only && matchedFinalized
    && isVoicesCall && cleanUnchangedTree && step9AllowsVoices && !capRefusedVoices
    && !voiceDone && hasPendingManifestVoices(meta) && !(activeVoiceLive && !matchedVoice) && !otherSharedStarted,
  );
  if (isReadOnlyManifest) {
    const roAuth: ReadOnlyReviewAuthResult = matched?.read_only === true && cleanUnchangedTree
      ? evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
      : { ok: false };
    if (roAuth.ok && (!matchedFinalized || sharedVoicesContinue)) {
      return { allowed: true, mode: 'resume', summary, lines: [] };
    }
    const why = !cleanUnchangedTree
      ? `working tree changed during read-only final verification (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing mutated read-only dispatch at ${summary.rounds}/${summary.cap}`
      : (!roAuth.ok && roAuth.refusalReason)
        ? roAuth.refusalReason
        : matchedFinalized
          ? `read-only final verification manifest ${manifestPath} already finalized round ${matched!.pass_id ?? matched!.id} at ${summary.rounds}/${summary.cap}`
          : `read-only manifest ${manifestPath} lacks an admitted read-only verification round and Captain authorization for ${rev.head.slice(0, 12)}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
  }
  const sameHeadConvStep9 = sameHeadConvStep9Early;
  const convAdmitted = matched?.convergence_mode === true || (meta.voices_only === true && sameHeadConvStep9);
  if (meta.convergence_mode === true && !convAdmitted) {
    const why = `convergence manifest ${manifestPath} lacks an admitted convergence round in ledger for ${rev.head.slice(0, 12)}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
  }
  const hasReadOnlyStep9Manifest = !sameHeadConvStep9
    && summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true);
  let hasAuthorizedReadOnlyStep9Manifest = false;
  if (hasReadOnlyStep9Manifest) {
    const roManifestAuth: ReadOnlyReviewAuthResult = cleanUnchangedTree
      ? evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
      : { ok: false };
    hasAuthorizedReadOnlyStep9Manifest = roManifestAuth.ok;
    if (meta.voices_only === true && !roManifestAuth.ok) {
      const why = !cleanUnchangedTree
        ? `working tree changed during read-only final verification (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing Step 11 voices at ${summary.rounds}/${summary.cap}`
        : (roManifestAuth.refusalReason ?? `read-only Step 11 voices manifest ${manifestPath} lacks valid read-only verification authorization for ${rev.head.slice(0, 12)}`);
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
  }
  const isConvergenceManifest = convAdmitted;
  if (isConvergenceManifest) {
    const effectiveRound = Math.max(summary.rounds, matched?.convergence_round ?? 0);
    const guard = guardActiveConvergence(cwd, env, {
      summary, ledger, prBody: opts.prBody ?? opts.hosted?.prBody,
      isSupersededStop: s => isClearedForReview(s as BranchRoundStop, rev, summary, env) || isActiveConvergenceSupersedingStop(s as BranchRoundStop, rev, summary, retryable, env),
      effectiveRound, cleanUnchangedTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
      extraRecords: buildRetryExtraRecords(retryable, matched?.id),
    });
    if (!guard.allowed) {
      const why = guard.reason ?? `active convergence round ${effectiveRound} blocked`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
    if ((matched && !matchedFinalized) || sharedVoicesContinue || (meta.voices_only && matchedVoice && sameStep9 && !voiceDone)) {
      return { allowed: true, mode: 'resume', summary, lines: [] };
    }
  }
  const targetedManifestAllowed = isGenuineTargetedManifest(meta)
    && ((opts.kind === 'stage' && opts.stage === 'voices')
      || (opts.kind === 'pass' && !opts.voicesOnly)
      || (opts.kind === 'render' && opts.role === 'targeted'))
    && (!capRefusedHere || (cleanUnchangedTree && evaluateRuledEditsAt(cwd, env, summary, rev.head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped }).ok));
  const ownRoundFinished = summary.records.some(r => isAuthoritativeForChannel(r, env) && !r.voices_only && !!r.completed_at && !!r.out && matchesAdmittedOut(mfDir, r.out));
  if (((matched && !matchedFinalized) || sharedVoicesContinue) || (meta.voices_only && matchedVoice && sameStep9 && !voiceDone) || targetedManifestAllowed || (!matchedFinalized && !(isVoicesCall && !cleanUnchangedTree && ownRoundFinished) && !(capRefusedHere && !matched) && !blockerCapRefusalAtHead)) return { allowed: true, mode: 'resume', summary, lines: [] };
  const why = matchedFinalized && isVoicesCall && !cleanUnchangedTree
      ? `working tree changed after round ${matched!.pass_id ?? matched!.id} finished (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing Step 11 voices on mutated tree at ${summary.rounds}/${summary.cap}`
      : matchedFinalized
        ? `manifest ${manifestPath} already finalized round ${matched!.pass_id ?? matched!.id} and grants no further dispatch; start a new pass for new work`
        : `manifest ${manifestPath} is not an active admitted round on branch ${summary.branch}; start a new pass`;
  return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
}

function withoutLiftedBodies(cwd: string, env: Env, opts: DispatchGateOptions): DispatchGateOptions {
  const lifted = liftsFor(cwd, env, opts.branch ?? opts.summary?.branch ?? resolveBranchName(cwd), [], opts.prBody, opts.hosted?.prBody);
  if (!lifted.size) return opts;
  return {
    ...opts, ...(opts.prBody ? { prBody: bodyWithoutLiftedHolds(opts.prBody, lifted) } : {}),
    ...(opts.hosted?.prBody ? { hosted: { ...opts.hosted, prBody: bodyWithoutLiftedHolds(opts.hosted.prBody, lifted) } } : {}),
  };
}

/** Whether this dispatch may run. A refusal ends with the step that clears it. */
export function evaluateDispatchGate(cwd: string, env: Env = process.env, opts: DispatchGateOptions): DispatchGateResult | null {
  const gate = decideDispatchGate(cwd, env, opts);
  if (!gate || gate.allowed) return gate;
  const { slug, branch } = gate.summary;
  const clears = clearsRefusal(gate.reason, { settings: convergenceStatePath(env, slug, branch), link: continuityPaths(env, slug).branchFile(branch), approvals: path.join(resolveStateRoot(env), 'projects', slug, 'approvals', `${branchKey(branch)}.jsonl`) });
  return clears ? { ...gate, lines: [...gate.lines, `CLEARED_BY: ${clears}`] } : gate;
}

function decideDispatchGate(cwd: string, env: Env, opts: DispatchGateOptions): DispatchGateResult | null {
  const includeRunPasses = opts.kind === 'pass' && !opts.voicesOnly && opts.nextStep !== 'voices' && opts.nextStep !== 'done' && opts.nextStep !== 'targeted';
  opts = withoutLiftedBodies(cwd, env, opts);
  const effPrBody = opts.prBody ?? opts.hosted?.prBody;
  const summary = opts.summary ?? readBranchRoundSummary(cwd, env, { branch: opts.branch, prBody: effPrBody, base: opts.base, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last, includeRunPasses, claimedTaskId: opts.claimedTaskId });
  if (!summary) return null;
  const rev = summary.revision;
  const storedLedger = liveBranchRoundLedger(cwd, env, summary.file, rev.branch, rev.slug);
  const ledger = summary.external_prior_stop_locked ? storedLedger : { ...storedLedger, external_prior_stop_locked: undefined, external_prior_hard_stop_locked: undefined };
  const { retryable } = reconcileRounds(cwd, ledger, summary.review_log, rev, resolveStateRoot(env), opts.base, env);

  if (opts.auditOnly) return { allowed: true, mode: 'non-round', summary, lines: [] };
  if (summary.task_continuity?.active_holds.blocking_dispatch) {
    const isClearableOwnerHold = Boolean(
      summary.task_continuity.status !== 'ambiguous_fail_closed'
      && summary.task_continuity.active_holds.stop_owner_hold
      && summary.task_continuity.reason === 'stop_owner_hold active'
      && !summary.task_continuity.carried_history?.permanent_stop_locked
      && !summary.task_continuity.carried_history?.persisted_convergence_rollback,
    );
    const why = isClearableOwnerHold
      ? 'TASK_CONTINUITY_HOLD: stop_owner_hold active'
      : summary.task_continuity.status === 'ambiguous_fail_closed'
        ? `TASK_CONTINUITY_HOLD: ${summary.task_continuity.reason}`
        : summary.task_continuity.carried_history?.persisted_convergence_rollback
          ? 'TASK_CONTINUITY_HOLD: carried persisted convergence rollback active'
          : 'TASK_CONTINUITY_HOLD: carried permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    return {
      allowed: false, mode: 'blocked', summary, reason: why,
      ...(isClearableOwnerHold ? { transientRefusal: true } : {}),
      lines: [formatTaskContinuityLine(summary.task_continuity), ...formatCapEscalation(summary, why, env)],
    };
  }

  const rejectedHolds = summary.rejected_ship_holds.length > 0
    ? summary.rejected_ship_holds
    : readActiveRejectedShipHolds(cwd, env, summary.branch);
  if (rejectedHolds.length > 0) {
    const why = formatRejectedShipHoldsReason(rejectedHolds, summary.branch);
    const lines = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, liveShipHoldRefusal: true };
  }

  if (hasPersistedPriorStopLock(env, summary)) {
    const why = 'permanent persisted convergence stop lock (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)';
    const lines = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }
  const earlyCeilingErr = checkExplicitConvergenceCeilings(env, summary);
  const spendUnreadable = earlyCeilingErr !== null && /^invalid GSTACK_OBJECTIVE_LIST_COST_USD\b/.test(earlyCeilingErr);
  const manifestFile = opts.manifestPath ?? (opts.out && fs.existsSync(path.join(opts.out, 'pass-manifest.json')) ? path.join(opts.out, 'pass-manifest.json') : undefined);
  const meta = readManifestMeta(manifestFile);
  const runningReadOnlyPass = meta?.read_only === true && summary.records.some(r =>
    isAuthoritativeForChannel(r, env) && r.read_only === true && r.head === rev.head && r.tree === rev.tree && inspectDispatchRound(r).state !== 'cancelled_zero_readers');
  const approvedReadOnlyPass = (opts.readOnly === true || (opts.postReview === true && opts.nextStep === 'full') || runningReadOnlyPass)
    && readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head) !== null;
  if (earlyCeilingErr && !(spendUnreadable && approvedReadOnlyPass)) {
    const lines = formatCapEscalation(summary, earlyCeilingErr, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }

  if (meta && manifestFile) return checkManifestGate(cwd, env, summary, ledger, manifestFile, meta, opts, retryable);

  if (summary.unconsumed_starts.length > 0) {
    if (!(summary.task_continuity?.carried_history?.unconsumed_starts?.length) && isInFlightPass1Start(summary.records.filter(r => isAuthoritativeForChannel(r, env)).length, summary.stops.filter(s => isAuthoritativeForChannel(s, env)).length, summary.unconsumed_starts, rev.wtree, { ...opts, currentHead: rev.head })) {
      const s = summary.unconsumed_starts[0]!;
      return {
        allowed: true, mode: 'normal', summary,
        lines: [`ACTIVE_REVIEW_START: ${s.token}[skill=${s.skill},wtree=${s.wtree.slice(0, 12)},started_at=${s.started_at}] (in-flight pass-1 start on unchanged tree; dispatch commands still require matching manifest or finished token)`],
      };
    }
    const lines = formatAmbiguousStartEscalation(summary, undefined, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }

  const activeCapRefusalAtHead = summary.stops.some(s => isActiveCapRefusalAt(s, rev, summary, env));
  const preservedHeadStop = summary.stops.findLast(s => isActivePreservedStopAt(s, rev, summary, env));
  const blockerCapRefusalAtHead = (summary.unresolved_blockers.length > 0
    && summary.stops.some(s => isActiveCapRefusalAt(s, rev, summary, env) && s.unresolved_blockers.some(b => b && b !== '?::')))
    || Boolean(preservedHeadStop);
  if (preservedHeadStop) {
    return { allowed: false, mode: 'blocked', summary, reason: preservedHeadStop.reason, lines: formatCapEscalation(summary, preservedHeadStop.reason, env) };
  }
  const hardExternalStop = isExternalStopLocked(summary, ledger, opts, true, env);
  const releasedForShip = openFindingStopRelease(cwd, env, summary, rev);
  const hardLocalStop = summary.stops.findLast(s => isAuthoritativeForChannel(s, env) && isHardPermanentStopLock(s) && !(opts.nextStep === 'done' ? isSupersededCapRefusal(s, rev, summary, env) || releasedForShip(s) : isClearedForReview(s, rev, summary, env)));
  if (hardExternalStop || hardLocalStop) {
    const why = hardExternalStop
      ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
      : `prior permanent stop lock (${hardLocalStop!.reason}) prohibits further review rounds (stop_retroactive_unlock_forbidden)`;
    const lines = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }
  if (opts.kind === 'pass' && !opts.voicesOnly && !rev.dirty && summary.records.some(r =>
    isCompletedLocalReadOnlyStep9(r, env) && r.head === rev.head && r.tree === rev.tree && r.blocking_open.some(b => summary.unresolved_blockers.includes(b)))) {
    const why = 'open blockers a read-only review found on this commit must be fixed in a new commit before dispatching another pass';
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
  }
  if ((opts.kind === 'plan' || opts.kind === 'pass') && opts.nextStep === 'done') {
    const donePersisted = isPersistedRollbackActive(env, summary.slug, summary.branch);
    if (donePersisted.active) {
      const why = `persisted convergence state lock (${donePersisted.reason ?? 'persisted_rollback_active'})`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
    if (donePersisted.state) {
      const doneVal = validatePersistedConvergenceState(donePersisted.state, Date.now());
      if (!doneVal.ok || doneVal.data.priorStopLocked) {
        const why = !doneVal.ok
          ? `persisted convergence state lock (${doneVal.reason})`
          : 'permanent persisted convergence stop lock (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)';
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
      }
    }
    if (opts.hosted?.hostedError) {
      const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
      return { allowed: false, mode: 'blocked', summary, reason: why, transientRefusal: true, lines: [why, ...formatCapEscalation(summary, why, env)] };
    }
    if (summary.unresolved_blockers.length > 0 || summary.unlocated_blocking) {
      const detail = summary.unresolved_blockers.length > 0
        ? `unresolved blocking findings remain open (${summary.unresolved_blockers.join(', ')})`
        : 'unlocated or unreadable blocking review findings remain open';
      const why = `OPEN_BLOCKERS_REMAIN: ${detail}; cannot emit NEXT: done`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
    const doneLines = summary.task_continuity?.status === 'verified_unchanged' && summary.task_continuity.decision.review_action === 'reuse_verified_review'
      ? [formatTaskContinuityLine(summary.task_continuity)]
      : (summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : []);
    return { allowed: true, mode: 'non-round', summary, lines: doneLines };
  }
  const ruledEditsAllowed = () => evaluateRuledEditsAt(cwd, env, summary, rev.head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped }).ok;
  if ((opts.kind === 'plan' || opts.kind === 'pass') && opts.nextStep === 'targeted' && (!activeCapRefusalAtHead || ruledEditsAllowed())) {
    return { allowed: true, mode: 'non-round', summary, lines: summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : [] };
  }
  if (opts.kind === 'render' && opts.role === 'targeted' && (!activeCapRefusalAtHead || ruledEditsAllowed())) {
    return { allowed: true, mode: 'non-round', summary, lines: [] };
  }
  const hasSameHeadReadOnlyStep9Early = summary.records.some(r =>
    isAuthoritativeForChannel(r, env)
    && r.head === rev.head
    && r.tree === rev.tree
    && !r.voices_only
    && r.read_only === true
    && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
  ) && !summary.records.some(r =>
    isAuthoritativeForChannel(r, env)
    && r.head === rev.head
    && r.tree === rev.tree
    && !r.voices_only
    && r.convergence_mode === true,
  );
  if ((opts.voicesOnly || opts.nextStep === 'voices') && opts.kind !== 'stage') {
    const authVoiceStops = summary.stops.filter(s => isAuthoritativeForChannel(s, env));
    const authVoiceRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
    const voiceReadOnlyAuth = !rev.dirty && rev.wtree === rev.tree
      && authVoiceRecs.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true)
      ? resolveReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
      : null;
    const authorizedReadOnlyVoices = voiceReadOnlyAuth?.kind === 'approved';
    const voicesExtStop = isExternalStopLocked(summary, ledger, opts, authorizedReadOnlyVoices, env);
    const voicesLocalPermStop = authVoiceStops.some(s => (authorizedReadOnlyVoices ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, authVoiceStops, authVoiceRecs)) && !isClearedForReview(s, rev, summary, env));
    if (voicesExtStop || voicesLocalPermStop) {
      const hardExt = authorizedReadOnlyVoices ? voicesExtStop : isExternalStopLocked(summary, ledger, opts, true, env);
      const hardLoc = authorizedReadOnlyVoices ? voicesLocalPermStop : authVoiceStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env));
      const softStopOnly = !hardExt && !hardLoc;
      const why = voicesExtStop
        ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
        : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
      const lines = formatCapEscalation(summary, why, env);
      return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, ...(softStopOnly ? { softStopOnly: true } : {}) };
    }
    if (opts.hosted?.hostedError) {
      const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: [why, ...formatCapEscalation(summary, why, env)] };
    }
    const hasConvStep9 = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.convergence_mode === true);
    const hasReadOnlyStep9 = !hasConvStep9
      && summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true);
    if (hasReadOnlyStep9) {
      const roVoiceAuth: ReadOnlyReviewAuthResult = !rev.dirty && rev.wtree === rev.tree
        ? evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
        : { ok: false };
      if (!roVoiceAuth.ok) {
        const why = rev.dirty || rev.wtree !== rev.tree
          ? `working tree changed during read-only final verification (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing Step 11 voices at ${summary.rounds}/${summary.cap}`
          : (roVoiceAuth.refusalReason ?? `read-only Step 11 voices blocked at ${rev.head.slice(0, 12)}`);
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
      }
    }
    if (hasConvStep9 && !hasReadOnlyStep9) {
      const guard = guardActiveConvergence(cwd, env, {
        summary, ledger, prBody: effPrBody,
        isSupersededStop: s => isClearedForReview(s as BranchRoundStop, rev, summary, env),
        effectiveRound: summary.rounds, cleanUnchangedTree: !rev.dirty && rev.wtree === rev.tree, externalStopLocked: voicesExtStop, hostedError: opts.hosted?.hostedError,
        extraRecords: buildRetryExtraRecords(retryable),
      });
      if (!guard.allowed) {
        const why = guard.reason ?? `active convergence round ${summary.rounds} blocked`;
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
      }
    }
    const hasStep9 = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.tree === rev.tree && (r.head === rev.head || (summary.task_continuity?.status === 'verified_unchanged' && r.head === summary.task_continuity.predecessor_head)) && !r.voices_only && r.pass_id !== 'codex-review') || hasMovedHeadVerifiedStep9(cwd, env, summary, opts);
    const voiceDone = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), undefined, env, createHash('sha256').update(summary.branch).digest('hex')) || Boolean(summary.task_continuity?.status === 'verified_unchanged' && summary.task_continuity.predecessor_tree === rev.tree && summary.task_continuity.carried_history?.voice_covered);
    const inLabVoice = isLabSession(env);
    const activeVoice = (ledger.voice_slots ?? []).find(v => isLabOriginatedRecord(v) === inLabVoice && v.head === rev.head && v.tree === rev.tree);
    const sharedPending = ledger.rounds.find(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasPendingManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const sharedStarted = ledger.rounds.find(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasStartedManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const canCheckVoiceApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
    let voiceRuled: readonly RuledNote[] | null = null;
    let voiceGated: readonly GateDisposition[] | null = null;
    const stopClearedHere = (s: BranchRoundStop): boolean => {
      if (isPreservedMachineLocalStopReason(s.reason)) return false;
      if (isSelfDeadlockCapRefusal(s, rev) || isClearedForReview(s, rev, summary, env)) return true;
      const stopMs = Date.parse(s.at);
      if (
        s.source === 'cap-refusal'
        && !isHardPermanentStopLock(s)
        && s.head === rev.head
        && s.tree === rev.tree
        && summary.evidence.valid
        && summary.unresolved_blockers.length === 0
        && Number.isFinite(stopMs)
        && summary.records.some(r =>
          isAuthoritativeForChannel(r, env)
          && !r.voices_only && r.head === rev.head && r.tree === rev.tree && r.status === 'clean'
          && !!r.completed_at && Date.parse(r.completed_at) >= stopMs,
        )
      ) return true;
      const real = s.unresolved_blockers.filter(b => b && b !== '?::');
      if (real.length === 0) return s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree;
      if (!canCheckVoiceApprovals) return false;
      voiceRuled ??= readRuledNotes(cwd, env, summary.branch);
      voiceGated ??= readGateDispositions(cwd, env, summary.branch);
      const vGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
      return real.every(b => isFindingClosed(cwd, rev.head, b, voiceRuled!, voiceGated!, vGateIds));
    };
    const exactValidVoiceHead = summary.evidence.valid
      && summary.evidence.head === rev.head
      && summary.evidence.tree === rev.tree
      && summary.unresolved_blockers.length === 0
      && !rev.dirty
      && rev.wtree === rev.tree;
    const capRefusedHere = summary.stops.some(s =>
      isActiveCapRefusalAt(s, rev, summary, env)
      && !(exactValidVoiceHead && (!!sharedPending || hasStep9) && !voiceDone && stopClearedHere(s)),
    );
    if (!capRefusedHere && hasStep9 && !voiceDone) {
      if (sharedStarted && opts.kind !== 'plan' && (!opts.out || !matchesAdmittedOut(opts.out, sharedStarted.out))) {
        const why = `an active Step-11 voices stage (${sharedStarted.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice fan-out`;
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
      }
      if (!activeVoice || !fs.existsSync(path.join(activeVoice.out, 'pass-manifest.json'))) return { allowed: true, mode: 'non-round', summary, lines: [] };
      if (opts.out && matchesAdmittedOut(opts.out, activeVoice.out)) return { allowed: true, mode: 'resume', summary, lines: [] };
      const why = `an active Step-11 voices pass (${activeVoice.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice fan-out`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
    if (hasReadOnlyStep9) {
      const why = voiceDone
        ? `read-only final verification voices already completed on ${rev.head.slice(0, 12)}; no fix round follows a read-only pass`
        : `read-only Step 11 voices blocked at ${rev.head.slice(0, 12)}`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
  }

  const cleanTree = !rev.dirty && rev.wtree === rev.tree;
  if (opts.kind === 'render' && opts.out) {
    const inLabRender = isLabSession(env);
    const activeRenderRound = summary.records.find(r => isLabOriginatedRecord(r) === inLabRender && r.source === 'dispatch' && r.head === rev.head && r.tree === rev.tree && r.status === 'in_progress' && !r.completed_at && !!r.out && matchesAdmittedOut(opts.out, r.out) && fs.existsSync(path.join(r.out, 'pass-manifest.json')) && inspectDispatchRound(r).state === 'in_progress');
    if (activeRenderRound) {
      if (activeRenderRound.read_only) {
        const renderRoAuth: ReadOnlyReviewAuthResult = cleanTree
          ? evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, true)
          : { ok: false };
        if (renderRoAuth.ok) {
          return { allowed: true, mode: 'resume', summary, lines: [] };
        }
        if (renderRoAuth.refusalReason) {
          return { allowed: false, mode: 'blocked', summary, reason: renderRoAuth.refusalReason, lines: formatCapEscalation(summary, renderRoAuth.refusalReason, env) };
        }
      } else if (isActiveConvergenceRoundRecord(activeRenderRound)) {
        const isSupForActive = (s: BranchRoundStop) => isClearedForReview(s, rev, summary, env) || isActiveConvergenceSupersedingStop(s, rev, summary, retryable, env);
        const rGuard = guardActiveConvergence(cwd, env, {
          summary, ledger, prBody: effPrBody,
          isSupersededStop: s => isSupForActive(s as BranchRoundStop),
          effectiveRound: Math.max(summary.rounds, activeRenderRound.convergence_round ?? summary.rounds),
          cleanUnchangedTree: cleanTree, externalStopLocked: isExternalStopLocked(summary, ledger, opts, false, env), hostedError: opts.hosted?.hostedError,
          extraRecords: buildRetryExtraRecords(retryable, activeRenderRound.id),
        });
        const renderCapBlocked = summary.stops.some(s => isAuthoritativeForChannel(s, env) && s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupForActive(s));
        if (rGuard.allowed && !renderCapBlocked) return { allowed: true, mode: 'resume', summary, lines: [] };
        if (!rGuard.allowed && rGuard.reason) {
          return { allowed: false, mode: 'blocked', summary, reason: rGuard.reason, lines: formatCapEscalation(summary, rGuard.reason, env) };
        }
      } else if (!activeCapRefusalAtHead) {
        return { allowed: true, mode: 'resume', summary, lines: [] };
      }
    }
  }
  const wantsReadOnly = opts.readOnly === true
    || (opts.postReview === true && opts.nextStep === 'full' && readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head) !== null);
  const readOnlyAuthRes: ReadOnlyReviewAuthResult = wantsReadOnly && cleanTree
    ? evaluateReadOnlyReviewAuth(cwd, env, summary, ledger, opts, false)
    : { ok: false };
  const readOnlyAuthHead = readOnlyAuthRes.ok ? readOnlyAuthRes.auth : null;
  const explicitlyApprovedReadOnlyHead = readOnlyAuthHead?.kind === 'approved';
  const externalStopLocked = isExternalStopLocked(summary, ledger, opts, explicitlyApprovedReadOnlyHead, env);
  const authHeadStops = summary.stops.filter(s => isAuthoritativeForChannel(s, env));
  const authHeadRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const shouldShowReadOnlyAuthHint = (reason?: string): boolean => {
    if (
      (opts.kind !== 'plan' && opts.kind !== 'pass')
      || opts.readOnly !== true
      || opts.nextStep !== 'full'
      || !cleanTree
      || opts.blockingOpen
      || Boolean(opts.hosted?.hostedError)
      || summary.evidence.valid
      || resolveReviewCapMode(env).resolved === 'invalid_fail_closed'
      || (!readOnlyAuthRes.ok && readOnlyAuthRes.suppressHint === true)
      || checkExplicitConvergenceCeilings(env, summary) !== null
      || checkReadOnlyReviewRejection(cwd, env, summary.branch, rev.head, { predecessorBranch: summary.task_continuity?.predecessor_branch ?? undefined }).rejectedAtHead
    ) {
      return false;
    }
    if (
      reason
      && (
        isHardPermanentStopLock({ source: 'cap-refusal', reason })
        || isPreservedMachineLocalStopReason(reason)
        || /invalid_fail_closed/i.test(reason)
      )
    ) {
      return false;
    }
    if (summary.task_continuity?.carried_history?.persisted_convergence_rollback === true) return false;
    const checkBranches = summary.task_continuity?.predecessor_branch && summary.task_continuity.predecessor_branch !== summary.branch
      ? [summary.branch, summary.task_continuity.predecessor_branch]
      : [summary.branch];
    for (const checkBranch of checkBranches) {
      const persisted = isPersistedRollbackActive(env, summary.slug, checkBranch);
      if (persisted.active) return false;
      if (persisted.state) {
        const val = validatePersistedConvergenceState(persisted.state, Date.now());
        if (!val.ok || val.data.priorStopLocked) return false;
      }
    }
    const hintFCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
    const hintUnlocated = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && r.unlocated_blocking)
      || hasUnlocatedVoiceBlockerAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), hintFCtx, env);
    const hintUsedHere = ledger.rounds.some(
      r => isAuthoritativeForChannel(r, env) && r.read_only === true && r.head === rev.head && r.tree === rev.tree && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
    );
    const hintLatestSub = authHeadRecs.filter(r => r.status === 'clean' || r.status === 'issues_found').at(-1);
    const hintPriorRecs = authHeadRecs.filter(r => r.blocking_open.some(b => b && b !== '?::'));
    const hintPriorBlockers = new Set(
      hintPriorRecs
        .filter(r => r.head !== rev.head && r.tree !== rev.tree && SHA40.test(r.head) && isAncestor(cwd, r.head, rev.head))
        .flatMap(r => r.blocking_open)
        .filter(b => b && b !== '?::'),
    );
    const hintSameHeadStopBlocker = authHeadStops.some(s => {
      if (s.head !== rev.head && s.tree !== rev.tree) return false;
      const real = s.unresolved_blockers.filter(b => b && b !== '?::');
      if (real.length === 0) return false;
      if (s.source !== 'cap-refusal') return true;
      return real.some(b => !hintPriorBlockers.has(b));
    });
    const hintDescendant = Boolean(
      hintLatestSub
      && hintLatestSub.head !== rev.head
      && hintLatestSub.tree !== rev.tree
      && isAncestor(cwd, hintLatestSub.head, rev.head)
      && hintPriorRecs.every(r => r.head !== rev.head && r.tree !== rev.tree && SHA40.test(r.head) && isAncestor(cwd, r.head, rev.head))
      && readVoiceOpenBlockersAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), hintFCtx, env).length === 0
      && !hintSameHeadStopBlocker,
    );
    return Boolean(
      (summary.unresolved_blockers.length === 0 || hintDescendant)
      && !hintUnlocated
      && (!blockerCapRefusalAtHead || hintDescendant)
      && !hintUsedHere,
    );
  };
  const localPermanentStopLocked = authHeadStops.some(s => (explicitlyApprovedReadOnlyHead ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, authHeadStops, authHeadRecs)) && !isClearedForReview(s, rev, summary, env));
  if (externalStopLocked || localPermanentStopLocked) {
    const hardExt = explicitlyApprovedReadOnlyHead ? externalStopLocked : isExternalStopLocked(summary, ledger, opts, true, env);
    const hardLoc = explicitlyApprovedReadOnlyHead ? localPermanentStopLocked : authHeadStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env));
    const softStopOnly = !hardExt && !hardLoc;
    const why = externalStopLocked
      ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
      : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    const lines = formatCapEscalation(summary, why, env, { readOnlyAuthEligible: softStopOnly && shouldShowReadOnlyAuthHint(why) });
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, ...(softStopOnly ? { softStopOnly: true } : {}) };
  }
  if (opts.hosted?.hostedError) {
    const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
    const esc = formatCapEscalation(summary, why, env);
    return { allowed: false, mode: 'blocked', summary, reason: summary.rounds >= summary.cap ? esc[0]! : why, lines: summary.rounds >= summary.cap ? esc : [why, ...esc] };
  }
  const inLab = isLabSession(env);
  const failedSameRev = retryable.findLast(r => isLabOriginatedRecord(r) === inLab && r.head === rev.head && r.tree === rev.tree && (!r.wtree || r.wtree === rev.wtree));
  const retryIsConv = Boolean(failedSameRev && isActiveConvergenceRoundRecord(failedSameRev));
  const isSupForRetry = (s: BranchRoundStop) => isClearedForReview(s, rev, summary, env) || (retryIsConv && isActiveConvergenceSupersedingStop(s, rev, summary, retryable, env));
  const finalizedHere = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && !!r.completed_at)
    || summary.stops.some(s => isAuthoritativeForChannel(s, env) && s.head === rev.head && s.tree === rev.tree && !isSupForRetry(s));
  const retryBlockerBlocked = summary.unresolved_blockers.length > 0
    && summary.stops.some(s => isAuthoritativeForChannel(s, env) && s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupForRetry(s) && s.unresolved_blockers.some(b => b && b !== '?::'));
  if (failedSameRev && !finalizedHere && !retryBlockerBlocked && (opts.kind === 'pass' || opts.kind === 'plan')) {
    if (retryIsConv) {
      const effectiveRound = Math.max(summary.rounds, failedSameRev.convergence_round ?? LEGACY_FIXED_ROUND_CAP + 1);
      const extraRecords = retryable
        .filter(r => isActiveConvergenceRoundRecord(r) || r.id === failedSameRev.id)
        .map(r => ({ ...r, superseded: true as const }));
      const guard = guardActiveConvergence(cwd, env, {
        summary, ledger, prBody: effPrBody,
        isSupersededStop: s => isSupForRetry(s as BranchRoundStop),
        effectiveRound, cleanUnchangedTree: cleanTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
        extraRecords,
      });
      if (!guard.allowed) {
        const lines = formatCapEscalation(summary, guard.reason, env);
        return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
      }
      return {
        allowed: true,
        mode: 'retry-incomplete',
        summary,
        supersedes: failedSameRev.id,
        convergenceRound: failedSameRev.convergence_round,
        convergenceApprovalId: failedSameRev.convergence_r4_approval,
        lines: [`ROUND_RETRY: superseding incomplete convergence pass ${failedSameRev.pass_id ?? failedSameRev.id} on exact ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)} without consuming an extra round`],
      };
    }
    return { allowed: true, mode: 'retry-incomplete', summary, supersedes: failedSameRev.id, lines: [`ROUND_RETRY: superseding incomplete pass ${failedSameRev.pass_id ?? failedSameRev.id} on exact ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)} without consuming an extra round`] };
  }

  const gateFCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  const hasUnlocatedAtHead = summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === rev.head && r.tree === rev.tree && r.unlocated_blocking)
    || hasUnlocatedVoiceBlockerAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), gateFCtx, env);
  const readOnlyAlreadyUsedHere = ledger.rounds.some(
    r => isAuthoritativeForChannel(r, env) && r.read_only === true && r.head === rev.head && r.tree === rev.tree && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
  );
  const latestSubForReadOnly = authHeadRecs.filter(r => r.status === 'clean' || r.status === 'issues_found').at(-1);
  const priorBlockerRecs = authHeadRecs.filter(r => r.blocking_open.some(b => b && b !== '?::'));
  const priorRecordBlockers = new Set(
    priorBlockerRecs
      .filter(r => r.head !== rev.head && r.tree !== rev.tree && SHA40.test(r.head) && isAncestor(cwd, r.head, rev.head))
      .flatMap(r => r.blocking_open)
      .filter(b => b && b !== '?::'),
  );
  const hasSameHeadStopBlocker = authHeadStops.some(s => {
    if (s.head !== rev.head && s.tree !== rev.tree) return false;
    const real = s.unresolved_blockers.filter(b => b && b !== '?::');
    if (real.length === 0) return false;
    if (s.source !== 'cap-refusal') return true;
    return real.some(b => !priorRecordBlockers.has(b));
  });
  const descendantOfPriorBlockerCommit = Boolean(
    latestSubForReadOnly
    && latestSubForReadOnly.head !== rev.head
    && latestSubForReadOnly.tree !== rev.tree
    && isAncestor(cwd, latestSubForReadOnly.head, rev.head)
    && priorBlockerRecs.every(r => r.head !== rev.head && r.tree !== rev.tree && SHA40.test(r.head) && isAncestor(cwd, r.head, rev.head))
    && readVoiceOpenBlockersAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), gateFCtx, env).length === 0
    && !hasSameHeadStopBlocker,
  );
  if (
    (opts.kind === 'plan' || opts.kind === 'pass')
    && wantsReadOnly
    && opts.nextStep === 'full'
    && !opts.voicesOnly
    && cleanTree
    && !opts.blockingOpen
    && (summary.unresolved_blockers.length === 0 || descendantOfPriorBlockerCommit)
    && !hasUnlocatedAtHead
    && (!blockerCapRefusalAtHead || descendantOfPriorBlockerCommit)
    && !summary.evidence.valid
    && !readOnlyAlreadyUsedHere
  ) {
    const auth = readOnlyAuthHead ?? resolveReadOnlyReviewAuth(cwd, env, summary, ledger, opts, false);
    if (auth) {
      const line = auth.kind === 'approved'
        ? `READ_ONLY_VERIFICATION: authorized head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} approval=${auth.id} by=${auth.by} (non-mutating final verification pass at rounds=${summary.rounds}/${summary.cap}; no fix round)`
        : `READ_ONLY_VERIFICATION: self-verified head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} mode=convergence (non-mutating exact-head verification pass at rounds=${summary.rounds}/${summary.cap}; no fix round)`;
      return {
        allowed: true,
        mode: 'read-only-verify',
        summary,
        lines: [line],
      };
    }
  }

  const authSummaryRecords = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const fixRecords = authSummaryRecords.filter(r => !r.read_only);
  const lastCompletedRound = fixRecords
    .filter(r => !isStandaloneVoiceRow(r) && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'))
    .at(-1);
  const lastCompletedIdx = lastCompletedRound ? authSummaryRecords.indexOf(lastCompletedRound) : -1;
  const cleanTail = lastCompletedIdx >= 0 ? authSummaryRecords.slice(lastCompletedIdx) : [];
  const canCheckTailApprovals = cleanTail.some(r => r.status === 'issues_found' && r.ruled_certifiable === true)
    && hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
  let tailRuledCache: readonly RuledNote[] | null = null;
  let tailGatedCache: readonly GateDisposition[] | null = null;
  const tailGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
  const isTailRoundRuled = (r: BranchReviewRound): boolean => {
    if (!canCheckTailApprovals || r.status !== 'issues_found' || r.ruled_certifiable !== true) return false;
    tailRuledCache ??= readRuledNotes(cwd, env, summary.branch);
    tailGatedCache ??= readGateDispositions(cwd, env, summary.branch);
    return isRuledDispositionedRound(cwd, rev.head, r, tailRuledCache, tailGatedCache, tailGateIds);
  };
  const lastRoundRuledClean = Boolean(lastCompletedRound && isTailRoundRuled(lastCompletedRound));
  const scopedAfterRuledFull = Boolean(
    lastCompletedRound
    && lastCompletedRound.round_kind === 'scoped'
    && lastCompletedRound.status === 'clean'
    && !lastCompletedRound.unlocated_blocking
    && lastCompletedRound.blocking_open.length === 0
    && hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env)
    && (() => {
      const priorFull = authSummaryRecords
        .slice(0, lastCompletedIdx)
        .findLast(r => !isStandaloneVoiceRow(r) && !r.read_only && r.round_kind !== 'scoped' && (r.status === 'clean' || r.status === 'issues_found'));
      if (!priorFull || priorFull.status !== 'issues_found' || priorFull.ruled_certifiable !== true) return false;
      tailRuledCache ??= readRuledNotes(cwd, env, summary.branch);
      tailGatedCache ??= readGateDispositions(cwd, env, summary.branch);
      const tailGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
      return isRuledDispositionedRound(cwd, rev.head, priorFull, tailRuledCache, tailGatedCache, tailGateIds);
    })(),
  );
  const isFixedReadOnlyRound = (r: BranchReviewRound): boolean => r.read_only === true && r.status === 'issues_found' && !r.unlocated_blocking
    && r.head !== rev.head && r.tree !== rev.tree && isAncestor(cwd, r.head, rev.head);
  const lastRoundClean = Boolean(
    lastCompletedRound
    && lastCompletedIdx >= 0
    && cleanTail.every(
      r => (r.status === 'clean' && !r.unlocated_blocking && r.blocking_open.length === 0) || isTailRoundRuled(r) || isFixedReadOnlyRound(r),
    )
    && !authSummaryRecords.some(
      r => r.voices_only && r.head === lastCompletedRound.head && r.tree === lastCompletedRound.tree
        && (r.status !== 'clean' || r.unlocated_blocking || r.blocking_open.length > 0),
    ),
  );
  const latestCleanTail = cleanTail.at(-1) ?? lastCompletedRound;
  const postConvergenceNewHead = Boolean(
    !opts.blockingOpen
    && !summary.evidence.valid
    && !authSummaryRecords.some(
      r => !isStandaloneVoiceRow(r) && r.head === rev.head && r.tree === rev.tree
        && r.status === 'clean' && !r.unlocated_blocking && r.blocking_open.length === 0,
    )
    && lastRoundClean
    && lastCompletedRound
    && latestCleanTail
    && summary.unresolved_blockers.every(b => cleanTail.some(r => isFixedReadOnlyRound(r) && r.blocking_open.includes(b)))
    && !hasUnlocatedAtHead
    && cleanTree
    && lastCompletedRound.head !== rev.head
    && lastCompletedRound.tree !== rev.tree
    && cleanTail.every(r => r.tree !== rev.tree || isStandaloneVoiceRow(r))
    && isAncestor(cwd, lastCompletedRound.head, rev.head)
    && isAncestor(cwd, latestCleanTail.head, rev.head),
  );

  if (opts.readOnly && !readOnlyAuthRes.ok && !opts.voicesOnly) {
    const why = !cleanTree
      ? 'working_tree_dirty: clean or commit edits before a read-only review'
      : (readOnlyAuthRes.refusalReason ?? 'read_only_review authorization required for exact HEAD');
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env, { readOnlyAuthEligible: shouldShowReadOnlyAuthHint(why) }) };
  }
  let convReason: string | undefined;
  let reversibleOptOut = false;
  let transientRefusal = false;
  if (
    (!opts.postReview || cleanTree)
    && !failedSameRev
    && ((opts.kind === 'plan') || (opts.kind === 'pass' && !opts.blockingOpen))
    && !opts.voicesOnly
  ) {
    const convPredBranch = summary.task_continuity?.predecessor_branch ?? undefined;
    const convFloorRec = postConvergenceNewHead
      ? (fixRecords.filter(r =>
          r.round_kind === 'full'
          && !isStandaloneVoiceRow(r)
          && !r.fix_range
          && !r.read_only
          && ((r.status === 'clean' && !r.unlocated_blocking && r.blocking_open.length === 0) || isTailRoundRuled(r)),
        ).at(-1) ?? fixRecords.find(r => !isStandaloneVoiceRow(r) && !r.fix_range && !r.read_only))
      : fixRecords.filter(r =>
          !isStandaloneVoiceRow(r)
          && !r.fix_range
          && !r.read_only
          && (r.status === 'clean' || r.status === 'issues_found'),
        ).at(-1);
    const convFloorMs = convFloorRec ? Date.parse(convFloorRec.completed_at ?? convFloorRec.started_at ?? '') : NaN;
    const convRoRej = checkReadOnlyReviewRejection(cwd, env, summary.branch, rev.head, {
      ...(convFloorRec && SHA40.test(convFloorRec.head) ? { floorHead: convFloorRec.head } : {}),
      ...(Number.isFinite(convFloorMs) ? { floorCompletedMs: convFloorMs } : {}),
      predecessorBranch: convPredBranch,
    });
    if (convRoRej.storeError || convRoRej.rejectedAtHead || convRoRej.rejectedSinceFloor) {
      const why = convRoRej.storeError
        ? `approval store unreadable or malformed (${convRoRej.storeError})`
        : convRoRej.rejectedAtHead
          ? 'Captain rejected read_only_review for this HEAD'
          : 'Captain rejected read_only_review after the latest reviewed commit; explicit Captain authorization is required';
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why, env) };
    }
    const finishedFixRecs = fixRecords.filter(
      r => !isStandaloneVoiceRow(r) && !r.voices_only && !r.fix_range && !r.read_only && r.status !== 'in_progress',
    );
    const completedLocalFixRecs = finishedFixRecs.filter(r => r.status !== 'stopped');
    const evaluateConvergenceGate = () => evaluateLiveConvergenceGate(cwd, env, {
      summary,
      ledger,
      base: opts.base,
      prBody: effPrBody,
      prNumber: opts.hosted?.prNumber,
      hostedError: opts.hosted?.hostedError,
      postConvergenceNewHead,
      nothingNewToReview: summary.evidence.valid || authSummaryRecords.some(r => !isStandaloneVoiceRow(r) && r.tree === rev.tree)
        || summary.stops.some(x => isAuthoritativeForChannel(x, env) && x.head === rev.head && x.unresolved_blockers.some(b => summary.unresolved_blockers.includes(b))),
      requireNewCommitForOpenBlockers: opts.kind !== 'plan',
      isSupersededStop: s => isClearedForReview(s as BranchRoundStop, rev, summary, env),
      ...(opts.probeOnly ? { auditLatch: new Set<string>() } : {}),
    });
    let conv: ReturnType<typeof evaluateLiveConvergenceGate> | undefined;
    if (completedLocalFixRecs.length < 2) {
      const driftStop = latestReviewScopeDriftStop(summary.review_log, summary.branch, env);
      if (driftStop) return { allowed: false, mode: 'blocked', summary, reason: driftStop, lines: formatCapEscalation(summary, driftStop, env) };
      const sameHeadUnfixed = opts.kind === 'pass'
        && summary.unresolved_blockers.length > 0
        && completedLocalFixRecs.some(r => (r.head === rev.head || r.tree === rev.tree) && (r.blocking_open?.length ?? 0) > 0);
      // Rounds that fixed findings in place read as stopped but still carry evidence; an unavailable round carries none.
      if (finishedFixRecs.length >= 2) conv = evaluateConvergenceGate();
      if (!sameHeadUnfixed && !blockerCapRefusalAtHead && (!conv || (conv.allowed && !conv.decision))) {
        return {
          allowed: true,
          mode: 'normal',
          summary,
          lines: [...(summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : []), ...(conv?.lines ?? [])],
        };
      }
    }
    conv ??= evaluateConvergenceGate();
    if (conv.allowed && conv.convergenceRound) {
      return {
        allowed: true,
        mode: 'convergence-continue',
        summary,
        convergenceRound: conv.convergenceRound,
        convergenceApprovalId: conv.approvalId,
        convergenceDecision: conv.decision,
        lines: conv.lines,
      };
    }
    // Clean evidence at this commit means the plan has nothing to stop: it reuses that review, after one clean round or ten.
    if (opts.kind === 'plan' && conv.decision?.decision === 'converged_zero_blockers' && summary.evidence.valid && summary.unresolved_blockers.length === 0) {
      return { allowed: true, mode: 'normal', summary, lines: [formatEvidenceLine(summary.evidence), ...conv.lines] };
    }
    const ruledPostConvDecisionAllowed = Boolean(
      conv.decision
      && (
        (conv.decision.gate_results.fresh_evidence_and_reproducer === true
          && (
            conv.decision.decision === 'converged_zero_blockers'
            || conv.decision.decision === 'advisory_only_no_extra_pass'
            || (conv.decision.decision === 'stop_critical_defect'
              && conv.stopReasons.length > 0
              && conv.stopReasons.every(sr => sr === 'unresolved_critical_defect'))
            || (conv.decision.decision === 'stop_captain_rescope'
              && conv.stopReasons.length > 0
              && conv.stopReasons.every(sr => sr === 'closures_not_greater_than_new'))
          ))
      ),
    );
    if (
      !conv.optedOut
      && postConvergenceNewHead
      && (lastRoundRuledClean || scopedAfterRuledFull)
      && conv.decision
      && conv.decision.gate_results.within_cost_ceiling
      && conv.decision.gate_results.within_elapsed_ceiling
      && conv.decision.gate_results.zero_scope_drift
      && ruledPostConvDecisionAllowed
    ) {
      const nextRuledRound = Math.max(summary.rounds + 1, summary.cap + 1);
      const ruledGuard = guardActiveConvergence(cwd, env, {
        summary, ledger, prBody: effPrBody,
        isSupersededStop: s => isClearedForReview(s as BranchRoundStop, rev, summary, env),
        effectiveRound: nextRuledRound, cleanUnchangedTree: cleanTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
        extraRecords: buildRetryExtraRecords(retryable),
      });
      if (ruledGuard.allowed) {
        return {
          allowed: true,
          mode: 'convergence-continue',
          summary,
          convergenceRound: nextRuledRound,
          convergenceDecision: conv.decision,
          lines: [
            `CONVERGENCE_CONTINUE: branch=${summary.branch} round=${nextRuledRound} decision=post_convergence_new_head head=${rev.head.slice(0, 12)}`,
            ...conv.lines,
          ],
        };
      }
    }
    if (conv.optedOut && conv.capMode.resolved !== 'invalid_fail_closed') reversibleOptOut = true;
    if (
      conv.capMode.resolved === 'invalid_fail_closed'
      || (!conv.optedOut && (!opts.blockingOpen || isPermanentStopLock({ source: 'cap-refusal', reason: conv.reason }) || isMachineLocalRefusalReason(conv.reason)))
    ) {
      convReason = conv.reason;
    } else if (!conv.optedOut && opts.blockingOpen) {
      transientRefusal = true;
    }
  } else if (opts.kind === 'pass' && opts.blockingOpen && !opts.voicesOnly) {
    convReason = '--blocking-open: fix open blockers before dispatching another pass';
  } else if (opts.postReview) {
    const postCap = resolveReviewCapMode(env);
    const postPersisted = checkPersistedConvergenceRefusal(env, summary);
    const postCeiling = checkExplicitConvergenceCeilings(env, summary);
    const postDrift = latestReviewScopeDriftStop(summary.review_log, summary.branch, env);
    const postRej = checkReadOnlyReviewRejection(cwd, env, summary.branch, rev.head, { predecessorBranch: summary.task_continuity?.predecessor_branch ?? undefined });
    if (!cleanTree) {
      transientRefusal = true;
      convReason = 'working_tree_dirty: clean or commit edits before post-review read-only verification';
    } else if (postCap.resolved === 'invalid_fail_closed') {
      convReason = `convergence fail-closed: invalid_fail_closed (${postCap.source})`;
    } else if (!readOnlyAuthRes.ok && readOnlyAuthRes.refusalReason) {
      convReason = readOnlyAuthRes.refusalReason;
    } else if (postPersisted) {
      convReason = postPersisted;
    } else if (postCeiling) {
      convReason = postCeiling;
    } else if (postDrift) {
      convReason = postDrift;
    } else if (postRej.storeError) {
      convReason = `approval store unreadable or malformed (${postRej.storeError})`;
    } else if (postRej.rejectedAtHead) {
      convReason = 'Captain rejected read_only_review for this HEAD';
    } else if (opts.voicesOnly && opts.readOnly && opts.nextStep !== 'voices') {
      transientRefusal = true;
      convReason = '--voices cannot run on NEXT: full read-only pass before Step 9 completes';
    } else {
      const nextRound = Math.max(summary.rounds + 1, 2);
      return {
        allowed: true,
        mode: 'convergence-continue',
        summary,
        convergenceRound: nextRound,
        lines: [`CONVERGENCE_CONTINUE: branch=${summary.branch} round=${nextRound} decision=post_review_exact_head head=${rev.head.slice(0, 12)}`],
      };
    }
  } else {
    const fallthroughPersisted = checkPersistedConvergenceRefusal(env, summary);
    const fallthroughCeiling = checkExplicitConvergenceCeilings(env, summary);
    const preservedHeadStop = summary.stops.findLast(s => isActiveCapRefusalAt(s, rev, summary, env) && isPreservedMachineLocalStopReason(s.reason));
    if (opts.voicesOnly && opts.readOnly && opts.nextStep !== 'voices') {
      transientRefusal = true;
      convReason = '--voices cannot run on NEXT: full read-only pass before Step 9 completes';
    } else if (fallthroughPersisted) {
      convReason = fallthroughPersisted;
    } else if (fallthroughCeiling) {
      convReason = fallthroughCeiling;
    } else if (preservedHeadStop) {
      convReason = preservedHeadStop.reason;
    } else if (blockerCapRefusalAtHead) {
      convReason = summary.stops.findLast(s => isActiveCapRefusalAt(s, rev, summary, env) && s.unresolved_blockers.some(b => b && b !== '?::'))?.reason ?? 'an active review stop at this commit names an open blocker';
    } else if (summary.stops.some(s => isActiveCapRefusalAt(s, rev, summary, env) && /\bCaptain rejected read_only_review for this HEAD\b/.test(s.reason ?? ''))) {
      convReason = 'Captain rejected read_only_review for this HEAD';
    } else if (opts.readOnly && !readOnlyAuthRes.ok) {
      convReason = readOnlyAuthRes.refusalReason ?? 'read_only_review authorization required for exact HEAD';
    } else {
      return {
        allowed: true,
        mode: 'normal',
        summary,
        lines: [],
      };
    }
  }

  const softStopOnly = Boolean(
    convReason
    && isDerivedRetroactiveUnlockRefusal(convReason)
    && !isExternalStopLocked(summary, ledger, opts, true, env)
    && !authHeadStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env)),
  );
  const lines = formatCapEscalation(summary, convReason, env, { readOnlyAuthEligible: shouldShowReadOnlyAuthHint(convReason) });
  return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, ...(reversibleOptOut ? { reversibleOptOut: true } : {}), ...(transientRefusal ? { transientRefusal: true } : {}), ...(softStopOnly ? { softStopOnly: true } : {}) };
}

export function activeRunId(cwd: string, env: Env = process.env): string | undefined {
  const read = readRunRecord(cwd, undefined, env);
  return read.kind === 'record' ? read.record.run : read.kind === 'legacy' ? read.run : undefined;
}

function openRunMeta(cwd: string, env: Env = process.env, overrideRun?: string): { run?: string; startMs: number } {
  const read = readRunRecord(cwd, undefined, env);
  const open = read.kind === 'record' && read.record.state === 'open' ? read.record : null;
  const run = overrideRun ?? open?.run;
  const startMs = open && run && sameRun(open.run, run) ? Date.parse(open.started_at ?? '') : NaN;
  return { run, startMs };
}

function isFixInOpenRun(r: { run?: string; started_at?: string }, activeRun: string, openStartMs: number): boolean {
  if (r.run) return sameRun(r.run, activeRun);
  const tMs = Date.parse(r.started_at ?? '');
  return Number.isFinite(openStartMs) && Number.isFinite(tMs) && tMs >= openStartMs;
}

function isExplicitReversibleOptOut(env: Env, reason?: string): boolean {
  const cap = resolveReviewCapMode(env);
  if (cap.mode !== 'fixed2' || cap.resolved === 'invalid_fail_closed') return false;
  if (!reason) return true;
  if (/stop_retroactive_unlock_forbidden|persisted_rollback_active|invalid_fail_closed|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|convergence fail-closed|convergence stopped|retired|duplicate voice|already finalized|working tree changed|unconsumed unmatched|lacks an admitted/i.test(reason)) return false;
  return /PR_ROUND_CAP|review_cap_mode=fixed2|fixed2_opt_out|2-round|two-round|convergence rollback is active|rollback_active/i.test(reason);
}

function appendCapRefusalStop(ledger: BranchRoundLedger, summary: BranchRoundSummary, run?: string, reason?: string, reversibleOptOut = false, softStopOnly = false, transientRefusalFlag = false, env: Env = process.env): boolean {
  const rev = summary.revision;
  const authStops = ledger.stops.filter(s => isAuthoritativeForChannel(s, env)).map(s => withoutLiftedHold(s, summary.lifted_holds ?? new Map()));
  const authRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const last = authStops.at(-1);
  const hasHardPrior =
    authStops.some(s => isHardPermanentStopLock(s) && !isClearedForReview(s, rev, summary, env))
    || ledger.external_prior_hard_stop_locked === true
    || summary.external_prior_hard_stop_locked === true
    || (Boolean(ledger.external_prior_stop_locked) && ledger.external_prior_hard_stop_locked !== false);
  const hasSoftPrior =
    authStops.some(s => s.soft_stop_refusal !== true && isStopPermanentWithLedger(s, authStops, authRecs) && !isClearedForReview(s, rev, summary, env))
    || (ledger.external_prior_stop_locked === true && ledger.external_prior_hard_stop_locked === false);
  const softStopRefusal = Boolean(isDerivedRetroactiveUnlockRefusal(reason) && !hasHardPrior && (softStopOnly || hasSoftPrior));
  const transientRefusal = !reversibleOptOut && (transientRefusalFlag || isTransientRefusalReason(reason));
  const lastTransient = Boolean(last && isTransientOrReversibleStop(last));
  const nextTransient = Boolean(reversibleOptOut) || transientRefusal;
  const nextStopLike = {
    source: 'cap-refusal' as const, reason: reason ?? 'PR_ROUND_CAP', rounds: summary.rounds,
    ...(reversibleOptOut ? { reversible_opt_out: true as const } : {}),
    ...(transientRefusal ? { transient_refusal: true as const } : {}),
    ...(softStopRefusal ? { soft_stop_refusal: true as const } : {}),
  };
  const lastPermanent = Boolean(last && isPermanentStopLock(last));
  const nextPermanent = isPermanentStopLock(nextStopLike);
  const lastHard = Boolean(last && isHardPermanentStopLock(last));
  const nextHard = isHardPermanentStopLock(nextStopLike);
  if (
    last
    && last.head === rev.head
    && last.tree === rev.tree
    && last.source === 'cap-refusal'
    && Boolean(last.reversible_opt_out) === Boolean(reversibleOptOut)
    && Boolean(last.soft_stop_refusal) === softStopRefusal
    && lastTransient === nextTransient
    && lastPermanent === nextPermanent
    && lastHard === nextHard
    && isAttemptScopedStopReason(last.reason) === isAttemptScopedStopReason(reason)
    && isMachineLocalRefusalReason(last.reason) === isMachineLocalRefusalReason(reason)
    && isPreservedMachineLocalStopReason(last.reason) === isPreservedMachineLocalStopReason(reason)
    && !isClearedForReview(last, rev, summary, env)
    && JSON.stringify(last.unresolved_blockers) === JSON.stringify(summary.unresolved_blockers)
  ) return false;
  const maxExistingMs = Math.max(
    ledger.rounds.filter(r => isAuthoritativeForChannel(r, env)).reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    summary.records.filter(r => isAuthoritativeForChannel(r, env)).reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    ledger.stops.filter(s => isAuthoritativeForChannel(s, env)).reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0),
  );
  const at = new Date(Math.max(Date.now(), maxExistingMs + 1)).toISOString();
  ledger.stops.push({
    at, run, head: rev.head, tree: rev.tree, rounds: summary.rounds, cap: summary.cap,
    reason: reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...summary.unresolved_blockers],
    evidence_paths: [...summary.preserved_evidence], source: 'cap-refusal',
    ...(reversibleOptOut ? { reversible_opt_out: true as const } : {}),
    ...(transientRefusal ? { transient_refusal: true as const } : {}),
    ...(softStopRefusal ? { soft_stop_refusal: true as const } : {}),
    ...stampToolProvenance(env),
  });
  return true;
}
function absorbExternalPrior(
  ledger: BranchRoundLedger,
  summary: BranchRoundSummary,
  priorRounds?: number,
  priorFull?: number,
  runOpts?: { pass?: number; last?: 'none' | 'full'; unmatchedRounds?: number; unmatchedFull?: number },
  env: Env = process.env,
): boolean {
  const passedInRun = runOpts?.last === 'full' ? Math.max(0, runOpts.pass ?? 0) : 0;
  const effPriorR = Math.max(priorRounds ?? 0, priorFull ?? 0);
  const totalR = effPriorR > 0 ? effPriorR + passedInRun : 0;
  const totalF = (priorFull ?? 0) > 0 ? (priorFull ?? 0) + passedInRun : 0;
  const authRecs = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  const localFull = authRecs.filter(r => r.round_kind === 'full').length;
  const unmatchedF = Math.max(0, runOpts?.unmatchedFull ?? 0);
  const unmatchedR = Math.max(0, runOpts?.unmatchedRounds ?? 0, unmatchedF);
  const nextExtF = Math.max(ledger.external_prior_full ?? 0, Math.max(0, totalF - localFull), unmatchedF);
  const nextExtR = Math.max(ledger.external_prior_rounds ?? 0, nextExtF, Math.max(0, totalR - authRecs.length), unmatchedR);
  let dirty = false;
  if (nextExtR > (ledger.external_prior_rounds ?? 0)) { ledger.external_prior_rounds = nextExtR; dirty = true; }
  if (nextExtF > (ledger.external_prior_full ?? 0)) { ledger.external_prior_full = nextExtF; dirty = true; }
  return dirty;
}
export function recordExternalPrHistory(cwd: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; unmatchedRounds?: number; unmatchedFull?: number; hasStopLock?: boolean; hasHardStopLock?: boolean; holds?: readonly ReceiptRun[]; authoritativeHardStopCheck?: boolean; pass?: number; last?: 'none' | 'full'; branch?: string } = {}): { ok: true } | { ok: false; error: string } {
  if (!(opts.holds?.length || (opts.priorRounds ?? 0) > 0 || (opts.priorFull ?? 0) > 0 || (opts.unmatchedRounds ?? 0) > 0 || (opts.unmatchedFull ?? 0) > 0 || opts.hasStopLock === true || opts.hasHardStopLock === true || (opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false))) return { ok: true };
  try {
    const held = withGateLock(cwd, () => withBranchLedgerLock(cwd, env, opts.branch, () => {
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      const hadExternalStopLock = l.external_prior_stop_locked === true;
      let dirty = absorbExternalPrior(l, s, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last, unmatchedRounds: opts.unmatchedRounds, unmatchedFull: opts.unmatchedFull }, env);
      if (saveHolds(l, opts.holds)) dirty = true;
      if (opts.hasStopLock === true && !l.external_prior_stop_locked) { l.external_prior_stop_locked = true; dirty = true; }
      if (opts.hasHardStopLock === true && l.external_prior_hard_stop_locked !== true) { l.external_prior_hard_stop_locked = true; dirty = true; }
      else if (opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false && l.external_prior_hard_stop_locked === undefined && (!hadExternalStopLock || opts.hasStopLock === true)) { l.external_prior_hard_stop_locked = false; dirty = true; }
      if (dirty) writeBranchRoundLedger(s.file, l, env);
      return { ok: true as const };
    }));
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}
function setReconciledExternalPrior(
  cwd: string,
  env: Env,
  opts: { unmatchedRounds: number; unmatchedFull: number; hasStopLock?: boolean; hasHardStopLock?: boolean; holds?: readonly ReceiptRun[]; authoritativeHardStopCheck?: boolean; clearLegacyStopLock?: boolean; countStopsOnly?: boolean; branch?: string },
): { ok: true } | { ok: false; error: string } {
  try {
    const held = withGateLock(cwd, () => withBranchLedgerLock(cwd, env, opts.branch, () => {
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      const nextExtF = Math.max(0, opts.unmatchedFull);
      const nextExtR = Math.max(0, opts.unmatchedRounds, nextExtF);
      const prevR = l.external_prior_rounds ?? 0;
      const prevF = l.external_prior_full ?? 0;
      const hadExternalStopLock = l.external_prior_stop_locked === true;
      const clearStop = opts.clearLegacyStopLock === true && opts.hasStopLock !== true && opts.hasHardStopLock !== true && hadExternalStopLock && (opts.countStopsOnly === true || l.external_prior_hard_stop_locked !== true);
      const setHardFalse = opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false && l.external_prior_hard_stop_locked === undefined && (!hadExternalStopLock || opts.hasStopLock === true);
      const stopDirty = (opts.hasStopLock === true && !l.external_prior_stop_locked) || (opts.hasHardStopLock === true && l.external_prior_hard_stop_locked !== true) || setHardFalse || clearStop;
      const holdsSaved = saveHolds(l, opts.holds);
      if (nextExtR !== prevR || nextExtF !== prevF || stopDirty || holdsSaved) {
        if (nextExtR > 0) l.external_prior_rounds = nextExtR;
        else delete l.external_prior_rounds;
        if (nextExtF > 0) l.external_prior_full = nextExtF;
        else delete l.external_prior_full;
        if (opts.hasStopLock === true) l.external_prior_stop_locked = true;
        else if (clearStop) {
          delete l.external_prior_stop_locked;
          delete l.external_prior_hard_stop_locked;
          const authStops = l.stops.filter(st => isAuthoritativeForChannel(st, env));
          const authRecs = s.records.filter(r => isAuthoritativeForChannel(r, env));
          if (!authStops.some(st => st.soft_stop_refusal !== true && isStopPermanentWithLedger(st, authStops, authRecs))) {
            const inLabClear = isLabSession(env);
            l.stops = l.stops.filter(st => !(isLabOriginatedRecord(st) === inLabClear && st.source === 'cap-refusal' && st.soft_stop_refusal === true));
          }
        }
        if (opts.hasHardStopLock === true) l.external_prior_hard_stop_locked = true;
        else if (setHardFalse && !clearStop) l.external_prior_hard_stop_locked = false;
        writeBranchRoundLedger(s.file, l, env);
      }
      return { ok: true as const };
    }));
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

/**
 * Reconcile persisted external_prior_rounds/external_prior_full against an authoritative PR body
 * (e.g. immediately after gstack-ship-receipt stub writes or corrects a stub), allowing stale
 * self-double-counted external priors to self-heal down to 0 without manual ledger edits.
 */
export function reconcileExternalPrHistoryFromBody(
  cwd: string,
  env: Env,
  body: string,
  opts: { branch?: string; activeRun?: string; authoritative?: boolean } = {},
): { ok: true; updated: boolean } | { ok: false; error: string } {
  const rawBodyReceipt = extractReceipt(body).receipt;
  const hasPrHistory = receiptRuns(body).some(r => isAuthoritativeForChannel(r, env)) || Boolean(rawBodyReceipt && isAuthoritativeForChannel(rawBodyReceipt, env));
  if (!hasPrHistory) return { ok: true, updated: false };
  try {
    const held = withGateLock(cwd, () => withExistingBranchLedgerLock(cwd, env, opts.branch, { ok: true as const, updated: false }, () => {
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: true as const, updated: false };
      if (!fs.existsSync(s.file)) return { ok: true as const, updated: false };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      const fixRecords = s.records.filter(r => !r.read_only && isAuthoritativeForChannel(r, env));
      const roStep9 = s.records.filter(r => isCompletedLocalReadOnlyStep9(r, env));
      const { run: activeRun, startMs: openStartMs } = openRunMeta(cwd, env, opts.activeRun);
      const localFullForOpenRun = activeRun
        ? fixRecords.filter(r => r.round_kind === 'full' && isFixInOpenRun(r, activeRun, openStartMs)).length
        : 0;
      const ext = prExternalPriorRounds(body, {
        activeRun,
        passedInRun: localFullForOpenRun,
        localRecords: [...fixRecords, ...roStep9],
        isAncestor: (a, d) => isAncestor(cwd, a, d),
        env,
      });
      const prevR = l.external_prior_rounds ?? 0;
      const prevF = l.external_prior_full ?? 0;
      const canLowerSelfStub = opts.authoritative === true && ext.selfStubDeducted;
      const nextF = canLowerSelfStub
        ? Math.max(0, ext.unmatchedFull, prevF - 1)
        : Math.max(prevF, ext.unmatchedFull);
      const nextR = canLowerSelfStub
        ? Math.max(0, ext.unmatchedRounds, prevR - 1, nextF)
        : Math.max(prevR, ext.unmatchedRounds, nextF);
      if (nextR !== prevR || nextF !== prevF) {
        if (nextR > 0) l.external_prior_rounds = nextR;
        else delete l.external_prior_rounds;
        if (nextF > 0) l.external_prior_full = nextF;
        else delete l.external_prior_full;
        writeBranchRoundLedger(s.file, l, env);
        return { ok: true as const, updated: true };
      }
      return { ok: true as const, updated: false };
    }));
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

/**
 * Retire an aborted 0-reader dispatch round from the branch round ledger once all rendered briefs
 * in its ledger have been cancelled with zero dispatched readers.
 * Strictly no-op when >=1 reader was dispatched, sent, collected, or logged a start token.
 */
export function retireCancelledZeroReaderRound(
  cwd: string,
  env: Env,
  ledgerFile: string,
  opts: { branch?: string } = {},
): { ok: true; retired: number } | { ok: false; error: string } {
  if (!ledgerFile) return { ok: true, retired: 0 };
  const targetLedger = canonicalPath(ledgerFile);
  try {
    const held = withGateLock(cwd, () => {
      const loc = branchRoundsPath(cwd, env, opts.branch);
      if (!fs.existsSync(loc.file)) return { ok: true as const, retired: 0 };
      let retired = 0;
      updateLedgerFileJson<BranchRoundLedger>(loc.file, loc.branch, loc.slug, (l) => {
        const inLab = isLabSession(env);
        const kept: BranchReviewRound[] = [];
        for (const r of l.rounds) {
          if (isLabOriginatedRecord(r) !== inLab) {
            kept.push(r);
            continue;
          }
          if (
            r.source === 'dispatch'
            && r.ledger
            && canonicalPath(r.ledger) === targetLedger
            && inspectDispatchRound(r).state === 'cancelled_zero_readers'
          ) {
            if (r.out) {
              const mfPath = path.join(r.out, 'pass-manifest.json');
              if (fs.existsSync(mfPath)) {
                const parsed = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Record<string, unknown>;
                parsed.retired_zero_readers = true;
                const tmp = `${mfPath}.${process.pid}.${Date.now()}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
                fs.renameSync(tmp, mfPath);
              }
            }
            retired += 1;
            continue;
          }
          kept.push(r);
        }
        if (retired > 0) {
          l.rounds = kept;
          return true;
        }
        return false;
      }, env);
      return { ok: true as const, retired };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

export function hydrateExternalPrHistory(cwd: string, base: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; branch?: string; summaryBase?: string | null } = {}): { summary: BranchRoundSummary | null; priorRounds: number; priorFull: number; persistError?: string; hosted?: HostedPrSnapshot } {
  const prR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0), prF = opts.priorFull ?? 0;
  const summaryBase = opts.summaryBase === null ? undefined : (opts.summaryBase ?? base);
  const s = readBranchRoundSummary(cwd, env, { ...opts, base: summaryBase });
  if (!s) return { summary: s, priorRounds: prR, priorFull: prF };
  const fixRecords = s.records.filter(r => !r.read_only && isAuthoritativeForChannel(r, env));
  const roStep9 = s.records.filter(r => isCompletedLocalReadOnlyStep9(r, env));
  const ledger = liveBranchRoundLedger(cwd, env, s.file, s.branch, s.slug);
  const hasStaleExtCandidate = (ledger.external_prior_rounds ?? 0) > 0;
  const { run: openRun, startMs: openStartMs } = openRunMeta(cwd, env);
  const rawPassed = opts.last === 'full' ? Math.max(0, Math.floor(opts.pass ?? 0)) : 0;
  const localFullForOpenRun = openRun
    ? fixRecords.filter(r => r.round_kind === 'full' && isFixInOpenRun(r, openRun, openStartMs)).length
    : 0;
  const passedInRun = openRun ? Math.min(rawPassed, localFullForOpenRun) : 0;
  // Single pass-scoped hosted PR sweep (--state all), ALWAYS outside withGateLock
  const authStops = ledger.stops.filter(st => isAuthoritativeForChannel(st, env));
  const found = discoverOpenPrHistory(cwd, base, env, { activeRun: openRun, passedInRun, localRecords: [...fixRecords, ...roStep9], localStops: authStops });
  if (!found) return { summary: s, priorRounds: prR, priorFull: prF };
  if (found.hostedError) {
    return {
      summary: s,
      priorRounds: prR,
      priorFull: prF,
      hosted: { prNumber: found.prNumber, hasStopLock: false, hostedError: found.hostedError, queried: true },
    };
  }
  const hosted: HostedPrSnapshot = {
    prNumber: found.prNumber,
    prBody: found.prBody,
    hasStopLock: found.hasStopLock,
    hasHardStopLock: found.hasHardStopLock,
    ...(found.holds?.length ? { holds: found.holds } : {}),
    authoritative: found.authoritative,
    queried: true,
  };
  const prevExtR = ledger.external_prior_rounds ?? 0;
  const prevExtF = ledger.external_prior_full ?? 0;
  const canAuthoritativelyReconcile = Boolean(
    found.authoritative
    && found.selfStubDeducted
    && prR === 0
    && prF === 0
    && hasStaleExtCandidate
    && found.unmatchedRounds < prevExtR,
  );
  const reconciledF = Math.max(0, found.unmatchedFull, prevExtF - 1);
  const reconciledR = Math.max(0, found.unmatchedRounds, prevExtR - 1, reconciledF);
  // Never feed total found.priorRounds (which includes locally matched rounds) back into absorbExternalPrior
  const effPriorR = Math.max(prR, found.unmatchedRounds);
  const effPriorF = Math.max(prF, found.unmatchedFull);
  const bodyStops = found.authoritative && found.prBody && !found.hasStopLock && !found.hasHardStopLock
    ? receiptRuns(found.prBody).filter(r => isAuthoritativeForChannel(r, env) && r.mark === 'stop') : [];
  const countStopsOnly = bodyStops.length > 0 && bodyStops.every(isStaleCapOnlyStop);
  const clearLegacyStopLock = ledger.external_prior_stop_locked === true && (countStopsOnly
    || (ledger.external_prior_hard_stop_locked !== true
      && bodyStops.some(r => isLegacyReasonlessCapStopReconciled(r, authStops, fixRecords) || isTransientOrReversibleStop(r) || isAttemptScopedStopReason(r.reason))));
  const persisted = (canAuthoritativelyReconcile || clearLegacyStopLock)
    ? setReconciledExternalPrior(cwd, env, { unmatchedRounds: canAuthoritativelyReconcile ? reconciledR : Math.max(prevExtR, found.unmatchedRounds), unmatchedFull: canAuthoritativelyReconcile ? reconciledF : Math.max(prevExtF, found.unmatchedFull), hasStopLock: found.hasStopLock, holds: found.holds, hasHardStopLock: found.hasHardStopLock, authoritativeHardStopCheck: found.authoritative, clearLegacyStopLock, countStopsOnly, branch: opts.branch })
    : recordExternalPrHistory(cwd, env, {
        priorRounds: effPriorR, priorFull: effPriorF,
        unmatchedRounds: found.unmatchedRounds, unmatchedFull: found.unmatchedFull,
        hasStopLock: found.hasStopLock, holds: found.holds, hasHardStopLock: found.hasHardStopLock,
        authoritativeHardStopCheck: found.authoritative,
        pass: opts.pass, last: opts.last, branch: opts.branch,
      });
  const nextR = fixRecords.length > 0 ? Math.max(prR, found.unmatchedRounds) : Math.max(prR, found.priorRounds);
  const nextF = fixRecords.length > 0 ? Math.max(prF, found.unmatchedFull) : Math.max(prF, found.priorFull);
  const summary = readBranchRoundSummary(cwd, env, {
    ...opts, base: summaryBase,
    ...(!persisted.ok || isLabSession(env)
      ? {
          prBody: found.prBody,
          priorRounds: prR,
          priorFull: prF,
          unmatchedRounds: found.unmatchedRounds,
          unmatchedFull: found.unmatchedFull,
          ...(found.hasStopLock ? { externalStopLocked: true } : {}),
          ...(found.hasHardStopLock ? { externalHardStopLocked: true } : {}),
        }
      : {}),
  });
  return { summary, priorRounds: nextR, priorFull: nextF, hosted, ...(persisted.ok ? {} : { persistError: persisted.error }) };
}

export function recordCapRefusal(cwd: string, env: Env = process.env, opts: { run?: string; reason?: string; reversibleOptOut?: boolean; transientRefusal?: boolean; softStopOnly?: boolean; branch?: string; base?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; lockOpts?: LedgerLockOptions } = {}): BranchRoundSummary | null {
  try {
    const held = withGateLock(cwd, () => withBranchLedgerLock(cwd, env, opts.branch, () => {
      const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch, base: opts.base, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last });
      if (!summary) return null;
      const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
      const extDirty = absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last }, env);
      const reversibleOptOut = opts.reversibleOptOut !== undefined ? opts.reversibleOptOut === true : isExplicitReversibleOptOut(env, opts.reason);
      if (appendCapRefusalStop(ledger, summary, opts.run ?? activeRunId(cwd, env), opts.reason, reversibleOptOut, opts.softStopOnly === true, opts.transientRefusal === true, env) || extDirty) {
        writeBranchRoundLedger(summary.file, ledger, env);
      }
      return summary;
    }, opts.lockOpts));
    return held && 'code' in held ? null : held;
  } catch {
    return null;
  }
}

export function recordDispatchedRound(
  cwd: string,
  env: Env,
  opts: { out: string; passId: string; ledger: string; merged: string; base: string; mergeBase?: string; baseSha?: string; run?: string; voicesOnly?: boolean; auditOnly?: boolean; postReview?: boolean; nextStep?: string; readOnly?: boolean; blockingOpen?: boolean; branch?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; hosted?: HostedPrSnapshot; prBody?: string; lockOpts?: LedgerLockOptions; claimedTaskId?: string },
): { ok: true; gate: DispatchGateResult; round?: BranchReviewRound } | { ok: false; gate: DispatchGateResult } {
  let caughtError: string | null = null;
  let held:
    | { ok: true; gate: DispatchGateResult; round?: BranchReviewRound }
    | { ok: false; gate: DispatchGateResult }
    | { code: string; message: string }
    | null = null;
  try {
    held = withGateLock(cwd, () => withBranchLedgerLock(cwd, env, opts.branch, () => withContinuityProjectLock(cwd, env, () => {
    const gate = evaluateDispatchGate(cwd, env, {
      kind: 'pass', out: opts.out, passId: opts.passId,
      voicesOnly: opts.voicesOnly, auditOnly: opts.auditOnly, postReview: opts.postReview, nextStep: opts.nextStep, readOnly: opts.readOnly, blockingOpen: opts.blockingOpen, branch: opts.branch, base: opts.base,
      priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last,
      hosted: opts.hosted, prBody: opts.prBody, claimedTaskId: opts.claimedTaskId,
    });
    if (!gate) return null;
    const summary = gate.summary;
    const rev = summary.revision;
    const ledger = readBranchRoundLedger(summary.file, rev.branch, rev.slug);
    const run = opts.run ?? activeRunId(cwd, env);

    if (!gate.allowed) {
      let extDirty = absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last }, env);
      if (saveHolds(ledger, opts.hosted?.holds)) extDirty = true;
      const hadExternalStopLock = ledger.external_prior_stop_locked === true;
      if (opts.hosted?.hasStopLock === true && !ledger.external_prior_stop_locked) { ledger.external_prior_stop_locked = true; extDirty = true; }
      if (opts.hosted?.hasHardStopLock === true && ledger.external_prior_hard_stop_locked !== true) { ledger.external_prior_hard_stop_locked = true; extDirty = true; }
      else if (opts.hosted?.authoritative === true && opts.hosted?.hasHardStopLock === false && !hadExternalStopLock && ledger.external_prior_hard_stop_locked === undefined) { ledger.external_prior_hard_stop_locked = false; extDirty = true; }
      const skipPoisonOnValidHead = gate.liveShipHoldRefusal === true
        || (summary.evidence.valid
          && summary.evidence.head === rev.head
          && summary.evidence.tree === rev.tree
          && summary.unresolved_blockers.length === 0
          && !rev.dirty);
      const reversibleOptOut = gate.reversibleOptOut === true;
      const skipClearableContinuityHold = gate.transientRefusal === true && /^TASK_CONTINUITY_HOLD\b/i.test(gate.reason ?? '');
      if ((!skipPoisonOnValidHead && !skipClearableContinuityHold && appendCapRefusalStop(ledger, summary, run, gate.reason, reversibleOptOut, gate.softStopOnly === true, gate.transientRefusal === true, env)) || extDirty) {
        writeBranchRoundLedger(summary.file, ledger, env);
      }
      return { ok: false as const, gate };
    }
    if (gate.mode === 'non-round') {
      if (opts.voicesOnly) {
        ledger.voice_slots ??= [];
        const outCanon = canonicalPath(opts.out);
        const inLabSlot = isLabSession(env);
        const existingSlot = ledger.voice_slots.find(v => isLabOriginatedRecord(v) === inLabSlot && v.head === rev.head && v.tree === rev.tree);
        if (!existingSlot) {
          ledger.voice_slots.push({ head: rev.head, tree: rev.tree, out: outCanon, pass_id: opts.passId, started_at: new Date().toISOString(), ...stampToolProvenance(env) });
          writeBranchRoundLedger(summary.file, ledger, env);
        } else if (!fs.existsSync(path.join(existingSlot.out, 'pass-manifest.json'))) {
          existingSlot.out = outCanon; existingSlot.pass_id = opts.passId; existingSlot.started_at = new Date().toISOString();
          writeBranchRoundLedger(summary.file, ledger, env);
        }
      }
      return { ok: true as const, gate };
    }
    if (gate.mode === 'resume') return { ok: true as const, gate };
    absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last }, env);

    const outCanon = canonicalPath(opts.out);
    const ledgerCanon = canonicalPath(opts.ledger);
    const mergedCanon = canonicalPath(opts.merged);
    const maxStopMs = ledger.stops.filter(s => isAuthoritativeForChannel(s, env)).reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0);
    const now = new Date(Math.max(Date.now(), maxStopMs + 1)).toISOString();
    const evidence = [path.join(outCanon, 'pass-manifest.json'), ledgerCanon, mergedCanon];

    if (gate.mode === 'retry-incomplete' && gate.supersedes) {
      const inLabRetry = isLabSession(env);
      const existing = ledger.rounds.find(r => isLabOriginatedRecord(r) === inLabRetry && r.id === gate.supersedes);
      if (existing) {
        existing.superseded_attempts ??= [];
        existing.superseded_attempts.push({ pass_id: existing.pass_id, out: existing.out, ...(existing.ledger ? { ledger: existing.ledger } : {}), started_at: existing.started_at, at: now, reason: 'incomplete_retry' });
        existing.round_kind = opts.nextStep === 'scoped' ? 'scoped' : 'full';
        existing.pass_id = opts.passId; existing.out = outCanon; existing.ledger = ledgerCanon;
        existing.merged = mergedCanon; existing.run = run ?? existing.run;
        const retryMb = (opts.mergeBase && SHA40.test(opts.mergeBase) ? opts.mergeBase.toLowerCase() : null) ?? (opts.base ? git(cwd, ['merge-base', opts.base, rev.head])?.toLowerCase() : null);
        if (retryMb && SHA40.test(retryMb)) existing.merge_base = retryMb;
        if (opts.baseSha && SHA40.test(opts.baseSha)) existing.base_sha = opts.baseSha.toLowerCase();
        existing.started_at = now; existing.status = 'in_progress';
        for (const k of PROVENANCE_SPOOF_KEYS) delete (existing as unknown as Record<string, unknown>)[k];
        Object.assign(existing, stampToolProvenance(env));
        if (gate.convergenceRound) {
          existing.convergence_mode = true;
          existing.convergence_round = gate.convergenceRound;
          if (gate.convergenceApprovalId) existing.convergence_r4_approval = gate.convergenceApprovalId;
        }
        for (const p of evidence) if (!existing.evidence_paths.includes(p)) existing.evidence_paths.push(p);
        writeBranchRoundLedger(summary.file, ledger, env);
        return { ok: true as const, gate, round: existing };
      }
    }

    const readOnlyAuth = gate.mode === 'read-only-verify' ? readAuthorizedReadOnlyReview(cwd, env, rev.branch, rev.head) : null;
    const idPrefix = isLabSession(env) ? 'lab:dispatch' : 'dispatch';
    const round: BranchReviewRound = {
      id: `${idPrefix}:${rev.head.slice(0, 12)}:${rev.tree.slice(0, 12)}:${ledger.rounds.length + 1}:${randomUUID().slice(0, 8)}`,
      round_kind: opts.nextStep === 'scoped' ? 'scoped' : 'full', source: 'dispatch', ...(opts.voicesOnly ? { voices_only: true as const } : {}),
      ...(gate.mode === 'read-only-verify' ? { read_only: true as const, ...(readOnlyAuth ? { read_only_approval: readOnlyAuth.id } : {}) } : {}),
      ...(gate.mode === 'convergence-continue' && gate.convergenceRound ? { convergence_mode: true as const, convergence_round: gate.convergenceRound, ...(gate.convergenceApprovalId ? { convergence_r4_approval: gate.convergenceApprovalId } : {}) } : {}),
      ...(run ? { run } : {}), pass_id: opts.passId, out: outCanon, ledger: ledgerCanon, merged: mergedCanon,
      head: rev.head, tree: rev.tree, wtree: rev.wtree, base: opts.base,
      ...(() => {
        const mb = (opts.mergeBase && SHA40.test(opts.mergeBase) ? opts.mergeBase.toLowerCase() : null) ?? (opts.base ? git(cwd, ['merge-base', opts.base, rev.head])?.toLowerCase() : null);
        return mb && SHA40.test(mb) ? { merge_base: mb } : {};
      })(),
      ...(opts.baseSha && SHA40.test(opts.baseSha) ? { base_sha: opts.baseSha.toLowerCase() } : {}),
      started_at: now, status: 'in_progress', blocking_open: [], evidence_paths: evidence,
      ...stampToolProvenance(env),
    };
    ledger.rounds.push(round);
    writeBranchRoundLedger(summary.file, ledger, env);
    return { ok: true as const, gate, round };
  }, opts.lockOpts), opts.lockOpts));
  } catch (e: unknown) {
    caughtError = (e as Error)?.message ?? String(e);
  }

  if (!held || 'code' in held) {
    const reason = caughtError ?? (held && 'code' in held ? held.message : 'cannot lock branch review round ledger');
    const fallback = readBranchRoundSummary(cwd, env, { branch: opts.branch });
    if (!fallback) throw new Error(reason);
    return { ok: false, gate: { allowed: false, mode: 'blocked', summary: fallback, reason, lines: formatCapEscalation(fallback, reason, env) } };
  }
  return held;
}

export function recordBranchStop(
  cwd: string, env: Env,
  opts: { run: string; head: string; tree: string; passes: number; unresolvedBlockers: string[]; evidencePaths?: string[]; reason?: string; reversibleOptOut?: boolean; transientRefusal?: boolean; explicitHumanStop?: boolean; branch?: string; at?: string },
): { ok: true; summary: BranchRoundSummary } | { ok: false; error: string } {
  try {
    const held = withGateLock(cwd, () => withBranchLedgerLock(cwd, env, opts.branch, () => {
      const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!summary) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
      const now = new Date().toISOString(), head = opts.head.toLowerCase(), tree = opts.tree.toLowerCase();
      const paths = [...new Set([...summary.preserved_evidence, ...(opts.evidencePaths ?? [])])].sort();
      const totalRounds = Math.max(summary.rounds, opts.passes);
      const prov = stampToolProvenance(env);
      const stopIdPrefix = isLabSession(env) ? 'lab:stop' : 'stop';
      if (opts.unresolvedBlockers.length) for (let n = summary.rounds + 1; n <= totalRounds; n++) {
        ledger.rounds.push({ id: `${stopIdPrefix}:${opts.run}:${head.slice(0, 12)}:${n}`, round_kind: 'full', source: 'stop', run: opts.run, head, tree, started_at: now, completed_at: now, status: 'stopped', blocking_open: [...opts.unresolvedBlockers], evidence_paths: paths, ...prov });
      }
      ledger.stops.push({ at: opts.at ?? now, run: opts.run, head, tree, rounds: totalRounds, cap: BRANCH_ROUND_CAP, reason: opts.reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...new Set(opts.unresolvedBlockers)], evidence_paths: paths, source: 'stop', ...(opts.reversibleOptOut ? { reversible_opt_out: true as const } : {}), ...(opts.transientRefusal ? { transient_refusal: true as const } : {}), ...(opts.explicitHumanStop ? { explicit_human_stop: true as const } : {}), ...prov });
      writeBranchRoundLedger(summary.file, ledger, env);
      return { ok: true as const, summary: readBranchRoundSummary(cwd, env, { branch: opts.branch }) ?? summary };
    }));
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

/** The blocking findings earlier reviews of this branch left open that nothing has closed at `head`; the briefs, gstack-review-plan and every ship check read this one answer. */
export const unprovenFindingsAt = (...args: Parameters<typeof closureAt>): UnprovenFinding[] => closureAt(...args).open;

/** The ids of the findings a later reviewer's own answer closed at `head`. */
export const answeredFindingsAt = (...args: Parameters<typeof closureAt>): ReadonlySet<string> => closureAt(...args).answered;

function closureAt(
  cwd: string, env: Env, summary: BranchRoundSummary,
  opts: { head: string; tree?: string; base?: string; exceptOut?: string; claimed?: ReadonlyArray<Record<string, any>>; onTested?: FindingClosureInput['onTested'] },
): FindingClosure {
  const head = opts.head.toLowerCase(), base = resolveBaseBranch(cwd, opts.base);
  const tree = (opts.tree || (git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]) ?? '')).toLowerCase();
  const lineage = [...(summary.carried_lineage_logs ?? []).filter(l => l.branch !== summary.branch).map(l => ({ branch: l.branch, file: l.review_log_path })), { branch: summary.branch, file: summary.review_log }];
  const readable = lineage.map(l => l.branch).filter(b => hasApprovalsSource(resolveStateRoot(env), summary.slug, b, env));
  let ruled: readonly RuledNote[] | undefined, gated: readonly GateDisposition[] | undefined;
  const getRuled = () => (ruled ??= readable.flatMap(b => readRuledNotes(cwd, env, b)));
  const getGated = () => (gated ??= readable.flatMap(b => readGateDispositions(cwd, env, b)));
  const { open, answered, tested } = findingClosureAt(cwd, env, {
    reviewLogs: lineage.map(l => ({ file: l.file, branchId: createHash('sha256').update(l.branch).digest('hex'), carried: l.branch !== summary.branch })), stateRoot: resolveStateRoot(env),
    ...(opts.claimed ? { claimed: opts.claimed } : {}), onTested: opts.onTested, branch: summary.branch, head, tree, base, baseRef: git(cwd, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`]) ? `origin/${base}` : base,
    unlogged: [...unloggedPassFindings(unloggedPassesFor(summary, opts.exceptOut), env).rows, ...rowsFromOtherMachines(summary.shown_findings ?? [], lineage.map(l => l.file))],
    isRuled: (finding, gate) => {
      const gateIds = gate ? new Set([finding]) : undefined;
      return isFindingClosed(cwd, head, finding, getRuled(), getGated(), gateIds);
    },
  });
  return { tested, open: open.map(f => { const lapsed = lapsedRuling(cwd, getRuled(), head, [f.finding, ...(f.also ?? [])]); return lapsed ? { ...f, lapsed } : f; }), answered };
}

export function unprovenFindingsReason(findings: readonly UnprovenFinding[], head: string): string {
  const gated = findings.filter(f => f.gate).map(f => f.finding), rest = findings.filter(f => !f.gate).map(f => f.finding);
  return `earlier reviews left ${findings.length} blocking finding${findings.length === 1 ? '' : 's'} open that nothing has closed at ${head.slice(0, 12)}: ${findings.map(f => f.finding).join(', ')}. A clean review, a note, a lower severity or a changed line closes none${rest.length ? `: record a test that fails on the code it was raised on and passes here (${rest.slice(0, 3).map(f => `gstack-review-log --fixed '${f}' --test <test file>`).join('; ')}), or have its owner accept the risk (gstack-approvals rule)` : ''}${gated.length ? `; only its owner's gstack-approvals gate closes a gate finding (${gated.join(', ')})` : ''}${findings.map(f => f.lapsed ? `; ${f.lapsed}` : '').join('')} (docs/review-policy.md#what-closes-a-finding)`;
}

/** Why gstack-review-log refuses these findings' verified_closed: no saved reviewer reply answers them for HEAD's code. Undefined when every one has an answer. */
export function unprovenClaims(cwd: string, env: Env, findings: unknown): string | undefined {
  const closes = (Array.isArray(findings) ? findings : []).filter(f => f && typeof f === 'object' && String(f.status ?? '').trim().toLowerCase() === 'verified_closed' && !hasGateTag(f));
  const head = closes.length ? git(cwd, ['rev-parse', 'HEAD']) : null;
  const summary = head && readBranchRoundSummary(cwd, env, { head });
  if (!head || !summary) return;
  const rows = readBranchShipRows(cwd, env, resolveStateRoot(env), { file: summary.review_log, branchId: createHash('sha256').update(summary.branch).digest('hex') });
  const claimed = closes.map(f => ({ ...f, fingerprint: loggedAs(cwd, f, rows, head) }));
  const ids = new Set(claimed.map(findingKey));
  const left = unprovenFindingsAt(cwd, env, summary, { head, claimed }).filter(f => !f.gate && ids.has(f.finding)).map(f => f.finding);
  return left.length ? `nothing on record closes ${left.join(', ')} at ${head.slice(0, 12)}, and the row's own word does not; run gstack-review-log --fixed <finding id> --test <test file>, which records the close by itself (--not-a-bug when the test shows it never happens), or log the finding as it stands. A reviewer's word counts only when no test can show the fix and its saved reply says why` : undefined;
}

type ReviewRecord = { id: string; row: Record<string, any> };

/** Every review in the branch's log, carried branches included. The id is a digest of the logged line, so a copied log gives the same ids. */
function reviewRecords(summary: BranchRoundSummary | null): ReviewRecord[] {
  const files = summary ? [...(summary.carried_lineage_logs ?? []).map(l => l.review_log_path), summary.review_log] : [];
  return [...new Set(files)].flatMap(file => {
    let log = '';
    try { log = fs.readFileSync(file, 'utf8'); } catch { return []; }
    return log.split('\n').flatMap(line => {
      try {
        const row = JSON.parse(line);
        return REVIEW_RECORD_SKILLS.has(row.skill) ? [{ id: createHash('sha256').update(line.trim()).digest('hex').slice(0, 16), row }] : [];
      } catch { return []; }
    });
  });
}
export const reviewRecordIds = (summary: BranchRoundSummary | null): string[] => [...new Set(reviewRecords(summary).map(r => r.id))];

/** A logged review that read the change to the end, at code gstack knows, and that this session may rely on, whatever it found. */
const isFinishedReview = ({ row }: ReviewRecord, env: Env): boolean =>
  ['review', 'codex-review', 'adversarial-review'].includes(row.skill) && isAuthoritativeForChannel(row, env)
  && row.completed === true && /^(?:clean|passed|issues_found|issues_open)?$/i.test(String(row.status ?? '').trim()) && !isUnboundRow(row);

const claimedReviews = (receipt: { review_loop?: ShipReceipt['review_loop'] }): number => Math.max(receipt.review_loop?.passes ?? 0, receipt.review_loop?.rounds ?? 0);
const passes = (n: number) => `${n} review pass${n === 1 ? '' : 'es'}`;
const unknownFinding = 'so a finding they left open cannot be ruled out';

/** The reviews a receipt lists that this machine has no record of. */
function unheldReviews(summary: BranchRoundSummary | null, receipt: ShipReceipt): string | undefined {
  const here = new Set(reviewRecordIds(summary)), listed = receipt.reviews ?? [], missing = listed.filter(id => !here.has(id));
  return missing.length ? `the review records for this pull request are not all on this machine (${missing.length} of the ${listed.length} its receipt lists are missing), ${unknownFinding}` : undefined;
}

/** What shows that a review of this change began, finished or not: a logged review, a dispatched run, a stop, or a receipt in `bodies` that lists or counts one. */
function reviewStarted(summary: BranchRoundSummary | null, env: Env, bodies: readonly string[]): string | undefined {
  const logged = reviewRecordIds(summary).length;
  if (logged) return `this branch's review log holds ${logged}`;
  if (summary) {
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    const run = [...summary.records, ...(ledger.voice_slots ?? [])].find(r => isAuthoritativeForChannel(r, env));
    if (run) return `one started at ${run.head.slice(0, 12)}${'out' in run && run.out ? ` (${run.out})` : ''}`;
    if (summary.stops.length || summary.unconsumed_starts.length) return 'one started and did not finish';
  }
  for (const body of bodies) {
    const receipt = extractReceipt(body).receipt;
    const shown = [...receiptRuns(body), ...(receipt ? [receipt] : [])].find(r => claimedReviews(r) || r.review_loop?.fix_checks || ('reviews' in r && (r.reviews as string[] | undefined)?.length));
    if (shown) return `the pull request records one at ${String(shown.head).slice(0, 12)}`;
  }
}

/**
 * Why a receipt does not account for the reviews of its change: it lists none, lists some this machine has no record of, or says none
 * ran where one was needed or began. An empty review log is never read as a review that found nothing.
 */
export function reviewRecordsProblem(cwd: string, env: Env, summary: BranchRoundSummary | null, receipt: ShipReceipt, bodies: readonly string[]): { reason: string; fix: string } | undefined {
  const again = 'run /gstack-ship again on the machine where the reviews ran, or review the change again on this one';
  if (isNotReviewed(receipt)) {
    const began = reviewStarted(summary, env, bodies);
    return began ? { reason: `the receipt says ${NOT_REVIEWED}, but a review of it is on record: ${began}`, fix: 'finish that review where it started, then run gstack-ship-receipt write without --not-reviewed' } : undefined;
  }
  if (!receipt.reviews) return { reason: `this receipt was written by an earlier gstack and does not say which reviews ran, ${unknownFinding}`, fix: again };
  const unheld = unheldReviews(summary, receipt), claimed = claimedReviews(receipt);
  if (unheld) return { reason: unheld, fix: again };
  const listed = new Set(receipt.reviews);
  if (reviewRecords(summary).some(r => listed.has(r.id) && isFinishedReview(r, env))) return;
  if (claimed && !listed.size) return { reason: `this receipt says ${passes(claimed)} ran and lists no record of one, ${unknownFinding}`, fix: again };
  const base = `origin/${receipt.base.replace(/^origin\//, '')}`;
  if (receipt.review_depth?.depth === 'platform' || isAncestor(cwd, receipt.head, git(cwd, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) ?? '')) return;
  let exempt = false;
  try { exempt = needsNoReader(cwd, receipt.base, receipt.head, receipt); } catch { /* an unreadable diff counts as needing a review */ }
  if (exempt) return;
  return listed.size ? { reason: 'every review on record for this change is unfinished, or is one this session cannot rely on', fix: 'run /gstack-ship and let a review finish, then run it to write the receipt' } : {
    reason: 'no review of this change is on record, and it is not one that needs none, such as a docs-only change',
    fix: 'run /gstack-ship on the machine where its reviews ran; or, when undoing the change would put everything back, run gstack-ship-receipt write with --not-reviewed "<how to undo it>"',
  };
}

/**
 * Why `write` cannot replace a receipt the pull request already carries: that one shows reviews this machine does not hold. One complete
 * clean review of the exact commit here answers it, so a change is not stuck when the machine that reviewed it is gone.
 */
export function earlierReceiptReviewsMissing(summary: BranchRoundSummary | null, body: string, head: string, env: Env): string | undefined {
  const earlier = extractReceipt(body).receipt, at = head.toLowerCase();
  if (!earlier || isNotReviewed(earlier)) return;
  if (summary?.evidence.valid && summary.evidence.head.toLowerCase() === at
    && summary.records.some(r => r.head.toLowerCase() === at && r.status === 'clean' && isFullSupersedingRound(r) && isAuthoritativeForChannel(r, env))) return;
  if (earlier.reviews) return unheldReviews(summary, earlier);
  const claimed = claimedReviews(earlier), here = reviewRecordIds(summary).length;
  return claimed <= here ? undefined : `the pull request's receipt counts ${passes(claimed)} and this machine has ${here} on record, so a finding the others left open cannot be ruled out`;
}

/**
 * The blocking findings still open on the branch, less those `cleared` holds: what gstack-ship-receipt write refuses on, and so what
 * keeps a receipt written by an earlier version from passing verify, ready or land.
 */
export function openFindingsOf(summary: BranchRoundSummary | null, cleared: ReadonlySet<string>): { blockers: string[]; detail: string } | undefined {
  const open = new Set([...(summary?.unresolved_blockers ?? []), ...(summary?.unanswered_findings ?? [])]);
  if (summary?.unlocated_blocking || open.delete('?::')) return { blockers: [], detail: 'unlocated or unreadable blocking review findings remain open on this branch' };
  const blockers = [...open].filter(id => !cleared.has(id)).sort();
  return blockers.length ? { blockers, detail: blockers.join(', ') } : undefined;
}

/**
 * The findings `write` recorded as closed by a fix commit and a later review. The receipt is only a claim, so each one has to close
 * again here, by `write`'s own rules and this machine's log. A finding logged since under the same id or place keeps it open.
 */
function clearedInReceipt(cwd: string, env: Env, summary: BranchRoundSummary | null, receipt: ShipReceipt | undefined): Set<string> {
  const cleared = new Set<string>(), claims = [...(receipt?.cleared_by_trailer ?? []), ...(receipt?.cleared_by_review ?? [])];
  if (!claims.length) return cleared;
  const rows = reviewRecords(summary).filter(r => isAuthoritativeForChannel(r.row, env)).map(r => resolveRowFindingsIfDerived(r.row, { stateRoot: resolveStateRoot(env), cwd }).row);
  const at = { head: receipt!.carry?.from ?? receipt!.head, baseRef: `origin/${receipt!.base.replace(/^origin\//, '')}`, rows };
  for (const { id } of claims) {
    const places = [...new Set(rows.flatMap(r => (Array.isArray(r.findings) ? r.findings : []).filter(f => f && (f.ledger_id === id || f.fingerprint === id) && typeof f.fingerprint === 'string').map(f => f.fingerprint as string)))];
    const closed = places.filter(fingerprint => { const open = [{ id, fingerprint }]; return clearByTrailer(cwd, { ...at, open }).length || clearByReview(cwd, { ...at, open }).length; });
    for (const place of closed) cleared.add(place);
    if (places.length && closed.length === places.length) cleared.add(id);
  }
  return cleared;
}

/** What this machine holds of every review of the branch, for reading which of them never ended. */
function reviewHistory(cwd: string, env: Env, summary: BranchRoundSummary, head: string, base?: string): ReviewHistory {
  const stateRoot = resolveStateRoot(env), branches = [summary.branch, ...(summary.carried_lineage_logs ?? []).map(l => l.branch)];
  const baseTip = base ? git(cwd, ['rev-parse', '--verify', '--quiet', `origin/${base.replace(/^origin\//, '')}^{commit}`]) ?? '' : '';
  let rulings: ReadonlySet<string> | undefined;
  const passes = [...new Set(branches)].flatMap(branch => {
    const ledger = readBranchRoundLedger(branch === summary.branch ? summary.file : path.join(path.dirname(summary.file), `${branchKey(branch)}.json`), branch, summary.slug);
    const step9 = ledger.rounds.filter(r => r.source === 'dispatch' && isAuthoritativeForChannel(r, env))
      .map((r): DispatchedPass => ({ out: r.out, ledger: r.ledger, voices: r.voices_only === true, head: r.head, tree: r.tree, started_at: r.started_at }));
    return [...step9, ...(ledger.voice_slots ?? []).filter(v => isAuthoritativeForChannel(v, env)).map((v): DispatchedPass => ({ out: v.out, voices: true, head: v.head, tree: v.tree, started_at: v.started_at }))];
  });
  return { stateRoot, slug: summary.slug, branches, passes, logs: [...(summary.carried_lineage_logs ?? []).map(l => l.review_log_path), summary.review_log],
    holds: sha => isAncestor(cwd, sha, head) && !isAncestor(cwd, sha, baseTip),
    shipping: head, ruled: id => (rulings ??= lostReviewRulings(cwd, env, summary.branch)).has(id) };
}

/** `gstack-review-log --cancel`: end a review of the checked-out branch that will not finish, with the reason on record. */
export function cancelUnfinishedReview(cwd: string, env: Env, opts: { id: string; reason: string }): { ok: true; line: string } | { ok: false; error: string } {
  const repo = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!repo) return { ok: false, error: 'CANCEL_REFUSED: not inside a git repository' };
  try {
    const held = withGateLock(repo, () => {
      const summary = readBranchRoundSummary(repo, env);
      if (!summary) return { ok: false as const, error: 'CANCEL_REFUSED: cannot read this branch\'s reviews' };
      return cancelReview(reviewHistory(repo, env, summary, summary.revision.head), { log: summary.review_log, head: summary.revision.head }, opts, env);
    });
    return 'code' in held ? { ok: false, error: `CANCEL_REFUSED: ${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: `CANCEL_REFUSED: ${(e as Error)?.message ?? String(e)}` }; }
}

export type CapStopCheck =
  | { blocked: false }
  | { blocked: true; reason: string; /** What answers it, when that is not a hold or a stop. */ fix?: string; blockers: string[]; head: string; tree: string; evidence_paths: string[] };

function capStopAt(
  cwd: string,
  env: Env,
  opts: { branch?: string; requireBranch?: boolean; requireResolvedBranch?: boolean; head: string; tree?: string; body?: string; base?: string; reviewTargeted?: ReviewTargeted; targetedReadHead?: string; productPatchId?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[]; /** The findings `write` is closing, before the body carries its receipt. */ cleared?: ReadonlySet<string>; summary: BranchRoundSummary | null },
): CapStopCheck {
  const head = opts.head.toLowerCase();
  const tree = opts.tree ?? '';
  const summary = opts.summary;
  const effectiveBranch = summary?.branch ?? opts.branch;
  const holdBranch = (opts.requireBranch || opts.requireResolvedBranch) ? opts.branch : effectiveBranch;
  const rejectedHolds = (!opts.requireBranch && !opts.requireResolvedBranch && summary && summary.rejected_ship_holds.length > 0)
    ? summary.rejected_ship_holds
    : readActiveRejectedShipHolds(cwd, env, holdBranch, { requireBranch: opts.requireBranch, requireResolvedBranch: opts.requireResolvedBranch });
  if (rejectedHolds.length > 0) {
    return {
      blocked: true,
      reason: formatRejectedShipHoldsReason(rejectedHolds, holdBranch ?? effectiveBranch),
      blockers: [],
      head,
      tree,
      evidence_paths: summary?.preserved_evidence ?? [],
    };
  }
  const canReadApprovals = summary
    ? hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env)
    : hasApprovalsSource(resolveStateRoot(env), resolveSlug(cwd, env), resolveBranchName(cwd, opts.branch), env);
  let ruledCache: readonly RuledNote[] | null = null;
  let gatedCache: readonly GateDisposition[] | null = null;
  const getRuled = () => (ruledCache ??= canReadApprovals ? readRuledNotes(cwd, env, effectiveBranch) : []);
  const getGated = () => (gatedCache ??= canReadApprovals ? readGateDispositions(cwd, env, effectiveBranch) : []);

  const liveSlug = summary?.slug ?? resolveSlug(cwd, env);
  const liveBranch = summary?.branch ?? effectiveBranch;
  const rollbackBranches = [
    ...(liveBranch ? [liveBranch] : []),
    ...((summary?.carried_lineage_logs ?? []).map(l => l.branch).filter(b => b && b !== liveBranch)),
  ];
  for (const rbBranch of rollbackBranches) {
    const livePersisted = isPersistedRollbackActive(env, liveSlug, rbBranch);
    if (livePersisted.active) {
      return {
        blocked: true,
        reason: `persisted convergence state lock on ${rbBranch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${livePersisted.reason ?? 'persisted_rollback_active'})`,
        blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
      };
    }
    if (livePersisted.state) {
      const vState = validatePersistedConvergenceState(livePersisted.state, Date.now());
      if (!vState.ok || vState.data.priorStopLocked) {
        return {
          blocked: true,
          reason: !vState.ok
            ? `persisted convergence state lock on ${rbBranch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${vState.reason})`
            : `permanent persisted convergence stop lock on ${rbBranch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)`,
          blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
        };
      }
    }
  }

  if (summary) {
    if (summary.task_continuity?.active_holds.blocking_ship) {
      const holdKind = summary.task_continuity.active_holds.stop_owner_hold ? 'stop_owner_hold' : summary.task_continuity.active_holds.ship_hold ? 'ship_hold' : 'continuity_hold';
      return {
        blocked: true,
        reason: `TASK_CONTINUITY_HOLD (${holdKind}): ${summary.task_continuity.reason}`,
        blockers: summary.unresolved_blockers, head, tree, evidence_paths: summary.preserved_evidence,
      };
    }
    if (summary.external_prior_hard_stop_locked === true) {
      return {
        blocked: true,
        reason: `permanent external PR stop lock on ${summary.branch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (prior PR hard stop; stop_retroactive_unlock_forbidden)`,
        blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
      };
    }
    const stopRev = { head, tree: tree || (head === summary.revision.head ? summary.revision.tree : '') };
    const released = openFindingStopRelease(cwd, env, summary, stopRev);
    const permanentStop = summary.stops
      .filter(s => isAuthoritativeForChannel(s, env) && isHardPermanentStopLock(s) && !isSupersededCapRefusal(s, stopRev, summary, env) && !released(s))
      .at(-1);
    const sameRevStops = summary.stops
      .filter(s => isAuthoritativeForChannel(s, env) && (s.head === head || (tree && s.tree === tree))
        && (isStaleCapOnlyStop(s) ? s.unresolved_blockers.some(b => b && b !== '?::') : !isSupersededCapRefusal(s, stopRev, summary, env)));
    const preservedStop = !permanentStop
      ? sameRevStops.filter(s => isPreservedMachineLocalStopReason(s.reason)).at(-1)
      : undefined;
    if (preservedStop) {
      return {
        blocked: true,
        reason: `preserved stop on ${summary.branch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${preservedStop.reason})`,
        blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
      };
    }
    const latestStop = permanentStop ?? sameRevStops.at(-1);
    const latestIsPermanent = Boolean(permanentStop);
    const branchHasStep9 = summary.records.some(r => isAuthoritativeForChannel(r, env) && !isStandaloneVoiceRow(r));
    const localAuthCount = summary.records.filter(r => isAuthoritativeForChannel(r, env) && !r.read_only).length;
    const branchHasExternalRounds = summary.rounds > localAuthCount || summary.full > localAuthCount;
    const cleanAfterStop = !latestIsPermanent && Boolean(latestStop) && summary.records.some(
      r => isAuthoritativeForChannel(r, env) && isStopClearingRound(r, latestStop!, branchHasStep9, branchHasExternalRounds) && isCleanWithoutOpen(r) && r.head === head && (!tree || r.tree === tree)
        && Date.parse(r.completed_at ?? r.started_at) >= Date.parse(latestStop!.at),
    );
    if (latestStop && !cleanAfterStop) {
      const stopRealBlockers = latestStop.unresolved_blockers.filter(b => b && b !== '?::');
      const stopHadLegacyPlaceholder = latestStop.unresolved_blockers.includes('?::');
      const capGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
      const openFromStop = stopRealBlockers.length
        ? stopRealBlockers.filter(b => !isFindingClosed(cwd, head, b, getRuled(), getGated(), capGateIds))
        : [];
      if (openFromStop.length > 0) {
        return {
          blocked: true,
          reason: `unresolved cap-stop blockers at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${latestStop.rounds}/${latestStop.cap} rounds): ${openFromStop.join(', ')}; disposition each blocker with gstack-approvals rule/gate or park for human review`,
          blockers: openFromStop, head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const allStopBlockersDispositioned = stopRealBlockers.length > 0 && openFromStop.length === 0
        && summary.unresolved_blockers.length === 0 && !summary.revision.dirty
        && summary.records.some(r => isAuthoritativeForChannel(r, env) && r.head === head && (!tree || r.tree === tree) && (!r.wtree || r.wtree === r.tree) && (r.status === 'clean' || r.status === 'issues_found'));
      const exactEvidenceValid = summary.evidence.valid && summary.evidence.head.toLowerCase() === head;
      if (latestIsPermanent) {
        return {
          blocked: true,
          reason: `permanent stop lock on ${summary.branch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${latestStop.reason}; stop_retroactive_unlock_forbidden)${isOpenFindingStopBehind(latestStop, summary.stops, stopRev) ? `; a clean full review of this exact commit releases it when its log row lists ${latestStop.unresolved_blockers.join(', ') || 'the critical finding'} with status verified_closed` : ''}`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const hasSameRevCorruptStop = sameRevStops.some(s => /persisted_state_corrupt_json/i.test(s.reason ?? ''));
      const hasSameRevNonStaleCapRefusal = sameRevStops.some(s => s.source === 'cap-refusal' && !isStaleCapOnlyStop(s));
      const latestIsNonStaleCapRefusal = latestStop.source === 'cap-refusal' && !isStaleCapOnlyStop(latestStop);
      if ((latestIsNonStaleCapRefusal || hasSameRevNonStaleCapRefusal || hasSameRevCorruptStop || (stopHadLegacyPlaceholder && !isStaleCapOnlyStop(latestStop))) && !exactEvidenceValid && !allStopBlockersDispositioned) {
        const ruledClear = checkRuledEditsCapClear(cwd, env, summary, head, tree, opts);
        if (!ruledClear.cleared) {
          return {
            blocked: true,
            reason: ruledClear.reason ?? `branch ${summary.branch} has an active review stop at ${head.slice(0, 12)}/${tree.slice(0, 12)} with no valid clean review on this exact revision; park for human review`,
            blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
          };
        }
      }
    }
    {
      const atHead = summary.records.filter(r => isAuthoritativeForChannel(r, env) && (r.head === head || (tree && r.tree === tree)));
      const latestAtHead = atHead.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped').at(-1) ?? atHead.at(-1);
      const headGateIds = summary.gate_blocker_ids?.length ? new Set(summary.gate_blocker_ids) : undefined;
      const openAtHead = (latestAtHead?.blocking_open ?? [])
        .filter(b => b && b !== '?::')
        .filter(b => !isFindingClosed(cwd, head, b, getRuled(), getGated(), headGateIds));
      if (openAtHead.length > 0) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} has unresolved blocking findings at ${head.slice(0, 12)}: ${openAtHead.join(', ')}`,
          blockers: openAtHead, head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const unlocatedAtHead = Boolean(
        latestAtHead?.unlocated_blocking
        || hasUnlocatedVoiceBlockerAt(summary.review_log, { head, tree: tree || summary.revision.tree }, c => resolveCommit(cwd, c, ''), { stateRoot: resolveStateRoot(env), cwd, base: opts.base }, env),
      );
      if (unlocatedAtHead) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} has unresolved unlocated blocking finding(s) at ${head.slice(0, 12)}; log file-scoped finding ids or park for human review`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
    }
    const unfinished = unfinishedReviewProblem(unfinishedReviews(reviewHistory(cwd, env, summary, head, opts.base), env).filter(u => opts.requireBranch || u.head === head));
    if (unfinished) return { blocked: true, reason: `REVIEW_UNFINISHED: ${unfinished.reason}; fix: ${unfinished.fix}`, blockers: [], head, tree, evidence_paths: summary.preserved_evidence };
    const unproven = unprovenFindingsAt(cwd, env, summary, { head, tree, base: opts.base });
    if (unproven.length > 0) {
      return {
        blocked: true, reason: unprovenFindingsReason(unproven, head),
        blockers: unproven.map(f => f.finding), head, tree, evidence_paths: summary.preserved_evidence,
      };
    }
  }

  if (opts.body) {
    const runs = receiptRuns(opts.body).filter(r => isAuthoritativeForChannel(r, env));
    const rawCurrent = extractReceipt(opts.body).receipt;
    const current = rawCurrent && isAuthoritativeForChannel(rawCurrent, env) ? rawCurrent : undefined;
    const permBodyStop = runs.filter(r => isHardReceiptStop(r, summary?.stops.filter(s => isAuthoritativeForChannel(s, env)))).at(-1);
    if (permBodyStop) {
      return {
        blocked: true,
        reason: `permanent PR stop lock on ${effectiveBranch ?? 'PR'} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${permBodyStop.reason ?? 'PR stop'}; stop_retroactive_unlock_forbidden)`,
        blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
      };
    }
    const stops = runs.filter(r => r.mark === 'stop' && typeof r.head === 'string');
    const stopAtHead = stops.filter(r => r.head!.toLowerCase() === head).at(-1);
    // A reasonless stop lets the next review run, so shipping a later commit still needs a clean full review after it.
    const reasonless = stopAtHead ? undefined : stops.filter(r => !r.reason?.trim() && (r.review_loop?.blocking_found ?? 0) > 0).at(-1);
    if (reasonless) {
      const cleanFullAtHead = summary?.records.some(r => isAuthoritativeForChannel(r, env) && isFullSupersedingRound(r) && isCleanWithoutOpen(r) && r.head === head && (!r.wtree || r.wtree === r.tree));
      const shippedAfter = current && current.run !== reasonless.run && (current.review_loop?.blocking_found ?? 0) === 0
        && current.head.toLowerCase() !== reasonless.head!.toLowerCase() && isAncestor(cwd, reasonless.head!, current.head) && isAncestor(cwd, current.head, head);
      if (!cleanFullAtHead && !shippedAfter) {
        return {
          blocked: true,
          reason: `PR body carries a stop record with no reason at ${reasonless.head!.slice(0, 12)} (run=${reasonless.run ?? 'unknown'}, blocking_found=${reasonless.review_loop?.blocking_found}); shipping needs a clean full review of ${head.slice(0, 12)}`,
          blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
        };
      }
    }
    if (stopAtHead && (stopAtHead.review_loop?.blocking_found ?? 0) > 0) {
      const hasRuled = (current?.ruled_notes?.length ?? 0) > 0 || getRuled().some(n => isAncestor(cwd, n.head, head) && rulingHolds(cwd, n, head));
      const hasCleanReceiptAtHead = current && current.head.toLowerCase() === head
        && (current.review_loop?.blocking_found ?? 0) === 0 && current.run !== stopAtHead.run;
      if (!hasRuled && !hasCleanReceiptAtHead && (!summary || !summary.evidence.valid || summary.evidence.head.toLowerCase() !== head)) {
        return {
          blocked: true,
          reason: `PR body carries an unresolved stop record at ${head.slice(0, 12)} (run=${stopAtHead.run ?? 'unknown'}, blocking_found=${stopAtHead.review_loop?.blocking_found})`,
          blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
        };
      }
    }
    const open = openFindingsOf(summary, opts.cleared ?? clearedInReceipt(cwd, env, summary, current));
    if (open) {
      return {
        blocked: true,
        reason: open.blockers.length ? [`the review log still has blocking findings open on this branch: ${open.detail}`, ...new Set(open.blockers.flatMap(b => lapsedRuling(cwd, getRuled(), head, [b]) ?? []))].join('; ') : open.detail,
        fix: 'fix each open finding and run /gstack-ship again, or have its owner rule on it (docs/review-policy.md#what-closes-a-finding)',
        blockers: open.blockers, head, tree, evidence_paths: summary?.preserved_evidence ?? [],
      };
    }
    const unknown = rawCurrent && !opts.cleared ? reviewRecordsProblem(cwd, env, summary, rawCurrent, [opts.body]) : undefined;
    if (unknown) return { blocked: true, ...unknown, blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [] };
  }
  return { blocked: false };
}

/** What still blocks shipping at `head`, and how the owner lifts a typed hold when one does. */
export function unresolvedCapStopAt(cwd: string, env: Env, opts: Omit<Parameters<typeof capStopAt>[2], 'summary'>): CapStopCheck {
  const head = opts.head.toLowerCase();
  const tree = (opts.tree ?? git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]) ?? '').toLowerCase();
  const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch, head, ...(tree ? { tree } : {}), prBody: opts.body, base: opts.base });
  const body = opts.body && bodyWithoutLiftedHolds(opts.body, summary?.lifted_holds ?? new Map());
  const stop = capStopAt(cwd, env, { ...opts, tree, body, summary });
  if (!stop.blocked) return stop;
  const unnamed = summary ? unprovenFindingsAt(cwd, env, summary, { head, tree, base: opts.base }).map(f => f.finding).filter(id => !stop.reason.includes(id)) : [];
  return { ...stop, reason: `${stop.reason}${summary?.hold_hint ? `; ${summary.hold_hint}` : ''}${unnamed.length ? `; also open here: ${unnamed.join(', ')}` : ''}` };
}

export function branchPreflightLines(summary: BranchRoundSummary, env: Env = process.env): string[] {
  const authRecords = summary.records.filter(r => isAuthoritativeForChannel(r, env));
  return formatBranchPreflightLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap, full: summary.full, scoped: summary.scoped,
    runs: summary.runs, heads: new Set(authRecords.map(r => r.head)).size,
    unconsumedCount: summary.unconsumed_starts.length, evidenceLine: formatEvidenceLine(summary.evidence),
    ambiguousLines: summary.unconsumed_starts.length > 0 ? formatAmbiguousStartEscalation(summary, undefined, env) : [],
  });
}

const REVIEW_RECORD_SKILLS = new Set(['review', 'review-fix-check', 'review-late-defer', 'adversarial-review', 'edge-case-audit', 'codex-review']);
const REVIEW_LOG_BLOCK_SKILLS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review', 'design-review-lite', 'ship']);
const PRE_DISPATCH_LEDGER_EVENTS = new Set(['program', 'rendered', 'cancelled', 'blocked']);

export interface AbortZeroReaderStartResult {
  ok: boolean; error?: string; line?: string; token?: string; skill?: string; head?: string; tree?: string; auditPath?: string; resumed?: boolean;
}

function parseBranchRoundLedgerStrict(text: string): { ok: true; rounds: unknown[]; voiceSlots?: unknown[] } | { ok: false; reason: string } {
  if (!text.trim()) return { ok: false, reason: 'branch round ledger is empty or truncated' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e: unknown) { return { ok: false, reason: `branch round ledger is corrupt (${(e as Error)?.message ?? String(e)})` }; }
  if (!isPlainRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.rounds) || !Array.isArray(parsed.stops)) {
    return { ok: false, reason: 'branch round ledger has malformed schema' };
  }
  if (parsed.voice_slots !== undefined && !Array.isArray(parsed.voice_slots)) {
    return { ok: false, reason: 'malformed voice_slots in branch round ledger' };
  }
  return { ok: true, rounds: parsed.rounds.filter(r => !isClaimedRound(r)), voiceSlots: parsed.voice_slots as unknown[] | undefined };
}

function classifyRecordHeadMatch(h: unknown, t: unknown, rev: ExactRevision): 'match' | 'other' | 'corrupt' {
  if (h !== undefined && h !== null && typeof h !== 'string') return 'corrupt';
  if (t !== undefined && t !== null && typeof t !== 'string') return 'corrupt';
  const hs = typeof h === 'string' ? h.trim().toLowerCase() : '';
  const ts = typeof t === 'string' ? t.trim().toLowerCase() : '';
  if (h !== undefined && h !== null && (!hs || !HEX_COMMIT.test(hs))) return 'corrupt';
  if (t !== undefined && t !== null && (!ts || !SHA40.test(ts))) return 'corrupt';
  if (!hs && !ts) return 'corrupt';
  if (!hs) return ts === rev.tree ? 'match' : 'other';
  if (hs === rev.head || (hs.length < rev.head.length && rev.head.startsWith(hs))) return 'match';
  return 'other';
}

function manifestBindsToken(outDir: string | undefined, targetTokenLower: string): { bound: boolean; mfPath?: string } {
  if (!outDir || typeof outDir !== 'string' || !outDir.trim()) return { bound: false };
  const mfPath = path.join(outDir, 'pass-manifest.json');
  const read = readRegularFileSafe(mfPath);
  if (!read.ok) return { bound: false };
  try {
    const parsed = JSON.parse(read.text);
    if (!isPlainRecord(parsed) || !isPlainRecord(parsed.log_starts)) return { bound: false };
    for (const v of Object.values(parsed.log_starts)) {
      if (typeof v === 'string' && v.trim().toLowerCase() === targetTokenLower) return { bound: true, mfPath };
    }
  } catch { /* unreadable historical manifest on another head */ }
  return { bound: false };
}

function inspectAttemptZeroReadersForAbort(
  outDir: string | undefined, explicitLedgerPath: string | undefined, explicitMergedPath: string | undefined,
  targetTokenLower: string, expectedRev: { head: string; tree: string },
): { ok: true } | { ok: false; reason: string } {
  if (!outDir || typeof outDir !== 'string' || !outDir.trim()) return { ok: false, reason: 'missing dispatch output directory' };
  let dirSt: fs.Stats;
  try { dirSt = fs.lstatSync(outDir); } catch (e: unknown) {
    return { ok: false, reason: `missing or unreadable dispatch directory ${outDir}: ${(e as Error)?.message ?? String(e)}` };
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { ok: false, reason: `unsafe dispatch directory ${outDir}` };
  const mfPath = path.join(outDir, 'pass-manifest.json');
  const mfRead = readRegularFileSafe(mfPath);
  if (!mfRead.ok) return { ok: false, reason: `unreadable or missing manifest (${mfRead.reason})` };
  let mf: unknown;
  try { mf = JSON.parse(mfRead.text); } catch { return { ok: false, reason: `corrupt pass-manifest.json at ${mfPath}` }; }
  if (!isPlainRecord(mf) || !Array.isArray(mf.readers) || mf.readers.length === 0) return { ok: false, reason: `malformed or empty readers list in ${mfPath}` };
  if (mf.bound_head !== undefined && mf.bound_head !== null && (typeof mf.bound_head !== 'string' || !SHA40.test(mf.bound_head.trim()) || mf.bound_head.trim().toLowerCase() !== expectedRev.head)) return { ok: false, reason: `manifest ${mfPath} bound_head mismatch` };
  if (mf.bound_tree !== undefined && mf.bound_tree !== null && (typeof mf.bound_tree !== 'string' || !SHA40.test(mf.bound_tree.trim()) || mf.bound_tree.trim().toLowerCase() !== expectedRev.tree)) return { ok: false, reason: `manifest ${mfPath} bound_tree mismatch` };
  if ((mf.ledger !== undefined && mf.ledger !== null && typeof mf.ledger !== 'string') || (mf.merged !== undefined && mf.merged !== null && typeof mf.merged !== 'string')) return { ok: false, reason: `malformed ledger/merged path in ${mfPath}` };
  if (Boolean(mf.before) || Boolean(mf.before_voices)) return { ok: false, reason: `manifest ${mfPath} already recorded pre-dispatch budget reading` };
  if (mf.log_starts !== undefined && mf.log_starts !== null) {
    if (!isPlainRecord(mf.log_starts)) return { ok: false, reason: `malformed log_starts in ${mfPath}` };
    for (const v of Object.values(mf.log_starts)) {
      if (typeof v === 'string' && v.trim().toLowerCase() === targetTokenLower) return { ok: false, reason: `start token is bound to manifest ${mfPath}` };
    }
    if (Object.keys(mf.log_starts).length > 0) return { ok: false, reason: `manifest ${mfPath} already binds log_starts` };
  }
  if (mf.sweeps !== undefined && mf.sweeps !== null) {
    if (!isPlainRecord(mf.sweeps)) return { ok: false, reason: `malformed sweeps in ${mfPath}` };
    for (const s of Object.values(mf.sweeps)) {
      if (!isPlainRecord(s)) return { ok: false, reason: `malformed sweep entry in ${mfPath}` };
      if (Boolean(s.start) || Boolean(s.end) || (Array.isArray(s.history) && s.history.length > 0) || (typeof s.attempt === 'number' && s.attempt > 1)) {
        return { ok: false, reason: `manifest ${mfPath} has recorded fetch sweeps` };
      }
    }
  }
  let anyRendered = false;
  const renderedNonAuditReaders: string[] = [];
  for (const x of mf.readers) {
    if (!isPlainRecord(x)) return { ok: false, reason: `malformed reader entry in ${mfPath}` };
    if (Boolean(x.quarantined) || Boolean(x.superseded_by) || Boolean(x.path) || Boolean(x.output) || Boolean(x.error) || Boolean(x.findings_sha256) || Boolean(x.retry_of) || Boolean(x.resume_attempts) || Boolean(x.fetch_audit) || (typeof x.attempt === 'number' && x.attempt > 1)) {
      return { ok: false, reason: `manifest ${mfPath} has dispatched or output-bearing reader` };
    }
    if (x.state !== 'planned' && x.state !== 'rendered') return { ok: false, reason: `manifest ${mfPath} has reader in dispatched state (${String(x.state)})` };
    if (x.state === 'rendered' || Boolean(x.file) || Boolean(x.sha256)) {
      anyRendered = true;
      if (!x.prompt_file && x.role !== 'audit') {
        if (typeof x.reader !== 'string' || !x.reader.trim()) return { ok: false, reason: `manifest ${mfPath} has rendered reader without name` };
        renderedNonAuditReaders.push(x.reader);
      }
    }
  }
  for (const mp of uniqueResolvedPaths([explicitMergedPath, typeof mf.merged === 'string' ? mf.merged : undefined, path.join(outDir, 'merged.jsonl')])) {
    const mr = readRegularFileSafe(mp);
    if (!mr.ok) { if (mr.missing) continue; return { ok: false, reason: `unsafe or unreadable merged findings file (${mr.reason})` }; }
    if (mr.text.trim().length > 0) return { ok: false, reason: `non-empty merged findings exist at ${mp}` };
  }
  let parsedEvents = 0;
  const renderedInLedger = new Set<string>();
  for (const lp of uniqueResolvedPaths([explicitLedgerPath, typeof mf.ledger === 'string' ? mf.ledger : undefined, path.join(outDir, 'review-ledger.jsonl')])) {
    const lr = readRegularFileSafe(lp);
    if (!lr.ok) { if (lr.missing) continue; return { ok: false, reason: `unsafe or unreadable review ledger (${lr.reason})` }; }
    for (const line of lr.text.split('\n')) {
      if (!line.trim()) continue;
      let ev: unknown;
      try { ev = JSON.parse(line); } catch { return { ok: false, reason: `corrupt review-ledger.jsonl at ${lp}` }; }
      if (!isPlainRecord(ev)) return { ok: false, reason: `corrupt review-ledger.jsonl at ${lp}` };
      const evName = typeof ev.event === 'string' ? ev.event : '';
      if (!PRE_DISPATCH_LEDGER_EVENTS.has(evName)) return { ok: false, reason: `review-ledger.jsonl at ${lp} contains dispatched event (${evName || 'unknown'})` };
      if (evName === 'blocked' && ev.kind !== 'pre_dispatch_incompatible') return { ok: false, reason: `review-ledger.jsonl at ${lp} contains non-pre-dispatch blocked event` };
      parsedEvents += 1;
      if (evName === 'rendered' && typeof ev.reader === 'string') renderedInLedger.add(ev.reader);
    }
  }
  if (anyRendered && parsedEvents === 0) return { ok: false, reason: `manifest ${mfPath} has rendered reader(s) without non-empty review-ledger.jsonl` };
  for (const name of renderedNonAuditReaders) {
    if (!renderedInLedger.has(name)) return { ok: false, reason: `manifest ${mfPath} rendered reader ${name} missing rendered event in review-ledger.jsonl` };
  }
  return { ok: true };
}

function rowCitesStartToken(row: Record<string, unknown>, tokenLower: string): boolean {
  const binding = isPlainRecord(row.review_binding) ? row.review_binding : null;
  for (const cand of [row.review_token, row.start_token, row.token, binding?.review_token, binding?.start_token, binding?.token]) {
    if (typeof cand === 'string' && cand.trim().toLowerCase() === tokenLower) return true;
  }
  return findingsFileCitesStartToken(row.findings_file, tokenLower);
}

function isStrictlyPriorChangedTimestamps(row: Record<string, unknown>, tokenStartedMs: number | null): boolean {
  if (tokenStartedMs === null || !isPlainRecord(row.review_binding)) return false;
  const rowTsMs = parseStrictAbortIsoMs(row.timestamp);
  const bindingStartedMs = parseStrictAbortIsoMs(row.review_binding.started_at);
  return rowTsMs !== null && bindingStartedMs !== null && bindingStartedMs <= rowTsMs && rowTsMs < tokenStartedMs;
}

function isPriorChangedFixCompletionRow(
  row: Record<string, unknown>,
  rawCommitFull: string,
  rawCommitShort: string,
  rawTree: string,
  rawStartWtree: string,
  rawEndWtree: string,
  rev: ExactRevision,
  tokenStartedMs: number | null,
): boolean {
  if (!isPlainRecord(row.review_binding)) return false;
  if (rawCommitFull && rawCommitShort && !rawCommitFull.startsWith(rawCommitShort)) return false;
  if (rawTree && rawTree !== rev.tree) return false;
  const bindingState = typeof row.review_binding.state === 'string' ? row.review_binding.state.trim().toLowerCase() : '';
  if (bindingState !== 'changed') return false;
  if (!SHA40.test(rawStartWtree) || !SHA40.test(rawEndWtree)) return false;
  if (rawStartWtree === rawEndWtree) return false;
  if (rawStartWtree === rev.tree || rawStartWtree === rev.wtree) return false;
  return isStrictlyPriorChangedTimestamps(row, tokenStartedMs);
}

function scanReviewLogForAbort(
  reviewLogPath: string,
  tokenLower: string,
  rev: ExactRevision,
  cwd: string,
  tokenStartedAt?: string,
  opts?: { tokenSkill?: string; isPriorHead?: boolean; env?: Env; closedReviewRoundOnRev?: boolean; closedVoiceRoundOnRev?: boolean; strictlyPriorClosedReviewOnRev?: boolean; strictlyPriorClosedVoiceOnRev?: boolean },
): { ok: true; alreadyAborted: boolean; needsLeadingNewline: boolean } | { ok: false; reason: string } {
  const read = readRegularFileSafe(reviewLogPath);
  if (!read.ok) return read.missing ? { ok: true, alreadyAborted: false, needsLeadingNewline: false } : { ok: false, reason: `cannot read review log (${read.reason})` };
  const tokenStartedMs = parseStrictAbortIsoMs(tokenStartedAt);
  const scanEnv = opts?.env ?? process.env;
  let alreadyAborted = false;
  for (const line of read.text.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { return { ok: false, reason: `corrupt review log ${reviewLogPath}` }; }
    if (!isPlainRecord(row)) return { ok: false, reason: `corrupt review log ${reviewLogPath}` };
    if (row.via === 'abort-start' && row.status === 'aborted') {
      if (isAuthoritativeForChannel(row, scanEnv) && typeof row.aborted_token === 'string' && row.aborted_token.trim().toLowerCase() === tokenLower) alreadyAborted = true;
      continue;
    }
    if (row.event === 'start') continue;
    const skill = typeof row.skill === 'string' ? row.skill.trim() : '';
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    if (row.via !== 'ship' && !(REVIEW_LOG_BLOCK_SKILLS.has(skill) && status !== 'skipped' && status !== 'aborted')) continue;
    if (rowCitesStartToken(row, tokenLower)) {
      return { ok: false, reason: `review log already records a ${skill || 'review'} row bound to start token ${tokenLower}` };
    }
    if (!isAuthoritativeForChannel(row, scanEnv)) continue;
    const rawCommitFull = typeof row.commit_full === 'string' ? row.commit_full.trim().toLowerCase() : '';
    const rawCommitShort = typeof row.commit === 'string' ? row.commit.trim().toLowerCase() : '';
    const rawTree = typeof row.tree === 'string' ? row.tree.trim().toLowerCase() : '';
    const rawStartWtree = isPlainRecord(row.review_binding) && typeof row.review_binding.start_wtree === 'string'
      ? row.review_binding.start_wtree.trim().toLowerCase() : '';
    const rawEndWtree = isPlainRecord(row.review_binding) && typeof row.review_binding.end_wtree === 'string'
      ? row.review_binding.end_wtree.trim().toLowerCase() : '';
    if ((row.commit_full !== undefined && row.commit_full !== null && (typeof row.commit_full !== 'string' || (rawCommitFull && !SHA40.test(rawCommitFull))))
      || (row.commit !== undefined && row.commit !== null && (typeof row.commit !== 'string' || (rawCommitShort && !HEX_COMMIT.test(rawCommitShort))))
      || (row.tree !== undefined && row.tree !== null && (typeof row.tree !== 'string' || (rawTree && !SHA40.test(rawTree))))
      || (isPlainRecord(row.review_binding) && row.review_binding.start_wtree !== undefined && row.review_binding.start_wtree !== null && (typeof row.review_binding.start_wtree !== 'string' || (rawStartWtree && !SHA40.test(rawStartWtree))))
      || (isPlainRecord(row.review_binding) && row.review_binding.end_wtree !== undefined && row.review_binding.end_wtree !== null && (typeof row.review_binding.end_wtree !== 'string' || (rawEndWtree && !SHA40.test(rawEndWtree))))) {
      return { ok: false, reason: `review log ${reviewLogPath} contains malformed commit or tree metadata on ${skill || 'review'} row` };
    }
    const rawCommit = rawCommitFull || rawCommitShort;
    if (!rawCommit && !rawTree && !rawEndWtree) {
      return { ok: false, reason: `review log ${reviewLogPath} contains unpinned ${skill || 'review'} row without commit or tree` };
    }
    const matchesRevTree = (t: string) => Boolean(t && (t === rev.tree || t === rev.wtree));
    if (rawCommit) {
      const resolvedHead = resolveCommit(cwd, rawCommit, rawTree || rawEndWtree).head.toLowerCase();
      if (resolvedHead === rev.head
        || (resolvedHead.length < rev.head.length && rev.head.startsWith(resolvedHead))
        || (!SHA40.test(resolvedHead) && (matchesRevTree(rawTree) || matchesRevTree(rawEndWtree) || matchesRevTree(rawStartWtree)))) {
        if (SHA40.test(resolvedHead) && resolvedHead === rev.head) {
          if (isPriorChangedFixCompletionRow(row, rawCommitFull, rawCommitShort, rawTree, rawStartWtree, rawEndWtree, rev, tokenStartedMs)) continue;
          if (isSeparateClosedReviewLogRowForAbort(row, { skill, rawCommitFull, rawCommitShort, rawTree, rawStartWtree, rawEndWtree }, rev, tokenStartedMs, opts)) continue;
        }
        return { ok: false, reason: `review log already records a ${skill || 'review'} row on HEAD ${rev.head.slice(0, 12)}` };
      }
      const bindingState = isPlainRecord(row.review_binding) && typeof row.review_binding.state === 'string'
        ? row.review_binding.state.trim().toLowerCase() : '';
      if (bindingState === 'changed' && matchesRevTree(rawStartWtree) && !(SHA40.test(rawEndWtree) && rawStartWtree !== rawEndWtree && isStrictlyPriorChangedTimestamps(row, tokenStartedMs))) {
        return { ok: false, reason: `review log already records a ${skill || 'review'} row started on tree ${rev.tree.slice(0, 12)}` };
      }
    } else if (matchesRevTree(rawTree) || matchesRevTree(rawEndWtree) || matchesRevTree(rawStartWtree)) {
      return { ok: false, reason: `review log already records an unpinned ${skill || 'review'} row on tree ${rev.tree.slice(0, 12)}` };
    }
  }
  return { ok: true, alreadyAborted, needsLeadingNewline: read.text.length > 0 && !read.text.endsWith('\n') };
}

function verifyLedgerZeroReadersForAbort(
  rounds: unknown[],
  voiceSlots: unknown[] | undefined,
  token: string,
  tokenLower: string,
  rev: ExactRevision,
  opts?: { tokenStartedMs?: number | null; startsDir?: string; isPriorHead?: boolean; tokenSkill?: string; env?: Env },
): { ok: true; closedCoverage: { closedReviewRoundOnRev: boolean; closedVoiceRoundOnRev: boolean; strictlyPriorClosedReviewOnRev: boolean; strictlyPriorClosedVoiceOnRev: boolean } } | { ok: false; reason: string } {
  const closedCoverage = {
    closedReviewRoundOnRev: false,
    closedVoiceRoundOnRev: false,
    strictlyPriorClosedReviewOnRev: false,
    strictlyPriorClosedVoiceOnRev: false,
  };
  const checkEnv = opts?.env ?? process.env;
  const closedOpts = {
    tokenLower,
    expectedRev: rev,
    tokenStartedMs: opts?.tokenStartedMs ?? null,
    startsDir: opts?.startsDir,
    isPriorHead: opts?.isPriorHead === true,
    tokenSkill: opts?.tokenSkill ?? 'review',
  };
  for (const r of rounds) {
    if (!isPlainRecord(r)) return { ok: false, reason: 'corrupt round entry in branch round ledger' };
    const directBound = manifestBindsToken(typeof r.out === 'string' ? r.out : undefined, tokenLower);
    if (directBound.bound) return { ok: false, reason: `start token ${token} is bound to manifest ${directBound.mfPath}` };
    if (Array.isArray(r.superseded_attempts)) {
      for (const sa of r.superseded_attempts) {
        if (!isPlainRecord(sa)) continue;
        const saBound = manifestBindsToken(typeof sa.out === 'string' ? sa.out : undefined, tokenLower);
        if (saBound.bound) return { ok: false, reason: `start token ${token} is bound to superseded manifest ${saBound.mfPath}` };
      }
    }
    if (!isAuthoritativeForChannel(r, checkEnv)) continue;
    const headMatch = classifyRecordHeadMatch(r.head, r.tree, rev);
    if (headMatch === 'corrupt') return { ok: false, reason: `corrupt round record head/tree in branch round ledger` };
    if (headMatch === 'other') continue;
    if (typeof r.tree !== 'string' || r.tree.trim().toLowerCase() !== rev.tree) return { ok: false, reason: `corrupt round record tree mismatch on HEAD ${rev.head.slice(0, 12)}` };
    const sep = isSeparateClosedDispatchRoundForAbort(r, closedOpts);
    if (sep.ok) {
      if (sep.closedReview) {
        closedCoverage.closedReviewRoundOnRev = true;
        if (sep.strictlyPrior) closedCoverage.strictlyPriorClosedReviewOnRev = true;
      }
      if (sep.closedVoices) {
        closedCoverage.closedVoiceRoundOnRev = true;
        if (sep.strictlyPrior) closedCoverage.strictlyPriorClosedVoiceOnRev = true;
      }
      continue;
    }
    if (r.source !== 'dispatch') return { ok: false, reason: `non-dispatch review round (${String(r.source)}) already exists on HEAD ${rev.head.slice(0, 12)}` };
    if (r.status !== 'in_progress' || Boolean(r.completed_at)) return { ok: false, reason: `finalized review round (${String(r.status)}) already exists on HEAD ${rev.head.slice(0, 12)}` };
    if (r.superseded_attempts !== undefined) {
      if (!Array.isArray(r.superseded_attempts)) return { ok: false, reason: `malformed superseded_attempts on HEAD ${rev.head.slice(0, 12)}` };
      for (const sa of r.superseded_attempts) {
        if (!isPlainRecord(sa)) return { ok: false, reason: `malformed superseded attempt on HEAD ${rev.head.slice(0, 12)}` };
        const saCheck = inspectAttemptZeroReadersForAbort(typeof sa.out === 'string' ? sa.out : undefined, undefined, undefined, tokenLower, rev);
        if (!saCheck.ok) return { ok: false, reason: `superseded attempt on HEAD is not verified zero-reader (${saCheck.reason})` };
      }
    }
    const rCheck = inspectAttemptZeroReadersForAbort(typeof r.out === 'string' ? r.out : undefined, typeof r.ledger === 'string' ? r.ledger : undefined, typeof r.merged === 'string' ? r.merged : undefined, tokenLower, rev);
    if (!rCheck.ok) return { ok: false, reason: `dispatch on HEAD is not verified zero-reader (${rCheck.reason})` };
  }
  if (voiceSlots !== undefined) {
    for (const v of voiceSlots) {
      if (!isPlainRecord(v)) return { ok: false, reason: 'malformed voice_slot entry in branch round ledger' };
      const vBound = manifestBindsToken(typeof v.out === 'string' ? v.out : undefined, tokenLower);
      if (vBound.bound) return { ok: false, reason: `start token ${token} is bound to voice manifest ${vBound.mfPath}` };
      if (!isAuthoritativeForChannel(v, checkEnv)) continue;
      const headMatch = classifyRecordHeadMatch(v.head, v.tree, rev);
      if (headMatch === 'corrupt') return { ok: false, reason: 'corrupt voice_slot head/tree in branch round ledger' };
      if (headMatch === 'match') {
        if (typeof v.tree !== 'string' || v.tree.trim().toLowerCase() !== rev.tree) {
          return { ok: false, reason: `corrupt voice_slot tree mismatch on HEAD ${rev.head.slice(0, 12)}` };
        }
        const vSep = isSeparateClosedVoiceSlotForAbort(v, closedOpts);
        if (vSep.ok) {
          closedCoverage.closedVoiceRoundOnRev = true;
          if (vSep.strictlyPrior) closedCoverage.strictlyPriorClosedVoiceOnRev = true;
          continue;
        }
        return { ok: false, reason: `voice_slot already exists on HEAD ${rev.head.slice(0, 12)}` };
      }
    }
  }
  return { ok: true, closedCoverage };
}

/** Fail-closed recovery for a strictly zero-reader dangling review start token on exact (head, tree). */
export function abortZeroReaderReviewStart(
  cwd: string, env: Env = process.env, opts: { token: string; reason?: string; branch?: string; beforeUnlink?: (token: string) => void },
): AbortZeroReaderStartResult {
  const fail = (msg: string): AbortZeroReaderStartResult => ({ ok: false, error: `ABORT_START_REFUSED: ${msg}` });
  const token = (opts.token ?? '').trim();
  if (!ABORT_UUID_RE.test(token)) return fail(`invalid start token ${JSON.stringify(opts.token ?? '')}`);
  const tokenLower = token.toLowerCase();
  const cleanReason = opts.reason !== undefined ? opts.reason.replace(/[\r\n]+/g, ' ').trim() : 'zero-reader orphan start aborted';
  if (!cleanReason) return fail('reason must be non-empty');
  const repoTop = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!repoTop) return fail('not inside a git repository');

  try {
    const held = withGateLock(repoTop, (): AbortZeroReaderStartResult => {
      const rev = readExactRevision(repoTop, env, opts.branch);
      if (!rev || !SHA40.test(rev.head) || !SHA40.test(rev.tree) || !SHA40.test(rev.wtree)) return fail('unable to resolve exact git revision and working-tree fingerprint');
      const stateRoot = resolveStateRoot(env);
      const loc = branchRoundsPath(repoTop, env, rev.branch);
      const startsDir = path.join(stateRoot, 'projects', rev.slug, '.review-starts');
      let startsDirSt: fs.Stats;
      try { startsDirSt = fs.lstatSync(startsDir); } catch { return fail(`start token ${token} not found`); }
      if (startsDirSt.isSymbolicLink() || !startsDirSt.isDirectory()) return fail(`unsafe .review-starts directory ${startsDir}`);
      const startFile = path.join(startsDir, `${token}.json`);
      const claimFile = path.join(startsDir, `${token}.aborting.json`);
      if (canonicalPath(path.dirname(startFile)) !== canonicalPath(startsDir)) return fail('start token path escaped .review-starts');
      let alreadyClaimed = false;
      let startRead = readRegularFileSafe(startFile);
      if (!startRead.ok) {
        if (!startRead.missing) return fail(startRead.reason);
        startRead = readRegularFileSafe(claimFile);
        if (!startRead.ok) return fail(startRead.missing ? `start token ${token} not found` : startRead.reason);
        alreadyClaimed = true;
      } else {
        let claimExists = false;
        try { fs.lstatSync(claimFile); claimExists = true; } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') return fail(`cannot inspect claim file ${claimFile}: ${(e as Error)?.message ?? String(e)}`);
        }
        if (claimExists) return fail(`unexpected claim file already exists at ${claimFile}`);
      }
      let start: unknown;
      try { start = JSON.parse(startRead.text); } catch { return fail(`start token ${token} is corrupt or unreadable`); }
      if (!isPlainRecord(start)) return fail(`start token ${token} is corrupt or unreadable`);
      if (isLabOriginatedRecord(start) !== isLabSession(env)) return fail(`start token ${token} belongs to another tool channel`);

      const skill = typeof start.skill === 'string' ? start.skill.trim() : '';
      const startedAt = typeof start.started_at === 'string' ? start.started_at.trim() : '';
      const startRepo = typeof start.repo === 'string' ? start.repo.trim() : '';
      const startBranch = typeof start.branch === 'string' ? start.branch.trim() : '';
      const startHead = typeof start.head === 'string' ? start.head.trim().toLowerCase() : '';
      const startTree = typeof start.tree === 'string' ? start.tree.trim().toLowerCase() : '';
      const startWtree = typeof start.wtree === 'string' ? start.wtree.trim().toLowerCase() : '';
      if (!ABORTABLE_START_SKILLS.has(skill)) return fail(`start token ${token} has unsupported skill ${JSON.stringify(skill)} (only zero-reader "review" and "adversarial-review" starts are abortable)`);
      if (!startedAt) return fail(`start token ${token} is missing started_at`);
      const tokenStartedMs = parseStrictAbortIsoMs(startedAt);
      if (tokenStartedMs === null) return fail(`start token ${token} has invalid started_at`);
      if (!startRepo || canonicalPath(startRepo) !== canonicalPath(repoTop)) return fail(`start token ${token} belongs to another repository`);
      const isDetachedHead = !opts.branch && !git(repoTop, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
      const detachedBranchMatch = isDetachedHead && startBranch.toLowerCase() === rev.head;
      if (!startBranch || (startBranch !== rev.branch && !detachedBranchMatch)) return fail(`start token ${token} belongs to branch ${JSON.stringify(startBranch)}, not ${JSON.stringify(rev.branch)}`);
      if (!SHA40.test(startHead)) return fail(`start token ${token} head ${startHead ? startHead.slice(0, 12) : 'missing'} is missing or invalid`);
      if (!SHA40.test(startTree)) return fail(`start token ${token} tree ${startTree ? startTree.slice(0, 12) : 'missing'} is missing or invalid`);
      if (!SHA40.test(startWtree)) return fail(`start token ${token} working tree ${startWtree ? startWtree.slice(0, 12) : 'missing'} is missing or invalid`);
      let abortCheckRev: ExactRevision = rev;
      if (startHead === rev.head) {
        if (startTree !== rev.tree) return fail(`start token ${token} tree ${startTree.slice(0, 12)} does not match HEAD tree ${rev.tree.slice(0, 12)}`);
        if (startWtree !== rev.wtree) return fail(`start token ${token} working tree ${startWtree.slice(0, 12)} does not match current working tree ${rev.wtree.slice(0, 12)}`);
      } else {
        if (rev.dirty || rev.wtree !== rev.tree) return fail(`working tree ${rev.wtree.slice(0, 12)} has uncommitted edits; commit or stash before aborting prior-HEAD start token ${token}`);
        if (!isAncestor(repoTop, startHead, rev.head)) return fail(`start token ${token} head ${startHead.slice(0, 12)} does not match HEAD ${rev.head.slice(0, 12)} and is not an ancestor`);
        const actualStartTree = git(repoTop, ['rev-parse', '--verify', '--quiet', `${startHead}^{tree}`])?.toLowerCase();
        if (!actualStartTree || actualStartTree !== startTree) return fail(`start token ${token} tree ${startTree.slice(0, 12)} does not match ancestor commit ${startHead.slice(0, 12)} tree`);
        if (startTree === rev.tree || startWtree === rev.tree) return fail(`start token ${token} matches current tree ${rev.tree.slice(0, 12)}; make a tree-changing commit or finish the active start instead of aborting`);
        abortCheckRev = { ...rev, head: startHead, tree: startTree, wtree: startWtree, dirty: startWtree !== startTree };
      }

      const ledgerRead = readRegularFileSafe(loc.file);
      let rounds: unknown[] = [];
      let voiceSlots: unknown[] | undefined;
      if (!ledgerRead.ok) {
        if (!ledgerRead.missing) return fail(`branch round ledger is unsafe or unreadable (${ledgerRead.reason})`);
      } else {
        const parsedLedger = parseBranchRoundLedgerStrict(ledgerRead.text);
        if (!parsedLedger.ok) return fail(parsedLedger.reason);
        rounds = parsedLedger.rounds;
        voiceSlots = parsedLedger.voiceSlots;
      }

      const isPriorHead = startHead !== rev.head;
      const findingsDirCheck = verifyTokenFindingsDirZeroEvidence(stateRoot, token, tokenLower);
      if (!findingsDirCheck.ok) return fail(findingsDirCheck.reason);

      const ledgerCheck = verifyLedgerZeroReadersForAbort(rounds, voiceSlots, token, tokenLower, abortCheckRev, {
        tokenStartedMs, startsDir, isPriorHead, tokenSkill: skill, env,
      });
      if (!ledgerCheck.ok) return fail(ledgerCheck.reason);

      const detachedHeadReviewLog = isDetachedHead
        ? path.join(stateRoot, 'projects', rev.slug, 'HEAD-reviews.jsonl')
        : null;
      const auditReviewLog = detachedHeadReviewLog ?? loc.reviewLog;
      let alreadyAborted = false;
      let auditNeedsLeadingNewline = false;
      for (const rlPath of uniqueResolvedPaths([loc.reviewLog, detachedHeadReviewLog ?? undefined])) {
        const logScan = scanReviewLogForAbort(rlPath, tokenLower, abortCheckRev, repoTop, startedAt, {
          tokenSkill: skill, isPriorHead, env, ...ledgerCheck.closedCoverage,
        });
        if (!logScan.ok) return fail(logScan.reason);
        if (path.resolve(rlPath) === path.resolve(auditReviewLog)) {
          alreadyAborted = logScan.alreadyAborted;
          auditNeedsLeadingNewline = logScan.needsLeadingNewline;
        }
      }

      if (!alreadyClaimed) {
        try { fs.renameSync(startFile, claimFile); } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return fail(`start token ${token} was already consumed concurrently`);
          throw e;
        }
      }
      if (opts.beforeUnlink) {
        try { opts.beforeUnlink(token); } catch (e: unknown) {
          if (!alreadyClaimed) {
            try { fs.renameSync(claimFile, startFile); }
            catch (re: unknown) { console.error(`abort-start: failed to restore start file after pre-unlink error: ${(re as Error)?.message ?? String(re)}`); }
          }
          throw e;
        }
      }
      if (!alreadyAborted) {
        const auditRow = {
          event: 'abort-start', skill: 'review-start-abort', aborted_skill: skill, timestamp: new Date().toISOString(),
          status: 'aborted', via: 'abort-start', completed: false, converged: false, aborted_token: token, aborted_started_at: startedAt,
          reason: cleanReason, readers_dispatched: 0, commit: rev.head.slice(0, 7), commit_full: rev.head, tree: rev.tree, wtree: rev.wtree,
          ...(isPriorHead ? { aborted_head: startHead, aborted_tree: startTree, aborted_wtree: startWtree } : {}),
          ...stampToolProvenance(env),
        };
        fs.mkdirSync(path.dirname(auditReviewLog), { recursive: true, mode: 0o700 });
        fs.appendFileSync(auditReviewLog, (auditNeedsLeadingNewline ? '\n' : '') + JSON.stringify(auditRow) + '\n', { mode: 0o600 });
      }
      fs.unlinkSync(claimFile);
      const resumed = alreadyAborted || alreadyClaimed;
      return {
        ok: true, token, skill, head: rev.head, tree: rev.tree, auditPath: auditReviewLog, resumed,
        line: `REVIEW_START_ABORTED: token=${token} skill=${skill} head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)}${isPriorHead ? ` aborted_head=${startHead.slice(0, 12)}` : ''} readers=0 resumed=${resumed} audit=${auditReviewLog}`,
      };
    });
    return 'code' in held ? fail(`${held.code}: ${held.message}`) : held;
  } catch (e: unknown) { return fail((e as Error)?.message ?? String(e)); }
}

export interface FoldedReviewLogBlockers {
  open: string[];
  unlocated: boolean;
  unreadableFindings: boolean;
}

/**
 * Authoritative fold of hydrated review rows plus branch-round summary state for
 * ship-receipt stop/write gates. Evaluates findings exclusively through canonical
 * review-finding-state helpers, refuses non-ancestor clean clearing, rejects
 * ruled-note closure of gate findings, and fails closed on unreadable or anonymous blockers.
 */
export function foldAuthoritativeReviewLogBlockers(
  rows: readonly Record<string, any>[],
  opts: {
    cwd: string;
    head: string;
    base?: string;
    branch?: string;
    sinceMs?: number;
    env?: Env;
    preBranch?: BranchRoundSummary | null;
    shipViaOnly?: boolean;
  },
): FoldedReviewLogBlockers {
  const env = opts.env ?? process.env;
  const targetHead = opts.head.toLowerCase();
  const outsideDiff = makeLazyOutsideDiff(opts.cwd, opts.base, env, targetHead);
  const branch = opts.branch ?? opts.preBranch?.branch ?? git(opts.cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) ?? undefined;
  const slug = opts.preBranch?.slug ?? resolveSlug(opts.cwd, env);
  const canCheckApprovals = Boolean(branch && hasApprovalsSource(resolveStateRoot(env), slug, branch, env));
  const ruled = canCheckApprovals && branch ? readRuledNotes(opts.cwd, env, branch) : [];
  const gated = canCheckApprovals && branch ? readGateDispositions(opts.cwd, env, branch) : [];

  interface RowEval {
    head: string;
    clean: boolean;
    fullDirty: boolean;
    openIds: string[];
    gateIds: Set<string>;
    unlocated: boolean;
    unreadable: boolean;
  }
  const evaluated: RowEval[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (opts.shipViaOnly && row.via !== 'ship') continue;
    if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) {
      const t = Date.parse(String(row.review_binding?.started_at ?? row.timestamp ?? ''));
      if (Number.isFinite(t) && t < opts.sinceMs) continue;
    }
    const rawCommit = typeof row.commit_full === 'string' && SHA40.test(row.commit_full) ? row.commit_full : String(row.commit ?? '');
    const resolved = rawCommit ? resolveCommit(opts.cwd, rawCommit, '').head : '';
    const unreadable = Boolean(row.findings_unread);
    const openIds: string[] = [];
    const gateIds = new Set<string>();
    let anonOpen = false;
    const rowGateDisps: string[] = Array.isArray(row.gate_dispositions) ? row.gate_dispositions.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0) : [];
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object' || !findingBlocks(f)) continue;
      const st = classifyFindingState(f, { mode: 'disposition', outsideDiff });
      if (!st.isOpen) continue;
      const fid = findingId(f);
      if (st.hasGate) {
        const byRowDisp = Boolean(typeof f.disposition === 'string' && rowGateDisps.includes(f.disposition) && (f.action === 'kept' || f.action === 'restored'));
        if (byRowDisp) continue;
        if (fid) gateIds.add(fid);
      }
      if (fid) openIds.push(fid);
      else anonOpen = true;
    }
    const rawStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const canSupersede = !isNonSupersedingReviewLogRow(row);
    const isClean = canSupersede && !unreadable && !anonOpen && openIds.length === 0 && (rawStatus === 'clean' || rawStatus === 'passed') && row.completed !== false;
    const isFullDirty = canSupersede && !unreadable && !anonOpen && rawStatus === 'issues_found';
    evaluated.push({
      head: resolved,
      clean: isClean,
      fullDirty: isFullDirty,
      openIds: [...new Set(openIds)],
      gateIds,
      unlocated: unreadable || anonOpen,
      unreadable,
    });
  }

  const openSet = new Set<string>();
  const allGateIds = new Set<string>(opts.preBranch?.gate_blocker_ids ?? []);
  let unlocated = Boolean(opts.preBranch?.unlocated_blocking);
  let unreadableFindings = false;
  const supersedes = (prior: RowEval, later: RowEval) => {
    if (later.unlocated || later.unreadable) return false;
    const cleanMatch = later.clean;
    const fullDirtyMatch = later.fullDirty;
    if (!cleanMatch && !fullDirtyMatch) return false;
    if (later.head === targetHead) return true;
    return Boolean(later.head) && isAncestor(opts.cwd, later.head, targetHead) && (!prior.head || isAncestor(opts.cwd, prior.head, later.head));
  };
  for (let i = 0; i < evaluated.length; i++) {
    const cur = evaluated[i]!;
    if (!cur.openIds.length && !cur.unlocated) continue;
    const cleared = evaluated.slice(i + 1).some(later => supersedes(cur, later));
    if (!cleared) {
      for (const id of cur.openIds) openSet.add(id);
      for (const gid of cur.gateIds) allGateIds.add(gid);
      if (cur.unlocated) unlocated = true;
      if (cur.unreadable) unreadableFindings = true;
    }
  }
  for (const b of opts.preBranch?.unresolved_blockers ?? []) {
    if (b && b !== '?::') openSet.add(b);
  }
  const open = canCheckApprovals
    ? [...openSet].filter(b => !isFindingClosed(opts.cwd, targetHead, b, ruled, gated, allGateIds)).sort()
    : [...openSet].sort();
  return { open, unlocated, unreadableFindings };
}
