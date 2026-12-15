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
import { canRetryIncompleteRound, canonicalPath, classifyReviewLogRowStatus, discoverOpenPrHistory, extractPassNumber, findingBlocks, findingId, formatAmbiguousStartLines, formatBranchPreflightLines, formatCapEscalationLines, formatEvidenceLine as formatEvidenceLineCore, hasPendingManifestVoices, hasStartedManifestVoices, hasVoiceRowAt, isGateClassManifest, isGenuineTargetedManifest, isInFlightPass1Start, isSelfDeadlockCapRefusal, isSupersededCapRefusal, matchesAdmittedOut, matchesOriginalInterruptedManifest, MAX_INCOMPLETE_RETRIES, normalizePassId, passIdMatchesRowPass, readLedgerEvents, readLedgerFileJson, readManifestMeta, readShipReviewRows, readUnconsumedStarts, writeLedgerFileJson, type BranchVoiceSlot, type ManifestStartMeta, type UnconsumedReviewStart } from './branch-review-starts';
export { MAX_INCOMPLETE_RETRIES, type UnconsumedReviewStart } from './branch-review-starts';
import { gateKey, readGateDispositions, type GateDisposition } from './gate-dispositions';
import { deriveReviewStatus, isOpenFinding, readJsonl } from './headless-artifacts';
import { prExternalPriorRounds, prReviewHistory, stopRowTime } from './pr-review-history';
import { remoteSlug } from './remote-identity';
import { FULL_PASS_CAP } from './review-depth';
import { isVerifiedOutsideDeferred, prOutsideDiffChecker, stampGateFindings, withCollectedFindings } from './review-evidence';
import { isGstackActor, readRuledNotes, shiftedFinding, type RuledNote } from './ruled-notes';
import { BIN_DIR, runScriptSync } from './script-invocation';
import { isUnavailable, loadPolicyFromBase, resolveBaseBranch } from './ship-policy';
import { pregateMirrorPath, readPregateFile } from './pregate';
import { extractReceipt, receiptRuns, sameRun } from './ship-receipt';
import { baseMovedSince, hasDocsClaimSince, receiptReviewAtHead, ruledEditsSince, targetedClassesAtHead, targetedClassesSince, type ReviewTargeted } from './ship-receipt-depth';
import { productPatchAgainstBase, productRules, verifiedOutputs } from './ship-receipt-patch';
import { readRunRecord, withGateLock } from './ship-run-record';
import { spawnSync } from './spawn-sync';
import { resolveStateRoot } from './state-root';

export const BRANCH_ROUND_CAP = FULL_PASS_CAP;

const SHA40 = /^[0-9a-f]{40,64}$/i;
const HEX_COMMIT = /^[0-9a-f]{7,64}$/i;

export interface ExactRevision { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string; }

export interface BranchReviewRound {
  id: string; round_kind: 'full' | 'scoped'; source: 'dispatch' | 'review-log' | 'stop' | 'receipt';
  run?: string; pass_id?: string; out?: string; ledger?: string; merged?: string; voices_only?: true;
  read_only?: true; read_only_approval?: string;
  head: string; tree: string; wtree?: string; base?: string; started_at: string; completed_at?: string;
  status: 'in_progress' | 'clean' | 'issues_found' | 'stopped'; blocking_open: string[]; unlocated_blocking?: true; ruled_certifiable?: true; unverified_start_time?: true; evidence_paths: string[];
  superseded_attempts?: Array<{ pass_id?: string; out?: string; at: string; reason: string }>;
}

export interface BranchRoundStop {
  at: string; run?: string; head: string; tree: string; rounds: number; cap: number; reason: string;
  unresolved_blockers: string[]; evidence_paths: string[]; source: 'stop' | 'cap-refusal';
}

export interface BranchRoundLedger {
  v: 1; branch: string; slug: string; updated_at: string;
  rounds: BranchReviewRound[]; stops: BranchRoundStop[];
  voice_slots?: BranchVoiceSlot[];
  external_prior_rounds?: number; external_prior_full?: number;
}

export interface ExactRevisionEvidence {
  valid: boolean; reason: string; head: string; tree: string; wtree: string; dirty: boolean;
  reviewed_head: string | null; reviewed_tree: string | null; round_count: number;
  matching_round?: number; preserved_paths: string[]; invalidated_by_tree_change: boolean;
}

export interface BranchRoundSummary {
  branch: string; slug: string; file: string; review_log: string; revision: ExactRevision;
  cap: number; rounds: number; full: number; scoped: number; runs: number;
  records: BranchReviewRound[]; stops: BranchRoundStop[];
  preserved_evidence: string[]; unresolved_blockers: string[];
  unconsumed_starts: UnconsumedReviewStart[];
  evidence: ExactRevisionEvidence;
}

export interface DispatchGateResult {
  allowed: boolean;
  mode: 'normal' | 'resume' | 'retry-incomplete' | 'non-round' | 'read-only-verify' | 'blocked';
  summary: BranchRoundSummary;
  supersedes?: string;
  lines: string[];
  reason?: string;
}

export interface DispatchGateOptions {
  kind: 'plan' | 'pass' | 'stage' | 'render';
  out?: string; passId?: string; manifestPath?: string; stage?: string; role?: string;
  voicesOnly?: boolean; auditOnly?: boolean; isResume?: boolean; nextStep?: string; readOnly?: boolean;
  pass?: number; last?: 'none' | 'full'; priorRounds?: number; priorFull?: number;
  blockingOpen?: boolean; branch?: string; base?: string; excluded?: ReadonlySet<string>; scoped?: readonly string[];
  summary?: BranchRoundSummary;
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

const VOICE_ROW_SKILLS = new Set(['adversarial-review', 'codex-review', 'edge-case-audit']);
const BELOW_FLOOR_FINDING_ACTIONS = new Set(['noted', 'deferred', 'skipped', 'kept']);
const CLOSED_DERIVED_DISPOSITIONS = new Set(['fixed', 'auto-fixed', 'resolved', 'restored', 'closed']);
const RESOLVED_NON_GATE_DISPOSITIONS = new Set(['fixed', 'auto-fixed', 'resolved', 'restored', 'closed', 'accepted', 'partially_accepted', 'rejected']);
const DERIVED_CHECK_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open'] as const;
const isRank4Sev = (s: unknown): boolean => typeof s === 'string' && /^(?:critical|p0)$/i.test(s.trim().replace(/^\[|\]$/g, ''));

function isGateFindingItem(f: Record<string, any>): boolean {
  const hasGate = typeof f.gate === 'string' ? f.gate.trim().length > 0 : Boolean(f.gate);
  const hasGateId = typeof f.gate_id === 'string' && f.gate_id.trim().length > 0;
  return hasGate || hasGateId;
}

const isInteractiveStringGate = (f: Record<string, any>): boolean =>
  typeof f.gate === 'string' && f.gate.trim().length > 0 && f.actor === 'interactive';

function hydrateCollectedFindings(rows: Record<string, any>[]): void {
  withCollectedFindings(rows);
  for (const rec of rows) {
    if (rec.status_source !== 'derived') continue;
    const hasFile = typeof rec.findings_file === 'string' && rec.findings_file.trim().length > 0;
    const hasReported = (typeof rec.issues_found === 'number' && rec.issues_found > 0)
      || (typeof rec.critical === 'number' && rec.critical > 0)
      || (typeof rec.findings_total === 'number' && rec.findings_total > 0)
      || (typeof rec.findings_open === 'number' && rec.findings_open > 0)
      || (typeof rec.unresolved === 'number' && rec.unresolved > 0);
    if (!hasFile && (!hasReported || (Array.isArray(rec.findings) && rec.findings.length > 0))) continue;
    if (!hasFile) {
      rec.findings_unread = 'derived row reports findings without a findings_file';
      continue;
    }
    let read;
    try { read = readJsonl(rec.findings_file); }
    catch (e: any) {
      delete rec.findings;
      delete rec.findings_from;
      rec.findings_unread = `its findings file ${rec.findings_file} is unreadable (${e.code ?? e.message})`;
      continue;
    }
    stampGateFindings(read.rows, 'unattended');
    const derived: Record<string, any> = deriveReviewStatus(read.rows);
    if (read.errors.length || DERIVED_CHECK_KEYS.some(key => rec[key] !== undefined && rec[key] !== derived[key])) {
      delete rec.findings;
      delete rec.findings_from;
      rec.findings_unread = `its findings file ${rec.findings_file} no longer holds what the row recorded`;
      continue;
    }
    delete rec.findings_unread;
    rec.findings = read.rows;
    rec.findings_from = rec.findings_file;
  }
  for (const rec of rows) {
    if (rec.skill !== 'adversarial-review' && rec.skill !== 'edge-case-audit') continue;
    if (typeof rec.findings_from !== 'string' || !rec.findings_from.startsWith('the pass ')) continue;
    const pass = rows.findLast(
      r => r.skill === 'review' && r.via === rec.via && r.pass === rec.pass
        && typeof r.commit_full === 'string' && r.commit_full === rec.commit_full
        && typeof r.review_binding?.end_wtree === 'string' && r.review_binding.end_wtree === rec.review_binding?.end_wtree,
    );
    if (!pass) continue;
    if (pass.findings_unread) {
      delete rec.findings;
      rec.findings_unread = `the pass ${pass.pass} review row's findings are unavailable: ${pass.findings_unread}`;
    } else if (Array.isArray(pass.findings) && pass.findings.length > 0) {
      rec.findings = structuredClone(pass.findings);
    }
  }
}

function loadHydratedShipRows(reviewLogPath: string): Record<string, any>[] {
  if (!fs.existsSync(reviewLogPath)) return [];
  let text = '';
  try { text = fs.readFileSync(reviewLogPath, 'utf8'); } catch { return []; }
  const rows: Record<string, any>[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === 'object' && !Array.isArray(r) && r.via === 'ship') rows.push(r as Record<string, any>);
    } catch { continue; }
  }
  hydrateCollectedFindings(rows);
  return rows;
}

type OutsideCheckerFor = (row: Record<string, any>, commitFull: string) => ((p: string) => boolean) | undefined;

function makeOutsideCheckerFactory(cwd: string, base?: string): OutsideCheckerFor {
  let resolvedBase: string | null = null;
  const cache = new Map<string, ((p: string) => boolean) | undefined>();
  return (row: Record<string, any>, commitFull: string) => {
    if ((row.review_scope !== undefined && row.review_scope !== 'frozen') || !Array.isArray(row.findings)) return undefined;
    const needsCheck = row.findings.some(
      (f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f)
        && (f as Record<string, any>).action === 'deferred'
        && (f as Record<string, any>).locus === 'outside'
        && (f as Record<string, any>).scope === 'defer'
        && !isGateFindingItem(f as Record<string, any>),
    );
    if (!needsCheck) return undefined;
    resolvedBase ??= resolveBaseBranch(cwd, base);
    const key = SHA40.test(commitFull) ? commitFull.toLowerCase() : '';
    if (!cache.has(key)) cache.set(key, prOutsideDiffChecker(cwd, resolvedBase, key || undefined));
    return cache.get(key);
  };
}

