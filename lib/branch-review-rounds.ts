/**
 * branch-review-rounds — durable branch-scoped two-round review cap, exact-revision
 * evidence retention, structured human escalation, and downstream fail-closed checks.
 *
 * Persists cumulative review rounds and stop records under
 * <stateRoot>/projects/<slug>/review-rounds/<branchKey>.json, reconciles them with
 * <stateRoot>/projects/<slug>/<branch>-reviews.jsonl, binds clean evidence strictly to
 * exact (HEAD, HEAD^{tree}, working tree), and enforces the two-round cap mechanically
 * before dispatch across pre-PR and retry/resume/fresh --run invocations.
 *
 * Counts review rounds only (never token or dollar spend).
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey, locate, readRecord, type Env } from './approval-record';
import { readVersionedSlugCache, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { ABORTING_START_RE, canRetryIncompleteRound, canonicalPath, classifyReviewLogRowStatus, discoverOpenPrHistory, extractPassNumber, formatAmbiguousStartLines, formatBranchPreflightLines, formatCapEscalationLines, formatEvidenceLine as formatEvidenceLineCore, hasPendingManifestVoices, hasStartedManifestVoices, hasUnlocatedVoiceBlockerAt, hasVoiceRowAt, isAmbiguousStartReason, isGateClassManifest, isGenuineTargetedManifest, isInFlightPass1Start, isSelfDeadlockCapRefusal, isSupersededCapRefusal, makeLazyOutsideDiff, matchesAdmittedOut, matchesOriginalInterruptedManifest, MAX_INCOMPLETE_RETRIES, normalizePassId, passIdMatchesRowPass, readLedgerEvents, readLedgerFileJson, readManifestMeta, readShipReviewRows, readUnconsumedStarts, readVoiceOpenBlockersAt, rowHasAnonymousOpenBlocker, rowOpenBlockers, START_UUID, writeLedgerFileJson, type BranchVoiceSlot, type ManifestStartMeta, type UnconsumedReviewStart } from './branch-review-starts';
import { isAbortStartAuditRow, withReviewStartsLock } from './review-evidence';
export { MAX_INCOMPLETE_RETRIES, type UnconsumedReviewStart } from './branch-review-starts';
import { gateKey, readGateDispositions, type GateDisposition } from './gate-dispositions';
import { prExternalPriorRounds, prReviewHistory, stopRowTime } from './pr-review-history';
import { remoteSlug } from './remote-identity';
import { resolveAuthoritativeRowFindings } from './review-convergence-approvals';
import { checkActiveConvergenceGuard, evaluateLiveConvergenceGate, isActiveConvergenceRoundRecord, isTransientOrReversibleStop, isTransientOrReversibleStopReason, LEGACY_FIXED_ROUND_CAP, resolveReviewCapMode } from './review-convergence-bridge';
import { isAttemptScopedStopReason, isHardPermanentStopLock, isPermanentStopLock, type ConvergenceDecision } from './review-convergence-types';
import { isLegacyReasonlessCapStopReconciled, isReceiptStopPermanentWithLedger, isStopPermanentWithLedger } from './review-convergence-voices';
import { isGstackActor, readRuledNotes, shiftedFinding, type RuledNote } from './ruled-notes';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { isUnavailable, loadPolicyFromBase, resolveBaseBranch } from './ship-policy';
import { pregateMirrorPath, readPregateFile } from './pregate';
import { extractReceipt, receiptRuns, sameRun } from './ship-receipt';
import { baseMovedSince, hasDocsClaimSince, receiptReviewAtHead, ruledEditsSince, targetedClassesAtHead, targetedClassesSince, type ReviewTargeted } from './ship-receipt-depth';
import { productPatchAgainstBase, productRules, verifiedOutputs } from './ship-receipt-patch';
import { readRunRecord, withGateLock } from './ship-run-record';
import { spawnSync } from './spawn-sync';
import { withFileLock } from './spend-ledger';
import { resolveStateRoot } from './state-root';

/** Legacy fixed two-round cap retained for explicit opt-out and legacy history migration; live convergence uses zero numeric cap. */
export const BRANCH_ROUND_CAP = LEGACY_FIXED_ROUND_CAP;

const SHA40 = /^[0-9a-f]{40,64}$/i;
const HEX_COMMIT = /^[0-9a-f]{7,64}$/i;

export interface ExactRevision { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string; }

export interface BranchReviewRound {
  id: string; round_kind: 'full' | 'scoped'; source: 'dispatch' | 'review-log' | 'stop' | 'receipt';
  run?: string; pass_id?: string; out?: string; ledger?: string; merged?: string; voices_only?: true;
  docs_primary?: true; all_voices?: true; citation?: true;
  read_only?: true; read_only_approval?: string; read_only_revoked?: true;
  convergence_mode?: true; convergence_round?: number; convergence_r4_approval?: string;
  head: string; tree: string; wtree?: string; base?: string; started_at: string; completed_at?: string;
  status: 'in_progress' | 'clean' | 'issues_found' | 'stopped'; blocking_open: string[]; unlocated_blocking?: true; has_substantiated_findings?: true; ruled_certifiable?: true; evidence_paths: string[];
  superseded_attempts?: Array<{ pass_id?: string; out?: string; at: string; reason: string }>;
}

export interface BranchRoundStop {
  at: string; run?: string; head: string; tree: string; rounds: number; cap: number; reason: string;
  unresolved_blockers: string[]; evidence_paths: string[]; source: 'stop' | 'cap-refusal';
  reversible_opt_out?: true;
  transient_refusal?: true;
  explicit_human_stop?: true;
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
  external_prior_rounds?: number; external_prior_full?: number; external_prior_stop_locked?: true; external_prior_hard_stop_locked?: boolean;
  records: BranchReviewRound[]; stops: BranchRoundStop[];
  revoked_read_only_points?: Array<{ head: string; tree: string; at?: string }>;
  preserved_evidence: string[]; unresolved_blockers: string[];
  unconsumed_starts: UnconsumedReviewStart[];
  evidence: ExactRevisionEvidence;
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

const sanitizeReviewBranch = (branch: string) => sanitizeSlug(branch.replace(/\//g, '-')) || 'unknown';

function resolveSlug(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  const cached = readVersionedSlugCache(resolveStateRoot(env), cwd, { scope: 'repository' });
  if (cached && cached !== '.' && cached !== '..') return cached;
  const origin = git(cwd, ['remote', 'get-url', 'origin']);
  if (origin) {
    const rs = remoteSlug(origin);
    if (rs && rs !== '.' && rs !== '..' && !rs.includes('/')) return rs;
  }
  const common = git(cwd, ['rev-parse', '--git-common-dir']);
  if (common) {
    const absCommon = path.resolve(cwd, common);
    if (path.basename(absCommon) === '.git') {
      const base = sanitizeSlug(path.basename(path.dirname(absCommon)));
      if (base && base !== '.' && base !== '..') return base;
    }
  }
  const top = git(cwd, ['rev-parse', '--show-toplevel']) || cwd;
  return sanitizeSlug(path.basename(top)) || 'unknown';
}

/** Claim bucket .repo-identity BEFORE creating any file under projects/<slug>/ so gstack-slug never disambiguates later. */
function claimSlugForWrite(cwd: string, env: Env): string {
  const envSlug = sanitizeSlug((env.GSTACK_PROJECT_SLUG || '').trim());
  if (envSlug && envSlug !== '.' && envSlug !== '..') return envSlug;
  return slugFromEnvironment(resolveStateRoot(env), cwd, { scope: 'repository' }) || resolveSlug(cwd, env);
}

function hasApprovalsSource(stateRoot: string, slug: string, branch: string, env: Env): boolean {
  if (fs.existsSync(path.join(stateRoot, 'projects', slug, 'approvals', `${branchKey(branch)}.jsonl`))) return true;
  if (env.GSTACK_APPROVALS_DIR && fs.existsSync(path.join(env.GSTACK_APPROVALS_DIR, slug, `${branchKey(branch)}.jsonl`))) return true;
  return env.GSTACK_CAPY === '1' && env.GSTACK_APPROVALS_MIRROR !== '0';
}

function resolveBranchName(cwd: string, explicitBranch?: string): string {
  if (explicitBranch?.trim()) return explicitBranch.trim();
  const sym = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym) return sym;
  const head = git(cwd, ['rev-parse', 'HEAD']);
  return head ? `detached-${head.slice(0, 12).toLowerCase()}` : 'unknown';
}

function reviewWtree(cwd: string, env: Env, headTree: string): string {
  const clean = spawnSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd, encoding: 'utf8', timeout: 10_000, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
  if (clean.status === 0 && !(clean.stdout ?? '').trim()) return headTree;
  const r = runScriptSync(path.join(BIN_DIR, 'gstack-wtree'), ['--review'], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...env, GIT_OPTIONAL_LOCKS: '0' } });
  const out = (r.stdout ?? '').trim().toLowerCase();
  if (r.status === 0 && SHA40.test(out)) return out;
  return spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd, timeout: 10_000 }).status !== 0 ? 'dirty' : headTree;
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

export function branchRoundsPath(cwd: string, env: Env = process.env, explicitBranch?: string) {
  const stateRoot = resolveStateRoot(env);
  const slug = resolveSlug(cwd, env);
  const branch = resolveBranchName(cwd, explicitBranch);
  const file = path.join(stateRoot, 'projects', slug, 'review-rounds', `${branchKey(branch)}.json`);
  const reviewLog = path.join(stateRoot, 'projects', slug, `${sanitizeReviewBranch(branch)}-reviews.jsonl`);
  return { file, reviewLog, branch, slug };
}

export const readBranchRoundLedger = (file: string, branch: string, slug: string): BranchRoundLedger =>
  readLedgerFileJson<BranchRoundLedger>(file, branch, slug);
const writeBranchRoundLedger = (file: string, ledger: BranchRoundLedger): void => writeLedgerFileJson(file, ledger);

type DispatchState = 'completed' | 'incomplete_retryable' | 'in_progress' | 'cancelled_zero_readers';

function isZeroReaderCancelledLedger(
  ledgerPath: string | undefined,
  manifest: ManifestStartMeta | null | undefined,
  preloadedEvents?: readonly Record<string, any>[],
): boolean {
  if (!ledgerPath || !fs.existsSync(ledgerPath) || !manifest || !Array.isArray(manifest.readers)) return false;
  const events = preloadedEvents ?? readLedgerEvents(ledgerPath);
  if (events.some(e => e.event === 'judge' && e.ok === true)) return false;
  const renderedReaders = new Set<string>();
  const latestByReader = new Map<string, string>();
  let anyDispatchedInLedger = false;
  for (const e of events) {
    const ev = String(e.event ?? '');
    if (ev === 'sent' || ev === 'output' || ev === 'judge' || ev === 'stage-resumed' || ev === 'quarantined') {
      anyDispatchedInLedger = true;
    }
    if (typeof e.reader === 'string') {
      if (ev === 'rendered') renderedReaders.add(e.reader);
      latestByReader.set(e.reader, ev);
    }
  }
  const anyDispatchedInManifest = manifest.readers.some(
    x => Boolean(x.quarantined)
      || Boolean((x as { path?: unknown }).path)
      || Boolean((x as { output?: unknown }).output)
      || (!!x.state && x.state !== 'planned' && x.state !== 'rendered'),
  );
  const hasLogStarts = Boolean(manifest.log_starts && Object.keys(manifest.log_starts).length > 0);
  const hasSweeps = Boolean(
    manifest.sweeps && Object.values(manifest.sweeps).some(s => Boolean(s && (s.start || s.end || (Array.isArray(s.history) && s.history.length > 0)))),
  );
  return !anyDispatchedInLedger
    && !anyDispatchedInManifest
    && !hasLogStarts
    && !hasSweeps
    && renderedReaders.size > 0
    && [...renderedReaders].every(reader => latestByReader.get(reader) === 'cancelled');
}

