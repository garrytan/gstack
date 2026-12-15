import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import {
  buildTrainErrorEnvelope,
  formatRepoCommandsFix,
  formatTrainErrorStderr,
  redactTrainCause,
  TRAIN_RESULT_CODES,
} from '../lib/result-codes-train';
import {
  collectPaginatedCheckRuns,
  evaluateAdmission,
  isReleasePr,
  resolveMergeMethod,
  verifySixTupleBinding,
} from '../lib/merge-train/checks';
import { computeExpectedLandedTreeSha, computeRequiredChecksDigest, deterministicGitSha } from '../lib/merge-train/crypto';
import {
  computeRollingMetrics,
  evaluateCostAndFactorialAttribution,
} from '../lib/merge-train/metrics';
import {
  clearFreezeRecord,
  createInitialTrainState,
  reduceTrainEvent,
} from '../lib/merge-train/reducer';
import {
  buildLiveShadowEventReceipt,
  validateLiveShadowEventReceipt,
} from '../lib/merge-train/shadow';
import {
  DEFAULT_BASELINE_SLOT_PR_RUNNER_MIN,
  DEFAULT_RELEASE_TIER_B_CHECKS,
  DEFAULT_REPO_POLICY,
  DEFAULT_RULESET_24519255_CHECKS,
  DEFAULT_RULESET_INTEGRATION_ID,
  DEFAULT_TIER_B_CHECKS,
  defaultTrainConfig,
  resolveKillSwitchMode,
  ROLLING_WINDOW_SLOTS,
  type CheckStatusRecord,
  type PullRequestCandidate,
} from '../lib/merge-train/types';
import { countLines, MAX_FUNCTION_LINES, MAX_MODULE_LINES, measureFunctions } from './helpers/module-size';

function greenChecks(names: readonly string[]): readonly CheckStatusRecord[] {
  return names.map((name, i) => ({
    name,
    conclusion: 'success',
    integrationId: DEFAULT_RULESET_INTEGRATION_ID,
    checkRunId: 5000 + i,
    triggerEvent: 'pull_request',
  }));
}

function makeCandidate(overrides: Partial<PullRequestCandidate> = {}): PullRequestCandidate {
  const pr = overrides.pr ?? 101;
  const isRelease = overrides.isRelease ?? false;
  return {
    pr,
    headSha: overrides.headSha ?? deterministicGitSha(`head-${pr}`),
    headRefName: overrides.headRefName ?? (isRelease ? 'release/v0.60.850.0' : `feat/pr-${pr}`),
    baseRefName: overrides.baseRefName ?? 'master',
    isCrossRepository: overrides.isCrossRepository ?? false,
    isDraft: overrides.isDraft ?? false,
    isRelease,
    priority: overrides.priority ?? 'normal',
    dependsOnPr: overrides.dependsOnPr,
    touchedFiles: overrides.touchedFiles ?? [`src/mod-${pr}.ts`],
    baseModifiedSinceMergeBaseFiles: overrides.baseModifiedSinceMergeBaseFiles,
    hasPinAcceptance: overrides.hasPinAcceptance ?? true,
    hasLandPlan: overrides.hasLandPlan ?? true,
    reviewApproved: overrides.reviewApproved ?? true,
    openReviewFindingsCount: overrides.openReviewFindingsCount ?? 0,
    workflowEnvDigest: overrides.workflowEnvDigest ?? 'wf-digest-01',
    requiredChecks: overrides.requiredChecks ?? greenChecks(DEFAULT_RULESET_24519255_CHECKS),
    tierBChecks:
      overrides.tierBChecks !== undefined
        ? overrides.tierBChecks
        : greenChecks(isRelease ? DEFAULT_RELEASE_TIER_B_CHECKS : DEFAULT_TIER_B_CHECKS),
    paginationComplete: overrides.paginationComplete ?? true,
    joblessFailedWorkflowRuns: overrides.joblessFailedWorkflowRuns ?? 0,
    dependencyDriftWithPrefix: overrides.dependencyDriftWithPrefix ?? false,
    enqueuedAtMs: overrides.enqueuedAtMs ?? Date.UTC(2026, 0, 1) + pr * 1000,
  };
}

