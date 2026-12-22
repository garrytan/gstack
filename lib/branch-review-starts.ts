/**
 * branch-review-starts — fail-closed detection and original-manifest matching for
 * unconsumed .review-starts/<token>.json entries not bound to a counted round.
 *
 * Also holds pure runtime-safe canonicalPath and ledger-JSONL reader helpers so
 * installed bin/ tools never pull lib/review-brief.ts -> ../scripts/resolvers/.
 *
 * Never uses timestamp ordering or same-tree matching alone to dismiss an unmatched
 * start, never synthesizes a round, and never advises manual file deletion.
 */
import { isRetiredRole } from './code-reviewers';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { types as utilTypes } from 'node:util';
import type { Env } from './approval-record';
import { branchRoundsPath, passNamed, recordedPasses, type RecordedPass } from './branch-rounds-path';
import { isFiledAsNote, statedCategory } from './finding-category';
import { ghSpawnSync } from './gh-poll';
import { detectGitHost, parseRemoteUrl } from './git-host';
import { guardBranchLedgerWrite, isAuthoritativeForChannel, isLabOriginatedRecord } from './lab-provenance';
import {
  classifyFindingState, classifyReviewLogRowStatus, DERIVED_FAILED_SYM, findingBlocks, findingId, isOpenFinding,
  hasGateTag, isAuthorizedNonBlockingNote, isRank4Severity, resolveAuthoritativeRowFindings, RESOLVED_FINDINGS_SYM,
  rowHasAnonymousOpenBlocker, rowHasOpenBlockingFinding, rowOpenBlockers,
  VOICE_BLOCKING_OPEN_SYM, VOICE_UNLOCATED_BLOCKING_SYM,
} from './review-finding-state';
import { ledgerIdOf, parsePassQualifiedLedgerId, rowFindingMatchesOpenId } from './review-ledger-id';
import { isVerifiedOutsideDeferred, prOutsideDiffChecker } from './review-outside-defer';

export {
  classifyReviewLogRowStatus, DERIVED_FAILED_SYM, findingBlocks, findingId,
  RESOLVED_FINDINGS_SYM, rowHasAnonymousOpenBlocker, rowHasOpenBlockingFinding, rowOpenBlockers,
  VOICE_BLOCKING_OPEN_SYM, VOICE_UNLOCATED_BLOCKING_SYM,
};
import { isAttemptScopedStopReason, isMachineLocalRefusalReason, isPermanentConvergenceStop, isPreservedMachineLocalStopReason, isStaleCapOnlyStop, isTransientOrReversibleStop, isTypedStop } from './review-convergence-types';
import { isHardReceiptStop, isReceiptStopPermanentWithLedger, type LocalStopMatchLike } from './review-convergence-voices';
import { splitAgentNotes, withAgentNotes } from './agent-notes';
import { prExternalPriorRounds, type PrPriorTotals } from './pr-review-history';
import { extractReceipt, receiptRun, receiptRuns, runId, sameRun, type ReceiptRun } from './ship-receipt';
import { defaultBaseBranch, isOfflineEnv } from './default-base';
import { resolveBase } from './gate-diff/git';
import { atomicWriteSync } from './fs-atomic';
import { canonicalPath } from './kept-pass-files';
import { FINDING_PROOF, provesFinding } from './finding-proof';
import { givesReason, READER_ANSWER } from './reader-answer';
export { canonicalPath };
import { spawnSync } from './spawn-sync';
import { withFileLock } from './spend-ledger';
import { resolveStateRoot } from './state-root';

export const START_UUID = /^[0-9a-f-]{36}$/i;
export const ABORTABLE_START_SKILLS = new Set(['review', 'adversarial-review']);
const START_SKILLS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review', 'ship']);
const VOICE_START_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'codex-review']);
const SHA40_RE = /^[0-9a-f]{40,64}$/i;
const HEX_COMMIT_RE = /^[0-9a-f]{7,64}$/i;

function outsideDiffMatchesResolvedBase(cwd: string, chosenBase: string, targetHead?: string): boolean {
  const rawBase = chosenBase.trim();
  const hadOrigin = rawBase.startsWith('origin/');
  const branch = hadOrigin ? rawBase.slice('origin/'.length) : rawBase;
  if (!branch || branch === 'HEAD' || branch.startsWith('-') || branch.startsWith('refs/')) return false;
  const rev = (spec: string) => {
    const r = spawnSync('git', ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', '--end-of-options', spec], { cwd, encoding: 'utf8', timeout: 5_000 });
    return r.status === 0 ? (r.stdout ?? '').trim().toLowerCase() : undefined;
  };
  const head = targetHead !== undefined ? (/^[0-9a-f]{7,40}$/i.test(targetHead) ? rev(`${targetHead}^{commit}`) : undefined) : rev('HEAD^{commit}');
  if (!head) return false;
  const resolved = resolveBase(rawBase, cwd, head);
  if (!resolved?.sha) return false;
  const checkerSha = rev(`refs/remotes/origin/${branch}^{commit}`) ?? (!hadOrigin ? rev(`refs/heads/${branch}^{commit}`) : undefined);
  return Boolean(checkerSha && checkerSha === resolved.sha.toLowerCase());
}

export function makeLazyOutsideDiff(cwd?: string, base?: string, env?: Env, targetHead?: string): ((p: string) => boolean) | undefined {
  if (!cwd) return undefined;
  let loaded = false;
  let fn: ((p: string) => boolean) | undefined;
  return (p: string) => {
    if (!loaded) {
      loaded = true;
      const explicit = base?.trim();
      let chosenBase: string | undefined;
      if (explicit) {
        chosenBase = explicit;
      } else {
        const found = defaultBaseBranch(cwd, ['origin'], { ...(env ?? process.env), GSTACK_OFFLINE: '1' });
        if (found.branch && (!found.skipped || found.skipped.branch === found.branch)) {
          chosenBase = found.remote === 'origin' ? `origin/${found.branch}` : found.branch;
        } else if (!found.skipped) {
          chosenBase = 'main';
        }
      }
      if (chosenBase && outsideDiffMatchesResolvedBase(cwd, chosenBase, targetHead)) {
        fn = prOutsideDiffChecker(cwd, chosenBase, undefined, targetHead);
      }
    }
    return fn ? fn(p) : false;
  };
}

const isFindingOpenLocal = (f: Record<string, any>, outsideDiff?: (p: string) => boolean): boolean =>
  classifyFindingState(f, { mode: 'disposition', outsideDiff }).isOpen;

const VOICE_BLOCKER_COUNT_KEYS = [
  'blocking_count', 'blocking_found', 'critical', 'critical_gaps',
  'findings_open', 'unresolved', 'issues_open', 'unrecorded',
] as const;
const VOICE_ALL_COUNT_KEYS = [...VOICE_BLOCKER_COUNT_KEYS, 'issues_found', 'findings_total', 'findings_fixed', 'informational'] as const;

function stripNullVoiceCounts(row: Record<string, any>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const k of VOICE_ALL_COUNT_KEYS) if (out[k] === null) delete out[k];
  if (out.findings === null) delete out.findings;
  return out;
}

export function hasUnlocatedVoiceBlocker(
  rawRow: Record<string, any>,
  outsideDiff?: (p: string) => boolean,
  findingsCtx?: { stateRoot: string; cwd: string },
): boolean {
  let row = rawRow;
  let hydratedFromFile = false;
  if (row.findings_file != null || row.findings_sha256 != null) {
    if (!findingsCtx) return true;
    const hydrated = resolveRowFindingsIfDerived(row, findingsCtx);
    if (hydrated.failed) return true;
    row = hydrated.row;
    hydratedFromFile = true;
  }
  if (rowHasAnonymousOpenBlocker(row, outsideDiff)) return true;
  if (row.findings !== undefined && row.findings !== null && !Array.isArray(row.findings) && typeof row.findings !== 'number') return true;
  for (const k of VOICE_ALL_COUNT_KEYS) {
    const v = row[k];
    if (v !== undefined && v !== null && (typeof v !== 'number' || !Number.isInteger(v) || v < 0)) return true;
  }
  if (typeof row.unrecorded === 'number' && row.unrecorded > 0) return true;
  const isDerived = row.status_source === 'derived';
  const rawSt = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  const rawGate = typeof row.gate === 'string' ? row.gate.trim().toLowerCase() : '';
  const failedGate = rawGate === 'fail' || rawGate === 'failed';
  const clean = !failedGate && (rawSt === 'clean' || rawSt === 'passed' || (rawSt === 'completed' && (rawGate === 'passed' || row.converged === true)));
  if (clean) {
    for (const k of ['blocking_count', 'critical_gaps', 'findings_open', 'unresolved', 'issues_open'] as const) {
      if (typeof row[k] === 'number' && row[k] > 0) return true;
    }
  }
  const hasArray = Array.isArray(row.findings) && row.findings.length > 0;
  if (!hasArray) {
    if (failedGate || rawSt === 'issues_found' || rawSt === 'issues_open') return true;
    for (const k of [...VOICE_BLOCKER_COUNT_KEYS, 'issues_found', 'findings_total'] as const) {
      if (typeof row[k] === 'number' && row[k] > 0) return true;
    }
    if (typeof row.findings === 'number') {
      if (!Number.isInteger(row.findings) || row.findings < 0) return true;
      if (row.findings > 0) {
        const fixed = typeof row.findings_fixed === 'number' ? row.findings_fixed : undefined;
        const allowedCleanScalar = clean && fixed === undefined && row.skill !== 'codex-review';
        if (!(fixed !== undefined && fixed >= row.findings) && !allowedCleanScalar) return true;
      }
    }
    if (!hydratedFromFile && (clean || isDerived)) {
      const cleanRow = stripNullVoiceCounts(row);
      if (clean && !isDerived && rawSt === 'completed' && typeof cleanRow.findings !== 'number') cleanRow.status = 'clean';
      if (!resolveAuthoritativeRowFindings(cleanRow, findingsCtx?.stateRoot ?? '', findingsCtx?.cwd ?? '').ok) return true;
    }
    return false;
  }
  if (!hydratedFromFile && isDerived && row.findings_file == null && row.findings_sha256 == null) {
    const res = resolveAuthoritativeRowFindings(stripNullVoiceCounts(row), '', '');
    if (!res.ok) return true;
    if (res.findings.length > 0) row = { ...row, findings: res.findings };
  }
  let openNonBlocking = 0;
  let allNonBlocking = 0;
  const seenAllBlocking = new Set<string>();
  const seenOpenBlocking = new Set<string>();
  const seenAllCrit = new Set<string>();
  const seenOpenCrit = new Set<string>();
  const seenOutsideOpen = new Set<string>();
  const seenOutsideCrit = new Set<string>();
  for (let idx = 0; idx < row.findings.length; idx++) {
    const f = row.findings[idx];
    if (!f || typeof f !== 'object' || Array.isArray(f)) return true;
    const blocks = findingBlocks(f);
    const crit = isRank4Severity(f.severity) || isRank4Severity(f.severity_tier);
    const rawFid = findingId(f);
    const fid = rawFid || `__idx:${idx}`;
    if (crit) seenAllCrit.add(fid);
    if (blocks) { seenAllBlocking.add(fid); } else { allNonBlocking += 1; }
    if (blocks ? isFindingOpenLocal(f, outsideDiff) : isOpenFinding(f)) {
      if (blocks) { if (!rawFid || rawFid === '?::') return true; seenOpenBlocking.add(fid); if (crit) seenOpenCrit.add(fid); } else { openNonBlocking += 1; }
    } else if (isDerived && blocks) {
      const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
      const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
      const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
      if (act === 'deferred' && (!disp || disp === 'deferred') && (!st || st === 'deferred') && isVerifiedOutsideDeferred(f, outsideDiff)) {
        seenOutsideOpen.add(fid);
        if (crit) seenOutsideCrit.add(fid);
      }
    }
  }
  const allBlocking = seenAllBlocking.size;
  const openBlocking = seenOpenBlocking.size;
  const allCrit = seenAllCrit.size;
  const openCrit = seenOpenCrit.size;
  const openTotal = openBlocking + openNonBlocking;
  const distinctFindings = allBlocking + allNonBlocking;
  const verifiedOutsideOpen = [...seenOutsideOpen].filter(id => !seenOpenBlocking.has(id)).length;
  const verifiedOutsideCrit = [...seenOutsideCrit].filter(id => !seenOpenCrit.has(id)).length;
  const infoUnlisted = !clean && openBlocking > 0 && typeof row.informational === 'number'
    ? Math.max(0, row.informational - allNonBlocking)
    : 0;
  if (typeof row.issues_found === 'number' && row.issues_found > distinctFindings + infoUnlisted) return true;
  if (typeof row.findings_total === 'number' && row.findings_total > distinctFindings) return true;
  if (typeof row.blocking_count === 'number' && row.blocking_count > openBlocking) return true;
  if (typeof row.blocking_found === 'number' && row.blocking_found > allBlocking) return true;
  if (typeof row.critical === 'number' && row.critical > allCrit) return true;
  if (typeof row.critical_gaps === 'number' && row.critical_gaps > openCrit + verifiedOutsideCrit) return true;
  if (typeof row.findings_open === 'number' && row.findings_open > openTotal + verifiedOutsideOpen) return true;
  if (typeof row.unresolved === 'number' && row.unresolved > openTotal + verifiedOutsideOpen) return true;
  if (typeof row.issues_open === 'number' && row.issues_open > openTotal) return true;
  if (rawSt === 'issues_open' && openTotal + verifiedOutsideOpen === 0) return true;
  if (failedGate && openBlocking === 0) return true;
  return false;
}