function inspectDispatchRound(r: BranchReviewRound): { state: DispatchState; judgedClean?: boolean } {
  if (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped') return { state: 'completed' };
  const manifestFile = r.out ? path.join(r.out, 'pass-manifest.json') : undefined;
  let manifest: {
    readers?: Array<{ stage?: string; state?: string; path?: string; output?: string; quarantined?: unknown }>;
    log_starts?: Record<string, unknown>;
    sweeps?: Record<string, { attempt?: number; start?: unknown; end?: { verdict?: string }; history?: unknown[] }>;
  } | null = null;
  if (manifestFile && fs.existsSync(manifestFile)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { manifest = null; }
  }
  if (!manifest?.readers) return { state: 'in_progress' };
  const active = manifest.readers.filter(x => !x.quarantined && x.stage !== 'voices');
  if (active.some(x => x.state === 'failed')) return { state: 'incomplete_retryable' };
  if (manifest.sweeps && Object.values(manifest.sweeps).some(s => (s.attempt ?? 0) > 1 && s.end?.verdict === 'violation')) {
    return { state: 'incomplete_retryable' };
  }
  if (r.ledger && fs.existsSync(r.ledger)) {
    const events = readLedgerEvents(r.ledger);
    if (events.some(e => e.event === 'judge' && e.ok === true)) {
      const mergedEmpty = !r.merged || !fs.existsSync(r.merged) || !fs.readFileSync(r.merged, 'utf8').trim();
      return { state: 'completed', judgedClean: mergedEmpty };
    }
    if (!r.completed_at && isZeroReaderCancelledLedger(r.ledger, manifest, events)) {
      return { state: 'cancelled_zero_readers' };
    }
    const latestByReader = new Map<string, string>();
    for (const e of events) if (typeof e.reader === 'string') latestByReader.set(e.reader, String(e.event ?? ''));
    if ([...latestByReader.values()].some(ev => ev === 'cancelled')) return { state: 'incomplete_retryable' };
  }
  if (active.length > 0 && active.every(x => x.state === 'collected')) {
    const mergedEmpty = !r.merged || !fs.existsSync(r.merged) || !fs.readFileSync(r.merged, 'utf8').trim();
    return { state: 'completed', judgedClean: mergedEmpty };
  }
  return { state: 'in_progress' };
}

function isFindingClosed(cwd: string, head: string, finding: string, ruled: readonly RuledNote[], gated: readonly GateDisposition[]): boolean {
  const fpMatch = /^(.+):[1-9]\d*:([^:\s]+)$/.exec(finding);
  for (const n of ruled) {
    if (!isAncestor(cwd, n.head, head)) continue;
    if (n.finding === finding) return true;
    if (fpMatch && n.finding.startsWith(`${fpMatch[1]}:`) && n.finding.endsWith(`:${fpMatch[2]}`) && shiftedFinding(cwd, n.finding, n.head, head) === finding) {
      return true;
    }
  }
  return gated.some(d => (d.finding === finding || gateKey(d.finding, d.gate_id) === finding) && isAncestor(cwd, d.head, head));
}

function resolveCommit(cwd: string, commit: string, fallbackTree: string): { head: string; tree: string } {
  const head = SHA40.test(commit)
    ? commit.toLowerCase()
    : (git(cwd, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])?.toLowerCase() ?? commit.toLowerCase());
  const resolvedTree = HEX_COMMIT.test(head) ? git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`])?.toLowerCase() : null;
  return { head, tree: resolvedTree && SHA40.test(resolvedTree) ? resolvedTree : fallbackTree };
}

function reconcileRounds(cwd: string, ledger: BranchRoundLedger, reviewLogPath: string, rev: ExactRevision, stateRoot: string, base?: string) {
  const baseRecords = ledger.rounds.map(r => ({
    ...r, blocking_open: [...r.blocking_open], evidence_paths: [...r.evidence_paths],
  }));
  const origWtree = baseRecords.map(r => r.wtree);
  const matchedIdx = new Set<number>();
  const dispatchedCommits = new Set<string>(), dispatchedTrees = new Set<string>();
  for (const r of baseRecords) if (r.source === 'dispatch') { dispatchedCommits.add(r.head); dispatchedCommits.add(r.head.slice(0, 7)); if (r.tree) dispatchedTrees.add(r.tree); if (r.wtree) dispatchedTrees.add(r.wtree); }
  const expectedBranchId = createHash('sha256').update(rev.branch).digest('hex');
  const extPrior = Math.max(0, ledger.external_prior_rounds ?? 0);
  const outsideDiff = makeLazyOutsideDiff(cwd, base);
  for (const row of readShipReviewRows(reviewLogPath, { dispatchedCommits, dispatchedTrees, stateRoot, cwd, base })) {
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
    const rowBranchId = typeof row.review_binding?.branch_id === 'string' ? row.review_binding.branch_id.toLowerCase() : undefined;
    const branchBindingOk = !rowBranchId || rowBranchId === expectedBranchId;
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
    const voiceOpen = Array.isArray(row._voice_blocking_open)
      ? row._voice_blocking_open.filter((x: unknown): x is string => typeof x === 'string' && x.length > 0 && x !== '?::')
      : [];
    const mergedOpen = voiceOpen.length ? [...new Set([...open, ...voiceOpen])] : open;
    const hasUnlocatedBlocking = derivedFileFailed || scalarUnlocatedBlocking || rowHasAnonymousOpenBlocker(effectiveRow, outsideDiff) || row._voice_unlocated_blocking === true;
    const rowRuledCertifiable = row.completed === true
      && (bindingState === 'verified' || bindingState === 'incomplete')
      && branchBindingOk
      && !isChangedStart
      && !!startWtree && startWtree === tree
      && wtree === tree;
    const hasSubstantiatedFindings = rowRuledCertifiable
      && ((Array.isArray(effectiveRow.findings) && effectiveRow.findings.length > 0) || row.status_source === 'derived' || Boolean(row.findings_file));
    const status = hasUnlocatedBlocking ? 'issues_found' : classifyReviewLogRowStatus(effectiveRow, open, outsideDiff);
    const rowAt = typeof row.timestamp === 'string' ? row.timestamp : new Date().toISOString();
    const rowAtMs = Date.parse(rowAt);
    const rowStartMs = typeof row.review_binding?.started_at === 'string' ? Date.parse(row.review_binding.started_at) : NaN;
    const effectiveRowMs = Number.isFinite(rowStartMs) && Number.isFinite(rowAtMs)
      ? Math.max(rowAtMs, rowStartMs)
      : (Number.isFinite(rowStartMs) ? rowStartMs : rowAtMs);
    const rowPass = typeof row.pass === 'number' && Number.isInteger(row.pass) && row.pass > 0 ? row.pass : undefined;
    const passTag = rowPass !== undefined ? `p${rowPass}` : undefined;
    const isLegacyRow = row.via !== 'ship';
    const isAfterDispatchStart = (r: BranchReviewRound) => {
      const rStartMs = Date.parse(r.started_at);
      return !Number.isFinite(effectiveRowMs) || !Number.isFinite(rStartMs) || effectiveRowMs >= rStartMs - 5_000;
    };
    const hasEarlierDispatchForRow = (r: BranchReviewRound) => {
      const rStartMs = Date.parse(r.started_at);
      if (!Number.isFinite(rStartMs) || !Number.isFinite(effectiveRowMs)) return false;
      return baseRecords.some(o => {
        if (o === r || o.source !== 'dispatch' || o.head !== r.head || o.tree !== r.tree) return false;
        if (inspectDispatchRound(o).state === 'cancelled_zero_readers') return false;
        const oStartMs = Date.parse(o.started_at);
        return Number.isFinite(oStartMs) && oStartMs < rStartMs && oStartMs <= effectiveRowMs + 5_000;
      });
    };
    const eligibleAny = (r: BranchReviewRound, idx: number) => {
      if (matchedIdx.has(idx)) return false;
      const st = inspectDispatchRound(r).state;
      if (st === 'incomplete_retryable' || st === 'cancelled_zero_readers') return false;
      if (isLegacyRow && r.status === 'in_progress' && !r.completed_at && !isAfterDispatchStart(r)) return false;
      return true;
    };
    const eligible = (r: BranchReviewRound, idx: number) =>
      eligibleAny(r, idx) && (isVoiceRow ? isVoiceEligibleDispatch(r) : !r.voices_only);

    let match = -1;
    if (!isChangedStart) {
      match = baseRecords.findIndex((r, idx) =>
        eligible(r, idx) && r.head === commitFull && r.tree === tree
        && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
        && passIdMatchesRowPass(r.pass_id, rowPass, extPrior)
        && !(r.source === 'dispatch' && r.status === 'in_progress' && !r.completed_at && !isAfterDispatchStart(r) && hasEarlierDispatchForRow(r)),
      );
      if (match < 0) {
        match = baseRecords.findLastIndex((r, idx) =>
          eligible(r, idx) && r.source === 'dispatch' && r.status === 'in_progress'
          && r.head === commitFull && r.tree === tree
          && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
          && isAfterDispatchStart(r),
        );
      }
      if (match < 0) {
        const hasExactHeadDispatch = baseRecords.some(r =>
          r.source === 'dispatch' && r.head === commitFull && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
        );
        if (!hasExactHeadDispatch) {
          match = baseRecords.findLastIndex((r, idx) =>
            eligible(r, idx) && r.source === 'dispatch' && r.status === 'in_progress' && r.tree === tree
            && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
            && isAfterDispatchStart(r),
          );
        }
      }
    } else if (branchBindingOk && startWtree) {
      const fitsStart = (r: BranchReviewRound, idx: number) => {
        if (!eligible(r, idx) || r.source !== 'dispatch') return false;
        if (r.tree !== startWtree && r.wtree !== startWtree) return false;
        if (!passIdMatchesRowPass(r.pass_id, rowPass, extPrior)) return false;
        return isAfterDispatchStart(r);
      };
      match = baseRecords.findIndex((r, idx) => fitsStart(r, idx) && isAncestor(cwd, r.head, commitFull));
      if (match < 0) match = baseRecords.findIndex((r, idx) => fitsStart(r, idx));
    }

    if (match >= 0) {
      matchedIdx.add(match);
      const target = baseRecords[match]!;
      target.status = status;
      target.blocking_open = mergedOpen;
      if (hasUnlocatedBlocking) target.unlocated_blocking = true;
      else delete target.unlocated_blocking;
      if (hasSubstantiatedFindings) target.has_substantiated_findings = true;
      else delete target.has_substantiated_findings;
      if (rowRuledCertifiable) target.ruled_certifiable = true;
      else delete target.ruled_certifiable;
      target.completed_at = rowAt;
      target.wtree = wtree;
      if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
    } else {
      const coveredIdx = isVoiceRow
        ? baseRecords.findIndex((r, idx) =>
            matchedIdx.has(idx)
            && !r.voices_only
            && passIdMatchesRowPass(r.pass_id, rowPass, extPrior)
            && (
              (r.head === commitFull && r.tree === tree)
              || (!!startWtree && (r.tree === startWtree || origWtree[idx] === startWtree))
            ),
          )
        : -1;
      const dupPassIdx = coveredIdx < 0 && rowPass !== undefined
        ? baseRecords.findLastIndex((r, idx) => {
            if (Boolean(r.voices_only) !== isVoiceRow) return false;
            if (extractPassNumber(r.pass_id) !== rowPass) return false;
            const samePoint = r.head === commitFull && r.tree === tree;
            const sameChangedStart = isChangedStart && branchBindingOk && !!startWtree
              && r.source === 'dispatch'
              && (r.tree === startWtree || origWtree[idx] === startWtree);
            if (!samePoint && !sameChangedStart) return false;
            if (r.source === 'dispatch') {
              const st = inspectDispatchRound(r).state;
              if (st === 'incomplete_retryable' || st === 'cancelled_zero_readers') return false;
              if (r.status === 'in_progress' && !r.completed_at && !isAfterDispatchStart(r)) return false;
            }
            return true;
          })
        : -1;
      if (coveredIdx >= 0) {
        const target = baseRecords[coveredIdx]!;
        if (mergedOpen.length) {
          target.blocking_open = [...new Set([...target.blocking_open, ...mergedOpen])];
          target.status = 'issues_found';
        }
        if (hasUnlocatedBlocking) {
          target.status = 'issues_found';
          target.unlocated_blocking = true;
        }
        if (hasUnlocatedBlocking || row.completed === false) delete target.ruled_certifiable;
        if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
      } else if (dupPassIdx >= 0) {
        const target = baseRecords[dupPassIdx]!;
        const unionOpen = [...new Set([...target.blocking_open, ...mergedOpen])];
        const unionUnlocated = Boolean(target.unlocated_blocking || hasUnlocatedBlocking);
        target.status = unionOpen.length > 0 || unionUnlocated || target.status === 'issues_found' ? 'issues_found' : status;
        target.blocking_open = unionOpen;
        if (unionUnlocated) target.unlocated_blocking = true;
        if (hasSubstantiatedFindings) target.has_substantiated_findings = true;
        if (rowRuledCertifiable) target.ruled_certifiable = true;
        else delete target.ruled_certifiable;
        target.completed_at = rowAt;
        target.wtree = wtree;
        if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
      } else {
        baseRecords.push({
          id: `review-log:${commitFull.slice(0, 12)}:${row.pass ?? row.skill ?? 'x'}:${stopRowTime(row) || rowAt}`,
          round_kind: row.scope === 'scoped' ? 'scoped' : 'full',
          source: 'review-log',
          ...(isVoiceRow ? { voices_only: true as const } : {}),
          pass_id: passTag ?? (typeof row.skill === 'string' && row.skill !== 'review' ? row.skill : undefined),
          head: commitFull,
          tree,
          wtree,
          started_at: typeof row.review_binding?.started_at === 'string' ? row.review_binding.started_at : rowAt,
          completed_at: rowAt,
          status,
          blocking_open: mergedOpen,
          ...(hasUnlocatedBlocking ? { unlocated_blocking: true as const } : {}),
          ...(hasSubstantiatedFindings ? { has_substantiated_findings: true as const } : {}),
          ...(rowRuledCertifiable ? { ruled_certifiable: true as const } : {}),
          evidence_paths: [reviewLogPath],
        });
        matchedIdx.add(baseRecords.length - 1);
      }
    }
  }

  const records: BranchReviewRound[] = [];
  const retryable: BranchReviewRound[] = [];
  for (const r of baseRecords) {
    if (r.source === 'dispatch') {
      const inspected = inspectDispatchRound(r);
      if (inspected.state === 'cancelled_zero_readers') continue;
      if (inspected.state === 'incomplete_retryable' && canRetryIncompleteRound(r, rev)) { retryable.push(r); continue; }
      if (inspected.state === 'completed' && r.status === 'in_progress' && inspected.judgedClean) r.status = 'clean';
    }
    records.push(r);
  }
  records.sort((a, b) => (Date.parse(a.started_at) || 0) - (Date.parse(b.started_at) || 0));
  return { records, retryable };
}

function isDocsPrimaryDispatch(r: BranchReviewRound): boolean {
  if (r.source !== 'dispatch') return false;
  if (r.docs_primary === true) return true;
  if (!r.out) return false;
  const mf = readManifestMeta(path.join(r.out, 'pass-manifest.json'));
  if (!mf) return false;
  const readers = mf.readers?.filter(x => !x.quarantined) ?? [];
  return Boolean(
    mf.plan_lines?.some(l => /^REVIEW_CLASS:\s*docs\b/.test(l))
    && readers.some(x => x.stage === 'voices')
    && !readers.some(x => x.stage === 'specialists'),
  );
}

function manifestHasNonDocsClass(r: BranchReviewRound): boolean {
  if (!r.out) return false;
  const mf = readManifestMeta(path.join(r.out, 'pass-manifest.json'));
  return Boolean(mf?.plan_lines?.some(l => /^REVIEW_CLASS:\s*(?!docs\b)\S/.test(l)));
}

function isAllVoicesDispatch(r: BranchReviewRound): boolean {
  if (r.voices_only || r.all_voices === true) return true;
  if (r.source !== 'dispatch' || !r.out) return false;
  const mf = readManifestMeta(path.join(r.out, 'pass-manifest.json'));
  if (!mf) return false;
  const readers = mf.readers?.filter(x => !x.quarantined) ?? [];
  return readers.length > 0 && readers.every(x => x.stage === 'voices');
}

function isCitationDispatch(r: BranchReviewRound): boolean {
  if (r.source !== 'dispatch') return false;
  if (r.citation === true) return true;
  if (!r.out) return false;
  const mf = readManifestMeta(path.join(r.out, 'pass-manifest.json'));
  return Boolean(mf?.citation);
}

function isVoiceEligibleDispatch(r: BranchReviewRound): boolean {
  return Boolean(r.voices_only || isDocsPrimaryDispatch(r) || isAllVoicesDispatch(r) || isCitationDispatch(r));
}

const isVoiceRecord = (r: BranchReviewRound): boolean =>
  Boolean(
    r.voices_only
    || r.pass_id === 'codex-review'
    || r.pass_id === 'adversarial-review'
    || r.pass_id === 'edge-case-audit'
    || (!isDocsPrimaryDispatch(r) && isAllVoicesDispatch(r)),
  );

function isSupplementalRecord(r: BranchReviewRound, records: readonly BranchReviewRound[]): boolean {
  if (isCitationDispatch(r)) return false;
  if (isDocsPrimaryDispatch(r)) {
    return records.some(o =>
      o !== r && !o.read_only_revoked && o.source === 'dispatch'
      && (o.status === 'clean' || o.status === 'issues_found')
      && o.head === r.head && o.tree === r.tree
      && !isVoiceRecord(o) && !isDocsPrimaryDispatch(o),
    );
  }
  if (!isVoiceRecord(r)) return false;
  if (r.source !== 'dispatch') return true;
  if (manifestHasNonDocsClass(r)) return true;
  return records.some(o => o !== r && (!isVoiceRecord(o) || isDocsPrimaryDispatch(o)));
}

const isCleanWithoutOpen = (r: BranchReviewRound, records: readonly BranchReviewRound[]): boolean =>
  !r.read_only_revoked && !isSupplementalRecord(r, records) && r.status === 'clean' && !r.unlocated_blocking
  && (!r.wtree || r.wtree === r.tree) && !r.blocking_open.some(b => b && b !== '?::');

const isCommittedSubstantive = (r: BranchReviewRound, records: readonly BranchReviewRound[]): boolean =>
  !r.read_only_revoked && !isSupplementalRecord(r, records) && (!r.wtree || r.wtree === r.tree)
  && (r.status === 'clean' || (r.status === 'issues_found' && (
    r.unlocated_blocking === true || r.has_substantiated_findings === true || r.blocking_open.some(b => b && b !== '?::')
  )));

const allLedgerOuts = (ledger: BranchRoundLedger): Array<string | undefined> => [
  ...ledger.rounds.map(r => r.out),
  ...ledger.rounds.flatMap(r => (r.superseded_attempts ?? []).map(a => a.out)),
  ...(Array.isArray(ledger.voice_slots) ? ledger.voice_slots.map(v => v.out) : []),
];

/** True ONLY when a round had concrete blocking findings and EVERY one is closed by a verified owner ruling/gate disposition at head. */
function isRuledDispositionedRound(
  cwd: string,
  head: string,
  r: BranchReviewRound,
  ruled: readonly RuledNote[],
  gated: readonly GateDisposition[],
  records: readonly BranchReviewRound[],
): boolean {
  if (r.read_only_revoked || isSupplementalRecord(r, records) || (r.status !== 'issues_found' && r.status !== 'clean') || r.unlocated_blocking || r.ruled_certifiable !== true) return false;
  if (r.wtree && r.wtree !== r.tree) return false;
  const realOpen = r.blocking_open.filter(b => b && b !== '?::');
  return realOpen.length > 0 && realOpen.every(b => isFindingClosed(cwd, head, b, ruled, gated));
}

const READ_ONLY_REVIEW_SCOPE = /^read_only_review\s+([0-9a-f]{40})$/i;

/**
 * Verify an explicit Captain/owner authorization in gstack-approvals for one non-mutating
 * read-only final verification review bound to the exact 40-hex HEAD.
 * Fails closed on missing store, non-approved rows, gstack self-actor, agent-paraphrased words,
 * or any HEAD mismatch (including commits after authorization).
 */
export function readAuthorizedReadOnlyReview(
  cwd: string,
  env: Env,
  branch: string,
  head: string,
): { id: string; by: string; head: string; words: string } | null {
  if (!SHA40.test(head)) return null;
  const slug = resolveSlug(cwd, env);
  if (!hasApprovalsSource(resolveStateRoot(env), slug, branch, env)) return null;
  const loc = locate({ cwd, branch, env });
  if ('code' in loc) return null;
  const target = head.toLowerCase();
  let match: { id: string; by: string; head: string; words: string } | null = null;
  for (const r of readRecord(loc).rows) {
    if (!r.by?.trim() || isGstackActor(r.by)) continue;
    if (!r.words?.trim() || r.words_by) continue;
    const m = READ_ONLY_REVIEW_SCOPE.exec(r.scope.trim());
    if (!m || m[1]!.toLowerCase() !== target) continue;
    if (r.outcome === 'approved') {
      match = { id: r.id, by: r.by.trim(), head: target, words: r.words.trim() };
    } else {
      match = null;
    }
  }
  return match;
}

function buildExactEvidence(
  rev: ExactRevision,
  completed: readonly BranchReviewRound[],
  unresolved: readonly string[],
  rounds: number,
  preserved: string[],
  hasUnlocatedOpen = false,
  isRuledAtHead: (r: BranchReviewRound) => boolean = () => false,
): ExactRevisionEvidence {
  const exactIdx = completed.findLastIndex(
    r => !isSupplementalRecord(r, completed) && !r.read_only_revoked && r.head === rev.head && r.tree === rev.tree && !rev.dirty && (!r.wtree || r.wtree === rev.wtree),
  );
  const exactRecord = exactIdx >= 0 ? completed[exactIdx]! : undefined;
  const exactClean = !!exactRecord && isCleanWithoutOpen(exactRecord, completed) && !hasUnlocatedOpen && unresolved.length === 0;
  const exactRuled = !!exactRecord && !exactClean && !hasUnlocatedOpen && unresolved.length === 0 && isRuledAtHead(exactRecord);
  const valid = exactClean || exactRuled;
  const lastValid = completed.findLast(
    r => !r.read_only_revoked && !isSupplementalRecord(r, completed)
      && (((!r.wtree || r.wtree === r.tree) && r.status === 'clean') || isRuledAtHead(r)),
  );
  const invalidated = !valid && !!lastValid && (
    lastValid.head !== rev.head || lastValid.tree !== rev.tree || rev.dirty || (!!lastValid.wtree && lastValid.wtree !== rev.wtree)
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
            : 'no completed clean review bound to this exact HEAD and tree';
  return {
    valid, reason, head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    reviewed_head: exactRecord?.head ?? lastValid?.head ?? completed.at(-1)?.head ?? null,
    reviewed_tree: exactRecord?.tree ?? lastValid?.tree ?? completed.at(-1)?.tree ?? null,
    round_count: rounds,
    ...(valid ? { matching_round: exactIdx + 1 } : {}),
    preserved_paths: preserved,
    invalidated_by_tree_change: invalidated,
  };
}

export function readBranchRoundSummary(
  cwd: string, env: Env = process.env,
  opts: { branch?: string; head?: string; prBody?: string; base?: string; priorRounds?: number; priorFull?: number; unmatchedRounds?: number; unmatchedFull?: number; pass?: number; last?: 'none' | 'full'; includeRunPasses?: boolean } = {},
): BranchRoundSummary | null {
  const rev = readExactRevision(cwd, env, opts.branch);
  if (!rev) return null;
  const loc = branchRoundsPath(cwd, env, rev.branch);
  const ledger = readBranchRoundLedger(loc.file, rev.branch, rev.slug);
  const { records, retryable } = reconcileRounds(cwd, ledger, loc.reviewLog, rev, resolveStateRoot(env), opts.base);
  const readOnlyAuthCache = new Map<string, boolean>();
  const revokedPoints = new Set<string>();
  const revokedReadOnlyPoints: Array<{ head: string; tree: string; at?: string }> = [];
  for (const r of [...records, ...retryable]) {
    if (!r.read_only) continue;
    const key = r.head.toLowerCase();
    let ok = readOnlyAuthCache.get(key);
    if (ok === undefined) { ok = Boolean(readAuthorizedReadOnlyReview(cwd, env, rev.branch, r.head)); readOnlyAuthCache.set(key, ok); }
    if (!ok) {
      r.read_only_revoked = true;
      const pt = `${key}:${r.tree}`;
      const ptAt = r.completed_at ?? r.started_at;
      if (!revokedPoints.has(pt)) {
        revokedPoints.add(pt);
        revokedReadOnlyPoints.push({ head: key, tree: r.tree, ...(ptAt ? { at: ptAt } : {}) });
      } else if (ptAt) {
        const existingPt = revokedReadOnlyPoints.find(p => p.head === key && p.tree === r.tree);
        if (existingPt && (!existingPt.at || Date.parse(ptAt) > Date.parse(existingPt.at))) existingPt.at = ptAt;
      }
    }
  }
  if (revokedPoints.size > 0) {
    for (const r of records) {
      if (r.source === 'review-log' && revokedPoints.has(`${r.head.toLowerCase()}:${r.tree}`)) {
        r.read_only_revoked = true;
      }
    }
  }

  const fixRecords = records.filter(r => !r.read_only);
  const extR = Math.max(0, ledger.external_prior_rounds ?? 0);
  const extF = Math.max(0, ledger.external_prior_full ?? 0);
  const prh = opts.prBody ? prReviewHistory(opts.prBody) : null;
  const prExt = opts.prBody ? prExternalPriorRounds(opts.prBody, { localRecords: fixRecords, isAncestor: (a, d) => isAncestor(cwd, a, d) }) : null;
  const effExtF = Math.max(extF, prExt?.unmatchedFull ?? 0, opts.unmatchedFull ?? 0);
  const effExtR = Math.max(extR, effExtF, prExt?.unmatchedRounds ?? 0, opts.unmatchedRounds ?? 0);
  const passedInRun = opts.last === 'full' ? Math.max(0, opts.pass ?? 0) : 0;
  const flagPriorR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0);
  const flagPriorF = Math.max(opts.priorFull ?? 0);
  const fromHistR = flagPriorR > 0 || opts.includeRunPasses ? flagPriorR + passedInRun : 0;
  const fromHistF = flagPriorF > 0 || opts.includeRunPasses ? flagPriorF + passedInRun : 0;
  const full = Math.max(fixRecords.filter(r => r.round_kind === 'full').length + effExtF, fromHistF, prh?.full ?? 0);
  const rounds = Math.max(fixRecords.length + effExtR, full, fromHistR, fromHistF, prh?.rounds ?? 0);
  const scoped = Math.max(fixRecords.filter(r => r.round_kind === 'scoped').length, prh?.scoped ?? 0);

  const preservedSet = new Set<string>();
  for (const r of records) for (const p of r.evidence_paths) if (p) preservedSet.add(p);
  for (const s of ledger.stops) for (const p of s.evidence_paths) if (p) preservedSet.add(p);
  if (fs.existsSync(loc.reviewLog)) preservedSet.add(loc.reviewLog);
  if (fs.existsSync(loc.file)) preservedSet.add(loc.file);
  const preserved_evidence = [...preservedSet].sort();

  const completed = records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const latestCompleted = completed.at(-1);
  const latestSubstantive = completed.findLast(r => isCommittedSubstantive(r, completed));
  const blockerCandidates = new Set<string>();
  if (latestSubstantive && (latestSubstantive.status !== 'clean' || latestSubstantive.blocking_open.length > 0)) {
    for (const b of latestSubstantive.blocking_open) if (b && b !== '?::') blockerCandidates.add(b);
  }
  for (let i = (latestSubstantive ? completed.lastIndexOf(latestSubstantive) + 1 : 0); i < completed.length; i++) {
    for (const b of completed[i]!.blocking_open) if (b && b !== '?::') blockerCandidates.add(b);
  }
  const targetHead = opts.head && SHA40.test(opts.head) ? opts.head.toLowerCase() : rev.head;
  const targetTree = targetHead === rev.head
    ? rev.tree
    : (git(cwd, ['rev-parse', '--verify', '--quiet', `${targetHead}^{tree}`]) ?? '').toLowerCase() || rev.tree;
  for (const stop of ledger.stops) {
    if (stop.head !== targetHead && stop.tree !== targetTree) continue;
    const clearedLater = latestCompleted && latestCompleted.head === targetHead && latestCompleted.tree === targetTree
      && Date.parse(latestCompleted.completed_at ?? latestCompleted.started_at) >= Date.parse(stop.at)
      && (isCleanWithoutOpen(latestCompleted, completed) || ((isTransientOrReversibleStop(stop) || isAttemptScopedStopReason(stop.reason)) && isCommittedSubstantive(latestCompleted, completed)));
    if (!clearedLater) for (const b of stop.unresolved_blockers) if (b && b !== '?::') blockerCandidates.add(b);
  }
  const fCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  for (const b of readVoiceOpenBlockersAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx)) blockerCandidates.add(b);
  const hasUnlocatedOpen = Boolean(
    (latestSubstantive && latestSubstantive.unlocated_blocking && latestSubstantive.head === targetHead && latestSubstantive.tree === targetTree)
    || (latestCompleted && latestCompleted.unlocated_blocking && latestCompleted.head === targetHead && latestCompleted.tree === targetTree)
    || hasUnlocatedVoiceBlockerAt(loc.reviewLog, { head: targetHead, tree: targetTree }, c => resolveCommit(cwd, c, ''), fCtx),
  );
  const canCheckApprovals = hasApprovalsSource(resolveStateRoot(env), rev.slug, rev.branch, env);
  let ruledCache: readonly RuledNote[] | null = null;
  let gatedCache: readonly GateDisposition[] | null = null;
  const getRuled = () => (ruledCache ??= canCheckApprovals ? readRuledNotes(cwd, env, rev.branch) : []);
  const getGated = () => (gatedCache ??= canCheckApprovals ? readGateDispositions(cwd, env, rev.branch) : []);
  const unresolved_blockers = blockerCandidates.size > 0
    ? (canCheckApprovals
        ? [...blockerCandidates].filter(b => !isFindingClosed(cwd, targetHead, b, getRuled(), getGated())).sort()
        : [...blockerCandidates].sort())
    : [];
  const unconsumed_starts = readUnconsumedStarts(cwd, env, rev, allLedgerOuts(ledger));
  const evidenceRev: ExactRevision = targetHead === rev.head
    ? rev
    : { ...rev, head: targetHead, tree: targetTree, wtree: targetTree, dirty: false };
  const evidence = buildExactEvidence(
    evidenceRev,
    completed,
    unresolved_blockers,
    rounds,
    preserved_evidence,
    hasUnlocatedOpen,
    r => canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated(), completed),
  );

  const runIds = new Set(records.map(r => r.run).filter((x): x is string => typeof x === 'string' && x.length > 0));

  const bodyRuns = opts.prBody ? receiptRuns(opts.prBody) : [];
  const bodyStopLock = bodyRuns.some(r => isReceiptStopPermanentWithLedger(r, ledger.stops, records));
  const bodyHardStopLock = bodyRuns.some(r => r.mark === 'stop' && isHardPermanentStopLock({ source: 'stop', mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop }));
  return {
    branch: rev.branch, slug: rev.slug, file: loc.file, review_log: loc.reviewLog, revision: rev,
    cap: BRANCH_ROUND_CAP, rounds, full, scoped, runs: runIds.size || (records.length > 0 ? 1 : 0),
    external_prior_rounds: effExtR, external_prior_full: effExtF,
    ...(ledger.external_prior_stop_locked || bodyStopLock ? { external_prior_stop_locked: true as const } : {}),
    ...(revokedReadOnlyPoints.length > 0 ? { revoked_read_only_points: revokedReadOnlyPoints } : {}),
    ...(ledger.external_prior_hard_stop_locked === true || bodyHardStopLock ? { external_prior_hard_stop_locked: true } : (ledger.external_prior_hard_stop_locked === false ? { external_prior_hard_stop_locked: false } : {})),
    records, stops: ledger.stops, preserved_evidence, unresolved_blockers, unconsumed_starts, evidence,
  };
}

const formatRoundBrief = (records: readonly BranchReviewRound[]) => records.length
  ? records.map((r, i) => `r${i + 1}[run=${r.run ?? 'none'},pass=${r.pass_id ?? 'none'},head=${r.head.slice(0, 12)},tree=${r.tree.slice(0, 12)},status=${r.status}]`).join(' ')
  : 'none';

export function formatEvidenceLine(ev: ExactRevisionEvidence): string {
  return formatEvidenceLineCore(ev, BRANCH_ROUND_CAP);
}

export function formatCapEscalation(summary: BranchRoundSummary, extraReason?: string): string[] {
  const rev = summary.revision;
  return formatCapEscalationLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap,
    head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    evidenceValid: summary.evidence.valid, roundBrief: formatRoundBrief(summary.records),
    evidenceLine: formatEvidenceLine(summary.evidence),
    preserved: summary.preserved_evidence.length ? summary.preserved_evidence.join(', ') : 'none',
    unresolvedBlockers: summary.unresolved_blockers, extraReason,
  });
}

export function formatAmbiguousStartEscalation(summary: BranchRoundSummary, extraReason?: string): string[] {
  const rev = summary.revision;
  return formatAmbiguousStartLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap,
    head: rev.head, tree: rev.tree, wtree: rev.wtree, dirty: rev.dirty,
    starts: summary.unconsumed_starts, roundBrief: formatRoundBrief(summary.records), evidenceLine: formatEvidenceLine(summary.evidence),
    preserved: summary.preserved_evidence.length ? summary.preserved_evidence.join(', ') : 'none',
    blockers: summary.unresolved_blockers.length ? summary.unresolved_blockers.join(', ') : 'none',
    extraReason,
  });
}

const supersededState = (s: BranchRoundSummary) => ({ ...s, unconsumedStarts: s.unconsumed_starts.length });

const isActiveCapRefusalAt = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
): boolean => s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupersededCapRefusal(s, rev, supersededState(summary));

const isActiveConvergenceSupersedingStop = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
  retryable: readonly BranchReviewRound[],
): boolean => {
  if (s.source !== 'cap-refusal' || (!isTransientOrReversibleStop(s) && !isAttemptScopedStopReason(s.reason)) || s.head !== rev.head || s.tree !== rev.tree) return false;
  const hasActiveOrRetryConv = (list: readonly BranchReviewRound[]) => list.some(r =>
    r.source === 'dispatch' && !r.voices_only && r.convergence_mode === true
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
  const completedNonVoice = summary.records.filter(
    r => isCommittedSubstantive(r, summary.records)
      && (r.status === 'clean' || (r.ruled_certifiable === true && r.blocking_open.some(b => b && b !== '?::')))
      && SHA40.test(r.head) && isAncestor(cwd, r.head, head),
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
    for (const b of readVoiceOpenBlockersAt(summary.review_log, rc, c => resolveCommit(cwd, c, ''), fCtx)) reviewedBlockers.add(b);
    const recsAtC = summary.records.filter(r => r.head === rc.head && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'));
    const lastCleanIdx = recsAtC.findLastIndex(r => isCleanWithoutOpen(r, summary.records));
    const postCleanAtC = recsAtC.slice(Math.max(0, lastCleanIdx + 1));
    for (const r of postCleanAtC) {
      for (const b of r.blocking_open) if (b && b !== '?::') reviewedBlockers.add(b);
      if (r.unlocated_blocking) {
        return { ok: false, reason: `unresolved unlocated blocking finding(s) at ${rc.head.slice(0, 12)}` };
      }
    }
    if (hasUnlocatedVoiceBlockerAt(summary.review_log, rc, c => resolveCommit(cwd, c, ''), fCtx)) {
      return { ok: false, reason: `unresolved unlocated voice blocking finding(s) at ${rc.head.slice(0, 12)}` };
    }
  }
  for (const stop of summary.stops) {
    if (stop.head !== reviewed.head && stop.tree !== reviewed.tree) continue;
    const clearedLater = isCleanWithoutOpen(reviewed, summary.records)
      && Date.parse(reviewed.completed_at ?? reviewed.started_at) >= Date.parse(stop.at);
    if (!clearedLater) for (const b of stop.unresolved_blockers) if (b && b !== '?::') reviewedBlockers.add(b);
  }
  const unclosedReviewed = [...reviewedBlockers].filter(b => !isFindingClosed(cwd, head, b, ruledList, gatedList));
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
    const candidates = [path.join(cwd, '.gstack', 'tmp', 'pregate.json'), pregateMirrorPath(tree, env)];
    for (const pf of candidates) {
      if (!fs.existsSync(pf)) continue;
      const parsed = readPregateFile(pf);
      if (!parsed.file || parsed.errors.length || parsed.file.tree.toLowerCase() !== tree) continue;
      const regenPaths = verifiedOutputs(cwd, base, pf);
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
  const baseRef = resolveBaseRefForPatch(cwd, disp.base);
  if (!baseRef) {
    return { cleared: false, reason: `branch ${summary.branch} base ref (${disp.base}) could not be resolved to verify ruled-edit targeted coverage at ${head.slice(0, 12)}; fail closed` };
  }
  const prClasses = targetedClassesAtHead(cwd, baseRef, head, disp.excluded, env);
  const deltaClasses = targetedClassesSince(cwd, disp.reviewed.head, head, disp.base, disp.excluded, disp.carried, env);
  const deltaDocsClaim = hasDocsClaimSince(cwd, disp.reviewed.head, head, disp.base, disp.carried, disp.excluded);
  if (prClasses === null || deltaClasses === null) {
    return { cleared: false, reason: `branch ${summary.branch} hit the ${summary.cap}-round cap at ${head.slice(0, 12)}/${tree.slice(0, 12)} and targeted classes for ruled edits since ${disp.reviewed.head.slice(0, 12)} could not be computed; fail closed` };
  }
  const receiptFromBody = opts.body ? extractReceipt(opts.body).receipt : undefined;
  const rt = opts.reviewTargeted ?? (receiptFromBody && receiptFromBody.head.toLowerCase() === head ? receiptFromBody.review_targeted : undefined);
  const neededDeltaClasses = deltaClasses.filter(c => prClasses.includes(c));
  const needsFreshTargeted = neededDeltaClasses.length > 0 || (deltaDocsClaim && prClasses.length > 0);
  if (prClasses.length === 0) {
    if (rt && rt.status !== 'done') {
      return { cleared: false, reason: `branch ${summary.branch} ruled edits at ${head.slice(0, 12)} carry a non-passing review_targeted status (${rt.status}); fail closed` };
    }
    return { cleared: true };
  }
  const neededDesc = needsFreshTargeted ? (neededDeltaClasses.length ? neededDeltaClasses.join(',') : `docs-claim(${prClasses.join(',')})`) : prClasses.join(',');
  if (!rt || rt.status !== 'done') {
    return {
      cleared: false,
      reason: needsFreshTargeted
        ? `branch ${summary.branch} ruled edits since ${disp.reviewed.head.slice(0, 12)} touch targeted class(es) (${neededDesc}), requiring a passing non-round targeted review on ${head.slice(0, 12)} before shipping`
        : `branch ${summary.branch} carries targeted class(es) (${neededDesc}) requiring a passing review_targeted record on ${head.slice(0, 12)} before shipping`,
    };
  }
  const missingClasses = prClasses.filter(c => !rt.classes.includes(c));
  if (missingClasses.length > 0) {
    return { cleared: false, reason: `branch ${summary.branch} targeted review on ${head.slice(0, 12)} does not cover required ruled-edit class(es) (${missingClasses.join(',')})` };
  }
  if (typeof rt.rules !== 'string' || !rt.rules.trim() || typeof rt.brief_sha !== 'string' || !rt.brief_sha.trim()) {
    return { cleared: false, reason: `branch ${summary.branch} targeted review on ${head.slice(0, 12)} lacks bound rules or brief_sha` };
  }
  const effectiveRead = opts.targetedReadHead ?? rt.read;
  if (effectiveRead && effectiveRead.toLowerCase() !== head) {
    if (needsFreshTargeted) {
      return { cleared: false, reason: `branch ${summary.branch} targeted review was read at ${effectiveRead.slice(0, 12)} (carried), not on ruled-edit head ${head.slice(0, 12)} where targeted class(es) (${neededDesc}) changed` };
    }
    const err = verifyCarriedTargetedAncestor(cwd, env, effectiveRead, head, disp.base, prClasses, disp.excluded, opts.scoped);
    if (err) return { cleared: false, reason: `branch ${summary.branch} carried targeted review cannot cover ${head.slice(0, 12)}: ${err}` };
  }
  if (typeof rt.product_patch_id !== 'string' || !rt.product_patch_id.trim()) {
    return { cleared: false, reason: `branch ${summary.branch} targeted review on ${head.slice(0, 12)} lacks a bound product_patch_id` };
  }
  if (opts.productPatchId && rt.product_patch_id !== opts.productPatchId) {
    return { cleared: false, reason: `branch ${summary.branch} targeted review product_patch_id (${rt.product_patch_id.slice(0, 12)}) does not match ${head.slice(0, 12)} (${opts.productPatchId.slice(0, 12)})` };
  }
  if (!opts.reviewTargeted) {
    if (!receiptFromBody || receiptFromBody.head.toLowerCase() !== head) {
      return { cleared: false, reason: `branch ${summary.branch} has no receipt bound to ${head.slice(0, 12)} proving the required targeted review (${neededDesc})` };
    }
    if (receiptFromBody.carry && typeof receiptFromBody.carry.from === 'string' && receiptFromBody.carry.from.toLowerCase() !== head) {
      if (needsFreshTargeted) {
        return { cleared: false, reason: `branch ${summary.branch} receipt at ${head.slice(0, 12)} was carried from ${receiptFromBody.carry.from.slice(0, 12)}, not written after a fresh targeted review on ${head.slice(0, 12)} (${neededDesc})` };
      }
      const err = verifyCarriedTargetedAncestor(cwd, env, receiptFromBody.carry.from, head, disp.base, prClasses, disp.excluded, opts.scoped);
      if (err) return { cleared: false, reason: `branch ${summary.branch} carried receipt at ${head.slice(0, 12)} cannot cover targeted classes: ${err}` };
    }
    const patchErr = verifyReceiptBodyProductPatch(cwd, env, summary.branch, disp.base, baseRef, head, tree, receiptFromBody, rt);
    if (patchErr) return { cleared: false, reason: patchErr };
  }
  return { cleared: true };
}

function isExternalStopLocked(summary: BranchRoundSummary, ledger: BranchRoundLedger, opts: DispatchGateOptions, hardOnly = false): boolean {
  const bodies = [opts.prBody, opts.hosted?.prBody].filter((b): b is string => typeof b === 'string' && b.length > 0);
  const allBodyRuns = bodies.flatMap(b => receiptRuns(b));
  const isHardRun = (r: ReturnType<typeof receiptRuns>[number]) =>
    r.mark === 'stop' && isHardPermanentStopLock({ source: 'stop', mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop });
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
    || allBodyRuns.some(r => isReceiptStopPermanentWithLedger(r, ledger.stops, summary.records)),
  );
}

function checkManifestGate(cwd: string, env: Env, summary: BranchRoundSummary, ledger: BranchRoundLedger, manifestPath: string, meta: ManifestStartMeta, opts: DispatchGateOptions): DispatchGateResult {
  const rev = summary.revision;
  const authorizedReadOnlyManifest = meta.read_only === true && !rev.dirty && rev.wtree === rev.tree && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
  const externalStopLocked = isExternalStopLocked(summary, ledger, opts, authorizedReadOnlyManifest);
  const localPermanentStopLocked = ledger.stops.some(s => (authorizedReadOnlyManifest ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, ledger.stops, summary.records)) && !isSupersededCapRefusal(s, rev, supersededState(summary)));
  if (externalStopLocked || localPermanentStopLocked) {
    const why = externalStopLocked
      ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
      : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    const lines = formatCapEscalation(summary, why);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }
  if (opts.hosted?.hostedError) {
    const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
    const esc = formatCapEscalation(summary, why);
    return { allowed: false, mode: 'blocked', summary, reason: summary.rounds >= summary.cap ? esc[0]! : why, lines: summary.rounds >= summary.cap ? esc : [why, ...esc] };
  }
  const activeVoice = (ledger.voice_slots ?? []).find(v => v.head === rev.head && v.tree === rev.tree);
  const mfDir = path.dirname(manifestPath);
  const manifestLedger = typeof meta.ledger === 'string' && meta.ledger.trim()
    ? meta.ledger
    : path.join(mfDir, 'review-ledger.jsonl');
  const isRetiredZero = !meta.voices_only && !isGenuineTargetedManifest(meta) && (meta.retired_zero_readers === true || isZeroReaderCancelledLedger(manifestLedger, meta));
  const matched = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && matchesAdmittedOut(mfDir, r.out) && (!meta.out || matchesAdmittedOut(meta.out, r.out)) && ((meta.round_id && r.id === meta.round_id) || (!meta.pass || !r.pass_id || normalizePassId(r.pass_id) === normalizePassId(meta.pass))));
  const matchedRecord = matched ? summary.records.find(r => r.id === matched.id) : undefined;
  const matchedVoiceLogged = matched?.voices_only === true && hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), Date.parse(matched.started_at));
  const matchedStartMs = matched ? Date.parse(matched.started_at) : NaN;
  const matchedFinalized = !!matched && ((!!matchedRecord && !!matchedRecord.completed_at && (!Number.isFinite(matchedStartMs) || Date.parse(matchedRecord.completed_at) >= matchedStartMs) && (matchedRecord.status === 'clean' || matchedRecord.status === 'issues_found' || matchedRecord.status === 'stopped')) || matchedVoiceLogged);
  const sameHeadConvStep9Early = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.convergence_mode === true);
  const boundCleanEarly = !rev.dirty && rev.wtree === rev.tree
    && (!meta.bound_head || meta.bound_head.toLowerCase() === rev.head)
    && (!meta.bound_tree || meta.bound_tree.toLowerCase() === rev.tree);
  if (summary.unconsumed_starts.length > 0) {
    const admittedConvForResume = !isRetiredZero && !meta.read_only && boundCleanEarly
      && ((matched?.convergence_mode === true && !matchedFinalized) || (meta.voices_only === true && sameHeadConvStep9Early));
    const convResume = admittedConvForResume && summary.rounds >= summary.cap && resolveReviewCapMode(env).mode === 'convergence'
      ? checkActiveConvergenceGuard(cwd, env, {
          summary,
          ledger,
          prBody: opts.hosted?.prBody ?? opts.prBody,
          isSupersededStop: s => isSupersededCapRefusal(s as BranchRoundStop, rev, summary) || isActiveConvergenceSupersedingStop(s as BranchRoundStop, rev, summary, []),
          effectiveRound: Math.max(LEGACY_FIXED_ROUND_CAP + 1, summary.rounds, matched?.convergence_round ?? 0),
          cleanUnchangedTree: boundCleanEarly,
          externalStopLocked,
          hostedError: opts.hosted?.hostedError,
        }).allowed
      : false;
    const admittedInProgress = Boolean(!isRetiredZero && !meta.read_only && boundCleanEarly && matched && !matchedFinalized);
    if (matchesOriginalInterruptedManifest(cwd, manifestPath, meta, summary.rounds, summary.cap, summary.unconsumed_starts, { admittedVoiceOut: activeVoice?.out, convergenceAllowed: convResume, admittedInProgress })) return { allowed: true, mode: 'resume', summary, lines: [] };
    const why = `manifest ${manifestPath} does not match the unconsumed unmatched review start(s) on branch ${summary.branch} (verified rounds=${summary.rounds}/${summary.cap}); refusing unrelated manifest dispatch`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatAmbiguousStartEscalation(summary, why) };
  }
  if (isRetiredZero) {
    const why = `manifest ${manifestPath} was cancelled with zero dispatched readers and retired; start a fresh pass with gstack-review-dispatch pass instead of resuming it`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
  }
  const capRefusedHere = ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary));
  const blockerCapRefusalAtHead = summary.unresolved_blockers.length > 0
    && ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary) && s.unresolved_blockers.some(b => b && b !== '?::'));
  const sameStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.read_only_revoked && !isVoiceRecord(r));
  const voiceDone = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''));
  const matchedVoice = !!activeVoice && matchesAdmittedOut(mfDir, activeVoice.out) && (!meta.out || matchesAdmittedOut(meta.out, activeVoice.out));
  const activeVoiceLive = !!activeVoice && fs.existsSync(path.join(activeVoice.out, 'pass-manifest.json'));
  if (meta.voices_only && sameStep9 && activeVoice && !matchedVoice) {
    const why = `an active Step-11 voices pass (${activeVoice.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice manifest ${manifestPath}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
  }
  const isVoicesCall = (opts.kind === 'pass' && opts.voicesOnly === true) || (opts.kind === 'stage' && opts.stage === 'voices');
  const cleanUnchangedTree = !rev.dirty && rev.wtree === rev.tree
    && (!meta.bound_head || meta.bound_head.toLowerCase() === rev.head)
    && (!meta.bound_tree || meta.bound_tree.toLowerCase() === rev.tree)
    && (!matched?.wtree || matched.wtree === rev.wtree)
    && (!matchedRecord?.wtree || matchedRecord.wtree === rev.wtree);
  const otherSharedStarted = ledger.rounds.some(r =>
    r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out
    && !matchesAdmittedOut(mfDir, r.out)
    && hasStartedManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))),
  );
  const canCheckManifestApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
  let manifestRuled: readonly RuledNote[] | null = null;
  let manifestGated: readonly GateDisposition[] | null = null;
  const getManifestRuled = () => (manifestRuled ??= canCheckManifestApprovals ? readRuledNotes(cwd, env, summary.branch) : []);
  const getManifestGated = () => (manifestGated ??= canCheckManifestApprovals ? readGateDispositions(cwd, env, summary.branch) : []);
  const stopClearedForVoices = (s: BranchRoundStop): boolean => {
    if (isSelfDeadlockCapRefusal(s, rev) || isSupersededCapRefusal(s, rev, supersededState(summary))) return true;
    const real = s.unresolved_blockers.filter(b => b && b !== '?::');
    if (real.length === 0) return s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree;
    return canCheckManifestApprovals && real.every(b => isFindingClosed(cwd, rev.head, b, getManifestRuled(), getManifestGated()));
  };
  const exactValidForVoices = summary.evidence.valid
    && summary.evidence.head === rev.head
    && summary.evidence.tree === rev.tree
    && summary.unresolved_blockers.length === 0
    && cleanUnchangedTree;
  const capRefusedVoices = ledger.stops.some(s =>
    isActiveCapRefusalAt(s, rev, summary)
    && !(exactValidForVoices && hasPendingManifestVoices(meta) && !voiceDone && stopClearedForVoices(s))
    && !(cleanUnchangedTree && hasPendingManifestVoices(meta) && !voiceDone && (isTransientOrReversibleStop(s) || isAttemptScopedStopReason(s.reason)) && s.unresolved_blockers.filter(b => b && b !== '?::').length === 0),
  );
  const matchedRuledDispositioned = Boolean(
    matchedRecord
    && matchedRecord.status === 'issues_found'
    && exactValidForVoices
    && canCheckManifestApprovals
    && isRuledDispositionedRound(cwd, rev.head, matchedRecord, getManifestRuled(), getManifestGated(), summary.records),
  );
  const step9AllowsVoices = (matchedRecord?.status === 'clean' && !matchedRecord.read_only_revoked)
    || matchedRuledDispositioned
    || (matchedRecord?.status === 'issues_found' && isGateClassManifest(meta) && !opts.isResume);
  const sharedVoicesContinue = Boolean(
    matched && !matched.voices_only && !meta.voices_only && matchedFinalized
    && isVoicesCall && cleanUnchangedTree && step9AllowsVoices && !capRefusedVoices
    && !voiceDone && hasPendingManifestVoices(meta) && !(activeVoiceLive && !matchedVoice) && !otherSharedStarted,
  );
  if (meta.read_only || matched?.read_only) {
    const readOnlyAdmitted = Boolean(
      matched?.read_only === true
      && cleanUnchangedTree
      && readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head),
    );
    if (readOnlyAdmitted && (!matchedFinalized || sharedVoicesContinue)) {
      return { allowed: true, mode: 'resume', summary, lines: [] };
    }
    const why = !cleanUnchangedTree
      ? `working tree changed during read-only final verification (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing mutated read-only dispatch at ${summary.rounds}/${summary.cap}`
      : matchedFinalized
        ? `read-only final verification manifest ${manifestPath} already finalized round ${matched!.pass_id ?? matched!.id} at ${summary.rounds}/${summary.cap}`
        : `read-only manifest ${manifestPath} lacks an admitted read-only verification round and Captain authorization for ${rev.head.slice(0, 12)}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
  }
  const sameHeadConvStep9 = sameHeadConvStep9Early;
  const convAdmitted = matched?.convergence_mode === true || (meta.voices_only === true && sameHeadConvStep9);
  if (meta.convergence_mode === true && !convAdmitted) {
    const why = `convergence manifest ${manifestPath} lacks an admitted convergence round in ledger for ${rev.head.slice(0, 12)}`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
  }
  const hasAuthorizedReadOnlyStep9Manifest = !sameHeadConvStep9
    && summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true)
    && cleanUnchangedTree
    && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
  const isConvergenceManifest = convAdmitted || (meta.voices_only === true && summary.rounds > summary.cap && !hasAuthorizedReadOnlyStep9Manifest);
  if (isConvergenceManifest) {
    const effectiveRound = Math.max(summary.rounds, matched?.convergence_round ?? 0);
    const guard = checkActiveConvergenceGuard(cwd, env, {
      summary, ledger, prBody: opts.prBody ?? opts.hosted?.prBody,
      isSupersededStop: s => isSupersededCapRefusal(s as BranchRoundStop, rev, summary) || isActiveConvergenceSupersedingStop(s as BranchRoundStop, rev, summary, []),
      effectiveRound, cleanUnchangedTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
    });
    if (!guard.allowed) {
      const why = guard.reason ?? `active convergence round ${effectiveRound} blocked`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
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
  const nonConvOverCap = !isConvergenceManifest && summary.rounds > summary.cap;
  if ((!nonConvOverCap && ((matched && !matchedFinalized) || sharedVoicesContinue)) || (meta.voices_only && matchedVoice && sameStep9 && !voiceDone) || targetedManifestAllowed || (summary.rounds < summary.cap && !blockerCapRefusalAtHead)) return { allowed: true, mode: 'resume', summary, lines: [] };
  const why = matchedFinalized && isVoicesCall && !cleanUnchangedTree
    ? `working tree changed after round ${matched!.pass_id ?? matched!.id} finished (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing Step 11 voices on mutated tree at ${summary.rounds}/${summary.cap}`
    : matchedFinalized
      ? `manifest ${manifestPath} already finalized round ${matched!.pass_id ?? matched!.id} and branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap})`
      : `manifest ${manifestPath} is not an active admitted round and branch ${summary.branch} has reached the ${summary.cap}-round cap (${summary.rounds}/${summary.cap})`;
  return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
}

export function evaluateDispatchGate(cwd: string, env: Env = process.env, opts: DispatchGateOptions): DispatchGateResult | null {
  const includeRunPasses = opts.kind === 'pass' && !opts.voicesOnly && opts.nextStep !== 'voices' && opts.nextStep !== 'done' && opts.nextStep !== 'targeted';
  const effPrBody = opts.prBody ?? opts.hosted?.prBody;
  const summary = opts.summary ?? readBranchRoundSummary(cwd, env, { branch: opts.branch, prBody: effPrBody, base: opts.base, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last, includeRunPasses });
  if (!summary) return null;
  const rev = summary.revision;
  const ledger = readBranchRoundLedger(summary.file, rev.branch, rev.slug);
  const { retryable } = reconcileRounds(cwd, ledger, summary.review_log, rev, resolveStateRoot(env), opts.base);

  if (opts.auditOnly) return { allowed: true, mode: 'non-round', summary, lines: [] };

  const manifestFile = opts.manifestPath ?? (opts.out && fs.existsSync(path.join(opts.out, 'pass-manifest.json')) ? path.join(opts.out, 'pass-manifest.json') : undefined);
  const meta = readManifestMeta(manifestFile);
  if (meta && manifestFile) return checkManifestGate(cwd, env, summary, ledger, manifestFile, meta, opts);

  if (summary.unconsumed_starts.length > 0) {
    if (summary.rounds < summary.cap && isInFlightPass1Start(summary.records.length, summary.stops.length, summary.unconsumed_starts, rev.wtree, opts)) {
      const s = summary.unconsumed_starts[0]!;
      return {
        allowed: true, mode: 'normal', summary,
        lines: [`ACTIVE_REVIEW_START: ${s.token}[skill=${s.skill},wtree=${s.wtree.slice(0, 12)},started_at=${s.started_at}] (in-flight pass-1 start on unchanged tree; dispatch commands still require matching manifest or finished token)`],
      };
    }
    const lines = formatAmbiguousStartEscalation(summary);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }

  const activeCapRefusalAtHead = ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary));
  const blockerCapRefusalAtHead = summary.unresolved_blockers.length > 0
    && ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary) && s.unresolved_blockers.some(b => b && b !== '?::'));
  if ((opts.kind === 'plan' || opts.kind === 'pass') && opts.nextStep === 'done') {
    return { allowed: true, mode: 'non-round', summary, lines: summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : [] };
  }
  const ruledEditsAllowed = () => evaluateRuledEditsAt(cwd, env, summary, rev.head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped }).ok;
  if ((opts.kind === 'plan' || opts.kind === 'pass') && opts.nextStep === 'targeted' && (!activeCapRefusalAtHead || ruledEditsAllowed())) {
    return { allowed: true, mode: 'non-round', summary, lines: summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : [] };
  }
  if (opts.kind === 'render' && opts.role === 'targeted' && (!activeCapRefusalAtHead || ruledEditsAllowed())) {
    return { allowed: true, mode: 'non-round', summary, lines: [] };
  }
  const deferPlanVoicesToConv = opts.kind === 'plan' && opts.nextStep === 'voices' && opts.blockingOpen === true && !opts.postReview && summary.rounds >= summary.cap;
  if ((opts.voicesOnly || (opts.nextStep === 'voices' && !deferPlanVoicesToConv)) && opts.kind !== 'stage') {
    const authorizedReadOnlyVoices = !rev.dirty && rev.wtree === rev.tree
      && summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true)
      && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
    const voicesExtStop = isExternalStopLocked(summary, ledger, opts, authorizedReadOnlyVoices);
    const voicesLocalPermStop = ledger.stops.some(s => (authorizedReadOnlyVoices ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, ledger.stops, summary.records)) && !isSupersededCapRefusal(s, rev, supersededState(summary)));
    if (voicesExtStop || voicesLocalPermStop) {
      const why = voicesExtStop
        ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
        : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
      const lines = formatCapEscalation(summary, why);
      return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
    }
    if (opts.hosted?.hostedError) {
      const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: [why, ...formatCapEscalation(summary, why)] };
    }
    const hasConvStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.convergence_mode === true);
    const hasAuthorizedReadOnlyStep9 = !hasConvStep9
      && summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true)
      && !rev.dirty && rev.wtree === rev.tree
      && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
    if ((summary.rounds > summary.cap || hasConvStep9) && !hasAuthorizedReadOnlyStep9) {
      const guard = checkActiveConvergenceGuard(cwd, env, {
        summary, ledger, prBody: effPrBody,
        isSupersededStop: s => isSupersededCapRefusal(s as BranchRoundStop, rev, summary),
        effectiveRound: summary.rounds, cleanUnchangedTree: !rev.dirty && rev.wtree === rev.tree, externalStopLocked: voicesExtStop, hostedError: opts.hosted?.hostedError,
      });
      if (!guard.allowed) {
        const why = guard.reason ?? `active convergence round ${summary.rounds} blocked`;
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
      }
    }
    const hasStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.read_only_revoked && !isVoiceRecord(r));
    const voiceDone = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''));
    const activeVoice = (ledger.voice_slots ?? []).find(v => v.head === rev.head && v.tree === rev.tree);
    const sharedPending = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasPendingManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const sharedStarted = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasStartedManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const canCheckVoiceApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
    let voiceRuled: readonly RuledNote[] | null = null;
    let voiceGated: readonly GateDisposition[] | null = null;
    const stopClearedHere = (s: BranchRoundStop): boolean => {
      if (isSelfDeadlockCapRefusal(s, rev) || isSupersededCapRefusal(s, rev, supersededState(summary))) return true;
      const real = s.unresolved_blockers.filter(b => b && b !== '?::');
      if (real.length === 0) return s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree;
      if (!canCheckVoiceApprovals) return false;
      voiceRuled ??= readRuledNotes(cwd, env, summary.branch);
      voiceGated ??= readGateDispositions(cwd, env, summary.branch);
      return real.every(b => isFindingClosed(cwd, rev.head, b, voiceRuled!, voiceGated!));
    };
    const exactValidVoiceHead = summary.evidence.valid
      && summary.evidence.head === rev.head
      && summary.evidence.tree === rev.tree
      && summary.unresolved_blockers.length === 0
      && !rev.dirty
      && rev.wtree === rev.tree;
    const capRefusedHere = ledger.stops.some(s =>
      isActiveCapRefusalAt(s, rev, summary)
      && !(exactValidVoiceHead && (!!sharedPending || hasStep9) && !voiceDone && stopClearedHere(s)),
    );
    if (!capRefusedHere && hasStep9 && !voiceDone) {
      if (sharedStarted && opts.kind !== 'plan' && (!opts.out || !matchesAdmittedOut(opts.out, sharedStarted.out))) {
        const why = `an active Step-11 voices stage (${sharedStarted.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice fan-out`;
        return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
      }
      if (!activeVoice || !fs.existsSync(path.join(activeVoice.out, 'pass-manifest.json'))) return { allowed: true, mode: 'non-round', summary, lines: [] };
      if (opts.out && matchesAdmittedOut(opts.out, activeVoice.out)) return { allowed: true, mode: 'resume', summary, lines: [] };
      const why = `an active Step-11 voices pass (${activeVoice.out}) is already dispatched on ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)}; refusing duplicate voice fan-out`;
      return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
    }
  }

  const cleanTree = !rev.dirty && rev.wtree === rev.tree;
  if (opts.kind === 'render' && opts.out) {
    const activeRenderRound = summary.records.find(r => r.source === 'dispatch' && r.head === rev.head && r.tree === rev.tree && r.status === 'in_progress' && !r.completed_at && !!r.out && matchesAdmittedOut(opts.out, r.out) && fs.existsSync(path.join(r.out, 'pass-manifest.json')) && inspectDispatchRound(r).state === 'in_progress');
    if (activeRenderRound) {
      if (activeRenderRound.read_only) {
        if (cleanTree && readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head)) {
          return { allowed: true, mode: 'resume', summary, lines: [] };
        }
      } else if (isActiveConvergenceRoundRecord(activeRenderRound)) {
        const isSupForActive = (s: BranchRoundStop) => isSupersededCapRefusal(s, rev, supersededState(summary)) || isActiveConvergenceSupersedingStop(s, rev, summary, retryable);
        const rGuard = checkActiveConvergenceGuard(cwd, env, {
          summary, ledger, prBody: effPrBody,
          isSupersededStop: s => isSupForActive(s as BranchRoundStop),
          effectiveRound: Math.max(summary.rounds, activeRenderRound.convergence_round ?? summary.rounds),
          cleanUnchangedTree: cleanTree, externalStopLocked: isExternalStopLocked(summary, ledger, opts), hostedError: opts.hosted?.hostedError,
        });
        const renderCapBlocked = ledger.stops.some(s => s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupForActive(s));
        if (rGuard.allowed && !renderCapBlocked) return { allowed: true, mode: 'resume', summary, lines: [] };
      } else if (!activeCapRefusalAtHead) {
        return { allowed: true, mode: 'resume', summary, lines: [] };
      }
    }
  }
  const authorizedReadOnlyHead = opts.readOnly === true && summary.rounds >= summary.cap && cleanTree && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
  const externalStopLocked = isExternalStopLocked(summary, ledger, opts, authorizedReadOnlyHead);
  const localPermanentStopLocked = ledger.stops.some(s => (authorizedReadOnlyHead ? isHardPermanentStopLock(s) : isStopPermanentWithLedger(s, ledger.stops, summary.records)) && !isSupersededCapRefusal(s, rev, supersededState(summary)));
  if (externalStopLocked || localPermanentStopLocked) {
    const why = externalStopLocked
      ? 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)'
      : 'prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    const lines = formatCapEscalation(summary, why);
    return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
  }
  if (opts.hosted?.hostedError) {
    const why = `PR_HISTORY_UNAVAILABLE: hosted PR history check failed (${opts.hosted.hostedError})`;
    const esc = formatCapEscalation(summary, why);
    return { allowed: false, mode: 'blocked', summary, reason: summary.rounds >= summary.cap ? esc[0]! : why, lines: summary.rounds >= summary.cap ? esc : [why, ...esc] };
  }
  const failedSameRev = retryable.findLast(r => r.head === rev.head && r.tree === rev.tree && (!r.wtree || r.wtree === rev.wtree));
  const retryIsConv = Boolean(failedSameRev && isActiveConvergenceRoundRecord(failedSameRev));
  const isSupForRetry = (s: BranchRoundStop) => isSupersededCapRefusal(s, rev, supersededState(summary)) || (retryIsConv && isActiveConvergenceSupersedingStop(s, rev, summary, retryable));
  const finalizedHere = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !!r.completed_at)
    || ledger.stops.some(s => s.head === rev.head && s.tree === rev.tree && !isSupForRetry(s));
  const retryBlockerBlocked = summary.unresolved_blockers.length > 0
    && ledger.stops.some(s => s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupForRetry(s) && s.unresolved_blockers.some(b => b && b !== '?::'));
  if (failedSameRev && !finalizedHere && !retryBlockerBlocked && (opts.kind === 'pass' || opts.kind === 'plan')) {
    if (retryIsConv) {
      const effectiveRound = Math.max(summary.rounds, failedSameRev.convergence_round ?? LEGACY_FIXED_ROUND_CAP + 1);
      const guard = checkActiveConvergenceGuard(cwd, env, {
        summary, ledger, prBody: effPrBody,
        isSupersededStop: s => isSupForRetry(s as BranchRoundStop),
        effectiveRound, cleanUnchangedTree: cleanTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
      });
      if (!guard.allowed) {
        const lines = formatCapEscalation(summary, guard.reason);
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
    if (summary.rounds < summary.cap) {
      return { allowed: true, mode: 'retry-incomplete', summary, supersedes: failedSameRev.id, lines: [`ROUND_RETRY: superseding incomplete pass ${failedSameRev.pass_id ?? failedSameRev.id} on exact ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)} without consuming an extra round`] };
    }
  }
  if (summary.rounds < summary.cap && !blockerCapRefusalAtHead) return { allowed: true, mode: 'normal', summary, lines: summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : [] };

  const gateFCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
  const hasUnlocatedAtHead = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && r.unlocated_blocking)
    || hasUnlocatedVoiceBlockerAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), gateFCtx);
  const readOnlyAlreadyUsedHere = ledger.rounds.some(
    r => r.read_only === true && r.head === rev.head && r.tree === rev.tree && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
  );
  const latestSubForReadOnly = summary.records.filter(r => r.status === 'clean' || r.status === 'issues_found').at(-1);
  const priorBlockerRecs = summary.records.filter(r => r.blocking_open.some(b => b && b !== '?::'));
  const priorRecordBlockers = new Set(
    priorBlockerRecs
      .filter(r => r.head !== rev.head && r.tree !== rev.tree && SHA40.test(r.head) && isAncestor(cwd, r.head, rev.head))
      .flatMap(r => r.blocking_open)
      .filter(b => b && b !== '?::'),
  );
  const hasSameHeadStopBlocker = ledger.stops.some(s => {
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
    && readVoiceOpenBlockersAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), gateFCtx).length === 0
    && !hasSameHeadStopBlocker,
  );
  if (
    (opts.kind === 'plan' || opts.kind === 'pass')
    && opts.readOnly === true
    && opts.nextStep === 'full'
    && cleanTree
    && !opts.blockingOpen
    && (summary.unresolved_blockers.length === 0 || descendantOfPriorBlockerCommit)
    && !hasUnlocatedAtHead
    && (!blockerCapRefusalAtHead || descendantOfPriorBlockerCommit)
    && !summary.evidence.valid
    && !readOnlyAlreadyUsedHere
  ) {
    const auth = readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head);
    if (auth) {
      return {
        allowed: true,
        mode: 'read-only-verify',
        summary,
        lines: [
          `READ_ONLY_VERIFICATION: authorized head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} approval=${auth.id} by=${auth.by} (non-mutating final verification pass at rounds=${summary.rounds}/${summary.cap}; no fix round)`,
        ],
      };
    }
  }

  let convReason: string | undefined;
  let reversibleOptOut = false;
  if (!opts.postReview && !failedSameRev && ((opts.kind === 'plan') || (opts.kind === 'pass' && !opts.blockingOpen)) && !opts.voicesOnly) {
    const conv = evaluateLiveConvergenceGate(cwd, env, {
      summary,
      ledger,
      base: opts.base,
      prBody: effPrBody,
      prNumber: opts.hosted?.prNumber,
      hostedError: opts.hosted?.hostedError,
      isSupersededStop: s => isSupersededCapRefusal(s as BranchRoundStop, rev, summary),
    });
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
    if (deferPlanVoicesToConv) {
      const hasConvStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.convergence_mode === true);
      const hasAuthorizedReadOnlyStep9 = !hasConvStep9
        && summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.read_only === true)
        && cleanTree && Boolean(readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head));
      if ((summary.rounds > summary.cap || hasConvStep9) && !hasAuthorizedReadOnlyStep9) {
        const guard = checkActiveConvergenceGuard(cwd, env, {
          summary, ledger, prBody: effPrBody,
          isSupersededStop: s => isSupersededCapRefusal(s as BranchRoundStop, rev, summary),
          effectiveRound: summary.rounds, cleanUnchangedTree: cleanTree, externalStopLocked, hostedError: opts.hosted?.hostedError,
        });
        if (!guard.allowed) {
          const why = guard.reason ?? `active convergence round ${summary.rounds} blocked`;
          return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why), ...(conv.optedOut && conv.capMode.resolved !== 'invalid_fail_closed' ? { reversibleOptOut: true } : {}) };
        }
      }
      const hasStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.read_only_revoked && !isVoiceRecord(r));
      const voiceDone = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''));
      if (hasStep9 && !voiceDone && !activeCapRefusalAtHead) {
        return { allowed: true, mode: 'non-round', summary, lines: [] };
      }
    }
    if (conv.optedOut && conv.capMode.resolved !== 'invalid_fail_closed') reversibleOptOut = true;
    if (!conv.optedOut && !opts.blockingOpen) convReason = conv.reason;
  } else if (opts.kind === 'pass' && opts.blockingOpen) {
    convReason = '--blocking-open: fix open blockers before dispatching another pass';
  }

  const lines = formatCapEscalation(summary, convReason);
  return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines, ...(reversibleOptOut ? { reversibleOptOut: true } : {}) };
}

export function activeRunId(cwd: string): string | undefined {
  const read = readRunRecord(cwd);
  return read.kind === 'record' ? read.record.run : read.kind === 'legacy' ? read.run : undefined;
}

function activeOpenRunId(cwd: string): string | undefined {
  const read = readRunRecord(cwd);
  return read.kind === 'record' && read.record.state === 'open' ? read.record.run : undefined;
}

function isExplicitReversibleOptOut(env: Env, reason?: string): boolean {
  const cap = resolveReviewCapMode(env);
  if (cap.mode !== 'fixed2' || cap.resolved === 'invalid_fail_closed') return false;
  if (!reason) return true;
  if (/stop_retroactive_unlock_forbidden|persisted_rollback_active|invalid_fail_closed|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|convergence fail-closed|convergence stopped|retired|duplicate voice|already finalized|working tree changed|unconsumed unmatched|lacks an admitted/i.test(reason)) return false;
  return /PR_ROUND_CAP|review_cap_mode=fixed2|fixed2_opt_out|2-round|two-round|convergence rollback is active|rollback_active/i.test(reason);
}

function appendCapRefusalStop(ledger: BranchRoundLedger, summary: BranchRoundSummary, run?: string, reason?: string, reversibleOptOut = false): boolean {
  if (summary.rounds < summary.cap && (summary.unconsumed_starts.length > 0 || isAmbiguousStartReason(reason))) return false;
  const rev = summary.revision;
  const last = ledger.stops.at(-1);
  const transientRefusal = !reversibleOptOut && isTransientOrReversibleStopReason(reason);
  const lastTransient = Boolean(last && isTransientOrReversibleStop(last));
  const nextTransient = Boolean(reversibleOptOut) || transientRefusal;
  const lastPermanent = Boolean(last && isPermanentStopLock(last));
  const nextPermanent = isPermanentStopLock({
    source: 'cap-refusal', reason: reason ?? 'PR_ROUND_CAP', rounds: summary.rounds,
    ...(reversibleOptOut ? { reversible_opt_out: true as const } : {}),
    ...(transientRefusal ? { transient_refusal: true as const } : {}),
  });
  if (
    last
    && last.head === rev.head
    && last.tree === rev.tree
    && last.source === 'cap-refusal'
    && Boolean(last.reversible_opt_out) === Boolean(reversibleOptOut)
    && lastTransient === nextTransient
    && lastPermanent === nextPermanent
    && isAttemptScopedStopReason(last.reason) === isAttemptScopedStopReason(reason)
    && !isSupersededCapRefusal(last, rev, supersededState(summary))
    && JSON.stringify(last.unresolved_blockers) === JSON.stringify(summary.unresolved_blockers)
  ) return false;
  const maxExistingMs = Math.max(
    ledger.rounds.reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    summary.records.reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    ledger.stops.reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0),
  );
  const at = new Date(Math.max(Date.now(), maxExistingMs + 1)).toISOString();
  ledger.stops.push({
    at, run, head: rev.head, tree: rev.tree, rounds: summary.rounds, cap: summary.cap,
    reason: reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...summary.unresolved_blockers],
    evidence_paths: [...summary.preserved_evidence], source: 'cap-refusal',
    ...(reversibleOptOut ? { reversible_opt_out: true as const } : {}),
    ...(transientRefusal ? { transient_refusal: true as const } : {}),
  });
  return true;
}
function absorbExternalPrior(
  ledger: BranchRoundLedger,
  summary: BranchRoundSummary,
  priorRounds?: number,
  priorFull?: number,
  runOpts?: { pass?: number; last?: 'none' | 'full'; unmatchedRounds?: number; unmatchedFull?: number },
): boolean {
  const passedInRun = runOpts?.last === 'full' ? Math.max(0, runOpts.pass ?? 0) : 0;
  const effPriorR = Math.max(priorRounds ?? 0, priorFull ?? 0);
  const totalR = effPriorR > 0 ? effPriorR + passedInRun : 0;
  const totalF = (priorFull ?? 0) > 0 ? (priorFull ?? 0) + passedInRun : 0;
  const localFull = summary.records.filter(r => r.round_kind === 'full').length;
  const unmatchedF = Math.max(0, runOpts?.unmatchedFull ?? 0);
  const unmatchedR = Math.max(0, runOpts?.unmatchedRounds ?? 0, unmatchedF);
  const nextExtF = Math.max(ledger.external_prior_full ?? 0, Math.max(0, totalF - localFull), unmatchedF);
  const nextExtR = Math.max(ledger.external_prior_rounds ?? 0, nextExtF, Math.max(0, totalR - summary.records.length), unmatchedR);
  let dirty = false;
  if (nextExtR > (ledger.external_prior_rounds ?? 0)) { ledger.external_prior_rounds = nextExtR; dirty = true; }
  if (nextExtF > (ledger.external_prior_full ?? 0)) { ledger.external_prior_full = nextExtF; dirty = true; }
  return dirty;
}
export function recordExternalPrHistory(cwd: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; unmatchedRounds?: number; unmatchedFull?: number; hasStopLock?: boolean; hasHardStopLock?: boolean; authoritativeHardStopCheck?: boolean; pass?: number; last?: 'none' | 'full'; branch?: string } = {}): { ok: true } | { ok: false; error: string } {
  if (!((opts.priorRounds ?? 0) > 0 || (opts.priorFull ?? 0) > 0 || (opts.unmatchedRounds ?? 0) > 0 || (opts.unmatchedFull ?? 0) > 0 || opts.hasStopLock === true || opts.hasHardStopLock === true || (opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false))) return { ok: true };
  try {
    const held = withGateLock(cwd, () => {
      claimSlugForWrite(cwd, env);
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      let dirty = absorbExternalPrior(l, s, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last, unmatchedRounds: opts.unmatchedRounds, unmatchedFull: opts.unmatchedFull });
      if (opts.hasStopLock === true && !l.external_prior_stop_locked) { l.external_prior_stop_locked = true; dirty = true; }
      if (opts.hasHardStopLock === true && l.external_prior_hard_stop_locked !== true) { l.external_prior_hard_stop_locked = true; dirty = true; }
      else if (opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false && l.external_prior_hard_stop_locked === undefined) { l.external_prior_hard_stop_locked = false; dirty = true; }
      if (dirty) writeBranchRoundLedger(s.file, l);
      return { ok: true as const };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}
function setReconciledExternalPrior(
  cwd: string,
  env: Env,
  opts: { unmatchedRounds: number; unmatchedFull: number; hasStopLock?: boolean; hasHardStopLock?: boolean; authoritativeHardStopCheck?: boolean; clearLegacyStopLock?: boolean; branch?: string },
): { ok: true } | { ok: false; error: string } {
  try {
    const held = withGateLock(cwd, () => {
      claimSlugForWrite(cwd, env);
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      const nextExtF = Math.max(0, opts.unmatchedFull);
      const nextExtR = Math.max(0, opts.unmatchedRounds, nextExtF);
      const prevR = l.external_prior_rounds ?? 0;
      const prevF = l.external_prior_full ?? 0;
      const clearStop = opts.clearLegacyStopLock === true && opts.hasStopLock !== true && opts.hasHardStopLock !== true && l.external_prior_stop_locked === true && l.external_prior_hard_stop_locked !== true;
      const setHardFalse = opts.authoritativeHardStopCheck === true && opts.hasHardStopLock === false && l.external_prior_hard_stop_locked === undefined;
      const stopDirty = (opts.hasStopLock === true && !l.external_prior_stop_locked) || (opts.hasHardStopLock === true && l.external_prior_hard_stop_locked !== true) || setHardFalse || clearStop;
      if (nextExtR !== prevR || nextExtF !== prevF || stopDirty) {
        if (nextExtR > 0) l.external_prior_rounds = nextExtR;
        else delete l.external_prior_rounds;
        if (nextExtF > 0) l.external_prior_full = nextExtF;
        else delete l.external_prior_full;
        if (opts.hasStopLock === true) l.external_prior_stop_locked = true;
        else if (clearStop) { delete l.external_prior_stop_locked; delete l.external_prior_hard_stop_locked; }
        if (opts.hasHardStopLock === true) l.external_prior_hard_stop_locked = true;
        else if (setHardFalse && !clearStop) l.external_prior_hard_stop_locked = false;
        writeBranchRoundLedger(s.file, l);
      }
      return { ok: true as const };
    });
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
  const hasPrHistory = receiptRuns(body).length > 0 || Boolean(extractReceipt(body).receipt);
  if (!hasPrHistory) return { ok: true, updated: false };
  try {
    const held = withGateLock(cwd, () => {
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: true as const, updated: false };
      if (!fs.existsSync(s.file)) return { ok: true as const, updated: false };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      const fixRecords = s.records.filter(r => !r.read_only);
      const activeRun = opts.activeRun ?? activeOpenRunId(cwd);
      const localFullForOpenRun = activeRun
        ? fixRecords.filter(r => r.round_kind === 'full' && (!r.run || sameRun(r.run, activeRun))).length
        : 0;
      const ext = prExternalPriorRounds(body, {
        activeRun,
        passedInRun: localFullForOpenRun,
        localRecords: fixRecords,
        isAncestor: (a, d) => isAncestor(cwd, a, d),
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
        writeBranchRoundLedger(s.file, l);
        return { ok: true as const, updated: true };
      }
      return { ok: true as const, updated: false };
    });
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
      const projDir = path.join(resolveStateRoot(env), 'projects', loc.slug);
      return withReviewStartsLock(projDir, () => {
        const l = readBranchRoundLedger(loc.file, loc.branch, loc.slug);
        let retired = 0;
        const kept: BranchReviewRound[] = [];
        for (const r of l.rounds) {
          if (
            r.source === 'dispatch'
            && r.ledger
            && canonicalPath(r.ledger) === targetLedger
            && inspectDispatchRound(r).state === 'cancelled_zero_readers'
          ) {
            if (r.out) {
              const mfPath = path.join(r.out, 'pass-manifest.json');
              if (fs.existsSync(mfPath)) {
                const stillZero = withFileLock(mfPath, () => {
                  if (inspectDispatchRound(r).state !== 'cancelled_zero_readers') return false;
                  const parsed = JSON.parse(fs.readFileSync(mfPath, 'utf8')) as Record<string, unknown>;
                  if (parsed.log_starts && typeof parsed.log_starts === 'object' && Object.keys(parsed.log_starts as object).length > 0) return false;
                  parsed.retired_zero_readers = true;
                  const tmp = `${mfPath}.${process.pid}.${Date.now()}.tmp`;
                  fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
                  fs.renameSync(tmp, mfPath);
                  return true;
                });
                if (!stillZero) { kept.push(r); continue; }
              }
            }
            retired += 1;
            continue;
          }
          kept.push(r);
        }
        if (retired > 0) {
          l.rounds = kept;
          writeBranchRoundLedger(loc.file, l);
        }
        return { ok: true as const, retired };
      });
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

export function hydrateExternalPrHistory(cwd: string, base: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; branch?: string } = {}): { summary: BranchRoundSummary | null; priorRounds: number; priorFull: number; persistError?: string; hosted?: HostedPrSnapshot } {
  const prR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0), prF = opts.priorFull ?? 0;
  const s = readBranchRoundSummary(cwd, env, { ...opts, base });
  if (!s) return { summary: s, priorRounds: prR, priorFull: prF };
  const fixRecords = s.records.filter(r => !r.read_only);
  const ledger = readBranchRoundLedger(s.file, s.branch, s.slug);
  const hasStaleExtCandidate = (ledger.external_prior_rounds ?? 0) > 0 && fixRecords.length < s.cap;
  const openRun = activeOpenRunId(cwd);
  const rawPassed = opts.last === 'full' ? Math.max(0, Math.floor(opts.pass ?? 0)) : 0;
  const localFullForOpenRun = openRun
    ? fixRecords.filter(r => r.round_kind === 'full' && (!r.run || sameRun(r.run, openRun))).length
    : 0;
  const passedInRun = openRun ? Math.min(rawPassed, localFullForOpenRun) : 0;
  // Single pass-scoped hosted PR sweep (--state all), ALWAYS outside withGateLock
  const found = discoverOpenPrHistory(cwd, base, env, { activeRun: openRun, passedInRun, localRecords: fixRecords, localStops: ledger.stops });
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
  const clearLegacyStopLock = Boolean(
    found.authoritative && !found.hasStopLock && !found.hasHardStopLock && ledger.external_prior_stop_locked === true && ledger.external_prior_hard_stop_locked !== true
    && found.prBody && receiptRuns(found.prBody).some(r => r.mark === 'stop' && (isLegacyReasonlessCapStopReconciled(r, ledger.stops, fixRecords) || isTransientOrReversibleStop(r) || isAttemptScopedStopReason(r.reason))),
  );
  const persisted = (canAuthoritativelyReconcile || clearLegacyStopLock)
    ? setReconciledExternalPrior(cwd, env, { unmatchedRounds: canAuthoritativelyReconcile ? reconciledR : Math.max(prevExtR, found.unmatchedRounds), unmatchedFull: canAuthoritativelyReconcile ? reconciledF : Math.max(prevExtF, found.unmatchedFull), hasStopLock: found.hasStopLock, hasHardStopLock: found.hasHardStopLock, authoritativeHardStopCheck: found.authoritative, clearLegacyStopLock, branch: opts.branch })
    : recordExternalPrHistory(cwd, env, {
        priorRounds: effPriorR, priorFull: effPriorF,
        unmatchedRounds: found.unmatchedRounds, unmatchedFull: found.unmatchedFull,
        hasStopLock: found.hasStopLock, hasHardStopLock: found.hasHardStopLock,
        authoritativeHardStopCheck: found.authoritative,
        pass: opts.pass, last: opts.last, branch: opts.branch,
      });
  const nextR = fixRecords.length > 0 ? Math.max(prR, found.unmatchedRounds) : Math.max(prR, found.priorRounds);
  const nextF = fixRecords.length > 0 ? Math.max(prF, found.unmatchedFull) : Math.max(prF, found.priorFull);
  const summary = readBranchRoundSummary(cwd, env, {
    ...opts, base,
    ...(persisted.ok ? {} : { prBody: found.prBody, priorRounds: prR, priorFull: prF, unmatchedRounds: found.unmatchedRounds, unmatchedFull: found.unmatchedFull }),
  });
  return { summary, priorRounds: nextR, priorFull: nextF, hosted, ...(persisted.ok ? {} : { persistError: persisted.error }) };
}

export function recordCapRefusal(cwd: string, env: Env = process.env, opts: { run?: string; reason?: string; reversibleOptOut?: boolean; branch?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full' } = {}): BranchRoundSummary | null {
  const held = withGateLock(cwd, () => {
    claimSlugForWrite(cwd, env);
    const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last });
    if (!summary) return null;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    const extDirty = absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last });
    const reversibleOptOut = opts.reversibleOptOut !== undefined ? opts.reversibleOptOut === true : isExplicitReversibleOptOut(env, opts.reason);
    if (appendCapRefusalStop(ledger, summary, opts.run ?? activeRunId(cwd), opts.reason, reversibleOptOut) || extDirty) {
      writeBranchRoundLedger(summary.file, ledger);
    }
    return summary;
  });
  return held && 'code' in held ? null : held;
}

export function recordDispatchedRound(
  cwd: string,
  env: Env,
  opts: { out: string; passId: string; ledger: string; merged: string; base: string; run?: string; voicesOnly?: boolean; docsPrimary?: boolean; allVoices?: boolean; citation?: boolean; auditOnly?: boolean; postReview?: boolean; nextStep?: string; readOnly?: boolean; blockingOpen?: boolean; branch?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; hosted?: HostedPrSnapshot; prBody?: string },
): { ok: true; gate: DispatchGateResult; round?: BranchReviewRound } | { ok: false; gate: DispatchGateResult } {
  const held = withGateLock(cwd, () => {
    claimSlugForWrite(cwd, env);
    const gate = evaluateDispatchGate(cwd, env, {
      kind: 'pass', out: opts.out, passId: opts.passId,
      voicesOnly: opts.voicesOnly, auditOnly: opts.auditOnly, postReview: opts.postReview, nextStep: opts.nextStep, readOnly: opts.readOnly, blockingOpen: opts.blockingOpen, branch: opts.branch, base: opts.base,
      priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last,
      hosted: opts.hosted, prBody: opts.prBody,
    });
    if (!gate) return null;
    const summary = gate.summary;
    const rev = summary.revision;
    const ledger = readBranchRoundLedger(summary.file, rev.branch, rev.slug);
    const run = opts.run ?? activeRunId(cwd);

    if (!gate.allowed) {
      const extDirty = absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last });
      const skipPoisonOnValidHead = summary.evidence.valid
        && summary.evidence.head === rev.head
        && summary.evidence.tree === rev.tree
        && summary.unresolved_blockers.length === 0
        && !rev.dirty;
      const reversibleOptOut = gate.reversibleOptOut === true;
      if ((!skipPoisonOnValidHead && appendCapRefusalStop(ledger, summary, run, gate.reason, reversibleOptOut)) || extDirty) {
        writeBranchRoundLedger(summary.file, ledger);
      }
      return { ok: false as const, gate };
    }
    if (gate.mode === 'non-round') {
      if (opts.voicesOnly) {
        ledger.voice_slots ??= [];
        const outCanon = canonicalPath(opts.out);
        const existingSlot = ledger.voice_slots.find(v => v.head === rev.head && v.tree === rev.tree);
        if (!existingSlot) {
          ledger.voice_slots.push({ head: rev.head, tree: rev.tree, out: outCanon, pass_id: opts.passId, started_at: new Date().toISOString() });
          writeBranchRoundLedger(summary.file, ledger);
        } else if (!fs.existsSync(path.join(existingSlot.out, 'pass-manifest.json'))) {
          existingSlot.out = outCanon; existingSlot.pass_id = opts.passId; existingSlot.started_at = new Date().toISOString();
          writeBranchRoundLedger(summary.file, ledger);
        }
      }
      return { ok: true as const, gate };
    }
    if (gate.mode === 'resume') return { ok: true as const, gate };
    absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last });

    const outCanon = canonicalPath(opts.out);
    const ledgerCanon = canonicalPath(opts.ledger);
    const mergedCanon = canonicalPath(opts.merged);
    const maxStopMs = ledger.stops.reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0);
    const now = new Date(Math.max(Date.now(), maxStopMs + 1)).toISOString();
    const evidence = [path.join(outCanon, 'pass-manifest.json'), ledgerCanon, mergedCanon];

    if (gate.mode === 'retry-incomplete' && gate.supersedes) {
      const existing = ledger.rounds.find(r => r.id === gate.supersedes);
      if (existing) {
        existing.superseded_attempts ??= [];
        existing.superseded_attempts.push({ pass_id: existing.pass_id, out: existing.out, at: now, reason: 'incomplete_retry' });
        existing.pass_id = opts.passId; existing.out = outCanon; existing.ledger = ledgerCanon;
        existing.merged = mergedCanon; existing.run = run ?? existing.run;
        if (opts.docsPrimary) existing.docs_primary = true;
        if (opts.allVoices) existing.all_voices = true;
        if (opts.citation) existing.citation = true;
        existing.started_at = now; existing.status = 'in_progress';
        if (gate.convergenceRound) {
          existing.convergence_mode = true;
          existing.convergence_round = gate.convergenceRound;
          if (gate.convergenceApprovalId) existing.convergence_r4_approval = gate.convergenceApprovalId;
        }
        for (const p of evidence) if (!existing.evidence_paths.includes(p)) existing.evidence_paths.push(p);
        writeBranchRoundLedger(summary.file, ledger);
        return { ok: true as const, gate, round: existing };
      }
    }

    const readOnlyAuth = gate.mode === 'read-only-verify' ? readAuthorizedReadOnlyReview(cwd, env, rev.branch, rev.head) : null;
    const round: BranchReviewRound = {
      id: `dispatch:${rev.head.slice(0, 12)}:${rev.tree.slice(0, 12)}:${ledger.rounds.length + 1}:${randomUUID().slice(0, 8)}`,
      round_kind: 'full', source: 'dispatch', ...(opts.voicesOnly ? { voices_only: true as const } : {}),
      ...(opts.docsPrimary ? { docs_primary: true as const } : {}),
      ...(opts.allVoices ? { all_voices: true as const } : {}),
      ...(opts.citation ? { citation: true as const } : {}),
      ...(gate.mode === 'read-only-verify' ? { read_only: true as const, ...(readOnlyAuth ? { read_only_approval: readOnlyAuth.id } : {}) } : {}),
      ...(gate.mode === 'convergence-continue' && gate.convergenceRound ? { convergence_mode: true as const, convergence_round: gate.convergenceRound, ...(gate.convergenceApprovalId ? { convergence_r4_approval: gate.convergenceApprovalId } : {}) } : {}),
      ...(run ? { run } : {}), pass_id: opts.passId, out: outCanon, ledger: ledgerCanon, merged: mergedCanon,
      head: rev.head, tree: rev.tree, wtree: rev.wtree, base: opts.base,
      started_at: now, status: 'in_progress', blocking_open: [], evidence_paths: evidence,
    };
    ledger.rounds.push(round);
    writeBranchRoundLedger(summary.file, ledger);
    return { ok: true as const, gate, round };
  });

  if (!held || 'code' in held) {
    const fallback = readBranchRoundSummary(cwd, env, { branch: opts.branch });
    const reason = held && 'code' in held ? held.message : 'cannot lock branch review round ledger';
    if (!fallback) throw new Error(reason);
    return { ok: false, gate: { allowed: false, mode: 'blocked', summary: fallback, reason, lines: formatCapEscalation(fallback, reason) } };
  }
  return held;
}

export function recordBranchStop(
  cwd: string, env: Env,
  opts: { run: string; head: string; tree: string; passes: number; unresolvedBlockers: string[]; evidencePaths?: string[]; reason?: string; reversibleOptOut?: boolean; transientRefusal?: boolean; explicitHumanStop?: boolean; branch?: string },
): { ok: true; summary: BranchRoundSummary } | { ok: false; error: string } {
  try {
    const held = withGateLock(cwd, () => {
      claimSlugForWrite(cwd, env);
      const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!summary) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
      const now = new Date().toISOString(), head = opts.head.toLowerCase(), tree = opts.tree.toLowerCase();
      const paths = [...new Set([...summary.preserved_evidence, ...(opts.evidencePaths ?? [])])].sort();
      const totalRounds = Math.max(summary.rounds, opts.passes);
      for (let n = summary.rounds + 1; n <= totalRounds; n++) {
        ledger.rounds.push({ id: `stop:${opts.run}:${head.slice(0, 12)}:${n}`, round_kind: 'full', source: 'stop', run: opts.run, head, tree, started_at: now, completed_at: now, status: opts.unresolvedBlockers.length ? 'stopped' : 'clean', blocking_open: [...opts.unresolvedBlockers], evidence_paths: paths });
      }
      ledger.stops.push({ at: now, run: opts.run, head, tree, rounds: totalRounds, cap: BRANCH_ROUND_CAP, reason: opts.reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...new Set(opts.unresolvedBlockers)], evidence_paths: paths, source: 'stop', ...(opts.reversibleOptOut ? { reversible_opt_out: true as const } : {}), ...(opts.transientRefusal ? { transient_refusal: true as const } : {}), ...(opts.explicitHumanStop ? { explicit_human_stop: true as const } : {}) });
      writeBranchRoundLedger(summary.file, ledger);
      return { ok: true as const, summary: readBranchRoundSummary(cwd, env, { branch: opts.branch }) ?? summary };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

export function recordBranchReceiptRounds(
  cwd: string, env: Env,
  opts: { run?: string; head: string; tree: string; passes: number; base?: string; branch?: string },
): { ok: true } | { ok: false; error: string } {
  if (!Number.isInteger(opts.passes) || opts.passes <= 0) return { ok: true };
  try {
    const held = withGateLock(cwd, () => {
      claimSlugForWrite(cwd, env);
      const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!summary) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
      const head = opts.head.toLowerCase(), tree = opts.tree.toLowerCase(), now = new Date().toISOString();
      const already = summary.records.length;
      if (already >= opts.passes) return { ok: true as const };
      for (let i = already + 1; i <= opts.passes; i++) {
        ledger.rounds.push({ id: `receipt:${opts.run ?? 'anon'}:${head.slice(0, 12)}:${i}`, round_kind: 'full', source: 'receipt', ...(opts.run ? { run: opts.run } : {}), head, tree, base: opts.base, started_at: now, completed_at: now, status: 'clean', blocking_open: [], evidence_paths: [summary.file] });
      }
      writeBranchRoundLedger(summary.file, ledger);
      return { ok: true as const };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

export type CapStopCheck =
  | { blocked: false }
  | { blocked: true; reason: string; blockers: string[]; head: string; tree: string; evidence_paths: string[] };

export function unresolvedCapStopAt(
  cwd: string,
  env: Env,
  opts: { branch?: string; head: string; tree?: string; body?: string; base?: string; reviewTargeted?: ReviewTargeted; targetedReadHead?: string; productPatchId?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[] },
): CapStopCheck {
  const head = opts.head.toLowerCase();
  const tree = (opts.tree ?? git(cwd, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]) ?? '').toLowerCase();
  const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch, head, prBody: opts.body, base: opts.base });
  const effectiveBranch = summary?.branch ?? opts.branch;
  const canReadApprovals = summary
    ? hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env)
    : hasApprovalsSource(resolveStateRoot(env), resolveSlug(cwd, env), resolveBranchName(cwd, opts.branch), env);
  let ruledCache: readonly RuledNote[] | null = null;
  let gatedCache: readonly GateDisposition[] | null = null;
  const getRuled = () => (ruledCache ??= canReadApprovals ? readRuledNotes(cwd, env, effectiveBranch) : []);
  const getGated = () => (gatedCache ??= canReadApprovals ? readGateDispositions(cwd, env, effectiveBranch) : []);

  if (summary) {
    if (summary.external_prior_hard_stop_locked === true) {
      return {
        blocked: true,
        reason: `permanent external PR stop lock on ${summary.branch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (prior PR hard stop; stop_retroactive_unlock_forbidden)`,
        blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
      };
    }
    const stopRev = { head, tree: tree || summary.revision.tree };
    const permanentStop = summary.stops
      .filter(s => isHardPermanentStopLock(s) && !isSupersededCapRefusal(s, stopRev, supersededState(summary)))
      .at(-1);
    const latestStop = permanentStop ?? summary.stops
      .filter(s => (s.head === head || (tree && s.tree === tree)) && !isSupersededCapRefusal(s, stopRev, supersededState(summary)))
      .at(-1);
    const latestIsPermanent = Boolean(permanentStop);
    const cleanAfterStop = !latestIsPermanent && Boolean(latestStop) && summary.records.some(
      r => isCleanWithoutOpen(r, summary.records) && r.head === head && (!tree || r.tree === tree)
        && Date.parse(r.completed_at ?? r.started_at) >= Date.parse(latestStop!.at),

    );
    if (latestStop && !cleanAfterStop) {
      const stopRealBlockers = latestStop.unresolved_blockers.filter(b => b && b !== '?::');
      const stopHadLegacyPlaceholder = latestStop.unresolved_blockers.includes('?::');
      const openFromStop = stopRealBlockers.length
        ? stopRealBlockers.filter(b => !isFindingClosed(cwd, head, b, getRuled(), getGated()))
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
        && summary.records.some(r => r.head === head && (!tree || r.tree === tree) && (r.status === 'clean' || r.status === 'issues_found'));
      const exactEvidenceValid = summary.evidence.valid && summary.evidence.head.toLowerCase() === head;
      if (latestIsPermanent) {
        return {
          blocked: true,
          reason: `permanent stop lock on ${summary.branch} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${latestStop.reason}; stop_retroactive_unlock_forbidden)`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      if ((latestStop.source === 'cap-refusal' || (stopHadLegacyPlaceholder && summary.rounds >= summary.cap)) && !exactEvidenceValid && !allStopBlockersDispositioned) {
        const ruledClear = checkRuledEditsCapClear(cwd, env, summary, head, tree, opts);
        if (!ruledClear.cleared) {
          return {
            blocked: true,
            reason: ruledClear.reason ?? `branch ${summary.branch} hit the ${latestStop.cap}-round cap at ${head.slice(0, 12)}/${tree.slice(0, 12)} with no valid clean review on this exact revision; park for human review`,
            blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
          };
        }
      }
    }
    if (summary.rounds >= summary.cap) {
      const recsAtHead = summary.records.filter(r =>
        (r.head === head || (tree && r.tree === tree))
        && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'),
      );
      const lastCleanIdx = recsAtHead.findLastIndex(r => isCleanWithoutOpen(r, summary.records));
      const postCleanAtHead = recsAtHead.slice(Math.max(0, lastCleanIdx + 1));
      const fCtx = { stateRoot: resolveStateRoot(env), cwd, base: opts.base };
      const voiceBlockersAtHead = readVoiceOpenBlockersAt(summary.review_log, { head, tree: tree || summary.revision.tree }, c => resolveCommit(cwd, c, ''), fCtx);
      const openAtHead = [...new Set([...postCleanAtHead.flatMap(r => r.blocking_open), ...voiceBlockersAtHead])]
        .filter(b => b && b !== '?::')
        .filter(b => !isFindingClosed(cwd, head, b, getRuled(), getGated()));
      if (openAtHead.length > 0) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved blocking findings at ${head.slice(0, 12)}: ${openAtHead.join(', ')}`,
          blockers: openAtHead, head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const unlocatedAtHead = Boolean(
        postCleanAtHead.some(r => r.unlocated_blocking)
        || hasUnlocatedVoiceBlockerAt(summary.review_log, { head, tree: tree || summary.revision.tree }, c => resolveCommit(cwd, c, ''), fCtx),
      );
      if (unlocatedAtHead) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved unlocated blocking finding(s) at ${head.slice(0, 12)}; log file-scoped finding ids or park for human review`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const hasValidExactHead = summary.evidence.valid && summary.evidence.head.toLowerCase() === head;
      const revokedMap = new Map<string, { head: string; tree: string; at?: string }>();
      for (const r of summary.records) {
        if (!r.read_only_revoked) continue;
        const k = `${r.head.toLowerCase()}:${r.tree}`;
        const at = r.completed_at ?? r.started_at;
        const prev = revokedMap.get(k);
        if (!prev || (at && (!prev.at || Date.parse(at) > Date.parse(prev.at)))) {
          revokedMap.set(k, { head: r.head.toLowerCase(), tree: r.tree, at });
        }
      }
      for (const p of summary.revoked_read_only_points ?? []) {
        const k = `${p.head.toLowerCase()}:${p.tree}`;
        const prev = revokedMap.get(k);
        if (!prev || (p.at && (!prev.at || Date.parse(p.at) > Date.parse(prev.at)))) {
          revokedMap.set(k, { head: p.head.toLowerCase(), tree: p.tree, at: p.at });
        }
      }
      const isSupersedingValidRound = (r: BranchReviewRound, p: { head: string; tree: string; at?: string }): boolean => {
        if (r.read_only_revoked || !SHA40.test(r.head)) return false;
        const isValidR = isCleanWithoutOpen(r, summary.records)
          || (canReadApprovals && isRuledDispositionedRound(cwd, r.head, r, getRuled(), getGated(), summary.records));
        if (!isValidR) return false;
        const rHead = r.head.toLowerCase();
        if (!isAncestor(cwd, rHead, head)) return false;
        if (rHead === p.head) {
          if (tree && p.head === head && r.tree !== tree) return false;
          const rAt = Date.parse(r.completed_at ?? r.started_at);
          const pAt = p.at ? Date.parse(p.at) : NaN;
          return Number.isFinite(rAt) && Number.isFinite(pAt) ? rAt > pAt : false;
        }
        return SHA40.test(p.head) && isAncestor(cwd, p.head, rHead);
      };
      const hasRevokedReadOnly = !hasValidExactHead && [...revokedMap.values()].some(p => {
        const applies = p.head === head || (SHA40.test(p.head) && isAncestor(cwd, p.head, head));
        if (!applies) return false;
        return !summary.records.some(r => isSupersedingValidRound(r, p));
      });
      if (hasRevokedReadOnly) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} read-only verification approval for ${head.slice(0, 12)} was revoked or missing; park for human review`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
    }
  }

  if (opts.body) {
    const runs = receiptRuns(opts.body);
    const current = extractReceipt(opts.body).receipt;
    const permBodyStop = runs.filter(r => r.mark === 'stop' && isHardPermanentStopLock({ source: 'stop', mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop })).at(-1);
    if (permBodyStop) {
      return {
        blocked: true,
        reason: `permanent PR stop lock on ${effectiveBranch ?? 'PR'} at ${head.slice(0, 12)}/${tree.slice(0, 12)} (${permBodyStop.reason ?? 'PR stop'}; stop_retroactive_unlock_forbidden)`,
        blockers: [], head, tree, evidence_paths: summary?.preserved_evidence ?? [],
      };
    }
    const stopAtHead = runs.filter(r => r.mark === 'stop' && typeof r.head === 'string' && r.head.toLowerCase() === head).at(-1);
    if (stopAtHead && (stopAtHead.review_loop?.blocking_found ?? 0) > 0) {
      const hasRuled = (current?.ruled_notes?.length ?? 0) > 0 || getRuled().some(n => isAncestor(cwd, n.head, head));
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
  }
  return { blocked: false };
}