function baseState(depth: 1 | 2 | 3 = 2) {
  return createInitialTrainState({
    currentBaseSha: deterministicGitSha('base-0'),
    currentBaseTreeSha: deterministicGitSha('base-tree-0'),
    currentWorkflowEnvDigest: 'wf-digest-01',
    config: { configuredMaxDepth: depth, trainEnabled: true, shadowOnly: true },
  });
}

describe('kill-switch truth table and policy alignment', () => {
  test('enforces total fail-closed orthogonal kill-switch matrix', () => {
    expect(resolveKillSwitchMode({ shadowOnlyFlag: true })).toBe('shadow_disabled');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '0', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: true })).toBe('shadow_disabled');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '0', shadowOnlyFlag: true })).toBe('shadow_only');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', shadowOnlyFlag: true })).toBe('shadow_only');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '0', shadowOnlyFlag: false })).toBe('serial_fallback');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '0', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: false })).toBe('serial_fallback');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: 'true', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: false })).toBe('serial_fallback');
    expect(resolveKillSwitchMode({ GSTACK_MERGE_TRAIN_ENABLED: '1', GBRAIN_MERGE_TRAIN_CANARY: '1', shadowOnlyFlag: false })).toBe('live_merge_requested');
  });

  test('widens RepoPolicy.history so no-rewrite and squash-ok map to squash and merge-only maps to merge', () => {
    const pr = { touchedFiles: ['src/app.ts'] };
    expect(resolveMergeMethod(pr, { ...DEFAULT_REPO_POLICY, history: 'no-rewrite' })).toBe('squash');
    expect(resolveMergeMethod(pr, { ...DEFAULT_REPO_POLICY, history: 'squash-ok' })).toBe('squash');
    expect(resolveMergeMethod(pr, { ...DEFAULT_REPO_POLICY, history: 'squash' })).toBe('squash');
    expect(resolveMergeMethod(pr, { ...DEFAULT_REPO_POLICY, history: 'merge-only' })).toBe('merge');
    expect(
      resolveMergeMethod(
        { touchedFiles: ['receipts/pin.json'] },
        { ...DEFAULT_REPO_POLICY, history: 'no-rewrite', mergeCommitPaths: ['receipts/'] },
      ),
    ).toBe('merge');
  });

  test('matches versioned release branch regex accurately without false positives', () => {
    expect(isReleasePr({ isRelease: false, headRefName: 'release/v0.60.851.0', touchedFiles: ['README.md'] }, DEFAULT_REPO_POLICY)).toBe(true);
    expect(isReleasePr({ isRelease: false, headRefName: 'release/v1.2.3', touchedFiles: ['README.md'] }, DEFAULT_REPO_POLICY)).toBe(true);
    expect(isReleasePr({ isRelease: false, headRefName: 'release/notes-fix', touchedFiles: ['README.md'] }, DEFAULT_REPO_POLICY)).toBe(false);
    expect(isReleasePr({ isRelease: false, headRefName: 'feat/x', touchedFiles: ['VERSION', 'CHANGELOG.md'] }, DEFAULT_REPO_POLICY)).toBe(true);
  });
});

