/**
 * Paginated check-run collection, closed-event check_suite.id join filtering,
 * fail-closed Tier-A + Tier-B verification, admission security gate, and
 * 6-tuple cryptographic binding verification.
 */
import { computeRequiredChecksDigest } from './crypto';
import {
  RELEASE_BRANCH_RE,
  type AdmissionResult,
  type AncestorBinding,
  type BindingVerificationResult,
  type CheckStatusRecord,
  type MergeMethod,
  type PaginatedCheckRunPage,
  type PullRequestCandidate,
  type RepoPolicy,
  type SixTupleBindingProof,
  type SpeculativeOutcome,
  type TrainErrorCode,
  type TrainState,
  type WorkflowRunMetadata,
} from './types';

/**
 * Paginates multi-page GitHub check-runs responses and filters post-merge
 * 'closed'-event triggers via direct triggerEvent, check_suite.id join, or
 * post-merge startedAtMs. Retains the latest pre-merge attempt per context.
 */
export function collectPaginatedCheckRuns(
  pages: readonly PaginatedCheckRunPage[],
  options: {
    readonly mergedAtMs?: number;
    readonly workflowRunsBySuiteId?: ReadonlyMap<number, WorkflowRunMetadata>;
  } = {},
): {
  readonly checks: readonly CheckStatusRecord[];
  readonly totalRawRuns: number;
  readonly pagesProcessed: number;
  readonly filteredPostMergeClosedRuns: number;
  readonly joblessFailedWorkflowRuns: number;
  readonly paginationComplete: boolean;
} {
  let totalRawRuns = 0;
  let filteredPostMergeClosedRuns = 0;
  let joblessFailedWorkflowRuns = 0;
  let declaredTotal = 0;
  const latestByName = new Map<string, CheckStatusRecord>();

  if (options.workflowRunsBySuiteId) {
    for (const wf of options.workflowRunsBySuiteId.values()) {
      if (wf.event !== 'closed' && wf.conclusion === 'failure' && (wf.jobsCount ?? 1) === 0) {
        joblessFailedWorkflowRuns += 1;
      }
    }
  }

  for (const p of pages) {
    declaredTotal = Math.max(declaredTotal, p.totalCount);
    for (const run of p.checkRuns) {
      totalRawRuns += 1;
      const joinedSuite =
        run.checkSuiteId !== undefined
          ? options.workflowRunsBySuiteId?.get(run.checkSuiteId)
          : undefined;
      const isPostMergeClosed =
        run.triggerEvent === 'closed' ||
        joinedSuite?.event === 'closed' ||
        (options.mergedAtMs !== undefined &&
          run.startedAtMs !== undefined &&
          run.startedAtMs > options.mergedAtMs);
      if (isPostMergeClosed) {
        filteredPostMergeClosedRuns += 1;
        continue;
      }
      const prev = latestByName.get(run.name);
      if (
        !prev ||
        (run.completedAtMs ?? run.checkRunId ?? 0) >=
          (prev.completedAtMs ?? prev.checkRunId ?? 0)
      ) {
        latestByName.set(run.name, run);
      }
    }
  }

  return {
    checks: [...latestByName.values()],
    totalRawRuns,
    pagesProcessed: pages.length,
    filteredPostMergeClosedRuns,
    joblessFailedWorkflowRuns,
    paginationComplete: totalRawRuns >= declaredTotal,
  };
}

/** Resolves effective merge method from policy history and merge_commit_paths. */
export function resolveMergeMethod(
  pr: Pick<PullRequestCandidate, 'touchedFiles'>,
  policy: RepoPolicy,
): MergeMethod {
  if (policy.history === 'merge-only') return 'merge';
  if (
    policy.mergeCommitPaths.some((prefix) =>
      pr.touchedFiles.some((f) => f === prefix || f.startsWith(prefix)),
    )
  ) {
    return 'merge';
  }
  return 'squash';
}

/** Read-only structural release PR detector (never runs repo commands). */
export function isReleasePr(
  pr: Pick<PullRequestCandidate, 'isRelease' | 'headRefName' | 'touchedFiles'>,
  policy: RepoPolicy,
): boolean {
  if (pr.isRelease) return true;
  if (RELEASE_BRANCH_RE.test(pr.headRefName)) return true;
  return (
    pr.touchedFiles.includes('VERSION') &&
    pr.touchedFiles.includes('CHANGELOG.md') &&
    policy.stampFiles.includes('VERSION')
  );
}