const IDLE_READER_STATES = new Set(['planned', 'collected', 'failed']);
const CANCELLED_IDLE_READER_STATES = new Set(['planned', 'rendered', 'collected', 'failed']);
const UNDISPATCHED_READER_STATES = new Set(['planned', 'rendered']);

function checkManifestForActiveOrBound(
  outDir: string,
  tokenLower: string,
  mode: 'live' | 'cancelled_zero' | 'historical_superseded' = 'live',
): string | null {
  const mf = path.join(outDir, 'pass-manifest.json');
  if (!fs.existsSync(mf)) return null;
  let parsed: { log_starts?: Record<string, unknown>; readers?: Array<{ state?: string; quarantined?: unknown; superseded_by?: unknown }> };
  try { parsed = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { return `manifest ${mf} is unreadable or corrupt (unknown reader state)`; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return `manifest ${mf} is malformed (unknown reader state)`;
  if (parsed.log_starts && typeof parsed.log_starts === 'object'
    && Object.values(parsed.log_starts).some(v => typeof v === 'string' && v.trim().toLowerCase() === tokenLower)) {
    return `token ${tokenLower} is bound to pass manifest ${mf} (live/dispatched round)`;
  }
  if (mode === 'historical_superseded') return null;
  if (!Array.isArray(parsed.readers)) {
    return `manifest ${mf} lacks a readers array (unknown reader state)`;
  }
  const idleStates = mode === 'cancelled_zero' ? CANCELLED_IDLE_READER_STATES : IDLE_READER_STATES;
  if (parsed.readers.some(r => {
    if (!r || typeof r !== 'object' || typeof r.state !== 'string') return true;
    if (r.quarantined || r.superseded_by) return false;
    return !idleStates.has(r.state);
  })) {
    return `active reader (or unknown reader state) exists in pass manifest ${mf}`;
  }
  return null;
}

function manifestHasDispatchedReader(outDir: string): boolean | 'unreadable' {
  const mf = path.join(outDir, 'pass-manifest.json');
  if (!fs.existsSync(mf)) return 'unreadable';
  let parsed: { readers?: unknown };
  try { parsed = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { return 'unreadable'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.readers)) return 'unreadable';
  return parsed.readers.some((r: unknown) => {
    if (!r || typeof r !== 'object' || typeof (r as { state?: unknown }).state !== 'string') return true;
    return !UNDISPATCHED_READER_STATES.has((r as { state: string }).state);
  });
}

interface ManifestVoiceSummary {
  started: boolean;
  requiredRows: number;
  voiceStartMs: number | null;
  latestActivityMs: number | null;
}

function parseManifestTimestamp(v: unknown): number {
  if (typeof v === 'string') return Date.parse(v);
  if (v && typeof v === 'object' && typeof (v as { at?: unknown }).at === 'string') {
    return Date.parse((v as { at: string }).at);
  }
  return NaN;
}

function inspectManifestVoices(outDir: string): ManifestVoiceSummary | 'unreadable' {
  const mf = path.join(outDir, 'pass-manifest.json');
  if (!fs.existsSync(mf)) return 'unreadable';
  let parsed: { readers?: unknown; sweeps?: Record<string, { start?: unknown; end?: unknown; history?: unknown[] }> };
  try { parsed = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { return 'unreadable'; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.readers)) return 'unreadable';
  let started = false;
  let sweepStartMs: number | null = null;
  let readerStartMs: number | null = null;
  let latestActivityMs: number | null = null;
  const noteActivity = (ms: number) => {
    if (Number.isFinite(ms) && (latestActivityMs === null || ms > latestActivityMs)) latestActivityMs = ms;
  };
  const vs = parsed.sweeps?.voices;
  if (vs && (vs.start || vs.end || (Array.isArray(vs.history) && vs.history.length > 0))) {
    started = true;
    const sMs = parseManifestTimestamp(vs.start);
    const eMs = parseManifestTimestamp(vs.end);
    if (Number.isFinite(sMs)) { sweepStartMs = sMs; noteActivity(sMs); }
    noteActivity(eMs);
    if (Array.isArray(vs.history)) {
      for (const h of vs.history) {
        if (!h || typeof h !== 'object') continue;
        const hh = h as { start?: unknown; end?: unknown };
        const hs = parseManifestTimestamp(hh.start);
        const he = parseManifestTimestamp(hh.end);
        if (Number.isFinite(hs) && sweepStartMs === null) sweepStartMs = hs;
        noteActivity(hs);
        noteActivity(he);
      }
    }
  }
  let voiceRowCount = 0;
  for (const r of parsed.readers) {
    if (!r || typeof r !== 'object') return 'unreadable';
    const rr = r as {
      stage?: unknown; state?: unknown; role?: unknown; path?: unknown; output?: unknown;
      quarantined?: unknown; superseded_by?: unknown; slice?: unknown; state_at?: unknown;
    };
    if (rr.stage !== 'voices') continue;
    if (typeof rr.state !== 'string') return 'unreadable';
    const dispatched = !UNDISPATCHED_READER_STATES.has(rr.state) || Boolean(rr.path) || Boolean(rr.output) || Boolean(rr.quarantined);
    if (!dispatched) continue;
    started = true;
    const stMs = parseManifestTimestamp(rr.state_at);
    if (Number.isFinite(stMs)) {
      noteActivity(stMs);
      if (!rr.quarantined && !rr.superseded_by && (readerStartMs === null || stMs < readerStartMs)) readerStartMs = stMs;
    }
    const isPrimarySlice = !rr.slice || (typeof rr.slice === 'object' && (rr.slice as { index?: unknown }).index === 1);
    const logsVoiceRow = rr.role === undefined || rr.role === 'adversarial-native' || rr.role === 'outside-voice' || rr.role === 'codex';
    if (!rr.quarantined && !rr.superseded_by && isPrimarySlice && logsVoiceRow) {
      voiceRowCount += 1;
    }
  }
  return {
    started,
    requiredRows: started ? Math.max(1, voiceRowCount) : 0,
    voiceStartMs: sweepStartMs ?? readerStartMs,
    latestActivityMs,
  };
}

function countLoggedVoicesBeforeStart(
  cwd: string,
  reviewLog: string,
  rev: ExactRevision,
  startedAtMs: number,
  minStartedMs?: number,
): number {
  if (!fs.existsSync(reviewLog)) return 0;
  let text = '';
  try { text = fs.readFileSync(reviewLog, 'utf8'); } catch { return 0; }
  let count = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    if (row.via !== 'ship' || isAbortStartAuditRow(row)) continue;
    if (row.skill !== 'adversarial-review' && row.skill !== 'codex-review' && row.skill !== 'edge-case-audit') continue;
    if (row.completed === false) continue;
    if (row.status !== 'clean' && row.status !== 'issues_found' && row.status !== 'issues_open') continue;
    const resolved = resolveCommit(cwd, typeof row.commit_full === 'string' ? row.commit_full : typeof row.commit === 'string' ? row.commit : '', '');
    const rowTree = (typeof row.tree === 'string' && row.tree ? row.tree : resolved.tree).toLowerCase();
    if (resolved.head !== rev.head || (rowTree && rowTree !== rev.tree)) continue;
    const ts = Date.parse(typeof row.timestamp === 'string' ? row.timestamp : '');
    if (Number.isFinite(ts) && ts < startedAtMs && (minStartedMs === undefined || ts >= minStartedMs - 5_000)) {
      count += 1;
    }
  }
  return count;
}

function checkBudgetTreeForToken(budgetMarker: string, tokenLower: string): string | null {
  if (!fs.existsSync(budgetMarker)) return null;
  let ptr: unknown;
  try { ptr = JSON.parse(fs.readFileSync(budgetMarker, 'utf8')); } catch {
    return `ship-budget marker ${budgetMarker} is corrupt or unreadable (unknown state)`;
  }
  if (!ptr || typeof ptr !== 'object' || Array.isArray(ptr) || typeof (ptr as Record<string, unknown>).ledger !== 'string' || !(ptr as { ledger: string }).ledger.trim()) {
    return `ship-budget marker ${budgetMarker} is malformed (unknown state)`;
  }
  const rootLedger = (ptr as { ledger: string }).ledger.trim();
  if (!fs.existsSync(rootLedger)) return null;
  const queue: string[] = [rootLedger];
  const seen = new Set<string>();
  const nodes: Array<{ cap?: unknown; mode?: unknown; closed_at?: unknown; reservations: unknown[] }> = [];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const key = canonicalPath(file);
    if (seen.has(key)) continue;
    seen.add(key);
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
      return `ship-budget ledger ${file} is corrupt or unreadable (unknown state)`;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return `ship-budget ledger ${file} is malformed (unknown state)`;
    }
    const bl = raw as {
      cap?: unknown; mode?: unknown; closed_at?: unknown;
      reservations?: unknown; handoffs?: unknown; parent?: unknown;
    };
    if (!Array.isArray(bl.reservations) || (bl.handoffs !== undefined && !Array.isArray(bl.handoffs))) {
      return `ship-budget ledger ${file} has invalid schema (unknown state)`;
    }
    nodes.push({ cap: bl.cap, mode: bl.mode, closed_at: bl.closed_at, reservations: bl.reservations });
    if (bl.parent !== undefined && bl.parent !== null) {
      if (typeof bl.parent !== 'object' || Array.isArray(bl.parent)) return `ship-budget ledger ${file} has invalid parent reference (unknown state)`;
      const pLedger = (bl.parent as { ledger?: unknown }).ledger;
      if (typeof pLedger === 'string' && pLedger.trim()) queue.push(pLedger.trim());
    }
    if (Array.isArray(bl.handoffs)) {
      for (const h of bl.handoffs) {
        if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
        const children = (h as { child_ledgers?: unknown }).child_ledgers;
        if (children !== undefined && !Array.isArray(children)) return `ship-budget ledger ${file} has invalid handoffs schema (unknown state)`;
        if (Array.isArray(children)) {
          for (const child of children) if (typeof child === 'string' && child.trim()) queue.push(child.trim());
        }
      }
    }
  }
  const hasActiveCappedRun = nodes.some(bl => bl.cap !== null && bl.mode !== 'observe' && !bl.closed_at);
  if (hasActiveCappedRun) {
    for (const bl of nodes) {
      if (bl.cap === null || bl.mode === 'observe') continue;
      const hit = bl.reservations.some((res: unknown) => {
        if (!res || typeof res !== 'object' || Array.isArray(res)) return false;
        const r = res as { token?: unknown; starts?: unknown };
        if (typeof r.token === 'string' && r.token.trim().toLowerCase() === tokenLower) return true;
        return Array.isArray(r.starts) && r.starts.some((st: unknown) =>
          !!st && typeof st === 'object' && typeof (st as { token?: unknown }).token === 'string'
          && (st as { token: string }).token.trim().toLowerCase() === tokenLower);
      });
      if (hit) return `start token ${tokenLower} is bound to an active capped ship-budget reservation`;
    }
  }
  return null;
}