describe('admission gate, pagination, and 6-tuple binding verification', () => {
  test('blocks forks, drafts, open review findings, control-plane files, and missing Tier-B checks', () => {
    const st = baseState(2);
    expect(evaluateAdmission(makeCandidate({ isCrossRepository: true }), st, []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ isDraft: true }), st, []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ baseRefName: 'dev' }), st, []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ openReviewFindingsCount: 1 }), st, []).admitted).toBe(false);
    expect(evaluateAdmission(makeCandidate({ paginationComplete: false }), st, []).code).toBe('TRAIN_IDENTITY_UNCERTAIN');
    expect(evaluateAdmission(makeCandidate({ joblessFailedWorkflowRuns: 1 }), st, []).code).toBe('TRAIN_REQUIRED_CHECK_MISSING');

    const missingTierB = evaluateAdmission({ ...makeCandidate(), tierBChecks: undefined }, st, []);
    expect(missingTierB.admitted).toBe(false);
    expect(missingTierB.code).toBe('TRAIN_REQUIRED_CHECK_MISSING');

    const controlPaths = [
      '.github/workflows/test.yml',
      '.github/workflows/e2e.yml',
      '.gstack/ship-policy.json',
      '.gitattributes',
      'scripts/ci-reuse.ts',
      'scripts/ci-full-suite-tree.sh',
      'scripts/ci-executed-counts.ts',
      'scripts/ci-manifest.ts',
      'scripts/lib/gh-issue.ts',
      'scripts/pregate-remote-gate.sh',
      'scripts/ci-ubicloud.ts',
      'src/core/schema-migrations/0042.sql',
    ];
    for (const p of controlPaths) {
      const adm = evaluateAdmission(makeCandidate({ touchedFiles: [p] }), st, []);
      expect(adm.admitted).toBe(false);
      expect(adm.mode).toBe('serial_fallback');
    }

    const noMergeOverlap = evaluateAdmission(
      makeCandidate({ touchedFiles: ['plugins/gbrain-context-engine/index.js'] }),
      st,
      ['plugins/gbrain-context-engine/index.js'],
    );
    expect(noMergeOverlap.admitted).toBe(false);
    expect(noMergeOverlap.mode).toBe('serial_fallback');
  });

  test('filters post-merge closed check runs via triggerEvent, check_suite.id join, and timestamp', () => {
    const suites = new Map([
      [10, { checkSuiteId: 10, event: 'pull_request' as const, conclusion: 'success' as const, jobsCount: 4 }],
      [20, { checkSuiteId: 20, event: 'closed' as const, conclusion: 'failure' as const, jobsCount: 1 }],
      [30, { checkSuiteId: 30, event: 'workflow_dispatch' as const, conclusion: 'failure' as const, jobsCount: 0 }],
    ]);
    const collected = collectPaginatedCheckRuns(
      [
        {
          page: 1,
          perPage: 2,
          totalCount: 3,
          checkRuns: [
            { name: 'typecheck', conclusion: 'success', integrationId: 15368, checkRunId: 1, checkSuiteId: 10, startedAtMs: 1000, completedAtMs: 1200 },
            { name: 'typecheck', conclusion: 'failure', integrationId: 15368, checkRunId: 2, checkSuiteId: 20, startedAtMs: 1500, completedAtMs: 1600 },
          ],
        },
        {
          page: 2,
          perPage: 2,
          totalCount: 3,
          checkRuns: [
            { name: 'verify', conclusion: 'failure', integrationId: 15368, checkRunId: 3, startedAtMs: 2500, completedAtMs: 2600 },
          ],
        },
      ],
      { mergedAtMs: 2000, workflowRunsBySuiteId: suites },
    );
    expect(collected.paginationComplete).toBe(true);
    expect(collected.filteredPostMergeClosedRuns).toBe(2);
    expect(collected.joblessFailedWorkflowRuns).toBe(1);
    expect(collected.checks).toHaveLength(1);
    expect(collected.checks[0].conclusion).toBe('success');
  });

  test('never coerces unknown speculative outcome to pass in 6-tuple verification', () => {
    const baseSha = deterministicGitSha('b1');
    const baseTree = deterministicGitSha('bt1');
    const headSha = deterministicGitSha('h1');
    const req = greenChecks(DEFAULT_RULESET_24519255_CHECKS);
    const tierB = greenChecks(DEFAULT_TIER_B_CHECKS);
    const expectedTree = computeExpectedLandedTreeSha(baseTree, [], headSha, 'squash');
    const digest = computeRequiredChecksDigest(DEFAULT_RULESET_24519255_CHECKS, 15368, req, DEFAULT_TIER_B_CHECKS, tierB);
    const proof = {
      baseSha,
      orderedAncestors: [],
      prHeadSha: headSha,
      expectedLandedTreeSha: expectedTree,
      mergeMethod: 'squash' as const,
      workflowEnvDigest: 'wf-1',
      requiredChecksDigest: digest,
    };
    const resUnknown = verifySixTupleBinding(
      proof,
      {
        baseSha,
        orderedAncestors: [],
        prHeadSha: headSha,
        expectedLandedTreeSha: expectedTree,
        mergeMethod: 'squash',
        workflowEnvDigest: 'wf-1',
        requiredChecks: req,
        tierBChecks: tierB,
        speculativeOutcome: 'unknown',
        reviewApproved: true,
      },
      DEFAULT_REPO_POLICY,
    );
    expect(resUnknown.ok).toBe(false);
    expect(resUnknown.code).toBe('TRAIN_SPEC_OUTCOME_UNKNOWN');

    const resMethodDrift = verifySixTupleBinding(
      proof,
      {
        baseSha,
        orderedAncestors: [],
        prHeadSha: headSha,
        expectedLandedTreeSha: expectedTree,
        mergeMethod: 'merge',
        workflowEnvDigest: 'wf-1',
        requiredChecks: req,
        tierBChecks: tierB,
        speculativeOutcome: 'pass',
        reviewApproved: true,
      },
      DEFAULT_REPO_POLICY,
    );
    expect(resMethodDrift.ok).toBe(false);
    expect(resMethodDrift.code).toBe('TRAIN_BINDING_MISMATCH');
  });
});