function findingIsOpenBlocker(f: Record<string, any>, hasEmptyPrDiff?: (path: string) => boolean): boolean {
  const isGate = isGateFindingItem(f);
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  if (isGate) {
    return !(isInteractiveStringGate(f) && (act === 'restored' || act === 'kept'));
  }
  if (hasEmptyPrDiff && isVerifiedOutsideDeferred(f, hasEmptyPrDiff)) return false;
  const rank4 = isRank4Sev(f.severity);
  if (act === 'open' || disp === 'open' || st === 'open') {
    return rank4 || f.blocking === true || (f.blocking !== false && f.advisory !== true);
  }
  if (act) {
    if (act === 'fixed' || act === 'auto-fixed') return false;
    if (act === 'restored') return false;
    if (BELOW_FLOOR_FINDING_ACTIONS.has(act)) {
      if (rank4 || f.blocking === true) return true;
      if (f.blocking === false || f.advisory === true) return false;
      return findingBlocks(f);
    }
    return rank4 || f.blocking === true || (f.blocking !== false && f.advisory !== true);
  }
  if (disp) {
    if (BELOW_FLOOR_FINDING_ACTIONS.has(disp)) {
      if (rank4 || f.blocking === true) return true;
      if (f.blocking === false || f.advisory === true) return false;
      return findingBlocks(f);
    }
    if (RESOLVED_NON_GATE_DISPOSITIONS.has(disp)) return false;
    return rank4 || f.blocking === true || (f.blocking !== false && f.advisory !== true);
  }
  if (st) {
    if (CLOSED_DERIVED_DISPOSITIONS.has(st)) return false;
    if (BELOW_FLOOR_FINDING_ACTIONS.has(st)) {
      if (rank4 || f.blocking === true) return true;
      if (f.blocking === false || f.advisory === true) return false;
      return findingBlocks(f);
    }
    return rank4 || f.blocking === true || (f.blocking !== false && f.advisory !== true);
  }
  if (rank4) return true;
  if (f.blocking === false || f.advisory === true) return false;
  return (f.severity !== undefined || f.blocking !== undefined) ? findingBlocks(f) : true;
}

function extractRowOpenBlockers(r: Record<string, any>, hasEmptyPrDiff?: (path: string) => boolean): { open: string[]; anonymous: boolean } {
  const open = new Set<string>();
  let anonymous = false;
  for (const f of Array.isArray(r.findings) ? r.findings : []) {
    if (!f || typeof f !== 'object' || !findingIsOpenBlocker(f, hasEmptyPrDiff)) continue;
    const id = findingId(f);
    if (id) open.add(id);
    else anonymous = true;
  }
  return { open: [...open], anonymous };
}

function hasNumericUnfixedFindings(r: Record<string, any>): boolean {
  if (typeof r.findings !== 'number' || !Number.isFinite(r.findings) || r.findings <= 0) return false;
  const fixed = r.findings_fixed === undefined || r.findings_fixed === null ? 0 : Number(r.findings_fixed);
  return !Number.isFinite(fixed) || r.findings > fixed;
}

function rowHasUnlocatedBlockingSignal(
  r: Record<string, any>,
  namedOpenCount: number,
  anonymousOpen = false,
  hasEmptyPrDiff?: (path: string) => boolean,
): boolean {
  if (anonymousOpen || Boolean(r.findings_unread)) return true;
  if (hasNumericUnfixedFindings(r)) return true;
  const listedFindings = Array.isArray(r.findings)
    ? r.findings.filter((f: unknown): f is Record<string, any> => !!f && typeof f === 'object')
    : [];
  if (r.findings_open !== undefined && r.findings_open !== null) {
    const n = Number(r.findings_open);
    const derivedOpenCount = listedFindings.length > 0
      ? listedFindings.filter(f => isOpenFinding(f) || findingIsOpenBlocker(f, hasEmptyPrDiff)).length
      : 0;
    if (!Number.isFinite(n) || n > Math.max(namedOpenCount, derivedOpenCount)) return true;
  }
  const st = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
  if (typeof r.findings !== 'number') {
    const infoCount = typeof r.informational === 'number' && Number.isFinite(r.informational) ? Math.max(0, r.informational) : 0;
    if (typeof r.issues_found === 'number' && Number.isFinite(r.issues_found) && r.issues_found - infoCount > listedFindings.length) return true;
    if (typeof r.critical === 'number' && Number.isFinite(r.critical) && r.critical > listedFindings.filter(f => isRank4Sev(f.severity)).length) return true;
  }
  if (namedOpenCount > 0) return false;
  return (st === 'issues_open' || st === 'issues_found') && listedFindings.length === 0;
}

function makeCachedCommitResolver(cwd: string): (commit: string, fallbackTree?: string) => { head: string; tree: string } {
  const memo = new Map<string, { head: string; tree: string }>();
  return (commit: string, fallbackTree = '') => {
    const key = `${commit}|${fallbackTree}`;
    if (!memo.has(key)) memo.set(key, resolveCommit(cwd, commit, fallbackTree));
    return memo.get(key)!;
  };
}

function scanVoiceBlockersFromRows(
  hydratedRows: readonly Record<string, any>[],
  rev: { head: string; tree: string },
  resolveCached: (commit: string, fallbackTree?: string) => { head: string; tree: string },
  outsideCheckerFor: OutsideCheckerFor,
): { open: string[]; unlocated: boolean } {
  const open = new Set<string>();
  let unlocated = false;
  for (const r of hydratedRows) {
    if (!VOICE_ROW_SKILLS.has(String(r.skill ?? ''))) continue;
    const rawCommit = typeof r.commit_full === 'string' && SHA40.test(r.commit_full)
      ? r.commit_full
      : (typeof r.commit === 'string' && HEX_COMMIT.test(r.commit) ? r.commit : '');
    const resolved = rawCommit ? resolveCached(rawCommit, '') : { head: '', tree: '' };
    const rowTrees = new Set<string>();
    for (const candidate of [r.tree, r.review_binding?.end_wtree, r.wtree, resolved.tree]) {
      if (typeof candidate === 'string' && SHA40.test(candidate)) rowTrees.add(candidate.toLowerCase());
    }
    if (!rawCommit && rowTrees.size === 0) continue;
    const sameHead = Boolean(resolved.head && resolved.head === rev.head);
    const sameTree = Boolean(rev.tree && rowTrees.has(rev.tree));
    if (!sameHead && !sameTree) continue;
    const outsideCheck = outsideCheckerFor(r, resolved.head);
    const found = extractRowOpenBlockers(r, outsideCheck);
    for (const b of found.open) open.add(b);
    if (rowHasUnlocatedBlockingSignal(r, found.open.length, found.anonymous, outsideCheck)) unlocated = true;
  }
  return { open: [...open], unlocated };
}

function dedupHydratedReviewRows(rawShipRows: readonly Record<string, any>[]): Record<string, any>[] {
  const deduped = new Map<string, Record<string, any>>();
  for (const r of rawShipRows) {
    if (r.skill !== 'review') continue;
    const commit = typeof r.commit_full === 'string' && SHA40.test(r.commit_full)
      ? r.commit_full.toLowerCase()
      : (typeof r.commit === 'string' && HEX_COMMIT.test(r.commit) ? r.commit.toLowerCase() : '');
    if (!commit) continue;
    const startWtree = typeof r.review_binding?.start_wtree === 'string' && SHA40.test(r.review_binding.start_wtree)
      ? r.review_binding.start_wtree.toLowerCase() : '';
    const findingSigs = Array.isArray(r.findings)
      ? r.findings.map((f: any) => (f && typeof f === 'object'
          ? JSON.stringify([findingId(f), f.severity ?? null, f.blocking ?? null, f.advisory ?? null, f.action ?? null, f.disposition ?? null, f.status ?? null, f.gate ?? null, f.gate_id ?? null, f.actor ?? null])
          : String(f))).sort()
      : [typeof r.findings === 'number' ? `num:${r.findings}:${r.findings_fixed ?? 0}` : 'none'];
    const key = JSON.stringify([
      r.pass ?? null, commit, startWtree,
      r.status ?? null, r.completed ?? null, r.status_source ?? null,
      r.findings_file ?? null, Boolean(r.findings_unread),
      r.issues_found ?? null, r.critical ?? null, r.findings_open ?? null,
      findingSigs,
    ]);
    if (deduped.has(key)) deduped.delete(key);
    deduped.set(key, r);
  }
  return [...deduped.values()];
}

function restoreHydratedVoiceRow(row: Record<string, any>, rawShipRows: readonly Record<string, any>[]): Record<string, any> {
  const out = { ...row };
  const hasFile = typeof out.findings_file === 'string' && out.findings_file.trim().length > 0;
  if (!hasFile && !out.findings_from && out.status_source !== 'derived') return out;
  const matchesRaw = (r: Record<string, any>) =>
    r.skill === out.skill
    && (r.findings_file ?? '') === (out.findings_file ?? '')
    && (r.pass ?? null) === (out.pass ?? null)
    && (r.status_source ?? null) === (out.status_source ?? null)
    && (out.timestamp ? r.timestamp === out.timestamp : !r.timestamp)
    && (out.commit_full ? r.commit_full === out.commit_full : (out.commit ? r.commit === out.commit : true));
  const raw = rawShipRows.findLast(matchesRaw);
  if (!raw) {
    hydrateCollectedFindings([out]);
    return out;
  }
  if (raw.findings_unread) {
    out.findings_unread = raw.findings_unread;
    delete out.findings;
  } else if (raw.findings_from && Array.isArray(raw.findings)) {
    out.findings = raw.findings;
    out.findings_from = raw.findings_from;
  }
  if (out.status_source === 'derived' && raw.status === 'issues_open' && out.status === 'stopped') {
    out.status = 'issues_open';
  }
  return out;
}

function dispatchHasOnlyVoiceReaders(r: BranchReviewRound): boolean {
  if (r.voices_only) return true;
  if (!r.out) return false;
  const meta = readManifestMeta(path.join(r.out, 'pass-manifest.json'));
  if (!meta || !Array.isArray(meta.readers) || meta.readers.length === 0) return false;
  const active = meta.readers.filter(x => !x.quarantined && !x.superseded_by);
  if (active.length === 0) return false;
  if (active.every(x => x.stage === 'voices')) return true;
  return !active.some(x => x.stage === 'first' || x.stage === 'specialists')
    && active.some(x => x.stage === 'voices' && (x as { docs_only?: unknown }).docs_only === true);
}