function scanReviewLogForAbortToken(
  reviewLog: string,
  tokenLower: string,
  rev: ExactRevision,
  skill: string,
  startedAt: string,
): { ok: true; alreadyAudited: boolean } | { ok: false; error: string } {
  let alreadyAudited = false;
  if (!fs.existsSync(reviewLog)) return { ok: true, alreadyAudited: false };
  let logText = '';
  try { logText = fs.readFileSync(reviewLog, 'utf8'); } catch {
    return { ok: false, error: `review log ${reviewLog} is unreadable (unknown state)` };
  }
  for (const line of logText.split('\n')) {
    if (!line.toLowerCase().includes(tokenLower)) continue;
    let parsedRow: Record<string, unknown> | null = null;
    try { parsedRow = JSON.parse(line) as Record<string, unknown>; } catch { parsedRow = null; }
    const matchingAbort = Boolean(
      parsedRow && isAbortStartAuditRow(parsedRow)
      && parsedRow.skill === skill
      && parsedRow.aborted_started_at === startedAt
      && typeof parsedRow.aborted_token === 'string' && parsedRow.aborted_token.trim().toLowerCase() === tokenLower
      && parsedRow.commit_full === rev.head && parsedRow.tree === rev.tree && parsedRow.wtree === rev.wtree,
    );
    if (!matchingAbort) return { ok: false, error: `start token ${tokenLower} is already referenced in ${reviewLog}` };
    alreadyAudited = true;
  }
  return { ok: true, alreadyAudited };
}

