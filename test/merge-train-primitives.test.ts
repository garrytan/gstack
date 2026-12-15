import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  collectPaginatedCheckRuns,
  evaluateAdmission,
  isCanonicalRepoPath,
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
  computeRequiredChecksDigest,
  deterministicGitSha,
  isNewerCheckRun,
  selectLatestCheckRunsByName,
  verifyRerootTree,
} from '../lib/merge-train/crypto';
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
  type TrainState,
  type WriterLineage,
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

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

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
    expect(matchGitGlobPathspec('docs/a.md', ':(glob)docs/**')).toBe(true);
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

describe('credential redaction hardening in lib/result-codes-train.ts', () => {
  test('closes -H / attached -H<val>, prefixed snake_case/camelCase flags, quoted Bearer, JSON headers, unclosed & escaped-newline quotes, and NUL-before-scrub bypasses', () => {
    const fakePat = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const customSecret = 'super-secret-custom-runtime-val-987654';
    const pem = ['-----BEGIN ', 'RSA PRIVATE KEY-----', '\nMIIEpAsecretbody\n', '-----END ', 'RSA PRIVATE KEY-----'].join('');
    const testEnv: NodeJS.ProcessEnv = { ...process.env, CUSTOM_API_TOKEN: customSecret };

    // Attached -H<val> and spaced -H while keeping benign -h
    expect(redactTrainCommand('curl -H"X-Api-Key: SecretAttached1" -h https://example.com')).not.toContain('SecretAttached1');
    expect(redactTrainCommand('curl -H"X-Api-Key: SecretAttached1" -h https://example.com')).toContain('-h');
    expect(redactTrainCommand("curl -H'Authorization: Bearer SecretAttached2' https://example.com")).not.toContain('SecretAttached2');
    expect(redactTrainCommand('curl -HAuthorization:SecretAttached3 https://example.com')).not.toContain('SecretAttached3');
    expect(redactTrainCommand('curl -H=SecretAttached4 https://example.com')).not.toContain('SecretAttached4');
    expect(redactTrainCommand('curl -H "Authorization: Bearer SecretSpaced5"')).not.toContain('SecretSpaced5');

    // Prefixed snake_case and camelCase flags
    expect(redactTrainCommand('cli --auth_token=SecretSnake1 --githubToken SecretCamel2 --apiKey=SecretCamel3 --client_secret="Secret Snake 4"')).not.toMatch(/SecretSnake1|SecretCamel2|SecretCamel3|Secret Snake 4/);
    expect(redactTrainCommand('cli --x-api-key=SecretDash1 --access-token SecretDash2 --gh_pat=SecretPat3')).not.toMatch(/SecretDash1|SecretDash2|SecretPat3/);

    // Quoted Bearer / Basic / token, unclosed quotes, escaped-newline double quotes
    expect(redactTrainCause('Bearer "QuotedSecret1"')).not.toContain('QuotedSecret1');
    expect(redactTrainCause("Bearer 'QuotedSecret2'")).not.toContain('QuotedSecret2');
    expect(redactTrainCause('Bearer "UnclosedSecret3 trailing')).not.toContain('UnclosedSecret3');
    expect(redactTrainCause('Bearer "EscNl1\\\nEscNlSecret4"')).not.toContain('EscNlSecret4');
    expect(redactTrainCommand('cli --password="foo\\\nEscapedNlSecret5"')).not.toContain('EscapedNlSecret5');
    expect(redactTrainCommand('cli --token="unclosedFlagSecret6 rest')).not.toContain('unclosedFlagSecret6');
    expect(redactTrainCommand("cli --token 'unclosedSingleSecret7 rest")).not.toContain('unclosedSingleSecret7');
    expect(redactTrainCause('MY_TOKEN="line1\\\nEnvEscNlSecret8"')).not.toContain('EnvEscNlSecret8');
    expect(redactTrainCause('MY_TOKEN="unclosedEnvSecret9 rest')).not.toContain('unclosedEnvSecret9');

    // Quoted & JSON secret headers, escaped JSON, multi-part cookies, and newline-folded headers
    expect(redactTrainCause('Authorization: "Bearer QuotedHdrSecret1"')).not.toContain('QuotedHdrSecret1');
    expect(redactTrainCause('Authorization: "line1\\\nHdrEscNlSecret2"')).not.toContain('HdrEscNlSecret2');
    expect(redactTrainCause('Authorization: "unclosedHdrSecret3')).not.toContain('unclosedHdrSecret3');
    expect(redactTrainCause('Cookie: a="1"; session="CookieSecret4"')).not.toContain('CookieSecret4');
    expect(redactTrainCause('Authorization: Digest username="alice", response="DigestSecret5"')).not.toContain('DigestSecret5');
    expect(redactTrainCause('{"x-api-key":"JsonSecret6","status":"ok"}')).not.toContain('JsonSecret6');
    expect(redactTrainCause('{"x-api-key":"JsonSecret6","status":"ok"}')).toContain('"status":"ok"');
    expect(redactTrainCause('{"Authorization": "Bearer foo\\"bar\\\nJsonEscNl7"}')).not.toContain('JsonEscNl7');
    expect(redactTrainCause('{"x-api-key":"UnclosedJson8')).not.toContain('UnclosedJson8');
    expect(redactTrainCause('payload="{\\"x-api-key\\":\\"EscJsonSecret9\\"}"')).not.toContain('EscJsonSecret9');
    expect(redactTrainCause('Authorization:\nFoldedSecret10')).not.toContain('FoldedSecret10');
    const multiLine = redactTrainCause('Authorization: HeaderOnlySecret11\nbenign summary line');
    expect(multiLine).not.toContain('HeaderOnlySecret11');
    expect(multiLine).toContain('benign summary line');

    // Control characters stripped BEFORE secret scrubbing so NUL/control bytes cannot split Bearer/flags/URLs
    expect(redactTrainCause('Bearer\x00NulSecret1')).not.toContain('NulSecret1');
    expect(redactTrainCause('Authorization:\x00NulSecret2')).not.toContain('NulSecret2');
    expect(redactTrainCommand('cli --token\x00NulSecret3')).not.toContain('NulSecret3');
    expect(redactTrainCommand('cli --githubToken\x1fCtrlSecret4')).not.toContain('CtrlSecret4');
    expect(redactTrainCommand(['https://', 'alice', ':', 'pass\x00NulUrlSecret5', '@example.com/repo.git'].join(''))).not.toContain('NulUrlSecret5');

    // Prefix-skip spoofing
    expect(redactTrainCause('Authorization: <REDACTED> SpoofSecret1')).not.toContain('SpoofSecret1');
    expect(redactTrainCause('Bearer <REDACTED>SpoofSecret2')).not.toContain('SpoofSecret2');

    // formatRepoCommandsFix handles attached -H, prefixed camel/snake flags, NUL flags, and PEM values
    const fix = formatRepoCommandsFix([
      '--depth=2',
      '-HAuthorization: Bearer FixSecret1',
      '-H=FixSecret2',
      '-H\x00', 'FixSecret3',
      ['--auth_token', 'FixSecret4'].join('='),
      '--githubToken', 'FixSecret5',
      '--apiKey\x00', 'FixSecret6',
      `--key=${pem}`,
      `--token=${fakePat}`,
    ], testEnv);
    expect(fix).toContain('--allow-repo-commands');
    expect(fix).toContain('--depth=2');
    expect(fix).not.toMatch(/FixSecret[1-6]|MIIEpAsecretbody/);
    expect(fix).not.toContain(fakePat);

    // Full envelope, stderr, env_var_names, and 0600 diagnostic trace file
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-train-a1-'));
    tempDirs.push(tmpRoot);
    const traceEnv: NodeJS.ProcessEnv = { ...testEnv, GSTACK_STATE_ROOT: tmpRoot };
    const envObj = buildTrainErrorEnvelope({
      code: 'TRAIN_SHADOW_DEPTH_EXCEEDED',
      context: {
        version: `1.0.0-${fakePat}`,
        command: `gstack-merge-train shadow --githubToken=${fakePat} -H"x-api-key: ${customSecret}"`,
        max_depth: 3,
        merge_method: 'squash',
        shadow_only: true,
        authority_mode: 'shadow_zero_merge_authority',
        env_var_names: ['GSTACK_MERGE_TRAIN_ENABLED', fakePat, `BAD=${customSecret}`],
        cause: `Bearer\x00${customSecret} {"x-api-key":"${fakePat}"}`,
      },
      writeTrace: true,
      env: traceEnv,
    });
    expect(envObj.exit_code).toBe(TRAIN_RESULT_CODES.TRAIN_SHADOW_DEPTH_EXCEEDED.exit_code);
    expect(envObj.context.env_var_names).toEqual(['GSTACK_MERGE_TRAIN_ENABLED', '<REDACTED-ENV-NAME>', '<REDACTED-ENV-NAME>']);
    expect(JSON.stringify(envObj)).not.toContain(fakePat);
    expect(JSON.stringify(envObj)).not.toContain(customSecret);
    expect(formatTrainErrorStderr(envObj)).not.toContain(fakePat);
    expect(envObj.trace_path).toBeDefined();
    expect(fs.readFileSync(envObj.trace_path!, 'utf8')).not.toContain(fakePat);
    expect(fs.readFileSync(envObj.trace_path!, 'utf8')).not.toContain(customSecret);
    if (process.platform !== 'win32') expect(fs.statSync(envObj.trace_path!).mode & 0o777).toBe(0o600);

    const directTrace = writeRedactedTrace('gstack-merge-train shadow', 'REPO_COMMANDS_NOT_ALLOWED', `Bearer "${customSecret}"`, traceEnv);
    expect(directTrace).toBeDefined();
    expect(fs.readFileSync(directTrace!, 'utf8')).not.toContain(customSecret);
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