function dispatchPassMatchesRow(
  passId: string | undefined,
  rowPass: number | undefined,
  extPrior: number,
  priorLocal = 0,
): boolean {
  if (passIdMatchesRowPass(passId, rowPass, extPrior)) return true;
  const totalPrior = Math.max(0, priorLocal) + Math.max(0, extPrior);
  if (rowPass === undefined || !passId || totalPrior <= 0) return false;
  const extracted = extractPassNumber(passId);
  return extracted !== null && extracted > rowPass && extracted <= rowPass + totalPrior;
}

function roundCompletedMs(r: { completed_at?: string; started_at: string }): number {
  const c = r.completed_at ? Date.parse(r.completed_at) : NaN;
  const s = Date.parse(r.started_at);
  if (!Number.isFinite(c)) return s;
  if (r.completed_at && !/\.\d+/.test(r.completed_at) && Number.isFinite(s) && Math.floor(s / 1000) * 1000 === c && s > c) {
    return s;
  }
  return c;
}

function tsGeStart(tsStr: string | null, tsMs: number, rStartMs: number): boolean {
  if (!tsStr || !Number.isFinite(tsMs)) return false;
  if (tsMs >= rStartMs) return true;
  return !/\.\d+/.test(tsStr) && Math.floor(rStartMs / 1000) * 1000 === tsMs;
}

function reconcileRounds(
  cwd: string,
  ledger: BranchRoundLedger,
  reviewLogPath: string,
  rev: ExactRevision,
  opts: { rawShipRows?: readonly Record<string, any>[]; resolveCached?: (c: string, fallback?: string) => { head: string; tree: string }; outsideCheckerFor?: OutsideCheckerFor; base?: string } = {},
) {
  const baseRecords = ledger.rounds.map(r => ({
    ...r, blocking_open: [...r.blocking_open], evidence_paths: [...r.evidence_paths],
  }));
  const origWtree = baseRecords.map(r => r.wtree);
  const matchedIdx = new Set<number>();
  const abortedStopIdx = new Set<number>();
  const dispatchedCommits = new Set<string>(), dispatchedTrees = new Set<string>();
  for (const r of baseRecords) if (r.source === 'dispatch') { dispatchedCommits.add(r.head); dispatchedCommits.add(r.head.slice(0, 7)); if (r.tree) dispatchedTrees.add(r.tree); if (r.wtree) dispatchedTrees.add(r.wtree); }
  const expectedBranchId = createHash('sha256').update(rev.branch).digest('hex');
  const extPrior = Math.max(0, ledger.external_prior_rounds ?? 0);
  const rawShipRows = opts.rawShipRows ?? loadHydratedShipRows(reviewLogPath);
  const resolveCached = opts.resolveCached ?? makeCachedCommitResolver(cwd);
  const outsideCheckerFor = opts.outsideCheckerFor ?? makeOutsideCheckerFactory(cwd, opts.base);
  const hydratedReviews = dedupHydratedReviewRows(rawShipRows);
  const standaloneVoices = readShipReviewRows(reviewLogPath, { dispatchedCommits, dispatchedTrees })
    .filter(r => r.skill !== 'review')
    .map(r => restoreHydratedVoiceRow(r, rawShipRows));
  const shipRows = [...hydratedReviews, ...standaloneVoices];
  let maxRowOrderMs = baseRecords.reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0);
  for (const row of shipRows) {
    const rawCommit = typeof row.commit_full === 'string' && SHA40.test(row.commit_full) ? row.commit_full : String(row.commit ?? '');
    const rowTree = typeof row.tree === 'string' && SHA40.test(row.tree) ? row.tree.toLowerCase() : '';
    const { head: commitFull, tree } = resolveCached(rawCommit, rowTree || rev.tree);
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
    const outsideCheck = outsideCheckerFor(row, commitFull);
    const ownExtracted = extractRowOpenBlockers(row, outsideCheck);
    const open = ownExtracted.open;
    const closedInRow = new Set<string>();
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object') continue;
      const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
      const isGate = isGateFindingItem(f);
      const isClosed = isGate
        ? (isInteractiveStringGate(f) && (act === 'restored' || act === 'kept'))
        : (act === 'fixed' || act === 'auto-fixed' || act === 'restored');
      if (isClosed) {
        for (const key of ['fingerprint', 'ledger_id', 'id'] as const) {
          if (typeof f[key] === 'string' && f[key].trim()) closedInRow.add(f[key].trim());
        }
      }
    }
    const siblingVoice = !isVoiceRow
      ? scanVoiceBlockersFromRows(rawShipRows, { head: commitFull, tree }, resolveCached, outsideCheckerFor)
      : { open: [], unlocated: false };
    const siblingOpen = siblingVoice.open.filter(b => !closedInRow.has(b));
    const mergedOpen = [...new Set([...open, ...siblingOpen])];
    const hasUnlocatedBlocking = rowHasUnlocatedBlockingSignal(row, open.length, ownExtracted.anonymous, outsideCheck) || siblingVoice.unlocated;
    const rawRowStatus = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const verifiedOutsideClean = !hasUnlocatedBlocking
      && mergedOpen.length === 0
      && rawRowStatus === 'issues_found'
      && row.completed === true
      && row.converged === true
      && bindingState === 'verified'
      && !!outsideCheck
      && Array.isArray(row.findings)
      && row.findings.length > 0
      && row.findings.some((f: unknown) => isVerifiedOutsideDeferred(f, outsideCheck))
      && row.findings.every((f: unknown) => !f || typeof f !== 'object' || !findingIsOpenBlocker(f as Record<string, any>, outsideCheck));
    const verifiedCleanRow = !hasUnlocatedBlocking
      && open.length === 0
      && (rawRowStatus === 'clean' || rawRowStatus === 'passed')
      && row.completed === true
      && row.converged === true
      && bindingState === 'verified';
    const status = hasUnlocatedBlocking
      ? 'issues_found'
      : (verifiedOutsideClean || verifiedCleanRow)
        ? 'clean'
        : classifyReviewLogRowStatus(row, open);
    const rowRuledCertifiable = row.completed === true
      && (bindingState === 'verified' || bindingState === 'incomplete')
      && branchBindingOk
      && !isChangedStart
      && !!startWtree && startWtree === tree
      && wtree === tree;
    const explicitRowAt = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : null;
    const bindingStartAt = typeof row.review_binding?.started_at === 'string' && Number.isFinite(Date.parse(row.review_binding.started_at))
      ? row.review_binding.started_at
      : null;
    const bindMs = bindingStartAt ? Date.parse(bindingStartAt) : NaN;
    const expMs = explicitRowAt ? Date.parse(explicitRowAt) : NaN;
    const isBlockingOrStoppedRow = status !== 'clean' || mergedOpen.length > 0 || hasUnlocatedBlocking;
    const rowAt = (() => {
      if (bindingStartAt && explicitRowAt) {
        if (!/\.\d+/.test(explicitRowAt) && Math.floor(bindMs / 1000) * 1000 === expMs && bindMs > expMs) {
          return bindingStartAt;
        }
        return expMs >= bindMs ? explicitRowAt : bindingStartAt;
      }
      if (bindingStartAt ?? explicitRowAt) return (bindingStartAt ?? explicitRowAt)!;
      if (isBlockingOrStoppedRow) {
        maxRowOrderMs = Math.max(maxRowOrderMs + 1, Date.now());
        return new Date(maxRowOrderMs).toISOString();
      }
      return '1970-01-01T00:00:00.000Z';
    })();
    const rowAtMs = Date.parse(rowAt);
    if (Number.isFinite(rowAtMs) && rowAtMs > maxRowOrderMs) maxRowOrderMs = rowAtMs;
    const rowPass = typeof row.pass === 'number' && Number.isInteger(row.pass) && row.pass > 0 ? row.pass : undefined;
    const passTag = rowPass !== undefined ? `p${rowPass}` : undefined;
    const eligibleAny = (r: BranchReviewRound, idx: number) => {
      if (matchedIdx.has(idx)) return false;
      const st = inspectDispatchRound(r).state;
      return st !== 'incomplete_retryable' && st !== 'cancelled_zero_readers';
    };
    const eligible = (r: BranchReviewRound, idx: number) =>
      eligibleAny(r, idx) && Boolean(r.voices_only) === isVoiceRow;
    const roleMatchesDispatch = (r: BranchReviewRound) =>
      isVoiceRow ? dispatchHasOnlyVoiceReaders(r) : !r.voices_only;
    const isPostStopDispatch = (r: BranchReviewRound): boolean => {
      const rStartMs = Date.parse(r.started_at);
      return Number.isFinite(rStartMs) && ledger.stops.some(s => {
        const sMs = Date.parse(s.at);
        return Number.isFinite(sMs) && sMs <= rStartMs && (s.head === r.head || s.tree === r.tree);
      });
    };
    const rowMatchesDispatchTime = (r: BranchReviewRound): boolean => {
      const rStartMs = Date.parse(r.started_at);
      if (!Number.isFinite(rStartMs)) return true;
      if (r.read_only || isPostStopDispatch(r)) {
        return Boolean(bindingStartAt && Number.isFinite(bindMs) && bindMs >= rStartMs);
      }
      if (!bindingStartAt && !explicitRowAt) return false;
      return tsGeStart(rowAt, rowAtMs, rStartMs);
    };

    const priorLocalBefore = (idx: number): number =>
      baseRecords.slice(0, idx).filter(o => !o.read_only).length;
    const canMatchDispatch = (r: BranchReviewRound): boolean =>
      r.status === 'in_progress' || (!r.blocking_open.some(b => b && b !== '?::') && !r.unlocated_blocking);
    const findDispatch = (pred: (r: BranchReviewRound, idx: number) => boolean): number => {
      const openIdx = baseRecords.findIndex((r, idx) => r.status === 'in_progress' && pred(r, idx));
      if (openIdx >= 0) return openIdx;
      return baseRecords.findIndex((r, idx) => r.status !== 'in_progress' && canMatchDispatch(r) && pred(r, idx));
    };
    let match = -1;
    if (!isChangedStart) {
      match = findDispatch((r, idx) =>
        eligible(r, idx) && r.source === 'dispatch' && r.head === commitFull && r.tree === tree
        && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
        && dispatchPassMatchesRow(r.pass_id, rowPass, extPrior, priorLocalBefore(idx))
        && rowMatchesDispatchTime(r),
      );
      if (match < 0) {
        match = findDispatch((r, idx) =>
          eligibleAny(r, idx) && r.source === 'dispatch' && roleMatchesDispatch(r)
          && r.head === commitFull && r.tree === tree
          && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
          && dispatchPassMatchesRow(r.pass_id, rowPass, extPrior, priorLocalBefore(idx))
          && rowMatchesDispatchTime(r),
        );
      }
      if (match < 0) {
        match = findDispatch((r, idx) =>
          eligibleAny(r, idx) && r.source === 'dispatch' && roleMatchesDispatch(r)
          && !r.read_only && !isPostStopDispatch(r)
          && r.tree === tree
          && (!startWtree || startWtree === r.tree || startWtree === r.wtree)
          && passIdMatchesRowPass(r.pass_id, rowPass, extPrior)
          && rowMatchesDispatchTime(r),
        );
      }
    } else if (branchBindingOk && startWtree) {
      const fitsStart = (r: BranchReviewRound, idx: number) => {
        if (!eligible(r, idx) || r.source !== 'dispatch' || r.read_only) return false;
        if (r.tree !== startWtree && r.wtree !== startWtree) return false;
        if (!dispatchPassMatchesRow(r.pass_id, rowPass, extPrior, priorLocalBefore(idx))) return false;
        if (isPostStopDispatch(r)) return rowMatchesDispatchTime(r);
        const rStartMs = Date.parse(r.started_at);
        return !Number.isFinite(rowAtMs) || !Number.isFinite(rStartMs) || rowAtMs >= rStartMs - 5_000;
      };
      match = findDispatch((r, idx) => fitsStart(r, idx) && isAncestor(cwd, r.head, commitFull));
      if (match < 0) match = findDispatch((r, idx) => fitsStart(r, idx));
    }

    const isAbortedOrStoppedRow = row.completed === false || rawRowStatus === 'stopped';
    if (match >= 0) {
      matchedIdx.add(match);
      if (isAbortedOrStoppedRow) abortedStopIdx.add(match);
      const target = baseRecords[match]!;
      target.status = status;
      target.blocking_open = mergedOpen;
      if (hasUnlocatedBlocking) target.unlocated_blocking = true;
      else delete target.unlocated_blocking;
      if (rowRuledCertifiable) target.ruled_certifiable = true;
      else delete target.ruled_certifiable;
      if (!bindingStartAt) target.unverified_start_time = true;
      else delete target.unverified_start_time;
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
            const hadOpen = r.blocking_open.some(b => b && b !== '?::') || Boolean(r.unlocated_blocking);
            const hadStopAtPoint = ledger.stops.some(s => s.head === r.head || (!!r.tree && s.tree === r.tree));
            const isUnmatchedPreStopDispatch = r.source === 'dispatch' && r.status === 'in_progress' && !r.read_only && !isPostStopDispatch(r);
            if (hadOpen || abortedStopIdx.has(idx) || (hadStopAtPoint && !isUnmatchedPreStopDispatch)) return false;
            if (r.source === 'dispatch') {
              const st = inspectDispatchRound(r).state;
              if (st === 'incomplete_retryable' || st === 'cancelled_zero_readers') return false;
              if ((r.read_only || isPostStopDispatch(r)) && !rowMatchesDispatchTime(r)) return false;
            }
            return true;
          })
        : -1;
      if (coveredIdx >= 0) {
        const target = baseRecords[coveredIdx]!;
        if (mergedOpen.length) target.blocking_open = [...new Set([...target.blocking_open, ...mergedOpen])];
        if (hasUnlocatedBlocking) {
          target.status = 'issues_found';
          target.unlocated_blocking = true;
        }
        if (hasUnlocatedBlocking || row.completed === false) delete target.ruled_certifiable;
        if (!target.evidence_paths.includes(reviewLogPath)) target.evidence_paths.push(reviewLogPath);
      } else if (dupPassIdx >= 0) {
        matchedIdx.add(dupPassIdx);
        const target = baseRecords[dupPassIdx]!;
        target.status = status;
        target.blocking_open = mergedOpen;
        if (hasUnlocatedBlocking) target.unlocated_blocking = true;
        else delete target.unlocated_blocking;
        if (rowRuledCertifiable) target.ruled_certifiable = true;
        else delete target.ruled_certifiable;
        if (!bindingStartAt) target.unverified_start_time = true;
        else delete target.unverified_start_time;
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
          started_at: bindingStartAt ?? rowAt,
          completed_at: rowAt,
          ...(bindingStartAt ? {} : { unverified_start_time: true as const }),
          status,
          blocking_open: mergedOpen,
          ...(hasUnlocatedBlocking ? { unlocated_blocking: true as const } : {}),
          ...(rowRuledCertifiable ? { ruled_certifiable: true as const } : {}),
          evidence_paths: [reviewLogPath],
        });
        const pushedIdx = baseRecords.length - 1;
        matchedIdx.add(pushedIdx);
        if (isAbortedOrStoppedRow) abortedStopIdx.add(pushedIdx);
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

