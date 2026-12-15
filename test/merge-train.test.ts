import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildLiveShadowEventReceipt,
  computeRollingMetrics,
  evaluateCostAndFactorialAttribution,
  evaluateDepthController,
  validateLiveShadowEventReceipt,
} from '../lib/merge-train/metrics';
import {
  collectPaginatedCheckRuns,
  evaluateAdmission,
  isCanonicalRepoPath,
  isReleasePr,
  matchGitGlobPathspec,
  matchMergeCommitPath,
  resolveMergeMethod,
  verifySixTupleBinding,
} from '../lib/merge-train/checks';
import {
  computeExpectedLandedTreeSha,
  deterministicGitSha,
  isNewerCheckRun,
  verifyRerootTree,
} from '../lib/merge-train/crypto';
import {
  clearFreezeRecord,
  createInitialTrainState,
  isFreezeRecordActive,
  reduceTrainEvent,
  validateFreezeRecord,
} from '../lib/merge-train/reducer';
import {
  COST_RATIO_CEILING,
  DEFAULT_RELEASE_TIER_B_CHECKS,
  DEFAULT_REPO_POLICY,
  DEFAULT_RULESET_24519255_CHECKS,
  DEFAULT_RULESET_INTEGRATION_ID,
  DEFAULT_TIER_B_CHECKS,
  resolveKillSwitchMode,
  validateShadowDepthCap,
  type CheckStatusRecord,
  type PullRequestCandidate,
  type RepoPolicy,
  type TrainConfig,
  type TrainState,
} from '../lib/merge-train/types';
import {
  buildTrainErrorEnvelope,
  formatRepoCommandsFix,
  formatTrainErrorStderr,
  redactTrainCause,
  redactTrainCommand,
  TRAIN_RESULT_CODES,
  writeRedactedTrace,
} from '../lib/result-codes-train';

const BASE_SHA = deterministicGitSha('base-0');
const BASE_TREE = deterministicGitSha('tree-0');
const WF_DIGEST = 'a'.repeat(64);
const WRITER = DEFAULT_REPO_POLICY.soleWriterId;

function makeChecks(names: readonly string[], conclusion: CheckStatusRecord['conclusion'] = 'success'): readonly CheckStatusRecord[] {
  return names.map((name, idx) => ({
    name,
    conclusion,
    integrationId: DEFAULT_RULESET_INTEGRATION_ID,
    checkRunId: 5000 + idx,
    triggerEvent: 'pull_request',
  }));
}

function makeCandidate(overrides: Partial<PullRequestCandidate> & { readonly pr: number }): PullRequestCandidate {
  const isRelease = overrides.isRelease ?? false;
  const tierBNames = isRelease ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS;
  return {
    headSha: deterministicGitSha(`head-${overrides.pr}`),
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
    requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS),
    tierBChecks: makeChecks(tierBNames),
    paginationComplete: true,
    joblessFailedWorkflowRuns: 0,
    enqueuedAtMs: 1_700_000_000_000 + overrides.pr * 1000,
    ...overrides,
  };
}

function makeState(config?: Partial<TrainConfig>, policy?: Partial<RepoPolicy>): TrainState {
  return createInitialTrainState({
    currentBaseSha: BASE_SHA,
    currentBaseTreeSha: BASE_TREE,
    currentWorkflowEnvDigest: WF_DIGEST,
    config,
    policy,
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('kill-switch, shadow depth cap, and merge-method git glob parity', () => {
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

  test('matchGitGlobPathspec matches git :(glob) semantics including *, **, ?, [], and trailing /**', () => {
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts')).toBe(true);
    expect(matchGitGlobPathspec('receipts/sub/pin.json', 'receipts/')).toBe(true);
    expect(matchGitGlobPathspec('receipts-2/pin.json', 'receipts')).toBe(false);
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts/*.json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/sub/pin.json', 'receipts/*.json')).toBe(false);
    expect(matchGitGlobPathspec('receipts/pin.json', 'receipts/**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('receipts/a/b/pin.json', 'receipts/**/*.json')).toBe(true);
    expect(matchGitGlobPathspec('pin.json', '**/pin.json')).toBe(true);
    expect(matchGitGlobPathspec('x/y/pin.json', '**/pin.json')).toBe(true);
    expect(matchGitGlobPathspec('docs/a.md', ':(glob)docs/**')).toBe(true);
    expect(matchGitGlobPathspec('docs/a/b.md', 'docs/**')).toBe(true);
    expect(matchGitGlobPathspec('docs', 'docs/**')).toBe(false);
    expect(matchGitGlobPathspec('docs-other/a.md', 'docs/**')).toBe(false);
    expect(matchGitGlobPathspec('a1.ts', 'a[0-9].ts')).toBe(true);
    expect(matchGitGlobPathspec('ax.ts', 'a[!0-9].ts')).toBe(true);
    expect(matchGitGlobPathspec('a1.ts', 'a[!0-9].ts')).toBe(false);
    expect(matchGitGlobPathspec('../receipts/pin.json', 'receipts/**')).toBe(false);
  });

  test('resolveMergeMethod respects policy.history and mergeCommitPaths globs', () => {
    const policy: RepoPolicy = { ...DEFAULT_REPO_POLICY, history: 'no-rewrite', mergeCommitPaths: ['receipts/**/*.json', 'releases/'] };
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, policy)).toBe('squash');
    expect(resolveMergeMethod({ touchedFiles: ['receipts/v1/pin.json'] }, policy)).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['releases/note.md'] }, policy)).toBe('merge');
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...policy, history: 'squash-ok' })).toBe('squash');
    expect(resolveMergeMethod({ touchedFiles: ['src/app.ts'] }, { ...policy, history: 'merge-only' })).toBe('merge');
    expect(matchMergeCommitPath(['src/a.ts', 'receipts/a.json'], ['receipts/*.json'])).toBe('receipts/a.json');
  });
});

