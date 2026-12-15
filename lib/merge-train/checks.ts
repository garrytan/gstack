/**
 * Paginated check-run collection, closed-event check_suite.id join filtering,
 * git :(glob) merge_commit_paths matching, fail-closed release & admission gates,
 * and 6-tuple cryptographic binding verification.
 */
import { computeRequiredChecksDigest, isNewerCheckRun } from './crypto';
import type {
  AdmissionResult, AncestorBinding, BindingVerificationResult, CheckStatusRecord, MergeMethod,
  PaginatedCheckRunPage, PullRequestCandidate, RepoPolicy, SixTupleBindingProof,
  SpeculativeOutcome, TrainErrorCode, TrainState, WorkflowRunMetadata,
} from './types';

const RELEASE_METADATA_EXACT = new Set([
  'VERSION', 'CHANGELOG.md', 'BOOTSTRAP_FOR_AGENTS.md', 'openclaw.plugin.json', 'plugin.json', 'README.md',
]);

/** Validates a canonical relative repository path (no traversal, leading slash, or backslashes). */
export function isCanonicalRepoPath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/') || filePath.endsWith('/') || filePath.includes('\\') || filePath.includes('\0')) {
    return false;
  }
  return filePath.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function isPureReleaseMetadataFile(filePath: string): boolean {
  if (!isCanonicalRepoPath(filePath)) return false;
  if (RELEASE_METADATA_EXACT.has(filePath) || /^changelog\.d\/[^/]+\.md$/.test(filePath)) return true;
  return filePath.endsWith('/plugin.json') || filePath.endsWith('/openclaw.plugin.json') || filePath.endsWith('/README.md');
}

