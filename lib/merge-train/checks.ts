/**
 * Paginated check-run collection, closed-event check_suite.id join filtering,
 * git :(glob) merge_commit_paths matching, fail-closed release/freeze/admission gates,
 * and 6-tuple cryptographic binding verification.
 */
import {
  computeRequiredChecksDigest, isValidNonZeroSha40, isValidSha40, isValidSha256Hex, selectLatestCheckRunsByName,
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

/** Linear-time O(N*M) wildcard matcher for a single path segment (*, ?, [...], escapes). */
function matchSegmentGlob(seg: string, pat: string): boolean {
  const n = seg.length, m = pat.length;
  const dp: boolean[] = Array(n + 1).fill(false);
  dp[0] = true;
  let pi = 0;
  while (pi < m) {
    const ch = pat[pi];
    if (ch === '*') { for (let si = 1; si <= n; si++) dp[si] = dp[si] || dp[si - 1]; pi += 1; continue; }
    const next = Array<boolean>(n + 1).fill(false);
    if (ch === '?') { for (let si = 1; si <= n; si++) next[si] = dp[si - 1]; pi += 1; }
    else if (ch === '[') {
      let end = pi + 1;
      if (end < m && (pat[end] === '!' || pat[end] === '^')) end += 1;
      if (end < m && pat[end] === ']') end += 1;
      while (end < m && pat[end] !== ']') end += 1;
      if (end >= m) { for (let si = 1; si <= n; si++) next[si] = dp[si - 1] && seg[si - 1] === '['; pi += 1; }
      else {
        const negated = pat[pi + 1] === '!' || pat[pi + 1] === '^';
        const body = pat.slice(pi + (negated ? 2 : 1), end);
        for (let si = 1; si <= n; si++) {
          if (!dp[si - 1]) continue;
          const c = seg[si - 1];
          let hit = false;
          for (let bi = 0; bi < body.length; bi++) {
            if (bi + 2 < body.length && body[bi + 1] === '-') { if (c >= body[bi] && c <= body[bi + 2]) hit = true; bi += 2; }
            else if (c === body[bi]) hit = true;
          }
          if (negated ? !hit : hit) next[si] = true;
        }
        pi = end + 1;
      }
    } else {
      const lit = ch === '\\' && pi + 1 < m ? pat[++pi] : ch;
      for (let si = 1; si <= n; si++) next[si] = dp[si - 1] && seg[si - 1] === lit;
      pi += 1;
    }
    for (let si = 0; si <= n; si++) dp[si] = next[si];
  }
  return dp[n];
}

/** Matches a canonical path against a git :(glob) pathspec matching lib/squash-message.ts landMethod(). */
export function matchGitGlobPathspec(filePath: string, rawPattern: string): boolean {
  const cleanFile = filePath.replace(/^\.\//, '');
  if (!isCanonicalRepoPath(cleanFile)) return false;
  const pat = rawPattern.trim().replace(/^:\(glob\)/, '').replace(/^\.\//, '');
  if (!pat) return false;
  if (!/[*?[\]]/.test(pat)) {
    if (pat.endsWith('/')) { const dir = pat.slice(0, -1); return dir.length > 0 && cleanFile.startsWith(`${dir}/`); }
    return cleanFile === pat || cleanFile.startsWith(`${pat}/`);
  }
  if (pat.endsWith('/')) return false;
  const fileSegs = cleanFile.split('/');
  const patSegs = pat.split('/').filter((s, idx, arr) => s.length > 0 || idx === arr.length - 1);
  if (patSegs.length === 0) return false;
  const n = fileSegs.length;
  const dp: boolean[] = Array(n + 1).fill(false);
  dp[0] = true;
  for (let pi = 0; pi < patSegs.length; pi++) {
    const pSeg = patSegs[pi];
    if (pSeg === '**') {
      if (pi === patSegs.length - 1 && patSegs.length > 1) {
        const next = Array<boolean>(n + 1).fill(false);
        for (let fi = 1; fi <= n; fi++) next[fi] = dp[fi - 1] || next[fi - 1];
        for (let fi = 0; fi <= n; fi++) dp[fi] = next[fi];
      } else for (let fi = 1; fi <= n; fi++) dp[fi] = dp[fi] || dp[fi - 1];
      continue;
    }
    const next = Array<boolean>(n + 1).fill(false);
    for (let fi = 1; fi <= n; fi++) if (dp[fi - 1] && matchSegmentGlob(fileSegs[fi - 1], pSeg)) next[fi] = true;
    for (let fi = 0; fi <= n; fi++) dp[fi] = next[fi];
  }
  return dp[n];
}

/** Returns the first touched file matching any configured land.merge_commit_paths pathspec. */
export function matchMergeCommitPath(touchedFiles: readonly string[], mergeCommitPaths: readonly string[]): string | null {
  for (const f of touchedFiles) for (const pat of mergeCommitPaths) if (matchGitGlobPathspec(f, pat)) return f;
  return null;
}

/** Resolves effective merge method from policy history and git :(glob) merge_commit_paths. */
export const resolveMergeMethod = (pr: Pick<PullRequestCandidate, 'touchedFiles'>, policy: RepoPolicy): MergeMethod =>
  (policy.history === 'merge-only' || matchMergeCommitPath(pr.touchedFiles, policy.mergeCommitPaths) !== null ? 'merge' : 'squash');

/**
 * Fail-closed structural release PR detector. Requires BOTH isRelease === true and
 * releaseAuthorityVerified === true, canonical paths, root VERSION + CHANGELOG.md, and
 * exclusively root release metadata or policy.stampFiles (never author titles, bare
 * isRelease: true, or arbitrary nested *\/plugin.json / *\/README.md paths).
 */
export function isReleasePr(
  pr: Pick<PullRequestCandidate, 'isRelease' | 'releaseAuthorityVerified' | 'headRefName' | 'touchedFiles'>, policy: RepoPolicy,
): boolean {
  if (pr.isRelease !== true || pr.releaseAuthorityVerified !== true) return false;
  if (pr.touchedFiles.length === 0 || !pr.touchedFiles.every(isCanonicalRepoPath)) return false;
  if (!pr.touchedFiles.includes('VERSION') || !pr.touchedFiles.includes('CHANGELOG.md')) return false;
  return pr.touchedFiles.every((f) => isPureReleaseMetadataFile(f) || policy.stampFiles.includes(f));
}

/** Wire-compatible fail-closed FreezeRecord validator (accepts ship-queue & train-backstop schemas). */
export function validateFreezeRecord(
  raw: unknown,
): { readonly ok: true; readonly active: boolean; readonly record: SharedFreezeRecord } | { readonly ok: false; readonly cause: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, cause: 'freeze_record must be an object' };
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || r.kind !== 'freeze') return { ok: false, cause: 'freeze_record header (schema/kind) invalid' };
  if (typeof r.train !== 'string' || !r.train.trim()) return { ok: false, cause: 'freeze_record train missing' };
  if (typeof r.repo_key !== 'string' || !r.repo_key.trim()) return { ok: false, cause: 'freeze_record repo_key missing' };
  if (r.note_key !== undefined && (typeof r.note_key !== 'string' || !r.note_key.trim())) return { ok: false, cause: 'freeze_record note_key invalid' };
  if (typeof r.reason !== 'string' || !r.reason.trim()) return { ok: false, cause: 'freeze_record reason missing' };
  if (r.merged !== undefined && (!Array.isArray(r.merged) || !r.merged.every((m) => typeof m === 'string'))) return { ok: false, cause: 'freeze_record merged invalid' };
  if (r.unmerged !== undefined && (!Array.isArray(r.unmerged) || !r.unmerged.every((u) => u && typeof u === 'object' && typeof (u as Record<string, unknown>).pr === 'string' && typeof (u as Record<string, unknown>).head === 'string'))) return { ok: false, cause: 'freeze_record unmerged invalid' };
  const main = r.main as Record<string, unknown> | undefined;
  if (!main || typeof main !== 'object' || Array.isArray(main) || !isValidSha40(main.sha)) return { ok: false, cause: 'freeze_record main.sha invalid' };
  if (main.tree !== undefined && !isValidSha40(main.tree)) return { ok: false, cause: 'freeze_record main.tree invalid' };
  if (!('cleared_at' in r)) return { ok: false, cause: 'freeze_record cleared_at missing (fail closed)' };
  if (r.cleared_at === null) return { ok: true, active: true, record: raw as SharedFreezeRecord };
  if (typeof r.cleared_at !== 'string' || !r.cleared_at.trim() || Number.isNaN(Date.parse(r.cleared_at))) {
    return { ok: false, cause: 'freeze_record cleared_at must be null or a valid ISO timestamp string' };
  }
  if (typeof r.cleared_by !== 'string' || !r.cleared_by.trim()) return { ok: false, cause: 'freeze_record cleared_by required when cleared_at is set' };
  return { ok: true, active: false, record: raw as SharedFreezeRecord };
}

export function isFreezeRecordActive(record: unknown): boolean {
  if (record === null || record === undefined) return false;
  const check = validateFreezeRecord(record);
  return !check.ok || check.active;
}

export const isTrainFrozen = (state: Pick<TrainState, 'writerLock' | 'freezeRecord'>): boolean =>
  state.writerLock.phase === 'freeze' || isFreezeRecordActive(state.freezeRecord);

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
  const eligible: CheckStatusRecord[] = [], uniqueKeys = new Set<string>(), seenPages = new Set<number>();
  const normHead = options.expectedHeadSha?.toLowerCase();
  const NON_FAILURE_WF = new Set(['success', 'skipped', 'neutral', 'pending']);
  if (options.workflowRunsBySuiteId) {
    for (const wf of options.workflowRunsBySuiteId.values()) {
      if (wf.event !== 'closed' && !NON_FAILURE_WF.has(wf.conclusion) && (wf.jobsCount ?? 1) === 0) joblessFailedWorkflowRuns += 1;
    }
  }
  for (const p of pages) {
    seenPages.add(p.page);
    declaredTotal = Math.max(declaredTotal, p.totalCount);
    for (let idx = 0; idx < p.checkRuns.length; idx++) {
      const run = p.checkRuns[idx];
      totalRawRuns += 1;
      uniqueKeys.add(run.checkRunId !== undefined
        ? `id:${run.checkRunId}`
        : `anon:${p.page}:${idx}:${run.name}:${run.startedAtMs ?? 0}:${run.completedAtMs ?? 0}:${run.conclusion}`);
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
  let pagesContiguous = pages.length > 0 && seenPages.size === pages.length;
  for (let pNum = 1; pagesContiguous && pNum <= pages.length; pNum++) if (!seenPages.has(pNum)) pagesContiguous = false;
  return {
    checks: [...selectLatestCheckRunsByName(eligible, options.expectedHeadSha).values()], totalRawRuns,
    uniqueRunsCount: uniqueKeys.size, pagesProcessed: pages.length, filteredPostMergeClosedRuns,
    filteredWrongHeadRuns, joblessFailedWorkflowRuns, paginationComplete: pagesContiguous && uniqueKeys.size >= declaredTotal,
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
    const map = selectLatestCheckRunsByName(rawRecs, options.expectedHeadSha);
    const anyMap = options.expectedHeadSha !== undefined ? selectLatestCheckRunsByName(rawRecs) : map;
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

/** Fail-closed admission security gate evaluated before speculative execution. */
export function evaluateAdmission(pr: PullRequestCandidate, state: TrainState, activePrefixFiles: readonly string[]): AdmissionResult {
  const policy = state.policy;
  const deny = (mode: 'refused' | 'serial_fallback', code: TrainErrorCode, reason: string): AdmissionResult => ({ admitted: false, mode, code, reason });
  if (!isValidNonZeroSha40(pr.headSha)) return deny('refused', 'TRAIN_BINDING_MISMATCH', 'invalid_candidate_head_sha');
  if (pr.isCrossRepository) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'fork_pr_blocked: cross-repository PR cannot enter speculative train');
  if (pr.baseRefName !== policy.targetBranch) return deny('refused', 'TRAIN_ADMISSION_REFUSED', `retargeted_base_blocked: base ${pr.baseRefName} != ${policy.targetBranch}`);
  if (pr.isDraft) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'draft_pr_not_eligible');
  if (!pr.hasPinAcceptance || !pr.hasLandPlan || !pr.reviewApproved || (pr.openReviewFindingsCount ?? 0) > 0) {
    return deny('refused', 'TRAIN_ADMISSION_REFUSED', (pr.openReviewFindingsCount ?? 0) > 0 ? `open_review_findings_nonzero:${pr.openReviewFindingsCount}` : 'missing_pin_plan_or_review_acceptance');
  }
  if (!isValidSha256Hex(state.currentWorkflowEnvDigest) || !isValidSha256Hex(pr.workflowEnvDigest)) return deny('refused', 'TRAIN_BINDING_MISMATCH', 'workflow_env_digest_invalid');
  if (pr.workflowEnvDigest.toLowerCase() !== state.currentWorkflowEnvDigest.toLowerCase()) {
    return deny('refused', 'TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${pr.workflowEnvDigest}!=${state.currentWorkflowEnvDigest}`);
  }
  if (pr.touchedFiles.length === 0) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'empty_touched_files_fail_closed');
  const badPath = pr.touchedFiles.find((f) => !isCanonicalRepoPath(f));
  if (badPath !== undefined) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `non_canonical_path:${badPath}`);
  const banned = state.evictionBans.find((b) => b.pr === pr.pr && b.headSha === pr.headSha && b.baseSha === state.currentBaseSha);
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
  if ((pr.joblessFailedWorkflowRuns ?? 0) > 0) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs_nonzero:${pr.joblessFailedWorkflowRuns}`);
  const checks = validateRequiredHeadChecks(policy, pr.requiredChecks, pr.tierBChecks, { isRelease: rel, expectedHeadSha: pr.headSha });
  if (!checks.ok) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `required_head_checks_failed:${checks.missingOrFailed.join(',')}`);
  return { admitted: true, mode: 'speculative' };
}

/** Fail-closed live CAS TOCTOU admission verifier shared between admission checks and CAS landing. */
export function validateLiveCandidateAdmission(
  pr: number, live: PullRequestCandidate, state: TrainState, liveIsRelease: boolean, liveWorkflowEnvDigest?: string,
): string | null {
  const policy = state.policy;
  if (live.pr !== pr) return `live_candidate_pr_mismatch:${live.pr}!=${pr}`;
  if (!isValidNonZeroSha40(live.headSha)) return 'live_candidate_invalid_head_sha';
  if (live.isCrossRepository) return 'live_candidate_cross_repo_fork';
  if (live.isDraft) return 'live_candidate_draft';
  if (live.baseRefName !== policy.targetBranch) return `live_candidate_base_mismatch:${live.baseRefName}!=${policy.targetBranch}`;
  if (!live.hasPinAcceptance || !live.hasLandPlan) return 'live_candidate_missing_pin_or_plan';
  if (!live.reviewApproved || (live.openReviewFindingsCount ?? 0) > 0) return 'live_candidate_review_unapproved';
  const expectedDigest = liveWorkflowEnvDigest ?? state.currentWorkflowEnvDigest;
  if (!isValidSha256Hex(expectedDigest) || !isValidSha256Hex(live.workflowEnvDigest)) return 'live_candidate_workflow_env_digest_invalid';
  if (live.workflowEnvDigest.toLowerCase() !== expectedDigest.toLowerCase() || live.workflowEnvDigest.toLowerCase() !== state.currentWorkflowEnvDigest.toLowerCase()) {
    return `live_candidate_workflow_env_digest_mismatch:${live.workflowEnvDigest}!=${expectedDigest}`;
  }
  const banned = state.evictionBans.find((b) => b.pr === live.pr && b.headSha === live.headSha && b.baseSha === state.currentBaseSha);
  if (banned) return `live_candidate_eviction_ban:${banned.reason}`;
  if (live.dependsOnPr !== undefined && !state.landedPrs.includes(live.dependsOnPr)) return `live_candidate_unmet_dependency:${live.dependsOnPr}`;
  if (live.touchedFiles.length === 0) return 'live_candidate_empty_touched_files';
  if (!live.touchedFiles.every(isCanonicalRepoPath)) return 'live_candidate_non_canonical_path';
  const ctrl = findProtectedControlFile(live.touchedFiles, policy);
  if (ctrl) return `live_candidate_protected_control_file:${ctrl}`;
  if (!liveIsRelease && live.touchedFiles.some((f) => policy.stampFiles.includes(f))) return 'live_candidate_pre_stamped_non_release';
  if (live.dependencyDriftWithPrefix) return 'live_candidate_dependency_lockfile_drift';
  const overlap = hasNoMergeOrBinaryOverlap(live.touchedFiles, live.baseModifiedSinceMergeBaseFiles ?? [], policy);
  if (overlap) return `live_candidate_nomerge_overlap:${overlap}`;
  if (live.paginationComplete === false) return 'live_candidate_pagination_incomplete';
  if ((live.joblessFailedWorkflowRuns ?? 0) > 0) return `live_candidate_jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`;
  const checks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: liveIsRelease, expectedHeadSha: live.headSha });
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

  if (proof.baseSha !== live.baseSha) fail('TRAIN_BINDING_MISMATCH', `base_sha_mismatch:${proof.baseSha}!=${live.baseSha}`);
  if (proof.orderedAncestors.length !== live.orderedAncestors.length) {
    fail('TRAIN_BINDING_MISMATCH', `ancestors_length_mismatch:${proof.orderedAncestors.length}!=${live.orderedAncestors.length}`);
  } else {
    for (let i = 0; i < proof.orderedAncestors.length; i++) {
      const a = proof.orderedAncestors[i], b = live.orderedAncestors[i];
      if (a.pr !== b.pr || a.headSha !== b.headSha || a.expectedLandedTreeSha !== b.expectedLandedTreeSha || a.mergeMethod !== b.mergeMethod) {
        fail('TRAIN_BINDING_MISMATCH', `ancestor_mismatch_at_${i}:${a.pr}!=${b.pr}`);
      }
    }
  }
  if (!isValidNonZeroSha40(live.prHeadSha) || proof.prHeadSha !== live.prHeadSha) fail('TRAIN_BINDING_MISMATCH', `pr_head_sha_mismatch:${proof.prHeadSha}!=${live.prHeadSha}`);
  if (!live.reviewApproved || (live.openReviewFindingsCount ?? 0) > 0) {
    fail('TRAIN_BINDING_MISMATCH', (live.openReviewFindingsCount ?? 0) > 0 ? `open_review_findings:${live.openReviewFindingsCount}` : 'review_not_approved');
  }
  if (proof.mergeMethod !== live.mergeMethod) fail('TRAIN_BINDING_MISMATCH', `merge_method_mismatch:${proof.mergeMethod}!=${live.mergeMethod}`);
  if (proof.expectedLandedTreeSha !== live.expectedLandedTreeSha) fail('TRAIN_BINDING_MISMATCH', `expected_landed_tree_mismatch:${proof.expectedLandedTreeSha}!=${live.expectedLandedTreeSha}`);
  if (!isValidSha256Hex(live.workflowEnvDigest) || proof.workflowEnvDigest.toLowerCase() !== live.workflowEnvDigest.toLowerCase()) {
    fail('TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${proof.workflowEnvDigest}!=${live.workflowEnvDigest}`);
  }
  if (live.paginationComplete === false) fail('TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete');
  if ((live.joblessFailedWorkflowRuns ?? 0) > 0) fail('TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`);

  const effectiveTierB = live.isRelease ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks) : policy.tierBRequiredChecks;
  const headChecks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: live.isRelease, expectedHeadSha: live.prHeadSha });
  if (!headChecks.ok) fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_invalid:${headChecks.missingOrFailed.join(',')}`);
  else {
    const liveDigest = computeRequiredChecksDigest(policy.requiredChecks, policy.requiredIntegrationId, live.requiredChecks, effectiveTierB, live.tierBChecks, live.prHeadSha);
    if (proof.requiredChecksDigest !== liveDigest) fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_digest_mismatch:${proof.requiredChecksDigest}!=${liveDigest}`);
  }
  if (live.speculativeOutcome === 'unknown') fail('TRAIN_SPEC_OUTCOME_UNKNOWN', 'speculative_outcome_unknown_fail_closed');
  else if (live.speculativeOutcome !== 'pass') fail('TRAIN_BINDING_MISMATCH', `speculative_outcome_not_pass:${live.speculativeOutcome ?? 'none'}`);
  return { ok: reasons.length === 0, code, reasons };
}
