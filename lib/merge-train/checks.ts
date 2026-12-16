/**
 * Paginated check-run collection, closed-event check_suite.id join filtering,
 * git :(glob) merge_commit_paths matching, fail-closed release/freeze/admission gates,
 * and 6-tuple cryptographic binding verification.
 */
import { isValidMergeCommitPaths, isValidMergeCommitPathspec } from '../land-merged-checks';
import {
  computeRequiredChecksDigest, isStrictUtcIso, isValidNonZeroSha40, isValidSha256Hex, selectLatestCheckRunsByName,
} from './crypto';
import type {
  AdmissionResult, AncestorBinding, BindingVerificationResult, CheckStatusRecord, MergeMethod,
  PaginatedCheckRunPage, PullRequestCandidate, RepoPolicy, SharedFreezeRecord, SixTupleBindingProof,
  SpeculativeOutcome, TrainErrorCode, TrainState, WorkflowRunMetadata,
} from './types';

const PURE_RELEASE_METADATA_EXACT = new Set(['VERSION', 'CHANGELOG.md']);
const CHANGELOG_FRAGMENT_RE = /^changelog\.d\/[A-Za-z0-9._-]+\.md$/;

/** Validates a canonical relative repository path (no traversal, leading slash, or backslashes). */
export function isCanonicalRepoPath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/') || filePath.endsWith('/') || filePath.includes('\\') || filePath.includes('\0')) return false;
  return filePath.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

const isPureReleaseMetadataFile = (filePath: string): boolean =>
  isCanonicalRepoPath(filePath)
  && (PURE_RELEASE_METADATA_EXACT.has(filePath) || (filePath !== 'changelog.d/README.md' && CHANGELOG_FRAGMENT_RE.test(filePath)));

const UTF8 = new TextEncoder();
const B_SLASH = 0x2f, B_STAR = 0x2a, B_QMARK = 0x3f, B_LBRACK = 0x5b, B_RBRACK = 0x5d;
const B_BSLASH = 0x5c, B_BANG = 0x21, B_CARET = 0x5e, B_DASH = 0x2d, B_COLON = 0x3a;

const POSIX_CLASSES: Readonly<Record<string, (b: number) => boolean>> = Object.freeze(Object.assign(Object.create(null), {
  alnum: (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a),
  alpha: (b: number) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a),
  blank: (b: number) => b === 0x20 || b === 0x09,
  cntrl: (b: number) => b <= 0x1f || b === 0x7f,
  digit: (b: number) => b >= 0x30 && b <= 0x39,
  graph: (b: number) => b >= 0x21 && b <= 0x7e,
  lower: (b: number) => b >= 0x61 && b <= 0x7a,
  print: (b: number) => b >= 0x20 && b <= 0x7e,
  punct: (b: number) => (b >= 0x21 && b <= 0x2f) || (b >= 0x3a && b <= 0x40) || (b >= 0x5b && b <= 0x60) || (b >= 0x7b && b <= 0x7e),
  space: (b: number) => b === 0x20 || (b >= 0x09 && b <= 0x0d),
  upper: (b: number) => b >= 0x41 && b <= 0x5a,
  xdigit: (b: number) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66),
}));

type BracketItem =
  | { readonly kind: 'byte'; readonly val: number }
  | { readonly kind: 'range'; readonly lo: number; readonly hi: number }
  | { readonly kind: 'class'; readonly fn: (b: number) => boolean };

type ParsedBracket =
  | { readonly abort: true }
  | { readonly abort: false; readonly end: number; readonly negated: boolean; readonly items: readonly BracketItem[] };

/** Single-pass Git wildmatch.c UTF-8 byte bracket parser returning abort (WM_ABORT_ALL) on unclosed '[' or unknown POSIX class. */
function parseBracketToken(pat: Uint8Array, start: number): ParsedBracket {
  const m = pat.length;
  let j = start + 1;
  let negated = false;
  if (j < m && (pat[j] === B_BANG || pat[j] === B_CARET)) { negated = true; j += 1; }
  const items: BracketItem[] = [];
  let first = true;
  while (j < m) {
    if (!first && pat[j] === B_RBRACK) return { abort: false, end: j, negated, items };
    first = false;
    if (pat[j] === B_LBRACK && j + 1 < m && pat[j + 1] === B_COLON) {
      let k = j + 2;
      while (k < m && pat[k] !== B_RBRACK) k += 1;
      if (k < m && pat[k] === B_RBRACK && k >= j + 3 && pat[k - 1] === B_COLON) {
        let className = '';
        for (let x = j + 2; x < k - 1; x++) className += String.fromCharCode(pat[x]!);
        const fn = Object.prototype.hasOwnProperty.call(POSIX_CLASSES, className) ? POSIX_CLASSES[className] : undefined;
        if (!fn) return { abort: true };
        items.push({ kind: 'class', fn });
        j = k + 1;
        continue;
      }
    }
    let lo: number;
    if (pat[j] === B_BSLASH) {
      if (j + 1 >= m) return { abort: true };
      lo = pat[j + 1]!; j += 2;
    } else {
      lo = pat[j]!; j += 1;
    }
    items.push({ kind: 'byte', val: lo });
    if (j + 1 < m && pat[j] === B_DASH && pat[j + 1] !== B_RBRACK) {
      j += 1;
      let hi: number;
      if (pat[j] === B_BSLASH) {
        if (j + 1 >= m) return { abort: true };
        hi = pat[j + 1]!; j += 2;
      } else {
        hi = pat[j]!; j += 1;
      }
      items.push({ kind: 'range', lo, hi });
    }
  }
  return { abort: true };
}