/** Linear-time O(N*M) wildcard matcher for a single path segment (*, ?, [...], escapes). */
function matchSegmentGlob(seg: string, pat: string): boolean {
  const n = seg.length, m = pat.length;
  const dp: boolean[] = Array(n + 1).fill(false);
  dp[0] = true;
  let pi = 0;
  while (pi < m) {
    const ch = pat[pi];
    if (ch === '*') {
      for (let si = 1; si <= n; si++) dp[si] = dp[si] || dp[si - 1];
      pi += 1;
      continue;
    }
    const next = Array<boolean>(n + 1).fill(false);
    if (ch === '?') {
      for (let si = 1; si <= n; si++) next[si] = dp[si - 1];
      pi += 1;
    } else if (ch === '[') {
      let end = pi + 1;
      if (end < m && (pat[end] === '!' || pat[end] === '^')) end += 1;
      if (end < m && pat[end] === ']') end += 1;
      while (end < m && pat[end] !== ']') end += 1;
      if (end >= m) {
        for (let si = 1; si <= n; si++) next[si] = dp[si - 1] && seg[si - 1] === '[';
        pi += 1;
      } else {
        const negated = pat[pi + 1] === '!' || pat[pi + 1] === '^';
        const body = pat.slice(pi + (negated ? 2 : 1), end);
        for (let si = 1; si <= n; si++) {
          if (!dp[si - 1]) continue;
          const c = seg[si - 1];
          let hit = false;
          for (let bi = 0; bi < body.length; bi++) {
            if (bi + 2 < body.length && body[bi + 1] === '-') {
              if (c >= body[bi] && c <= body[bi + 2]) hit = true;
              bi += 2;
            } else if (c === body[bi]) hit = true;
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
  let pat = rawPattern.trim().replace(/^:\(glob\)/, '').replace(/^\.\//, '');
  if (!pat) return false;
  if (!/[*?[\]]/.test(pat)) {
    if (pat.endsWith('/')) {
      const dir = pat.slice(0, -1);
      return dir.length > 0 && cleanFile.startsWith(`${dir}/`);
    }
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
      } else {
        for (let fi = 1; fi <= n; fi++) dp[fi] = dp[fi] || dp[fi - 1];
      }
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
  for (const f of touchedFiles) {
    for (const pat of mergeCommitPaths) if (matchGitGlobPathspec(f, pat)) return f;
  }
  return null;
}

/** Resolves effective merge method from policy history and git :(glob) merge_commit_paths. */
export function resolveMergeMethod(pr: Pick<PullRequestCandidate, 'touchedFiles'>, policy: RepoPolicy): MergeMethod {
  if (policy.history === 'merge-only') return 'merge';
  return matchMergeCommitPath(pr.touchedFiles, policy.mergeCommitPaths) !== null ? 'merge' : 'squash';
}

/**
 * Fail-closed structural release PR detector.
 * Requires canonical paths and trusted release authority (never bare author-controlled
 * release/v* branch names). Executable/build stamp files (package.json, generated TS)
 * require verified release authority plus BOTH VERSION and CHANGELOG.md.
 */
export function isReleasePr(
  pr: Pick<PullRequestCandidate, 'isRelease' | 'releaseAuthorityVerified' | 'headRefName' | 'touchedFiles'>,
  policy: RepoPolicy,
): boolean {
  if (pr.releaseAuthorityVerified === false) return false;
  if (pr.touchedFiles.length === 0 || !pr.touchedFiles.every(isCanonicalRepoPath)) return false;
  const hasVersionAndLog = pr.touchedFiles.includes('VERSION') && pr.touchedFiles.includes('CHANGELOG.md');
  const hasTrustedAuthority = pr.isRelease === true || (pr.releaseAuthorityVerified === true && hasVersionAndLog);
  if (!hasTrustedAuthority) return false;
  if (!pr.touchedFiles.every((f) => isPureReleaseMetadataFile(f) || policy.stampFiles.includes(f))) return false;
  if (pr.touchedFiles.some((f) => !isPureReleaseMetadataFile(f))) {
    return pr.releaseAuthorityVerified === true && hasVersionAndLog;
  }
  return true;
}

/** Paginates check runs, checks contiguous coverage, filters closed-event runs, and keeps newest per context. */
export function collectPaginatedCheckRuns(
  pages: readonly PaginatedCheckRunPage[],
  options: { readonly mergedAtMs?: number; readonly workflowRunsBySuiteId?: ReadonlyMap<number, WorkflowRunMetadata> } = {},
): {
  readonly checks: readonly CheckStatusRecord[]; readonly totalRawRuns: number;
  readonly uniqueRunsCount: number; readonly pagesProcessed: number;
  readonly filteredPostMergeClosedRuns: number; readonly joblessFailedWorkflowRuns: number;
  readonly paginationComplete: boolean;
} {
  let totalRawRuns = 0, filteredPostMergeClosedRuns = 0, joblessFailedWorkflowRuns = 0, declaredTotal = 0;
  const latestByName = new Map<string, CheckStatusRecord>();
  const uniqueKeys = new Set<string>();
  const seenPages = new Set<number>();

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
      const isClosed = run.triggerEvent === 'closed' || joinedSuite?.event === 'closed'
        || (options.mergedAtMs !== undefined && run.startedAtMs !== undefined && run.startedAtMs > options.mergedAtMs);
      if (isClosed) { filteredPostMergeClosedRuns += 1; continue; }
      const prev = latestByName.get(run.name);
      if (!prev || isNewerCheckRun(prev, run)) latestByName.set(run.name, run);
    }
  }
  let pagesContiguous = pages.length > 0 && seenPages.size === pages.length;
  for (let pNum = 1; pagesContiguous && pNum <= pages.length; pNum++) if (!seenPages.has(pNum)) pagesContiguous = false;
  return {
    checks: [...latestByName.values()], totalRawRuns, uniqueRunsCount: uniqueKeys.size,
    pagesProcessed: pages.length, filteredPostMergeClosedRuns, joblessFailedWorkflowRuns,
    paginationComplete: pagesContiguous && uniqueKeys.size >= declaredTotal,
  };
}

/** Validates Tier-A ruleset checks and fail-closed Tier-B full-CI checks using recency ordering. */
export function validateRequiredHeadChecks(
  policy: RepoPolicy,
  observedChecks: readonly CheckStatusRecord[],
  observedTierBChecks?: readonly CheckStatusRecord[],
  options: { readonly isRelease?: boolean } = {},
): { ok: boolean; missingOrFailed: readonly string[] } {
  const indexLatest = (recs: readonly CheckStatusRecord[]): Map<string, CheckStatusRecord> => {
    const map = new Map<string, CheckStatusRecord>();
    for (const c of recs) {
      if (c.triggerEvent === 'closed') continue;
      const prev = map.get(c.name);
      if (!prev || isNewerCheckRun(prev, c)) map.set(c.name, c);
    }
    return map;
  };
  const bad: string[] = [];
  const checkGroup = (names: readonly string[], map: Map<string, CheckStatusRecord>, prefix: string) => {
    for (const req of names) {
      const rec = map.get(req);
      if (!rec) bad.push(`${prefix}${req}:missing`);
      else if (rec.integrationId !== policy.requiredIntegrationId) bad.push(`${prefix}${req}:wrong_integration(${rec.integrationId}!=${policy.requiredIntegrationId})`);
      else if (rec.conclusion !== 'success') bad.push(`${prefix}${req}:${rec.conclusion}`);
    }
  };
  checkGroup(policy.requiredChecks, indexLatest(observedChecks), '');
  const reqTierB = options.isRelease ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks) : policy.tierBRequiredChecks;
  if (reqTierB.length > 0) {
    if (observedTierBChecks === undefined) for (const req of reqTierB) bad.push(`tierB:${req}:missing_observed_checks`);
    else checkGroup(reqTierB, indexLatest(observedTierBChecks), 'tierB:');
  }
  return { ok: bad.length === 0, missingOrFailed: bad };
}

/** Detects concurrent overlap on .gitattributes -merge or binary paths. */
export function hasNoMergeOrBinaryOverlap(prFiles: readonly string[], activePrefixFiles: readonly string[], policy: RepoPolicy): string | null {
  const activeSet = new Set(activePrefixFiles);
  for (const f of prFiles) {
    if (!activeSet.has(f)) continue;
    if (policy.noMergePaths.includes(f) || policy.binaryPrefixes.some((p) => f.startsWith(p))) return f;
  }
  return null;
}

/** Fail-closed admission security gate evaluated before speculative execution. */
export function evaluateAdmission(pr: PullRequestCandidate, state: TrainState, activePrefixFiles: readonly string[]): AdmissionResult {
  const policy = state.policy;
  const deny = (mode: 'refused' | 'serial_fallback', code: TrainErrorCode, reason: string): AdmissionResult => ({ admitted: false, mode, code, reason });
  if (pr.isCrossRepository) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'fork_pr_blocked: cross-repository PR cannot enter speculative train');
  if (pr.baseRefName !== policy.targetBranch) return deny('refused', 'TRAIN_ADMISSION_REFUSED', `retargeted_base_blocked: base ${pr.baseRefName} != ${policy.targetBranch}`);
  if (pr.isDraft) return deny('refused', 'TRAIN_ADMISSION_REFUSED', 'draft_pr_not_eligible');
  if (!pr.hasPinAcceptance || !pr.hasLandPlan || !pr.reviewApproved || (pr.openReviewFindingsCount ?? 0) > 0) {
    return deny('refused', 'TRAIN_ADMISSION_REFUSED', (pr.openReviewFindingsCount ?? 0) > 0 ? `open_review_findings_nonzero:${pr.openReviewFindingsCount}` : 'missing_pin_plan_or_review_acceptance');
  }
  const badPath = pr.touchedFiles.find((f) => !isCanonicalRepoPath(f));
  if (badPath !== undefined) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `non_canonical_path:${badPath}`);
  const banned = state.evictionBans.find((b) => b.pr === pr.pr && b.headSha === pr.headSha && b.baseSha === state.currentBaseSha);
  if (banned) return deny('refused', 'TRAIN_ADMISSION_REFUSED', `eviction_cooldown_ban:${banned.reason}`);
  const rel = isReleasePr(pr, policy);
  if (!rel) {
    const preStamped = pr.touchedFiles.find((f) => policy.stampFiles.includes(f));
    if (preStamped) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `pre_stamped_non_release_file:${preStamped}`);
  }
  const controlFile = pr.touchedFiles.find((f) => f === '.gitattributes' || f.endsWith('/.gitattributes') || policy.protectedControlPrefixes.some((p) => f === p || f.startsWith(p)));
  if (controlFile) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `protected_control_file_serial:${controlFile}`);
  if (pr.dependencyDriftWithPrefix) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', 'dependency_lockfile_drift_serial');
  const noMergeOverlap = hasNoMergeOrBinaryOverlap(pr.touchedFiles, [...activePrefixFiles, ...(pr.baseModifiedSinceMergeBaseFiles ?? [])], policy);
  if (noMergeOverlap) return deny('serial_fallback', 'TRAIN_ADMISSION_REFUSED', `gitattributes_nomerge_overlap:${noMergeOverlap}`);
  if (pr.paginationComplete === false) return deny('refused', 'TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete:fail_closed');
  if ((pr.joblessFailedWorkflowRuns ?? 0) > 0) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs_nonzero:${pr.joblessFailedWorkflowRuns}`);
  const checks = validateRequiredHeadChecks(policy, pr.requiredChecks, pr.tierBChecks, { isRelease: rel });
  if (!checks.ok) return deny('refused', 'TRAIN_REQUIRED_CHECK_MISSING', `required_head_checks_failed:${checks.missingOrFailed.join(',')}`);
  return { admitted: true, mode: 'speculative' };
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
  if (proof.prHeadSha !== live.prHeadSha) fail('TRAIN_BINDING_MISMATCH', `pr_head_sha_mismatch:${proof.prHeadSha}!=${live.prHeadSha}`);
  if (!live.reviewApproved || (live.openReviewFindingsCount ?? 0) > 0) {
    fail('TRAIN_BINDING_MISMATCH', (live.openReviewFindingsCount ?? 0) > 0 ? `open_review_findings:${live.openReviewFindingsCount}` : 'review_not_approved');
  }
  if (proof.mergeMethod !== live.mergeMethod) fail('TRAIN_BINDING_MISMATCH', `merge_method_mismatch:${proof.mergeMethod}!=${live.mergeMethod}`);
  if (proof.expectedLandedTreeSha !== live.expectedLandedTreeSha) fail('TRAIN_BINDING_MISMATCH', `expected_landed_tree_mismatch:${proof.expectedLandedTreeSha}!=${live.expectedLandedTreeSha}`);
  if (proof.workflowEnvDigest !== live.workflowEnvDigest) fail('TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${proof.workflowEnvDigest}!=${live.workflowEnvDigest}`);
  if (live.paginationComplete === false) fail('TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete');
  if ((live.joblessFailedWorkflowRuns ?? 0) > 0) fail('TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`);

  const effectiveTierB = live.isRelease ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks) : policy.tierBRequiredChecks;
  const headChecks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: live.isRelease });
  if (!headChecks.ok) {
    fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_invalid:${headChecks.missingOrFailed.join(',')}`);
  } else {
    const liveDigest = computeRequiredChecksDigest(policy.requiredChecks, policy.requiredIntegrationId, live.requiredChecks, effectiveTierB, live.tierBChecks);
    if (proof.requiredChecksDigest !== liveDigest) fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_digest_mismatch:${proof.requiredChecksDigest}!=${liveDigest}`);
  }
  if (live.speculativeOutcome === 'unknown') fail('TRAIN_SPEC_OUTCOME_UNKNOWN', 'speculative_outcome_unknown_fail_closed');
  else if (live.speculativeOutcome !== 'pass') fail('TRAIN_BINDING_MISMATCH', `speculative_outcome_not_pass:${live.speculativeOutcome ?? 'none'}`);
  return { ok: reasons.length === 0, code, reasons };
}