/** Validates Tier-A ruleset checks and fail-closed Tier-B full-CI checks. */
export function validateRequiredHeadChecks(
  policy: RepoPolicy,
  observedChecks: readonly CheckStatusRecord[],
  observedTierBChecks?: readonly CheckStatusRecord[],
  options: { readonly isRelease?: boolean } = {},
): { ok: boolean; missingOrFailed: readonly string[] } {
  const byName = new Map<string, CheckStatusRecord>();
  for (const c of observedChecks) {
    if (c.triggerEvent === 'closed') continue;
    byName.set(c.name, c);
  }
  const bad: string[] = [];
  for (const req of policy.requiredChecks) {
    const rec = byName.get(req);
    if (!rec) bad.push(`${req}:missing`);
    else if (rec.integrationId !== policy.requiredIntegrationId) {
      bad.push(`${req}:wrong_integration(${rec.integrationId}!=${policy.requiredIntegrationId})`);
    } else if (rec.conclusion !== 'success') {
      bad.push(`${req}:${rec.conclusion}`);
    }
  }
  const requiredTierB = options.isRelease
    ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks)
    : policy.tierBRequiredChecks;
  if (requiredTierB.length > 0) {
    if (observedTierBChecks === undefined) {
      for (const req of requiredTierB) bad.push(`tierB:${req}:missing_observed_checks`);
    } else {
      const tierBMap = new Map<string, CheckStatusRecord>();
      for (const c of observedTierBChecks) {
        if (c.triggerEvent === 'closed') continue;
        tierBMap.set(c.name, c);
      }
      for (const req of requiredTierB) {
        const rec = tierBMap.get(req);
        if (!rec) bad.push(`tierB:${req}:missing`);
        else if (rec.integrationId !== policy.requiredIntegrationId) {
          bad.push(`tierB:${req}:wrong_integration(${rec.integrationId})`);
        } else if (rec.conclusion !== 'success') {
          bad.push(`tierB:${req}:${rec.conclusion}`);
        }
      }
    }
  }
  return { ok: bad.length === 0, missingOrFailed: bad };
}

/** Detects concurrent overlap on .gitattributes -merge or binary paths. */
export function hasNoMergeOrBinaryOverlap(
  prFiles: readonly string[],
  activePrefixFiles: readonly string[],
  policy: RepoPolicy,
): string | null {
  const activeSet = new Set(activePrefixFiles);
  for (const f of prFiles) {
    if (!activeSet.has(f)) continue;
    if (policy.noMergePaths.includes(f)) return f;
    if (policy.binaryPrefixes.some((p) => f.startsWith(p))) return f;
  }
  return null;
}

/** Fail-closed admission security gate evaluated before speculative execution. */
export function evaluateAdmission(
  pr: PullRequestCandidate,
  state: TrainState,
  activePrefixFiles: readonly string[],
): AdmissionResult {
  const policy = state.policy;
  if (pr.isCrossRepository) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason: 'fork_pr_blocked: cross-repository PR cannot enter speculative train' };
  }
  if (pr.baseRefName !== policy.targetBranch) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason: `retargeted_base_blocked: base ${pr.baseRefName} != ${policy.targetBranch}` };
  }
  if (pr.isDraft) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason: 'draft_pr_not_eligible' };
  }
  if (!pr.hasPinAcceptance || !pr.hasLandPlan || !pr.reviewApproved || (pr.openReviewFindingsCount ?? 0) > 0) {
    return {
      admitted: false,
      mode: 'refused',
      code: 'TRAIN_ADMISSION_REFUSED',
      reason: (pr.openReviewFindingsCount ?? 0) > 0
        ? `open_review_findings_nonzero:${pr.openReviewFindingsCount}`
        : 'missing_pin_plan_or_review_acceptance',
    };
  }
  const banned = state.evictionBans.find(
    (b) => b.pr === pr.pr && b.headSha === pr.headSha && b.baseSha === state.currentBaseSha,
  );
  if (banned) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED', reason: `eviction_cooldown_ban:${banned.reason}` };
  }
  const rel = isReleasePr(pr, policy);
  if (!rel) {
    const preStamped = pr.touchedFiles.find((f) => policy.stampFiles.includes(f));
    if (preStamped) {
      return { admitted: false, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: `pre_stamped_non_release_file:${preStamped}` };
    }
  }
  const controlFile = pr.touchedFiles.find(
    (f) =>
      f === '.gitattributes' ||
      f.endsWith('/.gitattributes') ||
      policy.protectedControlPrefixes.some((p) => f === p || f.startsWith(p)),
  );
  if (controlFile) {
    return { admitted: false, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: `protected_control_file_serial:${controlFile}` };
  }
  if (pr.dependencyDriftWithPrefix) {
    return { admitted: false, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: 'dependency_lockfile_drift_serial' };
  }
  const overlapTargets = [...activePrefixFiles, ...(pr.baseModifiedSinceMergeBaseFiles ?? [])];
  const noMergeOverlap = hasNoMergeOrBinaryOverlap(pr.touchedFiles, overlapTargets, policy);
  if (noMergeOverlap) {
    return { admitted: false, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED', reason: `gitattributes_nomerge_overlap:${noMergeOverlap}` };
  }
  if (pr.paginationComplete === false) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_IDENTITY_UNCERTAIN', reason: 'check_runs_pagination_incomplete:fail_closed' };
  }
  if ((pr.joblessFailedWorkflowRuns ?? 0) > 0) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_REQUIRED_CHECK_MISSING', reason: `jobless_failed_workflow_runs_nonzero:${pr.joblessFailedWorkflowRuns}` };
  }
  const checks = validateRequiredHeadChecks(policy, pr.requiredChecks, pr.tierBChecks, { isRelease: rel });
  if (!checks.ok) {
    return { admitted: false, mode: 'refused', code: 'TRAIN_REQUIRED_CHECK_MISSING', reason: `required_head_checks_failed:${checks.missingOrFailed.join(',')}` };
  }
  return { admitted: true, mode: 'speculative' };
}