function matchesBracketItems(items: readonly BracketItem[], byte: number): boolean {
  for (const item of items) {
    if (item.kind === 'byte' && byte === item.val) return true;
    if (item.kind === 'range' && byte >= item.lo && byte <= item.hi) return true;
    if (item.kind === 'class' && item.fn(byte)) return true;
  }
  return false;
}

function bytesEqualPrefix(a: Uint8Array, b: Uint8Array, len: number): boolean {
  if (a.length < len || b.length < len) return false;
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
  return true;
}

function simpleWildcardIndex(match: Uint8Array): number {
  for (let i = 0; i < match.length; i++) {
    const b = match[i];
    if (b === B_STAR || b === B_QMARK || b === B_LBRACK || b === B_BSLASH) return i;
  }
  return match.length;
}

/** Linear-space O(N*M) Git wildmatch(WM_PATHNAME) UTF-8 byte matcher with slash-boundary '**', '**\/', and 3-state WM_ABORT_ALL brackets. */
function wildmatchPathname(text: Uint8Array, pat: Uint8Array): boolean {
  const n = text.length, m = pat.length;
  let dp = new Uint8Array(n + 1);
  dp[0] = 1;
  let pi = 0;
  while (pi < m) {
    const b = pat[pi]!;
    if (b === B_STAR) {
      const atStartOrSlash = pi === 0 || pat[pi - 1] === B_SLASH;
      let endStar = pi;
      while (endStar < m && pat[endStar] === B_STAR) endStar += 1;
      const isDouble = endStar - pi >= 2;
      if (isDouble && atStartOrSlash && endStar === m) {
        for (let ti = 0; ti <= n; ti++) if (dp[ti]) return true;
        return false;
      }
      if (isDouble && atStartOrSlash && pat[endStar] === B_SLASH) {
        const next = new Uint8Array(n + 1);
        let seen = false;
        for (let ti = 0; ti <= n; ti++) {
          if (dp[ti]) { next[ti] = 1; seen = true; }
          if (seen && ti < n && text[ti] === B_SLASH) next[ti + 1] = 1;
        }
        dp = next;
        pi = endStar + 1;
        continue;
      }
      if (isDouble && atStartOrSlash && pat[endStar] === B_BSLASH && endStar + 1 < m && pat[endStar + 1] === B_SLASH) {
        for (let ti = 1; ti <= n; ti++) if (dp[ti - 1]) dp[ti] = 1;
        pi = endStar;
        continue;
      }
      for (let ti = 1; ti <= n; ti++) if (text[ti - 1] !== B_SLASH && dp[ti - 1]) dp[ti] = 1;
      pi = endStar;
      continue;
    }
    const next = new Uint8Array(n + 1);
    if (b === B_QMARK) {
      for (let ti = 1; ti <= n; ti++) if (dp[ti - 1] && text[ti - 1] !== B_SLASH) next[ti] = 1;
      pi += 1;
    } else if (b === B_LBRACK) {
      const parsed = parseBracketToken(pat, pi);
      if (parsed.abort) return false;
      for (let ti = 1; ti <= n; ti++) {
        if (!dp[ti - 1] || text[ti - 1] === B_SLASH) continue;
        const hit = matchesBracketItems(parsed.items, text[ti - 1]!);
        if (parsed.negated ? !hit : hit) next[ti] = 1;
      }
      pi = parsed.end + 1;
    } else if (b === B_BSLASH) {
      if (pi + 1 >= m) return false;
      const lit = pat[pi + 1]!;
      for (let ti = 1; ti <= n; ti++) if (dp[ti - 1] && text[ti - 1] === lit) next[ti] = 1;
      pi += 2;
    } else {
      for (let ti = 1; ti <= n; ti++) if (dp[ti - 1] && text[ti - 1] === b) next[ti] = 1;
      pi += 1;
    }
    dp = next;
  }
  return dp[n] === 1;
}

function normalizeGitPathspec(rawPattern: string): string | null {
  if (!isValidMergeCommitPathspec(rawPattern)) return null;
  const rawSegs = rawPattern.split('/');
  const lastRaw = rawSegs[rawSegs.length - 1];
  const hadDirSuffix = lastRaw === '' || lastRaw === '.';
  const segs: string[] = [];
  for (const s of rawSegs) {
    if (s === '' || s === '.') continue;
    if (s === '..') return null;
    segs.push(s);
  }
  if (segs.length === 0) return '';
  return hadDirSuffix ? `${segs.join('/')}/` : segs.join('/');
}