describe('check-run ordering, pagination, release detection, admission, and 6-tuple binding', () => {
  test('isNewerCheckRun never allows stale green to mask a newer pending or faster failing rerun', () => {
    const id = DEFAULT_RULESET_INTEGRATION_ID;
    const staleGreen: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: id, startedAtMs: 1000, completedAtMs: 5000 };
    const newerPending: CheckStatusRecord = { name: 'CI', conclusion: 'pending', integrationId: id, startedAtMs: 2000 };
    const newerFastFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: id, startedAtMs: 2000, completedAtMs: 3000 };

    expect(isNewerCheckRun(staleGreen, newerPending)).toBe(true);
    expect(isNewerCheckRun(newerPending, staleGreen)).toBe(false);
    expect(isNewerCheckRun(staleGreen, newerFastFail)).toBe(true);
    expect(isNewerCheckRun(newerFastFail, staleGreen)).toBe(false);

    const byIdOld: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: id, checkRunId: 10, completedAtMs: 9000 };
    const byIdNew: CheckStatusRecord = { name: 'CI', conclusion: 'pending', integrationId: id, checkRunId: 11 };
    expect(isNewerCheckRun(byIdOld, byIdNew)).toBe(true);
    expect(isNewerCheckRun(byIdNew, byIdOld)).toBe(false);

    // Ambiguous missing timestamps fail closed: green never overwrites non-green
    const ambFail: CheckStatusRecord = { name: 'CI', conclusion: 'failure', integrationId: id };
    const ambPass: CheckStatusRecord = { name: 'CI', conclusion: 'success', integrationId: id };
    expect(isNewerCheckRun(ambFail, ambPass)).toBe(false);
    expect(isNewerCheckRun(ambPass, ambFail)).toBe(true);
  });

  test('collectPaginatedCheckRuns enforces closed-event check_suite join and pagination completeness', () => {
    const wfBySuite = new Map([
      [50, { checkSuiteId: 50, event: 'pull_request' as const, conclusion: 'success' as const, jobsCount: 3 }],
      [51, { checkSuiteId: 51, event: 'pull_request' as const, conclusion: 'pending' as const, jobsCount: 3 }],
      [99, { checkSuiteId: 99, event: 'closed' as const, conclusion: 'failure' as const, jobsCount: 1 }],
      [88, { checkSuiteId: 88, event: 'pull_request' as const, conclusion: 'failure' as const, jobsCount: 0 }],
    ]);
    const res = collectPaginatedCheckRuns(
      [
        {
          page: 1,
          perPage: 100,
          totalCount: 3,
          checkRuns: [
            { name: 'CI', conclusion: 'success', integrationId: DEFAULT_RULESET_INTEGRATION_ID, checkRunId: 1, checkSuiteId: 50, startedAtMs: 1000, completedAtMs: 5000 },
            { name: 'CI', conclusion: 'pending', integrationId: DEFAULT_RULESET_INTEGRATION_ID, checkRunId: 2, checkSuiteId: 51, startedAtMs: 2000 },
            { name: 'PostMergeClosed', conclusion: 'failure', integrationId: DEFAULT_RULESET_INTEGRATION_ID, checkRunId: 3, checkSuiteId: 99 },
          ],
        },
      ],
      { workflowRunsBySuiteId: wfBySuite },
    );
    expect(res.paginationComplete).toBe(true);
    expect(res.filteredPostMergeClosedRuns).toBe(1);
    expect(res.joblessFailedWorkflowRuns).toBe(1);
    expect(res.checks.map((c) => `${c.name}:${c.conclusion}`)).toEqual(['CI:pending']);

    const incomplete = collectPaginatedCheckRuns([{ page: 1, perPage: 100, totalCount: 5, checkRuns: [] }]);
    expect(incomplete.paginationComplete).toBe(false);
    const nonContiguous = collectPaginatedCheckRuns([{
      page: 2,
      perPage: 100,
      totalCount: 1,
      checkRuns: [{ name: 'CI', conclusion: 'success', integrationId: DEFAULT_RULESET_INTEGRATION_ID, checkRunId: 9 }],
    }]);
    expect(nonContiguous.paginationComplete).toBe(false);
  });

  test('isReleasePr blocks author-controlled branch spoofing, unverified stamp files, and non-canonical paths', () => {
    expect(isCanonicalRepoPath('VERSION')).toBe(true);
    expect(isCanonicalRepoPath('../VERSION')).toBe(false);
    expect(isCanonicalRepoPath('/VERSION')).toBe(false);
    expect(isCanonicalRepoPath('a\\b')).toBe(false);
    expect(isCanonicalRepoPath('a/./b')).toBe(false);

    // Author-controlled release/v* branch without trusted authority cannot bypass Tier-B
    expect(isReleasePr({ isRelease: false, headRefName: 'release/v9.9.9', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    // Executable stamp file (package.json) requires explicit releaseAuthorityVerified + VERSION + CHANGELOG.md
    expect(isReleasePr({ isRelease: true, headRefName: 'release/v1.0.0', touchedFiles: ['package.json'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: false, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'package.json'] }, DEFAULT_REPO_POLICY)).toBe(true);
    // Any non-release source file or traversal fails closed
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', 'CHANGELOG.md', 'src/index.ts'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: true, releaseAuthorityVerified: true, headRefName: 'release/v1.0.0', touchedFiles: ['VERSION', '../CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
  });

  test('evaluateAdmission enforces fork, draft, base, traversal, -merge overlap, protected paths, and review gates', () => {
    const state = makeState();
    expect(evaluateAdmission(makeCandidate({ pr: 1, isCrossRepository: true }), state, []).code).toBe('TRAIN_ADMISSION_REFUSED');
    expect(evaluateAdmission(makeCandidate({ pr: 2, isDraft: true }), state, []).code).toBe('TRAIN_ADMISSION_REFUSED');
    expect(evaluateAdmission(makeCandidate({ pr: 3, baseRefName: 'other' }), state, []).code).toBe('TRAIN_ADMISSION_REFUSED');
    expect(evaluateAdmission(makeCandidate({ pr: 4, touchedFiles: ['../etc/passwd'] }), state, []).code).toBe('TRAIN_ADMISSION_REFUSED');
    expect(evaluateAdmission(makeCandidate({ pr: 5, touchedFiles: ['.gitattributes'] }), state, []).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 6, touchedFiles: ['.github/workflows/ci.yml'] }), state, []).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 7, touchedFiles: ['plugins/gbrain-context-engine/index.js'] }), state, ['plugins/gbrain-context-engine/index.js']).mode).toBe('serial_fallback');
    expect(evaluateAdmission(makeCandidate({ pr: 8, openReviewFindingsCount: 1 }), state, []).code).toBe('TRAIN_ADMISSION_REFUSED');
    expect(evaluateAdmission(makeCandidate({ pr: 9 }), state, []).admitted).toBe(true);
  });

  test('verifySixTupleBinding rejects speculative green substitution, jobless failures, incomplete pagination, and drift', () => {
    const cand = makeCandidate({ pr: 10 });
    const s = reduceTrainEvent(makeState(), { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: cand }).state;
    const binding = s.activeSlots[0].binding;
    const liveBase = {
      baseSha: BASE_SHA,
      orderedAncestors: [],
      prHeadSha: cand.headSha,
      expectedLandedTreeSha: binding.expectedLandedTreeSha,
      mergeMethod: 'squash' as const,
      workflowEnvDigest: WF_DIGEST,
      requiredChecks: cand.requiredChecks,
      tierBChecks: cand.tierBChecks,
      isRelease: false,
      paginationComplete: true,
      joblessFailedWorkflowRuns: 0,
      openReviewFindingsCount: 0,
      speculativeOutcome: 'pass' as const,
      reviewApproved: true,
    };
    expect(verifySixTupleBinding(binding, liveBase, DEFAULT_REPO_POLICY).ok).toBe(true);
    expect(verifySixTupleBinding(binding, { ...liveBase, speculativeOutcome: 'unknown' }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_SPEC_OUTCOME_UNKNOWN');
    expect(verifySixTupleBinding(binding, { ...liveBase, paginationComplete: false }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_IDENTITY_UNCERTAIN');
    expect(verifySixTupleBinding(binding, { ...liveBase, joblessFailedWorkflowRuns: 1 }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(verifySixTupleBinding(binding, { ...liveBase, requiredChecks: makeChecks(DEFAULT_RULESET_24519255_CHECKS, 'failure') }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');
    expect(verifySixTupleBinding(binding, { ...liveBase, workflowEnvDigest: 'b'.repeat(64) }, DEFAULT_REPO_POLICY).code).toBe('TRAIN_BINDING_MISMATCH');
  });
});

describe('deterministic reducer: CAS, reroot, freeze/duplicate-writer, release starvation, and compute caps', () => {
  test('observedRerootNextTreeSha mismatch re-validates Slot 1 and succeeds on subsequent CAS without deadlock', () => {
    let st = makeState({ configuredMaxDepth: 2 });
    const c1 = makeCandidate({ pr: 101 });
    const c2 = makeCandidate({ pr: 102 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e2', atMs: 1001, candidate: c2 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e3', atMs: 1002, pr: 101, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    const cancelledSlot1Worker = st.activeSlots[1].workerPidGroupId;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e4', atMs: 1003, pr: 102, headSha: c2.headSha, workerPidGroupId: cancelledSlot1Worker, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'e5', atMs: 1004, pr: 101, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;

    const op1 = st.writerLock.pendingOp!;
    const landedCommit1 = deterministicGitSha('landed-101');
    const observedNextTree = deterministicGitSha('actual-reroot-102-diff');
    expect(verifyRerootTree(op1.expectedLandedTreeSha, c2.headSha, 'squash', st.activeSlots[1].binding.expectedLandedTreeSha, observedNextTree)).toBe(false);

    st = reduceTrainEvent(st, {
      type: 'COMPLETE_LANDING_CAS',
      eventId: 'e6',
      atMs: 1005,
      opId: op1.opId,
      status: 'merged',
      landedCommitSha: landedCommit1,
      landedTreeSha: op1.expectedLandedTreeSha,
      observedRerootNextTreeSha: observedNextTree,
      mergedChecksMinutes: 10,
    }).state;

    // Slot 1 shifted to Slot 0, invalidated to 'validating', updated to observedNextTree, old worker cancelled
    expect(st.activeSlots).toHaveLength(1);
    expect(st.activeSlots[0].pr).toBe(102);
    expect(st.activeSlots[0].status).toBe('validating');
    expect(st.activeSlots[0].binding.expectedLandedTreeSha).toBe(observedNextTree);
    expect(st.cancellations.some((c) => c.pr === 102 && c.reason === 'reroot_tree_mismatch')).toBe(true);

    // Late SPEC_RESULT from the cancelled pre-reroot worker MUST be rejected (cannot validate replacement slot)
    const lateStale = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e6b', atMs: 1005.5, pr: 102, headSha: c2.headSha, workerPidGroupId: cancelledSlot1Worker, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    expect(lateStale.activeSlots[0].status).toBe('validating');
    expect(lateStale.activeSlots[0].speculativeOutcome).toBeUndefined();

    // After fresh speculative validation from the NEW worker passes on observedNextTree, Slot 0 CAS lands cleanly!
    st = reduceTrainEvent(lateStale, { type: 'SPEC_RESULT', eventId: 'e7', atMs: 1006, pr: 102, headSha: c2.headSha, workerPidGroupId: lateStale.activeSlots[0].workerPidGroupId, expectedLandedTreeSha: observedNextTree, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    const cas2 = reduceTrainEvent(st, {
      type: 'START_LANDING_CAS',
      eventId: 'e8',
      atMs: 1007,
      pr: 102,
      writerId: WRITER,
      liveBaseSha: landedCommit1,
      liveWorkflowEnvDigest: WF_DIGEST,
      liveCandidate: c2,
      liveExpectedLandedTreeSha: observedNextTree,
    });
    expect(cas2.errorCode).toBeUndefined();
    expect(cas2.state.writerLock.pendingOp?.expectedLandedTreeSha).toBe(observedNextTree);
  });

  test('duplicate writer during pendingOp freezes while preserving pendingOp; both reconcile orders settle cleanly', () => {
    const buildFrozenWithPending = () => {
      let st = makeState({ configuredMaxDepth: 2 });
      const c1 = makeCandidate({ pr: 201 });
      st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: c1 }).state;
      st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e2', atMs: 1001, pr: 201, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 8 }).state;
      st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'e3', atMs: 1002, pr: 201, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;
      const dup = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'e4', atMs: 1003, pr: 201, writerId: 'rogue-writer', liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 });
      expect(dup.errorCode).toBe('TRAIN_DUPLICATE_WRITER_DETECTED');
      expect(dup.state.writerLock.phase).toBe('freeze');
      expect(dup.state.writerLock.pendingOp?.pr).toBe(201);
      return dup.state;
    };

    const repairSha = deterministicGitSha('repair-commit-1');
    const commitSha = deterministicGitSha('landed-201');

    // Order A: reconcile first -> clears pendingOp, preserves freeze -> then clearFreezeRecord releases lock
    const frozenA = buildFrozenWithPending();
    const afterRecA = reduceTrainEvent(frozenA, {
      type: 'RECONCILE_PENDING_LAND', eventId: 'r1', atMs: 2000,
      readback: { kind: 'merged', landedCommitSha: commitSha, landedTreeSha: frozenA.writerLock.pendingOp!.expectedLandedTreeSha },
    }).state;
    expect(afterRecA.writerLock.phase).toBe('freeze');
    expect(afterRecA.writerLock.pendingOp).toBeNull();
    expect(afterRecA.currentBaseSha).toBe(commitSha);
    const clearedA = clearFreezeRecord(afterRecA, repairSha, 3000);
    expect(clearedA.writerLock.phase).toBe('between');
    expect(clearedA.writerLock.held).toBe(false);
    expect(clearedA.halted).toBe(false);

    // Order B: clearFreezeRecord first -> preserves held=true + pendingOp -> then reconcile settles lock
    const frozenB = buildFrozenWithPending();
    const clearedB = clearFreezeRecord(frozenB, repairSha, 2000);
    expect(clearedB.writerLock.phase).toBe('between');
    expect(clearedB.writerLock.held).toBe(true);
    expect(clearedB.writerLock.pendingOp?.pr).toBe(201);
    const settledB = reduceTrainEvent(clearedB, {
      type: 'RECONCILE_PENDING_LAND', eventId: 'r2', atMs: 3000,
      readback: { kind: 'open_base_unchanged' },
    }).state;
    expect(settledB.writerLock.held).toBe(false);
    expect(settledB.writerLock.pendingOp).toBeNull();
  });

  test('clearFreezeRecord is a strict no-op when unfrozen or given invalid/zero SHA; validateFreezeRecord fails closed', () => {
    const clean = makeState({ configuredMaxDepth: 2 });
    const repairSha = deterministicGitSha('valid-repair');
    expect(clearFreezeRecord(clean, repairSha, 1000)).toBe(clean);
    expect(clearFreezeRecord(clean, '0'.repeat(40), 1000)).toBe(clean);
    expect(clearFreezeRecord(clean, 'not-a-sha', 1000)).toBe(clean);

    // Malformed freeze record without cleared_at fails closed as active
    expect(isFreezeRecordActive(null)).toBe(false);
    expect(isFreezeRecordActive({ schema: 1, kind: 'freeze', train: 'spec-train' })).toBe(true);
    expect(validateFreezeRecord({ schema: 1, kind: 'freeze', train: 'spec-train', note_key: 'k', repo_key: 'r', reason: 'x', main: { sha: BASE_SHA } }).ok).toBe(false);
    const validActive = validateFreezeRecord({
      schema: 1, kind: 'freeze', train: 'spec-train', note_key: 'k', repo_key: 'r', reason: 'mismatch',
      main: { sha: BASE_SHA, tree: BASE_TREE }, cleared_at: null, cleared_by: null,
    });
    expect(validActive.ok && validActive.active).toBe(true);
    expect(isFreezeRecordActive({
      schema: 1, kind: 'freeze', train: 'spec-train', note_key: 'k', repo_key: 'r', reason: 'mismatch',
      main: { sha: BASE_SHA, tree: BASE_TREE }, cleared_at: '2026-12-15T00:00:00Z', cleared_by: repairSha,
    })).toBe(false);
  });

  test('COMPLETE_LANDING_CAS with missing commit/tree SHA marks slot reconcile_required and retains lock', () => {
    let st = makeState({ configuredMaxDepth: 2 });
    const c1 = makeCandidate({ pr: 210 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e2', atMs: 1001, pr: 210, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
    st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'e3', atMs: 1002, pr: 210, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;
    const res = reduceTrainEvent(st, { type: 'COMPLETE_LANDING_CAS', eventId: 'e4', atMs: 1003, opId: st.writerLock.pendingOp!.opId, status: 'merged' });
    expect(res.errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');
    expect(res.state.writerLock.held).toBe(true);
    expect(res.state.writerLock.pendingOp?.pr).toBe(210);
    expect(res.state.activeSlots[0].status).toBe('reconcile_required');
    expect(res.state.unknownOutcomesCount).toBe(1);
  });

  test('Release PR queued behind active landing is never starved by ordinary PRs and displaced slots are re-queued', () => {
    let st = makeState({ configuredMaxDepth: 2 });
    const c1 = makeCandidate({ pr: 301 });
    const c2 = makeCandidate({ pr: 302 });
    const rel = makeCandidate({ pr: 310, isRelease: true, releaseAuthorityVerified: true });
    const c3 = makeCandidate({ pr: 303 });

    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e2', atMs: 1001, pr: 301, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
    st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'e3', atMs: 1002, pr: 301, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;
    // Queue ordinary c2, then Release PR 310, then ordinary c3 while PR 301 is landing
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e4', atMs: 1003, candidate: c2 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e5', atMs: 1004, candidate: rel }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e6', atMs: 1005, candidate: c3 }).state;
    expect(st.waitingQueue.map((w) => w.pr)).toEqual([302, 310, 303]);

    // When PR 301 lands, Release PR 310 preempts c2/c3 into Slot 0 (no starvation) and c2/c3 stay queued!
    const op = st.writerLock.pendingOp!;
    st = reduceTrainEvent(st, {
      type: 'COMPLETE_LANDING_CAS', eventId: 'e7', atMs: 1006, opId: op.opId, status: 'merged',
      landedCommitSha: deterministicGitSha('land-301'), landedTreeSha: op.expectedLandedTreeSha,
    }).state;
    expect(st.activeReleaseBarrierPr).toBe(310);
    expect(st.activeSlots.map((s) => s.pr)).toEqual([310]);
    expect(st.waitingQueue.map((w) => w.pr)).toEqual([302, 303]);

    // Test displaced slot re-queue on HEAD_MOVED and Release preemption
    let st2 = makeState({ configuredMaxDepth: 2 });
    const a1 = makeCandidate({ pr: 320 });
    const a2 = makeCandidate({ pr: 321 });
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 'p1', atMs: 1000, candidate: a1 }).state;
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 'p2', atMs: 1001, candidate: a2 }).state;
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 'p3', atMs: 1002, candidate: makeCandidate({ pr: 322, isRelease: true, releaseAuthorityVerified: true }) }).state;
    expect(st2.activeSlots.map((s) => s.pr)).toEqual([322]);
    expect(st2.waitingQueue.map((w) => w.pr)).toEqual([320, 321]);
  });

  test('KILL_SWITCH(true) cannot bypass active depth throttle and stale-base reconcile unblocks Slot 0', () => {
    // 1. KILL_SWITCH(true) respects active wasted-compute throttle
    let st = makeState({ configuredMaxDepth: 2, coldStartWasteSafetyCapMin: 50, sustainedComputeBreachLimit: 5 });
    const c1 = makeCandidate({ pr: 401 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'k1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'k2', atMs: 1001, pr: 401, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'fail', cause: 'churn', mergedChecksMinutes: 60 }).state;
    expect(st.effectiveDepth).toBe(1);
    st = reduceTrainEvent(st, { type: 'KILL_SWITCH', eventId: 'k3', atMs: 1002, enabled: false }).state;
    st = reduceTrainEvent(st, { type: 'KILL_SWITCH', eventId: 'k4', atMs: 1003, enabled: true }).state;
    expect(st.effectiveDepth).toBe(1);

    // 2. Stale-base RECONCILE_PENDING_LAND(open_base_unchanged) re-queues Slot 0 cleanly onto the new base
    let st2 = makeState({ configuredMaxDepth: 2 });
    const c2 = makeCandidate({ pr: 402 });
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 's1', atMs: 1000, candidate: c2 }).state;
    st2 = reduceTrainEvent(st2, { type: 'SPEC_RESULT', eventId: 's2', atMs: 1001, pr: 402, headSha: c2.headSha, workerPidGroupId: st2.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    st2 = reduceTrainEvent(st2, { type: 'START_LANDING_CAS', eventId: 's3', atMs: 1002, pr: 402, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c2 }).state;
    const newBase = deterministicGitSha('ext-base-1');
    const newTree = deterministicGitSha('ext-tree-1');
    st2 = reduceTrainEvent(st2, { type: 'BASE_MOVED_EXTERNAL', eventId: 's4', atMs: 1003, newBaseSha: newBase, newBaseTreeSha: newTree }).state;
    st2 = reduceTrainEvent(st2, { type: 'RECONCILE_PENDING_LAND', eventId: 's5', atMs: 1004, readback: { kind: 'open_base_unchanged' } }).state;
    expect(st2.writerLock.held).toBe(false);
    expect(st2.activeSlots[0]?.pr).toBe(402);
    expect(st2.activeSlots[0]?.binding.baseSha).toBe(newBase);
    expect(st2.activeSlots[0]?.status).toBe('validating');
  });

  test('sustained wasted compute breaches across HEAD_MOVED/BASE_MOVED_EXTERNAL halt train cleanly', () => {
    let st = makeState({ configuredMaxDepth: 2, coldStartWasteSafetyCapMin: 20, sustainedComputeBreachLimit: 2 });
    const c1 = makeCandidate({ pr: 501 });
    const c2 = makeCandidate({ pr: 502 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'b1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'b2', atMs: 1001, pr: 501, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 25 }).state;
    st = reduceTrainEvent(st, { type: 'HEAD_MOVED', eventId: 'b3', atMs: 1002, pr: 501, newHeadSha: deterministicGitSha('h501-v2') }).state;
    expect(st.sustainedComputeBreachSlots).toBe(1);
    expect(st.halted).toBe(false);

    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'b4', atMs: 1003, candidate: c2 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'b5', atMs: 1004, pr: 502, headSha: c2.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 25 }).state;
    st = reduceTrainEvent(st, { type: 'BASE_MOVED_EXTERNAL', eventId: 'b6', atMs: 1005, newBaseSha: deterministicGitSha('b2'), newBaseTreeSha: deterministicGitSha('t2') }).state;
    expect(st.sustainedComputeBreachSlots).toBe(2);
    expect(st.halted).toBe(true);
    expect(st.rollbackTriggersFired).toContain('WASTED_COMPUTE_SUSTAINED');
  });

  test('failure isolation preserves valid prefix, landed tree mismatch freezes, and dependent wake is idempotent', () => {
    let st = makeState({ configuredMaxDepth: 3 });
    const c1 = makeCandidate({ pr: 601 });
    const c2 = makeCandidate({ pr: 602 });
    const c3 = makeCandidate({ pr: 603 });
    const dep = makeCandidate({ pr: 604, dependsOnPr: 601 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'f1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'f2', atMs: 1001, candidate: c2 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'f3', atMs: 1002, candidate: c3 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'f4', atMs: 1003, candidate: dep }).state;
    expect(st.heldDependencies.map((h) => h.pr)).toEqual([604]);

    // Slot 1 fails -> Slot 0 preserved, Slot 2 rebuilt directly on Slot 0
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'f5', atMs: 1004, pr: 602, headSha: c2.headSha, workerPidGroupId: st.activeSlots[1].workerPidGroupId, outcome: 'fail', mergedChecksMinutes: 5 }).state;
    expect(st.activeSlots.map((s) => s.pr)).toEqual([601, 603]);
    expect(st.activeSlots[1].binding.orderedAncestors.map((a) => a.pr)).toEqual([601]);

    // Land PR 601 -> wakes dependent PR 604 exactly once
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'f6', atMs: 1005, pr: 601, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 8 }).state;
    st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'f7', atMs: 1006, pr: 601, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;
    const op = st.writerLock.pendingOp!;
    st = reduceTrainEvent(st, {
      type: 'COMPLETE_LANDING_CAS', eventId: 'f8', atMs: 1007, opId: op.opId, status: 'merged',
      landedCommitSha: deterministicGitSha('land-601'), landedTreeSha: op.expectedLandedTreeSha,
    }).state;
    expect(st.dependencyWakes).toHaveLength(1);
    expect(st.dependencyWakes[0].dependentPr).toBe(604);
    expect(st.activeSlots.map((s) => s.pr)).toEqual([603, 604]);

    // Duplicate eventId ignored idempotently
    const dup = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'f6', atMs: 1008, pr: 603, headSha: c3.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'fail', mergedChecksMinutes: 99 });
    expect(dup.state.activeSlots.map((s) => s.pr)).toEqual([603, 604]);

    // Landed tree mismatch immediately freezes train
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'f9', atMs: 1009, pr: 603, headSha: c3.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 8 }).state;
    st = reduceTrainEvent(st, {
      type: 'START_LANDING_CAS', eventId: 'f10', atMs: 1010, pr: 603, writerId: WRITER,
      liveBaseSha: st.currentBaseSha, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c3,
      liveExpectedLandedTreeSha: computeExpectedLandedTreeSha(st.currentBaseTreeSha, [], c3.headSha, 'squash'),
    }).state;
    const bad = reduceTrainEvent(st, {
      type: 'COMPLETE_LANDING_CAS', eventId: 'f11', atMs: 1011, opId: st.writerLock.pendingOp!.opId,
      status: 'merged', landedCommitSha: deterministicGitSha('land-603'), landedTreeSha: deterministicGitSha('corrupt-tree'),
    });
    expect(bad.errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    expect(bad.state.writerLock.phase).toBe('freeze');
    expect(bad.state.rollbackTriggersFired).toContain('LANDED_TREE_MISMATCH');
    expect(isFreezeRecordActive(bad.state.freezeRecord)).toBe(true);
  });
});