export function hasBlockingOrUnlocatedVoiceRow(
  rawRow: Record<string, any>,
  outsideDiff?: (p: string) => boolean,
  findingsCtx?: { stateRoot: string; cwd: string },
): boolean {
  if (hasUnlocatedVoiceBlocker(rawRow, outsideDiff, findingsCtx)) return true;
  const eff = resolveRowFindingsIfDerived(rawRow, findingsCtx);
  return eff.failed || rowHasOpenBlockingFinding(eff.row, outsideDiff);
}



export interface BranchVoiceSlot {
  head: string;
  tree: string;
  out: string;
  pass_id?: string;
  started_at: string;
}

export function withPriorPlanArgs(planArgs: readonly string[], priorRounds: number, priorFull: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < planArgs.length; i++) {
    const a = planArgs[i]!;
    if (a === '--prior-rounds' || a === '--prior-full') { i++; continue; }
    if (a.startsWith('--prior-rounds=') || a.startsWith('--prior-full=')) continue;
    out.push(a);
  }
  if (priorRounds > 0) out.push('--prior-rounds', String(priorRounds));
  if (priorFull > 0) out.push('--prior-full', String(priorFull));
  return out;
}

export interface BranchLedgerFileBase {
  v: 1;
  branch: string;
  slug: string;
  updated_at: string;
  rounds: unknown[];
  stops: unknown[];
  voice_slots?: unknown[];
  external_prior_rounds?: number;
  external_prior_full?: number;
  external_prior_stop_locked?: true;
  external_prior_hard_stop_locked?: boolean;
}

export interface LedgerLockOptions {
  timeoutMs?: number;
  staleMs?: number;
}

const heldLedgerLocks = new Set<string>();

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function';
}

function validateLockOptions(lockOpts?: LedgerLockOptions): void {
  if (lockOpts?.timeoutMs !== undefined && (!Number.isFinite(lockOpts.timeoutMs) || lockOpts.timeoutMs < 0)) {
    throw new RangeError(`invalid ledger lock timeoutMs: ${String(lockOpts.timeoutMs)}`);
  }
  if (lockOpts?.staleMs !== undefined && (!Number.isFinite(lockOpts.staleMs) || lockOpts.staleMs < 0)) {
    throw new RangeError(`invalid ledger lock staleMs: ${String(lockOpts.staleMs)}`);
  }
}

function runSyncLockCallback<T>(fn: () => T, label: string): T {
  const result = fn();
  if (isThenable(result)) {
    if (result instanceof Promise) result.catch(() => {});
    throw new TypeError(`${label} callback must be synchronous`);
  }
  return result;
}

function resolveLedgerDirSync(rawDir: string): string {
  const root = path.parse(rawDir).root;
  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const rest = root ? rawDir.slice(root.length) : rawDir;
  let cur = root || fs.realpathSync.native(process.cwd());
  for (const seg of rest.split(sepRe)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(fs.realpathSync.native(cur));
      continue;
    }
    cur = path.join(cur, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      cur = fs.realpathSync.native(cur);
    }
  }
  fs.mkdirSync(cur, { recursive: true, mode: 0o700 });
  return fs.realpathSync.native(cur);
}

function withResolvedLedgerLock<T>(
  file: string,
  fn: (resolvedFile: string) => T,
  label: string,
  lockOpts?: LedgerLockOptions,
): T {
  if (!file || !file.trim()) {
    throw new Error('branch review round ledger path must be non-empty');
  }
  const base = path.basename(file);
  if (!base || base === '.' || base === '..') {
    throw new Error(`invalid branch review round ledger path: ${file}`);
  }
  validateLockOptions(lockOpts);
  const target = path.join(resolveLedgerDirSync(path.dirname(file)), base);
  const mapKey = process.platform === 'win32' ? target.toLowerCase() : target;
  if (heldLedgerLocks.has(mapKey)) {
    return runSyncLockCallback(() => fn(target), label);
  }
  return withFileLock(target, () => {
    heldLedgerLocks.add(mapKey);
    try {
      return runSyncLockCallback(() => fn(target), label);
    } finally {
      heldLedgerLocks.delete(mapKey);
    }
  }, lockOpts);
}

export function withLedgerFileLock<T>(
  file: string,
  fn: () => T,
  lockOpts?: LedgerLockOptions,
): T {
  if (utilTypes.isAsyncFunction(fn)) {
    throw new TypeError('withLedgerFileLock callback must be synchronous');
  }
  return withResolvedLedgerLock(file, () => fn(), 'withLedgerFileLock', lockOpts);
}

/** A clean round no review stands behind: earlier versions added these so a branch's count matched its receipt or stop. No reader sees them, so they clear nothing and shrink no review. */
export function isClaimedRound(r: unknown): boolean {
  if (!r || typeof r !== 'object') return false;
  const { id, source, status } = r as { id?: unknown; source?: unknown; status?: unknown };
  return source === 'receipt' || /^(?:lab:)?receipt:/.test(String(id)) || (source === 'stop' && status === 'clean');
}

export function readLedgerFileJson<T extends BranchLedgerFileBase>(
  file: string,
  branch: string,
  slug: string,
): T {
  const empty = (): T => ({ v: 1, branch, slug, updated_at: new Date().toISOString(), rounds: [], stops: [] }) as unknown as T;
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8').trim();
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return empty();
    throw err;
  }
  if (!raw) return empty();
  const parsed = JSON.parse(raw) as Partial<T>;
  if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.rounds) || !Array.isArray(parsed.stops)) {
    throw new Error(`branch review round ledger ${file} is malformed`);
  }
  return {
    v: 1,
    branch: typeof parsed.branch === 'string' ? parsed.branch : branch,
    slug: typeof parsed.slug === 'string' ? parsed.slug : slug,
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
    rounds: parsed.rounds.filter(r => !isClaimedRound(r)),
    stops: parsed.stops,
    ...(Array.isArray(parsed.voice_slots) && parsed.voice_slots.length > 0 ? { voice_slots: parsed.voice_slots } : {}),
    ...(typeof parsed.external_prior_rounds === 'number' && parsed.external_prior_rounds > 0 ? { external_prior_rounds: parsed.external_prior_rounds } : {}),
    ...(typeof parsed.external_prior_full === 'number' && parsed.external_prior_full > 0 ? { external_prior_full: parsed.external_prior_full } : {}),
    ...(parsed.external_prior_stop_locked === true ? { external_prior_stop_locked: true } : {}),
    ...(typeof parsed.external_prior_hard_stop_locked === 'boolean' ? { external_prior_hard_stop_locked: parsed.external_prior_hard_stop_locked } : {}),
  } as unknown as T;
}

function writeLedgerFileJsonUnlocked<
  T extends { updated_at: string; v?: unknown; rounds?: unknown[]; stops?: unknown[]; external_prior_stop_locked?: unknown },