describe('deterministic reducer: CAS, freeze, release barrier, failure isolation, and rolling caps', () => {
  test('enforces single-writer CAS, retains lock on outcome_unknown, freezes on tree mismatch, and clears on repair', () => {
    let st = baseState(2);
    const c1 = makeCandidate({ pr: 201 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'e1', atMs: 1000, candidate: c1 }).state;
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'e2', atMs: 2000, pr: 201, headSha: c1.headSha, outcome: 'pass', mergedChecksMinutes: 120 }).state;

    // Duplicate writer attempt freezes immediately
    const dup = reduceTrainEvent(st, {
      type: 'START_LANDING_CAS',
      eventId: 'e-dup',
      atMs: 2500,
      pr: 201,
      writerId: 'rogue-writer',
      liveBaseSha: st.currentBaseSha,
      liveWorkflowEnvDigest: st.currentWorkflowEnvDigest,
      liveCandidate: c1,
    });
    expect(dup.errorCode).toBe('TRAIN_DUPLICATE_WRITER_DETECTED');
    expect(dup.state.freezeRecord?.kind).toBe('freeze');
    expect(dup.state.freezeRecord?.train).toBe('spec-train');
    expect(dup.state.writerLock.phase).toBe('freeze');
    expect(dup.state.writerLock.expiresAt).toBeNull();

    // Legitimate writer acquires CAS, hits outcome_unknown, retains lock, then reconciles open
    const cas1 = reduceTrainEvent(st, {
      type: 'START_LANDING_CAS',
      eventId: 'e3',
      atMs: 3000,
      pr: 201,
      writerId: DEFAULT_REPO_POLICY.soleWriterId,
      liveBaseSha: st.currentBaseSha,
      liveWorkflowEnvDigest: st.currentWorkflowEnvDigest,
      liveCandidate: c1,
    });
    expect(cas1.errorCode).toBeUndefined();
    expect(cas1.state.writerLock.held).toBe(true);
    expect(cas1.state.writerLock.expiresAt).toBeNull();
    const opId = cas1.state.writerLock.pendingOp!.opId;

    const unk = reduceTrainEvent(cas1.state, { type: 'COMPLETE_LANDING_CAS', eventId: 'e4', atMs: 4000, opId, status: 'outcome_unknown' });
    expect(unk.errorCode).toBe('TRAIN_MERGE_OUTCOME_UNKNOWN');
    expect(unk.state.writerLock.held).toBe(true);
    expect(unk.state.writerLock.pendingOp?.opId).toBe(opId);

    const recOpen = reduceTrainEvent(unk.state, { type: 'RECONCILE_PENDING_LAND', eventId: 'e5', atMs: 5000, readback: { kind: 'open_base_unchanged' } });
    expect(recOpen.state.writerLock.held).toBe(false);
    expect(recOpen.state.writerLock.pendingOp).toBeNull();

    // Re-acquire CAS and simulate post-merge landed tree mismatch -> freeze -> clearFreezeRecord
    const cas2 = reduceTrainEvent(recOpen.state, {
      type: 'START_LANDING_CAS',
      eventId: 'e6',
      atMs: 6000,
      pr: 201,
      writerId: DEFAULT_REPO_POLICY.soleWriterId,
      liveBaseSha: recOpen.state.currentBaseSha,
      liveWorkflowEnvDigest: recOpen.state.currentWorkflowEnvDigest,
      liveCandidate: c1,
    });
    const mis = reduceTrainEvent(cas2.state, {
      type: 'COMPLETE_LANDING_CAS',
      eventId: 'e7',
      atMs: 7000,
      opId: cas2.state.writerLock.pendingOp!.opId,
      status: 'merged',
      landedCommitSha: deterministicGitSha('landed-201'),
      landedTreeSha: deterministicGitSha('wrong-tree-201'),
    });
    expect(mis.errorCode).toBe('TRAIN_LANDED_TREE_MISMATCH');
    expect(mis.state.freezeRecord?.cleared_at).toBeNull();
    expect(mis.state.writerLock.phase).toBe('freeze');

    const cleared = clearFreezeRecord(mis.state, deterministicGitSha('repair-commit'), 8000);
    expect(cleared.writerLock.phase).toBe('between');
    expect(cleared.freezeRecord?.cleared_by_repair_sha).toBe(deterministicGitSha('repair-commit'));
    expect(cleared.halted).toBe(false);
  });

  test('enforces release barrier, prefix preservation, dependent hold, and idempotent wakes', () => {
    let st = baseState(3);
    const a = makeCandidate({ pr: 301 });
    const b = makeCandidate({ pr: 302 });
    const c = makeCandidate({ pr: 303 });
    const depOfA = makeCandidate({ pr: 304, dependsOnPr: 301 });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q1', atMs: 1000, candidate: a }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q2', atMs: 1100, candidate: b }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q3', atMs: 1200, candidate: c }).state;
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q4', atMs: 1300, candidate: depOfA }).state;
    expect(st.activeSlots.map((s) => s.pr)).toEqual([301, 302, 303]);
    expect(st.heldDependencies.map((d) => d.pr)).toEqual([304]);

    // Mid-slot B fails: A stays intact at slot 0, C is rebuilt directly on A at slot 1
    st = reduceTrainEvent(st, { type: 'SPEC_RESULT', eventId: 'f-b', atMs: 2000, pr: 302, headSha: b.headSha, outcome: 'fail', mergedChecksMinutes: 50 }).state;
    expect(st.activeSlots.map((s) => s.pr)).toEqual([301, 303]);
    expect(st.activeSlots[1].binding.orderedAncestors.map((x) => x.pr)).toEqual([301]);

    // Release PR arrives -> cancels active speculative slots and holds barrier
    const rel = makeCandidate({ pr: 310, isRelease: true, touchedFiles: ['VERSION', 'CHANGELOG.md'] });
    st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q-rel', atMs: 3000, candidate: rel }).state;
    expect(st.activeReleaseBarrierPr).toBe(310);
    expect(st.activeSlots.map((s) => s.pr)).toEqual([310]);

    // Duplicate event is strictly idempotent
    const dupRes = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: 'q-rel', atMs: 3001, candidate: rel });
    expect(dupRes.state.activeSlots.map((s) => s.pr)).toEqual([310]);
  });

  test('enforces W=10 rolling cap, cold-start ceiling, and Trigger #5 sustained halt', () => {
    const cfg = defaultTrainConfig({ configuredMaxDepth: 2 });
    expect(cfg.rollingWindowSize).toBe(ROLLING_WINDOW_SLOTS);
    expect(cfg.baselineSlotRunnerMin).toBe(DEFAULT_BASELINE_SLOT_PR_RUNNER_MIN);
    expect(cfg.coldStartWasteSafetyCapMin).toBe(744.38);

    const coldBreach = computeRollingMetrics(
      [{ seq: 1, pr: 1, kind: 'invalidated_churn', mergedChecksMinutes: 800, speculativeDepth: 2 }],
      cfg,
    );
    expect(coldBreach.wastedComputeRatio).toBeNull();
    expect(coldBreach.coldStartWasteCapBreached).toBe(true);
    expect(coldBreach.effectiveCapBreached).toBe(true);

    // Trigger #5 sustained breach across 5 slots halts to serial depth 1
    let st = createInitialTrainState({
      currentBaseSha: deterministicGitSha('sb0'),
      currentBaseTreeSha: deterministicGitSha('sbt0'),
      currentWorkflowEnvDigest: 'wf-1',
      config: { configuredMaxDepth: 2, sustainedComputeBreachLimit: 3, coldStartWasteSafetyCapMin: 100 },
    });
    for (let i = 1; i <= 3; i++) {
      const cand = makeCandidate({ pr: 400 + i });
      st = reduceTrainEvent(st, { type: 'ENQUEUE_PR', eventId: `sb-enq-${i}`, atMs: i * 1000, candidate: cand }).state;
      st = reduceTrainEvent(st, {
        type: 'SPEC_RESULT',
        eventId: `sb-fail-${i}`,
        atMs: i * 1000 + 500,
        pr: cand.pr,
        headSha: cand.headSha,
        outcome: 'fail',
        cause: 'churn',
        mergedChecksMinutes: 150,
      }).state;
    }
    expect(st.halted).toBe(true);
    expect(st.effectiveDepth).toBe(1);
    expect(st.rollbackTriggersFired).toContain('WASTED_COMPUTE_SUSTAINED');
  });
});