const isCleanWithoutOpen = (r: BranchReviewRound): boolean =>
  r.status === 'clean' && !r.unlocated_blocking && !r.blocking_open.some(b => b && b !== '?::');

/** True ONLY when an issues_found round had concrete blocking findings and EVERY one is closed by a verified owner ruling/gate disposition at head. */
function isRuledDispositionedRound(
  cwd: string,
  head: string,
  r: BranchReviewRound,
  ruled: readonly RuledNote[],
  gated: readonly GateDisposition[],
): boolean {
  if ((r.status !== 'issues_found' && r.status !== 'clean') || r.unlocated_blocking || r.ruled_certifiable !== true) return false;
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
    if (r.outcome !== 'approved') continue;
    if (!r.by?.trim() || isGstackActor(r.by)) continue;
    if (!r.words?.trim() || r.words_by) continue;
    const m = READ_ONLY_REVIEW_SCOPE.exec(r.scope.trim());
    if (!m || m[1]!.toLowerCase() !== target) continue;
    match = { id: r.id, by: r.by.trim(), head: target, words: r.words.trim() };
  }
  return match;
}

function postCleanRecordsAt(
  records: readonly BranchReviewRound[],
  rev: { head: string; tree: string },
): BranchReviewRound[] {
  const atRev = records.filter(
    r => (r.head === rev.head || (!!rev.tree && r.tree === rev.tree))
      && (r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped'),
  );
  const hasDispatchBlocker = atRev.some(
    r => r.source === 'dispatch' && !r.voices_only
      && (r.blocking_open.some(b => b && b !== '?::') || Boolean(r.unlocated_blocking)),
  );
  const lastCleanIdx = atRev.findLastIndex(
    r => !r.voices_only && (!hasDispatchBlocker || r.source === 'dispatch') && isCleanWithoutOpen(r),
  );
  return atRev.slice(Math.max(0, lastCleanIdx + 1));
}

function isSuppressedUndispatchedClean(
  r: BranchReviewRound,
  completed: readonly BranchReviewRound[],
): boolean {
  if (r.source === 'dispatch' || r.voices_only || !isCleanWithoutOpen(r)) return false;
  return completed.some(
    o => o.source === 'dispatch' && !o.voices_only
      && (o.head === r.head || (!!r.tree && o.tree === r.tree))
      && (o.blocking_open.some(b => b && b !== '?::') || Boolean(o.unlocated_blocking)),
  );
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
  const hasNonVoiceAtRev = completed.some(o => !o.voices_only && (o.head === rev.head || o.tree === rev.tree));
  const eligibleForEvidence = (r: BranchReviewRound) =>
    !isSuppressedUndispatchedClean(r, completed)
    && (!r.voices_only || (r.source === 'dispatch' && !hasNonVoiceAtRev));
  const exactIdx = completed.findLastIndex(
    r => eligibleForEvidence(r) && r.head === rev.head && r.tree === rev.tree && !rev.dirty && (!r.wtree || r.wtree === rev.wtree),
  );
  const exactRecord = exactIdx >= 0 ? completed[exactIdx]! : undefined;
  const exactClean = !!exactRecord && isCleanWithoutOpen(exactRecord) && !hasUnlocatedOpen && unresolved.length === 0;
  const exactRuled = !!exactRecord && !exactClean && !hasUnlocatedOpen && unresolved.length === 0 && isRuledAtHead(exactRecord);
  const valid = exactClean || exactRuled;
  const lastValid = completed.findLast(r => eligibleForEvidence(r) && (r.status === 'clean' || isRuledAtHead(r)));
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
  const rawShipRows = loadHydratedShipRows(loc.reviewLog);
  const resolveCached = makeCachedCommitResolver(cwd);
  const outsideCheckerFor = makeOutsideCheckerFactory(cwd, opts.base);
  const { records } = reconcileRounds(cwd, ledger, loc.reviewLog, rev, { rawShipRows, resolveCached, outsideCheckerFor, base: opts.base });

  const fixRecords = records.filter(r => !r.read_only);
  const extR = Math.max(0, ledger.external_prior_rounds ?? 0);
  const extF = Math.max(0, ledger.external_prior_full ?? 0);
  const prh = opts.prBody ? prReviewHistory(opts.prBody) : null;
  const prExt = opts.prBody ? prExternalPriorRounds(opts.prBody, { localRecords: fixRecords, isAncestor: (a, d) => isAncestor(cwd, a, d) }) : null;
  const effExtF = Math.max(extF, prExt?.unmatchedFull ?? 0, opts.unmatchedFull ?? 0);
  const effExtR = Math.max(extR, effExtF, prExt?.unmatchedRounds ?? 0, opts.unmatchedRounds ?? 0);
  const passedInRun = opts.last === 'full' ? Math.max(0, opts.pass ?? 0) : 0;
  const flagPriorR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0, prh?.rounds ?? 0);
  const flagPriorF = Math.max(opts.priorFull ?? 0, prh?.full ?? 0);
  const fromHistR = flagPriorR > 0 || opts.includeRunPasses ? flagPriorR + passedInRun : 0;
  const fromHistF = flagPriorF > 0 || opts.includeRunPasses ? flagPriorF + passedInRun : 0;
  const full = Math.max(fixRecords.filter(r => r.round_kind === 'full').length + effExtF, fromHistF);
  const rounds = Math.max(fixRecords.length + effExtR, full, fromHistR, fromHistF);
  const scoped = Math.max(fixRecords.filter(r => r.round_kind === 'scoped').length, prh?.scoped ?? 0);

  const preservedSet = new Set<string>();
  for (const r of records) for (const p of r.evidence_paths) if (p) preservedSet.add(p);
  for (const s of ledger.stops) for (const p of s.evidence_paths) if (p) preservedSet.add(p);
  if (fs.existsSync(loc.reviewLog)) preservedSet.add(loc.reviewLog);
  if (fs.existsSync(loc.file)) preservedSet.add(loc.file);
  const preserved_evidence = [...preservedSet].sort();

  const completed = records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const latestCompleted = completed.at(-1);
  const targetHead = opts.head && SHA40.test(opts.head) ? opts.head.toLowerCase() : rev.head;
  const targetTree = targetHead === rev.head
    ? rev.tree
    : (git(cwd, ['rev-parse', '--verify', '--quiet', `${targetHead}^{tree}`]) ?? '').toLowerCase() || rev.tree;
  const canCheckApprovals = hasApprovalsSource(resolveStateRoot(env), rev.slug, rev.branch, env);
  let ruledCache: readonly RuledNote[] | null = null;
  let gatedCache: readonly GateDisposition[] | null = null;
  const getRuled = () => (ruledCache ??= canCheckApprovals ? readRuledNotes(cwd, env, rev.branch) : []);
  const getGated = () => (gatedCache ??= canCheckApprovals ? readGateDispositions(cwd, env, rev.branch) : []);
  const isRuledAtTarget = (r: BranchReviewRound) =>
    canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated());
  const latestSubstantive = completed.findLast(
    r => !r.voices_only && (r.status === 'clean' || r.status === 'issues_found')
      && !isSuppressedUndispatchedClean(r, completed),
  );
  const blockerCandidates = new Set<string>();
  if (latestSubstantive && (latestSubstantive.status !== 'clean' || latestSubstantive.blocking_open.length > 0)) {
    for (const b of latestSubstantive.blocking_open) if (b && b !== '?::') blockerCandidates.add(b);
  }
  for (let i = (latestSubstantive ? completed.lastIndexOf(latestSubstantive) + 1 : 0); i < completed.length; i++) {
    for (const b of completed[i]!.blocking_open) if (b && b !== '?::') blockerCandidates.add(b);
  }
  let hasUnlocatedStopAtTarget = false;
  for (const stop of ledger.stops) {
    if (stop.head !== targetHead && stop.tree !== targetTree) continue;
    const clearedLater = isStopClearedByLaterCleanRound(stop, { head: targetHead, tree: targetTree }, completed, isRuledAtTarget);
    if (clearedLater) continue;
    if (stop.source === 'stop' && stop.unresolved_blockers.includes('?::')) hasUnlocatedStopAtTarget = true;
    for (const b of stop.unresolved_blockers) if (b && b !== '?::') blockerCandidates.add(b);
  }
  const voiceAtTarget = scanVoiceBlockersFromRows(rawShipRows, { head: targetHead, tree: targetTree }, resolveCached, outsideCheckerFor);
  for (const b of voiceAtTarget.open) blockerCandidates.add(b);
  const hasUnlocatedOpen = Boolean(
    (latestSubstantive && latestSubstantive.unlocated_blocking && (latestSubstantive.head === targetHead || latestSubstantive.tree === targetTree))
    || (latestCompleted && latestCompleted.unlocated_blocking && (latestCompleted.head === targetHead || latestCompleted.tree === targetTree))
    || hasUnlocatedStopAtTarget
    || voiceAtTarget.unlocated,
  );
  const unresolved_blockers = blockerCandidates.size > 0
    ? (canCheckApprovals
        ? [...blockerCandidates].filter(b => !isFindingClosed(cwd, targetHead, b, getRuled(), getGated())).sort()
        : [...blockerCandidates].sort())
    : [];
  const unconsumed_starts = readUnconsumedStarts(cwd, env, rev, [...ledger.rounds.map(r => r.out), ...(ledger.voice_slots ?? []).map(v => v.out)]);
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
    r => canCheckApprovals && isRuledDispositionedRound(cwd, targetHead, r, getRuled(), getGated()),
  );

  const runIds = new Set(records.map(r => r.run).filter((x): x is string => typeof x === 'string' && x.length > 0));

  return {
    branch: rev.branch, slug: rev.slug, file: loc.file, review_log: loc.reviewLog, revision: rev,
    cap: BRANCH_ROUND_CAP, rounds, full, scoped, runs: runIds.size || (records.length > 0 ? 1 : 0),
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

const isStopClearedInRange = (
  s: BranchRoundStop,
  revs: readonly { head: string; tree: string }[],
  records: readonly BranchReviewRound[],
  isRuledAtRev: (r: BranchReviewRound) => boolean = () => false,
): boolean => {
  const stopMs = Date.parse(s.at);
  if (!Number.isFinite(stopMs)) return false;
  const hasDispatch = records.some(r => r.source === 'dispatch');
  const matchesAnyRev = (r: BranchReviewRound) => revs.some(rev => r.head === rev.head && (!rev.tree || r.tree === rev.tree));
  const hasNonVoiceAtRevs = records.some(r => !r.voices_only && revs.some(rev => r.head === rev.head || (!!rev.tree && r.tree === rev.tree)));
  return records.some(r => {
    const clean = isCleanWithoutOpen(r);
    const ruledPostCap = !clean && s.source === 'cap-refusal' && r.source === 'dispatch' && !r.voices_only && isRuledAtRev(r);
    if (!clean && !ruledPostCap) return false;
    if (!matchesAnyRev(r)) return false;
    if (r.unverified_start_time) return false;
    const compMs = roundCompletedMs(r);
    const startMs = Date.parse(r.started_at);
    if (!Number.isFinite(compMs) || compMs < stopMs) return false;
    if (ruledPostCap) return Number.isFinite(startMs) && startMs >= stopMs;
    if (s.source === 'stop') {
      return !r.voices_only && (!hasDispatch || r.source === 'dispatch') && Number.isFinite(startMs) && startMs >= stopMs;
    }
    if (r.voices_only) return r.source === 'dispatch' && !hasNonVoiceAtRevs;
    return r.source === 'dispatch' || (!hasDispatch && Number.isFinite(startMs) && startMs >= stopMs);
  });
};

const isStopClearedByLaterCleanRound = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  records: readonly BranchReviewRound[],
  isRuledAtRev: (r: BranchReviewRound) => boolean = () => false,
): boolean => isStopClearedInRange(s, [rev], records, isRuledAtRev);