>(
  file: string,
  ledger: T,
  env: Env = process.env,
): void {
  guardBranchLedgerWrite(file, ledger, env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  ledger.updated_at = new Date().toISOString();
  atomicWriteSync(file, JSON.stringify(ledger, null, 2) + '\n', { mode: 0o600 });
}

export function writeLedgerFileJson<
  T extends { updated_at: string; v?: unknown; rounds?: unknown[]; stops?: unknown[]; external_prior_stop_locked?: unknown },
>(
  file: string,
  ledger: T,
  env: Env = process.env,
  lockOpts?: LedgerLockOptions,
): void {
  validateLockOptions(lockOpts);
  if (ledger.v !== 1) {
    guardBranchLedgerWrite(file, ledger, env);
  }
  withResolvedLedgerLock(file, (target) => {
    writeLedgerFileJsonUnlocked(target, ledger, env);
  }, 'writeLedgerFileJson', lockOpts);
}

export function updateLedgerFileJson<T extends BranchLedgerFileBase>(
  file: string,
  branch: string,
  slug: string,
  mutate: (ledger: T) => boolean | void,
  env: Env = process.env,
  lockOpts?: LedgerLockOptions,
): T {
  if (utilTypes.isAsyncFunction(mutate)) {
    throw new TypeError('updateLedgerFileJson callback must be synchronous');
  }
  return withResolvedLedgerLock(file, (target) => {
    const ledger = readLedgerFileJson<T>(target, branch, slug);
    const shouldWrite = runSyncLockCallback(() => mutate(ledger), 'updateLedgerFileJson');
    if (shouldWrite !== false) {
      writeLedgerFileJsonUnlocked(target, ledger, env);
    }
    return ledger;
  }, 'updateLedgerFileJson', lockOpts);
}

export function parsePlanHistoryArgs(args: readonly string[]): { priorRounds: number; priorFull: number; pass: number; last: 'none' | 'full'; blockingOpen: boolean } {
  const readInt = (flag: string): number => {
    const i = args.indexOf(flag);
    if (i < 0 || i + 1 >= args.length) return 0;
    const n = Number(args[i + 1]);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  };
  const lastIdx = args.indexOf('--last');
  const lastVal = lastIdx >= 0 && lastIdx + 1 < args.length ? args[lastIdx + 1] : '';
  return {
    priorRounds: readInt('--prior-rounds'),
    priorFull: readInt('--prior-full'),
    pass: readInt('--pass'),
    last: lastVal === 'full' ? 'full' : 'none',
    blockingOpen: args.includes('--blocking-open'),
  };
}

export function resolveRowFindingsIfDerived(
  row: Record<string, any>,
  findingsCtx?: { stateRoot: string; cwd: string },
): { row: Record<string, any>; failed: boolean; /** Its findings file is unchanged, and the blocking rules moved since it was logged. */ moved?: true } {
  const hasFileRef = (row.findings_file !== undefined && row.findings_file !== null)
    || (row.findings_sha256 !== undefined && row.findings_sha256 !== null);
  if (hasFileRef && row.findings !== undefined && row.findings !== null && !(Array.isArray(row.findings) && row.findings.length === 0)) {
    return { row, failed: true };
  }
  const needs = row.status_source === 'derived' || hasFileRef || typeof row.findings === 'number';
  if (!needs) return { row, failed: false };
  if (hasFileRef && !findingsCtx) return { row, failed: true };
  if (!findingsCtx && row.status_source !== 'derived') return { row, failed: false };
  const res = resolveAuthoritativeRowFindings(stripNullVoiceCounts(row), findingsCtx?.stateRoot ?? '', findingsCtx?.cwd ?? '');
  if (!res.ok && !res.findings) return { row, failed: true };
  const { findings_file: _ff, findings_sha256: _fs, ...rest } = row;
  if (!res.ok) return { row: { ...rest, findings: res.findings }, failed: false, moved: true };
  return { row: res.findings.length > 0 ? { ...rest, findings: res.findings } : (row.findings_file != null ? { ...rest, findings: [] } : row), failed: false };
}

const rowCommitKey = (r: Record<string, any>): string =>
  typeof r.commit_full === 'string' && SHA40_RE.test(r.commit_full)
    ? r.commit_full.toLowerCase()
    : (typeof r.commit === 'string' && HEX_COMMIT_RE.test(r.commit) ? r.commit.toLowerCase() : '');

const rowTreeKey = (r: Record<string, any>): string => {
  if (typeof r.tree === 'string' && SHA40_RE.test(r.tree)) return r.tree.toLowerCase();
  if (typeof r.review_binding?.end_wtree === 'string' && SHA40_RE.test(r.review_binding.end_wtree)) return r.review_binding.end_wtree.toLowerCase();
  return '';
};

const NON_EXECUTED_VOICE_STATUS = new Set([
  'unavailable', 'disabled', 'skipped', 'unverified', 'error', 'failed',
  'timeout', 'timed_out', 'off', 'not_run', 'not-run', 'aborted',
  'cancelled', 'canceled', 'pending', 'in_progress', 'started', 'none',
]);
const COMPLETED_VOICE_STATUS = new Set(['clean', 'passed', 'issues_found']);

function hasExecutedShipVoiceProvenance(r: Record<string, any>): boolean {
  const outsideStatus = typeof r.outside_status === 'string' ? r.outside_status.trim().toLowerCase() : '';
  const rawStatus = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
  const rawSource = typeof r.source === 'string' ? r.source.trim().toLowerCase() : '';
  const rawProvider = typeof r.outside_provider === 'string' ? r.outside_provider.trim().toLowerCase() : '';
  const rawGate = typeof r.gate === 'string' ? r.gate.trim().toLowerCase() : '';
  const hasFindings = Array.isArray(r.findings) && r.findings.length > 0;
  if (!hasFindings && outsideStatus !== 'completed') {
    if (NON_EXECUTED_VOICE_STATUS.has(rawStatus) || NON_EXECUTED_VOICE_STATUS.has(outsideStatus)) return false;
    if (rawGate === 'skipped') return false;
    if (r.completed !== true && !COMPLETED_VOICE_STATUS.has(rawStatus)) return false;
  }
  const hasProviderOrSource = (rawSource.length > 0 && rawSource !== 'none')
    || (rawProvider.length > 0 && rawProvider !== 'none')
    || outsideStatus === 'completed';
  const hasPhase = typeof r.phase === 'string' && /^(?:adversarial|edge-case|structured)$/i.test(r.phase.trim());
  const hasPass = typeof r.pass === 'number' && Number.isInteger(r.pass) && r.pass > 0;
  const hasStep11Meta = (rawGate.length > 0 && rawGate !== 'skipped')
    || (typeof r.tier === 'string' && r.tier.trim().length > 0);
  const hasAttributedFinding = Array.isArray(r.findings) && r.findings.some(
    (f: unknown) => !!f && typeof f === 'object' && !Array.isArray(f) && (
      (typeof (f as Record<string, unknown>).ledger_id === 'string' && String((f as Record<string, unknown>).ledger_id).trim().length > 0)
      || (typeof (f as Record<string, unknown>).raised_by === 'string' && String((f as Record<string, unknown>).raised_by).trim().length > 0)
    ),
  );
  return hasProviderOrSource || hasPhase || hasPass || hasStep11Meta || hasAttributedFinding;
}

interface CoveringReviewEntry {
  key: string;
  commit: string;
  commitShort: string;
  tree: string;
  startWtree: string;
  endWtree: string;
  pass?: number;
  movedCommit: boolean;
}

interface ParsedVoiceRow {
  row: Record<string, any>;
  commit: string;
  tree: string;
  startWtree: string;
  endWtree: string;
  pass?: number;
  standaloneEligible: boolean;
}

function reviewCoversVoice(cov: CoveringReviewEntry, v: ParsedVoiceRow): boolean {
  if (cov.movedCommit) return false;
  if (cov.pass !== undefined && v.pass !== undefined) {
    if (cov.pass !== v.pass) return false;
    if (
      cov.commit === v.commit
      || cov.commitShort === v.commit.slice(0, 7)
      || (!!v.tree && (v.tree === cov.tree || v.tree === cov.startWtree || v.tree === cov.endWtree))
      || (!!v.startWtree && (v.startWtree === cov.startWtree || v.startWtree === cov.tree || v.startWtree === cov.endWtree))
      || (!!v.endWtree && (v.endWtree === cov.startWtree || v.endWtree === cov.tree || v.endWtree === cov.endWtree))
    ) return true;
  }
  if (cov.startWtree && (v.tree === cov.startWtree || v.startWtree === cov.startWtree || v.endWtree === cov.startWtree)) return true;
  if (cov.commit === v.commit || cov.commitShort === v.commit.slice(0, 7)) return true;
  if (v.tree && (v.tree === cov.tree || v.tree === cov.endWtree)) return true;
  if (v.startWtree && (v.startWtree === cov.tree || v.startWtree === cov.endWtree)) return true;
  if (v.endWtree && (v.endWtree === cov.tree || v.endWtree === cov.endWtree)) return true;
  return false;
}

const rowBranchIdOf = (r: Record<string, any>): string => (
  typeof r?.review_binding?.branch_id === 'string' ? r.review_binding.branch_id.trim().toLowerCase()
    : (typeof r?.logged_branch_id === 'string' ? r.logged_branch_id.trim().toLowerCase() : '')
);

export function readShipReviewRows(
  reviewLogPath: string,
  opts: { dispatchedCommits?: ReadonlySet<string>; dispatchedTrees?: ReadonlySet<string>; stateRoot?: string; cwd?: string; base?: string; env?: Env; branchId?: string; targetHead?: string } = {},
): Record<string, any>[] {
  const expectedBranchId = opts.branchId?.trim().toLowerCase();
  const findingsCtx = opts.stateRoot && opts.cwd ? { stateRoot: opts.stateRoot, cwd: opts.cwd } : undefined;
  const outsideDiff = makeLazyOutsideDiff(opts.cwd, opts.base, opts.env, opts.targetHead);
  if (!fs.existsSync(reviewLogPath)) return [];
  let text = '';
  try { text = fs.readFileSync(reviewLogPath, 'utf8'); } catch { return []; }
  const deduped = new Map<string, { idx: number; row: Record<string, any> }>();
  const coveringReviews = new Map<string, CoveringReviewEntry>();
  const shipReviewCommits = new Set<string>();
  const shipReviewTrees = new Set<string>();
  const hasDispatchedFor = (chanPrefix: string): boolean => {
    const sets = [opts.dispatchedCommits, opts.dispatchedTrees];
    for (const s of sets) {
      if (!s || s.size === 0) continue;
      for (const entry of s) {
        if (entry.startsWith('lab:') || entry.startsWith('stable:')) {
          if (entry.startsWith(chanPrefix)) return true;
        } else {
          // Direct unit-test callers may pass unprefixed hashes (stable channel default).
          if (chanPrefix === 'stable:') return true;
        }
      }
    }
    return false;
  };
  const matchesDispatchedSet = (chanPrefix: string, commit: string, tree: string, startWtree: string): boolean => {
    const hasC = (v: string) => Boolean(opts.dispatchedCommits?.has(chanPrefix + v) || (chanPrefix === 'stable:' && opts.dispatchedCommits?.has(v)));
    const hasT = (v: string) => Boolean(v && (opts.dispatchedTrees?.has(chanPrefix + v) || (chanPrefix === 'stable:' && opts.dispatchedTrees?.has(v))));
    return hasC(commit) || hasC(commit.slice(0, 7)) || hasT(tree) || hasT(startWtree);
  };
  const legacyReviewCandidates: Array<{ idx: number; row: Record<string, any>; key: string; commit: string; commitTree: string; tree: string; startWtree: string; endWtree: string; rowPass?: number; incompleteOrStopped: boolean; movedCommit: boolean }> = [];
  const voiceRows: ParsedVoiceRow[] = [];
  const rawLines = text.split('\n');
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const line = rawLines[lineIdx]!;
    if (!line.trim()) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.event === 'start') continue;
    const rowBranchIdKey = rowBranchIdOf(r);
    if (expectedBranchId && rowBranchIdKey && rowBranchIdKey !== expectedBranchId) continue;
    const isShipVia = r.via === 'ship';
    const rawStatus0 = typeof r.status === 'string' ? r.status.trim().toLowerCase() : '';
    const hasBindingObj = Boolean(r.review_binding && typeof r.review_binding === 'object' && !Array.isArray(r.review_binding));
    const isLegacyNullVia = !isShipVia && r.skill === 'review' && r.completed !== false
      && (r.via === null || (r.via === undefined && (!hasBindingObj || typeof r.findings === 'number')))
      && (r.completed === true || (typeof r.findings === 'number' && Number.isInteger(r.findings) && r.findings >= 0) || ['clean', 'passed', 'issues_found'].includes(rawStatus0));
    if (!isShipVia && !isLegacyNullVia) continue;
    const commit = rowCommitKey(r);
    if (!commit) continue;
    const commitTree = typeof r.tree === 'string' && SHA40_RE.test(r.tree) ? r.tree.toLowerCase() : '';
    const tree = rowTreeKey(r);
    const startWtree = typeof r.review_binding?.start_wtree === 'string' && SHA40_RE.test(r.review_binding.start_wtree)
      ? r.review_binding.start_wtree.toLowerCase() : '';
    const endWtree = typeof r.review_binding?.end_wtree === 'string' && SHA40_RE.test(r.review_binding.end_wtree)
      ? r.review_binding.end_wtree.toLowerCase() : '';
    const rowPass = typeof r.pass === 'number' && Number.isInteger(r.pass) && r.pass > 0 ? r.pass : undefined;
    if (r.skill === 'review') {
      const bindingState = typeof r.review_binding?.state === 'string' ? r.review_binding.state.trim().toLowerCase() : '';
      const movedCommit = bindingState === 'changed' && !!startWtree && !!commitTree && startWtree !== commitTree;
      const incompleteOrStopped = rawStatus0 === 'stopped' || r.completed === false;
      const key = JSON.stringify([rowBranchIdKey, r.pass ?? null, commit, startWtree, r.status_source ?? null, r.findings_file ?? null, r.findings_sha256 ?? null, rawStatus0, isLabOriginatedRecord(r), typeof r.findings === 'number' ? r.findings : (Array.isArray(r.findings) ? r.findings : []).map((f: any) => (f && typeof f === 'object' ? (findingId(f) || JSON.stringify(f)) : '')).sort()]);
      const rowChanPrefix = isLabOriginatedRecord(r) ? 'lab:' : 'stable:';
      if (!isShipVia) {
        const matchesDispatched = matchesDispatchedSet(rowChanPrefix, commit, tree, startWtree);
        if (matchesDispatched || r.via === null || (!hasDispatchedFor(rowChanPrefix) && typeof r.findings === 'number' && r.findings > 0)) {
          legacyReviewCandidates.push({ idx: lineIdx, row: r, key, commit, commitTree, tree, startWtree, endWtree, rowPass, incompleteOrStopped, movedCommit });
        }
        continue;
      }
      const chanPrefix = isLabOriginatedRecord(r) ? 'lab:' : 'stable:';
      shipReviewCommits.add(chanPrefix + commit);
      shipReviewCommits.add(chanPrefix + commit.slice(0, 7));
      if (commitTree || tree) shipReviewTrees.add(chanPrefix + (commitTree || tree));
      if (startWtree) shipReviewTrees.add(chanPrefix + startWtree);
      if (deduped.has(key)) {
        deduped.delete(key);
        coveringReviews.delete(key);
      }
      deduped.set(key, { idx: lineIdx, row: r });
      if (!incompleteOrStopped && !movedCommit) {
        coveringReviews.set(key, { key, commit, commitShort: commit.slice(0, 7), tree: commitTree || tree, startWtree, endWtree, pass: rowPass, movedCommit });
      }
    } else if (r.skill === 'codex-review') {
      voiceRows.push({ row: r, commit, tree, startWtree, endWtree, pass: rowPass, standaloneEligible: true });
    } else if (r.skill === 'adversarial-review' || r.skill === 'edge-case-audit') {
      const voiceChanPrefix = isLabOriginatedRecord(r) ? 'lab:' : 'stable:';
      const dispatched = matchesDispatchedSet(voiceChanPrefix, commit, tree, startWtree);
      voiceRows.push({
        row: r, commit, tree, startWtree, endWtree, pass: rowPass,
        standaloneEligible: dispatched || hasExecutedShipVoiceProvenance(r),
      });
    }
  }
  for (const cand of legacyReviewCandidates) {
    const chanPrefix = isLabOriginatedRecord(cand.row) ? 'lab:' : 'stable:';
    if (shipReviewCommits.has(chanPrefix + cand.commit) || shipReviewCommits.has(chanPrefix + cand.commit.slice(0, 7)) || (cand.tree && shipReviewTrees.has(chanPrefix + cand.tree)) || (cand.startWtree && shipReviewTrees.has(chanPrefix + cand.startWtree))) continue;
    if (deduped.has(cand.key)) { deduped.delete(cand.key); coveringReviews.delete(cand.key); }
    deduped.set(cand.key, { idx: cand.idx, row: cand.row });
    if (!cand.incompleteOrStopped && !cand.movedCommit) {
      coveringReviews.set(cand.key, { key: cand.key, commit: cand.commit, commitShort: cand.commit.slice(0, 7), tree: cand.commitTree || cand.tree, startWtree: cand.startWtree, endWtree: cand.endWtree, pass: cand.rowPass, movedCommit: cand.movedCommit });
    }
  }
  // Sibling Step 11 voice rows on a commit/tree/pass already covered by skill=review merge their real open blockers
  // into that round instead of adding a synthetic second round; standalone executed Step 11 rounds count once per commit/tree.
  const coveringList = [...coveringReviews.values()];
  const mergedVoiceBlockers = new Map<string, Set<string>>();
  const mergedVoiceAnonBlocking = new Set<string>();
  const voiceGroups = new Map<string, Record<string, any>[]>();
  for (const v of voiceRows) {
    const vBid = rowBranchIdOf(v.row);
    const sameChan = (c: CoveringReviewEntry) => {
      const cRow = deduped.get(c.key)?.row;
      if (isLabOriginatedRecord(cRow) !== isLabOriginatedRecord(v.row)) return false;
      const cBid = cRow ? rowBranchIdOf(cRow) : '';
      return !vBid || !cBid || vBid === cBid;
    };
    const cov = (v.pass !== undefined
      ? coveringList.findLast(c => c.pass === v.pass && sameChan(c) && reviewCoversVoice(c, v))
      : undefined)
      ?? coveringList.findLast(c => sameChan(c) && reviewCoversVoice(c, v));
    if (cov) {
      const rawCov = deduped.get(cov.key)?.row;
      const covEff = rawCov ? resolveRowFindingsIfDerived(rawCov, findingsCtx).row : undefined;
      const closedInReview = new Set<string>();
      for (const f of Array.isArray(covEff?.findings) ? covEff.findings : []) {
        if (!f || typeof f !== 'object') continue;
        if (!isFindingOpenLocal(f, outsideDiff)) {
          const fid = findingId(f);
          if (fid) closedInReview.add(fid);
        }
      }
      const vEff = resolveRowFindingsIfDerived(v.row, findingsCtx);
      const openVoice = rowOpenBlockers(vEff.row, outsideDiff).filter(b => !closedInReview.has(b));
      if (openVoice.length) {
        const set = mergedVoiceBlockers.get(cov.key) ?? new Set<string>();
        for (const b of openVoice) set.add(b);
        mergedVoiceBlockers.set(cov.key, set);
      }
      if (vEff.failed || hasUnlocatedVoiceBlocker(v.row, outsideDiff, findingsCtx)) mergedVoiceAnonBlocking.add(cov.key);
      continue;
    }
    if (!v.standaloneEligible) continue;
    const baseKey = `${isLabOriginatedRecord(v.row) ? 'lab' : 'stable'}:${vBid}:${v.tree || v.commit.slice(0, 12)}`;
    let gKey = baseKey;
    const existingGroup = voiceGroups.get(baseKey);
    if (existingGroup && v.pass !== undefined) {
      const existingPass = existingGroup.find(r => typeof r.pass === 'number' && Number.isInteger(r.pass) && r.pass > 0)?.pass as number | undefined;
      if (existingPass !== undefined && existingPass !== v.pass) gKey = `${baseKey}#p${v.pass}`;
    }
    const list = voiceGroups.get(gKey) ?? [];
    list.push(v.row);
    voiceGroups.set(gKey, list);
  }
  const out: Record<string, any>[] = [];
  for (const [key, { row: revRow }] of [...deduped.entries()].sort((a, b) => a[1].idx - b[1].idx)) {
    const extra = mergedVoiceBlockers.get(key);
    const hasAnon = mergedVoiceAnonBlocking.has(key);
    if (extra?.size || hasAnon) {
      const tagged: Record<string | symbol, any> = { ...revRow };
      if (extra?.size) tagged[VOICE_BLOCKING_OPEN_SYM] = [...extra];
      if (hasAnon) tagged[VOICE_UNLOCATED_BLOCKING_SYM] = true;
      out.push(tagged);
    } else {
      out.push(revRow);
    }
  }
  for (const group of voiceGroups.values()) {
    const latest = group.at(-1)!;
    const findingsById = new Map<string, Record<string, any>>();
    let anonIdx = 0;
    let anyIssues = false;
    let anyFailed = false;
    let allClean = true;
    for (const rawR of group) {
      const eff = resolveRowFindingsIfDerived(rawR, findingsCtx);
      const r = eff.row;
      if (eff.failed || hasUnlocatedVoiceBlocker(rawR, outsideDiff, findingsCtx)) { anyFailed = true; anyIssues = true; allClean = false; }
      const open = rowOpenBlockers(r, outsideDiff);
      const cls = eff.failed ? 'issues_found' : classifyReviewLogRowStatus(r, open, outsideDiff);
      if (cls === 'issues_found') anyIssues = true;
      if (cls !== 'clean') allClean = false;
      for (const f of Array.isArray(r.findings) ? r.findings : []) {
        if (f && typeof f === 'object') {
          const id = findingId(f);
          findingsById.set(id || `__anon:${anonIdx++}`, f);
        }
      }
    }
    const { findings_file: _ff, findings_sha256: _fs, status_source: _ss, ...restLatest } = latest;
    const voiceRowOut: Record<string | symbol, any> = {
      ...restLatest,
      findings: [...findingsById.values()],
      status: anyIssues ? 'issues_found' : allClean ? 'clean' : 'stopped',
      completed: allClean ? true : latest.completed,
      converged: allClean ? true : latest.converged,
    };
    if (anyFailed) voiceRowOut[VOICE_UNLOCATED_BLOCKING_SYM] = true;
    out.push(voiceRowOut);
  }
  return out;
}