function checkAllLedgerManifests(ledger: BranchRoundLedger, tokenLower: string): string | null {
  for (const r of ledger.rounds) {
    const cancelledZero = inspectDispatchRound(r).state === 'cancelled_zero_readers';
    if (r.out) {
      const err = checkManifestForActiveOrBound(r.out, tokenLower, cancelledZero ? 'cancelled_zero' : 'live');
      if (err) return err;
    }
    for (const sup of r.superseded_attempts ?? []) {
      if (sup.out) {
        const err = checkManifestForActiveOrBound(sup.out, tokenLower, 'historical_superseded');
        if (err) return err;
      }
    }
  }
  for (const v of ledger.voice_slots ?? []) {
    if (v.out) {
      const err = checkManifestForActiveOrBound(v.out, tokenLower, 'live');
      if (err) return err;
    }
  }
  return null;
}

function readStrictLedgerForAbort(file: string, rev: ExactRevision): { ok: true; ledger: BranchRoundLedger } | { ok: false; error: string } {
  if (!fs.existsSync(file)) return { ok: true, ledger: { v: 1, branch: rev.branch, slug: rev.slug, updated_at: '', rounds: [], stops: [] } };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.rounds)
      || !Array.isArray(parsed.stops) || (parsed.voice_slots !== undefined && !Array.isArray(parsed.voice_slots))) {
      throw new Error('bad ledger');
    }
    return { ok: true, ledger: parsed as BranchRoundLedger };
  } catch {
    return { ok: false, error: `branch round ledger ${file} is corrupt or unreadable (unknown state)` };
  }
}