const isActiveCapRefusalAt = (
  s: BranchRoundStop,
  rev: { head: string; tree: string },
  summary: BranchRoundSummary,
): boolean => s.source === 'cap-refusal' && s.head === rev.head && s.tree === rev.tree && !isSupersededCapRefusal(s, rev, summary);

function openBlockersAtRevision(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  ledger: BranchRoundLedger,
  rev: ExactRevision,
  rawShipRows: readonly Record<string, any>[],
  resolveCached: (c: string, fallback?: string) => { head: string; tree: string },
  outsideCheckerFor: OutsideCheckerFor,
): string[] {
  const completed = summary.records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const atRev = completed.filter(r => r.head === rev.head || r.tree === rev.tree);
  const candidates = new Set<string>();
  for (const r of postCleanRecordsAt(completed, rev)) {
    for (const b of r.blocking_open) if (b && b !== '?::') candidates.add(b);
  }
  const treeVoices = scanVoiceBlockersFromRows(rawShipRows, rev, resolveCached, outsideCheckerFor);
  for (const b of treeVoices.open) if (b && b !== '?::') candidates.add(b);
  const priorHeadBlockers = new Set<string>();
  for (const r of completed) {
    if (r.head === rev.head || r.tree === rev.tree) continue;
    for (const b of r.blocking_open) if (b && b !== '?::') priorHeadBlockers.add(b);
  }
  for (const s of ledger.stops) {
    if (s.head === rev.head || s.tree === rev.tree) continue;
    for (const b of s.unresolved_blockers) if (b && b !== '?::') priorHeadBlockers.add(b);
  }
  const hasRealStopAtRev = ledger.stops.some(
    s => s.source === 'stop' && (s.head === rev.head || s.tree === rev.tree) && !isStopClearedByLaterCleanRound(s, rev, summary.records),
  );
  const reviewedAtRev = atRev.length > 0 || hasRealStopAtRev;
  for (const stop of ledger.stops) {
    if (stop.head !== rev.head && stop.tree !== rev.tree) continue;
    if (isStopClearedByLaterCleanRound(stop, rev, summary.records)) continue;
    const real = stop.unresolved_blockers.filter(b => b && b !== '?::');
    if (stop.source === 'cap-refusal' && !reviewedAtRev && real.length > 0 && real.every(b => priorHeadBlockers.has(b))) {
      continue;
    }
    for (const b of real) candidates.add(b);
  }
  if (candidates.size === 0) return [];
  if (!hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env)) return [...candidates].sort();
  const ruled = readRuledNotes(cwd, env, summary.branch);
  const gated = readGateDispositions(cwd, env, summary.branch);
  return [...candidates].filter(b => !isFindingClosed(cwd, rev.head, b, ruled, gated)).sort();
}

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
    r => !r.voices_only && r.pass_id !== 'codex-review'
      && (r.status === 'clean' || r.status === 'issues_found')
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
  const rangeRes = commitsInRange(cwd, reviewed.head, head);
  if (!rangeRes.ok) {
    return { ok: false, reason: rangeRes.reason };
  }
  const rangeCommits = rangeRes.commits;
  const rawShipRows = loadHydratedShipRows(summary.review_log);
  const resolveCached = makeCachedCommitResolver(cwd);
  const outsideCheckerFor = makeOutsideCheckerFactory(cwd, opts.base);
  const reviewedBlockers = new Set<string>();
  for (let i = 0; i < rangeCommits.length; i++) {
    const rc = rangeCommits[i]!;
    const voiceAtC = scanVoiceBlockersFromRows(rawShipRows, rc, resolveCached, outsideCheckerFor);
    for (const b of voiceAtC.open) reviewedBlockers.add(b);
    if (voiceAtC.unlocated) {
      return { ok: false, reason: `unresolved unlocated voice blocking finding(s) at ${rc.head.slice(0, 12)}` };
    }
    const postCleanAtC = postCleanRecordsAt(summary.records, rc);
    for (const r of postCleanAtC) {
      for (const b of r.blocking_open) if (b && b !== '?::') reviewedBlockers.add(b);
      if (r.unlocated_blocking) {
        return { ok: false, reason: `unresolved unlocated blocking finding(s) at ${rc.head.slice(0, 12)}` };
      }
    }
    const laterRange = rangeCommits.slice(i);
    for (const stop of summary.stops) {
      if (stop.head !== rc.head && (!rc.tree || stop.tree !== rc.tree)) continue;
      if (isStopClearedInRange(stop, laterRange, summary.records)) continue;
      if (stop.source === 'stop' && stop.unresolved_blockers.includes('?::')) {
        return { ok: false, reason: `unresolved unlocated stop blocker(s) at ${rc.head.slice(0, 12)}` };
      }
      for (const b of stop.unresolved_blockers) if (b && b !== '?::') reviewedBlockers.add(b);
    }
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

function commitsInRange(cwd: string, fromHead: string, toHead: string): { ok: true; commits: Array<{ head: string; tree: string }> } | { ok: false; reason: string } {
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
    const revOut = git(cwd, ['rev-list', '--ancestry-path', '--reverse', '--format=%H %T', `${fromHead}..${toHead}`]);
    if (revOut === null) {
      return { ok: false, reason: `could not enumerate commit history between ${fromHead.slice(0, 12)} and ${toHead.slice(0, 12)}` };
    }
    for (const line of revOut.split('\n')) {
      const m = /^([0-9a-f]{40})\s+([0-9a-f]{40})$/i.exec(line.trim());
      if (m) add(m[1]!, m[2]!);
    }
    add(toHead, git(cwd, ['rev-parse', '--verify', '--quiet', `${toHead}^{tree}`]) ?? '');
  }
  return { ok: true, commits: out };
}