export function hasVoiceRowAt(
  reviewLogPath: string,
  rev: { head: string; tree: string },
  resolveCommitFn: (commit: string) => { head: string; tree: string },
  afterMs?: number,
  env: Env = process.env,
  branchId?: string,
  completedOnly = false,
): boolean {
  if (!fs.existsSync(reviewLogPath)) return false;
  let text = '';
  try { text = fs.readFileSync(reviewLogPath, 'utf8'); } catch { return false; }
  const expBid = branchId?.toLowerCase();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.via !== 'ship' || !VOICE_START_SKILLS.has(String(r.skill ?? '')) || !isAuthoritativeForChannel(r, env)) continue;
    if (completedOnly && r.completed === false) continue;
    const rowBid = typeof r.review_binding?.branch_id === 'string' ? r.review_binding.branch_id.toLowerCase() : (typeof r.logged_branch_id === 'string' ? r.logged_branch_id.toLowerCase() : '');
    if (expBid && rowBid && rowBid !== expBid) continue;
    if (afterMs !== undefined && Number.isFinite(afterMs)) {
      const rowMs = Date.parse(String(r.timestamp ?? r.review_binding?.started_at ?? ''));
      if (Number.isFinite(rowMs) && rowMs < afterMs) continue;
    }
    const rawCommit = typeof r.commit_full === 'string' && SHA40_RE.test(r.commit_full) ? r.commit_full : String(r.commit ?? '');
    if (!rawCommit) continue;
    const resolved = resolveCommitFn(rawCommit);
    if (resolved.head === rev.head || (resolved.tree && resolved.tree === rev.tree)) return true;
  }
  return false;
}

type ResolveCommit = (commit: string) => { head: string; tree: string };
type VoiceMatch = 'exact' | 'tree' | 'amended-tree';
interface RowAt { r: Record<string, any>; row: Record<string, any>; failed: boolean; moved?: true; /** A second-opinion row whose open findings count at this revision; the others can only answer one. */ counted: boolean }

const reviewedTree = (r: Record<string, any>): boolean => r.completed === true && String(r.review_binding?.state ?? '').trim().toLowerCase() === 'verified'
  && /^(?:clean|passed|issues_found|issues_open)$/i.test(String(r.status ?? '').trim());

/** The /ship review and second-opinion rows of this revision's tree, oldest first. One that only newer blocking rules reopened leaves once a later second opinion of its kind reviewed the tree. */
function reviewRowsAt(
  reviewLogPath: string, rev: { head: string; tree: string }, resolveCommitFn: ResolveCommit, findingsCtx: { stateRoot: string; cwd: string; base?: string } | undefined, env: Env, branchId: string | undefined, matchMode: VoiceMatch,
): RowAt[] {
  if (!fs.existsSync(reviewLogPath)) return [];
  let text = '';
  try { text = fs.readFileSync(reviewLogPath, 'utf8'); } catch { return []; }
  const expBid = branchId?.toLowerCase(), rows: RowAt[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || r.via !== 'ship' || !(r.skill === 'review' || VOICE_START_SKILLS.has(String(r.skill ?? ''))) || !isAuthoritativeForChannel(r, env)) continue;
    const rowBid = rowBranchIdOf(r);
    if (expBid && rowBid && rowBid !== expBid) continue;
    const rawCommit = typeof r.commit_full === 'string' && SHA40_RE.test(r.commit_full) ? r.commit_full : String(r.commit ?? '');
    if (!rawCommit) continue;
    const { head, tree } = resolveCommitFn(rawCommit);
    const rowTree = typeof r.tree === 'string' && SHA40_RE.test(r.tree) ? r.tree.toLowerCase() : tree;
    if (rowTree !== rev.tree) continue;
    const counted = r.skill !== 'review' && !(matchMode === 'exact' && head !== rev.head) && !(matchMode === 'amended-tree' && head === rev.head);
    rows.push({ r, ...resolveRowFindingsIfDerived(r, findingsCtx), counted });
  }
  return rows.filter((x, i) => !(x.moved && rows.slice(i + 1).some(y => y.r.skill === x.r.skill && !y.failed && !y.moved && reviewedTree(y.r))));
}

/**
 * The blockers the second opinions left open at this revision, less those a completed later review of the same tree answered by their ledger
 * id: verified closed, or given a category when the only thing wrong was that a note had none. A gate-tagged one closes only on its own terms.
 */
