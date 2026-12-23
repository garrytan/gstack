import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { isValidMergeCommitPaths, isValidMergeCommitPathspec, landPolicyErrors } from '../lib/land-merged-checks';
import { landMethod } from '../lib/squash-message';
import {
  checkTrainStateSafetyLatches,
  collectPaginatedCheckRuns,
  evaluateAdmission,
  isCanonicalRepoPath,
  isEligibleForTrainSlot,
  isFreezeRecordActive,
  isReleasePr,
  isTrainFrozen,
  matchGitGlobPathspec,
  matchMergeCommitPath,
  resolveMergeMethod,
  validateFreezeRecord,
  validateLiveCandidateAdmission,
  validateRequiredHeadChecks,
  verifySixTupleBinding,
} from '../lib/merge-train/checks';
import {
  compareCheckRunRecency,
  computeExpectedLandedTreeSha,
  computeRepoIdentityKey,
  computeSha256Hex,
  computeRequiredChecksDigest,
  deterministicGitSha,
  isNewerCheckRun,
  normalizeRepoRemoteUrl,
  selectLatestCheckRunsByName,
  verifyRerootTree,
} from '../lib/merge-train/crypto';
import { normalizeRemoteUrl } from '../crew/lib/ship-queue-train-record';
import {
  SHADOW_ACTUAL_OUTCOMES,
  SHADOW_AUTHORITY_MODES,
  SHADOW_CAS_RESULTS,
  SHADOW_CHECK_CONCLUSIONS,
  SHADOW_CHECK_STATUSES,
  SHADOW_EPISTEMIC_CLASSES,
  SHADOW_EVENT_TYPES,
  SHADOW_INVALIDATION_REASONS,
  SHADOW_MISMATCH_CLASSES,
  SHADOW_PREDICTED_OUTCOMES,
  SHADOW_RUN_MODES,
  SHADOW_SLOT_STATES,
  SHADOW_SPEC_EVIDENCE,
  SHADOW_SPEC_OUTCOMES,
  SHADOW_TIMING_SOURCES,
} from '../lib/merge-train/event-types';
import {
  authorizeWriterAtTimestamp,
  buildLiveShadowEventReceipt,
  computeRollingMetrics,
  evaluateCostAndFactorialAttribution,
  evaluateDepthController,
  validateLiveShadowEventReceipt,
  validateWriterLineage,
} from '../lib/merge-train/metrics';
import {
  COST_RATIO_CEILING,
  DEFAULT_RELEASE_TIER_B_CHECKS,
  DEFAULT_REPO_POLICY,
  DEFAULT_RULESET_24519255_CHECKS,
  DEFAULT_RULESET_INTEGRATION_ID,
  DEFAULT_TIER_B_CHECKS,
  defaultTrainConfig,
  resolveKillSwitchMode,
  validateShadowDepthCap,
  type CheckStatusRecord,
  type PullRequestCandidate,
  type RepoPolicy,
  type TrainConfig,
  type TrainErrorCode,
  type TrainState,
  type WriterLineage,
} from '../lib/merge-train/types';

const BASE_SHA = deterministicGitSha('base-0');
const BASE_TREE = deterministicGitSha('tree-0');
const WF_DIGEST = 'a'.repeat(64);
const ALT_WF_DIGEST = 'b'.repeat(64);
const ID = DEFAULT_RULESET_INTEGRATION_ID;

function makeChecks(
  names: readonly string[],
  headSha: string,
  conclusion: CheckStatusRecord['conclusion'] = 'success',
): readonly CheckStatusRecord[] {
  return names.map((name, idx) => ({
    name, conclusion, integrationId: ID, headSha, checkRunId: 5000 + idx, triggerEvent: 'pull_request',
  }));
}

function makeCandidate(overrides: Partial<PullRequestCandidate> & { readonly pr: number }): PullRequestCandidate {
  const headSha = overrides.headSha ?? deterministicGitSha(`head-${overrides.pr}`);
  const isRelease = overrides.isRelease ?? false;
  const tierBNames = isRelease && overrides.releaseAuthorityVerified ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  return {
    headSha,
    headRefName: isRelease ? `release/v1.0.${overrides.pr}` : `feat/pr-${overrides.pr}`,
    baseRefName: DEFAULT_REPO_POLICY.targetBranch,
    isCrossRepository: false,
    isDraft: false,
    isRelease,
    priority: 'normal',
    touchedFiles: isRelease ? ['VERSION', 'CHANGELOG.md'] : [`src/mod-${overrides.pr}.ts`],
    hasPinAcceptance: true,
    hasLandPlan: true,
    reviewApproved: true,
    openReviewFindingsCount: 0,
    workflowEnvDigest: WF_DIGEST,
    requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS, headSha),
    tierBChecks: makeChecks(tierBNames, headSha),
    paginationComplete: true,
    joblessFailedWorkflowRuns: 0,
    enqueuedAtMs: 1_700_000_000_000 + overrides.pr * 1000,
    ...overrides,
  };
}

function makeState(config?: Partial<TrainConfig>, policy?: Partial<RepoPolicy>): TrainState {
  const mergedPolicy: RepoPolicy = { ...DEFAULT_REPO_POLICY, ...policy };
  const mergedConfig = defaultTrainConfig(config);
  return {
    repo: mergedPolicy.repo,
    targetBranch: mergedPolicy.targetBranch,
    currentBaseSha: BASE_SHA,
    currentBaseTreeSha: BASE_TREE,
    currentWorkflowEnvDigest: WF_DIGEST,
    config: mergedConfig,
    policy: mergedPolicy,
    effectiveDepth: mergedConfig.configuredMaxDepth,
    activeSlots: [],
    waitingQueue: [],
    heldDependencies: [],
    serialFallbackQueue: [],
    evictionBans: [],
    activeReleaseBarrierPr: null,
    releaseSnapshots: [],
    writerLock: { held: false, ownerLaneId: null, phase: 'between', pendingOp: null, expiresAt: null },
    freezeRecord: null,
    identityUncertain: false,
    halted: false,
    fallbackMode: 'train',
    rollbackTriggersFired: [],
    processedEventIds: [],
    emittedWakeIds: [],
    dependencyWakes: [],
    cancellations: [],
    rollingWindow: [],
    consecutiveChurnInvalidations: 0,
    consecutiveCleanLandings: 0,
    sustainedComputeBreachSlots: 0,
    lifetimeLandedCount: 0,
    lifetimeLandedCiMinutes: 0,
    lifetimeWastedSpecCiMinutes: 0,
    unknownOutcomesCount: 0,
    landedTreeMismatchCount: 0,
    unsafeDivergenceCount: 0,
    landedPrs: [],
    seq: 0,
    auditLog: [],
  };
}

function makeLineage(): WriterLineage {
  return {
    schema_version: '1.0.0',
    lineage_type: 'SINGLE_WRITER_LINEAGE',
    repository: 'garrytan/gbrain',
    ruleset_id: 24519255,
    epochs: [
      {
        lane_number: 1,
        thread: 'LANE-101',
        issue: 'ISS-201',
        status: 'retired',
        active_from_utc: '2026-12-01T00:00:00Z',
        retired_at_utc: '2026-12-15T09:00:00Z',
        successor_thread: 'LANE-102',
        successor_issue: 'ISS-202',
      },
      {
        lane_number: 2,
        thread: 'LANE-102',
        issue: 'ISS-202',
        status: 'active',
        active_from_utc: '2026-12-15T09:00:00Z',
        retired_at_utc: null,
        predecessor_thread: 'LANE-101',
        predecessor_issue: 'ISS-201',
        handoff_receipt_file: 'merge-lane-1-to-2.json',
        handoff_receipt_sha256_prefix: 'a9c4e7f2b1083d56',
      },
    ],
  };
}