function checkActiveOrUnloggedDispatchesForAbort(
  cwd: string,
  ledger: BranchRoundLedger,
  reviewLog: string,
  rev: ExactRevision,
  stateRoot: string,
  startedAtMs: number,
): string | null {
  const { records: reconciled, retryable } = reconcileRounds(cwd, ledger, reviewLog, rev, stateRoot);
  const activeRetryable = retryable.find(r => {
    const rStartMs = Date.parse(r.started_at);
    return (r.head === rev.head && r.tree === rev.tree) || !Number.isFinite(rStartMs) || rStartMs >= startedAtMs - 5_000;
  });
  if (activeRetryable) {
    return `incomplete retryable dispatch ${activeRetryable.pass_id ?? activeRetryable.id} exists on ${rev.head.slice(0, 12)} (readers already dispatched)`;
  }
  const liveInProgress = reconciled.find(r => r.status === 'in_progress' && inspectDispatchRound(r).state !== 'cancelled_zero_readers');
  if (liveInProgress) {
    return `live in-progress round ${liveInProgress.pass_id ?? liveInProgress.id} exists on branch ${rev.branch}`;
  }
  for (const r of ledger.rounds) {
    if (r.source !== 'dispatch' || r.head !== rev.head || r.tree !== rev.tree) continue;
    if (inspectDispatchRound(r).state === 'cancelled_zero_readers') continue;
    const rec = reconciled.find(x => x.id === r.id);
    const rStartMs = Date.parse(r.started_at);
    const recDoneMs = rec?.completed_at ? Date.parse(rec.completed_at) : NaN;
    const loggedBeforeStart = Boolean(
      rec && rec.evidence_paths.includes(reviewLog)
      && (rec.status === 'clean' || rec.status === 'issues_found')
      && Number.isFinite(recDoneMs) && recDoneMs < startedAtMs
      && Number.isFinite(rStartMs) && rStartMs < startedAtMs && recDoneMs >= rStartMs - 5_000,
    );
    if (loggedBeforeStart) {
      if (!r.voices_only && r.out) {
        const mv = inspectManifestVoices(r.out);
        if (mv === 'unreadable') {
          return `shared Step 9+11 manifest for ${r.pass_id ?? r.id} is unreadable (unknown voice reader state)`;
        }
        if (mv.started) {
          if ((mv.voiceStartMs !== null && mv.voiceStartMs >= startedAtMs - 5_000) || (mv.latestActivityMs !== null && mv.latestActivityMs >= startedAtMs - 5_000)) {
            return `shared Step 9+11 manifest ${r.pass_id ?? r.id} has concurrent Step 11 voice activity on ${rev.head.slice(0, 12)}`;
          }
          const voiceFloorMs = mv.voiceStartMs !== null ? Math.max(rStartMs, mv.voiceStartMs) : rStartMs;
          const loggedVoices = countLoggedVoicesBeforeStart(cwd, reviewLog, rev, startedAtMs, voiceFloorMs);
          if (loggedVoices < mv.requiredRows) {
            return `shared Step 9+11 manifest ${r.pass_id ?? r.id} already dispatched Step 11 voice readers (${loggedVoices}/${mv.requiredRows} logged) on ${rev.head.slice(0, 12)} without matching completed voice rows before start`;
          }
        }
      }
      continue;
    }
    if (r.status !== 'in_progress' && !r.out && r.completed_at && Number.isFinite(Date.parse(r.completed_at)) && Date.parse(r.completed_at) < startedAtMs && Number.isFinite(rStartMs) && rStartMs < startedAtMs) {
      continue;
    }
    if (!Number.isFinite(rStartMs) || rStartMs >= startedAtMs - 5_000) {
      return `unlogged or concurrent dispatch ${r.pass_id ?? r.id} exists on ${rev.head.slice(0, 12)}`;
    }
    if (!r.out || manifestHasDispatchedReader(r.out) !== false) {
      return `unlogged dispatch ${r.pass_id ?? r.id} on ${rev.head.slice(0, 12)} already dispatched readers`;
    }
  }
  for (const v of ledger.voice_slots ?? []) {
    if (v.head !== rev.head || v.tree !== rev.tree) continue;
    const vStartMs = Date.parse(v.started_at);
    if (!Number.isFinite(vStartMs) || vStartMs >= startedAtMs - 5_000) {
      return `concurrent or unlogged voice slot exists on ${rev.head.slice(0, 12)}`;
    }
    const mv = v.out ? inspectManifestVoices(v.out) : 'unreadable';
    if (mv === 'unreadable') {
      if (countLoggedVoicesBeforeStart(cwd, reviewLog, rev, startedAtMs, vStartMs) < 1) {
        return `unlogged voice slot on ${rev.head.slice(0, 12)} has unreadable manifest`;
      }
      continue;
    }
    if (mv.started) {
      if ((mv.voiceStartMs !== null && mv.voiceStartMs >= startedAtMs - 5_000) || (mv.latestActivityMs !== null && mv.latestActivityMs >= startedAtMs - 5_000)) {
        return `concurrent voice slot activity exists on ${rev.head.slice(0, 12)}`;
      }
      const slotFloorMs = mv.voiceStartMs !== null ? Math.max(vStartMs, mv.voiceStartMs) : vStartMs;
      const loggedVoices = countLoggedVoicesBeforeStart(cwd, reviewLog, rev, startedAtMs, slotFloorMs);
      if (loggedVoices < mv.requiredRows) {
        return `unlogged voice slot on ${rev.head.slice(0, 12)} already dispatched readers (${loggedVoices}/${mv.requiredRows} logged)`;
      }
    }
  }
  return null;
}