export function readVoiceOpenBlockersAt(
  reviewLogPath: string, rev: { head: string; tree: string }, resolveCommitFn: ResolveCommit, findingsCtx?: { stateRoot: string; cwd: string; base?: string }, env: Env = process.env, branchId?: string, matchMode: VoiceMatch = 'exact',
): string[] {
  const outsideDiff = makeLazyOutsideDiff(findingsCtx?.cwd, findingsCtx?.base, env, rev.head);
  let passes: RecordedPass[] | undefined;
  // Every /ship run starts again at p1, so an id names a finding only together with the run its pass directory was in when the row was logged.
  const recorded = (): RecordedPass[] => {
    try { passes ??= findingsCtx ? recordedPasses(branchRoundsPath(findingsCtx.cwd, env).file, env) : []; } catch { passes = []; }
    return passes;
  };
  // A row can name the pass by the id given to --pass instead of its directory.
  const inDir = (id: string, r: Record<string, any>): string => {
    const at = parsePassQualifiedLedgerId(id), out = at && passNamed(recorded(), at.passDir, String(r.timestamp ?? ''))?.out;
    return at && out ? `${path.basename(out)}/${at.bareId}` : id;
  };
  const runOf = (id: string, r: Record<string, any>): string | undefined => {
    const dir = parsePassQualifiedLedgerId(id)?.passDir, passes = recorded();
    if (!dir) return undefined;
    return (passNamed(passes, dir, String(r.timestamp ?? '')) ?? passNamed(passes, dir.replace(/-voices$/, ''), String(r.timestamp ?? '')))?.out;
  };
  let open: Array<{ fp: string; id?: string; r: Record<string, any>; f: Record<string, any> }> = [];
  for (const { r, row, counted } of reviewRowsAt(reviewLogPath, rev, resolveCommitFn, findingsCtx, env, branchId, matchMode)) {
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object') continue;
      const id = ledgerIdOf(f);
      if (counted && rowOpenBlockers({ findings: [f] }, outsideDiff).length) { open.push({ fp: findingId(f), id, r, f }); continue; }
      if (!id || !reviewedTree(r)) continue;
      const qualified = !!parsePassQualifiedLedgerId(id), closed = classifyFindingState(f).isClosed, named = isAuthorizedNonBlockingNote(f) && statedCategory(f) !== '';
      open = open.filter(o => !(o.id && !hasGateTag(o.f) && (closed || (named && isFiledAsNote(o.f) && !statedCategory(o.f) && !findingBlocks({ ...o.f, category: statedCategory(f) })))
        && (qualified ? rowFindingMatchesOpenId(o.r, { ledger_id: inDir(o.id, o.r) }, inDir(id, r), '') : o.id === id && o.r.pass === r.pass)
        && runOf(id, o.r) === runOf(id, r)));
    }
  }
  return [...new Set(open.map(o => o.fp))];
}

/** The findings a recorded test closed, a reviewer's saved reply answered with a reason no test can show them, or a completed, converged Step 9 review logged as verified_closed, at exactly this commit, with the time. */
export function readVerifiedClosuresAt(
  reviewLogPath: string,
  rev: { head: string; tree: string },
  findingsCtx: { stateRoot: string; cwd: string },
  env: Env,
  branchId: string,
): Array<{ id: string; at: number }> {
  let text = '';
  try { text = fs.readFileSync(reviewLogPath, 'utf8'); } catch { return []; }
  const out: Array<{ id: string; at: number }> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r: Record<string, any>;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || Array.isArray(r) || (r.skill !== READER_ANSWER && r.skill !== FINDING_PROOF && (r.skill !== 'review' || r.via !== 'ship')) || !isAuthoritativeForChannel(r, env)) continue;
    const rowBid = rowBranchIdOf(r);
    if (rowBid && rowBid !== branchId) continue;
    if (r.skill === FINDING_PROOF) {
      if (r.after?.commit === rev.head && r.after?.tree === rev.tree && provesFinding(r, r.before ?? {})) out.push({ id: String(r.finding), at: Date.parse(String(r.timestamp ?? '')) });
      continue;
    }
    if (String(r.commit_full ?? '').toLowerCase() !== rev.head || String(r.tree ?? '').toLowerCase() !== rev.tree) continue;
    const { row, failed } = resolveRowFindingsIfDerived(r, findingsCtx);
    const at = Date.parse(String(r.timestamp ?? ''));
    if (failed || !Number.isFinite(at) || !Array.isArray(row.findings) || (r.skill !== READER_ANSWER && classifyReviewLogRowStatus(row, rowOpenBlockers(row)) !== 'clean')) continue;
    for (const f of row.findings) {
      if ((r.skill === READER_ANSWER || r.closing_rule === undefined) && !givesReason(r, f ?? {})) continue;
      if (String(f?.status ?? '').trim().toLowerCase() !== 'verified_closed' || !classifyFindingState(f).isClosed) continue;
      if (hasClosureEvidence(f, rev.head)) out.push({ id: findingId(f), at });
    }
  }
  return out;
}

export function hasUnlocatedVoiceBlockerAt(
  reviewLogPath: string, rev: { head: string; tree: string }, resolveCommitFn: ResolveCommit, findingsCtx?: { stateRoot: string; cwd: string; base?: string }, env: Env = process.env, branchId?: string, matchMode: VoiceMatch = 'exact',
): boolean {
  const outsideDiff = makeLazyOutsideDiff(findingsCtx?.cwd, findingsCtx?.base, env, rev.head);
  return reviewRowsAt(reviewLogPath, rev, resolveCommitFn, findingsCtx, env, branchId, matchMode)
    .some(x => x.counted && (x.failed || hasUnlocatedVoiceBlocker(x.r, outsideDiff, findingsCtx)));
}

export function readManifestMeta(manifestFile?: string): ManifestStartMeta | null {
  if (!manifestFile || !fs.existsSync(manifestFile)) return null;
  try { return JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as ManifestStartMeta; } catch { return null; }
}

export function matchesAdmittedOut(targetOut: string | undefined, roundOut: string | undefined): boolean {
  if (!targetOut || !roundOut) return false;
  return canonicalPath(targetOut) === canonicalPath(roundOut);
}

export interface UnconsumedReviewStart {
  token: string; file: string; skill: string; wtree: string; started_at: string;
  head?: string; tree?: string;
  repo?: string; branch: string;
}

export const MAX_INCOMPLETE_RETRIES = 1;

export interface ManifestReaderMeta {
  reader?: string;
  role?: string;
  stage?: string;
  state?: string;
  prompt_file?: string;
  quarantined?: unknown;
  superseded_by?: string;
}

export interface ManifestStartMeta {
  round_id?: string; bound_head?: string; bound_tree?: string; read_only?: boolean; retired_zero_readers?: boolean;
  convergence_mode?: boolean; convergence_round?: number; convergence_r4_approval?: string;
  out?: string; pass?: string; next?: string; ledger?: string; diff_base?: string;
  voices_only?: boolean; log_starts?: Record<string, unknown>;
  plan_lines?: string[];
  earlier_open?: unknown[];
  readers?: ManifestReaderMeta[];
  sweeps?: Record<string, { start?: unknown; end?: unknown; history?: unknown[] }>;
}

/** Normalize non-canonical pass IDs like "1", "pass-1", "pass_2", "pass1", or "run-pass-1" to canonical "p<N>". */
export function normalizePassId(passId: string): string {
  const norm = passId.trim().toLowerCase();
  if (/^[1-9]\d*$/.test(norm)) return `p${norm}`;
  return norm.replace(/(^|[-_])pass[-_]?([1-9]\d*)(?=$|[-_])/g, '$1p$2');
}

/** Extract the pass number from pass IDs like "1", "p1", "pass-1", "pass_2", "p2r", "p2-cur", or "<run>-p1". */
export function extractPassNumber(passId: string | undefined): number | null {
  if (!passId) return null;
  const norm = passId.trim().toLowerCase();
  if (/^[1-9]\d*$/.test(norm)) return Number(norm);
  let last: number | null = null;
  const re = /(?:^|[-_])(?:p|pass[-_]?)([1-9]\d*)r?(?=$|[-_])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm)) !== null) last = Number(m[1]);
  return last;
}

/** Match a dispatch pass_id against a numeric review-log pass (including "<run>-pN" and external priors). */
export function passIdMatchesRowPass(passId: string | undefined, rowPass: unknown, extPriorRounds = 0): boolean {
  if (typeof rowPass !== 'number' || !Number.isInteger(rowPass) || rowPass <= 0) return true;
  if (!passId) return true;
  const extracted = extractPassNumber(passId);
  if (extracted !== null) return extracted === rowPass || (extPriorRounds > 0 && extracted + extPriorRounds === rowPass);
  return passId.trim().toLowerCase() === `p${rowPass}`;
}

/** True when a shared Step 9+11 manifest still has unfinished planned Step 11 voice work. */
export function hasPendingManifestVoices(meta: ManifestStartMeta | null | undefined): boolean {
  if (!meta || meta.voices_only || !Array.isArray(meta.readers)) return false;
  const active = meta.readers.filter(r => r.stage === 'voices' && !r.quarantined && !r.superseded_by && (r.state === 'collected' || !isRetiredRole(r.role)));
  if (active.length === 0) return false;
  const sweepOpen = Boolean(meta.sweeps?.voices?.start && !meta.sweeps?.voices?.end);
  return sweepOpen || active.some(r => r.state !== 'collected');
}

/** True when a shared manifest has already started rendering, dispatching, or sweeping its Step 11 voices stage (including quarantined attempts). */
export function hasStartedManifestVoices(meta: ManifestStartMeta | null | undefined): boolean {
  if (!meta || meta.voices_only || !Array.isArray(meta.readers)) return false;
  if (meta.readers.some(r => r.stage === 'voices' && (Boolean(r.quarantined) || r.state !== 'planned'))) return true;
  const vs = meta.sweeps?.voices;
  return Boolean(vs && (vs.start || vs.end || (Array.isArray(vs.history) && vs.history.length > 0)));
}

export function isGateClassManifest(meta: ManifestStartMeta | null | undefined): boolean {
  return Boolean(meta && Array.isArray(meta.plan_lines) && meta.plan_lines.some(l => l.startsWith('REVIEW_CLASS: gate ')));
}

/**
 * True ONLY when a manifest is a genuine non-round pass (next='targeted', non-voices_only, stage='voices', no custom prompt_file): every
 * reader is role='targeted', or its one reader answers the earlier findings the plan handed it (lib/review-finding-closure.ts).
 */
export function isGenuineTargetedManifest(meta: ManifestStartMeta | null | undefined): boolean {
  if (!meta || meta.next !== 'targeted' || meta.voices_only) return false;
  if (!Array.isArray(meta.readers) || meta.readers.length === 0) return false;
  const answersEarlier = meta.readers.length === 1 && Array.isArray(meta.earlier_open) && meta.earlier_open.length > 0;
  return meta.readers.every(r => (r.role === 'targeted' || (answersEarlier && (r.role === 'adversarial-native' || r.role === 'red-team'))) && r.stage === 'voices' && !r.prompt_file);
}

/** True only for a historical false self-deadlock cap-refusal written before Step 11 could continue on a clean Step 9 manifest. */
export function isSelfDeadlockCapRefusal(
  stop: { source: string; head: string; tree: string; reason: string; unresolved_blockers: readonly string[] },
  rev: { head: string; tree: string },
): boolean {
  if (isPermanentConvergenceStop(stop) || isPreservedMachineLocalStopReason(stop.reason)) return false;
  return stop.source === 'cap-refusal'
    && stop.head === rev.head
    && stop.tree === rev.tree
    && stop.unresolved_blockers.length === 0
    && (
      /^manifest .+ already finalized round .+ is at the \d+-round cap \(\d+\/\d+\)$/.test(stop.reason)
      || /^PR_ROUND_CAP:/.test(stop.reason)
    );
}

/**
 * True when a historical zero-blocker cap-refusal stop at (head, tree) is stale/superseded:
 * reconciled rounds are below cap, or a valid non-voice dispatch round was subsequently started
 * at the same (head, tree) with started_at > stop.at (for read-only verification passes, only
 * once completed). Never supersedes stops with blockers.
 */