describe('kill-switch, shadow depth cap, tree binding, and git glob merge-method parity', () => {
  test('kill-switch orthogonal truth table fails closed on unset or non-1 env vars', () => {
    expect(resolveKillSwitchMode({ shadowOnlyFlag: true })).toBe('shadow_disabled');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: 'true', shadowOnlyFlag: true })).toBe('shadow_disabled');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', shadowOnlyFlag: true })).toBe('shadow_only');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '0', shadowOnlyFlag: false })).toBe('serial_fallback');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '0', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: false })).toBe('serial_fallback');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: false })).toBe('live_merge_requested');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: true })).toBe('shadow_only');
  });

  test('validateShadowDepthCap allows depth 1 and 2 and refuses depth 3 or non-integers fail-closed', () => {
    expect(validateShadowDepthCap(1)).toEqual({ ok: true, depth: 1 });
    expect(validateShadowDepthCap(2)).toEqual({ ok: true, depth: 2 });
    const d3 = validateShadowDepthCap(3);
    expect(d3.ok).toBe(false);
    if (!d3.ok) expect(d3.code).toBe('TRAIN_SHADOW_DEPTH_EXCEEDED');
    expect(validateShadowDepthCap(0).ok).toBe(false);
    expect(validateShadowDepthCap(1.5).ok).toBe(false);
    expect(validateShadowDepthCap(Number.NaN).ok).toBe(false);
  });

  test('matchGitGlobPathspec and resolveMergeMethod enforce git :(glob) semantics and reject trailing-slash wildcards', () => {
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts')).toBe(true);
    expect(matchGitGlobPathspec('receipts/sub/pin.json', 'receipts/')).toBe(true);
    expect(matchGitGlobPathspec('receipts-2/pin.json', 'receipts')).toBe(false);
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts/*.json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/sub/pin.json', 'receipts/*.json')).toBe(false);
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts/**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/a/b/pin.json', 'receipts/**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('pin.json', '**/pin.json')).toBe(true);
    expect(matchGitGlobPathspec('x/y/pin.json', '**/pin.json')).toBe(true);
    expect(matchGitGlobPathspec('docs/a.md', ':(glob)docs/**')).toBe(false);
    expect(matchGitGlobPathspec('docs', 'docs/**')).toBe(false);
    expect(matchGitGlobPathspec('a1.ts', 'a[0-9].ts')).toBe(true);
    expect(matchGitGlobPathspec('ax.ts', 'a[!0-9].ts')).toBe(true);
    expect(matchGitGlobPathspec('a1.ts', 'a[!0-9].ts')).toBe(false);
    expect(matchGitGlobPathspec('../receipts/pin.json', 'receipts/**')).toBe(false);
    expect(matchGitGlobPathspec('eval-runs/a.json', 'eval-*/')).toBe(false);
    expect(matchGitGlobPathspec('a/b/c', 'a/b/**/')).toBe(false);
    expect(matchGitGlobPathspec('eval-runs/a.json', 'eval-*/*')).toBe(true);

    const policy: RepoPolicy = { ...DEFAULT_REPO_POLICY, history: 'no-rewrite', mergeCommitPaths: ['receipts/**/*.json', 'releases/'] };
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, policy)).toBe('squash');
    expect(resolveMergeMethod({ touchedFiles: ['receipts/v1/pin.json'] }, policy)).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['releases/note.md'] }, policy)).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...policy, history: 'merge-only' })).toBe('merge');
    expect(matchMergeCommitPath(['src/a.ts', 'receipts/a.json'], ['receipts/*.json'])).toBe('receipts/a.json');

    const headA = deterministicGitSha('pr-a');
    const tA = computeExpectedLandedTreeSha(BASE_TREE, [], headA, 'squash');
    expect(verifyRerootTree(BASE_TREE, headA, 'squash', tA)).toBe(true);
    expect(verifyRerootTree(BASE_TREE, headA, 'squash', tA, deterministicGitSha('mismatch'))).toBe(false);
    expect(computeRepoIdentityKey('garrytan/gstack')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('check-run transitivity, head-SHA binding, release hardening, admission, and shared FreezeRecord', () => {
  test('isNewerCheckRun is strictly transitive even when an intermediate run omits checkRunId (older pass never masks newer fail)', () => {
    const head = deterministicGitSha('h-trans');
    const newerPending: CheckStatusRecord = { name: 'CI', conclusion: 'pending', integrationId: ID, headSha: head, checkRunId: 200 };
    const midNoId: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, startedAtMs: 500 };
    const olderPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 100, startedAtMs: 1000, completedAtMs: 5000 };

    // All 6 permutations must NEVER let olderPass (id=100, success) beat newerPending (id=200, pending)
    const perms = [
      [newerPending, midNoId, olderPass],
      [newerPending, olderPass, midNoId],
      [midNoId, newerPending, olderPass],
      [midNoId, olderPass, newerPending],
      [olderPass, newerPending, midNoId],
      [olderPass, midNoId, newerPending],
    ];
    for (const seq of perms) {
      let best = seq[0];
      for (let i = 1; i < seq.length; i++) if (isNewerCheckRun(best, seq[i])) best = seq[i];
      expect(best.conclusion).not.toBe('success');
      expect(best.checkRunId).toBe(200);
      const selected = selectLatestCheckRunsByName(seq, head).get('CI')!;
      expect(selected.conclusion).not.toBe('success');
    }

    // Clock-skew intermediate omit-id attack: A(id=200, start=1000, fail), B(no-id, start=1500, success), C(id=100, start=2000, success)
    const a: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 200, startedAtMs: 1000 };
    const b: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, startedAtMs: 1500 };
    const c: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 100, startedAtMs: 2000 };
    for (const seq of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(selectLatestCheckRunsByName(seq, head).get('CI')!.conclusion).toBe('failure');
    }

    // Incomparable timestamps without checkRunId fail closed (non-green wins over green)
    const compFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, completedAtMs: 5000 };
    const startPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, startedAtMs: 4000 };
    expect(isNewerCheckRun(compFail, startPass)).toBe(false);
    expect(isNewerCheckRun(startPass, compFail)).toBe(true);

    // Mixed provenance: older ID-bearing pass + newer anonymous failure must fail closed in both orders
    const oldIdPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 10, startedAtMs: 1000, completedAtMs: 1500 };
    const newAnonFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, startedAtMs: 5000, completedAtMs: 5500 };
    expect(selectLatestCheckRunsByName([oldIdPass, newAnonFail], head).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([newAnonFail, oldIdPass], head).get('CI')!.conclusion).toBe('failure');

    // Exhaustive strict-weak-order property test (irreflexive, asymmetric, strictly transitive) over diverse shapes
    const samples: CheckStatusRecord[] = [
      { name: 'CI', conclusion: 'success', integrationId: ID },
      { name: 'CI', conclusion: 'failure', integrationId: ID },
      { name: 'CI', conclusion: 'success', integrationId: ID, completedAtMs: 3000 },
      { name: 'CI', conclusion: 'failure', integrationId: ID, completedAtMs: 4000 },
      { name: 'CI', conclusion: 'success', integrationId: ID, startedAtMs: 1000, completedAtMs: 5000 },
      { name: 'CI', conclusion: 'pending', integrationId: ID, startedAtMs: 2000 },
      { name: 'CI', conclusion: 'failure', integrationId: ID, startedAtMs: 2000, completedAtMs: 3000 },
      { name: 'CI', conclusion: 'success', integrationId: ID, checkRunId: 10, startedAtMs: 2000, completedAtMs: 9000 },
      { name: 'CI', conclusion: 'pending', integrationId: ID, checkRunId: 11 },
      { name: 'CI', conclusion: 'failure', integrationId: ID, checkRunId: 12, startedAtMs: 500 },
    ];
    for (const x of samples) {
      expect(isNewerCheckRun(x, x)).toBe(false);
      expect(compareCheckRunRecency(x, x)).toBe(0);
      for (const y of samples) {
        if (isNewerCheckRun(x, y)) expect(isNewerCheckRun(y, x)).toBe(false);
        for (const z of samples) {
          if (isNewerCheckRun(x, y) && isNewerCheckRun(y, z)) expect(isNewerCheckRun(x, z)).toBe(true);
        }
      }
    }
  });

  test('isReleasePr blocks bare isRelease, author branches, and */plugin.json or */README.md from skipping Tier-B checks', () => {
    expect(isCanonicalRepoPath('VERSION')).toBe(true);
    expect(isCanonicalRepoPath('../VERSION')).toBe(false);
    expect(isCanonicalRepoPath('/VERSION')).toBe(false);
    expect(isCanonicalRepoPath('a\\b')).toBe(false);

    // Author-controlled branch or bare isRelease: true without releaseAuthorityVerified MUST fail
    expect(isReleasePr({ isRelease: false, headRefName: 'release/v9.9.9', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: false, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);

    // Non-release paths (*/plugin.json, */openclaw.plugin.json, */README.md, changelog.d/README.md) NEVER qualify
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['packages/ext/plugin.json'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'packages/ext/plugin.json'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'docs/README.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'changelog.d/README.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['package.json'] }, DEFAULT_REPO_POLICY)).toBe(false);

    // Legitimate verified release PR with VERSION + CHANGELOG.md + stamp/fragment files passes
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'package.json', 'changelog.d/feat-x.md'] }, DEFAULT_REPO_POLICY)).toBe(true);

    // Proof that a PR touching */plugin.json with bare isRelease: true cannot skip Tier-B full-suite/e2e-full-suite in evaluateAdmission
    const state = makeState();
    const head = deterministicGitSha('spoof-rel');
    const spoofed = makeCandidate({
      pr: 99,
      headSha: head,
      headRefName: 'release/v9.9.9',
      isRelease: true,
      touchedFiles: ['packages/ext/plugin.json'],
      tierBChecks: makeChecks(DEFAULT_RELEASE_TIER_B_CHECKS, head),
    });
    const res = evaluateAdmission(spoofed, state, []);
    expect(res.admitted).toBe(false);
    expect(res.code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(res.reason).toContain('tierB:full-suite:missing');
  });

  test('evaluateAdmission and validateLiveCandidateAdmission reject empty touchedFiles, workflowEnvDigest drift, wrong check headSha, and dependencyDriftWithPrefix', () => {
    const state = makeState();

    // R2-#4: empty touchedFiles: [] fails closed in both admission gates
    const emptyFiles = makeCandidate({ pr: 1, touchedFiles: [] });
    const admEmpty = evaluateAdmission(emptyFiles, state, []);
    expect(admEmpty.admitted).toBe(false);
    expect(admEmpty.mode).toBe('refused');
    expect(admEmpty.reason).toBe('empty_touched_files_fail_closed');
    expect(validateLiveCandidateAdmission(1, emptyFiles, state, false)).toBe('live_candidate_empty_touched_files');

    // R2-#8: workflowEnvDigest validated fail-closed (malformed or drifted)
    const driftedWf = makeCandidate({ pr: 2, workflowEnvDigest: ALT_WF_DIGEST });
    expect(evaluateAdmission(driftedWf, state, []).code).toBe('TRAIN_BINDING_MISMATCH');
    expect(validateLiveCandidateAdmission(2, driftedWf, state, false)).toContain('workflow_env_digest_mismatch');
    const badWf = makeCandidate({ pr: 3, workflowEnvDigest: 'not-a-sha256' });
    expect(evaluateAdmission(badWf, state, []).code).toBe('TRAIN_BINDING_MISMATCH');
    expect(validateLiveCandidateAdmission(3, badWf, state, false)).toBe('live_candidate_workflow_env_digest_invalid');

    // Opus #3: CheckStatusRecord.headSha bound to candidate head SHA
    const staleHead = deterministicGitSha('stale-head-old');
    const currHead = deterministicGitSha('curr-head-new');
    const wrongHeadChecks = makeCandidate({
      pr: 4,
      headSha: currHead,
      requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS, staleHead),
      tierBChecks: makeChecks(DEFAULT_TIER_B_CHECKS, currHead),
    });
    const admWrongHead = evaluateAdmission(wrongHeadChecks, state, []);
    expect(admWrongHead.admitted).toBe(false);
    expect(admWrongHead.code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(admWrongHead.reason).toContain(':head_sha_mismatch');
    expect(validateLiveCandidateAdmission(4, wrongHeadChecks, state, false)).toContain(':head_sha_mismatch');

    // Unbound check run omitting headSha must also fail closed when expectedHeadSha is enforced
    const unbound = validateRequiredHeadChecks(
      DEFAULT_REPO_POLICY,
      DEFAULT_RULESET_24519255_CHECKS.map((name) => ({ name, conclusion: 'success', integrationId: ID })),
      makeChecks(DEFAULT_TIER_B_CHECKS, currHead),
      { expectedHeadSha: currHead },
    );
    expect(unbound.ok).toBe(false);
    expect(unbound.missingOrFailed[0]).toContain(':head_sha_mismatch');

    // Adversarial #8: dependencyDriftWithPrefix enforced in BOTH admission and live CAS validation
    const depDrift = makeCandidate({ pr: 5, dependencyDriftWithPrefix: true });
    expect(evaluateAdmission(depDrift, state, []).mode).toBe('serial_fallback');
    expect(validateLiveCandidateAdmission(5, depDrift, state, false)).toBe('live_candidate_dependency_lockfile_drift');

    // Clean valid candidate passes both gates
    const okCand = makeCandidate({ pr: 6 });
    expect(evaluateAdmission(okCand, state, [])).toEqual({ admitted: true, mode: 'speculative' });
    expect(validateLiveCandidateAdmission(6, okCand, state, false)).toBeNull();

    // Pagination + wrong-head + closed-event + jobless-failure filtering
    const wfBySuite = new Map([
      [50, { checkSuiteId: 50, event: 'pull_request' as const, conclusion: 'success' as const, jobsCount: 2 }],
      [99, { checkSuiteId: 99, event: 'closed' as const, conclusion: 'failure' as const, jobsCount: 1 }],
      [88, { checkSuiteId: 88, event: 'pull_request' as const, conclusion: 'startup_failure' as const, jobsCount: 0 }],
    ]);
    const collected = collectPaginatedCheckRuns(
      [{
        page: 1, perPage: 100, totalCount: 3,
        checkRuns: [
          { name: 'CI', conclusion: 'success', integrationId: ID, headSha: currHead, checkRunId: 1, checkSuiteId: 50 },
          { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: staleHead, checkRunId: 9, checkSuiteId: 50 },
          { name: 'ClosedJob', conclusion: 'failure', integrationId: ID, headSha: currHead, checkRunId: 3, checkSuiteId: 99 },
        ],
      }],
      { expectedHeadSha: currHead, workflowRunsBySuiteId: wfBySuite },
    );
    expect(collected.paginationComplete).toBe(true);
    expect(collected.filteredPostMergeClosedRuns).toBe(1);
    expect(collected.filteredWrongHeadRuns).toBe(1);
    expect(collected.joblessFailedWorkflowRuns).toBe(1);
    expect(collected.checks.map((c) => `${c.name}:${c.conclusion}`)).toEqual(['CI:success']);
  });

  test('verifySixTupleBinding enforces head-SHA check digests, workflow digest, and non-unknown speculative outcome', () => {
    const cand = makeCandidate({ pr: 10 });
    const tree = computeExpectedLandedTreeSha(BASE_TREE, [], cand.headSha, 'squash');
    const digest = computeRequiredChecksDigest(
      DEFAULT_REPO_POLICY.requiredChecks, ID, cand.requiredChecks, DEFAULT_REPO_POLICY.tierBRequiredChecks, cand.tierBChecks, cand.headSha,
    );
    const proof = {
      baseSha: BASE_SHA, orderedAncestors: [], prHeadSha: cand.headSha, expectedLandedTreeSha: tree,
      mergeMethod: 'squash' as const, workflowEnvDigest: WF_DIGEST, requiredChecksDigest: digest,
    };
    const live = {
      baseSha: BASE_SHA, orderedAncestors: [], prHeadSha: cand.headSha, expectedLandedTreeSha: tree,
      mergeMethod: 'squash' as const, workflowEnvDigest: WF_DIGEST,
      requiredChecks: cand.requiredChecks, tierBChecks: cand.tierBChecks,
      isRelease: false, paginationComplete: true, joblessFailedWorkflowRuns: 0,
      openReviewFindingsCount: 0, speculativeOutcome: 'pass' as const, reviewApproved: true,
    };
    expect(verifySixTupleBinding(proof, live, DEFAULT_REPO_POLICY).ok).toBe(true);
    expect(verifySixTupleBinding(proof, { ...live, speculativeOutcome: 'unknown' }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_SPEC_OUTCOME_UNKNOWN');
    expect(verifySixTupleBinding(proof, { ...live, requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS, deterministicGitSha('other')) }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(verifySixTupleBinding(proof, { ...live, workflowEnvDigest: ALT_WF_DIGEST }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_BINDING_MISMATCH');
  });

  test('shared FreezeRecord validation is wire-compatible with ship-queue & train-backstop notes and feeds evaluateDepthController', () => {
    const repoKey = computeRepoIdentityKey('garrytan/gstack');
    const clearedBackstop = {
      schema: 1, kind: 'freeze', repo_key: repoKey, train: 'backstop',
      merged: [], unmerged: [], main: { sha: BASE_SHA, tree: BASE_TREE },
      reason: 'backstop red on main', backstop: { nonce: 'gate.backstop-1', run: 901, state: 'completed/failure' },
      repair: { pr: '42', head: deterministicGitSha('fix'), train: null },
      created_at: '2026-12-15T10:00:00.000Z', cleared_at: '2026-12-15T11:00:00.000Z',
      cleared_by: 'repair #42; backstop 902 green', updated_at: '2026-12-15T11:00:00.000Z',
      red_cases: [], run_url: null, issue: null,
    };
    expect(validateFreezeRecord(clearedBackstop)).toMatchObject({ ok: true, active: false });
    expect(isFreezeRecordActive(clearedBackstop)).toBe(false);

    const clearedShipQueue = {
      schema: 1, kind: 'freeze', repo_key: repoKey, train: 'gate.train-abc123',
      merged: ['1'], unmerged: [{ pr: '2', head: deterministicGitSha('h2') }], unreadable: [],
      main: { sha: BASE_SHA, tree: BASE_TREE }, reason: 'tree mismatch',
      backstop: null, repair: null,
      created_at: '2026-12-15T10:00:00.000Z', cleared_at: '2026-12-15T11:00:00.000Z',
      cleared_by: 'repair train verified', updated_at: '2026-12-15T11:00:00.000Z',
    };
    expect(validateFreezeRecord(clearedShipQueue)).toMatchObject({ ok: true, active: false });
    expect(isFreezeRecordActive(clearedShipQueue)).toBe(false);

    const activeBackstop = { ...clearedBackstop, cleared_at: null, cleared_by: null };
    expect(validateFreezeRecord(activeBackstop)).toMatchObject({ ok: true, active: true });
    expect(isFreezeRecordActive(activeBackstop)).toBe(true);

    // Malformed records fail closed (treated as active freeze)
    const missingClearedAt = { schema: 1, kind: 'freeze', repo_key: repoKey, train: 'spec-train', main: { sha: BASE_SHA }, reason: 'x' };
    expect(validateFreezeRecord(missingClearedAt).ok).toBe(false);
    expect(isFreezeRecordActive(missingClearedAt)).toBe(true);
    expect(validateFreezeRecord({ ...clearedBackstop, cleared_by: '' }).ok).toBe(false);
    expect(validateFreezeRecord({ ...clearedBackstop, train: '' }).ok).toBe(false);

    // Depth controller forces depth 1 when an active shared freeze record exists
    const frozenState: TrainState = { ...makeState({ configuredMaxDepth: 3 }), effectiveDepth: 2, freezeRecord: activeBackstop as TrainState['freezeRecord'] };
    expect(isTrainFrozen(frozenState)).toBe(true);
    expect(evaluateDepthController(frozenState)).toMatchObject({ nextDepth: 1, reason: 'train_frozen' });
  });
});

describe('frozen Draft 2020-12 event literals, unpooled 2x2 factorial attribution, and 6-field live shadow receipt', () => {
  test('event-types exports exact frozen Draft 2020-12 schema literals with zero drifted union values', () => {
    expect(SHADOW_EVENT_TYPES).toContain('landed_tree_mismatch');
    expect(SHADOW_EVENT_TYPES).toContain('spec_run_started');
    expect(SHADOW_EVENT_TYPES).toContain('cas_merge_committed');
    expect(SHADOW_EVENT_TYPES).toContain('rollback_triggered');
    expect(SHADOW_EVENT_TYPES as readonly string[]).not.toContain('landed_tree_mismatch_frozen');
    expect(SHADOW_EVENT_TYPES as readonly string[]).not.toContain('auto_rollback_triggered');

    expect(SHADOW_SLOT_STATES).toContain('rolled_back');
    expect(SHADOW_SLOT_STATES).toContain('speculating');
    expect(SHADOW_SLOT_STATES).toContain('evicted_conflict');
    expect(SHADOW_SLOT_STATES as readonly string[]).not.toContain('frozen');

    expect(SHADOW_CAS_RESULTS).toEqual([
      'not_attempted', 'acquired', 'committed', 'conflict_stale_base',
      'conflict_stale_head', 'aborted_uncertain_authority', 'reconciled_after_restart',
    ]);
    expect(SHADOW_SPEC_OUTCOMES).toEqual(['pass', 'fail', 'conflict', 'cancelled', 'missing_checks', 'unknown']);
    expect(SHADOW_SPEC_EVIDENCE).toEqual([
      'observed_github_ci', 'exact_tree_match_observed', 'unobserved_counterfactual_unknown', 'injected_fault_test',
    ]);
    expect(SHADOW_EPISTEMIC_CLASSES).toEqual([
      'OBSERVED_HISTORICAL', 'SIMULATED_COUNTERFACTUAL', 'BOUNDED_LIVE_SHADOW', 'REVERSIBLE_CANARY',
    ]);
    expect(SHADOW_RUN_MODES).toEqual([
      'stage1_historical_replay', 'stage1_fault_injection', 'stage2_bounded_live_shadow', 'stage3_reversible_canary',
    ]);
    expect(SHADOW_AUTHORITY_MODES).toEqual(['read_only_replay', 'shadow_zero_merge_authority', 'single_writer_canary']);
    expect(SHADOW_ACTUAL_OUTCOMES).not.toContain('not_merged_in_window');
    expect(SHADOW_CHECK_STATUSES).toContain('missing');
    expect(SHADOW_CHECK_CONCLUSIONS).toContain('pending');
    expect(SHADOW_INVALIDATION_REASONS).toContain('landed_tree_mismatch');
    expect(SHADOW_TIMING_SOURCES).toEqual(SHADOW_EPISTEMIC_CLASSES);
    expect(SHADOW_PREDICTED_OUTCOMES).toContain('would_land_clean');
    expect(SHADOW_MISMATCH_CLASSES).toContain('unsafe_divergence');
  });

  test('evaluateCostAndFactorialAttribution never pools existing_flake and improved_flake cohorts', () => {
    // Failing-first regression: 1.06x breach in existing_flake MUST fail even when improved_flake is 0.95x
    const report = evaluateCostAndFactorialAttribution([
      { prNumber: 1, prSideRunnerMin: 1000, postMergePushRunnerMin: 1000, ciReuseHitOnMasterPush: false, flakeRegime: 'existing_flake', arm: 'serial', latencyMinutes: 20 },
      { prNumber: 2, prSideRunnerMin: 1120, postMergePushRunnerMin: 1000, ciReuseHitOnMasterPush: false, flakeRegime: 'existing_flake', arm: 'depth2', latencyMinutes: 15 },
      { prNumber: 3, prSideRunnerMin: 1000, postMergePushRunnerMin: 1000, ciReuseHitOnMasterPush: false, flakeRegime: 'improved_flake', arm: 'serial', latencyMinutes: 18 },
      { prNumber: 4, prSideRunnerMin: 1050, postMergePushRunnerMin: 850, ciReuseHitOnMasterPush: true, flakeRegime: 'improved_flake', arm: 'depth2', latencyMinutes: 12 },
    ]);
    expect(report.costRatioCeiling).toBe(COST_RATIO_CEILING);
    expect(report.pooled).toBe(false);
    expect(report.pooledAcrossRegimes).toBe(false);
    expect(report.stratified_by_flake_boundary).toBe(true);
    expect(report.attribute_ci_reuse_savings_to_speculative_throughput).toBe(false);
    expect(report.byFlakeRegime.existing_flake.withinEndToEndCeiling).toBe(false);
    expect(report.byFlakeRegime.improved_flake.withinEndToEndCeiling).toBe(true);
    expect(report.evaluatedStrataCount).toBe(2);
    expect(report.worstEndToEndCostRatio).toBe(1.06);
    expect(report.withinEndToEndCeiling).toBe(false);

    const existing = report.stratumComparisons.find((s) => s.flakeRegime === 'existing_flake')!;
    const improved = report.stratumComparisons.find((s) => s.flakeRegime === 'improved_flake')!;
    expect(existing.endToEndCostRatio).toBe(1.06);
    expect(existing.withinEndToEndCeiling).toBe(false);
    expect(improved.endToEndCostRatio).toBe(0.95);
    expect(improved.withinEndToEndCeiling).toBe(true);
    expect(improved.channelAttribution?.channelsReconcileExact).toBe(true);
    expect(improved.channelAttribution?.ciReuseRecoveryChannel.ciReuseSavingsPerPr).toBe(150);
    expect(improved.channelAttribution?.speculativePreMergeChannel.preMergeDeltaPerPr).toBe(50);
    expect(improved.channelAttribution?.netSavingsDrivenPrimarilyByCiReuse).toBe(true);

    // Single observed stratum <= 1.05x passes while empty stratum is labeled explicitly
    const singleCohort = evaluateCostAndFactorialAttribution([
      { prNumber: 10, prSideRunnerMin: 100, postMergePushRunnerMin: 50, ciReuseHitOnMasterPush: false, flakeRegime: 'existing_flake', arm: 'serial', latencyMinutes: 10 },
      { prNumber: 11, prSideRunnerMin: 104, postMergePushRunnerMin: 0, ciReuseHitOnMasterPush: true, flakeRegime: 'existing_flake', arm: 'depth2', latencyMinutes: 7 },
    ]);
    expect(singleCohort.withinPrSideCeiling).toBe(true);
    expect(singleCohort.withinEndToEndCeiling).toBe(true);
    expect(singleCohort.stratumComparisons.find((s) => s.flakeRegime === 'improved_flake')?.status).toBe('empty_zero_prospective_observations');

    // Cold-start safety cap in computeRollingMetrics
    const cfg = defaultTrainConfig({ sampleFloor: 3, coldStartWasteSafetyCapMin: 150 });
    const m = computeRollingMetrics([
      { seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 2 },
      { seq: 2, pr: 2, kind: 'invalidated_churn', mergedChecksMinutes: 160, speculativeDepth: 2 },
    ], cfg);
    expect(m.wastedComputeRatio).toBeNull();
    expect(m.coldStartWasteCapBreached).toBe(true);
    expect(m.effectiveCapBreached).toBe(true);
  });

  test('buildLiveShadowEventReceipt and validateLiveShadowEventReceipt enforce 6-field proof, writer lineage, and reject unsafe_divergence fail-closed', () => {
    const lineage = makeLineage();
    expect(validateWriterLineage(lineage).ok).toBe(true);
    expect(authorizeWriterAtTimestamp(lineage.epochs, 'LANE-101', 'ISS-201', '2026-12-15T08:59:59Z').ok).toBe(true);
    expect(authorizeWriterAtTimestamp(lineage.epochs, 'LANE-101', 'ISS-201', '2026-12-15T09:00:00Z').ok).toBe(false);
    expect(authorizeWriterAtTimestamp(lineage.epochs, 'LANE-102', 'ISS-202', '2026-12-15T08:59:59Z').ok).toBe(false);
    expect(authorizeWriterAtTimestamp(lineage.epochs, 'LANE-102', 'ISS-202', '2026-12-15T09:00:00Z').ok).toBe(true);

    const receipt = buildLiveShadowEventReceipt({
      repository: 'garrytan/gbrain',
      prNumber: 11890,
      observedAtUtc: '2026-12-15T12:00:00Z',
      flakeRegime: 'existing_flake',
      flakeEpoch: 'pre_fix_baseline',
      actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 900,
      prRetryRunnerMin: 12.3,
      speculativeUsefulRunnerMin: 80,
      speculativeDiscardedRunnerMin: 5,
      postMergeMasterRunnerMin: 1072.26,
      uniqueJobIds: 18,
      ciReuseStatus: 'miss',
      ciReuseMissedReason: 'non_strict_stale_base_tree_divergence',
      soleProtectedWriter: 'LANE-102',
      writerIssue: 'ISS-202',
      serialAction: 'merged',
      actualOutcome: 'landed_clean',
      landed: true,
      landedCommitSha: deterministicGitSha('commit-1'),
      actualLandedTreeSha: deterministicGitSha('tree-1'),
      mergeMethod: 'squash',
      decidedAtUtc: '2026-12-15T12:00:00Z',
      predictedOutcome: 'would_land_clean',
      recommendedSlotIndex: 1,
      speculativeCiExecuted: true,
      speculativeCiOutcome: 'pass',
      expectedSquashTreeSha: deterministicGitSha('tree-1'),
      failClosedReason: null,
      divergenceClassification: 'exact_match',
      writerLineage: lineage,
    });
    expect(validateLiveShadowEventReceipt(receipt)).toEqual({ ok: true, errors: [] });
    // Compact receipt omitting optional action/merge_method/ci_reuse_missed_reason validates via defaultLineage
    const compactReceipt = {
      ...receipt,
      writer_lineage: undefined,
      observed_runner_consumption: {
        ...receipt.observed_runner_consumption,
        ci_reuse_status: 'hit' as const,
        ci_reuse_missed_reason: undefined,
      },
      serial_decision: {
        ...receipt.serial_decision,
        action: undefined,
        merge_method: undefined,
        landed_commit_sha: undefined,
      },
      shadow_recommendation: {
        ...receipt.shadow_recommendation,
        recommended_slot_index: undefined,
        merge_method: undefined,
        fail_closed_reason: undefined,
      },
    };
    expect(validateLiveShadowEventReceipt(compactReceipt, { defaultLineage: lineage })).toEqual({ ok: true, errors: [] });
    expect(receipt.zero_shadow_merge_authority_proof.sole_protected_writer_lineage_verified).toBe(true);
    expect(receipt.serial_decision.lane_number).toBe(2);

    // Fail closed on unsafe_divergence
    const unsafeRes = validateLiveShadowEventReceipt({ ...receipt, divergence_classification: 'unsafe_divergence' });
    expect(unsafeRes.ok).toBe(false);
    expect(unsafeRes.errors.join(' ')).toContain('unsafe_divergence');

    // Fail closed on depth > 2, merge_mutations != 0, stage3_authorized, unknown coerced to pass, and simulated backfill
    expect(validateLiveShadowEventReceipt({ ...receipt, actual_speculative_depth: 3 }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...receipt,
      zero_shadow_merge_authority_proof: { ...receipt.zero_shadow_merge_authority_proof, merge_mutations_by_train: 1 },
    }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...receipt,
      zero_shadow_merge_authority_proof: { ...receipt.zero_shadow_merge_authority_proof, stage3_authorized: true },
    }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...receipt,
      shadow_recommendation: { ...receipt.shadow_recommendation, speculative_ci_executed: false, speculative_ci_outcome: 'pass' },
    }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...receipt, is_simulated: true }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...receipt, epistemic_class: 'SIMULATED_COUNTERFACTUAL' }).ok).toBe(false);

    // Fail closed on retired writer writing post-cutover and mismatched proof writer
    expect(validateLiveShadowEventReceipt({
      ...receipt,
      serial_decision: { ...receipt.serial_decision, sole_protected_writer: 'LANE-101', writer_id: 'ISS-201', writer_issue: 'ISS-201' },
      zero_shadow_merge_authority_proof: { ...receipt.zero_shadow_merge_authority_proof, sole_protected_writer: 'LANE-101', sole_protected_writer_issue: 'ISS-201' },
    }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...receipt,
      observed_runner_consumption: { ...receipt.observed_runner_consumption, job_id_deduped: false },
    }).ok).toBe(false);
  });
});