function priorBlockersFixedOnDescendant(
  cwd: string,
  env: Env,
  summary: BranchRoundSummary,
  ledger: BranchRoundLedger,
  rev: ExactRevision,
  rawShipRows: readonly Record<string, any>[],
  resolveCached: (c: string, fallback?: string) => { head: string; tree: string },
  outsideCheckerFor: OutsideCheckerFor,
): boolean {
  const completed = summary.records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
  const canCheckApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
  const ruled = canCheckApprovals ? readRuledNotes(cwd, env, summary.branch) : [];
  const gated = canCheckApprovals ? readGateDispositions(cwd, env, summary.branch) : [];
  const priorPoints = new Map<string, string>();
  for (const r of completed) {
    if (r.head === rev.head || r.tree === rev.tree) continue;
    if (SHA40.test(r.head) && !priorPoints.has(r.head)) priorPoints.set(r.head, r.tree);
  }
  for (const s of ledger.stops) {
    if (s.head === rev.head || s.tree === rev.tree) continue;
    if (SHA40.test(s.head) && !priorPoints.has(s.head)) priorPoints.set(s.head, s.tree);
  }
  for (const [pHead, pTree] of priorPoints.entries()) {
    const postAtP = postCleanRecordsAt(completed, { head: pHead, tree: pTree });
    const voiceAtP = scanVoiceBlockersFromRows(rawShipRows, { head: pHead, tree: pTree }, resolveCached, outsideCheckerFor);
    const pOpenSet = new Set<string>();
    for (const r of postAtP) {
      if (r.unlocated_blocking) return false;
      for (const b of r.blocking_open) if (b && b !== '?::') pOpenSet.add(b);
    }
    if (voiceAtP.unlocated) return false;
    for (const b of voiceAtP.open) if (b && b !== '?::') pOpenSet.add(b);
    for (const stop of ledger.stops) {
      if (stop.head !== pHead && (!pTree || stop.tree !== pTree)) continue;
      if (isStopClearedByLaterCleanRound(stop, { head: pHead, tree: pTree }, completed)) continue;
      if (stop.source === 'stop' && stop.unresolved_blockers.includes('?::')) return false;
      for (const b of stop.unresolved_blockers) if (b && b !== '?::') pOpenSet.add(b);
    }
    const stillOpen = [...pOpenSet].filter(b => !isFindingClosed(cwd, rev.head, b, ruled, gated));
    if (stillOpen.length === 0) continue;
    if (!isAncestor(cwd, pHead, rev.head)) return false;
    const diffOut = git(cwd, ['diff', '--name-only', '--no-renames', pHead, rev.head]);
    if (diffOut === null) return false;
    const changedFiles = new Set(diffOut.split('\n').map(l => l.trim().replace(/^\.\//, '')).filter(Boolean));
    for (const b of stillOpen) {
      const m = /^([^:\s]+):/.exec(b);
      const filePath = m?.[1]?.replace(/^\.\//, '') ?? '';
      if (!filePath || filePath === '?' || !changedFiles.has(filePath)) return false;
    }
  }
  return true;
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

function checkManifestGate(cwd: string, env: Env, summary: BranchRoundSummary, ledger: BranchRoundLedger, manifestPath: string, meta: ManifestStartMeta, opts: DispatchGateOptions): DispatchGateResult {
  const rev = summary.revision;
  const activeVoice = (ledger.voice_slots ?? []).find(v => v.head === rev.head && v.tree === rev.tree);
  if (summary.unconsumed_starts.length > 0) {
    if (matchesOriginalInterruptedManifest(cwd, manifestPath, meta, summary.rounds, summary.cap, summary.unconsumed_starts, { admittedVoiceOut: activeVoice?.out })) return { allowed: true, mode: 'resume', summary, lines: [] };
    const why = `manifest ${manifestPath} does not match the unconsumed unmatched review start(s) on branch ${summary.branch} (verified rounds=${summary.rounds}/${summary.cap}); refusing unrelated manifest dispatch`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatAmbiguousStartEscalation(summary, why) };
  }
  const mfDir = path.dirname(manifestPath);
  const manifestLedger = typeof meta.ledger === 'string' && meta.ledger.trim()
    ? meta.ledger
    : path.join(mfDir, 'review-ledger.jsonl');
  if (!meta.voices_only && !isGenuineTargetedManifest(meta) && (meta.retired_zero_readers === true || isZeroReaderCancelledLedger(manifestLedger, meta))) {
    const why = `manifest ${manifestPath} was cancelled with zero dispatched readers and retired; start a fresh pass with gstack-review-dispatch pass instead of resuming it`;
    return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
  }
  const capRefusedHere = ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary));
  const blockerCapRefusalAtHead = summary.unresolved_blockers.length > 0
    && ledger.stops.some(s => isActiveCapRefusalAt(s, rev, summary) && s.unresolved_blockers.some(b => b && b !== '?::'));
  const matched = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && matchesAdmittedOut(mfDir, r.out) && (!meta.out || matchesAdmittedOut(meta.out, r.out)) && ((meta.round_id && r.id === meta.round_id) || (!meta.pass || !r.pass_id || normalizePassId(r.pass_id) === normalizePassId(meta.pass))));
  const matchedRecord = matched ? summary.records.find(r => r.id === matched.id) : undefined;
  const matchedVoiceLogged = matched?.voices_only === true && hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''), Date.parse(matched.started_at));
  const matchedStartMs = matched ? Date.parse(matched.started_at) : NaN;
  const matchedFinalized = !!matched && ((!!matchedRecord && !!matchedRecord.completed_at && (!Number.isFinite(matchedStartMs) || Date.parse(matchedRecord.completed_at) >= matchedStartMs) && (matchedRecord.status === 'clean' || matchedRecord.status === 'issues_found' || matchedRecord.status === 'stopped')) || matchedVoiceLogged);
  const sameStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.pass_id !== 'codex-review');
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
    if (isSelfDeadlockCapRefusal(s, rev) || isStopClearedByLaterCleanRound(s, rev, summary.records)) return true;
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
    && !(exactValidForVoices && hasPendingManifestVoices(meta) && !voiceDone && stopClearedForVoices(s)),
  );
  const matchedRuledDispositioned = Boolean(
    matchedRecord
    && matchedRecord.status === 'issues_found'
    && exactValidForVoices
    && canCheckManifestApprovals
    && isRuledDispositionedRound(cwd, rev.head, matchedRecord, getManifestRuled(), getManifestGated()),
  );
  const step9AllowsVoices = Boolean(matchedRecord && isCleanWithoutOpen(matchedRecord))
    || matchedRuledDispositioned
    || (matchedRecord?.status === 'issues_found' && isGateClassManifest(meta) && !opts.isResume);
  const sharedVoicesContinue = Boolean(
    matched && !matched.voices_only && !meta.voices_only && matchedFinalized
    && isVoicesCall && cleanUnchangedTree && step9AllowsVoices && !capRefusedVoices
    && !voiceDone && hasPendingManifestVoices(meta) && !(activeVoiceLive && !matchedVoice) && !otherSharedStarted,
  );
  if (meta.read_only) {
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
  const targetedManifestAllowed = isGenuineTargetedManifest(meta)
    && ((opts.kind === 'stage' && opts.stage === 'voices')
      || (opts.kind === 'pass' && !opts.voicesOnly)
      || (opts.kind === 'render' && opts.role === 'targeted'))
    && (!capRefusedHere || (cleanUnchangedTree && evaluateRuledEditsAt(cwd, env, summary, rev.head, { base: opts.base, excluded: opts.excluded, scoped: opts.scoped }).ok));
  if ((matched && !matchedFinalized) || sharedVoicesContinue || (meta.voices_only && matchedVoice && sameStep9 && !voiceDone) || targetedManifestAllowed || (summary.rounds < summary.cap && !blockerCapRefusalAtHead)) return { allowed: true, mode: 'resume', summary, lines: [] };
  const why = matchedFinalized && isVoicesCall && !cleanUnchangedTree
    ? `working tree changed after round ${matched!.pass_id ?? matched!.id} finished (${rev.head.slice(0, 12)}/${rev.wtree.slice(0, 12)}); refusing Step 11 voices on mutated tree at ${summary.rounds}/${summary.cap}`
    : matchedFinalized
      ? `manifest ${manifestPath} already finalized round ${matched!.pass_id ?? matched!.id} and branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap})`
      : `manifest ${manifestPath} is not an active admitted round and branch ${summary.branch} has reached the ${summary.cap}-round cap (${summary.rounds}/${summary.cap})`;
  return { allowed: false, mode: 'blocked', summary, reason: why, lines: formatCapEscalation(summary, why) };
}