export function isSupersededCapRefusal(
  stop: { source: string; head: string; tree: string; at: string; unresolved_blockers: readonly string[]; reason?: string; reversible_opt_out?: true; transient_refusal?: true; explicit_human_stop?: true },
  rev: { head: string; tree: string },
  state: {
    rounds: number;
    cap: number;
    records: readonly { source: string; voices_only?: true; read_only?: true; status?: string; completed_at?: string; head: string; tree: string; started_at: string; tool_channel?: 'stable' | 'lab' }[];
  },
  env: Env = process.env,
): boolean {
  if (stop.source !== 'cap-refusal') return false;
  if (isStaleCapOnlyStop(stop)) return true;
  if (isPermanentConvergenceStop(stop) || isPreservedMachineLocalStopReason(stop.reason)) return false;
  const isReversibleOrAttempt = isTransientOrReversibleStop(stop) || isAttemptScopedStopReason(stop.reason);
  if (!isReversibleOrAttempt && stop.unresolved_blockers.some(b => b && b !== '?::')) return false;
  if (stop.head !== rev.head || stop.tree !== rev.tree) return false;
  const stopMs = Date.parse(stop.at);
  if (!Number.isFinite(stopMs)) return false;
  return state.records.some(r => {
    if (r.source !== 'dispatch' || r.voices_only) return false;
    if (!isAuthoritativeForChannel(r, env)) return false;
    if (r.head !== rev.head || r.tree !== rev.tree) return false;
    const mustBeCompleted = Boolean(r.read_only) || isReversibleOrAttempt;
    if (mustBeCompleted && (!r.completed_at || (r.status !== 'clean' && r.status !== 'issues_found'))) return false;
    const startMs = Date.parse(mustBeCompleted ? (r.completed_at ?? r.started_at) : r.started_at);
    return Number.isFinite(startMs) && startMs > stopMs;
  });
}

/** True only when an incomplete/failed round may be retried without counting: exact same revision and retry budget left. */
export function canRetryIncompleteRound(
  r: { head: string; tree: string; wtree?: string; superseded_attempts?: readonly unknown[] },
  rev: { head: string; tree: string; wtree: string },
): boolean {
  const sameRev = r.head === rev.head && r.tree === rev.tree && (!r.wtree || r.wtree === rev.wtree);
  return sameRev && (r.superseded_attempts?.length ?? 0) < MAX_INCOMPLETE_RETRIES;
}

/** The evidence that lets a review close a finding: what it checked, at no other commit than the one it read. */
export function hasClosureEvidence(f: Record<string, unknown>, commit: string): boolean {
  const ev = f.evidence, said = (o: object, k: string): string => { const v = (o as Record<string, unknown>)[k]; return typeof v === 'string' ? v.trim() : ''; };
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
  const at = said(ev, 'revision_sha').toLowerCase();
  return (!at || at === commit) && ['reproducer_ref', 'reference', 'verification_receipt'].some(k => said(ev, k) !== '');
}

/** Read parsed JSONL objects from a review-ledger.jsonl without importing review-brief/scripts. */
export function readLedgerEvents(file: string): Array<Record<string, unknown>> {
  if (!file || !fs.existsSync(file)) return [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const events: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed as Record<string, unknown>);
    } catch { /* ignore malformed trailing lines */ }
  }
  return events;
}

function manifestLogStartTokens(manifestFile?: string): string[] {
  if (!manifestFile || !fs.existsSync(manifestFile)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { log_starts?: Record<string, unknown> };
    if (!parsed?.log_starts || typeof parsed.log_starts !== 'object') return [];
    return Object.values(parsed.log_starts)
      .filter((v): v is string => typeof v === 'string' && START_UUID.test(v.trim()))
      .map(v => v.trim());
  } catch { return []; }
}

/** The pass a start belongs to, the last one recorded before it on its commit, lost its run folder: nothing can still be running there. */
function runFolderGone(passes: readonly StartedPass[], head: string | undefined, startedAt: string | undefined): boolean {
  const at = Date.parse(startedAt ?? '');
  const own = passes.filter(p => p.out && p.head.toLowerCase() === head && Date.parse(p.started_at) <= at)
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at)).at(-1);
  if (!own?.out) return false;
  try { fs.lstatSync(own.out); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
}

export interface StartedPass { out?: string; head: string; started_at: string }

export function readUnconsumedStarts(
  cwd: string,
  env: Env,
  rev: { branch: string; slug: string; head?: string; tree?: string; wtree?: string; dirty?: boolean },
  passes: readonly StartedPass[],
  opts?: {
    isStaleZeroReaderStart?: (start: { token: string; skill: string; head: string; tree: string; wtree: string; started_at: string }) => boolean;
  },
): UnconsumedReviewStart[] {
  const startsDir = path.join(resolveStateRoot(env), 'projects', rev.slug, '.review-starts');
  if (!fs.existsSync(startsDir)) return [];
  const boundTokens = new Set<string>();
  for (const { out } of passes) {
    if (!out) continue;
    for (const tok of manifestLogStartTokens(path.join(out, 'pass-manifest.json'))) boundTokens.add(tok);
  }
  const cwdCanon = canonicalPath(cwd);
  let files: string[];
  try { files = fs.readdirSync(startsDir).sort(); } catch { return []; }
  const out: UnconsumedReviewStart[] = [];
  for (const name of files) {
    const suffix = name.endsWith('.aborting.json') ? '.aborting.json' : name.endsWith('.json') ? '.json' : '';
    if (!suffix) continue;
    const token = name.slice(0, -suffix.length);
    if (!START_UUID.test(token) || (suffix === '.json' && boundTokens.has(token))) continue;
    const full = path.join(startsDir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as Record<string, unknown>;
      if (!isAuthoritativeForChannel(parsed, env)) continue;
      const skill = typeof parsed.skill === 'string' ? parsed.skill : '';
      const branch = typeof parsed.branch === 'string' ? parsed.branch : '';
      const repo = typeof parsed.repo === 'string' && parsed.repo ? parsed.repo : undefined;
      if (branch && branch !== rev.branch) continue;
      if (repo && canonicalPath(repo) !== cwdCanon) continue;
      if (skill && !START_SKILLS.has(skill)) continue;
      const parsedHead = typeof parsed.head === 'string' && SHA40_RE.test(parsed.head.trim()) ? parsed.head.trim().toLowerCase() : undefined;
      const parsedTree = typeof parsed.tree === 'string' && SHA40_RE.test(parsed.tree.trim()) ? parsed.tree.trim().toLowerCase() : undefined;
      const parsedWtree = typeof parsed.wtree === 'string' && SHA40_RE.test(parsed.wtree.trim()) ? parsed.wtree.trim().toLowerCase() : undefined;
      const startedAt = typeof parsed.started_at === 'string' && parsed.started_at.trim() ? parsed.started_at.trim() : undefined;
      const isSymlink = (() => { try { return fs.lstatSync(full).isSymbolicLink(); } catch { return true; } })();
      if (suffix === '.json' && !isSymlink && runFolderGone(passes, parsedHead, startedAt)) continue;
      if (
        suffix === '.json'
        && !isSymlink
        && ABORTABLE_START_SKILLS.has(skill)
        && Boolean(repo) && Boolean(branch) && Boolean(startedAt)
        && parsedHead && parsedTree && parsedWtree
        && rev.head && rev.tree && rev.wtree && !rev.dirty && rev.wtree === rev.tree
        && parsedHead !== rev.head
        && opts?.isStaleZeroReaderStart?.({ token, skill, head: parsedHead, tree: parsedTree, wtree: parsedWtree, started_at: startedAt! })
      ) {
        continue;
      }
      out.push({
        token, file: full, skill: skill || 'unknown',
        wtree: typeof parsed.wtree === 'string' ? parsed.wtree.toLowerCase() : 'unknown',
        started_at: typeof parsed.started_at === 'string' ? parsed.started_at : 'unknown',
        ...(parsedHead ? { head: parsedHead } : {}),
        ...(parsedTree ? { tree: parsedTree } : {}),
        ...(repo ? { repo } : {}), branch: branch || rev.branch,
      });
    } catch {
      out.push({ token, file: full, skill: 'unreadable', wtree: 'unreadable', started_at: 'unknown', branch: rev.branch });
    }
  }
  return out;
}

/**
 * True ONLY when manifestPath is the original interrupted pass that owns EVERY unconsumed
 * unmatched start token: exact UUID match in manifest.log_starts, matching out dir, valid
 * diff_base commit, and either (a) non-voices manifest with real rendered events and no
 * passing judge, or (b) voices_only manifest where every unconsumed start is a voice skill
 * bound to manifest.log_starts and no passing judge exists yet.
 */
/**
 * True ONLY for a read-only Pass-1 gstack-review-plan call when the current unchanged
 * Step-9 pass has already taken its single REVIEW_START token before reading the plan
 * (zero recorded rounds, zero prior stops, pass=0/last=none, exactly one skill=review
 * start bound to the exact current working tree). Never applies to dispatch/render/stage,
 * preflight, multiple starts, stale trees, or branches with >= 1 completed round.
 */
export function isInFlightPass1Start(
  rounds: number,
  stopsCount: number,
  unconsumedStarts: readonly UnconsumedReviewStart[],
  currentWtree: string,
  opts: { kind: string; pass?: number; last?: string; currentHead?: string },
): boolean {
  if (opts.kind !== 'plan' || rounds !== 0 || stopsCount !== 0) return false;
  if ((opts.pass ?? 0) !== 0 || (opts.last && opts.last !== 'none')) return false;
  if (unconsumedStarts.length !== 1) return false;
  const s = unconsumedStarts[0]!;
  if (opts.currentHead && s.head && s.head !== opts.currentHead) return false;
  return s.skill === 'review' && s.wtree === currentWtree && !s.file.endsWith('.aborting.json');
}

export function matchesOriginalInterruptedManifest(
  cwd: string,
  manifestPath: string,
  meta: ManifestStartMeta,
  rounds: number,
  cap: number,
  unconsumedStarts: readonly UnconsumedReviewStart[],
  opts: { admittedVoiceOut?: string; convergenceAllowed?: boolean; admittedInProgress?: boolean } = {},
): boolean {
  if (unconsumedStarts.length === 0) return false;
  if (!meta.out || canonicalPath(meta.out) !== canonicalPath(path.dirname(manifestPath))) return false;
  if (!meta.diff_base) return false;
  const commitOk = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${meta.diff_base}^{commit}`], { cwd, encoding: 'utf8', timeout: 15_000 }).status === 0;
  if (!commitOk) return false;
  if (meta.voices_only) {
    if (!unconsumedStarts.every(s => VOICE_START_SKILLS.has(s.skill))) return false;
    if (meta.ledger && fs.existsSync(meta.ledger)) {
      if (readLedgerEvents(meta.ledger).some(e => e.event === 'judge' && e.ok === true)) return false;
    }
  } else {
    if (!meta.ledger || !fs.existsSync(meta.ledger)) return false;
    const events = readLedgerEvents(meta.ledger);
    if (!events.some(e => e.event === 'rendered') || events.some(e => e.event === 'judge' && e.ok === true)) return false;
  }
  const manifestTokens = new Set(
    Object.values(meta.log_starts ?? {})
      .filter((v): v is string => typeof v === 'string' && START_UUID.test(v.trim()))
      .map(v => v.trim()),
  );
  return unconsumedStarts.every(s => !s.file.endsWith('.aborting.json') && manifestTokens.has(s.token));
}

export interface EvidenceFormatInput {
  valid: boolean; reason: string; head: string; tree: string; wtree: string; dirty: boolean;
  reviewed_head: string | null; reviewed_tree: string | null; round_count: number;
  invalidated_by_tree_change: boolean;
}

export function formatEvidenceLine(ev: EvidenceFormatInput, _cap?: number | null): string {
  const status = ev.valid ? 'valid' : ev.invalidated_by_tree_change ? 'invalidated' : 'none';
  return `REVIEW_EVIDENCE: ${status} head=${ev.head} tree=${ev.tree} wtree=${ev.wtree} dirty=${ev.dirty} reviewed_head=${ev.reviewed_head ?? 'none'} reviewed_tree=${ev.reviewed_tree ?? 'none'} rounds=${ev.round_count} (${ev.reason})`;
}

export function formatCapEscalationLines(params: {
  branch: string; rounds: number; cap: number;
  head: string; tree: string; wtree: string; dirty: boolean;
  evidenceValid: boolean; roundBrief: string; evidenceLine: string;
  preserved: string; unresolvedBlockers: readonly string[]; extraReason?: string;
  readOnlyAuthEligible?: boolean; holdHint?: string;
}): string[] {
  const blockers = params.unresolvedBlockers.length ? params.unresolvedBlockers.join(', ') : 'none';
  const reason = params.extraReason ?? (params.evidenceValid
    ? `branch ${params.branch} already holds valid clean evidence on exact HEAD ${params.head.slice(0, 12)} tree ${params.tree.slice(0, 12)}; nothing new to review`
    : `branch ${params.branch} stopped at head ${params.head.slice(0, 12)} tree ${params.tree.slice(0, 12)} and needs a disposition for the blockers below; the round count is telemetry only`);
  const named = params.unresolvedBlockers.find(b => !b.startsWith('unknown '));
  const ruleHint = named
    ? `gstack-approvals rule --finding ${named} --head ${params.head} --reason '<why it ships as a note>' --words '<owner exact words>' --by '<owner>' (or gstack-approvals gate for a gate finding) | `
    : '';
  const readOnlyHint = params.readOnlyAuthEligible && !params.dirty && /^[0-9a-f]{40}$/i.test(params.head)
    ? `gstack-approvals add --ask "Authorize one read-only final verification review at ${params.head}" --scope "read_only_review ${params.head}" --words '<owner exact words>' --by '<owner>' --outcome approved (one non-mutating read-only full review of this exact HEAD; no fix round) | `
    : '';
  return [
    `PR_ROUND_CAP: branch=${params.branch} rounds=${params.rounds}/${params.cap} head=${params.head} tree=${params.tree} wtree=${params.wtree} dirty=${params.dirty} (${reason})`,
    `STOP_RECORD: branch=${params.branch} head=${params.head} tree=${params.tree} rounds=${params.rounds} cap=${params.cap} reason=PR_ROUND_CAP`,
    `PRIOR_ROUNDS: ${params.roundBrief}`,
    params.evidenceLine,
    `PRESERVED_EVIDENCE: ${params.preserved}`,
    `UNRESOLVED_BLOCKERS: ${blockers}`,
    `HUMAN_DISPOSITION_REQUIRED: ${params.holdHint ? `${params.holdHint} | ` : ''}${ruleHint}${readOnlyHint}park branch for human review (crew/docs/troubleshooting.md#pr-round-cap)`,
  ];
}