/** Exact 6-tuple cryptographic binding verifier (hard pre-merge gate). */
export function verifySixTupleBinding(
  proof: SixTupleBindingProof,
  live: {
    readonly baseSha: string;
    readonly orderedAncestors: readonly AncestorBinding[];
    readonly prHeadSha: string;
    readonly expectedLandedTreeSha: string;
    readonly mergeMethod: MergeMethod;
    readonly workflowEnvDigest: string;
    readonly requiredChecks: readonly CheckStatusRecord[];
    readonly tierBChecks?: readonly CheckStatusRecord[];
    readonly isRelease?: boolean;
    readonly paginationComplete?: boolean;
    readonly joblessFailedWorkflowRuns?: number;
    readonly openReviewFindingsCount?: number;
    readonly speculativeOutcome?: SpeculativeOutcome;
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
      const a = proof.orderedAncestors[i];
      const b = live.orderedAncestors[i];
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
  if (proof.expectedLandedTreeSha !== live.expectedLandedTreeSha) {
    fail('TRAIN_BINDING_MISMATCH', `expected_landed_tree_mismatch:${proof.expectedLandedTreeSha}!=${live.expectedLandedTreeSha}`);
  }
  if (proof.workflowEnvDigest !== live.workflowEnvDigest) {
    fail('TRAIN_BINDING_MISMATCH', `workflow_env_digest_mismatch:${proof.workflowEnvDigest}!=${live.workflowEnvDigest}`);
  }
  if (live.paginationComplete === false) fail('TRAIN_IDENTITY_UNCERTAIN', 'check_runs_pagination_incomplete');
  if ((live.joblessFailedWorkflowRuns ?? 0) > 0) {
    fail('TRAIN_REQUIRED_CHECK_MISSING', `jobless_failed_workflow_runs:${live.joblessFailedWorkflowRuns}`);
  }
  const effectiveTierB = live.isRelease
    ? (policy.releaseTierBRequiredChecks ?? policy.tierBRequiredChecks)
    : policy.tierBRequiredChecks;
  const headChecks = validateRequiredHeadChecks(policy, live.requiredChecks, live.tierBChecks, { isRelease: live.isRelease });
  if (!headChecks.ok) {
    fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_invalid:${headChecks.missingOrFailed.join(',')}`);
  } else {
    const liveDigest = computeRequiredChecksDigest(
      policy.requiredChecks,
      policy.requiredIntegrationId,
      live.requiredChecks,
      effectiveTierB,
      live.tierBChecks,
    );
    if (proof.requiredChecksDigest !== liveDigest) {
      fail('TRAIN_REQUIRED_CHECK_MISSING', `required_checks_digest_mismatch:${proof.requiredChecksDigest}!=${liveDigest}`);
    }
  }
  if (live.speculativeOutcome === 'unknown') fail('TRAIN_SPEC_OUTCOME_UNKNOWN', 'speculative_outcome_unknown_fail_closed');
  else if (live.speculativeOutcome !== 'pass') {
    fail('TRAIN_BINDING_MISMATCH', `speculative_outcome_not_pass:${live.speculativeOutcome ?? 'none'}`);
  }

  return { ok: reasons.length === 0, code, reasons };
}