/**
 * Supported fail-closed release for a uniquely proven unused 0-reader orphan start token
 * (.review-starts/<token>.json). Appends an immutable via:"abort-start" audit record before
 * unlinking the start file; refuses on unknown/corrupt state, dirty/stale tree or head,
 * bound/active readers, or active capped budget reservation.
 */
export function abortUnusedReviewStart(
  cwd: string,
  token: string,
  reason: string,
  env: Env = process.env,
): { ok: true; line: string } | { ok: false; error: string } {
  const cleanTok = token.trim().toLowerCase();
  const cleanReason = reason.trim();
  if (!START_UUID.test(cleanTok)) return { ok: false, error: `ABORT_START_REFUSED: invalid start token UUID '${token.trim()}'` };
  if (!cleanReason || cleanReason.length > 200 || /[\r\n]/.test(cleanReason)) return { ok: false, error: 'ABORT_START_REFUSED: --reason must be a single line (1..200 chars)' };
  const held = withGateLock(cwd, () => {
    const rev = readExactRevision(cwd, env);
    if (!rev) return { ok: false as const, error: 'ABORT_START_REFUSED: unable to resolve exact git revision (unknown state)' };
    if (rev.dirty || rev.wtree !== rev.tree) return { ok: false as const, error: `ABORT_START_REFUSED: working tree is dirty or differs from HEAD tree (${rev.head.slice(0, 12)})` };
    const stateRoot = resolveStateRoot(env);
    const projDir = path.join(stateRoot, 'projects', rev.slug);
    try {
      return withReviewStartsLock(projDir, () => {
    const startsDir = path.join(projDir, '.review-starts');
    const primaryStartFile = path.join(startsDir, `${cleanTok}.json`);
    let sourceFile = primaryStartFile;
    let alreadyStaged = false;
    if (!fs.existsSync(primaryStartFile)) {
      let stagedMatches: string[] = [];
      try {
        stagedMatches = fs.readdirSync(startsDir).filter(name => {
          const m = ABORTING_START_RE.exec(name);
          return Boolean(m && m[1]!.toLowerCase() === cleanTok);
        });
      } catch {
        return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} not found or unreadable (unknown state)` };
      }
      if (stagedMatches.length > 1) {
        return { ok: false as const, error: `ABORT_START_REFUSED: multiple in-flight abort staging files exist for ${cleanTok} (unknown state)` };
      }
      if (stagedMatches.length === 1) {
        sourceFile = path.join(startsDir, stagedMatches[0]!);
        alreadyStaged = true;
      }
    }
    let rawStart = '';
    try {
      const st = fs.lstatSync(sourceFile);
      if (!st.isFile() || st.isSymbolicLink()) return { ok: false as const, error: `ABORT_START_REFUSED: start file ${sourceFile} is not a regular file` };
      const fd = fs.openSync(sourceFile, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try { rawStart = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    } catch {
      return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} not found or unreadable (unknown state)` };
    }
    let start: Record<string, unknown>;
    try { start = JSON.parse(rawStart); } catch { return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} is corrupt JSON (unknown state)` }; }
    if (!start || typeof start !== 'object' || Array.isArray(start)) return { ok: false as const, error: 'ABORT_START_REFUSED: start token payload is malformed (unknown state)' };
    const skill = typeof start.skill === 'string' ? start.skill.trim() : '';
    const repo = typeof start.repo === 'string' ? start.repo.trim() : '';
    const branch = typeof start.branch === 'string' ? start.branch.trim() : '';
    const wtree = typeof start.wtree === 'string' ? start.wtree.trim().toLowerCase() : '';
    const head = typeof start.head === 'string' ? start.head.trim().toLowerCase() : '';
    const startedAt = typeof start.started_at === 'string' ? start.started_at.trim() : '';
    if (!skill || !repo || !branch || !SHA40.test(wtree) || !Number.isFinite(Date.parse(startedAt))) {
      return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} lacks valid binding fields (unknown state)` };
    }
    if (canonicalPath(repo) !== canonicalPath(cwd) || branch !== rev.branch) {
      return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} belongs to ${branch} (${repo}), not ${rev.branch}` };
    }
    if (wtree !== rev.wtree || (head && head !== rev.head)) {
      return { ok: false as const, error: `ABORT_START_REFUSED: stale start token ${cleanTok} (captured ${(head || wtree).slice(0, 12)}, current ${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)})` };
    }
    const startedAtMs = Date.parse(startedAt);
    const loc = branchRoundsPath(cwd, env, rev.branch);
    const budgetMarkerPath = path.join(projDir, `${sanitizeReviewBranch(rev.branch)}-ship-budget.json`);
    const ledgerRes = readStrictLedgerForAbort(loc.file, rev);
    if (!ledgerRes.ok) return { ok: false as const, error: `ABORT_START_REFUSED: ${ledgerRes.error}` };
    const ledger = ledgerRes.ledger;
    const manifestErr = checkAllLedgerManifests(ledger, cleanTok);
    if (manifestErr) return { ok: false as const, error: `ABORT_START_REFUSED: ${manifestErr}` };
    const dispatchErr = checkActiveOrUnloggedDispatchesForAbort(cwd, ledger, loc.reviewLog, rev, stateRoot, startedAtMs);
    if (dispatchErr) return { ok: false as const, error: `ABORT_START_REFUSED: ${dispatchErr}` };
    const unconsumed = readUnconsumedStarts(cwd, env, rev, allLedgerOuts(ledger));
    if (unconsumed.some(u => u.skill === 'unreadable' || u.wtree === 'unreadable')) {
      return { ok: false as const, error: 'ABORT_START_REFUSED: unreadable/corrupt start file present in .review-starts (unknown state)' };
    }
    const budgetErr = checkBudgetTreeForToken(budgetMarkerPath, cleanTok);
    if (budgetErr) return { ok: false as const, error: `ABORT_START_REFUSED: ${budgetErr}` };
    const logCheck = scanReviewLogForAbortToken(loc.reviewLog, cleanTok, rev, skill, startedAt);
    if (!logCheck.ok) return { ok: false as const, error: `ABORT_START_REFUSED: ${logCheck.error}` };

    const stagingFile = alreadyStaged ? sourceFile : `${primaryStartFile}.aborting.${process.pid}.${Date.now()}`;
    if (!alreadyStaged) {
      try { fs.renameSync(primaryStartFile, stagingFile); } catch {
        return { ok: false as const, error: `ABORT_START_REFUSED: start token ${cleanTok} was concurrently consumed or disappeared` };
      }
    }
    const failWithRestore = (msg: string) => {
      let restoreNote = '';
      if (!alreadyStaged) {
        try {
          if (fs.existsSync(stagingFile) && !fs.existsSync(primaryStartFile)) fs.renameSync(stagingFile, primaryStartFile);
        } catch (re: unknown) {
          restoreNote = ` (failed to restore start file: ${(re as Error)?.message ?? String(re)})`;
        }
      }
      return { ok: false as const, error: `ABORT_START_REFUSED: ${msg}${restoreNote}` };
    };
    const recheckLedgerRes = readStrictLedgerForAbort(loc.file, rev);
    if (!recheckLedgerRes.ok) return failWithRestore(recheckLedgerRes.error);
    const recheckManifest = checkAllLedgerManifests(recheckLedgerRes.ledger, cleanTok);
    if (recheckManifest) return failWithRestore(recheckManifest);
    const recheckDispatch = checkActiveOrUnloggedDispatchesForAbort(cwd, recheckLedgerRes.ledger, loc.reviewLog, rev, stateRoot, startedAtMs);
    if (recheckDispatch) return failWithRestore(recheckDispatch);
    const recheckBudget = checkBudgetTreeForToken(budgetMarkerPath, cleanTok);
    if (recheckBudget) return failWithRestore(recheckBudget);
    const recheckLog = scanReviewLogForAbortToken(loc.reviewLog, cleanTok, rev, skill, startedAt);
    if (!recheckLog.ok) return failWithRestore(recheckLog.error);
    const alreadyAudited = recheckLog.alreadyAudited;
    if (!alreadyAudited) {
      const auditRow = {
        skill, timestamp: new Date().toISOString(), status: 'aborted', via: 'abort-start',
        completed: false, converged: false, aborted_token: cleanTok, aborted_started_at: startedAt,
        reason: cleanReason, readers_dispatched: 0, commit: rev.head.slice(0, 7), commit_full: rev.head,
        tree: rev.tree, wtree: rev.wtree,
      };
      try {
        fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true, mode: 0o700 });
        fs.appendFileSync(loc.reviewLog, JSON.stringify(auditRow) + '\n', { mode: 0o600 });
      } catch (e: unknown) {
        return failWithRestore(`failed to append audit record (${(e as Error)?.message ?? String(e)})`);
      }
    }
    try { fs.unlinkSync(stagingFile); } catch (e: unknown) {
      return { ok: false as const, error: `ABORT_START_REFUSED: failed to remove start token file (${(e as Error)?.message ?? String(e)})` };
    }
    return { ok: true as const, line: `REVIEW_START_ABORTED: token=${cleanTok} skill=${skill} branch=${rev.branch} head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} readers=0${alreadyAudited ? ' resumed=true' : ''} audit=${loc.reviewLog}` };
      });
    } catch (e: unknown) {
      return { ok: false as const, error: `ABORT_START_REFUSED: ${(e as Error)?.message ?? String(e)}` };
    }
  });
  return 'code' in held ? { ok: false, error: `ABORT_START_REFUSED: ${held.code}: ${held.message}` } : held;
}

export function branchPreflightLines(summary: BranchRoundSummary): string[] {
  return formatBranchPreflightLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap, full: summary.full, scoped: summary.scoped,
    runs: summary.runs, heads: new Set(summary.records.map(r => r.head)).size,
    unconsumedCount: summary.unconsumed_starts.length, evidenceLine: formatEvidenceLine(summary.evidence),
    ambiguousLines: summary.unconsumed_starts.length > 0 ? formatAmbiguousStartEscalation(summary) : [],
  });
}