describe('2x2 factorial attribution, 6-field live receipt, redaction, and guard checks', () => {
  test('marks empty pre-fix shadow cells explicitly without fabricating data and tracks ci-reuse misses', () => {
    const report = evaluateCostAndFactorialAttribution([
      { prNumber: 1, prSideRunnerMin: 980, postMergePushRunnerMin: 43.26, ciReuseHitOnMasterPush: true, flakeRegime: 'improved_flake', arm: 'serial', latencyMinutes: 40 },
      { prNumber: 2, prSideRunnerMin: 1000, postMergePushRunnerMin: 1072.26, ciReuseHitOnMasterPush: false, flakeRegime: 'improved_flake', arm: 'depth2', latencyMinutes: 25 },
    ]);
    expect(report.costRatioCeiling).toBe(1.05);
    expect(report.withinPrSideCeiling).toBe(true);
    expect(report.ciReuseMissedCount).toBe(1);
    const emptyPreFix = report.factorialCells.find((c) => c.flakeRegime === 'existing_flake' && c.arm === 'depth2');
    expect(emptyPreFix?.status).toBe('empty_zero_prospective_observations');
    expect(emptyPreFix?.sampleCount).toBe(0);
    expect(emptyPreFix?.meanLatencyMin).toBeNull();
  });

  test('builds and fail-closed validates the mandatory 6-field live shadow event receipt', () => {
    const receipt = buildLiveShadowEventReceipt({
      actualSpeculativeDepth: 2,
      prSideUsefulMin: 992.5,
      attempt1FlakeRetryMin: 12.3,
      postMergeMasterPushMin: 43.26,
      ciReuseHit: true,
      ciReuseMissedReason: null,
      discardedSpeculativeMin: 0,
      writerId: 'primary-writer',
      serialAction: 'merged',
      landedCommitSha: deterministicGitSha('c1'),
      landedTreeSha: deterministicGitSha('t1'),
      mergeMethod: 'squash',
      decidedAtUtc: '2026-12-15T09:00:00Z',
      predictedOutcome: 'would_land_clean',
      recommendedSlotIndex: 1,
      expectedSquashTreeSha: deterministicGitSha('t1'),
      failClosedReason: null,
      divergenceClassification: 'exact_match',
    });
    expect(validateLiveShadowEventReceipt(receipt).ok).toBe(true);
    expect(validateLiveShadowEventReceipt({ ...receipt, actual_speculative_depth: 3 }).ok).toBe(false);
    expect(validateLiveShadowEventReceipt({ ...receipt, zero_shadow_merge_authority_confirmed: false }).ok).toBe(false);
  });

  test('redacts secrets in error envelopes, omits unconditional --allow-repo-commands, and checks docs/module limits', () => {
    const secret = ['ghp', '1234567890abcdefghijklmnopqrstuvwx99'].join('_');
    expect(redactTrainCause(`auth failed with ${secret}`)).not.toContain(secret);

    expect(TRAIN_RESULT_CODES.TRAIN_BINDING_MISMATCH.fix).not.toContain('--allow-repo-commands');
    expect(TRAIN_RESULT_CODES.TRAIN_SPEC_OUTCOME_UNKNOWN.fix).not.toContain('--allow-repo-commands');

    const consentFix = formatRepoCommandsFix(['run', '--max-depth', '2']);
    expect(consentFix).toContain('run --max-depth 2 --allow-repo-commands');
    expect(consentFix).not.toContain('--shadow-only');

    const env = buildTrainErrorEnvelope({
      code: 'TRAIN_BINDING_MISMATCH',
      context: {
        version: '2.0.0-shadow',
        command: 'shadow',
        max_depth: 2,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_MERGE_TRAIN_ENABLED'],
        cause: `token=${secret}`,
      },
    });
    expect(env.context.cause).not.toContain(secret);
    expect(formatTrainErrorStderr(env)).not.toContain(secret);

    // Every TRAIN_* anchor resolves inside docs/merge-train.md
    const docText = fs.readFileSync('docs/merge-train.md', 'utf8');
    for (const [code, entry] of Object.entries(TRAIN_RESULT_CODES)) {
      expect(docText, `missing anchor for ${code}`).toContain(`<a id="${entry.anchor}"></a>`);
    }

    // Every new module stays strictly <= 800 lines and <= 150 lines per function
    const files = [
      'lib/result-codes-train.ts',
      'lib/merge-train/types.ts',
      'lib/merge-train/event-types.ts',
      'lib/merge-train/crypto.ts',
      'lib/merge-train/checks.ts',
      'lib/merge-train/metrics.ts',
      'lib/merge-train/cas.ts',
      'lib/merge-train/reducer.ts',
      'lib/merge-train/sandbox.ts',
      'lib/merge-train/replay-adapter.ts',
      'lib/merge-train/replay-corpus.ts',
      'lib/merge-train/shadow.ts',
      'lib/merge-train/cli.ts',
    ];
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      expect(countLines(src), `${f} exceeds ${MAX_MODULE_LINES} lines`).toBeLessThanOrEqual(MAX_MODULE_LINES);
      const over = measureFunctions(src).filter((fn) => fn.lines > MAX_FUNCTION_LINES);
      expect(over, `${f} has functions > ${MAX_FUNCTION_LINES} lines`).toEqual([]);
    }
  });
});