export function formatBranchPreflightLines(p: {
  branch: string; rounds: number; cap: number; full: number; scoped: number;
  runs: number; heads: number; unconsumedCount: number;
  evidenceLine: string; ambiguousLines: string[];
}): string[] {
  if (p.rounds === 0 && p.unconsumedCount === 0) return [];
  const route = p.unconsumedCount > 0
    ? `blocked (branch ${p.branch} has ${p.unconsumedCount} unconsumed unmatched review start(s); verified rounds=${p.rounds}; refusing to assume zero prior dispatch until reconciled)`
    : `full (branch ${p.branch} has ${p.rounds} prior review round(s); round counts are telemetry-only, no review round limit)`;
  const lines = [
    `PR_REVIEW_HISTORY: pr=none branch=${p.branch} rounds=${p.rounds} full=${p.full} scoped=${p.scoped} fix_checks=0 rechecks=0 runs=${p.runs} stubs=0 heads=${p.heads} source=branch-ledger`,
    `PR_REVIEW_FLAGS: --prior-rounds ${p.rounds} --prior-full ${p.full}`,
    `PR_REVIEW_ROUTE: ${route}`,
    p.evidenceLine,
  ];
  if (p.unconsumedCount > 0) {
    lines.push(...p.ambiguousLines.filter(l => l.startsWith('AMBIGUOUS_REVIEW_START:') || l.startsWith('UNCONSUMED_STARTS:')));
  }
  return lines;
}

export function formatAmbiguousStartLines(params: {
  branch: string; rounds: number; cap: number;
  head: string; tree: string; wtree: string; dirty: boolean;
  starts: readonly UnconsumedReviewStart[];
  roundBrief: string; evidenceLine: string; preserved: string; blockers: string;
  extraReason?: string;
}): string[] {
  const startsBrief = params.starts
    .map(s => `${s.token}[skill=${s.skill},wtree=${s.wtree.slice(0, 12)},started_at=${s.started_at}]`)
    .join(' ');
  const reason = params.extraReason
    ?? `branch ${params.branch} has ${params.starts.length} unconsumed unmatched review start(s) not bound to a recorded round (verified rounds=${params.rounds}); refusing to assume zero prior dispatch or launch a new pass`;
  return [
    `AMBIGUOUS_REVIEW_START: branch=${params.branch} rounds=${params.rounds} unconsumed_starts=${params.starts.length} head=${params.head} tree=${params.tree} wtree=${params.wtree} dirty=${params.dirty} (${reason})`,
    `STOP_RECORD: branch=${params.branch} head=${params.head} tree=${params.tree} rounds=${params.rounds} reason=AMBIGUOUS_REVIEW_START`,
    `UNCONSUMED_STARTS: ${startsBrief}`,
    `PRIOR_ROUNDS: ${params.roundBrief}`,
    params.evidenceLine,
    `PRESERVED_EVIDENCE: ${params.preserved}`,
    `UNRESOLVED_BLOCKERS: ${params.blockers}`,
    'HUMAN_DISPOSITION_REQUIRED: resume the original interrupted pass with its matching pass-manifest.json and record its result via gstack-review-log --finish <token>, or park branch for human reconciliation (crew/docs/troubleshooting.md#pr-round-cap)',
  ];
}