export function evaluateDispatchGate(cwd: string, env: Env = process.env, opts: DispatchGateOptions): DispatchGateResult | null {
  const includeRunPasses = opts.kind === 'pass' && !opts.voicesOnly && opts.nextStep !== 'voices' && opts.nextStep !== 'done' && opts.nextStep !== 'targeted';
  const summary = opts.summary ?? readBranchRoundSummary(cwd, env, { branch: opts.branch, base: opts.base, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last, includeRunPasses });
  if (!summary) return null;
  const rev = summary.revision;
  const ledger = readBranchRoundLedger(summary.file, rev.branch, rev.slug);
  const rawShipRows = loadHydratedShipRows(summary.review_log);
  const resolveCached = makeCachedCommitResolver(cwd);
  const outsideCheckerFor = makeOutsideCheckerFactory(cwd, opts.base);
  const { retryable } = reconcileRounds(cwd, ledger, summary.review_log, rev, { rawShipRows, resolveCached, outsideCheckerFor, base: opts.base });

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
  if ((opts.voicesOnly || opts.nextStep === 'voices') && opts.kind !== 'stage') {
    const hasStep9 = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && r.pass_id !== 'codex-review');
    const voiceDone = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && (r.voices_only || r.pass_id === 'codex-review')) || hasVoiceRowAt(summary.review_log, rev, c => resolveCommit(cwd, c, ''));
    const activeVoice = (ledger.voice_slots ?? []).find(v => v.head === rev.head && v.tree === rev.tree);
    const sharedPending = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasPendingManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const sharedStarted = ledger.rounds.find(r => r.head === rev.head && r.tree === rev.tree && !r.voices_only && !!r.out && hasStartedManifestVoices(readManifestMeta(path.join(r.out, 'pass-manifest.json'))));
    const canCheckVoiceApprovals = hasApprovalsSource(resolveStateRoot(env), summary.slug, summary.branch, env);
    let voiceRuled: readonly RuledNote[] | null = null;
    let voiceGated: readonly GateDisposition[] | null = null;
    const stopClearedHere = (s: BranchRoundStop): boolean => {
      if (isSelfDeadlockCapRefusal(s, rev) || isStopClearedByLaterCleanRound(s, rev, summary.records)) return true;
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
      } else if (!activeCapRefusalAtHead) {
        return { allowed: true, mode: 'resume', summary, lines: [] };
      }
    }
  }
  const failedSameRev = retryable.findLast(r => r.head === rev.head && r.tree === rev.tree && (!r.wtree || r.wtree === rev.wtree));
  const finalizedHere = summary.records.some(r => r.head === rev.head && r.tree === rev.tree && !!r.completed_at)
    || ledger.stops.some(s => s.head === rev.head && s.tree === rev.tree && !isSupersededCapRefusal(s, rev, summary));
  if (failedSameRev && summary.rounds < summary.cap && !finalizedHere && !blockerCapRefusalAtHead && (opts.kind === 'pass' || opts.kind === 'plan')) {
    return { allowed: true, mode: 'retry-incomplete', summary, supersedes: failedSameRev.id, lines: [`ROUND_RETRY: superseding incomplete pass ${failedSameRev.pass_id ?? failedSameRev.id} on exact ${rev.head.slice(0, 12)}/${rev.tree.slice(0, 12)} without consuming an extra round`] };
  }
  if (summary.rounds < summary.cap && !blockerCapRefusalAtHead) return { allowed: true, mode: 'normal', summary, lines: summary.rounds > 0 ? [formatEvidenceLine(summary.evidence)] : [] };

  const postCleanAtRev = postCleanRecordsAt(summary.records, rev);
  const hasUnlocatedAtHead = postCleanAtRev.some(r => r.unlocated_blocking)
    || scanVoiceBlockersFromRows(rawShipRows, rev, resolveCached, outsideCheckerFor).unlocated
    || ledger.stops.some(
      s => s.source === 'stop' && (s.head === rev.head || s.tree === rev.tree)
        && s.unresolved_blockers.includes('?::')
        && !isStopClearedByLaterCleanRound(s, rev, summary.records),
    );
  const readOnlyAlreadyUsedHere = ledger.rounds.some(
    r => r.read_only === true && r.head === rev.head && r.tree === rev.tree && inspectDispatchRound(r).state !== 'cancelled_zero_readers',
  );
  const auth = (opts.kind === 'plan' || opts.kind === 'pass')
    && opts.readOnly === true
    && opts.nextStep === 'full'
    && cleanTree
    && !opts.blockingOpen
    && !summary.evidence.valid
    && !readOnlyAlreadyUsedHere
    ? readAuthorizedReadOnlyReview(cwd, env, summary.branch, rev.head)
    : null;
  if (
    auth
    && !hasUnlocatedAtHead
    && openBlockersAtRevision(cwd, env, summary, ledger, rev, rawShipRows, resolveCached, outsideCheckerFor).length === 0
    && priorBlockersFixedOnDescendant(cwd, env, summary, ledger, rev, rawShipRows, resolveCached, outsideCheckerFor)
  ) {
    return {
      allowed: true,
      mode: 'read-only-verify',
      summary,
      lines: [
        `READ_ONLY_VERIFICATION: authorized head=${rev.head.slice(0, 12)} tree=${rev.tree.slice(0, 12)} approval=${auth.id} by=${auth.by} (non-mutating final verification pass at rounds=${summary.rounds}/${summary.cap}; no fix round)`,
      ],
    };
  }

  const lines = formatCapEscalation(summary);
  return { allowed: false, mode: 'blocked', summary, reason: lines[0], lines };
}

export function activeRunId(cwd: string): string | undefined {
  const read = readRunRecord(cwd);
  return read.kind === 'record' ? read.record.run : read.kind === 'legacy' ? read.run : undefined;
}

function activeOpenRunId(cwd: string): string | undefined {
  const read = readRunRecord(cwd);
  return read.kind === 'record' && read.record.state === 'open' ? read.record.run : undefined;
}

function appendCapRefusalStop(ledger: BranchRoundLedger, summary: BranchRoundSummary, run?: string, reason?: string): boolean {
  const rev = summary.revision;
  const last = ledger.stops.at(-1);
  if (
    last
    && last.head === rev.head
    && last.tree === rev.tree
    && last.source === 'cap-refusal'
    && !isSupersededCapRefusal(last, rev, summary)
    && JSON.stringify(last.unresolved_blockers) === JSON.stringify(summary.unresolved_blockers)
  ) return false;
  const maxExistingMs = Math.max(
    ledger.rounds.reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    summary.records.reduce((m, r) => Math.max(m, Date.parse(r.started_at) || 0, Date.parse(r.completed_at ?? '') || 0), 0),
    ledger.stops.reduce((m, s) => Math.max(m, Date.parse(s.at) || 0), 0),
  );
  const at = new Date(Math.max(Date.now(), maxExistingMs + 1)).toISOString();
  ledger.stops.push({ at, run, head: rev.head, tree: rev.tree, rounds: summary.rounds, cap: summary.cap, reason: reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...summary.unresolved_blockers], evidence_paths: [...summary.preserved_evidence], source: 'cap-refusal' });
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
export function recordExternalPrHistory(cwd: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; unmatchedRounds?: number; unmatchedFull?: number; pass?: number; last?: 'none' | 'full'; branch?: string } = {}): { ok: true } | { ok: false; error: string } {
  if (!((opts.priorRounds ?? 0) > 0 || (opts.priorFull ?? 0) > 0 || (opts.unmatchedRounds ?? 0) > 0 || (opts.unmatchedFull ?? 0) > 0)) return { ok: true };
  try {
    const held = withGateLock(cwd, () => {
      claimSlugForWrite(cwd, env);
      const s = readBranchRoundSummary(cwd, env, { branch: opts.branch });
      if (!s) return { ok: false as const, error: 'unable to resolve exact branch revision' };
      const l = readBranchRoundLedger(s.file, s.branch, s.slug);
      if (absorbExternalPrior(l, s, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last, unmatchedRounds: opts.unmatchedRounds, unmatchedFull: opts.unmatchedFull })) writeBranchRoundLedger(s.file, l);
      return { ok: true as const };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}
function setReconciledExternalPrior(
  cwd: string,
  env: Env,
  opts: { unmatchedRounds: number; unmatchedFull: number; branch?: string },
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
      if (nextExtR !== prevR || nextExtF !== prevF) {
        if (nextExtR > 0) l.external_prior_rounds = nextExtR;
        else delete l.external_prior_rounds;
        if (nextExtF > 0) l.external_prior_full = nextExtF;
        else delete l.external_prior_full;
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
        writeBranchRoundLedger(loc.file, l);
      }
      return { ok: true as const, retired };
    });
    return 'code' in held ? { ok: false, error: `${held.code}: ${held.message}` } : held;
  } catch (e: unknown) { return { ok: false, error: (e as Error)?.message ?? String(e) }; }
}