describe('Security & reliability hardening regressions', () => {
  test('3-bucket check-run selection is monotone fail-closed and permutation-invariant with deterministic integrationId tie-breaking', () => {
    const head = deterministicGitSha('mono-head');
    const idGreen: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 500, startedAtMs: 6000 };
    const startFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, startedAtMs: 5000, completedAtMs: 5500 };
    const laterCompFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, completedAtMs: 10000 };
    const noTsFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head };

    // All 6 permutations of [idGreen, startFail, laterCompFail] MUST return failure
    for (const seq of [
      [idGreen, startFail, laterCompFail], [idGreen, laterCompFail, startFail],
      [startFail, idGreen, laterCompFail], [startFail, laterCompFail, idGreen],
      [laterCompFail, idGreen, startFail], [laterCompFail, startFail, idGreen],
    ]) {
      expect(selectLatestCheckRunsByName(seq, head).get('CI')!.conclusion).toBe('failure');
    }
    // All 6 permutations of [idGreen, startFail, noTsFail] MUST return failure
    for (const seq of [
      [idGreen, startFail, noTsFail], [idGreen, noTsFail, startFail],
      [startFail, idGreen, noTsFail], [startFail, noTsFail, idGreen],
      [noTsFail, idGreen, startFail], [noTsFail, startFail, idGreen],
    ]) {
      expect(selectLatestCheckRunsByName(seq, head).get('CI')!.conclusion).toBe('failure');
    }

    // Equal-key runs with distinct integrationIds are permutation-invariant
    const intA: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 42 };
    const intB: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: 99999, headSha: head, checkRunId: 42 };
    expect(selectLatestCheckRunsByName([intA, intB], head).get('CI')!.integrationId)
      .toBe(selectLatestCheckRunsByName([intB, intA], head).get('CI')!.integrationId);
  });

  test('live CAS release re-verification, case-insensitive evictionBans, zero-SHA binding rejection, strict freeze validation, and repo-key parity', () => {
    const head = deterministicGitSha('live-rel-spoof');
    const spoofedLive = makeCandidate({
      pr: 77, headSha: head, isRelease: true, releaseAuthorityVerified: false,
      touchedFiles: ['src/app.ts'], tierBChecks: makeChecks(DEFAULT_RELEASE_TIER_B_CHECKS, head),
    });
    expect(validateLiveCandidateAdmission(77, spoofedLive, makeState(), true)).toBe('live_candidate_unverified_release');

    // Case-insensitive evictionBans matching
    const bannedState: TrainState = {
      ...makeState(),
      evictionBans: [{ pr: 8, headSha: head.toLowerCase(), baseSha: BASE_SHA.toLowerCase(), reason: 'conflict' }],
    };
    const upperCand = makeCandidate({ pr: 8, headSha: head.toUpperCase() });
    expect(evaluateAdmission(upperCand, bannedState, []).admitted).toBe(false);
    expect(validateLiveCandidateAdmission(8, upperCand, bannedState, false)).toContain('eviction_ban');

    // Untested admission security gates: fork, retargeted base, unapproved/open findings, NaN counts, control files, nomerge overlap, wrong integrationId, incomplete pagination
    expect(evaluateAdmission(makeCandidate({ pr: 20, isCrossRepository: true }), makeState(), []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ pr: 21, baseRefName: 'other' }), makeState(), []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ pr: 22, openReviewFindingsCount: Number.NaN }), makeState(), []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ pr: 23, joblessFailedWorkflowRuns: Number.NaN }), makeState(), []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ pr: 24, touchedFiles: ['.github/workflows/test.yml'] }), makeState(), []).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 25, touchedFiles: ['.gitattributes'] }), makeState(), []).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 26, touchedFiles: ['plugins/gbrain-context-engine/index.js'] }), makeState(), ['plugins/gbrain-context-engine/index.js']).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 27, paginationComplete: false }), makeState(), []).code).toBe('TRAIN_IDENTITY_UNCERTAIN');
    const wrongInt = makeCandidate({
      pr: 28, headSha: head,
      requiredChecks: DEFAULT_RULESET_24519255_CHECKS.map((name) => ({ name, conclusion: 'success', integrationId: 99999, headSha: head })),
    });
    expect(evaluateAdmission(wrongInt, makeState(), []).reason).toContain('wrong_integration');

    // verifySixTupleBinding & verifyRerootTree reject empty and all-zero SHAs fail-closed
    const zeroSha = '0'.repeat(40);
    expect(verifyRerootTree(BASE_TREE, head, 'squash', '', '')).toBe(false);
    expect(verifyRerootTree(BASE_TREE, head, 'squash', zeroSha, zeroSha)).toBe(false);
    const badCand = makeCandidate({ pr: 30 });
    const digest = computeRequiredChecksDigest(DEFAULT_REPO_POLICY.requiredChecks, ID, badCand.requiredChecks, DEFAULT_REPO_POLICY.tierBRequiredChecks, badCand.tierBChecks, badCand.headSha);
    const emptyProof = {
      baseSha: '', orderedAncestors: [{ pr: 1, headSha: '', expectedLandedTreeSha: zeroSha, mergeMethod: 'squash' as const }],
      prHeadSha: badCand.headSha, expectedLandedTreeSha: '', mergeMethod: 'squash' as const,
      workflowEnvDigest: WF_DIGEST, requiredChecksDigest: digest,
    };
    const resEmpty = verifySixTupleBinding(emptyProof, {
      ...emptyProof, requiredChecks: badCand.requiredChecks, tierBChecks: badCand.tierBChecks,
      reviewApproved: true, speculativeOutcome: 'pass',
    }, DEFAULT_REPO_POLICY);
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.reasons.join(' ')).toContain('base_sha_mismatch');

    // validateFreezeRecord rejects all-zero main.sha and loose non-ISO cleared_at strings ("0", "foo 2026")
    const repoKey = computeRepoIdentityKey('garrytan/gstack');
    expect(computeRepoIdentityKey('garrytan/gstack.git')).toBe(repoKey);
    expect(computeRepoIdentityKey('https://github.com/garrytan/gstack.git')).toBe(repoKey);
    expect(computeRepoIdentityKey('git@github.com:garrytan/gstack.git')).toBe(repoKey);
    const badFreezeBase = {
      schema: 1, kind: 'freeze', repo_key: repoKey, train: 'backstop',
      merged: [], unmerged: [], main: { sha: zeroSha }, reason: 'red',
      backstop: null, repair: null, created_at: '2026-12-15T10:00:00Z',
      cleared_at: '0', cleared_by: 'manual', updated_at: '2026-12-15T11:00:00Z',
    };
    expect(validateFreezeRecord(badFreezeBase).ok).toBe(false);
    expect(isFreezeRecordActive(badFreezeBase)).toBe(true);
    expect(validateFreezeRecord({ ...badFreezeBase, main: { sha: BASE_SHA }, cleared_at: 'foo 2026' }).ok).toBe(false);

    // collectPaginatedCheckRuns rejects negative totalCount and multi-page anonymous runs
    const badPages = collectPaginatedCheckRuns([
      { page: 1, perPage: 1, totalCount: 2, checkRuns: [{ name: 'CI', conclusion: 'success', integrationId: ID, headSha: head }] },
      { page: 2, perPage: 1, totalCount: 2, checkRuns: [{ name: 'CI', conclusion: 'success', integrationId: ID, headSha: head }] },
    ], { expectedHeadSha: head });
    expect(badPages.paginationComplete).toBe(false);
    const negTotal = collectPaginatedCheckRuns([
      { page: 1, perPage: 10, totalCount: -1, checkRuns: [{ name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 1 }] },
    ], { expectedHeadSha: head });
    expect(negTotal.paginationComplete).toBe(false);
  });

  test('rolling metrics fail closed on NaN/rollingWindowSize=0, depth controller clamps & covers all branches, and receipt validation enforces straddle, rounding, and trusted lineage', () => {
    const cfg = defaultTrainConfig({ sampleFloor: 3, rollingWindowSize: 5, configuredMaxDepth: 2, shadowOnly: true });
    // NaN mergedChecksMinutes fails closed (effectiveCapBreached=true)
    const nanMetrics = computeRollingMetrics([
      { seq: 1, pr: 1, kind: 'invalidated_churn', mergedChecksMinutes: 9000, speculativeDepth: 2 },
      { seq: 2, pr: 2, kind: 'invalidated_churn', mergedChecksMinutes: Number.NaN, speculativeDepth: 2 },
    ], cfg);
    expect(nanMetrics.effectiveCapBreached).toBe(true);
    const zeroWin = computeRollingMetrics([{ seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 1 }], { ...cfg, rollingWindowSize: 0 });
    expect(zeroWin.totalEvents).toBe(0);
    expect(zeroWin.effectiveCapBreached).toBe(true);

    // Depth controller branches: halted, sustained halt, cap throttle, churn >50%, consecutive churn, churn >35%, recovery, shadow cap clamp
    expect(evaluateDepthController({ ...makeState(), halted: true }).nextDepth).toBe(1);
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: false, cleanLandingsToRecover: 2 }),
      effectiveDepth: 1, consecutiveCleanLandings: 2,
    })).toMatchObject({ nextDepth: 2, reason: 'clean_landings_recovery' });
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: true }),
      effectiveDepth: 3,
    })).toMatchObject({ nextDepth: 2, reason: 'depth_clamped_to_cap' });
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: false }),
      effectiveDepth: 3, consecutiveChurnInvalidations: 2,
    })).toMatchObject({ nextDepth: 2, reason: 'consecutive_churn_invalidations' });

    // Producer-validator rounding reconciliation on 5x 0.005 (no 0.03 drift) + writer-rotation straddle across decided_at vs observed_at
    const lineage = makeLineage();
    const straddleReceipt = buildLiveShadowEventReceipt({
      repository: 'garrytan/gbrain', prNumber: 12001,
      decidedAtUtc: '2026-12-15T08:55:00Z', observedAtUtc: '2026-12-15T09:05:00Z',
      flakeRegime: 'existing_flake', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 0.005, prRetryRunnerMin: 0.005, speculativeUsefulRunnerMin: 0.005,
      speculativeDiscardedRunnerMin: 0.005, postMergeMasterRunnerMin: 0.005,
      uniqueJobIds: 5, ciReuseStatus: 'hit', ciReuseMissedReason: null,
      soleProtectedWriter: 'LANE-101', writerIssue: 'ISS-201', serialAction: 'merged',
      actualOutcome: 'landed_clean', landed: true,
      landedCommitSha: deterministicGitSha('straddle-c'), actualLandedTreeSha: deterministicGitSha('straddle-t'),
      mergeMethod: 'squash', predictedOutcome: 'would_land_clean', recommendedSlotIndex: 1,
      speculativeCiExecuted: true, speculativeCiOutcome: 'pass',
      expectedSquashTreeSha: deterministicGitSha('straddle-t'), failClosedReason: null,
      divergenceClassification: 'exact_match', writerLineage: lineage,
    });
    expect(validateLiveShadowEventReceipt(straddleReceipt, { defaultLineage: lineage })).toEqual({ ok: true, errors: [] });

    // Untrusted inline rogue lineage cannot bypass caller-supplied defaultLineage
    const rogueLineage: WriterLineage = {
      schema_version: '1.0.0', lineage_type: 'SINGLE_WRITER_LINEAGE', repository: 'evil/other', ruleset_id: 1,
      epochs: [{ lane_number: 1, thread: 'ROGUE-999', issue: 'FAKE-1', status: 'active', active_from_utc: null, retired_at_utc: null }],
    };
    const rogueReceipt = {
      ...straddleReceipt,
      writer_lineage: rogueLineage,
      serial_decision: { ...straddleReceipt.serial_decision, sole_protected_writer: 'ROGUE-999', writer_id: 'FAKE-1', writer_issue: 'FAKE-1' },
      zero_shadow_merge_authority_proof: { ...straddleReceipt.zero_shadow_merge_authority_proof, sole_protected_writer: 'ROGUE-999', sole_protected_writer_issue: 'FAKE-1' },
    };
    expect(validateLiveShadowEventReceipt(rogueReceipt, { defaultLineage: lineage }).ok).toBe(false);

    // Strict allowlists + exact_match tree divergence rejection
    expect(validateLiveShadowEventReceipt({ ...straddleReceipt, schema_version: '9.9.9' }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...straddleReceipt, epistemic_class: 'REVERSIBLE_CANARY' }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...straddleReceipt, pr_number: -1 }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...straddleReceipt, flake_regime: 'bogus' }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...straddleReceipt, serial_decision: { ...straddleReceipt.serial_decision, paired_serial_observation_present: false } }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...straddleReceipt,
      shadow_recommendation: { ...straddleReceipt.shadow_recommendation, expected_squash_tree_sha: deterministicGitSha('different-tree') },
    }).ok).toBe(false);

    // validateWriterLineage negative paths (overlapping epochs, path traversal, placeholder hex)
    expect(validateWriterLineage({
      ...lineage,
      epochs: [lineage.epochs[0], { ...lineage.epochs[1], active_from_utc: '2026-12-15T08:00:00Z' }],
    }).ok).toBe(false);
    expect(validateWriterLineage({
      ...lineage,
      epochs: [lineage.epochs[0], { ...lineage.epochs[1], handoff_receipt_file: '../escape.json' }],
    }).ok).toBe(false);
    expect(validateWriterLineage({
      ...lineage,
      epochs: [lineage.epochs[0], { ...lineage.epochs[1], handoff_receipt_sha256_prefix: '0123456789abcdef' }],
    }).ok).toBe(false);
  });
});