const RECEIPT_BLOCK_RE = /```gstack-ship-receipt[ \t]*\r?\n([\s\S]*?)\r?\n```/;
const RECEIPT_RUNS_BLOCK_RE = /```gstack-receipt-runs[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)/g;
const LEGACY_TOP_RECEIPT_RE = /^(\s*```gstack-ship-receipt[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$))(?:\s*```gstack-receipt-runs[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$))?/;

export function combineHostedPrBodies(bodies: readonly string[]): string {
  const nonEmpty = bodies.filter(b => typeof b === 'string' && b.trim().length > 0);
  if (nonEmpty.length === 0) return '';
  const primary = nonEmpty[0]!;
  if (nonEmpty.length === 1) return primary;

  const seen = new Set<string>();
  const mergedRuns: ReceiptRun[] = [];
  const pushRun = (run: ReceiptRun): void => {
    const key = JSON.stringify(run);
    if (seen.has(key)) return;
    seen.add(key);
    mergedRuns.push(run);
  };
  for (const r of receiptRuns(primary)) pushRun(r);
  const primaryEx = extractReceipt(primary);
  if (primaryEx.found && primaryEx.receipt) seen.add(JSON.stringify(receiptRun(primaryEx.receipt)));
  const primaryCount = mergedRuns.length;
  for (const body of nonEmpty.slice(1)) {
    for (const r of receiptRuns(body)) pushRun(r);
    const ex = extractReceipt(body);
    if (ex.found && ex.receipt) pushRun(receiptRun(ex.receipt));
  }
  if (mergedRuns.length === primaryCount) return primary;

  const runsBlock = '```gstack-receipt-runs\n' + mergedRuns.map(r => JSON.stringify(r)).join('\n') + '\n```';
  const { notes } = splitAgentNotes(primary);
  if (notes !== null && (RECEIPT_BLOCK_RE.test(notes) || !LEGACY_TOP_RECEIPT_RE.test(primary))) {
    const strippedNotes = notes.replace(RECEIPT_RUNS_BLOCK_RE, '').trim();
    const nextNotes = strippedNotes ? `${strippedNotes}\n\n${runsBlock}` : runsBlock;
    return withAgentNotes(primary, nextNotes);
  }
  const legacyTop = LEGACY_TOP_RECEIPT_RE.exec(primary);
  if (legacyTop) {
    const rest = primary.slice(legacyTop[0].length);
    return `${legacyTop[1]!.replace(/\s+$/, '')}\n\n${runsBlock}\n${rest ? `\n${rest.replace(/^\s+/, '')}` : ''}`;
  }
  const stripped = primary.replace(RECEIPT_RUNS_BLOCK_RE, '').trimEnd();
  const fallbackRuns = primaryEx.found && primaryEx.receipt ? [receiptRun(primaryEx.receipt), ...mergedRuns] : mergedRuns;
  const fallbackBlock = '```gstack-receipt-runs\n' + fallbackRuns.map(r => JSON.stringify(r)).join('\n') + '\n```';
  return withAgentNotes(stripped, fallbackBlock);
}

export interface DiscoveredHostedPrHistory {
  priorRounds: number;
  priorFull: number;
  unmatchedRounds: number;
  unmatchedFull: number;
  authoritative?: boolean;
  selfStubDeducted?: boolean;
  prNumber: number | null;
  prBody?: string;
  hasStopLock: boolean;
  hasHardStopLock?: boolean;
  /** Holds a person typed. They block through `prBody` and are saved as themselves, not as a lock no approval could name. */
  holds?: ReceiptRun[];
  hostedError?: string;
}

export function discoverOpenPrHistory(
  cwd: string,
  base: string,
  env: Env = process.env,
  opts: {
    activeRun?: string;
    passedInRun?: number;
    localRecords?: readonly { run?: string; head: string; tree?: string; round_kind?: 'full' | 'scoped'; read_only?: boolean }[];
    localStops?: readonly LocalStopMatchLike[];
  } = {},
): DiscoveredHostedPrHistory | null {
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  const origin = spawnSync('git', ['config', '--get', 'remote.origin.url'], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv });
  const url = String(origin.stdout ?? '').trim();
  if (origin.status !== 0 || !url || !parseRemoteUrl(url).hosted) return null;
  if (detectGitHost(cwd).host !== 'github') return null;
  const br = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv });
  const branch = String(br.stdout ?? '').trim();
  const rawBase = base.trim();
  const hadOrigin = rawBase.startsWith('origin/');
  const bareBase = hadOrigin ? rawBase.slice('origin/'.length) : rawBase;
  if (br.status !== 0 || !branch || branch === 'HEAD' || branch === bareBase) return null;
  if (isOfflineEnv(env)) {
    return {
      priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0,
      prNumber: null, hasStopLock: false, hostedError: 'GSTACK_OFFLINE is set',
    };
  }

  const pr = ghSpawnSync(
    ['pr', 'list', '--head', branch, '--state', 'all', '--limit', '20', '--json', 'number,state,body,isCrossRepository'],
    { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv },
  );
  if (pr.status !== 0) {
    const errText = String(pr.stderr ?? '').trim() || `gh pr list exited ${pr.status}`;
    return {
      priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0,
      prNumber: null, hasStopLock: false, hostedError: errText,
    };
  }
  const rawOut = String(pr.stdout ?? '').trim();
  if (!rawOut) return null;

  interface PrEntry { number: number; state: string; body?: string }
  const entries: PrEntry[] = [];
  if (rawOut.startsWith('[')) {
    try {
      const parsed = JSON.parse(rawOut) as unknown;
      if (!Array.isArray(parsed)) {
        return { priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0, prNumber: null, hasStopLock: false, hostedError: 'malformed gh pr list JSON' };
      }
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const num = typeof rec.number === 'number' && Number.isInteger(rec.number) && rec.number > 0 ? rec.number : null;
        if (num === null) continue;
        if (rec.isCrossRepository === true) continue;
        const st = typeof rec.state === 'string' ? rec.state.trim().toUpperCase() : 'OPEN';
        if (st === 'MERGED') continue;
        const b = typeof rec.body === 'string' ? rec.body : undefined;
        entries.push({ number: num, state: st, body: b });
      }
    } catch {
      return { priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0, prNumber: null, hasStopLock: false, hostedError: 'unparseable gh pr list JSON' };
    }
  } else {
    // Compatibility fallback for stubbed gh pr list returning bare PR number(s); fail closed on unexpected non-JSON output
    for (const line of rawOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
      if (/^\d+$/.test(line)) entries.push({ number: Number(line), state: 'OPEN' });
      else return { priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0, prNumber: null, hasStopLock: false, hostedError: 'unexpected non-JSON gh pr list output' };
    }
  }
  if (entries.length === 0) return null;

  // Prefer OPEN PRs over CLOSED/MERGED, highest PR number first within each bucket
  entries.sort((a, b) => {
    const aOpen = a.state === 'OPEN' ? 0 : 1;
    const bOpen = b.state === 'OPEN' ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    return b.number - a.number;
  });

  const baseRef = bareBase && spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${bareBase}^{commit}`], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv }).status === 0
    ? `refs/remotes/origin/${bareBase}`
    : (!hadOrigin && bareBase && spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${bareBase}^{commit}`], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv }).status === 0 ? `refs/heads/${bareBase}` : null);
  const isHistoricalClosedBody = (body: string): boolean => {
    if (!baseRef) return false;
    const heads: string[] = [];
    for (const r of receiptRuns(body)) if (typeof r.head === 'string' && /^[0-9a-f]{40,64}$/i.test(r.head)) heads.push(r.head.toLowerCase());
    const ex = extractReceipt(body);
    if (ex.found && ex.receipt && typeof ex.receipt.head === 'string' && /^[0-9a-f]{40,64}$/i.test(ex.receipt.head)) heads.push(ex.receipt.head.toLowerCase());
    if (heads.length === 0) return false;
    let existingHeads = 0;
    for (const h of heads) {
      if (spawnSync('git', ['cat-file', '-e', `${h}^{commit}`], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv }).status !== 0) return false;
      existingHeads += 1;
      if (spawnSync('git', ['merge-base', '--is-ancestor', h, baseRef], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv }).status !== 0) return false;
    }
    return existingHeads > 0;
  };
  const bodies: string[] = [];
  let primaryPrNum: number | null = null;
  for (const e of entries) {
    let bodyText = e.body;
    if (bodyText === undefined) {
      const view = ghSpawnSync(['pr', 'view', String(e.number), '--json', 'body'], { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, env: gitEnv });
      if (view.status !== 0) {
        return { priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0, prNumber: entries[0]!.number, hasStopLock: false, hostedError: `gh pr view ${e.number} failed` };
      }
      try {
        bodyText = String(JSON.parse(view.stdout ?? '').body ?? '');
      } catch {
        return { priorRounds: 0, priorFull: 0, unmatchedRounds: 0, unmatchedFull: 0, prNumber: entries[0]!.number, hasStopLock: false, hostedError: `malformed gh pr view ${e.number} JSON` };
      }
    }
    if (e.state === 'CLOSED' && bodyText.trim() && isHistoricalClosedBody(bodyText)) continue;
    if (primaryPrNum === null && (e.state === 'OPEN' || bodyText.trim().length > 0)) primaryPrNum = e.number;
    if (!bodyText.trim()) continue;
    bodies.push(bodyText);
  }
  const combinedBody = combineHostedPrBodies(bodies);
  const runs = receiptRuns(combinedBody).filter(r => isAuthoritativeForChannel(r, env));
  const isHold = (r: ReceiptRun) => r.mark === 'stop' && Boolean(r.at) && isTypedStop({ ...r, source: 'stop' });
  const holds = runs.filter(isHold), locks = runs.filter(r => !isHold(r));
  const hasStopLock = locks.some(r => isReceiptStopPermanentWithLedger(r, opts.localStops, opts.localRecords));
  const hasHardStopLock = locks.some(r => isHardReceiptStop(r, opts.localStops));
  const isAnc = (a: string, d: string): boolean => {
    const al = a.toLowerCase(), dl = d.toLowerCase();
    if (al === dl) return true;
    if (!/^[0-9a-f]{40,64}$/.test(al) || !/^[0-9a-f]{40,64}$/.test(dl)) return false;
    return spawnSync('git', ['merge-base', '--is-ancestor', al, dl], { cwd, encoding: 'utf8', timeout: 10_000, env: gitEnv }).status === 0;
  };
  const ext = combinedBody ? prExternalPriorRounds(combinedBody, { ...opts, isAncestor: isAnc, env }) : { rounds: 0, full: 0, unmatchedRounds: 0, unmatchedFull: 0, selfStubDeducted: false };
  const rawCombinedReceipt = combinedBody ? extractReceipt(combinedBody).receipt : undefined;
  const hasPrHistory = runs.length > 0 || Boolean(rawCombinedReceipt && isAuthoritativeForChannel(rawCombinedReceipt, env));
  return {
    priorRounds: ext.rounds,
    priorFull: ext.full,
    unmatchedRounds: ext.unmatchedRounds,
    unmatchedFull: ext.unmatchedFull,
    authoritative: hasPrHistory,
    selfStubDeducted: ext.selfStubDeducted,
    prNumber: primaryPrNum,
    prBody: combinedBody || undefined,
    hasStopLock,
    hasHardStopLock,
    ...(holds.length ? { holds } : {}),
  };
}

export interface PersistedRoundLike {
  source: 'dispatch' | 'review-log' | 'stop';
  round_kind: 'full' | 'scoped';
  run?: string;
  voices_only?: true;
  head: string;
  tree: string;
  started_at: string;
  completed_at?: string;
}

const persistedRoundTimeMs = (r: PersistedRoundLike): number => {
  const s = Date.parse(r.started_at);
  return Number.isFinite(s) ? s : Date.parse(r.completed_at ?? '');
};

export function stopRunUpperBoundMs(
  records: readonly PersistedRoundLike[],
  opts: { run: string; since: string },
): number | null {
  const execs = records.filter(r => r.source === 'dispatch' || r.source === 'review-log');
  const thisRunTimes = execs
    .filter(r => r.run && sameRun(r.run, opts.run))
    .map(persistedRoundTimeMs)
    .filter(Number.isFinite);
  if (thisRunTimes.length === 0) return null;
  const floorMs = Math.max(...thisRunTimes);
  let upper: number | null = null;
  for (const r of execs) {
    if (!r.run || sameRun(r.run, opts.run)) continue;
    const t = persistedRoundTimeMs(r);
    if (!Number.isFinite(t)) continue;
    if (t > floorMs && (upper === null || t < upper)) upper = t;
  }
  return upper;
}

export function partitionBranchRecordsForStop(
  records: readonly PersistedRoundLike[],
  opts: { run: string; since: string; extR: number; otherPriors: PrPriorTotals },
): { runLocal: PersistedRoundLike[]; priorLocal: PersistedRoundLike[] } {
  const execs = records.filter(r => r.source === 'dispatch' || r.source === 'review-log');
  const sinceMs = Date.parse(opts.since);
  const priorLocal: PersistedRoundLike[] = [];
  const candidates: PersistedRoundLike[] = [];
  for (const r of execs) {
    const isOtherRun = Boolean(r.run && !sameRun(r.run, opts.run));
    const rMs = persistedRoundTimeMs(r);
    const isBeforeSince = Number.isFinite(sinceMs) && (!Number.isFinite(rMs) || rMs < sinceMs);
    if (isOtherRun || isBeforeSince) priorLocal.push(r);
    else candidates.push(r);
  }
  const receiptOrStopOtherR = Math.max(0, opts.otherPriors.rounds - opts.otherPriors.priorMarkRounds);
  let remainingLocalPriors = Math.max(0, receiptOrStopOtherR - opts.extR - priorLocal.length);
  const byHead = new Map(opts.otherPriors.byHead);
  const runLocal: PersistedRoundLike[] = [];
  for (const r of candidates) {
    if (!r.run && remainingLocalPriors > 0) {
      const h = r.head.toLowerCase();
      const countAtHead = byHead.get(h) ?? 0;
      if (countAtHead > 0) {
        byHead.set(h, countAtHead - 1);
        remainingLocalPriors--;
        priorLocal.push(r);
        continue;
      }
    }
    runLocal.push(r);
  }
  return { runLocal, priorLocal };
}

export function countRunLocalVoicesForWrite(
  records: readonly PersistedRoundLike[],
  opts: { run?: string; head: string; tree?: string; extR: number; otherPriors: PrPriorTotals },
): number {
  const head = opts.head.toLowerCase();
  const tree = opts.tree?.toLowerCase();
  const execs = records.filter(r => r.source === 'dispatch' && r.voices_only === true);
  const hasExplicitThisRun = Boolean(opts.run && records.some(r => (r.source === 'dispatch' || r.source === 'review-log') && r.run && sameRun(r.run, opts.run)));
  const receiptOrStopOtherR = Math.max(0, opts.otherPriors.rounds - opts.otherPriors.priorMarkRounds);
  const excludedOtherRun = records.filter(r => (r.source === 'dispatch' || r.source === 'review-log') && r.run && opts.run && !sameRun(r.run, opts.run)).length;
  let remainingLocalPriors = Math.max(0, receiptOrStopOtherR - opts.extR - excludedOtherRun);
  const byHead = new Map(opts.otherPriors.byHead);
  let count = 0;
  for (const r of execs) {
    if (r.run) {
      if (opts.run && sameRun(r.run, opts.run)) count++;
      continue;
    }
    if (hasExplicitThisRun) continue;
    const h = r.head.toLowerCase();
    if (h !== head || (tree && r.tree.toLowerCase() !== tree)) continue;
    if (remainingLocalPriors > 0 && (byHead.get(h) ?? 0) > 0) {
      byHead.set(h, (byHead.get(h) ?? 0) - 1);
      remainingLocalPriors--;
      continue;
    }
    count++;
  }
  return count;
}

export function priorLocalRecordsForWrite(
  records: readonly PersistedRoundLike[],
  opts: { run?: string; thisReceiptRounds: number },
): PersistedRoundLike[] {
  const execs = records.filter(r => r.source === 'dispatch' || r.source === 'review-log');
  const excess = Math.max(0, execs.length - Math.max(0, opts.thisReceiptRounds));
  if (excess === 0) return [];
  const otherRun = opts.run ? execs.filter(r => r.run && !sameRun(r.run, opts.run)) : [];
  const unattributed = opts.run ? execs.filter(r => !r.run) : [];
  const rest = execs.filter(r => !otherRun.includes(r) && !unattributed.includes(r));
  return [...otherRun, ...unattributed, ...rest].slice(0, excess);
}

export function resolvePriorMarkNeeds(opts: {
  run?: string;
  extR: number;
  extF: number;
  cliPriorR?: number;
  cliPriorF?: number;
  priorLocal: readonly PersistedRoundLike[];
  otherPriors: PrPriorTotals;
}): { neededRounds: number; neededFull: number; shouldWrite: boolean; coveredRuns: string[] } {
  const receiptOrStopOtherR = Math.max(0, opts.otherPriors.rounds - opts.otherPriors.priorMarkRounds);
  const receiptOrStopOtherF = Math.max(0, opts.otherPriors.full - opts.otherPriors.priorMarkFull);
  const knownPriorR = Math.max(opts.extR + opts.priorLocal.length, opts.cliPriorR ?? 0, opts.cliPriorF ?? 0);
  const knownPriorF = Math.max(opts.extF + opts.priorLocal.filter(r => r.round_kind === 'full').length, opts.cliPriorF ?? 0);
  const neededRounds = Math.max(opts.otherPriors.priorMarkRounds, knownPriorR - receiptOrStopOtherR);
  const neededFull = Math.min(neededRounds, Math.max(opts.otherPriors.priorMarkFull, knownPriorF - receiptOrStopOtherF));
  const shouldWrite = neededRounds > opts.otherPriors.priorMarkRounds || neededFull > opts.otherPriors.priorMarkFull;
  const coveredRuns: string[] = [...opts.otherPriors.priorMarkCoveredRuns];
  if (shouldWrite) {
    const seenExistingRuns = new Set(opts.otherPriors.presentRuns);
    const alreadyCovered = new Map<string, number>();
    for (const c of coveredRuns) alreadyCovered.set(c, (alreadyCovered.get(c) ?? 0) + 1);
    for (const r of opts.priorLocal) {
      if (coveredRuns.length >= neededRounds) break;
      if (!r.run) continue;
      if (opts.run && sameRun(r.run, opts.run)) continue;
      const rid = runId(r.run);
      if (seenExistingRuns.has(rid)) continue;
      const seen = alreadyCovered.get(rid) ?? 0;
      if (seen > 0) { alreadyCovered.set(rid, seen - 1); continue; }
      coveredRuns.push(rid);
    }
  }
  return { neededRounds, neededFull, shouldWrite, coveredRuns };
}

export function isZeroReaderCancelledLedger(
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
    if (ev === 'sent' || ev === 'output' || ev === 'judge' || ev === 'stage-resumed' || ev === 'quarantined') anyDispatchedInLedger = true;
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