export function hydrateExternalPrHistory(cwd: string, base: string, env: Env = process.env, opts: { priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full'; branch?: string } = {}): { summary: BranchRoundSummary | null; priorRounds: number; priorFull: number; persistError?: string } {
  const prR = Math.max(opts.priorRounds ?? 0, opts.priorFull ?? 0), prF = opts.priorFull ?? 0;
  const s = readBranchRoundSummary(cwd, env, { ...opts, base });
  if (!s) return { summary: s, priorRounds: prR, priorFull: prF };
  const fixRecords = s.records.filter(r => !r.read_only);
  const ledger = readBranchRoundLedger(s.file, s.branch, s.slug);
  const hasStaleExtCandidate = (ledger.external_prior_rounds ?? 0) > 0 && fixRecords.length < s.cap;
  if (s.rounds >= s.cap && !hasStaleExtCandidate) return { summary: s, priorRounds: prR, priorFull: prF };
  const openRun = activeOpenRunId(cwd);
  const rawPassed = opts.last === 'full' ? Math.max(0, Math.floor(opts.pass ?? 0)) : 0;
  const localFullForOpenRun = openRun
    ? fixRecords.filter(r => r.round_kind === 'full' && (!r.run || sameRun(r.run, openRun))).length
    : 0;
  const passedInRun = openRun ? Math.min(rawPassed, localFullForOpenRun) : 0;
  const found = discoverOpenPrHistory(cwd, base, env, { activeRun: openRun, passedInRun, localRecords: fixRecords });
  if (!found) return { summary: s, priorRounds: prR, priorFull: prF };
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
  const nextR = Math.max(prR, found.priorRounds), nextF = Math.max(prF, found.priorFull);
  const persisted = canAuthoritativelyReconcile
    ? setReconciledExternalPrior(cwd, env, { unmatchedRounds: reconciledR, unmatchedFull: reconciledF, branch: opts.branch })
    : recordExternalPrHistory(cwd, env, {
        priorRounds: nextR, priorFull: nextF,
        unmatchedRounds: found.unmatchedRounds, unmatchedFull: found.unmatchedFull,
        pass: opts.pass, last: opts.last, branch: opts.branch,
      });
  const summary = readBranchRoundSummary(cwd, env, {
    ...opts, base,
    ...(persisted.ok ? {} : { priorRounds: nextR, priorFull: nextF, unmatchedRounds: found.unmatchedRounds, unmatchedFull: found.unmatchedFull }),
  });
  return { summary, priorRounds: nextR, priorFull: nextF, ...(persisted.ok ? {} : { persistError: persisted.error }) };
}

export function recordCapRefusal(cwd: string, env: Env = process.env, opts: { run?: string; reason?: string; branch?: string; base?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full' } = {}): BranchRoundSummary | null {
  const held = withGateLock(cwd, () => {
    claimSlugForWrite(cwd, env);
    const summary = readBranchRoundSummary(cwd, env, { branch: opts.branch, base: opts.base, priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last });
    if (!summary) return null;
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    const extDirty = absorbExternalPrior(ledger, summary, opts.priorRounds, opts.priorFull, { pass: opts.pass, last: opts.last });
    if (appendCapRefusalStop(ledger, summary, opts.run ?? activeRunId(cwd), opts.reason) || extDirty) {
      writeBranchRoundLedger(summary.file, ledger);
    }
    return summary;
  });
  return held && 'code' in held ? null : held;
}

export function recordDispatchedRound(
  cwd: string,
  env: Env,
  opts: { out: string; passId: string; ledger: string; merged: string; base: string; run?: string; voicesOnly?: boolean; auditOnly?: boolean; nextStep?: string; readOnly?: boolean; branch?: string; priorRounds?: number; priorFull?: number; pass?: number; last?: 'none' | 'full' },
): { ok: true; gate: DispatchGateResult; round?: BranchReviewRound } | { ok: false; gate: DispatchGateResult } {
  const held = withGateLock(cwd, () => {
    claimSlugForWrite(cwd, env);
    const gate = evaluateDispatchGate(cwd, env, {
      kind: 'pass', out: opts.out, passId: opts.passId,
      voicesOnly: opts.voicesOnly, auditOnly: opts.auditOnly, nextStep: opts.nextStep, readOnly: opts.readOnly, branch: opts.branch, base: opts.base,
      priorRounds: opts.priorRounds, priorFull: opts.priorFull, pass: opts.pass, last: opts.last,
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
      if ((!skipPoisonOnValidHead && appendCapRefusalStop(ledger, summary, run, gate.reason)) || extDirty) {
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
        existing.started_at = now; existing.status = 'in_progress';
        for (const p of evidence) if (!existing.evidence_paths.includes(p)) existing.evidence_paths.push(p);
        writeBranchRoundLedger(summary.file, ledger);
        return { ok: true as const, gate, round: existing };
      }
    }

    const readOnlyAuth = gate.mode === 'read-only-verify' ? readAuthorizedReadOnlyReview(cwd, env, rev.branch, rev.head) : null;
    const round: BranchReviewRound = {
      id: `dispatch:${rev.head.slice(0, 12)}:${rev.tree.slice(0, 12)}:${ledger.rounds.length + 1}:${randomUUID().slice(0, 8)}`,
      round_kind: 'full', source: 'dispatch', ...(opts.voicesOnly ? { voices_only: true as const } : {}),
      ...(gate.mode === 'read-only-verify' ? { read_only: true as const, ...(readOnlyAuth ? { read_only_approval: readOnlyAuth.id } : {}) } : {}),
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
  opts: { run: string; head: string; tree: string; passes: number; unresolvedBlockers: string[]; evidencePaths?: string[]; reason?: string; branch?: string },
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
      ledger.stops.push({ at: now, run: opts.run, head, tree, rounds: totalRounds, cap: BRANCH_ROUND_CAP, reason: opts.reason ?? 'PR_ROUND_CAP', unresolved_blockers: [...new Set(opts.unresolvedBlockers)], evidence_paths: paths, source: 'stop' });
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
    const stopRev = { head, tree: tree || summary.revision.tree };
    const isRuledAtHead = (r: BranchReviewRound) =>
      canReadApprovals && isRuledDispositionedRound(cwd, head, r, getRuled(), getGated());
    const unclearedStops = summary.stops.filter(
      s => (s.head === head || (tree && s.tree === tree))
        && !isSupersededCapRefusal(s, stopRev, summary)
        && !isStopClearedByLaterCleanRound(s, { head, tree }, summary.records, isRuledAtHead),
    );
    const hasUnclearRealStopPlaceholder = unclearedStops.some(
      s => s.source === 'stop' && s.unresolved_blockers.includes('?::'),
    );
    if (unclearedStops.length > 0) {
      const latestStop = unclearedStops.at(-1)!;
      const stopRealBlockers = [...new Set(unclearedStops.flatMap(s => s.unresolved_blockers.filter(b => b && b !== '?::')))];
      const stopHadLegacyPlaceholder = unclearedStops.some(s => s.unresolved_blockers.includes('?::'));
      const hasCapRefusal = unclearedStops.some(s => s.source === 'cap-refusal');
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
      if (hasUnclearRealStopPlaceholder) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} carries an unresolved unlocated stop blocker at ${head.slice(0, 12)}/${tree.slice(0, 12)}; park for human review`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const allStopBlockersDispositioned = stopRealBlockers.length > 0 && openFromStop.length === 0
        && !stopHadLegacyPlaceholder
        && summary.unresolved_blockers.length === 0 && !summary.revision.dirty
        && summary.records.some(r => !r.voices_only && r.head === head && (!tree || r.tree === tree) && (r.status === 'clean' || r.status === 'issues_found'));
      const exactEvidenceValid = summary.evidence.valid && summary.evidence.head.toLowerCase() === head;
      if ((hasCapRefusal || (stopHadLegacyPlaceholder && summary.rounds >= summary.cap)) && !exactEvidenceValid && !allStopBlockersDispositioned) {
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
      const completedAll = summary.records.filter(r => r.status === 'clean' || r.status === 'issues_found' || r.status === 'stopped');
      const atHeadCompleted = completedAll.filter(r => r.head === head || (tree && r.tree === tree));
      const postCleanAtHead = postCleanRecordsAt(completedAll, { head, tree });
      const rawShipRows = loadHydratedShipRows(summary.review_log);
      const resolveCached = makeCachedCommitResolver(cwd);
      const outsideCheckerFor = makeOutsideCheckerFactory(cwd, opts.base);
      const voiceAtHead = scanVoiceBlockersFromRows(rawShipRows, { head, tree: tree || summary.revision.tree }, resolveCached, outsideCheckerFor);
      const headCandidates = new Set<string>(voiceAtHead.open);
      for (const r of postCleanAtHead) for (const b of r.blocking_open) if (b && b !== '?::') headCandidates.add(b);
      const openAtHead = [...headCandidates]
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
        || voiceAtHead.unlocated
        || hasUnclearRealStopPlaceholder,
      );
      if (unlocatedAtHead) {
        return {
          blocked: true,
          reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved unlocated blocking finding(s) at ${head.slice(0, 12)}; log file-scoped finding ids or park for human review`,
          blockers: [], head, tree, evidence_paths: summary.preserved_evidence,
        };
      }
      const carryMeta = opts.body ? extractReceipt(opts.body).receipt?.carry : undefined;
      const carryFromRaw = carryMeta?.from;
      const carryFrom = typeof carryFromRaw === 'string' && SHA40.test(carryFromRaw) ? carryFromRaw.toLowerCase() : '';
      const hasSubstantiveAtHead = atHeadCompleted.some(r => !r.voices_only && (r.status === 'clean' || r.status === 'issues_found'));
      if (carryFrom && carryFrom !== head && !hasSubstantiveAtHead) {
        let range: Array<{ head: string; tree: string }> = [];
        if (isAncestor(cwd, carryFrom, head)) {
          const rangeRes = commitsInRange(cwd, carryFrom, head);
          if (!rangeRes.ok) {
            return { blocked: true, reason: rangeRes.reason, blockers: [], head, tree, evidence_paths: summary.preserved_evidence };
          }
          range = rangeRes.commits;
        } else {
          const fromResolved = resolveCached(carryFrom, '');
          range.push({ head: carryFrom, tree: fromResolved.tree });
          const seenTrees = new Set(fromResolved.tree ? [fromResolved.tree] : []);
          for (const ct of Array.isArray(carryMeta?.trees) ? carryMeta.trees : []) {
            const tl = typeof ct === 'string' && SHA40.test(ct) ? ct.toLowerCase() : '';
            if (tl && !seenTrees.has(tl)) { seenTrees.add(tl); range.push({ head: carryFrom, tree: tl }); }
          }
        }
        const ancCandidates = new Set<string>();
        for (let i = 0; i < range.length; i++) {
          const rc = range[i]!;
          const vAtC = scanVoiceBlockersFromRows(rawShipRows, rc, resolveCached, outsideCheckerFor);
          for (const b of vAtC.open) if (b && b !== '?::') ancCandidates.add(b);
          if (vAtC.unlocated) {
            return { blocked: true, reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved unlocated voice blocking finding(s) on carried ancestor ${rc.head.slice(0, 12)}`, blockers: [], head, tree, evidence_paths: summary.preserved_evidence };
          }
          for (const r of postCleanRecordsAt(completedAll, rc)) {
            for (const b of r.blocking_open) if (b && b !== '?::') ancCandidates.add(b);
            if (r.unlocated_blocking) {
              return { blocked: true, reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved unlocated blocking finding(s) on carried ancestor ${rc.head.slice(0, 12)}`, blockers: [], head, tree, evidence_paths: summary.preserved_evidence };
            }
          }
          const laterRange = range.slice(i);
          for (const stop of summary.stops) {
            if (stop.source !== 'stop' || (stop.head !== rc.head && (!rc.tree || stop.tree !== rc.tree))) continue;
            if (isStopClearedInRange(stop, laterRange, completedAll)) continue;
            if (stop.unresolved_blockers.includes('?::')) {
              return { blocked: true, reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved unlocated stop blocker(s) on carried ancestor ${rc.head.slice(0, 12)}`, blockers: [], head, tree, evidence_paths: summary.preserved_evidence };
            }
            for (const b of stop.unresolved_blockers) if (b && b !== '?::') ancCandidates.add(b);
          }
        }
        const openAnc = [...ancCandidates].filter(b => !isFindingClosed(cwd, head, b, getRuled(), getGated()));
        if (openAnc.length > 0) {
          return { blocked: true, reason: `branch ${summary.branch} is at the ${summary.cap}-round cap (${summary.rounds}/${summary.cap}) with unresolved blocking findings on carried ancestor ${carryFrom.slice(0, 12)}: ${openAnc.join(', ')}`, blockers: openAnc, head, tree, evidence_paths: summary.preserved_evidence };
        }
      }
    }
  }

  if (opts.body) {
    const runs = receiptRuns(opts.body);
    const current = extractReceipt(opts.body).receipt;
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

export function branchPreflightLines(summary: BranchRoundSummary): string[] {
  return formatBranchPreflightLines({
    branch: summary.branch, rounds: summary.rounds, cap: summary.cap, full: summary.full, scoped: summary.scoped,
    runs: summary.runs, heads: new Set(summary.records.map(r => r.head)).size,
    unconsumedCount: summary.unconsumed_starts.length, evidenceLine: formatEvidenceLine(summary.evidence),
    ambiguousLines: summary.unconsumed_starts.length > 0 ? formatAmbiguousStartEscalation(summary) : [],
  });
}