describe('PR-required slot eligibility and anti-reservation regression fixtures', () => {
  test('rejects missing, closed, merged, draft, stale-head, and unmet-prerequisite candidates fail-closed', () => {
    const state = makeState();
    const curHead = deterministicGitSha('cur-head-eligible');
    const staleHead = deterministicGitSha('stale-head-old');

    // Null / missing PR number / non-open states / draft / stale head / unmet prerequisites
    expect(isEligibleForTrainSlot(null, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(isEligibleForTrainSlot({ headRefName: 'feat/no-pr-yet' }, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(evaluateAdmission(makeCandidate({ pr: 0, headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'no_open_pr_number' });
    expect(evaluateAdmission(makeCandidate({ pr: -5, headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'no_open_pr_number' });
    expect(evaluateAdmission(makeCandidate({ pr: 501, prState: 'missing', headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'pr_not_open:missing' });
    expect(evaluateAdmission(makeCandidate({ pr: 502, prState: 'closed', headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'pr_not_open:closed' });
    expect(evaluateAdmission(makeCandidate({ pr: 503, prState: 'merged', headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'pr_not_open:merged' });
    expect(evaluateAdmission(makeCandidate({ pr: 504, isDraft: true, headSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'draft_pr_not_eligible' });
    expect(evaluateAdmission(makeCandidate({ pr: 505, headSha: staleHead, expectedCurrentHeadSha: curHead }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'stale_head_sha_mismatch' });
    expect(evaluateAdmission(makeCandidate({ pr: 506, headSha: curHead, hasPinAcceptance: false }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'missing_pin_plan_or_review_acceptance' });
    expect(evaluateAdmission(makeCandidate({ pr: 507, headSha: curHead, hasLandPlan: false }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'missing_pin_plan_or_review_acceptance' });
    expect(evaluateAdmission(makeCandidate({ pr: 508, headSha: curHead, reviewApproved: false }), state, [])).toMatchObject({ admitted: false, mode: 'refused', reason: 'missing_pin_plan_or_review_acceptance' });
    expect(validateLiveCandidateAdmission(505, makeCandidate({ pr: 505, headSha: staleHead, expectedCurrentHeadSha: curHead }), state, false)).toContain('stale_head_sha_mismatch');
    expect(validateLiveCandidateAdmission(502, makeCandidate({ pr: 502, prState: 'closed', headSha: curHead }), state, false)).toContain('pr_not_open:closed');
  });

  test('negative controls: branch name, ETA, worker thread ID, or ticket ID NEVER reserves a train slot', () => {
    const state = makeState();
    const curHead = deterministicGitSha('anti-reserve-head');
    const negativeFixtures: readonly PullRequestCandidate[] = [
      // Branch-only reservation attempt with ETA, worker ID, and ticket ID
      makeCandidate({
        pr: 0, prState: 'missing', headRefName: 'feat/ready-in-2-min', headSha: curHead,
        reservationHints: { branchOnly: true, etaMinutes: 2, workerThreadId: 'WORKER-101', ticketId: 'TICKET-404' },
      }),
      // Open-looking PR number with branchOnly reservation flag
      makeCandidate({
        pr: 601, prState: 'open', headRefName: 'feat/branch-placeholder', headSha: curHead,
        reservationHints: { branchOnly: true, etaMinutes: 1, workerThreadId: 'WORKER-102', ticketId: 'TICKET-405' },
      }),
      // Draft PR carrying ETA + worker + ticket hints
      makeCandidate({
        pr: 602, prState: 'open', isDraft: true, headRefName: 'feat/draft-with-eta', headSha: curHead,
        reservationHints: { etaMinutes: 0, workerThreadId: 'WORKER-103', ticketId: 'TICKET-406' },
      }),
      // Closed PR carrying ETA + worker + ticket hints
      makeCandidate({
        pr: 603, prState: 'closed', headRefName: 'feat/closed-with-eta', headSha: curHead,
        reservationHints: { etaMinutes: 1, workerThreadId: 'WORKER-104', ticketId: 'TICKET-407' },
      }),
      // Unreviewed PR carrying ETA + worker + ticket hints
      makeCandidate({
        pr: 604, prState: 'open', reviewApproved: false, headRefName: 'feat/unreviewed-with-eta', headSha: curHead,
        reservationHints: { etaMinutes: 1, workerThreadId: 'WORKER-105', ticketId: 'TICKET-408' },
      }),
    ];
    for (const fixture of negativeFixtures) {
      expect(isEligibleForTrainSlot(fixture, DEFAULT_REPO_POLICY).eligible).toBe(false);
      expect(evaluateAdmission(fixture, state, []).admitted).toBe(false);
      expect(validateLiveCandidateAdmission(fixture.pr > 0 ? fixture.pr : 600, fixture, state, false)).not.toBeNull();
    }
  });

  test('state-change re-evaluation: rejected candidate becomes eligible ONLY once an open non-draft PR at current head meets all prerequisites', () => {
    const state = makeState();
    const headV1 = deterministicGitSha('reeval-head-v1');
    const headV2 = deterministicGitSha('reeval-head-v2');

    // Step 1: branch + ETA + worker + ticket exist, no PR yet -> refused
    const step1 = makeCandidate({
      pr: 0, prState: 'missing', headSha: headV1, expectedCurrentHeadSha: headV1,
      reservationHints: { branchOnly: true, etaMinutes: 3, workerThreadId: 'WORKER-200', ticketId: 'TICKET-500' },
    });
    expect(evaluateAdmission(step1, state, []).admitted).toBe(false);

    // Step 2: draft PR opened at headV1 -> still refused
    const step2: PullRequestCandidate = { ...step1, pr: 700, prState: 'open', isDraft: true, reservationHints: { etaMinutes: 1, workerThreadId: 'WORKER-200', ticketId: 'TICKET-500' } };
    expect(evaluateAdmission(step2, state, []).admitted).toBe(false);

    // Step 3: marked ready, but branch moved to headV2 so headV1 is stale -> still refused
    const step3: PullRequestCandidate = { ...step2, isDraft: false, expectedCurrentHeadSha: headV2 };
    expect(evaluateAdmission(step3, state, []).admitted).toBe(false);

    // Step 4: head updated to headV2 with fresh headV2 checks, but review not yet approved -> still refused
    const step4 = makeCandidate({
      pr: 700, prState: 'open', isDraft: false, headSha: headV2, expectedCurrentHeadSha: headV2,
      reviewApproved: false,
    });
    expect(evaluateAdmission(step4, state, []).admitted).toBe(false);

    // Step 5: open non-draft PR at exact current headV2 with all prerequisites & checks green -> admitted!
    const step5: PullRequestCandidate = { ...step4, reviewApproved: true };
    expect(evaluateAdmission(step5, state, [])).toEqual({ admitted: true, mode: 'speculative' });
    expect(validateLiveCandidateAdmission(700, step5, state, false)).toBeNull();
  });
});

describe('Merge-train guard regressions', () => {
  test('guards #1-#7 & noted #11: trusted lineage anchor & repo parity, merged/landed consistency, bidirectional release drift, strict booleans, repo key parity, same-second anon checks, and finite rolling/depth config', () => {
    const lineage = makeLineage();
    const baseReceipt = buildLiveShadowEventReceipt({
      repository: 'garrytan/gbrain', prNumber: 12100, observedAtUtc: '2026-12-15T12:00:00Z',
      flakeRegime: 'existing_flake', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 100, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 20, speculativeDiscardedRunnerMin: 0,
      postMergeMasterRunnerMin: 40, uniqueJobIds: 6, ciReuseStatus: 'hit', ciReuseMissedReason: null,
      soleProtectedWriter: 'LANE-102', writerIssue: 'ISS-202', serialAction: 'merged',
      actualOutcome: 'landed_clean', landed: true, landedCommitSha: deterministicGitSha('g-c1'),
      actualLandedTreeSha: deterministicGitSha('g-t1'), mergeMethod: 'squash', decidedAtUtc: '2026-12-15T12:00:00Z',
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 1, speculativeCiExecuted: true,
      speculativeCiOutcome: 'pass', expectedSquashTreeSha: deterministicGitSha('g-t1'),
      failClosedReason: null, divergenceClassification: 'exact_match', writerLineage: lineage,
    });

    // #1 (p2/specialist-batched#1 + Capy medium): inline lineage cannot retire trusted active epoch or append forged writer
    const forgedLineage: WriterLineage = {
      ...lineage,
      epochs: [
        lineage.epochs[0],
        { ...lineage.epochs[1], status: 'retired', retired_at_utc: '2026-12-15T11:00:00Z', successor_thread: 'ROGUE-3', successor_issue: 'FAKE-3' },
        {
          lane_number: 3, thread: 'ROGUE-3', issue: 'FAKE-3', status: 'active',
          active_from_utc: '2026-12-15T11:00:00Z', retired_at_utc: null,
          predecessor_thread: 'LANE-102', predecessor_issue: 'ISS-202',
          handoff_receipt_file: 'merge-lane-2-to-3.json', handoff_receipt_sha256_prefix: 'b9d4e7f2a1083c56',
        },
      ],
    };
    const forgedReceipt = {
      ...baseReceipt,
      writer_lineage: forgedLineage,
      serial_decision: { ...baseReceipt.serial_decision, sole_protected_writer: 'ROGUE-3', writer_id: 'FAKE-3', writer_issue: 'FAKE-3' },
      zero_shadow_merge_authority_proof: { ...baseReceipt.zero_shadow_merge_authority_proof, sole_protected_writer: 'ROGUE-3', sole_protected_writer_issue: 'FAKE-3' },
    };
    const r1 = validateLiveShadowEventReceipt(forgedReceipt, { defaultLineage: lineage });
    expect(r1.ok).toBe(false);
    expect(r1.errors.join(' ')).toContain('does not match trusted anchor lineage');

    // #2 (p2/red-team#6): trusted lineage repository mismatch fails closed even when inline writer_lineage is omitted
    const r2 = validateLiveShadowEventReceipt(
      { ...baseReceipt, writer_lineage: undefined, repository: 'other-org/other-repo' },
      { defaultLineage: lineage },
    );
    expect(r2.ok).toBe(false);
    expect(r2.errors.join(' ')).toContain('trusted_lineage:repository disagrees with receipt repository');

    // #3 (p2/red-team#9): serial_decision.action vs landed consistency + exact_match tree check on action='merged'
    const r3a = validateLiveShadowEventReceipt({
      ...baseReceipt,
      serial_decision: { ...baseReceipt.serial_decision, action: 'merged', landed: false },
      shadow_recommendation: { ...baseReceipt.shadow_recommendation, expected_squash_tree_sha: deterministicGitSha('mismatch-t') },
    }, { defaultLineage: lineage });
    expect(r3a.ok).toBe(false);
    expect(r3a.errors.join(' ')).toContain('serial_decision.action=merged requires landed=true');
    expect(r3a.errors.join(' ')).toContain('exact_match conflicts');
    const r3b = validateLiveShadowEventReceipt({
      ...baseReceipt,
      serial_decision: { ...baseReceipt.serial_decision, action: 'held', landed: true },
    }, { defaultLineage: lineage });
    expect(r3b.ok).toBe(false);
    expect(r3b.errors.join(' ')).toContain('landed=true conflicts with action=held');

    // #4 (p2/red-team#7): bidirectional release-PR drift rejected (both true->false and false->true)
    const relHead = deterministicGitSha('rel-drift-head');
    const verifiedRel = makeCandidate({
      pr: 88, headSha: relHead, isRelease: true, releaseAuthorityVerified: true,
      touchedFiles: ['VERSION', 'CHANGELOG.md'], tierBChecks: makeChecks(DEFAULT_RELEASE_TIER_B_CHECKS, relHead),
    });
    expect(validateLiveCandidateAdmission(88, verifiedRel, makeState(), true)).toBeNull();
    expect(validateLiveCandidateAdmission(88, verifiedRel, makeState(), false)).toBe('live_candidate_release_status_drift');

    // #5 (p2/red-team#8): strict booleans fail closed when omitted or non-boolean on Partial<PullRequestCandidate>
    const partialBase: Partial<PullRequestCandidate> = {
      pr: 91, headSha: relHead, baseRefName: DEFAULT_REPO_POLICY.targetBranch,
      hasPinAcceptance: true, hasLandPlan: true, reviewApproved: true,
    };
    expect(isEligibleForTrainSlot(partialBase, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(isEligibleForTrainSlot({ ...partialBase, isCrossRepository: false }, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(isEligibleForTrainSlot({ ...partialBase, isDraft: false }, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(isEligibleForTrainSlot({ ...partialBase, isCrossRepository: false, isDraft: false, hasPinAcceptance: 'yes' as unknown as boolean }, DEFAULT_REPO_POLICY).eligible).toBe(false);
    expect(isEligibleForTrainSlot({ ...partialBase, isCrossRepository: false, isDraft: false }, DEFAULT_REPO_POLICY).eligible).toBe(true);

    // Independent downstream eligible PR is NOT blocked by a rejected branch/draft/ETA item, while unmet dependsOnPr IS held
    const readyDownstream = makeCandidate({ pr: 92, headSha: deterministicGitSha('downstream-ok') });
    const blockedDependent = makeCandidate({ pr: 93, headSha: deterministicGitSha('dependent-held'), dependsOnPr: 999 });
    expect(evaluateAdmission(readyDownstream, makeState(), [])).toEqual({ admitted: true, mode: 'speculative' });
    expect(validateLiveCandidateAdmission(93, blockedDependent, makeState(), false)).toBe('live_candidate_unmet_dependency:999');

    // Shared remote URL normalization: normalizeRepoRemoteUrl & computeRepoIdentityKey match ship-queue normalizeRemoteUrl across all hosts
    const parityUrls = [
      'https://github.com/garrytan/gstack',
      'https://github.com/garrytan/gstack.git',
      'http://www.github.com/GarryTan/GStack',
      'ssh://git@ssh.github.com:443/garrytan/gstack.git',
      'https://git.capy.ai/garrytan/gstack.git/',
      'git@github.com:garrytan/gstack.git',
      ['https://', 'x-access-token', ':', 'DUMMY_TOK', '@github.com/garrytan/gstack.git'].join(''),
      'https://gitlab.com/acme/widget.git',
      ['https://', 'user', ':', 'DUMMY_PW', '@gitlab.com/acme/widget.git'].join(''),
      '/tmp/fixture/origin.git',
    ];
    for (const u of parityUrls) {
      expect(normalizeRepoRemoteUrl(u)).toBe(normalizeRemoteUrl(u));
    }
    const ghKey = computeRepoIdentityKey('garrytan/gstack');
    expect(computeRepoIdentityKey('http://www.github.com/GarryTan/GStack')).toBe(ghKey);
    expect(computeRepoIdentityKey('ssh://git@ssh.github.com:443/garrytan/gstack.git')).toBe(ghKey);
    expect(computeRepoIdentityKey('https://git.capy.ai/garrytan/gstack')).toBe(ghKey);
    expect(computeRepoIdentityKey(['https://', 'user', ':', 'DUMMY_PW', '@gitlab.com/acme/widget.git'].join(''))).toBe(computeRepoIdentityKey('https://gitlab.com/acme/widget.git'));
    expect(computeRepoIdentityKey('https://gitlab.com/acme/widget.git')).not.toBe(computeRepoIdentityKey('https://github.com/acme/widget.git'));

    // #7 (p2/red-team#5): same-second anonymous failure/pending cannot be masked by a slower same-second anonymous success
    const slowAnonPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: relHead, startedAtMs: 3000, completedAtMs: 3500 };
    const fastAnonFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: relHead, startedAtMs: 3000, completedAtMs: 3100 };
    const sameSecPending: CheckStatusRecord = { name: 'CI', conclusion: 'pending', integrationId: ID, headSha: relHead, startedAtMs: 3000 };
    for (const pair of [[slowAnonPass, fastAnonFail], [fastAnonFail, slowAnonPass]]) {
      expect(selectLatestCheckRunsByName(pair, relHead).get('CI')!.conclusion).toBe('failure');
    }
    for (const pair of [[slowAnonPass, sameSecPending], [sameSecPending, slowAnonPass]]) {
      expect(selectLatestCheckRunsByName(pair, relHead).get('CI')!.conclusion).toBe('pending');
    }
    // Strictly newer anonymous success (startedAtMs > failure startedAtMs) still supersedes older failure
    const strictlyNewerPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: relHead, startedAtMs: 4000, completedAtMs: 4500 };
    expect(selectLatestCheckRunsByName([fastAnonFail, strictlyNewerPass], relHead).get('CI')!.conclusion).toBe('success');

    // Noted #11 (p2/red-team#11): positive integer rollingWindowSize & finite depth guards fail closed
    const sampleWin = [{ seq: 1, pr: 1, kind: 'landed' as const, mergedChecksMinutes: 10, speculativeDepth: 1 as const }];
    for (const badWin of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, 2.5]) {
      const m = computeRollingMetrics(sampleWin, defaultTrainConfig({ rollingWindowSize: badWin }));
      expect(m.effectiveCapBreached).toBe(true);
      expect(m.totalEvents).toBe(0);
    }
    expect(evaluateDepthController({ ...makeState(), effectiveDepth: Number.NaN as unknown as 1 })).toMatchObject({ nextDepth: 1, reason: 'invalid_effective_depth' });
    expect(evaluateDepthController({ ...makeState(), effectiveDepth: Number.POSITIVE_INFINITY as unknown as 1 })).toMatchObject({ nextDepth: 1, reason: 'invalid_effective_depth' });
    expect(evaluateDepthController({ ...makeState({ configuredMaxDepth: Number.NaN as unknown as 2 }) })).toMatchObject({ nextDepth: 1, reason: 'invalid_depth_config' });
    expect(evaluateDepthController({ ...makeState({ churnThrottleDepth1Rate: Number.NaN }) })).toMatchObject({ nextDepth: 1, reason: 'invalid_controller_thresholds' });
  });
});

describe('Receipt & lineage hardening regressions', () => {
  test('validateLiveShadowEventReceipt blocks unverified lineage_verified without epochs, unsafe divergence laundering, and unexecuted would_land_clean', () => {
    const tA = deterministicGitSha('tree-a');
    const tB = deterministicGitSha('tree-b');
    const base = {
      schema_version: '2.0.0',
      epistemic_class: 'BOUNDED_LIVE_SHADOW',
      repository: 'garrytan/gbrain',
      pr_number: 99,
      flake_regime: 'existing_flake',
      observed_at_utc: '2026-12-15T10:00:00Z',
      actual_speculative_depth: 2,
      observed_runner_consumption: {
        total_inclusive_runner_min: 50, pr_required_runner_min: 30, pr_retry_runner_min: 0,
        speculative_useful_runner_min: 10, speculative_discarded_runner_min: 0, post_merge_master_runner_min: 10,
        unique_job_ids: 2, job_id_deduped: true, ci_reuse_status: 'hit',
      },
      serial_decision: {
        sole_protected_writer: 'LANE-1585', writer_id: 'ISS-6966', paired_serial_observation_present: true,
        landed: true, action: 'merged', actual_outcome: 'merged',
        decided_at_utc: '2026-12-15T10:00:00Z', actual_landed_tree_sha: tA,
      },
      shadow_recommendation: {
        predicted_outcome: 'would_land_clean', speculative_ci_executed: true, speculative_ci_outcome: 'pass',
        expected_squash_tree_sha: tA,
      },
      divergence_classification: 'exact_match',
      zero_shadow_merge_authority_confirmed: true,
      zero_shadow_merge_authority_proof: {
        merge_mutations_by_train: 0, authority_mode: 'shadow_zero_merge_authority', stage3_authorized: false,
        shadow_only: true, sole_protected_writer_unchanged: true, sole_protected_writer_lineage_verified: false,
        sole_protected_writer: 'LANE-1585', sole_protected_writer_issue: 'ISS-6966',
      },
    };
    expect(validateLiveShadowEventReceipt(base).ok).toBe(true);

    // specialist-batched#4: sole_protected_writer_lineage_verified=true without trusted/inline epochs fails closed
    const unverifiedLin = validateLiveShadowEventReceipt({
      ...base,
      zero_shadow_merge_authority_proof: {
        ...base.zero_shadow_merge_authority_proof,
        sole_protected_writer_unchanged: false,
        sole_protected_writer_lineage_verified: true,
      },
    });
    expect(unverifiedLin.ok).toBe(false);
    expect(unverifiedLin.errors.join(' ')).toContain('requires verified writer_lineage');

    // red-team#5a: landed-tree mismatch cannot be laundered as safe_conservative_mismatch
    const launderedTree = validateLiveShadowEventReceipt({
      ...base,
      shadow_recommendation: { ...base.shadow_recommendation, expected_squash_tree_sha: tB },
      divergence_classification: 'safe_conservative_mismatch',
    });
    expect(launderedTree.ok).toBe(false);
    expect(launderedTree.errors.join(' ')).toContain('unsafe_divergence');

    // red-team#5b: optimistic would_land_clean cannot be laundered as safe_conservative_mismatch when serial did not land
    const launderedNonLand = validateLiveShadowEventReceipt({
      ...base,
      serial_decision: { ...base.serial_decision, landed: false, action: 'held', actual_outcome: 'held', actual_landed_tree_sha: null },
      divergence_classification: 'safe_conservative_mismatch',
    });
    expect(launderedNonLand.ok).toBe(false);
    expect(launderedNonLand.errors.join(' ')).toContain('unsafe_divergence');

    // red-team#5c: unexecuted or non-passing speculative CI cannot promote predicted_outcome to would_land_clean
    const unexecClean = validateLiveShadowEventReceipt({
      ...base,
      shadow_recommendation: { ...base.shadow_recommendation, speculative_ci_executed: false, speculative_ci_outcome: 'unknown', unknown_preserved: true },
    });
    expect(unexecClean.ok).toBe(false);
    expect(unexecClean.errors.join(' ')).toContain('would_land_clean requires speculative_ci_executed=true');
    const failedCiClean = validateLiveShadowEventReceipt({
      ...base,
      shadow_recommendation: { ...base.shadow_recommendation, speculative_ci_executed: true, speculative_ci_outcome: 'fail' },
    });
    expect(failedCiClean.ok).toBe(false);
    expect(failedCiClean.errors.join(' ')).toContain('speculative_ci_outcome=pass');
  });
});

describe('Metrics lineage, divergence, and primitive edge cases', () => {
  test('Pass-2 metrics.ts fixes: resolveReceiptLineage verifies handoff_receipt_file/sha256* and writer_id parity; divergence validation blocks unknown/reverted/method-mismatch exact_match and would_land_clean safe_conservative_mismatch', () => {
    const lineage = makeLineage();
    const treeA = deterministicGitSha('p2-tree-a');
    const commitA = deterministicGitSha('p2-commit-a');
    const valid = buildLiveShadowEventReceipt({
      repository: 'garrytan/gbrain', prNumber: 12600, observedAtUtc: '2026-12-15T12:00:00Z',
      flakeRegime: 'improved_flake', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 100, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 20, speculativeDiscardedRunnerMin: 0,
      postMergeMasterRunnerMin: 40, uniqueJobIds: 6, ciReuseStatus: 'hit', ciReuseMissedReason: null,
      soleProtectedWriter: 'LANE-102', writerIssue: 'ISS-202', serialAction: 'merged',
      actualOutcome: 'landed_clean', landed: true, landedCommitSha: commitA, actualLandedTreeSha: treeA,
      mergeMethod: 'squash', decidedAtUtc: '2026-12-15T12:00:00Z',
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 1,
      speculativeCiExecuted: true, speculativeCiOutcome: 'pass', expectedSquashTreeSha: treeA,
      failClosedReason: null, divergenceClassification: 'exact_match', writerLineage: lineage,
    });
    expect(validateLiveShadowEventReceipt(valid, { defaultLineage: lineage })).toEqual({ ok: true, errors: [] });

    // p2/red-team#10a (:414): inline lineage with tampered handoff_receipt_file or handoff_receipt_sha256_prefix rejected
    const badFileLin = {
      ...valid,
      writer_lineage: {
        ...lineage,
        epochs: [lineage.epochs[0], { ...lineage.epochs[1], handoff_receipt_file: 'forged-handoff.json' }],
      },
    };
    expect(validateLiveShadowEventReceipt(badFileLin, { defaultLineage: lineage }).ok).toBe(false);

    const badShaLin = {
      ...valid,
      writer_lineage: {
        ...lineage,
        epochs: [lineage.epochs[0], { ...lineage.epochs[1], handoff_receipt_sha256_prefix: 'b9c4e7f2b1083d56' }],
      },
    };
    expect(validateLiveShadowEventReceipt(badShaLin, { defaultLineage: lineage }).ok).toBe(false);

    // p2/red-team#10b (:451): serial_decision.writer_id conflicting with writer_issue (or blank) rejected
    const splitWriterId = {
      ...valid,
      serial_decision: { ...valid.serial_decision, writer_id: 'ISS-201', writer_issue: 'ISS-202' },
    };
    const splitRes = validateLiveShadowEventReceipt(splitWriterId, { defaultLineage: lineage });
    expect(splitRes.ok).toBe(false);
    expect(splitRes.errors.join(' ')).toContain('writer_id');

    const blankWriterId = {
      ...valid,
      serial_decision: { ...valid.serial_decision, writer_id: '', writer_issue: 'ISS-202' },
    };
    expect(validateLiveShadowEventReceipt(blankWriterId, { defaultLineage: lineage }).ok).toBe(false);

    // p2/red-team#9a (:496): exact_match rejects predicted_outcome='unknown'
    const exactUnknown = {
      ...valid,
      shadow_recommendation: { ...valid.shadow_recommendation, predicted_outcome: 'unknown' as const, speculative_ci_executed: false, speculative_ci_outcome: 'unknown' as const, unknown_preserved: true },
      divergence_classification: 'exact_match' as const,
    };
    expect(validateLiveShadowEventReceipt(exactUnknown, { defaultLineage: lineage }).ok).toBe(false);

    // p2/red-team#9b (:496): exact_match rejects actual_outcome='reverted_post_merge'
    const exactReverted = {
      ...valid,
      serial_decision: { ...valid.serial_decision, actual_outcome: 'reverted_post_merge' },
      divergence_classification: 'exact_match' as const,
    };
    expect(validateLiveShadowEventReceipt(exactReverted, { defaultLineage: lineage }).ok).toBe(false);

    // p2/red-team#9c (:496): exact_match rejects mismatched merge_method between serial_decision and shadow_recommendation
    const exactMethodMismatch = {
      ...valid,
      serial_decision: { ...valid.serial_decision, merge_method: 'merge' as const },
      shadow_recommendation: { ...valid.shadow_recommendation, merge_method: 'squash' as const },
      divergence_classification: 'exact_match' as const,
    };
    expect(validateLiveShadowEventReceipt(exactMethodMismatch, { defaultLineage: lineage }).ok).toBe(false);

    // p2/red-team#9d (:496): safe_conservative_mismatch rejects predicted_outcome='would_land_clean'
    const conservativeClean = {
      ...valid,
      divergence_classification: 'safe_conservative_mismatch' as const,
    };
    expect(validateLiveShadowEventReceipt(conservativeClean, { defaultLineage: lineage }).ok).toBe(false);

    // Positive controls: valid safe_conservative_mismatch (unknown) and valid non-landed exact_match (would_invalidate) still pass
    const validSafeConservative = {
      ...valid,
      shadow_recommendation: { ...valid.shadow_recommendation, predicted_outcome: 'unknown' as const, speculative_ci_executed: false, speculative_ci_outcome: 'unknown' as const, unknown_preserved: true },
      divergence_classification: 'safe_conservative_mismatch' as const,
    };
    expect(validateLiveShadowEventReceipt(validSafeConservative, { defaultLineage: lineage })).toEqual({ ok: true, errors: [] });

    const validNonLandExact = {
      ...valid,
      serial_decision: { ...valid.serial_decision, action: 'held' as const, landed: false, actual_outcome: 'conflict_or_failed', landed_commit_sha: null, actual_landed_tree_sha: null },
      shadow_recommendation: { ...valid.shadow_recommendation, predicted_outcome: 'would_invalidate' as const, speculative_ci_executed: true, speculative_ci_outcome: 'conflict' as const, expected_squash_tree_sha: null },
      divergence_classification: 'exact_match' as const,
    };
    expect(validateLiveShadowEventReceipt(validNonLandExact, { defaultLineage: lineage })).toEqual({ ok: true, errors: [] });
  });

  test('Pass-1 correctness hardening: POSIX glob classes, check-run recency, cross-integration isolation, repo-key parity, freeze timestamps, depth/cost bounds, and writer-rotation lineage prefix', () => {
    // POSIX bracket classes: POSIX bracket classes in matchGitGlobPathspec
    expect(matchGitGlobPathspec('receipts/run-1.json', 'receipts/run-[[:digit:]].json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/run-a.json', 'receipts/run-[[:digit:]].json')).toBe(false);
    expect(matchGitGlobPathspec('receipts/run-a.json', 'receipts/run-[![:digit:]].json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/run-F.json', 'receipts/run-[[:xdigit:]].json')).toBe(true);
    const posixPolicy: RepoPolicy = { ...DEFAULT_REPO_POLICY, history: 'no-rewrite', mergeCommitPaths: ['receipts/run-[[:digit:]].json'] };
    expect(resolveMergeMethod({ touchedFiles: ['receipts/run-1.json'] }, posixPolicy)).toBe('merge');

    // red-team#6: lower checkRunId failing run with strictly newer startedAtMs beats older-started higher checkRunId green run
    const head = deterministicGitSha('p1-recency');
    const laterStartFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 100, startedAtMs: 5000, completedAtMs: 6000 };
    const earlierStartPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 200, startedAtMs: 1000, completedAtMs: 2000 };
    expect(selectLatestCheckRunsByName([laterStartFail, earlierStartPass], head).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([earlierStartPass, laterStartFail], head).get('CI')!.conclusion).toBe('failure');

    // red-team#7: cross-integration check shadowing does not discard required integration green run
    const collectedShadow = collectPaginatedCheckRuns([{
      page: 1, perPage: 10, totalCount: 2,
      checkRuns: [
        { name: 'verify', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 100 },
        { name: 'verify', conclusion: 'failure', integrationId: 99999, headSha: head, checkRunId: 200 },
      ],
    }], { expectedHeadSha: head });
    const shadowPolicy: RepoPolicy = { ...DEFAULT_REPO_POLICY, requiredChecks: ['verify'], tierBRequiredChecks: [] };
    expect(validateRequiredHeadChecks(shadowPolicy, collectedShadow.checks, [], { expectedHeadSha: head }).ok).toBe(true);
    // When ONLY wrong integration ran, wrong_integration still fails closed
    expect(validateRequiredHeadChecks(shadowPolicy, [{ name: 'verify', conclusion: 'success', integrationId: 99999, headSha: head, checkRunId: 200 }], [], { expectedHeadSha: head }).missingOrFailed[0]).toContain('wrong_integration');

    // red-team#12 & Auto-Review 01M9XVRH2Q2XWTM2A0TE1AFN9R: multi-@ GitHub URL & non-GitHub .git/ parity with ship-queue
    expect(computeRepoIdentityKey(['https://', 'user:p@ss', '@github.com/GarryTan/GStack.git'].join('')))
      .toBe(computeRepoIdentityKey('https://github.com/garrytan/gstack.git'));
    expect(normalizeRepoRemoteUrl('https://gitlab.com/acme/widget.git/')).toBe('https://gitlab.com/acme/widget.git');

    // FreezeRecord timestamp bounds: validateFreezeRecord rejects malformed created_at/updated_at and backdated cleared_at < created_at
    const freezeBase = {
      schema: 1, kind: 'freeze', repo_key: computeRepoIdentityKey('garrytan/gstack'), train: 't1',
      main: { sha: BASE_SHA }, reason: 'mismatch',
      created_at: '2026-12-15T12:00:00Z', cleared_at: '1970-01-01T00:00:00Z', cleared_by: 'op', updated_at: '2026-12-15T12:05:00Z',
    };
    expect(validateFreezeRecord(freezeBase).ok).toBe(false);
    expect(isFreezeRecordActive(freezeBase)).toBe(true);
    expect(validateFreezeRecord({ ...freezeBase, cleared_at: '2026-12-15T12:10:00Z', updated_at: 'not-a-timestamp' }).ok).toBe(false);

    // specialist-batched#10: collectPaginatedCheckRuns & verifySixTupleBinding negative paths
    const postMerge = collectPaginatedCheckRuns([{
      page: 1, perPage: 10, totalCount: 1,
      checkRuns: [{ name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 1, startedAtMs: 2000 }],
    }], { expectedHeadSha: head, mergedAtMs: 1000 });
    expect(postMerge.filteredPostMergeClosedRuns).toBe(1);
    expect(collectPaginatedCheckRuns([{ page: 2, perPage: 10, totalCount: 1, checkRuns: [] }]).paginationComplete).toBe(false);
    expect(collectPaginatedCheckRuns([]).paginationComplete).toBe(false);

    // Depth controller bounds: evaluateDepthController range validation & throttle/halt branches
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: false, churnThrottleDepth1Rate: 2.0, cleanLandingsToRecover: 0 }),
      effectiveDepth: 2, consecutiveCleanLandings: 0,
      rollingWindow: [
        { seq: 1, pr: 1, kind: 'invalidated_churn', mergedChecksMinutes: 5, speculativeDepth: 2 },
        { seq: 2, pr: 2, kind: 'invalidated_churn', mergedChecksMinutes: 5, speculativeDepth: 2 },
      ],
    })).toMatchObject({ nextDepth: 1, reason: 'invalid_controller_thresholds' });
    const overCapWin = [
      { seq: 1, pr: 1, kind: 'landed' as const, mergedChecksMinutes: 100, speculativeDepth: 2 as const },
      { seq: 2, pr: 2, kind: 'invalidated_churn' as const, mergedChecksMinutes: 9999, speculativeDepth: 2 as const },
    ];
    expect(evaluateDepthController({ ...makeState({ coldStartWasteSafetyCapMin: 100, sustainedComputeBreachLimit: 3 }), rollingWindow: overCapWin, sustainedComputeBreachSlots: 3 })).toMatchObject({ nextDepth: 1, reason: 'sustained_wasted_compute_cap_halt', shouldHaltSustained: true });
    expect(evaluateDepthController({ ...makeState({ coldStartWasteSafetyCapMin: 100, sustainedComputeBreachLimit: 3 }), rollingWindow: overCapWin, sustainedComputeBreachSlots: 1 })).toMatchObject({ nextDepth: 1, reason: 'wasted_compute_cap_throttled', shouldHaltSustained: false });

    // red-team#8 & specialist-batched#8: evaluateCostAndFactorialAttribution invalid flakeRegime/arm/ciReuseHit & empty/NaN/unmatched
    expect(evaluateCostAndFactorialAttribution([]).withinEndToEndCeiling).toBe(false);
    const badRegime = evaluateCostAndFactorialAttribution([
      { prNumber: 1, prSideRunnerMin: 100, postMergePushRunnerMin: 10, ciReuseHitOnMasterPush: true, flakeRegime: 'existing_flake', arm: 'serial', latencyMinutes: 5 },
      { prNumber: 2, prSideRunnerMin: 100, postMergePushRunnerMin: 10, ciReuseHitOnMasterPush: true, flakeRegime: 'existing_flake', arm: 'depth2', latencyMinutes: 5 },
      { prNumber: 3, prSideRunnerMin: 9999, postMergePushRunnerMin: 10, ciReuseHitOnMasterPush: undefined as unknown as boolean, flakeRegime: 'bad_regime' as 'existing_flake', arm: 'depth2', latencyMinutes: 5 },
    ]);
    expect(badRegime.invalidRowsCount).toBe(1);
    expect(badRegime.withinEndToEndCeiling).toBe(false);
    expect(badRegime.ciReuseTotalObserved).toBe(2);

    // red-team#5, specialist-batched#5, red-team#14: rotation prefix lineage, case-insensitive REVERTED_POST_MERGE, landed=false + landed_clean, paired=true + not_yet_observed
    const lane2Hash = computeSha256Hex('lane-2-handoff-receipt-2026-12-18');
    const day1Lineage: WriterLineage = {
      schema_version: '1.0.0', lineage_type: 'SINGLE_WRITER_LINEAGE', repository: 'garrytan/gstack', ruleset_id: 14794978,
      epochs: [{ lane_number: 1, thread: 'LANE-212', issue: 'ISS-5040', status: 'active', active_from_utc: '2026-12-15T00:00:00Z', retired_at_utc: null }],
    };
    const day4Lineage: WriterLineage = {
      schema_version: '1.0.0', lineage_type: 'SINGLE_WRITER_LINEAGE', repository: 'garrytan/gstack', ruleset_id: 14794978,
      epochs: [
        { lane_number: 1, thread: 'LANE-212', issue: 'ISS-5040', status: 'retired', active_from_utc: '2026-12-15T00:00:00Z', retired_at_utc: '2026-12-18T00:00:00Z' },
        { lane_number: 2, thread: 'LANE-300', issue: 'ISS-6000', status: 'active', active_from_utc: '2026-12-18T00:00:00Z', retired_at_utc: null, predecessor_thread: 'LANE-212', predecessor_issue: 'ISS-5040', handoff_receipt_file: 'handoffs/lane-2.json', handoff_receipt_sha256: lane2Hash, handoff_receipt_sha256_prefix: lane2Hash.slice(0, 16) },
      ],
    };
    const day1Receipt = buildLiveShadowEventReceipt({
      repository: 'garrytan/gstack', prNumber: 5506, flakeRegime: 'improved_flake',
      observedAtUtc: '2026-12-16T01:00:00Z', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 10, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 10,
      speculativeDiscardedRunnerMin: 0, postMergeMasterRunnerMin: 1, uniqueJobIds: 4,
      ciReuseStatus: 'hit', ciReuseMissedReason: null, soleProtectedWriter: 'LANE-212', writerIssue: 'ISS-5040',
      laneNumber: 1, pairedSerialObservationPresent: true, landed: true, serialAction: 'merged',
      actualOutcome: 'landed_clean', mergeMethod: 'squash', decidedAtUtc: '2026-12-16T01:00:00Z',
      landedCommitSha: deterministicGitSha('c-day1'), actualLandedTreeSha: BASE_TREE,
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 0,
      speculativeCiExecuted: true, speculativeCiOutcome: 'pass', expectedSquashTreeSha: BASE_TREE,
      failClosedReason: null, divergenceClassification: 'exact_match', writerLineage: day1Lineage,
    });
    expect(validateLiveShadowEventReceipt(day1Receipt, { writerLineage: day4Lineage })).toEqual({ ok: true, errors: [] });
    // Forged post-retirement receipt with Day-1 inline lineage still fails closed
    const forgedLate = { ...day1Receipt, observed_at_utc: '2026-12-19T00:00:00Z', serial_decision: { ...day1Receipt.serial_decision, decided_at_utc: '2026-12-19T00:00:00Z' } };
    expect(validateLiveShadowEventReceipt(forgedLate, { writerLineage: day4Lineage }).ok).toBe(false);
    // specialist-batched#5: uppercase REVERTED_POST_MERGE and landed=false with landed_clean rejected
    expect(validateLiveShadowEventReceipt({ ...day1Receipt, serial_decision: { ...day1Receipt.serial_decision, actual_outcome: 'REVERTED_POST_MERGE' } }, { writerLineage: day4Lineage }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...day1Receipt, serial_decision: { ...day1Receipt.serial_decision, landed: false, action: 'held', actual_outcome: 'landed_clean', actual_landed_tree_sha: null, landed_commit_sha: null }, shadow_recommendation: { ...day1Receipt.shadow_recommendation, predicted_outcome: 'would_invalidate', expected_squash_tree_sha: null } }, { writerLineage: day4Lineage }).ok).toBe(false);
    // red-team#14: paired_serial_observation_present=true rejects not_yet_observed
    expect(validateLiveShadowEventReceipt({ ...day1Receipt, serial_decision: { ...day1Receipt.serial_decision, landed: false, action: 'not_yet_observed', actual_outcome: 'not_yet_observed', actual_landed_tree_sha: null, landed_commit_sha: null }, shadow_recommendation: { ...day1Receipt.shadow_recommendation, predicted_outcome: 'unknown', speculative_ci_executed: false, speculative_ci_outcome: 'unknown', unknown_preserved: true, expected_squash_tree_sha: null }, divergence_classification: 'safe_conservative_mismatch' }, { writerLineage: day4Lineage }).ok).toBe(false);
  });

  test('Pass-2 primitive fixes: POSIX_CLASSES prototype safety, actual_outcome landed symmetry, prefix inline lineage post-rotation authorization, RFC 3986 remote authority, and ID-bearing check-run fail-closed recency', () => {
    // Fix 1 (checks.ts:56): POSIX_CLASSES prototype keys must never throw TypeError or match
    for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      expect(() => matchGitGlobPathspec('a', `[[:${protoKey}:]]`)).not.toThrow();
      expect(matchGitGlobPathspec('a', `[[:${protoKey}:]]`)).toBe(false);
      expect(matchGitGlobPathspec('a', `[![:${protoKey}:]]`)).toBe(false);
    }
    // CONCLUSION_RANK prototype safety on unexpected runtime conclusion string
    const head = deterministicGitSha('p2-proto-recency');
    const protoConclusion = { name: 'CI', conclusion: 'toString' as CheckStatusRecord['conclusion'], integrationId: ID, headSha: head, startedAtMs: 1000 };
    const normalFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, startedAtMs: 1000 };
    expect(typeof compareCheckRunRecency(protoConclusion, normalFail)).toBe('number');
    expect(compareCheckRunRecency(protoConclusion, normalFail)).toBe(-compareCheckRunRecency(normalFail, protoConclusion));

    // Fix 2 (metrics.ts:415): full VALID_ACTUAL_OUTCOMES symmetry (held/deferred in NON_LANDED, reverted_post_merge in LANDED)
    const lane2Hash = computeSha256Hex('lane-2-handoff-p2-symmetry');
    const day1Lineage: WriterLineage = {
      schema_version: '1.0.0', lineage_type: 'SINGLE_WRITER_LINEAGE', repository: 'garrytan/gstack', ruleset_id: 14794978,
      epochs: [{ lane_number: 1, thread: 'LANE-212', issue: 'ISS-5040', status: 'active', active_from_utc: '2026-12-15T00:00:00Z', retired_at_utc: null }],
    };
    const day4Lineage: WriterLineage = {
      schema_version: '1.0.0', lineage_type: 'SINGLE_WRITER_LINEAGE', repository: 'garrytan/gstack', ruleset_id: 14794978,
      epochs: [
        { lane_number: 1, thread: 'LANE-212', issue: 'ISS-5040', status: 'retired', active_from_utc: '2026-12-15T00:00:00Z', retired_at_utc: '2026-12-18T00:00:00Z' },
        { lane_number: 2, thread: 'LANE-300', issue: 'ISS-6000', status: 'active', active_from_utc: '2026-12-18T00:00:00Z', retired_at_utc: null, predecessor_thread: 'LANE-212', predecessor_issue: 'ISS-5040', handoff_receipt_file: 'handoffs/lane-2.json', handoff_receipt_sha256: lane2Hash, handoff_receipt_sha256_prefix: lane2Hash.slice(0, 16) },
      ],
    };
    const baseLanded = buildLiveShadowEventReceipt({
      repository: 'garrytan/gstack', prNumber: 5510, flakeRegime: 'improved_flake',
      observedAtUtc: '2026-12-16T01:00:00Z', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 10, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 10,
      speculativeDiscardedRunnerMin: 0, postMergeMasterRunnerMin: 1, uniqueJobIds: 4,
      ciReuseStatus: 'hit', ciReuseMissedReason: null, soleProtectedWriter: 'LANE-212', writerIssue: 'ISS-5040',
      laneNumber: 1, pairedSerialObservationPresent: true, landed: true, serialAction: 'merged',
      actualOutcome: 'landed_clean', mergeMethod: 'squash', decidedAtUtc: '2026-12-16T01:00:00Z',
      landedCommitSha: deterministicGitSha('c-sym-1'), actualLandedTreeSha: BASE_TREE,
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 0,
      speculativeCiExecuted: true, speculativeCiOutcome: 'pass', expectedSquashTreeSha: BASE_TREE,
      failClosedReason: null, divergenceClassification: 'exact_match', writerLineage: day1Lineage,
    });
    // landed=true cannot pair with actual_outcome=held or deferred (or uppercase variants)
    for (const nonLandedOutcome of ['held', 'deferred', 'HELD', 'DEFERRED']) {
      const bad = validateLiveShadowEventReceipt({
        ...baseLanded,
        serial_decision: { ...baseLanded.serial_decision, actual_outcome: nonLandedOutcome },
        shadow_recommendation: { ...baseLanded.shadow_recommendation, predicted_outcome: 'would_invalidate' },
        divergence_classification: 'safe_conservative_mismatch',
      }, { writerLineage: day4Lineage });
      expect(bad.ok).toBe(false);
      expect(bad.errors.join(' ')).toContain('landed=true conflicts with actual_outcome=');
    }
    // landed=false cannot pair with actual_outcome=reverted_post_merge (or uppercase variant)
    for (const reverted of ['reverted_post_merge', 'REVERTED_POST_MERGE']) {
      const bad = validateLiveShadowEventReceipt({
        ...baseLanded,
        serial_decision: { ...baseLanded.serial_decision, landed: false, action: 'held', actual_outcome: reverted, actual_landed_tree_sha: null, landed_commit_sha: null },
        shadow_recommendation: { ...baseLanded.shadow_recommendation, predicted_outcome: 'would_invalidate', expected_squash_tree_sha: null },
        divergence_classification: 'safe_conservative_mismatch',
      }, { writerLineage: day4Lineage });
      expect(bad.ok).toBe(false);
      expect(bad.errors.join(' ')).toContain('landed=false conflicts with actual_outcome=reverted_post_merge');
    }
    // Positive controls: landed=true + reverted_post_merge (with safe_conservative_mismatch) and landed=false + held/deferred pass
    expect(validateLiveShadowEventReceipt({
      ...baseLanded,
      serial_decision: { ...baseLanded.serial_decision, landed: true, action: 'merged', actual_outcome: 'reverted_post_merge' },
      shadow_recommendation: { ...baseLanded.shadow_recommendation, predicted_outcome: 'would_invalidate' },
      divergence_classification: 'safe_conservative_mismatch',
    }, { writerLineage: day4Lineage })).toEqual({ ok: true, errors: [] });
    for (const nonLanded of ['held', 'deferred'] as const) {
      expect(validateLiveShadowEventReceipt({
        ...baseLanded,
        serial_decision: { ...baseLanded.serial_decision, landed: false, action: nonLanded, actual_outcome: nonLanded, actual_landed_tree_sha: null, landed_commit_sha: null },
        shadow_recommendation: { ...baseLanded.shadow_recommendation, predicted_outcome: 'would_hold_dependent', expected_squash_tree_sha: null },
        divergence_classification: 'exact_match',
      }, { writerLineage: day4Lineage })).toEqual({ ok: true, errors: [] });
    }

    // Fix 3 (metrics.ts:474): Day-1 strict-prefix inline lineage CANNOT validate a post-rotation Day-4 receipt authored by Epoch 2
    const day4Epoch2StalePrefix = buildLiveShadowEventReceipt({
      repository: 'garrytan/gstack', prNumber: 5511, flakeRegime: 'improved_flake',
      observedAtUtc: '2026-12-19T00:00:00Z', actualSpeculativeDepth: 2,
      prRequiredRunnerMin: 10, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 10,
      speculativeDiscardedRunnerMin: 0, postMergeMasterRunnerMin: 1, uniqueJobIds: 4,
      ciReuseStatus: 'hit', ciReuseMissedReason: null, soleProtectedWriter: 'LANE-300', writerIssue: 'ISS-6000',
      laneNumber: 2, handoffReceiptFile: 'handoffs/lane-2.json', handoffReceiptSha256Prefix: lane2Hash.slice(0, 16),
      pairedSerialObservationPresent: true, landed: true, serialAction: 'merged',
      actualOutcome: 'landed_clean', mergeMethod: 'squash', decidedAtUtc: '2026-12-19T00:00:00Z',
      landedCommitSha: deterministicGitSha('c-day4-ep2'), actualLandedTreeSha: BASE_TREE,
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 0,
      speculativeCiExecuted: true, speculativeCiOutcome: 'pass', expectedSquashTreeSha: BASE_TREE,
      failClosedReason: null, divergenceClassification: 'exact_match', writerLineage: day1Lineage,
    });
    const stalePrefixRes = validateLiveShadowEventReceipt(day4Epoch2StalePrefix, { writerLineage: day4Lineage });
    expect(stalePrefixRes.ok).toBe(false);
    expect(stalePrefixRes.errors.join(' ')).toContain('inline_lineage');
    // Exact rotation boundary (2026-12-18T00:00:00Z) also rejects Day-1 prefix inline lineage
    const exactBoundaryStale = {
      ...day4Epoch2StalePrefix,
      observed_at_utc: '2026-12-18T00:00:00Z',
      serial_decision: { ...day4Epoch2StalePrefix.serial_decision, decided_at_utc: '2026-12-18T00:00:00Z' },
    };
    expect(validateLiveShadowEventReceipt(exactBoundaryStale, { writerLineage: day4Lineage }).ok).toBe(false);
    // Positive control: same Day-4 Epoch-2 receipt with full day4Lineage passes; pre-rotation Day-1 receipt with day1Lineage passes
    expect(validateLiveShadowEventReceipt({ ...day4Epoch2StalePrefix, writer_lineage: day4Lineage }, { writerLineage: day4Lineage })).toEqual({ ok: true, errors: [] });
    expect(validateLiveShadowEventReceipt(baseLanded, { writerLineage: day4Lineage })).toEqual({ ok: true, errors: [] });

    // Crypto note :59: RFC 3986 authority boundary [^/?#]+@ preserves query/fragment @ while stripping multi-@ userinfo
    expect(normalizeRepoRemoteUrl('https://example.com?email=a@b.com')).toBe('https://example.com?email=a@b.com');
    expect(normalizeRepoRemoteUrl('https://example.com#user@host')).toBe('https://example.com#user@host');
    expect(normalizeRepoRemoteUrl(['https://', 'tok1@tok2', '@github.com/GarryTan/GStack.git'].join(''))).toBe('https://github.com/garrytan/gstack');

    // Crypto note :172: ID'd failure with completedAtMs-only or higher-ID green without startedAtMs fails closed
    const idFailEndOnly: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 100, completedAtMs: 5000 };
    const idFailWithStart: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 100, startedAtMs: 5000 };
    const idGreenEarlierStart: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 200, startedAtMs: 4000 };
    const idGreenLaterStart: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 200, startedAtMs: 6000 };
    const idGreenNoStart: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 200 };
    const idFailNoTs: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 100 };
    for (const pair of [[idFailEndOnly, idGreenEarlierStart], [idGreenEarlierStart, idFailEndOnly]]) {
      expect(selectLatestCheckRunsByName(pair, head).get('CI')!.conclusion).toBe('failure');
    }
    for (const pair of [[idFailEndOnly, idGreenNoStart], [idGreenNoStart, idFailEndOnly]]) {
      expect(selectLatestCheckRunsByName(pair, head).get('CI')!.conclusion).toBe('failure');
    }
    for (const pair of [[idFailWithStart, idGreenNoStart], [idGreenNoStart, idFailWithStart]]) {
      expect(selectLatestCheckRunsByName(pair, head).get('CI')!.conclusion).toBe('failure');
    }
    for (const pair of [[idFailEndOnly, idGreenLaterStart], [idGreenLaterStart, idFailEndOnly]]) {
      expect(selectLatestCheckRunsByName(pair, head).get('CI')!.conclusion).toBe('success');
    }
    // p1/red-team#1: untimestamped ID-bearing failure/pending fails closed against higher-ID green (with or without startedAtMs)
    const idPendingNoTs: CheckStatusRecord = { name: 'CI', conclusion: 'pending', integrationId: ID, headSha: head, checkRunId: 100 };
    for (const bad of [idFailNoTs, idPendingNoTs]) {
      for (const green of [idGreenNoStart, idGreenLaterStart]) {
        expect(selectLatestCheckRunsByName([bad, green], head, ID).get('CI')!.conclusion).toBe(bad.conclusion);
        expect(selectLatestCheckRunsByName([green, bad], head, ID).get('CI')!.conclusion).toBe(bad.conclusion);
      }
    }
    // Positive control: strictly newer startedAtMs green rerun supersedes timestamped ID-bearing failure
    const idFailEarlierStart: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: head, checkRunId: 100, startedAtMs: 1000, completedAtMs: 2000 };
    expect(selectLatestCheckRunsByName([idFailEarlierStart, idGreenLaterStart], head, ID).get('CI')!.conclusion).toBe('success');
    expect(selectLatestCheckRunsByName([idGreenLaterStart, idFailEarlierStart], head, ID).get('CI')!.conclusion).toBe('success');

    // Coverage hardening: computeRequiredChecksDigest cross-integration isolation & evaluateDepthController threshold invariants
    const d1 = computeRequiredChecksDigest(
      ['verify'], ID,
      [{ name: 'verify', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 100 }],
      [], [], head,
    );
    const d2 = computeRequiredChecksDigest(
      ['verify'], ID,
      [
        { name: 'verify', conclusion: 'success', integrationId: ID, headSha: head, checkRunId: 100 },
        { name: 'verify', conclusion: 'failure', integrationId: 99999, headSha: head, checkRunId: 200 },
      ],
      [], [], head,
    );
    expect(d2).toBe(d1);
    expect(evaluateDepthController({
      ...makeState({ churnThrottleDepth2Rate: 0.6, churnThrottleDepth1Rate: 0.4 }),
    })).toMatchObject({ nextDepth: 1, reason: 'invalid_controller_thresholds' });
    expect(evaluateDepthController({
      ...makeState(),
      consecutiveCleanLandings: -1,
    })).toMatchObject({ nextDepth: 1, reason: 'invalid_controller_thresholds' });
  });

  test('Pass-1 review fixes: RFC 3986/WHATWG repo-key boundary, required freeze timestamps, TrainState admission latches, Git :(glob) wildmatch parity, and branch-coverage regressions', () => {
    // p1/specialist-batched#1: query, fragment, and backslash @github.com URLs cannot spoof repo identity keys
    const gstackKey = computeRepoIdentityKey('garrytan/gstack');
    for (const spoof of [
      'https://evil.com?x=@github.com/garrytan/gstack',
      'https://evil.com#x=@github.com/garrytan/gstack',
      'https://evil.com\\@github.com/garrytan/gstack',
    ]) {
      expect(computeRepoIdentityKey(spoof)).not.toBe(gstackKey);
      expect(normalizeRepoRemoteUrl(spoof)).not.toBe('https://github.com/garrytan/gstack');
    }

    // FreezeRecord timestamps: validateFreezeRecord fails closed when created_at/updated_at missing or inverted
    const recMissingCreated = {
      schema: 1, kind: 'freeze', repo_key: gstackKey, train: 't1', main: { sha: BASE_SHA }, reason: 'red',
      cleared_at: '1970-01-01T00:00:00Z', cleared_by: 'op', updated_at: '2026-12-15T12:00:00Z',
    };
    expect(validateFreezeRecord(recMissingCreated).ok).toBe(false);
    expect(isFreezeRecordActive(recMissingCreated)).toBe(true);
    const recMissingUpdated = {
      schema: 1, kind: 'freeze', repo_key: gstackKey, train: 't1', main: { sha: BASE_SHA }, reason: 'red',
      created_at: '2026-12-15T12:00:00Z', cleared_at: '2026-12-15T13:00:00Z', cleared_by: 'op',
    };
    expect(validateFreezeRecord(recMissingUpdated).ok).toBe(false);
    expect(isFreezeRecordActive(recMissingUpdated)).toBe(true);
    const recInvertedUpdated = {
      ...recMissingUpdated, updated_at: '2026-12-15T11:00:00Z',
    };
    expect(validateFreezeRecord(recInvertedUpdated).ok).toBe(false);
    expect(isFreezeRecordActive(recInvertedUpdated)).toBe(true);

    // Admission & live CAS validation: evaluateAdmission and validateLiveCandidateAdmission enforce TrainState safety latches
    const readyCand = makeCandidate({ pr: 880, headSha: deterministicGitSha('latch-cand') });
    const baseState = makeState();
    const activeFreeze = {
      schema: 1 as const, kind: 'freeze' as const, repo_key: gstackKey, train: 't1',
      merged: [], unmerged: [], main: { sha: BASE_SHA }, reason: 'mismatch', backstop: null, repair: null,
      created_at: '2026-12-15T10:00:00Z', cleared_at: null, cleared_by: null, updated_at: '2026-12-15T10:00:00Z',
    };
    const frozenLockState: TrainState = { ...baseState, writerLock: { ...baseState.writerLock, phase: 'freeze' } };
    const frozenRecState: TrainState = { ...baseState, freezeRecord: activeFreeze };
    const uncertainState: TrainState = { ...baseState, identityUncertain: true };
    const haltedState: TrainState = { ...baseState, halted: true };
    const disabledState: TrainState = makeState({ trainEnabled: false });
    expect(evaluateAdmission(readyCand, frozenLockState, [])).toMatchObject({ admitted: false, mode: 'refused', code: 'TRAIN_LOCK_FROZEN' });
    expect(evaluateAdmission(readyCand, frozenRecState, [])).toMatchObject({ admitted: false, mode: 'refused', code: 'TRAIN_LOCK_FROZEN' });
    expect(evaluateAdmission(readyCand, uncertainState, [])).toMatchObject({ admitted: false, mode: 'serial_fallback', code: 'TRAIN_IDENTITY_UNCERTAIN' });
    expect(evaluateAdmission(readyCand, haltedState, [])).toMatchObject({ admitted: false, mode: 'refused', code: 'TRAIN_ADMISSION_REFUSED' });
    expect(evaluateAdmission(readyCand, disabledState, [])).toMatchObject({ admitted: false, mode: 'serial_fallback', code: 'TRAIN_ADMISSION_REFUSED' });
    expect(validateLiveCandidateAdmission(880, readyCand, frozenLockState, false)).toBe('live_candidate_train_frozen');
    expect(validateLiveCandidateAdmission(880, readyCand, frozenRecState, false)).toBe('live_candidate_train_frozen');
    expect(validateLiveCandidateAdmission(880, readyCand, uncertainState, false)).toBe('live_candidate_identity_uncertain');
    expect(validateLiveCandidateAdmission(880, readyCand, haltedState, false)).toBe('live_candidate_train_halted');
    expect(validateLiveCandidateAdmission(880, readyCand, disabledState, false)).toBe('live_candidate_train_disabled');

    // Git :(glob) wildmatch(WM_PATHNAME) & pathspec parity: Git :(glob) wildmatch(WM_PATHNAME) & pathspec parity
    expect(matchGitGlobPathspec('src/app.ts', '.')).toBe(true);
    expect(matchGitGlobPathspec('src/app.ts', './')).toBe(true);
    expect(matchGitGlobPathspec('src/app.ts', 'src/.')).toBe(true);
    expect(matchGitGlobPathspec('solo', 'solo/.')).toBe(false);
    expect(matchGitGlobPathspec('a/b/c.txt', 'a/./b/c.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b/c.txt', 'a//b//c.txt')).toBe(true);
    expect(matchGitGlobPathspec('eval-2026/sub/f.json', 'eval-**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-x.json', 'eval-**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-2026/f.json', 'eval-**')).toBe(true);
    expect(matchGitGlobPathspec('eval-2026/f.json', 'eval-**.json')).toBe(false);
    expect(matchGitGlobPathspec('eval-x.json', 'eval-**.json')).toBe(true);
    expect(matchGitGlobPathspec('a/b1/d/e.txt', 'a/b**')).toBe(true);
    expect(matchGitGlobPathspec('a/b1/d/e.txt', 'a/b**/e.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/be.txt', 'a/b**/e.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b1e.txt', 'a/b**/e.txt')).toBe(false);
    expect(matchGitGlobPathspec('dir/file]1.txt', 'dir/file[\\]]1.txt')).toBe(true);
    expect(matchGitGlobPathspec('dir/file-1.txt', 'dir/file[a\\-z]1.txt')).toBe(true);
    expect(matchGitGlobPathspec('dir/filem1.txt', 'dir/file[a\\-z]1.txt')).toBe(false);
    expect(matchGitGlobPathspec('dir/filez1.txt', 'dir/file[z-a]1.txt')).toBe(true);
    expect(matchGitGlobPathspec('dir/file.txt', 'dir/file\\.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b.txt', 'a[!x]b.txt')).toBe(false);
    expect(matchGitGlobPathspec('solo', 'solo**/')).toBe(true);
    expect(matchGitGlobPathspec('dir/a.txt', 'dir/*.txt/')).toBe(false);
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: ['.'] })).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['eval-2026/sub/f.json'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: ['eval-**/*.json'] })).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['dir/file.txt'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: ['dir/file\\.txt'] })).toBe('merge');

    // Test-only branch-coverage regressions (branch coverage)
    const covHead = deterministicGitSha('cov-head');
    const covTree = deterministicGitSha('cov-tree');
    const covChecks = makeChecks(DEFAULT_RULESET_24519255_CHECKS, covHead);
    const covTierB = makeChecks(DEFAULT_TIER_B_CHECKS, covHead);
    const covDigest = computeRequiredChecksDigest(DEFAULT_RULESET_24519255_CHECKS, ID, covChecks, DEFAULT_TIER_B_CHECKS, covTierB, covHead);
    const covProof = {
      baseSha: BASE_SHA, orderedAncestors: [], prHeadSha: covHead, expectedLandedTreeSha: covTree,
      mergeMethod: 'squash' as const, workflowEnvDigest: WF_DIGEST, requiredChecksDigest: covDigest,
    };
    const covLive = {
      baseSha: BASE_SHA, orderedAncestors: [], prHeadSha: covHead, expectedLandedTreeSha: covTree,
      mergeMethod: 'squash' as const, workflowEnvDigest: WF_DIGEST, requiredChecks: covChecks,
      tierBChecks: covTierB, paginationComplete: true, joblessFailedWorkflowRuns: 0,
      openReviewFindingsCount: 0, speculativeOutcome: 'pass' as const, reviewApproved: true,
    };
    expect(verifySixTupleBinding(covProof, covLive, DEFAULT_REPO_POLICY).ok).toBe(true);
    expect(verifySixTupleBinding(covProof, { ...covLive, orderedAncestors: [{ pr: 1, headSha: covHead, expectedLandedTreeSha: covTree, mergeMethod: 'squash' }] }, DEFAULT_REPO_POLICY).ok).toBe(false);
    expect(verifySixTupleBinding(covProof, { ...covLive, prHeadSha: deterministicGitSha('other-head') }, DEFAULT_REPO_POLICY).ok).toBe(false);
    expect(verifySixTupleBinding(covProof, { ...covLive, reviewApproved: false }, DEFAULT_REPO_POLICY).ok).toBe(false);
    expect(verifySixTupleBinding(covProof, { ...covLive, openReviewFindingsCount: 2 }, DEFAULT_REPO_POLICY).ok).toBe(false);
    expect(verifySixTupleBinding(covProof, { ...covLive, mergeMethod: 'merge' }, DEFAULT_REPO_POLICY).ok).toBe(false);
    expect(verifySixTupleBinding(covProof, { ...covLive, paginationComplete: false }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_IDENTITY_UNCERTAIN');
    expect(verifySixTupleBinding(covProof, { ...covLive, joblessFailedWorkflowRuns: 1 }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(verifySixTupleBinding({ ...covProof, requiredChecksDigest: 'f'.repeat(64) }, covLive, DEFAULT_REPO_POLICY).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(verifySixTupleBinding(covProof, { ...covLive, speculativeOutcome: 'fail' }, DEFAULT_REPO_POLICY).ok).toBe(false);

    // Multi-failure selection helpers (moreConstrainingOtherFailure & moreRecentBadStart)
    const gLate: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: covHead, checkRunId: 300, startedAtMs: 5000 };
    const fEnd3: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: covHead, completedAtMs: 3000 };
    const fEnd4: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: covHead, completedAtMs: 4000 };
    const fNoTs: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: covHead };
    const fStart2: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: covHead, startedAtMs: 2000 };
    const fStart6: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: covHead, startedAtMs: 6000 };
    expect(selectLatestCheckRunsByName([fEnd3, fNoTs, gLate], covHead, ID).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([fNoTs, fEnd3, gLate], covHead, ID).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([fEnd3, fEnd4, gLate], covHead, ID).get('CI')!.conclusion).toBe('success');
    expect(selectLatestCheckRunsByName([fStart2, fStart6, gLate], covHead, ID).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([fStart6, fStart2, gLate], covHead, ID).get('CI')!.conclusion).toBe('failure');

    // Authority proof-vs-serial mismatch, epoch lane/handoff mismatch, and out-of-bounds recommended_slot_index
    const lin = makeLineage();
    const rcpt = buildLiveShadowEventReceipt({
      repository: 'garrytan/gbrain', prNumber: 12700, observedAtUtc: '2026-12-15T12:00:00Z',
      flakeRegime: 'existing_flake', actualSpeculativeDepth: 1,
      prRequiredRunnerMin: 50, prRetryRunnerMin: 0, speculativeUsefulRunnerMin: 10, speculativeDiscardedRunnerMin: 0,
      postMergeMasterRunnerMin: 20, uniqueJobIds: 4, ciReuseStatus: 'hit', ciReuseMissedReason: null,
      soleProtectedWriter: 'LANE-102', writerIssue: 'ISS-202', serialAction: 'merged',
      actualOutcome: 'landed_clean', landed: true, landedCommitSha: deterministicGitSha('cov-c'),
      actualLandedTreeSha: covTree, mergeMethod: 'squash', decidedAtUtc: '2026-12-15T12:00:00Z',
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 0, speculativeCiExecuted: true,
      speculativeCiOutcome: 'pass', expectedSquashTreeSha: covTree, failClosedReason: null,
      divergenceClassification: 'exact_match', writerLineage: lin,
    });
    expect(validateLiveShadowEventReceipt(rcpt, { defaultLineage: lin })).toEqual({ ok: true, errors: [] });
    expect(validateLiveShadowEventReceipt({
      ...rcpt,
      zero_shadow_merge_authority_proof: { ...rcpt.zero_shadow_merge_authority_proof, sole_protected_writer: 'LANE-101' },
    }, { defaultLineage: lin }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...rcpt,
      serial_decision: { ...rcpt.serial_decision, lane_number: 1, handoff_receipt_file: 'wrong.json' },
    }, { defaultLineage: lin }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...rcpt,
      shadow_recommendation: { ...rcpt.shadow_recommendation, recommended_slot_index: 1 },
    }, { defaultLineage: lin }).ok).toBe(false);

    // Churn >50% & >35% throttles, evicted/spec_unknown/invalidated_author rolling kinds, and depth2-only missing_matched_serial
    const mMix = computeRollingMetrics([
      { seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 100, speculativeDepth: 2 },
      { seq: 2, pr: 2, kind: 'evicted_failed', mergedChecksMinutes: 10, speculativeDepth: 2 },
      { seq: 3, pr: 3, kind: 'spec_unknown', mergedChecksMinutes: 5, speculativeDepth: 2 },
      { seq: 4, pr: 4, kind: 'invalidated_author', mergedChecksMinutes: 5, speculativeDepth: 2 },
    ], defaultTrainConfig({ sampleFloor: 1 }));
    expect(mMix.evictedCount).toBe(1);
    expect(mMix.unknownCount).toBe(1);
    expect(mMix.wastedSpecCiMinutes).toBe(20);
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: false, sampleFloor: 1, wastedComputeCapRatio: 10 }),
      effectiveDepth: 3,
      rollingWindow: [
        { seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 3 },
        { seq: 2, pr: 2, kind: 'invalidated_churn', mergedChecksMinutes: 1, speculativeDepth: 3 },
        { seq: 3, pr: 3, kind: 'evicted_conflict', mergedChecksMinutes: 1, speculativeDepth: 3 },
      ],
    })).toMatchObject({ nextDepth: 1, reason: 'churn_rate_above_50pct' });
    expect(evaluateDepthController({
      ...makeState({ configuredMaxDepth: 3, shadowOnly: false, sampleFloor: 1, wastedComputeCapRatio: 10 }),
      effectiveDepth: 3,
      rollingWindow: [
        { seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 3 },
        { seq: 2, pr: 2, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 3 },
        { seq: 3, pr: 3, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 3 },
        { seq: 4, pr: 4, kind: 'invalidated_churn', mergedChecksMinutes: 1, speculativeDepth: 3 },
        { seq: 5, pr: 5, kind: 'evicted_failed', mergedChecksMinutes: 1, speculativeDepth: 3 },
      ],
    })).toMatchObject({ nextDepth: 2, reason: 'churn_rate_above_35pct' });
    const unmatched = evaluateCostAndFactorialAttribution([
      { prNumber: 1, prSideRunnerMin: 100, postMergePushRunnerMin: 10, ciReuseHitOnMasterPush: true, flakeRegime: 'existing_flake', arm: 'depth2', latencyMinutes: 5 },
    ]);
    expect(unmatched.byFlakeRegime.existing_flake.status).toBe('missing_matched_serial');
    expect(unmatched.withinEndToEndCeiling).toBe(false);
  });
});