describe('2x2 factorial attribution, 6-field live shadow receipt, and fail-closed redaction', () => {
  test('computeRollingMetrics respects sampleFloor=3 and cold-start safety ceiling', () => {
    const cfg = makeState({ sampleFloor: 3, coldStartWasteSafetyCapMin: 150 }).config;
    const m1 = computeRollingMetrics([
      { seq: 1, pr: 1, kind: 'landed', mergedChecksMinutes: 10, speculativeDepth: 2 },
      { seq: 2, pr: 2, kind: 'invalidated_churn', mergedChecksMinutes: 160, speculativeDepth: 2 },
    ], cfg);
    expect(m1.wastedComputeRatio).toBeNull();
    expect(m1.coldStartWasteCapBreached).toBe(true);
    expect(m1.effectiveCapBreached).toBe(true);

    // 35%-50% churn band must clamp depth downward only, never increase depth 1 -> 2 before cleanLandingsToRecover=3
    const throttledState: TrainState = {
      ...makeState({ configuredMaxDepth: 3, cleanLandingsToRecover: 3 }),
      effectiveDepth: 1,
      consecutiveCleanLandings: 2,
      rollingWindow: [
        { seq: 1, pr: 1, kind: 'evicted_failed', mergedChecksMinutes: 5, speculativeDepth: 2 },
        { seq: 2, pr: 2, kind: 'evicted_failed', mergedChecksMinutes: 5, speculativeDepth: 2 },
        { seq: 3, pr: 3, kind: 'landed', mergedChecksMinutes: 50, speculativeDepth: 1 },
        { seq: 4, pr: 4, kind: 'landed', mergedChecksMinutes: 50, speculativeDepth: 1 },
      ],
    };
    const ctrl = evaluateDepthController(throttledState);
    expect(ctrl.metrics.churnRate).toBe(0.5);
    expect(ctrl.nextDepth).toBe(1);
  });

  test('2x2 factorial attribution preserves unrelaxed 1.05x ceiling and labels empty strata explicitly', () => {
    const report = evaluateCostAndFactorialAttribution([
      { prNumber: 1, prSideRunnerMin: 100, postMergePushRunnerMin: 50, ciReuseHitOnMasterPush: false, flakeRegime: 'existing_flake', arm: 'serial', latencyMinutes: 10 },
      { prNumber: 2, prSideRunnerMin: 104, postMergePushRunnerMin: 0, ciReuseHitOnMasterPush: true, flakeRegime: 'existing_flake', arm: 'depth2', latencyMinutes: 7 },
    ]);
    expect(report.costRatioCeiling).toBe(COST_RATIO_CEILING);
    expect(report.prSideCostRatio).toBe(1.04);
    expect(report.withinPrSideCeiling).toBe(true);
    expect(report.ciReuseMissedCount).toBe(1);
    expect(report.ciReuseMissedRunnerMin).toBe(50);
    const emptyCells = report.factorialCells.filter((c) => c.flakeRegime === 'improved_flake');
    expect(emptyCells).toHaveLength(2);
    expect(emptyCells.every((c) => c.status === 'empty_zero_prospective_observations' && c.sampleCount === 0)).toBe(true);
  });

  test('6-field live shadow event receipt builder and fail-closed validator enforce all fields', () => {
    const valid = buildLiveShadowEventReceipt({
      actualSpeculativeDepth: 2,
      prSideUsefulMin: 100,
      attempt1FlakeRetryMin: 10,
      postMergeMasterPushMin: 40,
      ciReuseHit: false,
      ciReuseMissedReason: 'non_strict_stale_base_tree_divergence',
      discardedSpeculativeMin: 5,
      writerId: WRITER,
      serialAction: 'merged',
      landedCommitSha: deterministicGitSha('c1'),
      landedTreeSha: deterministicGitSha('t1'),
      mergeMethod: 'squash',
      decidedAtUtc: '2026-12-15T12:00:00Z',
      predictedOutcome: 'would_land_clean',
      recommendedSlotIndex: 1,
      expectedSquashTreeSha: deterministicGitSha('t1'),
      failClosedReason: null,
      divergenceClassification: 'exact_match',
    });
    expect(validateLiveShadowEventReceipt(valid)).toEqual({ ok: true, errors: [] });
    expect(validateLiveShadowEventReceipt({ ...valid, actual_speculative_depth: 3 }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...valid, zero_shadow_merge_authority_confirmed: false }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({
      ...valid,
      observed_runner_consumption: { ...valid.observed_runner_consumption, ci_reuse_missed_reason: null },
    }).ok).toBe(false);
  });

  test('result-codes-train redacts secrets across command, cause, fix, env vars, stderr, and 0600 trace files', () => {
    const fakePat = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const customSecret = 'super-secret-custom-runtime-val-987654';
    const urlCred = ['https://', 'alice', ':', 'hunter2secret', '@example.com/repo.git'].join('');
    const testEnv: NodeJS.ProcessEnv = { ...process.env, CUSTOM_API_TOKEN: customSecret };

    const cmd = `gstack-merge-train shadow --token=${fakePat} --repo ${urlCred} -H 'Authorization: Bearer mybearertoken999' MY_TOKEN=${customSecret}\r\nINJECTED`;
    const redactedCmd = redactTrainCommand(cmd, testEnv);
    expect(redactedCmd).not.toContain(fakePat);
    expect(redactedCmd).not.toContain('hunter2secret');
    expect(redactedCmd).not.toContain('mybearertoken999');
    expect(redactedCmd).not.toContain(customSecret);
    expect(redactedCmd).not.toContain('\n');

    const redactedCause = redactTrainCause(`failed with ${fakePat} and ${customSecret}`, testEnv);
    expect(redactedCause).not.toContain(fakePat);
    expect(redactedCause).not.toContain(customSecret);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-train-trace-'));
    tempDirs.push(tmpRoot);
    const traceEnv: NodeJS.ProcessEnv = { ...testEnv, GSTACK_STATE_ROOT: tmpRoot };

    const envelope = buildTrainErrorEnvelope({
      code: 'TRAIN_SHADOW_DEPTH_EXCEEDED',
      context: {
        version: `1.0.0-${fakePat}`,
        command: cmd,
        max_depth: 3,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_TRAIN_ENABLED', `BAD=${fakePat}`],
        cause: `depth=3 rejected; token=${fakePat} secret=${customSecret}`,
      },
      writeTrace: true,
      env: traceEnv,
    });
    expect(envelope.exit_code).toBe(TRAIN_RESULT_CODES.TRAIN_SHADOW_DEPTH_EXCEEDED.exit_code);
    const jsonText = JSON.stringify(envelope);
    const stderrText = formatTrainErrorStderr(envelope);
    expect(jsonText).not.toContain(fakePat);
    expect(jsonText).not.toContain(customSecret);
    expect(jsonText).not.toContain('hunter2secret');
    expect(stderrText).not.toContain(fakePat);
    expect(stderrText).not.toContain(customSecret);
    expect(envelope.context.env_var_names).toEqual(['GSTACK_TRAIN_ENABLED', '<REDACTED-ENV-NAME>']);
    expect(envelope.trace_path).toBeDefined();
    const traceContent = fs.readFileSync(envelope.trace_path!, 'utf8');
    expect(traceContent).not.toContain(fakePat);
    expect(traceContent).not.toContain(customSecret);
    if (process.platform !== 'win32') {
      expect(fs.statSync(envelope.trace_path!).mode & 0o777).toBe(0o600);
    }

    // REPO_COMMANDS_NOT_ALLOWED preserves shared catalog exit_code/doc and redacts echoed flags
    const repoFix = formatRepoCommandsFix(['--depth=2', `--token=${fakePat}`], testEnv);
    expect(repoFix).toContain('--allow-repo-commands');
    expect(repoFix).not.toContain(fakePat);
    const repoEnv = buildTrainErrorEnvelope({
      code: 'REPO_COMMANDS_NOT_ALLOWED',
      context: {
        version: '1.0.0',
        command: 'gstack-merge-train shadow',
        max_depth: 2,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: [],
        cause: 'opt-in required',
      },
      callerFlags: ['--depth=2', `--token=${fakePat}`],
      env: traceEnv,
    });
    expect(repoEnv.exit_code).toBe(3);
    expect(repoEnv.doc).toContain('crew/docs/troubleshooting.md#repo-commands-not-allowed');
    expect(repoEnv.fix).not.toContain(fakePat);

    // Direct writeRedactedTrace check
    const directTrace = writeRedactedTrace(cmd, 'TRAIN_BINDING_MISMATCH', `cause=${fakePat}`, traceEnv);
    expect(directTrace).toBeDefined();
    expect(fs.readFileSync(directTrace!, 'utf8')).not.toContain(fakePat);
  });
});