/** Matches a canonical path against a git :(glob) pathspec matching lib/squash-message.ts landMethod(). */
export function matchGitGlobPathspec(filePath: string, rawPattern: string): boolean {
  const cleanFile = filePath.replace(/^\.\//, '');
  if (!isCanonicalRepoPath(cleanFile)) return false;
  const match = normalizeGitPathspec(rawPattern);
  if (match === null) return false;
  if (match === '') return true;
  const fileBytes = UTF8.encode(cleanFile);
  const matchBytes = UTF8.encode(match);
  const matchLen = matchBytes.length;
  if (matchLen <= fileBytes.length && bytesEqualPrefix(fileBytes, matchBytes, matchLen)
    && (matchLen === fileBytes.length || fileBytes[matchLen] === B_SLASH || matchBytes[matchLen - 1] === B_SLASH)) {
    return true;
  }
  const nowildcardLen = simpleWildcardIndex(matchBytes);
  if (nowildcardLen === matchLen) return false;
  if (!bytesEqualPrefix(fileBytes, matchBytes, nowildcardLen)) return false;
  return wildmatchPathname(fileBytes.subarray(nowildcardLen), matchBytes.subarray(nowildcardLen));
}

/** Returns the first touched file matching any configured land.merge_commit_paths pathspec. */
export function matchMergeCommitPath(touchedFiles: readonly string[], mergeCommitPaths: readonly string[]): string | null {
  for (const f of touchedFiles) for (const pat of mergeCommitPaths) if (matchGitGlobPathspec(f, pat)) return f;
  return null;
}

/** Resolves effective merge method from policy history and git :(glob) merge_commit_paths (fail-closed to merge on invalid pathspecs or uncanonical files). */
export function resolveMergeMethod(pr: Pick<PullRequestCandidate, 'touchedFiles'>, policy: RepoPolicy): MergeMethod {
  if (policy.history === 'merge-only') return 'merge';
  if (!Array.isArray(policy.mergeCommitPaths) || policy.mergeCommitPaths.length === 0) return 'squash';
  if (!isValidMergeCommitPaths(policy.mergeCommitPaths)) return 'merge';
  if (!Array.isArray(pr.touchedFiles) || pr.touchedFiles.length === 0) return 'merge';
  if (pr.touchedFiles.some((f) => !isCanonicalRepoPath(f.replace(/^\.\//, '')))) return 'merge';
  return matchMergeCommitPath(pr.touchedFiles, policy.mergeCommitPaths) !== null ? 'merge' : 'squash';
}

/**
 * Fail-closed structural release PR detector. Requires BOTH isRelease === true and
 * releaseAuthorityVerified === true, canonical paths, root VERSION + CHANGELOG.md, and
 * exclusively root release metadata or policy.stampFiles (never author titles, bare
 * isRelease: true, or arbitrary nested plugin.json / README.md paths).
 */
export function isReleasePr(
  pr: Pick<PullRequestCandidate, 'isRelease' | 'releaseAuthorityVerified' | 'headRefName' | 'touchedFiles'>, policy: RepoPolicy,
): boolean {
  if (pr.isRelease !== true || pr.releaseAuthorityVerified !== true) return false;
  if (pr.touchedFiles.length === 0 || !pr.touchedFiles.every(isCanonicalRepoPath)) return false;
  if (!pr.touchedFiles.includes('VERSION') || !pr.touchedFiles.includes('CHANGELOG.md')) return false;
  return pr.touchedFiles.every((f) => isPureReleaseMetadataFile(f) || policy.stampFiles.includes(f));
}

const isValidFreezeSlotEntry = (u: unknown): boolean =>
  !!u && typeof u === 'object' && !Array.isArray(u)
  && typeof (u as Record<string, unknown>).pr === 'string'
  && typeof (u as Record<string, unknown>).head === 'string';

/** Wire-compatible fail-closed FreezeRecord validator (accepts ship-queue & train-backstop schemas). */
export function validateFreezeRecord(
  raw: unknown,
): { readonly ok: true; readonly active: boolean; readonly record: SharedFreezeRecord } | { readonly ok: false; readonly cause: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, cause: 'freeze_record must be an object' };
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || r.kind !== 'freeze') return { ok: false, cause: 'freeze_record header (schema/kind) invalid' };
  if (typeof r.train !== 'string' || !r.train.trim()) return { ok: false, cause: 'freeze_record train missing' };
  if (typeof r.repo_key !== 'string' || !r.repo_key.trim() || r.repo_key !== r.repo_key.trim()) return { ok: false, cause: 'freeze_record repo_key missing' };
  if (r.note_key !== undefined && (typeof r.note_key !== 'string' || r.note_key !== `gstack-trains:freeze:${r.repo_key}`)) {
    return { ok: false, cause: 'freeze_record note_key must match gstack-trains:freeze:<repo_key>' };
  }
  if (typeof r.reason !== 'string' || !r.reason.trim()) return { ok: false, cause: 'freeze_record reason missing' };
  if (r.merged !== undefined && (!Array.isArray(r.merged) || !r.merged.every((m) => typeof m === 'string'))) return { ok: false, cause: 'freeze_record merged invalid' };
  if (r.unmerged !== undefined && (!Array.isArray(r.unmerged) || !r.unmerged.every(isValidFreezeSlotEntry))) return { ok: false, cause: 'freeze_record unmerged invalid' };
  if (r.unreadable !== undefined && (!Array.isArray(r.unreadable) || !r.unreadable.every(isValidFreezeSlotEntry))) return { ok: false, cause: 'freeze_record unreadable invalid' };
  const main = r.main as Record<string, unknown> | undefined;
  if (!main || typeof main !== 'object' || Array.isArray(main) || !isValidNonZeroSha40(main.sha)) return { ok: false, cause: 'freeze_record main.sha invalid' };
  if (main.tree !== undefined && !isValidNonZeroSha40(main.tree)) return { ok: false, cause: 'freeze_record main.tree invalid' };
  if (!isStrictUtcIso(r.created_at)) return { ok: false, cause: 'freeze_record created_at missing or invalid' };
  if (!isStrictUtcIso(r.updated_at)) return { ok: false, cause: 'freeze_record updated_at missing or invalid' };
  if (Date.parse(r.updated_at) < Date.parse(r.created_at)) return { ok: false, cause: 'freeze_record updated_at precedes created_at' };
  if (!('cleared_at' in r)) return { ok: false, cause: 'freeze_record cleared_at missing (fail closed)' };
  if (r.cleared_at === null) return { ok: true, active: true, record: raw as SharedFreezeRecord };
  if (!isStrictUtcIso(r.cleared_at)) {
    return { ok: false, cause: 'freeze_record cleared_at must be null or a valid UTC ISO-8601 timestamp string' };
  }
  if (Date.parse(r.cleared_at) < Date.parse(r.created_at)) {
    return { ok: false, cause: 'freeze_record cleared_at precedes created_at' };
  }
  if (Date.parse(r.updated_at) < Date.parse(r.cleared_at)) {
    return { ok: false, cause: 'freeze_record updated_at precedes cleared_at' };
  }
  if (typeof r.cleared_by !== 'string' || !r.cleared_by.trim()) return { ok: false, cause: 'freeze_record cleared_by required when cleared_at is set' };
  return { ok: true, active: false, record: raw as SharedFreezeRecord };
}

export function isFreezeRecordActive(record: unknown): boolean {
  if (record === null || record === undefined) return false;
  const check = validateFreezeRecord(record);
  return !check.ok || check.active;
}

/** Fail-closed train freeze check: any non-'between' writerLock.phase, fallbackMode='frozen', or active/malformed freezeRecord counts as frozen. */
export function isTrainFrozen(
  state: Pick<TrainState, 'writerLock' | 'freezeRecord'> & Partial<Pick<TrainState, 'fallbackMode'>>,
): boolean {
  if (!state || typeof state !== 'object' || !state.writerLock || typeof state.writerLock !== 'object') return true;
  if (state.writerLock.phase !== 'between') return true;
  if (state.fallbackMode === 'frozen') return true;
  return isFreezeRecordActive(state.freezeRecord);
}

export interface TrainStateSafetyLatch {
  readonly blocked: true;
  readonly mode: 'refused' | 'serial_fallback';
  readonly code: TrainErrorCode;
  readonly reason: string;
}

/** Shared fail-closed TrainState safety latch checked by admission, live CAS validation, and depth control. */
export function checkTrainStateSafetyLatches(state: TrainState): TrainStateSafetyLatch | null {
  if (!state || typeof state !== 'object') return { blocked: true, mode: 'refused', code: 'TRAIN_LOCK_FROZEN', reason: 'train_state_invalid' };
  if (isTrainFrozen(state)) return { blocked: true, mode: 'refused', code: 'TRAIN_LOCK_FROZEN', reason: 'train_frozen' };
  if (state.identityUncertain !== false) return { blocked: true, mode: 'serial_fallback', code: 'TRAIN_IDENTITY_UNCERTAIN', reason: 'identity_uncertain' };
  if (state.halted !== false) return { blocked: true, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason: 'train_halted' };
  if (!state.config || state.config.trainEnabled !== true) return { blocked: true, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: 'train_disabled' };
  if (state.fallbackMode !== 'train') return { blocked: true, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: `fallback_mode_not_train:${String(state.fallbackMode)}` };
  if (!Array.isArray(state.rollbackTriggersFired) || state.rollbackTriggersFired.length > 0) {
    const reason = Array.isArray(state.rollbackTriggersFired) ? `rollback_triggers_fired:${state.rollbackTriggersFired.join(',')}` : 'rollback_triggers_invalid';
    return { blocked: true, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason };
  }
  if (state.activeReleaseBarrierPr !== null) return { blocked: true, mode: 'refused', code: 'TRAIN_RELEASE_BARRIER_ACTIVE', reason: `release_barrier_active:${String(state.activeReleaseBarrierPr)}` };
  if (state.writerLock.pendingOp !== null) return { blocked: true, mode: 'refused', code: 'TRAIN_WRITER_LOCK_HELD', reason: 'writer_lock_pending_op' };
  if (typeof state.writerLock.held !== 'boolean') return { blocked: true, mode: 'refused', code: 'TRAIN_WRITER_LOCK_HELD', reason: 'writer_lock_invalid' };
  const soleWriter = state.policy?.soleWriterId;
  if (typeof soleWriter !== 'string' || !soleWriter.trim() || soleWriter !== soleWriter.trim()) {
    return { blocked: true, mode: 'refused', code: 'TRAIN_DUPLICATE_WRITER_DETECTED', reason: 'sole_writer_id_missing' };
  }
  const owner = state.writerLock.ownerLaneId;
  if (state.writerLock.held) {
    if (owner !== soleWriter) return { blocked: true, mode: 'refused', code: 'TRAIN_DUPLICATE_WRITER_DETECTED', reason: `foreign_writer_lock_held:${String(owner)}` };
  } else if (owner !== null) {
    return { blocked: true, mode: 'refused', code: 'TRAIN_DUPLICATE_WRITER_DETECTED', reason: `unexpected_writer_lock_owner:${String(owner)}` };
  }
  if (!isValidNonZeroSha40(state.currentBaseSha)) return { blocked: true, mode: 'refused', code: 'TRAIN_BINDING_MISMATCH', reason: 'invalid_current_base_sha' };
  if (!isValidNonZeroSha40(state.currentBaseTreeSha)) return { blocked: true, mode: 'refused', code: 'TRAIN_BINDING_MISMATCH', reason: 'invalid_current_base_tree_sha' };
  return null;
}

/** Paginates check runs, verifies contiguous coverage, filters closed-event and wrong-head runs, and keeps newest per context. */
export function collectPaginatedCheckRuns(
  pages: readonly PaginatedCheckRunPage[],
  options: { readonly mergedAtMs?: number; readonly expectedHeadSha?: string; readonly workflowRunsBySuiteId?: ReadonlyMap<number, WorkflowRunMetadata> } = {},
): {
  readonly checks: readonly CheckStatusRecord[]; readonly totalRawRuns: number; readonly uniqueRunsCount: number;
  readonly pagesProcessed: number; readonly filteredPostMergeClosedRuns: number; readonly filteredWrongHeadRuns: number;
  readonly joblessFailedWorkflowRuns: number; readonly paginationComplete: boolean;
} {
  let totalRawRuns = 0, filteredPostMergeClosedRuns = 0, filteredWrongHeadRuns = 0, joblessFailedWorkflowRuns = 0, declaredTotal = 0;
  let invalidPageMeta = false, hasAnonymousRun = false;
  const eligible: CheckStatusRecord[] = [], uniqueKeys = new Set<string>(), seenPages = new Set<number>();
  const normHead = options.expectedHeadSha?.toLowerCase();
  const NON_FAILURE_WF = new Set(['success', 'skipped', 'neutral', 'pending']);
  if (options.workflowRunsBySuiteId) {
    for (const wf of options.workflowRunsBySuiteId.values()) {
      if (wf.event !== 'closed' && !NON_FAILURE_WF.has(wf.conclusion) && (wf.jobsCount ?? 1) === 0) joblessFailedWorkflowRuns += 1;
    }
  }
  for (const p of pages) {
    if (!Number.isInteger(p.page) || p.page < 1 || !Number.isInteger(p.totalCount) || p.totalCount < 0) invalidPageMeta = true;
    seenPages.add(p.page);
    if (Number.isInteger(p.totalCount) && p.totalCount >= 0) declaredTotal = Math.max(declaredTotal, p.totalCount);
    for (let idx = 0; idx < p.checkRuns.length; idx++) {
      const run = p.checkRuns[idx];
      totalRawRuns += 1;
      if (run.checkRunId !== undefined && Number.isInteger(run.checkRunId)) {
        uniqueKeys.add(`id:${run.checkRunId}`);
      } else {
        hasAnonymousRun = true;
        uniqueKeys.add(`anon:${run.name}:${run.integrationId}:${run.headSha?.toLowerCase() ?? ''}:${run.startedAtMs ?? ''}:${run.completedAtMs ?? ''}:${run.conclusion}`);
      }
      const joinedSuite = run.checkSuiteId !== undefined ? options.workflowRunsBySuiteId?.get(run.checkSuiteId) : undefined;
      if (run.triggerEvent === 'closed' || joinedSuite?.event === 'closed'
        || (options.mergedAtMs !== undefined && run.startedAtMs !== undefined && run.startedAtMs > options.mergedAtMs)) {
        filteredPostMergeClosedRuns += 1; continue;
      }
      if (normHead !== undefined && (!isValidNonZeroSha40(run.headSha) || run.headSha.toLowerCase() !== normHead)) {
        filteredWrongHeadRuns += 1; continue;
      }
      eligible.push(run);
    }
  }
  let pagesContiguous = !invalidPageMeta && pages.length > 0 && seenPages.size === pages.length;
  for (let pNum = 1; pagesContiguous && pNum <= pages.length; pNum++) if (!seenPages.has(pNum)) pagesContiguous = false;
  const anonMultiPageUncertain = pages.length > 1 && hasAnonymousRun;
  const byInt = new Map<number, CheckStatusRecord[]>();
  for (const run of eligible) {
    let list = byInt.get(run.integrationId);
    if (!list) { list = []; byInt.set(run.integrationId, list); }
    list.push(run);
  }
  const latestPerNameAndInt: CheckStatusRecord[] = [];
  for (const intId of [...byInt.keys()].sort((a, b) => a - b)) {
    for (const rec of selectLatestCheckRunsByName(byInt.get(intId)!, options.expectedHeadSha).values()) latestPerNameAndInt.push(rec);
  }
  return {
    checks: latestPerNameAndInt, totalRawRuns,
    uniqueRunsCount: uniqueKeys.size, pagesProcessed: pages.length, filteredPostMergeClosedRuns,
    filteredWrongHeadRuns, joblessFailedWorkflowRuns,
    paginationComplete: pagesContiguous && !anonMultiPageUncertain && uniqueKeys.size >= declaredTotal,
  };
}

/** Validates Tier-A ruleset checks and fail-closed Tier-B full-CI checks using transitive recency and head-SHA binding. */
export function validateRequiredHeadChecks(
  policy: RepoPolicy, observedChecks: readonly CheckStatusRecord[], observedTierBChecks?: readonly CheckStatusRecord[],
  options: { readonly isRelease?: boolean; readonly expectedHeadSha?: string } = {},
): { ok: boolean; missingOrFailed: readonly string[] } {
  if (options.expectedHeadSha !== undefined && !isValidNonZeroSha40(options.expectedHeadSha)) {
    return { ok: false, missingOrFailed: ['expected_head_sha:invalid'] };
  }
  const bad: string[] = [];
  const checkGroup = (names: readonly string[], rawRecs: readonly CheckStatusRecord[], prefix: string) => {
    const map = selectLatestCheckRunsByName(rawRecs, options.expectedHeadSha, policy.requiredIntegrationId);
    const anyMap = options.expectedHeadSha !== undefined ? selectLatestCheckRunsByName(rawRecs, undefined, policy.requiredIntegrationId) : map;
    for (const req of names) {
      const rec = map.get(req);
      if (!rec) bad.push(anyMap.has(req) ? `${prefix}${req}:head_sha_mismatch` : `${prefix}${req}:missing`);
      else if (rec.integrationId !== policy.requiredIntegrationId) bad.push(`${prefix}${req}:wrong_integration(${rec.integrationId}!=${policy.requiredIntegrationId})`);
      else if (rec.conclusion !== 'success') bad.push(`${prefix}${req}:${rec.conclusion}`);
    }
  };
  checkGroup(policy.requiredChecks, observedChecks, '');
  const reqTierB = options.isRelease ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks) : policy.tierBRequiredChecks;
  if (reqTierB.length > 0) {
    if (observedTierBChecks === undefined) for (const req of reqTierB) bad.push(`tierB:${req}:missing_observed_checks`);
    else checkGroup(reqTierB, observedTierBChecks, 'tierB:');
  }
  return { ok: bad.length === 0, missingOrFailed: bad };
}

/** Detects concurrent overlap on .gitattributes -merge or binary paths. */
export function hasNoMergeOrBinaryOverlap(prFiles: readonly string[], activePrefixFiles: readonly string[], policy: RepoPolicy): string | null {
  const activeSet = new Set(activePrefixFiles);
  for (const f of prFiles) {
    if (activeSet.has(f) && (policy.noMergePaths.includes(f) || policy.binaryPrefixes.some((p) => f.startsWith(p)))) return f;
  }
  return null;
}

const findProtectedControlFile = (files: readonly string[], policy: RepoPolicy): string | undefined =>
  files.find((f) => f === '.gitattributes' || f.endsWith('/.gitattributes') || policy.protectedControlPrefixes.some((p) => f === p || f.startsWith(p)));

const isValidZeroCount = (v: number | undefined): boolean => v === undefined || (Number.isInteger(v) && v === 0);

/** Fail-closed PR-required slot eligibility gate: only an open non-draft PR at current head with prerequisites met qualifies. */
export function isEligibleForTrainSlot(
  pr: Partial<PullRequestCandidate> | null | undefined, policy: RepoPolicy,
): { readonly eligible: boolean; readonly code?: TrainErrorCode; readonly reason?: string } {
  const no = (code: TrainErrorCode, reason: string) => ({ eligible: false, code, reason });
  if (!pr || typeof pr !== 'object') return no('TRAIN_ADMISSION_REFUSED', 'missing_pr_candidate');
  if (Boolean(pr.reservationHints?.branchOnly)) return no('TRAIN_ADMISSION_REFUSED', 'branch_or_hint_cannot_reserve_slot');
  if (typeof pr.pr !== 'number' || !Number.isInteger(pr.pr) || pr.pr <= 0) return no('TRAIN_ADMISSION_REFUSED', 'no_open_pr_number');
  if (pr.prState !== undefined && pr.prState !== 'open') return no('TRAIN_ADMISSION_REFUSED', `pr_not_open:${pr.prState}`);
  if (!isValidNonZeroSha40(pr.headSha)) return no('TRAIN_BINDING_MISMATCH', 'invalid_candidate_head_sha');
  if (pr.expectedCurrentHeadSha !== undefined) {
    if (!isValidNonZeroSha40(pr.expectedCurrentHeadSha) || pr.expectedCurrentHeadSha.toLowerCase() !== pr.headSha.toLowerCase()) {
      return no('TRAIN_BINDING_MISMATCH', 'stale_head_sha_mismatch');
    }
  }
  if (pr.isCrossRepository !== false) return no('TRAIN_ADMISSION_REFUSED', 'fork_pr_blocked: cross-repository PR cannot enter speculative train');
  if (pr.baseRefName !== policy.targetBranch) return no('TRAIN_ADMISSION_REFUSED', `retargeted_base_blocked: base ${pr.baseRefName ?? 'missing'} != ${policy.targetBranch}`);
  if (pr.isDraft !== false) return no('TRAIN_ADMISSION_REFUSED', 'draft_pr_not_eligible');
  if (pr.hasPinAcceptance !== true || pr.hasLandPlan !== true || pr.reviewApproved !== true) return no('TRAIN_ADMISSION_REFUSED', 'missing_pin_plan_or_review_acceptance');
  if (!isValidZeroCount(pr.openReviewFindingsCount)) return no('TRAIN_ADMISSION_REFUSED', `open_review_findings_nonzero:${pr.openReviewFindingsCount}`);
  return { eligible: true };
}

/** Fail-closed admission security gate evaluated before speculative execution. */
export function evaluateAdmission(pr: PullRequestCandidate, state: TrainState, activePrefixFiles: readonly string[]): AdmissionResult {
  const deny = (mode: 'refused' | 'serial_fallback', code: TrainErrorCode, reason: string): AdmissionResult => ({ admitted: false, mode, code, reason });
  const latch = checkTrainStateSafetyLatches(state);
  if (latch) return deny(latch.mode, latch.code, latch.reason);
  const policy = state.policy;
  const elig = isEligibleForTrainSlot(pr, policy);
  if (!elig.eligible) return deny('refused', elig.code!, elig.reason!);
  if (!isValidSha256Hex(state.currentWorkflowEnvDigest) || !isValidSha256Hex(pr.workflowEnvDigest)) return deny('refused', 'TRAIN_BINDING_MISMATCH', 'workflow_env_digest_invalid');
  if (pr.workflowEnvDigest.toLowerCase() !== state.currentWorkflowEnvDigest.toLowerCase()) {
    return deny('refused', 'TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${pr.workflowEnvDigest}!=${state.currentWorkflowEnvDigest}`);
  }
  if (!Array.isArray(pr.touchedFiles) || pr.touchedFiles.length === 0) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'empty_touched_files_fail_closed');
  const badPath = pr.touchedFiles.find((f) => !isCanonicalRepoPath(f));
  if (badPath !== undefined) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `non_canonical_path:${badPath}`);
  const normHead = pr.headSha.toLowerCase(), normBase = state.currentBaseSha.toLowerCase();
  const banned = state.evictionBans.find((b) => b.pr === pr.pr && b.headSha.toLowerCase() === normHead && b.baseSha.toLowerCase() === normBase);
  if (banned) return deny('refused', 'TRAIN_ADMISSION_REFUSED', `eviction_cooldown_ban:${banned.reason}`);
  const rel = isReleasePr(pr, policy);
  if (!rel) {
    const preStamped = pr.touchedFiles.find((f) => policy.stampFiles.includes(f));
    if (preStamped) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `pre_stamped_non_release_file:${preStamped}`);
  }
  const controlFile = findProtectedControlFile(pr.touchedFiles, policy);
  if (controlFile) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `protected_control_file_serial:${controlFile}`);
  if (pr.dependencyDriftWithPrefix) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', 'dependency_lockfile_drift_serial');
  const noMergeOverlap = hasNoMergeOrBinaryOverlap(pr.touchedFiles, [...activePrefixFiles, ...(pr.baseModifiedSinceMergeBaseFiles ?? [])], policy);
  if (noMergeOverlap) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `gitattributes_nomerge_overlap:${noMergeOverlap}`);
  if (pr.paginationComplete === false) return deny('refused', 'TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete:fail_closed');
  if (!isValidZeroCount(pr.joblessFailedWorkflowRuns)) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs_nonzero:${pr.joblessFailedWorkflowRuns}`);
  const checks = validateRequiredHeadChecks(policy, pr.requiredChecks, pr.tierBChecks, { isRelease: rel, expectedHeadSha: pr.headSha });
  if (!checks.ok) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `required_head_checks_failed:${checks.missingOrFailed.join(',')}`);
  return { admitted: true, mode: 'speculative' };
}

/** Fail-closed live CAS TOCTOU admission verifier shared between admission checks and CAS landing. */
export function validateLiveCandidateAdmission(
  pr: number, live: PullRequestCandidate, state: TrainState, liveIsRelease: boolean, liveWorkflowEnvDigest?: string,
): string | null {
  const latch = checkTrainStateSafetyLatches(state);
  if (latch) return `live_candidate_${latch.reason}`;
  const policy = state.policy;
  if (!Number.isInteger(pr) || pr <= 0) return 'live_candidate_invalid_pr_number';
  if (!live || live.pr !== pr) return `live_candidate_pr_mismatch:${live?.pr}!=${pr}`;
  const elig = isEligibleForTrainSlot(live, policy);
  if (!elig.eligible) return `live_candidate_${elig.reason}`;
  const expectedDigest = liveWorkflowEnvDigest ?? state.currentWorkflowEnvDigest;
  if (!isValidSha256Hex(expectedDigest) || !isValidSha256Hex(live.workflowEnvDigest)) return 'live_candidate_workflow_env_digest_invalid';
  if (live.workflowEnvDigest.toLowerCase() !== expectedDigest.toLowerCase() || live.workflowEnvDigest.toLowerCase() !== state.currentWorkflowEnvDigest.toLowerCase()) {
    return `live_candidate_workflow_env_digest_mismatch:${live.workflowEnvDigest}!=${expectedDigest}`;
  }
  const normHead = live.headSha.toLowerCase(), normBase = state.currentBaseSha.toLowerCase();
  const banned = state.evictionBans.find((b) => b.pr === live.pr && b.headSha.toLowerCase() === normHead && b.baseSha.toLowerCase() === normBase);
  if (banned) return `live_candidate_eviction_ban:${banned.reason}`;
  if (live.dependsOnPr !== undefined && !state.landedPrs.includes(live.dependsOnPr)) return `live_candidate_unmet_dependency:${live.dependsOnPr}`;
  if (!Array.isArray(live.touchedFiles) || live.touchedFiles.length === 0) return 'live_candidate_empty_touched_files';
  if (!live.touchedFiles.every(isCanonicalRepoPath)) return 'live_candidate_non_canonical_path';
  const verifiedRelease = isReleasePr(live, policy);
  if (typeof liveIsRelease !== 'boolean' || liveIsRelease !== verifiedRelease) {
    return liveIsRelease ? 'live_candidate_unverified_release' : 'live_candidate_release_status_drift';
  }
  const ctrl = findProtectedControlFile(live.touchedFiles, policy);
  if (ctrl) return `live_candidate_protected_control_file:${ctrl}`;
  if (!verifiedRelease && live.touchedFiles.some((f) => policy.stampFiles.includes(f))) return 'live_candidate_pre_stamped_non_release';
  if (live.dependencyDriftWithPrefix) return 'live_candidate_dependency_lockfile_drift';
  const overlap = hasNoMergeOrBinaryOverlap(live.touchedFiles, live.baseModifiedSinceMergeBaseFiles ?? [], policy);
  if (overlap) return `live_candidate_nomerge_overlap:${overlap}`;
  if (live.paginationComplete === false) return 'live_candidate_pagination_incomplete';
  if (!isValidZeroCount(live.joblessFailedWorkflowRuns)) return `live_candidate_jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`;
  const checks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: verifiedRelease, expectedHeadSha: live.headSha });
  return checks.ok ? null : `live_candidate_required_checks_failed:${checks.missingOrFailed.join(',')}`;
}

/** Exact 6-tuple cryptographic binding verifier (hard pre-merge gate). */
export function verifySixTupleBinding(
  proof: SixTupleBindingProof,
  live: {
    readonly baseSha: string; readonly orderedAncestors: readonly AncestorBinding[];
    readonly prHeadSha: string; readonly expectedLandedTreeSha: string; readonly mergeMethod: MergeMethod;
    readonly workflowEnvDigest: string; readonly requiredChecks: readonly CheckStatusRecord[];
    readonly tierBChecks?: readonly CheckStatusRecord[]; readonly isRelease?: boolean;
    readonly paginationComplete?: boolean; readonly joblessFailedWorkflowRuns?: number;
    readonly openReviewFindingsCount?: number; readonly speculativeOutcome?: SpeculativeOutcome;
    readonly reviewApproved: boolean;
  },
  policy: RepoPolicy,
): BindingVerificationResult {
  const reasons: string[] = [];
  let code: TrainErrorCode | undefined;
  const fail = (c: TrainErrorCode, msg: string) => { reasons.push(msg); code = code ?? c; };

  const shaEq = (a: unknown, b: unknown): boolean => isValidNonZeroSha40(a) && isValidNonZeroSha40(b) && a.toLowerCase() === b.toLowerCase();
  if (!shaEq(proof.baseSha, live.baseSha)) fail('TRAIN_BINDING_MISMATCH', `base_sha_mismatch:${proof.baseSha}!=${live.baseSha}`);
  if (proof.orderedAncestors.length !== live.orderedAncestors.length) {
    fail('TRAIN_BINDING_MISMATCH', `ancestors_length_mismatch:${proof.orderedAncestors.length}!=${live.orderedAncestors.length}`);
  } else {
    for (let i = 0; i < proof.orderedAncestors.length; i++) {
      const a = proof.orderedAncestors[i], b = live.orderedAncestors[i];
      if (a.pr !== b.pr || !shaEq(a.headSha, b.headSha) || !shaEq(a.expectedLandedTreeSha, b.expectedLandedTreeSha) || a.mergeMethod !== b.mergeMethod) {
        fail('TRAIN_BINDING_MISMATCH', `ancestor_mismatch_at_${i}:${a.pr}!=${b.pr}`);
      }
    }
  }
  if (!shaEq(proof.prHeadSha, live.prHeadSha)) fail('TRAIN_BINDING_MISMATCH', `pr_head_sha_mismatch:${proof.prHeadSha}!=${live.prHeadSha}`);
  if (!live.reviewApproved || !isValidZeroCount(live.openReviewFindingsCount)) {
    fail('TRAIN_BINDING_MISMATCH', !isValidZeroCount(live.openReviewFindingsCount) ? `open_review_findings:${live.openReviewFindingsCount}` : 'review_not_approved');
  }
  if (proof.mergeMethod !== live.mergeMethod) fail('TRAIN_BINDING_MISMATCH', `merge_method_mismatch:${proof.mergeMethod}!=${live.mergeMethod}`);
  if (!shaEq(proof.expectedLandedTreeSha, live.expectedLandedTreeSha)) fail('TRAIN_BINDING_MISMATCH', `expected_landed_tree_mismatch:${proof.expectedLandedTreeSha}!=${live.expectedLandedTreeSha}`);
  if (!isValidSha256Hex(proof.workflowEnvDigest) || !isValidSha256Hex(live.workflowEnvDigest) || proof.workflowEnvDigest.toLowerCase() !== live.workflowEnvDigest.toLowerCase()) {
    fail('TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${proof.workflowEnvDigest}!=${live.workflowEnvDigest}`);
  }
  if (live.paginationComplete === false) fail('TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete');
  if (!isValidZeroCount(live.joblessFailedWorkflowRuns)) fail('TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`);

  const effectiveTierB = live.isRelease ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks) : policy.tierBRequiredChecks;
  const headChecks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: live.isRelease, expectedHeadSha: live.prHeadSha });
  if (!headChecks.ok) fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_invalid:${headChecks.missingOrFailed.join(',')}`);
  else {
    const liveDigest = computeRequiredChecksDigest(policy.requiredChecks, policy.requiredIntegrationId, live.requiredChecks, effectiveTierB, live.tierBChecks, live.prHeadSha);
    if (!isValidSha256Hex(proof.requiredChecksDigest) || proof.requiredChecksDigest.toLowerCase() !== liveDigest.toLowerCase()) {
      fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_digest_mismatch:${proof.requiredChecksDigest}!=${liveDigest}`);
    }
  }
  if (live.speculativeOutcome === 'unknown') fail('TRAIN_SPEC_OUTCOME_UNKNOWN', 'speculative_outcome_unknown_fail_closed');
  else if (live.speculativeOutcome !== 'pass') fail('TRAIN_BINDING_MISMATCH', `speculative_outcome_not_pass:${live.speculativeOutcome ?? 'none'}`);
  return { ok: reasons.length === 0, code, reasons };
}