describe('Shared URL canonicalization, Git wildmatch parity, and complete TrainState latches', () => {
  test('shared normalizeRemoteUrl and normalizeRepoRemoteUrl stay byte-identical across @-userinfo, SCP, file://, numeric segments, and whitespace smuggling', () => {
    const canonical = 'https://github.com/garrytan/gstack';
    const gstackKey = computeRepoIdentityKey('garrytan/gstack');
    const validUrls = [
      'https://github.com/garrytan/gstack',
      'https://github.com/garrytan/gstack.git',
      'https://git.capy.ai/garrytan/gstack.git/',
      'git@github.com:garrytan/gstack.git',
      'git@github.com:/garrytan/gstack.git',
      'github.com:garrytan/gstack.git',
      'ssh://git@ssh.github.com:443/garrytan/gstack.git',
      'git://github.com/garrytan/gstack.git',
      'git+ssh://git@github.com/garrytan/gstack.git',
      ['https://', 'user:p@ss', '@github.com/garrytan/gstack.git'].join(''),
      ['https://', 'u@corp.example:tok@2', '@github.com/GarryTan/GStack.git'].join(''),
      'http://www.github.com/GarryTan/GStack',
    ];
    for (const u of validUrls) {
      expect(normalizeRemoteUrl(u)).toBe(canonical);
      expect(normalizeRepoRemoteUrl(u)).toBe(canonical);
      expect(computeRepoIdentityKey(u)).toBe(gstackKey);
    }

    const gitlabWithAt = ['https://', 'user:p@ss', '@gitlab.com/acme/widget.git'].join('');
    expect(normalizeRemoteUrl(gitlabWithAt)).toBe('https://gitlab.com/acme/widget');
    expect(normalizeRepoRemoteUrl(gitlabWithAt)).toBe('https://gitlab.com/acme/widget');

    const spoofs = [
      'evil.com:x@github.com/garrytan/gstack',
      'evil.com:git@github.com:garrytan/gstack.git',
      'file://github.com/garrytan/gstack',
      'file:///github.com/garrytan/gstack',
      'ftp://github.com/garrytan/gstack',
      'javascript://github.com/garrytan/gstack',
      'git@github.com:12345/garrytan/gstack.git',
      'github.com:443/garrytan/gstack.git',
      'https://evil.com\t@github.com/garrytan/gstack',
      'https://evil.com\n@github.com/garrytan/gstack',
      'https://evil.com @github.com/garrytan/gstack',
      'https://evil.com?x=@github.com/garrytan/gstack',
      'https://evil.com#@github.com/garrytan/gstack',
      'https://evil.com\\@github.com/garrytan/gstack',
      'https://evil.com/@github.com/garrytan/gstack',
      'https://github.com/garrytan/gstack?foo=1',
      'https://github.com/garrytan/gstack#frag',
      'https://github.com/garrytan/gstack/.git',
      'https://github.com/garrytan/.git',
      'https://github.com/garrytan/..',
      'https://github.com/../gstack',
      'https://github.com:0/garrytan/gstack',
      'https://github.com:0443/garrytan/gstack',
      'https://github.com:99999/garrytan/gstack',
      'https://github.com//garrytan/gstack',
      'git@github.com://garrytan/gstack.git',
      'git@github.com::garrytan/gstack.git',
      'github.com/garrytan/gstack',
      'git@github.com/garrytan/gstack',
      'garrytan/..',
      'garrytan/.git',
      'garrytan/gstack/.git',
    ];
    for (const s of spoofs) {
      expect(normalizeRemoteUrl(s)).not.toBe(canonical);
      expect(normalizeRepoRemoteUrl(s)).not.toBe(canonical);
      expect(computeRepoIdentityKey(s)).not.toBe(gstackKey);
      expect(normalizeRepoRemoteUrl(s)).toBe(normalizeRemoteUrl(s));
    }
  });

  test('matchGitGlobPathspec enforces nowildcard_len + slash-boundary **, 3-state WM_ABORT_ALL brackets, and fail-closed resolveMergeMethod', () => {
    expect(matchGitGlobPathspec('a/x/c2', 'a/*/c**')).toBe(true);
    expect(matchGitGlobPathspec('a/x/cc', 'a/*/c**')).toBe(true);
    expect(matchGitGlobPathspec('a/b/c.txt', 'a/*/c**')).toBe(true);
    expect(matchGitGlobPathspec('a/x/c/d.txt', 'a/*/c**')).toBe(false);
    expect(matchGitGlobPathspec('a/x/c1/d.txt', 'a/*/c**')).toBe(false);

    expect(matchGitGlobPathspec('eval-1/f.json', 'eval-[0-9]**/f.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-1x/f.json', 'eval-[0-9]**/f.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-2026/f.json', 'eval-[0-9]**/f.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-1/sub/f.json', 'eval-[0-9]**/f.json')).toBe(false);
    expect(matchGitGlobPathspec('eval-1x/sub/f.json', 'eval-[0-9]**/f.json')).toBe(false);

    expect(matchGitGlobPathspec('a/b/d.txt', 'a/[b]**/d.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b1/d.txt', 'a/[b]**/d.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b/x/d.txt', 'a/[b]**/d.txt')).toBe(false);

    expect(matchGitGlobPathspec('eval-1/f.json', 'eval\\-**/f.json')).toBe(true);
    expect(matchGitGlobPathspec('eval-1/sub/f.json', 'eval\\-**/f.json')).toBe(false);
    expect(matchGitGlobPathspec('eval-1/f.json', 'eval\\-**')).toBe(false);

    expect(matchGitGlobPathspec('a/b/c/d.txt', 'a/*/**/d.txt')).toBe(true);
    expect(matchGitGlobPathspec('a/b/x/d.txt', 'a/**/**/d.txt')).toBe(true);

    expect(matchGitGlobPathspec('a/x/f', 'a/[![:word:]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[[:word:]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[![:alphanum:]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[![::]]/f')).toBe(false);

    expect(matchGitGlobPathspec('a/x/f', 'a/?/f')).toBe(true);
    expect(matchGitGlobPathspec('a/xy/f', 'a/?/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[!a-z/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[a-z\\]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[![:alpha:]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/b', 'a/b\\')).toBe(false);
    expect(matchGitGlobPathspec('a/a]/f', 'a/[[=a=]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/a/f', 'a/[[=a=]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x]/f', 'a/[![=a=]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/x/f', 'a/[![=a=]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/a]/f', 'a/[[.a.]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/x]/f', 'a/[![.a.]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/a]/f', 'a/[a-[:digit:]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/a/f', 'a/[a-[:digit:]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/]/f', 'a/[]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/]/f', 'a/[!]]/f')).toBe(false);
    expect(matchGitGlobPathspec('a/x/f', 'a/[!]]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/-/f', 'a/[[:digit:]-z]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/1/f', 'a/[[:digit:]-z]/f')).toBe(true);
    expect(matchGitGlobPathspec('a/a/f', 'a/[[:digit:]-z]/f')).toBe(false);

    const invalidPatterns = [
      '', '   ', ' evals/**', 'evals/** ', ':(glob)evals/**', ':/evals', ':(exclude)src/**',
      '/abs', '../x', 'a/../b', 'a\\..\\b', 'a\0b', 'a\nb', 'a\rb', 'a'.repeat(257),
    ];
    for (const bad of invalidPatterns) {
      expect(isValidMergeCommitPathspec(bad)).toBe(false);
      expect(landPolicyErrors({ merge_commit_paths: [bad] }).map((e) => e.path)).toContain('land.merge_commit_paths');
      expect(matchGitGlobPathspec('src/app.ts', bad)).toBe(false);
      expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: [bad] })).toBe('merge');
    }
    const overLimit = Array.from({ length: 65 }, (_, i) => `dir-${i}/**`);
    expect(isValidMergeCommitPaths(overLimit)).toBe(false);
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: overLimit })).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: [] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: ['evals/**'] })).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['../escape.ts'] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: ['evals/**'] })).toBe('merge');
  });

  test('differential parity: matchGitGlobPathspec and resolveMergeMethod match live git diff --name-only / landMethod across tricky pathspecs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-train-glob-parity-'));
    try {
      const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
      const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 30_000, env });
      expect(git('init', '-q').status).toBe(0);
      fs.writeFileSync(path.join(dir, 'base.txt'), '0\n');
      expect(git('add', '-A').status).toBe(0);
      expect(git('commit', '-q', '-m', 'base').status).toBe(0);
      const base = git('rev-parse', 'HEAD').stdout.trim();

      const cases: readonly { readonly file: string; readonly pattern: string }[] = [
        { file: 'a/x/c/d.txt', pattern: 'a/*/c**' },
        { file: 'a/x/c2', pattern: 'a/*/c**' },
        { file: 'eval-1/f.json', pattern: 'eval-[0-9]**/f.json' },
        { file: 'eval-1/sub/f.json', pattern: 'eval-[0-9]**/f.json' },
        { file: 'a/b/d.txt', pattern: 'a/[b]**/d.txt' },
        { file: 'a/b/x/d.txt', pattern: 'a/[b]**/d.txt' },
        { file: 'a/x/f', pattern: 'a/[![:word:]]/f' },
        { file: 'a/x/f', pattern: 'a/[![:digit:]]/f' },
        { file: 'a/1/f', pattern: 'a/[[:digit:]]/f' },
        { file: 'a/a]/f', pattern: 'a/[[=a=]]/f' },
        { file: 'a/x]/f', pattern: 'a/[![=a=]]/f' },
        { file: 'eval-1/sub/f.json', pattern: 'eval-**/*.json' },
        { file: 'eval-1/sub/f.json', pattern: 'eval-**' },
        { file: 'eval-1/sub/f.json', pattern: 'eval-**.json' },
        { file: 'eval-1/f.json', pattern: 'eval\\-**/f.json' },
        { file: 'eval-1/sub/f.json', pattern: 'eval\\-**/f.json' },
        { file: 'solo', pattern: 'solo**/' },
        { file: 'solo', pattern: 'solo/.' },
        { file: 'src/app.ts', pattern: '.' },
        { file: 'src/app.ts', pattern: 'src/.' },
        { file: 'src/app.ts', pattern: '/abs' },
        { file: 'src/app.ts', pattern: '../x' },
        { file: 'a/c.txt', pattern: 'a/**\\/c.txt' },
        { file: 'a/x/c.txt', pattern: 'a/**\\/c.txt' },
        { file: 'a/x/y/c.txt', pattern: 'a/**\\/c.txt' },
        { file: 'a/x/y/z/c.txt', pattern: '**\\/c.txt' },
        { file: 'a/c.txt', pattern: 'a\\/**/c.txt' },
        { file: 'a/x/y/c.txt', pattern: 'a\\/**\\/c.txt' },
        { file: 'a/x/y/c.txt', pattern: 'a/\\**/c.txt' },
        { file: 'a/x/y/c.txt', pattern: 'a/**\\/' },
        { file: 'a/x1/y/z/c.txt', pattern: 'a/x*/y**/c.txt' },
        { file: 'a/x1/y2/c.txt', pattern: 'a/x*/y**/c.txt' },
        { file: 'a/x1/y/z/c.txt', pattern: 'a/x**\\/c.txt' },
        { file: 'a/foobar', pattern: 'a/foo\\bar' },
        { file: 'a/foo*', pattern: 'a/foo\\*' },
        { file: 'docs/café.md', pattern: 'docs/caf??.md' },
        { file: 'docs/café.md', pattern: 'docs/caf?.md' },
        { file: 'a/é/c', pattern: 'a/[!0-9][!0-9]/c' },
        { file: 'a/é/c', pattern: 'a/[!0-9]/c' },
        { file: 'a/🚀/c', pattern: 'a/????/c' },
        { file: 'a/🚀/c', pattern: 'a/??/c' },
        { file: 'a/β/c', pattern: 'a/[α-ω]/c' },
        { file: 'a/]/f', pattern: 'a/[Z-\\]]/f' },
        { file: 'a/!/f', pattern: 'a/[\\!a]/f' },
        { file: 'a/:/f', pattern: 'a/[[:a]/f' },
      ];
      let branchIdx = 0;
      for (const { file, pattern } of cases) {
        const b = `case-${branchIdx++}`;
        expect(git('checkout', '-q', '-B', b, base).status).toBe(0);
        const target = path.join(dir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, `content-${branchIdx}\n`);
        expect(git('add', '-A').status).toBe(0);
        expect(git('commit', '-q', '-m', `add ${file}`).status).toBe(0);
        const pin = git('rev-parse', 'HEAD').stdout.trim();
        const gitRes = landMethod(dir, { history: 'no-rewrite', land: { merge_commit_paths: [pattern] } }, base, pin);
        const tsMethod = resolveMergeMethod({ touchedFiles: [file] }, { ...DEFAULT_REPO_POLICY, mergeCommitPaths: [pattern] });
        expect(tsMethod).toBe(gitRes.method);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('shared TrainState safety latches block admission, live CAS, freeze check, and depth controller consistently', () => {
    const baseState = makeState({ configuredMaxDepth: 3, shadowOnly: false });
    const cand = makeCandidate({ pr: 910, headSha: deterministicGitSha('latch-all') });

    expect(checkTrainStateSafetyLatches(baseState)).toBeNull();
    expect(evaluateAdmission(cand, baseState, [])).toEqual({ admitted: true, mode: 'speculative' });
    expect(validateLiveCandidateAdmission(910, cand, baseState, false)).toBeNull();
    const soleLockState: TrainState = {
      ...baseState,
      writerLock: { ...baseState.writerLock, held: true, ownerLaneId: baseState.policy.soleWriterId, phase: 'between', pendingOp: null },
    };
    expect(checkTrainStateSafetyLatches(soleLockState)).toBeNull();
    expect(evaluateAdmission(cand, soleLockState, [])).toEqual({ admitted: true, mode: 'speculative' });
    expect(validateLiveCandidateAdmission(910, cand, soleLockState, false)).toBeNull();

    const pendingOp = {
      opId: 'op-1', pr: 909, headSha: deterministicGitSha('pending-h'), baseSha: BASE_SHA,
      expectedLandedTreeSha: BASE_TREE, mergeMethod: 'squash' as const, writerId: baseState.policy.soleWriterId, startedAtMs: 1_700_000_000_000,
    };

    const blockedCases: readonly { readonly label: string; readonly state: TrainState; readonly expectFrozen: boolean; readonly expectedCode: TrainErrorCode }[] = [
      { label: 'fallbackMode=serial', state: { ...baseState, fallbackMode: 'serial' }, expectFrozen: false, expectedCode: 'TRAIN_ADMISSION_REFUSED' },
      { label: 'fallbackMode=frozen', state: { ...baseState, fallbackMode: 'frozen' }, expectFrozen: true, expectedCode: 'TRAIN_LOCK_FROZEN' },
      { label: 'rollbackTriggersFired', state: { ...baseState, rollbackTriggersFired: ['LANDED_TREE_MISMATCH'] }, expectFrozen: false, expectedCode: 'TRAIN_ADMISSION_REFUSED' },
      { label: 'activeReleaseBarrierPr', state: { ...baseState, activeReleaseBarrierPr: 900 }, expectFrozen: false, expectedCode: 'TRAIN_RELEASE_BARRIER_ACTIVE' },
      { label: 'writerLock.pendingOp', state: { ...baseState, writerLock: { ...baseState.writerLock, pendingOp } }, expectFrozen: false, expectedCode: 'TRAIN_WRITER_LOCK_HELD' },
      { label: 'foreign writerLock.held', state: { ...baseState, writerLock: { ...baseState.writerLock, held: true, ownerLaneId: 'rogue-writer' } }, expectFrozen: false, expectedCode: 'TRAIN_DUPLICATE_WRITER_DETECTED' },
      { label: 'null owner on held lock', state: { ...baseState, writerLock: { ...baseState.writerLock, held: true, ownerLaneId: null } }, expectFrozen: false, expectedCode: 'TRAIN_DUPLICATE_WRITER_DETECTED' },
      { label: 'unexpected owner on unheld lock', state: { ...baseState, writerLock: { ...baseState.writerLock, held: false, ownerLaneId: 'rogue-writer' } }, expectFrozen: false, expectedCode: 'TRAIN_DUPLICATE_WRITER_DETECTED' },
      { label: 'non-between phase drift', state: { ...baseState, writerLock: { ...baseState.writerLock, phase: 'drift' as unknown as 'between' } }, expectFrozen: true, expectedCode: 'TRAIN_LOCK_FROZEN' },
      { label: 'non-between phase merging', state: { ...baseState, writerLock: { ...baseState.writerLock, phase: 'merging' as unknown as 'between' } }, expectFrozen: true, expectedCode: 'TRAIN_LOCK_FROZEN' },
      { label: 'invalid currentBaseSha', state: { ...baseState, currentBaseSha: '0'.repeat(40) }, expectFrozen: false, expectedCode: 'TRAIN_BINDING_MISMATCH' },
      { label: 'malformed currentBaseSha', state: { ...baseState, currentBaseSha: 'not-a-sha' }, expectFrozen: false, expectedCode: 'TRAIN_BINDING_MISMATCH' },
      { label: 'invalid currentBaseTreeSha', state: { ...baseState, currentBaseTreeSha: '0'.repeat(40) }, expectFrozen: false, expectedCode: 'TRAIN_BINDING_MISMATCH' },
    ];

    for (const tc of blockedCases) {
      expect(isTrainFrozen(tc.state)).toBe(tc.expectFrozen);
      const latch = checkTrainStateSafetyLatches(tc.state);
      expect(latch).not.toBeNull();
      expect(latch!.code).toBe(tc.expectedCode);
      const adm = evaluateAdmission(cand, tc.state, []);
      expect(adm.admitted).toBe(false);
      expect(adm.code).toBe(tc.expectedCode);
      expect(validateLiveCandidateAdmission(910, cand, tc.state, false)).toBe(`live_candidate_${latch!.reason}`);
      expect(evaluateDepthController({ ...tc.state, effectiveDepth: 3 })).toMatchObject({ nextDepth: 1, reason: latch!.reason });
    }
  });

  test('FreezeRecord enforces updated_at >= cleared_at and canonical note_key; check-run selection handles straddling completedAtMs and multi-ID precedence', () => {
    const repoKey = computeRepoIdentityKey('garrytan/gstack');
    const validNote = `gstack-trains:freeze:${repoKey}`;
    const wrongNote = ['gstack-trains:freeze:', 'deadbeef12345678'].join('');
    const baseRec = {
      schema: 1 as const, kind: 'freeze' as const, repo_key: repoKey, train: 't1',
      note_key: validNote,
      merged: [], unmerged: [], main: { sha: BASE_SHA }, reason: 'red',
      backstop: null, repair: null,
      created_at: '2026-12-15T10:00:00Z', cleared_at: '2026-12-15T12:00:00Z',
      cleared_by: 'op', updated_at: '2026-12-15T12:00:00Z',
    };
    expect(validateFreezeRecord(baseRec)).toMatchObject({ ok: true, active: false });
    expect(validateFreezeRecord({ ...baseRec, updated_at: '2026-12-15T11:30:00Z' }).ok).toBe(false);
    expect(isFreezeRecordActive({ ...baseRec, updated_at: '2026-12-15T11:30:00Z' })).toBe(true);
    expect(validateFreezeRecord({ ...baseRec, note_key: wrongNote }).ok).toBe(false);
    expect(isFreezeRecordActive({ ...baseRec, note_key: wrongNote })).toBe(true);

    const h = deterministicGitSha('straddle-check');
    const gMid: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: ID, headSha: h, checkRunId: 300, startedAtMs: 5000 };
    const fEnd3: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: h, completedAtMs: 3000 };
    const fEnd6: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: h, completedAtMs: 6000 };
    expect(selectLatestCheckRunsByName([fEnd3, fEnd6, gMid], h, ID).get('CI')!.conclusion).toBe('failure');
    expect(selectLatestCheckRunsByName([fEnd6, fEnd3, gMid], h, ID).get('CI')!.conclusion).toBe('failure');

    const fIdStartLate: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: h, checkRunId: 50, startedAtMs: 6000 };
    const fIdEndLate: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: h, checkRunId: 50, completedAtMs: 6000 };
    const fIdNoTs: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: ID, headSha: h, checkRunId: 50 };
    for (const badId of [fIdStartLate, fIdEndLate, fIdNoTs]) {
      expect(selectLatestCheckRunsByName([badId, gMid], h, ID).get('CI')!.conclusion).toBe('failure');
      expect(selectLatestCheckRunsByName([gMid, badId], h, ID).get('CI')!.conclusion).toBe('failure');
    }
  });
});