describe('Pass 1 security, state-matrix, freeze, compute accounting, and negative-path regressions', () => {
  test('redaction closes prefix-skip bypass, escaped quotes, PEM flags, raw env_var_names tokens, and REPO_COMMANDS writeTrace', () => {
    const pem = ['-----BEGIN ', 'RSA PRIVATE KEY-----', '\nMIIEpAsecretbody\n', '-----END ', 'RSA PRIVATE KEY-----'].join('');
    const fakePat = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';

    const sampleUser = ['alice', 'example.test'].join('@');
    expect(redactTrainCommand(`cmd --auth=${sampleUser}:SuperSecretPass99!`)).not.toContain('SuperSecretPass99');
    expect(redactTrainCause(`Cookie: ${sampleUser}; session=SuperSecretSession99`)).not.toContain('SuperSecretSession99');
    expect(redactTrainCause('Authorization: <REDACTED> SuperSecretToken99')).not.toContain('SuperSecretToken99');
    expect(redactTrainCause('Bearer <REDACTED>SuperSecret99')).not.toContain('SuperSecret99');
    expect(redactTrainCommand('cli --password="foo\\"barsecret"')).not.toContain('barsecret');
    expect(redactTrainCommand("cli --token 'abc'\\''defsecret'")).not.toContain('defsecret');

    expect(formatRepoCommandsFix([`--key=${pem}`])).not.toContain('MIIEpAsecretbody');
    expect(formatRepoCommandsFix(['--password=my secret pass'])).not.toContain('secret pass');
    expect(formatRepoCommandsFix(['--token', "abc'defsecret"])).not.toContain('defsecret');
    expect(formatRepoCommandsFix(['-H', 'X-Secret: topsecretval'])).not.toContain('topsecretval');
    expect(formatRepoCommandsFix(['--depth=2\r\nINJECTED'])).not.toContain('\n');

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-train-p1-'));
    tempDirs.push(tmpRoot);
    const traceEnv: NodeJS.ProcessEnv = { ...process.env, GSTACK_STATE_ROOT: tmpRoot };
    const envWithPatName = buildTrainErrorEnvelope({
      code: 'REPO_COMMANDS_NOT_ALLOWED',
      context: {
        version: '1.0.0',
        command: 'gstack-merge-train shadow',
        max_depth: 2,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_TRAIN_ENABLED', fakePat],
        cause: 'opt-in required',
      },
      callerFlags: ['--depth=2', '--password=my secret pass'],
      writeTrace: true,
      env: traceEnv,
    });
    expect(envWithPatName.context.env_var_names).toEqual(['GSTACK_TRAIN_ENABLED', '<REDACTED-ENV-NAME>']);
    expect(formatTrainErrorStderr(envWithPatName)).not.toContain(fakePat);
    expect(envWithPatName.fix).not.toContain('secret pass');
    expect(envWithPatName.trace_path).toBeDefined();
    expect(fs.existsSync(envWithPatName.trace_path!)).toBe(true);
  });

  test('matchGitGlobPathspec rejects trailing-slash wildcards and collectPaginatedCheckRuns flags non-failure jobless runs', () => {
    expect(matchGitGlobPathspec('eval-runs/a.json', 'eval-*/')).toBe(false);
    expect(matchGitGlobPathspec('a/b/c', 'a/b/**/')).toBe(false);
    expect(matchGitGlobPathspec('eval-runs/a.json', 'eval-*/*')).toBe(true);
    expect(matchGitGlobPathspec('eval-runs/a.json', 'eval-runs/')).toBe(true);

    const wfBySuite = new Map([
      [10, { checkSuiteId: 10, event: 'pull_request' as const, conclusion: 'startup_failure' as const, jobsCount: 0 }],
      [11, { checkSuiteId: 11, event: 'pull_request' as const, conclusion: 'cancelled' as const, jobsCount: 0 }],
      [12, { checkSuiteId: 12, event: 'pull_request' as const, conclusion: 'timed_out' as const, jobsCount: 0 }],
      [13, { checkSuiteId: 13, event: 'pull_request' as const, conclusion: 'skipped' as const, jobsCount: 0 }],
    ]);
    const collected = collectPaginatedCheckRuns(
      [{ page: 1, perPage: 100, totalCount: 0, checkRuns: [] }],
      { workflowRunsBySuiteId: wfBySuite },
    );
    expect(collected.joblessFailedWorkflowRuns).toBe(3);
  });

  test('START_LANDING_CAS enforces live release authority, active/malformed freezeRecord, and TOCTOU admission invariants', () => {
    let st = makeState({ configuredMaxDepth: 2 });
    const rel = makeCandidate({ pr: 701, isRelease: true, releaseAuthorityVerified: true });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'r1', atMs: 1000, candidate: rel }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'r2', atMs: 1001, pr: 701, headSha: rel.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;

    // Revoking release authority before CAS must be refused
    const revoked = reduceTrainEvent(st, {
      type: 'START_LANDING_CAS', eventId: 'r3', atMs: 1002, pr: 701, writerId: WRITER,
      liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST,
      liveCandidate: { ...rel, isRelease: false, releaseAuthorityVerified: false },
    });
    expect(revoked.errorCode).toBe('TRAIN_ADMISSION_REFUSED');
    expect(revoked.state.writerLock.pendingOp).toBeNull();

    // Hydrated malformed freezeRecord with phase='between' must fail closed on CAS and enqueue
    const hydratedMalformed: TrainState = {
      ...st,
      freezeRecord: { schema: 1, kind: 'freeze', train: 'spec-train' } as unknown as TrainState['freezeRecord'],
    };
    const blockedCas = reduceTrainEvent(hydratedMalformed, {
      type: 'START_LANDING_CAS', eventId: 'r4', atMs: 1003, pr: 701, writerId: WRITER,
      liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: rel,
    });
    expect(blockedCas.errorCode).toBe('TRAIN_LOCK_FROZEN');

    // clearFreezeRecord repairs malformed freezeRecord cleanly and rejects broken main.sha as repairSha
    const repairSha = deterministicGitSha('clean-repair-701');
    const clearedMalformed = clearFreezeRecord(hydratedMalformed, repairSha, 1004);
    expect(isFreezeRecordActive(clearedMalformed.freezeRecord)).toBe(false);
  });

  test('freeze preserves forensics on duplicate writer, requeues remaining slots on mismatch, and preserves unrelated halts', () => {
    let st = makeState({ configuredMaxDepth: 2 });
    const c1 = makeCandidate({ pr: 711 });
    const c2 = makeCandidate({ pr: 712 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'm1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'm2', atMs: 1001, candidate: c2 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'm3', atMs: 1002, pr: 711, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
    st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: 'm4', atMs: 1003, pr: 711, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;

    const landedSha = deterministicGitSha('land-711');
    const badTree = deterministicGitSha('corrupt-tree-711');
    const mismatch = reduceTrainEvent(st, {
      type: 'COMPLETE_LANDING_CAS', eventId: 'm5', atMs: 1004, opId: st.writerLock.pendingOp!.opId,
      status: 'merged', landedCommitSha: landedSha, landedTreeSha: badTree,
    });
    expect(mismatch.errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    expect(mismatch.state.waitingQueue.map((w) => w.pr)).toContain(712);
    expect(mismatch.state.landedPrs).toContain(711);
    expect(mismatch.state.currentBaseSha).toBe(landedSha);
    expect(mismatch.state.freezeRecord?.merged).toEqual(['711']);
    expect(mismatch.state.freezeRecord?.unmerged.map((u) => u.pr)).toEqual(['712']);

    // Duplicate writer while already frozen must NOT overwrite tree-mismatch forensics
    const dup = reduceTrainEvent(mismatch.state, {
      type: 'START_LANDING_CAS', eventId: 'm6', atMs: 1005, pr: 712, writerId: 'rogue',
      liveBaseSha: landedSha, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c2,
    });
    expect(dup.state.freezeRecord?.actual_tree_sha).toBe(badTree);
    expect(dup.state.freezeRecord?.merged).toEqual(['711']);

    // clearFreezeRecord rejects zero, malformed, AND broken main.sha on an ACTUALLY FROZEN state
    expect(clearFreezeRecord(mismatch.state, '0'.repeat(40), 1006)).toBe(mismatch.state);
    expect(clearFreezeRecord(mismatch.state, 'not-a-sha', 1006)).toBe(mismatch.state);
    expect(clearFreezeRecord(mismatch.state, landedSha, 1006)).toBe(mismatch.state);

    // Unrelated ATTRIBUTABLE_REVERT halt survives clearFreezeRecord and requires explicit CLEAR_HALT
    let rev = reduceTrainEvent(mismatch.state, { type: 'ATTRIBUTABLE_REVERT', eventId: 'm7', atMs: 1007, pr: 711, reason: 'post-merge revert' }).state;
    const stillHalted = clearFreezeRecord(rev, deterministicGitSha('repair-711'), 1008);
    expect(stillHalted.writerLock.phase).toBe('between');
    expect(stillHalted.halted).toBe(true);
    const resumed = reduceTrainEvent(stillHalted, { type: 'CLEAR_HALT', eventId: 'm8', atMs: 1009, reason: 'revert verified fixed' }).state;
    expect(resumed.halted).toBe(false);
  });

  test('clean serial landings after a waste spike do not permanently halt; reroot and suffix rebuilds never double-count', () => {
    let st = makeState({ configuredMaxDepth: 2, coldStartWasteSafetyCapMin: 50, sustainedComputeBreachLimit: 3, sampleFloor: 3 });
    const c1 = makeCandidate({ pr: 721 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'w1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'w2', atMs: 1001, pr: 721, headSha: c1.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'fail', cause: 'churn', mergedChecksMinutes: 60 }).state;
    expect(st.effectiveDepth).toBe(1);
    expect(st.sustainedComputeBreachSlots).toBe(1);

    // 5 consecutive clean serial landings at depth 1 must NOT trigger sustained_compute_halt
    for (let i = 0; i < 5; i++) {
      const p = makeCandidate({ pr: 730 + i });
      st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: `cl-e-${i}`, atMs: 2000 + i * 10, candidate: p }).state;
      st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: `cl-s-${i}`, atMs: 2001 + i * 10, pr: p.pr, headSha: p.headSha, workerPidGroupId: st.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 20 }).state;
      st = reduceTrainEvent(st, { type: 'START_LANDING_CAS', eventId: `cl-c-${i}`, atMs: 2002 + i * 10, pr: p.pr, writerId: WRITER, liveBaseSha: st.currentBaseSha, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: p }).state;
      const op = st.writerLock.pendingOp!;
      st = reduceTrainEvent(st, { type: 'COMPLETE_LANDING_CAS', eventId: `cl-d-${i}`, atMs: 2003 + i * 10, opId: op.opId, status: 'merged', landedCommitSha: deterministicGitSha(`l-${i}`), landedTreeSha: op.expectedLandedTreeSha, mergedChecksMinutes: 20 }).state;
      expect(st.halted).toBe(false);
    }

    // Suffix rebuild resets mergedChecksMinutes to 0 so a second cancellation never double-counts
    let st2 = makeState({ configuredMaxDepth: 2 });
    const s1 = makeCandidate({ pr: 741 });
    const s2 = makeCandidate({ pr: 742 });
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 'sr1', atMs: 1000, candidate: s1 }).state;
    st2 = reduceTrainEvent(st2, { type: 'ENQUEUE_PR', eventId: 'sr2', atMs: 1001, candidate: s2 }).state;
    st2 = reduceTrainEvent(st2, { type: 'SPEC_RESULT', eventId: 'sr3', atMs: 1002, pr: 742, headSha: s2.headSha, workerPidGroupId: st2.activeSlots[1].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 10 }).state;
    st2 = reduceTrainEvent(st2, { type: 'SPEC_RESULT', eventId: 'sr4', atMs: 1003, pr: 741, headSha: s1.headSha, workerPidGroupId: st2.activeSlots[0].workerPidGroupId, outcome: 'fail', mergedChecksMinutes: 5 }).state;
    expect(st2.activeSlots[0].pr).toBe(742);
    expect(st2.activeSlots[0].mergedChecksMinutes).toBe(0);
    expect(st2.lifetimeWastedSpecCiMinutes).toBe(15);
  });

  test('complete PendingLandOp, FreezeRecord, and heldDependencies state-matrix coverage plus negative paths', () => {
    // 1. head_moved_pending_op x {release_open_base_unchanged, hold_unknown, settle_merged_verified, settle_merged_mismatch}
    const startPendingHeadMoved = (prBase: number) => {
      let s = makeState({ configuredMaxDepth: 2 });
      const c1 = makeCandidate({ pr: prBase });
      const c2 = makeCandidate({ pr: prBase + 1 });
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `hm-${prBase}-1`, atMs: 1000, candidate: c1 }).state;
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `hm-${prBase}-2`, atMs: 1001, candidate: c2 }).state;
      s = reduceTrainEvent(s, { type: 'SPEC_RESULT', eventId: `hm-${prBase}-3`, atMs: 1002, pr: c1.pr, headSha: c1.headSha, workerPidGroupId: s.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
      s = reduceTrainEvent(s, { type: 'START_LANDING_CAS', eventId: `hm-${prBase}-4`, atMs: 1003, pr: c1.pr, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c1 }).state;
      s = reduceTrainEvent(s, { type: 'HEAD_MOVED', eventId: `hm-${prBase}-5`, atMs: 1004, pr: c1.pr, newHeadSha: deterministicGitSha(`new-h-${prBase}`) }).state;
      return { s, c1, c2 };
    };

    // release_open_base_unchanged: evicts stale head, re-admits suffix, allows new head to enqueue without deadlock
    const hmOpen = startPendingHeadMoved(801);
    expect(hmOpen.s.waitingQueue.map((w) => w.pr)).toContain(802);
    const hmRec = reduceTrainEvent(hmOpen.s, { type: 'RECONCILE_PENDING_LAND', eventId: 'hm-rec-1', atMs: 1005, readback: { kind: 'open_base_unchanged' } }).state;
    expect(hmRec.writerLock.held).toBe(false);
    expect(hmRec.activeSlots.some((x) => x.pr === 801 && x.headSha === hmOpen.c1.headSha)).toBe(false);
    const hmNewHead = makeCandidate({ pr: 801, headSha: deterministicGitSha('new-h-801') });
    const hmReEnq = reduceTrainEvent(hmRec, { type: 'ENQUEUE_PR', eventId: 'hm-rec-2', atMs: 1006, candidate: hmNewHead }).state;
    expect(hmReEnq.activeSlots.some((x) => x.pr === 801 && x.headSha === hmNewHead.headSha)).toBe(true);

    // hold_unknown / settle_merged_verified / settle_merged_mismatch
    const hmUnk = startPendingHeadMoved(811);
    const hmUnkRes = reduceTrainEvent(hmUnk.s, { type: 'COMPLETE_LANDING_CAS', eventId: 'hmu', atMs: 1005, opId: hmUnk.s.writerLock.pendingOp!.opId, status: 'outcome_unknown' });
    expect(hmUnkRes.errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');
    expect(hmUnkRes.state.writerLock.pendingOp?.pendingHeadMovedSha).toBeDefined();

    const hmVer = startPendingHeadMoved(821);
    const hmVerRes = reduceTrainEvent(hmVer.s, { type: 'RECONCILE_PENDING_LAND', eventId: 'hmv', atMs: 1005, readback: { kind: 'merged', landedCommitSha: deterministicGitSha('hmv-c'), landedTreeSha: hmVer.s.writerLock.pendingOp!.expectedLandedTreeSha } }).state;
    expect(hmVerRes.writerLock.held).toBe(false);
    expect(hmVerRes.landedPrs).toContain(821);

    const hmMis = startPendingHeadMoved(831);
    const hmMisRes = reduceTrainEvent(hmMis.s, { type: 'RECONCILE_PENDING_LAND', eventId: 'hmm', atMs: 1005, readback: { kind: 'merged', landedCommitSha: deterministicGitSha('hmm-c'), landedTreeSha: deterministicGitSha('hmm-bad') } });
    expect(hmMisRes.errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    expect(hmMisRes.state.writerLock.phase).toBe('freeze');

    // 2. release_barrier_slot x {settle_merged_verified, settle_merged_mismatch, release_open_base_unchanged, hold_unknown}
    const startPendingRel = (pr: number) => {
      let s = makeState({ configuredMaxDepth: 2 });
      const rel = makeCandidate({ pr, isRelease: true, releaseAuthorityVerified: true });
      const ord = makeCandidate({ pr: pr + 1 });
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `rb-${pr}-1`, atMs: 1000, candidate: rel }).state;
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `rb-${pr}-2`, atMs: 1001, candidate: ord }).state;
      s = reduceTrainEvent(s, { type: 'SPEC_RESULT', eventId: `rb-${pr}-3`, atMs: 1002, pr, headSha: rel.headSha, workerPidGroupId: s.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
      s = reduceTrainEvent(s, { type: 'START_LANDING_CAS', eventId: `rb-${pr}-4`, atMs: 1003, pr, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: rel }).state;
      return { s, rel };
    };
    const rb1 = startPendingRel(841);
    const rb1Done = reduceTrainEvent(rb1.s, { type: 'COMPLETE_LANDING_CAS', eventId: 'rb1-d', atMs: 1004, opId: rb1.s.writerLock.pendingOp!.opId, status: 'merged', landedCommitSha: deterministicGitSha('rb1-c'), landedTreeSha: rb1.s.writerLock.pendingOp!.expectedLandedTreeSha }).state;
    expect(rb1Done.activeReleaseBarrierPr).toBeNull();
    expect(rb1Done.releaseSnapshots).toHaveLength(1);
    expect(rb1Done.activeSlots.map((x) => x.pr)).toEqual([842]);

    const rb2 = startPendingRel(845);
    const rb2Bad = reduceTrainEvent(rb2.s, { type: 'COMPLETE_LANDING_CAS', eventId: 'rb2-d', atMs: 1004, opId: rb2.s.writerLock.pendingOp!.opId, status: 'merged', landedCommitSha: deterministicGitSha('rb2-c'), landedTreeSha: deterministicGitSha('rb2-bad') });
    expect(rb2Bad.errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    expect(rb2Bad.state.activeReleaseBarrierPr).toBeNull();

    const rb3 = startPendingRel(849);
    const rb3Open = reduceTrainEvent(rb3.s, { type: 'RECONCILE_PENDING_LAND', eventId: 'rb3-d', atMs: 1004, readback: { kind: 'open_base_unchanged' } }).state;
    expect(rb3Open.writerLock.held).toBe(false);
    expect(rb3Open.activeReleaseBarrierPr).toBe(849);

    const rb4 = startPendingRel(853);
    const rb4Unk = reduceTrainEvent(rb4.s, { type: 'RECONCILE_PENDING_LAND', eventId: 'rb4-d', atMs: 1004, readback: { kind: 'unknown' } });
    expect(rb4Unk.errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');
    expect(rb4Unk.state.activeReleaseBarrierPr).toBe(853);

    // 3. frozen_pending_op and stale_base_pending_op remaining cells
    const startFrozenPending = (pr: number) => {
      let s = makeState({ configuredMaxDepth: 2 });
      const c = makeCandidate({ pr });
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `fp-${pr}-1`, atMs: 1000, candidate: c }).state;
      s = reduceTrainEvent(s, { type: 'SPEC_RESULT', eventId: `fp-${pr}-2`, atMs: 1001, pr, headSha: c.headSha, workerPidGroupId: s.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
      s = reduceTrainEvent(s, { type: 'START_LANDING_CAS', eventId: `fp-${pr}-3`, atMs: 1002, pr, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c }).state;
      s = reduceTrainEvent(s, { type: 'START_LANDING_CAS', eventId: `fp-${pr}-4`, atMs: 1003, pr, writerId: 'rogue', liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c }).state;
      return s;
    };
    const fp1 = startFrozenPending(861);
    expect(clearFreezeRecord(fp1, '0'.repeat(40), 1004)).toBe(fp1);
    expect(reduceTrainEvent(fp1, { type: 'RECONCILE_PENDING_LAND', eventId: 'fp1-m', atMs: 1004, readback: { kind: 'merged', landedCommitSha: deterministicGitSha('fp1-c'), landedTreeSha: deterministicGitSha('fp1-bad') } }).errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    const fp2 = startFrozenPending(862);
    const fp2Open = reduceTrainEvent(fp2, { type: 'RECONCILE_PENDING_LAND', eventId: 'fp2-o', atMs: 1004, readback: { kind: 'open_base_unchanged' } }).state;
    expect(fp2Open.writerLock.phase).toBe('freeze');
    expect(fp2Open.writerLock.pendingOp).toBeNull();
    const fp3 = startFrozenPending(863);
    expect(reduceTrainEvent(fp3, { type: 'RECONCILE_PENDING_LAND', eventId: 'fp3-u', atMs: 1004, readback: { kind: 'unknown' } }).errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');

    const startStaleBase = (pr: number) => {
      let s = makeState({ configuredMaxDepth: 2 });
      const c = makeCandidate({ pr });
      s = reduceTrainEvent(s, { type: 'ENQUEUE_PR', eventId: `sb-${pr}-1`, atMs: 1000, candidate: c }).state;
      s = reduceTrainEvent(s, { type: 'SPEC_RESULT', eventId: `sb-${pr}-2`, atMs: 1001, pr, headSha: c.headSha, workerPidGroupId: s.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
      s = reduceTrainEvent(s, { type: 'START_LANDING_CAS', eventId: `sb-${pr}-3`, atMs: 1002, pr, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: c }).state;
      s = reduceTrainEvent(s, { type: 'BASE_MOVED_EXTERNAL', eventId: `sb-${pr}-4`, atMs: 1003, newBaseSha: deterministicGitSha(`sb-b-${pr}`), newBaseTreeSha: deterministicGitSha(`sb-t-${pr}`) }).state;
      return s;
    };
    const sb1 = startStaleBase(871);
    const sb1Ok = reduceTrainEvent(sb1, { type: 'RECONCILE_PENDING_LAND', eventId: 'sb1-v', atMs: 1004, readback: { kind: 'merged', landedCommitSha: deterministicGitSha('sb1-c'), landedTreeSha: sb1.writerLock.pendingOp!.expectedLandedTreeSha } }).state;
    expect(sb1Ok.landedPrs).toContain(871);
    const sb2 = startStaleBase(872);
    expect(reduceTrainEvent(sb2, { type: 'RECONCILE_PENDING_LAND', eventId: 'sb2-m', atMs: 1004, readback: { kind: 'merged', landedCommitSha: deterministicGitSha('sb2-c'), landedTreeSha: deterministicGitSha('sb2-bad') } }).errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    const sb3 = startStaleBase(873);
    expect(reduceTrainEvent(sb3, { type: 'RECONCILE_PENDING_LAND', eventId: 'sb3-u', atMs: 1004, readback: { kind: 'unknown' } }).errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');

    // 4. heldDependencies (ordinary & release) x {predecessor_failed, predecessor_tree_mismatch, dependent_head_moved, release_woken}
    let hd = makeState({ configuredMaxDepth: 2 });
    const basePr = makeCandidate({ pr: 881 });
    const ordDep = makeCandidate({ pr: 882, dependsOnPr: 881 });
    const relDep = makeCandidate({ pr: 883, isRelease: true, releaseAuthorityVerified: true, dependsOnPr: 881 });
    hd = reduceTrainEvent(hd, { type: 'ENQUEUE_PR', eventId: 'hd1', atMs: 1000, candidate: basePr }).state;
    hd = reduceTrainEvent(hd, { type: 'ENQUEUE_PR', eventId: 'hd2', atMs: 1001, candidate: ordDep }).state;
    hd = reduceTrainEvent(hd, { type: 'ENQUEUE_PR', eventId: 'hd3', atMs: 1002, candidate: relDep }).state;

    // Predecessor fails -> both stay held
    const hdFail = reduceTrainEvent(hd, { type: 'SPEC_RESULT', eventId: 'hd-fail', atMs: 1003, pr: 881, headSha: basePr.headSha, workerPidGroupId: hd.activeSlots[0].workerPidGroupId, outcome: 'fail', mergedChecksMinutes: 5 }).state;
    expect(hdFail.heldDependencies.map((h) => h.pr)).toEqual([882, 883]);
    expect(hdFail.activeReleaseBarrierPr).toBeNull();

    // Dependent HEAD_MOVED removes both ordinary and release dependents cleanly
    let hdMoved = reduceTrainEvent(hd, { type: 'HEAD_MOVED', eventId: 'hd-mv1', atMs: 1003, pr: 882, newHeadSha: deterministicGitSha('mv-882') }).state;
    hdMoved = reduceTrainEvent(hdMoved, { type: 'HEAD_MOVED', eventId: 'hd-mv2', atMs: 1004, pr: 883, newHeadSha: deterministicGitSha('mv-883') }).state;
    expect(hdMoved.heldDependencies).toHaveLength(0);

    // Predecessor hits landed_tree_mismatch -> neither dependent wakes
    let hdMis = reduceTrainEvent(hd, { type: 'SPEC_RESULT', eventId: 'hd-p1', atMs: 1003, pr: 881, headSha: basePr.headSha, workerPidGroupId: hd.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
    hdMis = reduceTrainEvent(hdMis, { type: 'START_LANDING_CAS', eventId: 'hd-c1', atMs: 1004, pr: 881, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: basePr }).state;
    const hdMisDone = reduceTrainEvent(hdMis, { type: 'COMPLETE_LANDING_CAS', eventId: 'hd-m1', atMs: 1005, opId: hdMis.writerLock.pendingOp!.opId, status: 'merged', landedCommitSha: deterministicGitSha('hd-c'), landedTreeSha: deterministicGitSha('hd-bad') }).state;
    expect(hdMisDone.heldDependencies.map((h) => h.pr)).toEqual([882, 883]);
    expect(hdMisDone.dependencyWakes).toHaveLength(0);

    // Predecessor verified merge -> release dependent wakes and enters barrier
    let hdOk = reduceTrainEvent(hd, { type: 'SPEC_RESULT', eventId: 'hd-ok1', atMs: 1003, pr: 881, headSha: basePr.headSha, workerPidGroupId: hd.activeSlots[0].workerPidGroupId, outcome: 'pass', mergedChecksMinutes: 5 }).state;
    hdOk = reduceTrainEvent(hdOk, { type: 'START_LANDING_CAS', eventId: 'hd-ok2', atMs: 1004, pr: 881, writerId: WRITER, liveBaseSha: BASE_SHA, liveWorkflowEnvDigest: WF_DIGEST, liveCandidate: basePr }).state;
    hdOk = reduceTrainEvent(hdOk, { type: 'COMPLETE_LANDING_CAS', eventId: 'hd-ok3', atMs: 1005, opId: hdOk.writerLock.pendingOp!.opId, status: 'merged', landedCommitSha: deterministicGitSha('hd-ok-c'), landedTreeSha: hdOk.writerLock.pendingOp!.expectedLandedTreeSha }).state;
    expect(hdOk.heldDependencies).toHaveLength(0);
    expect(hdOk.activeReleaseBarrierPr).toBe(883);

    // 5. PRIORITY_REORDER, hotfix insertion, IDENTITY_STATUS worker cancel/recovery, SPEC_RESULT conflict & unknown, HEAD_MOVED suffix requeue, receipt validation
    let np = makeState({ configuredMaxDepth: 1 });
    np = reduceTrainEvent(np, { type: 'ENQUEUE_PR', eventId: 'np1', atMs: 1000, candidate: makeCandidate({ pr: 901 }) }).state;
    np = reduceTrainEvent(np, { type: 'ENQUEUE_PR', eventId: 'np2', atMs: 1001, candidate: makeCandidate({ pr: 902 }) }).state;
    np = reduceTrainEvent(np, { type: 'ENQUEUE_PR', eventId: 'np3', atMs: 1002, candidate: makeCandidate({ pr: 903, priority: 'hotfix' }) }).state;
    expect(np.waitingQueue.map((w) => w.pr)).toEqual([903, 902]);
    np = reduceTrainEvent(np, { type: 'PRIORITY_REORDER', eventId: 'np4', atMs: 1003, orderedWaitingPrs: [902, 903] }).state;
    expect(np.waitingQueue.map((w) => w.pr)).toEqual([902, 903]);

    // IDENTITY_STATUS(uncertain=true) cancels non-pending slots; uncertain=false refills waitingQueue
    const idUnc = reduceTrainEvent(np, { type: 'IDENTITY_STATUS', eventId: 'np5', atMs: 1004, uncertain: true, reason: 'sso-check' });
    expect(idUnc.errorCode).toBe('TRAIN_IDENTITY_UNCERTAIN');
    expect(idUnc.state.activeSlots).toHaveLength(0);
    expect(idUnc.state.waitingQueue.map((w) => w.pr)).toContain(901);
    const idRest = reduceTrainEvent(idUnc.state, { type: 'IDENTITY_STATUS', eventId: 'np6', atMs: 1005, uncertain: false }).state;
    expect(idRest.activeSlots.map((s) => s.pr)).toEqual([901]);

    // SPEC_RESULT unknown -> serialFallbackQueue without ban; conflict -> evictionBans
    const specUnk = reduceTrainEvent(idRest, { type: 'SPEC_RESULT', eventId: 'np7', atMs: 1006, pr: 901, headSha: idRest.activeSlots[0].headSha, workerPidGroupId: idRest.activeSlots[0].workerPidGroupId, outcome: 'unknown', mergedChecksMinutes: 3 });
    expect(specUnk.errorCode).toBe('TRAIN_SPEC_OUTCOME_UNKNOWN');
    expect(specUnk.state.serialFallbackQueue.some((x) => x.pr === 901)).toBe(true);
    const specConf = reduceTrainEvent(specUnk.state, { type: 'SPEC_RESULT', eventId: 'np8', atMs: 1007, pr: 902, headSha: specUnk.state.activeSlots[0].headSha, workerPidGroupId: specUnk.state.activeSlots[0].workerPidGroupId, outcome: 'conflict', mergedChecksMinutes: 2 }).state;
    expect(specConf.evictionBans.some((b) => b.pr === 902 && b.reason === 'conflict')).toBe(true);

    // HEAD_MOVED on Slot 0 with Slot 1 active re-queues Slot 1 cleanly
    let hm2 = makeState({ configuredMaxDepth: 2 });
    hm2 = reduceTrainEvent(hm2, { type: 'ENQUEUE_PR', eventId: 'hm2-1', atMs: 1000, candidate: makeCandidate({ pr: 911 }) }).state;
    hm2 = reduceTrainEvent(hm2, { type: 'ENQUEUE_PR', eventId: 'hm2-2', atMs: 1001, candidate: makeCandidate({ pr: 912 }) }).state;
    hm2 = reduceTrainEvent(hm2, { type: 'HEAD_MOVED', eventId: 'hm2-3', atMs: 1002, pr: 911, newHeadSha: deterministicGitSha('h911-v2') }).state;
    expect(hm2.activeSlots.map((s) => s.pr)).toEqual([912]);

    // Live receipt validator rejects inconsistent totals, impossible dates, and all-zero SHAs
    const badReceipt = buildLiveShadowEventReceipt({
      actualSpeculativeDepth: 2, prSideUsefulMin: 100, attempt1FlakeRetryMin: 10, postMergeMasterPushMin: 40,
      ciReuseHit: true, ciReuseMissedReason: null, discardedSpeculativeMin: 5, writerId: WRITER,
      serialAction: 'merged', landedCommitSha: '0'.repeat(40), landedTreeSha: deterministicGitSha('t1'),
      mergeMethod: 'squash', decidedAtUtc: '2026-02-30T00:00:00Z',
      predictedOutcome: 'would_land_clean', recommendedSlotIndex: 0, expectedSquashTreeSha: deterministicGitSha('t1'),
      failClosedReason: null, divergenceClassification: 'exact_match',
    });
    const receiptCheck = validateLiveShadowEventReceipt({
      ...badReceipt,
      observed_runner_consumption: { ...badReceipt.observed_runner_consumption, total_observed_runner_min: 1 },
    });
    expect(receiptCheck.ok).toBe(false);
    expect(receiptCheck.errors.some((e) => e.includes('total_observed_runner_min'))).toBe(true);
    expect(receiptCheck.errors.some((e) => e.includes('decided_at_utc'))).toBe(true);
    expect(receiptCheck.errors.some((e) => e.includes('landed_commit_sha'))).toBe(true);
  });
});
