/**
 * Core types, constants, kill-switch truth table, and schema-aligned event
 * structures for deterministic depth <= 3 speculative merge validation.
 *
 * Stage 2 bounded live shadow is strictly capped at max_depth = 2 with zero
 * live merge authority. Offline counterfactual replay continues to support
 * depth 1, 2, and 3 for empirical comparison.
 */

export type TrainDepth = 1 | 2 | 3;
export type ShadowDepth = 1 | 2;
export type MergeMethod = 'merge' | 'squash';
export type HistoryPolicy = 'merge-only' | 'squash-ok' | 'no-rewrite' | 'squash';
export type CiReuseMissedReason =
  | 'non_strict_stale_base_tree_divergence'
  | 'release_pr_cheap_tier_no_full_ci_dispatch'
  | 'r81_docs_fast_path_no_full_ci_dispatch'
  | 'release_interposition_tree_divergence'
  | 'other_reuse_rejection';
export type CheckConclusion =
  | 'success'
  | 'failure'
  | 'pending'
  | 'neutral'
  | 'skipped'
  | 'cancelled'
  | 'missing'
  | 'unknown';

export type SpeculativeOutcome = 'pass' | 'fail' | 'conflict' | 'unknown';
export type ProvenanceLabel = 'OBSERVED_HISTORICAL' | 'SIMULATED_COUNTERFACTUAL';
export type AuthorityMode =
  | 'read_only_replay'
  | 'shadow_zero_merge_authority'
  | 'single_writer_canary';

export type SlotStatus =
  | 'queued'
  | 'preparing'
  | 'validating'
  | 'spec_green'
  | 'spec_unknown'
  | 'landing_cas'
  | 'landed'
  | 'invalidated'
  | 'held_dependency'
  | 'blocked_release_barrier'
  | 'evicted_conflict'
  | 'evicted_failed'
  | 'cancelled'
  | 'fallback_serial'
  | 'reconcile_required';

export type TrainErrorCode =
  | 'TRAIN_BINDING_MISMATCH'
  | 'TRAIN_REQUIRED_CHECK_MISSING'
  | 'TRAIN_SPEC_OUTCOME_UNKNOWN'
  | 'TRAIN_RELEASE_BARRIER_ACTIVE'
  | 'TRAIN_WRITER_LOCK_HELD'
  | 'TRAIN_MERGE_OUTCOME_UNKNOWN'
  | 'TRAIN_LANDED_TREE_MISMATCH'
  | 'TRAIN_IDENTITY_UNCERTAIN'
  | 'TRAIN_COMPUTE_CAP_EXCEEDED'
  | 'TRAIN_ADMISSION_REFUSED'
  | 'TRAIN_DUPLICATE_WRITER_DETECTED'
  | 'TRAIN_LOCK_FROZEN';

export type AutoRollbackTrigger =
  | 'UNSAFE_DIVERGENCE'
  | 'LANDED_TREE_MISMATCH'
  | 'DUPLICATE_WRITER_DETECTED'
  | 'ATTRIBUTABLE_REVERT'
  | 'WASTED_COMPUTE_SUSTAINED'
  | 'BINDING_UNPROVABLE';

export const STAGE2_MAX_SHADOW_DEPTH: ShadowDepth = 2;
export const PROVISIONAL_DEFAULT_DEPTH: TrainDepth = 2;
export const COST_RATIO_CEILING = 1.05;
export const ROLLING_WINDOW_SLOTS = 10;

export const OFFLINE_SCOPE_STATEMENT =
  'Offline deterministic simulation establishes bounded zero-authority live-shadow measurement readiness only, NOT production merge authority.';

/** Default GitHub Ruleset 24519255 required checks for garrytan/gbrain. */
export const DEFAULT_RULESET_24519255_CHECKS: readonly string[] = Object.freeze([
  'contributor-gate',
  'typecheck',
  'verify',
  'gitleaks',
  'semgrep',
  'dependency-audit',
  'keyless',
  'executed-receipts',
  'stress-changed-tests / stress-changed-tests result',
  'rust-addon-required',
]);

export const DEFAULT_RULESET_ID = 24519255;
export const DEFAULT_RULESET_INTEGRATION_ID = 15368;

/** Default Tier-B full-CI checks required before landing ordinary PRs. */
export const DEFAULT_TIER_B_CHECKS: readonly string[] = Object.freeze([
  'full-suite',
  'e2e-full-suite',
  'Rust master preserved (base)',
]);

/** Release PRs run cheap pull_request checks plus base native preservation. */
export const DEFAULT_RELEASE_TIER_B_CHECKS: readonly string[] = Object.freeze([
  'Rust master preserved (base)',
]);

/** Reconciled runner-minute baselines (PR-side and end-to-end incl. post-merge CI). */
export const DEFAULT_BASELINE_SLOT_PR_RUNNER_MIN = 992.5;
export const DEFAULT_BASELINE_SLOT_E2E_RUNNER_MIN = 1687.28;
export const PR_11493_DEDUPED_RERUN_DELTA_MIN = 12.3;

/**
 * Complete protected control-plane & CI self-attestation blocklist (9 paths)
 * plus schema migrations, .gstack policies, and .gitattributes.
 */
export const DEFAULT_PROTECTED_CONTROL_PREFIXES: readonly string[] = Object.freeze([
  '.github/workflows/',
  '.github/workflows/test.yml',
  '.github/workflows/e2e.yml',
  '.gstack/ship-policy.json',
  '.gstack/pregate.json',
  '.gitattributes',
  'scripts/ci-reuse.ts',
  'scripts/ci-full-suite-tree.sh',
  'scripts/ci-executed-counts.ts',
  'scripts/ci-manifest.ts',
  'scripts/lib/gh-issue.ts',
  'scripts/pregate-remote-gate.sh',
  'scripts/ci-ubicloud.ts',
  'src/core/schema-migrations/',
]);

export const DEFAULT_NO_MERGE_PATHS: readonly string[] = Object.freeze([
  'plugins/gbrain-context-engine/index.js',
]);

export const DEFAULT_BINARY_PREFIXES: readonly string[] = Object.freeze([
  'native/locks/prebuilds/',
]);

export const RELEASE_BRANCH_RE = /^release\/v\d+\.\d+\.\d+(?:\.\d+)?$/i;

export interface CheckStatusRecord {
  readonly name: string;
  readonly conclusion: CheckConclusion;
  readonly integrationId: number;
  readonly checkRunId?: number;
  readonly checkSuiteId?: number;
  readonly triggerEvent?: 'pull_request' | 'workflow_dispatch' | 'push' | 'closed';
  readonly startedAtMs?: number;
  readonly completedAtMs?: number;
}

export interface WorkflowRunMetadata {
  readonly checkSuiteId: number;
  readonly event: 'pull_request' | 'workflow_dispatch' | 'push' | 'closed' | 'pull_request_target';
  readonly conclusion: CheckConclusion;
  readonly jobsCount?: number;
}

export interface PaginatedCheckRunPage {
  readonly page: number;
  readonly perPage: number;
  readonly totalCount: number;
  readonly checkRuns: readonly CheckStatusRecord[];
}

export interface RepoPolicy {
  readonly repo: string;
  readonly targetBranch: string;
  readonly history: HistoryPolicy;
  readonly soleWriterId: string;
  readonly rulesetId?: number;
  readonly requiredChecks: readonly string[];
  readonly tierBRequiredChecks: readonly string[];
  readonly releaseTierBRequiredChecks?: readonly string[];
  readonly requiredIntegrationId: number;
  readonly mergeCommitPaths: readonly string[];
  readonly protectedControlPrefixes: readonly string[];
  readonly noMergePaths: readonly string[];
  readonly binaryPrefixes: readonly string[];
  readonly stampFiles: readonly string[];
  readonly dependencyLockfiles: readonly string[];
}

export const DEFAULT_REPO_POLICY: RepoPolicy = Object.freeze({
  repo: 'garrytan/gbrain',
  targetBranch: 'master',
  history: 'no-rewrite',
  soleWriterId: 'primary-writer',
  rulesetId: DEFAULT_RULESET_ID,
  requiredChecks: DEFAULT_RULESET_24519255_CHECKS,
  tierBRequiredChecks: DEFAULT_TIER_B_CHECKS,
  releaseTierBRequiredChecks: DEFAULT_RELEASE_TIER_B_CHECKS,
  requiredIntegrationId: DEFAULT_RULESET_INTEGRATION_ID,
  mergeCommitPaths: Object.freeze([]),
  protectedControlPrefixes: DEFAULT_PROTECTED_CONTROL_PREFIXES,
  noMergePaths: DEFAULT_NO_MERGE_PATHS,
  binaryPrefixes: DEFAULT_BINARY_PREFIXES,
  stampFiles: Object.freeze([
    'VERSION',
    'package.json',
    'CHANGELOG.md',
    'src/core/behavior-changes.generated.ts',
  ]),
  dependencyLockfiles: Object.freeze(['bun.lock', 'package.json', 'Cargo.lock']),
});

export interface TrainConfig {
  readonly configuredMaxDepth: TrainDepth;
  readonly rollingWindowSize: number;
  readonly sampleFloor: number;
  readonly wastedComputeCapRatio: number;
  readonly baselineSlotRunnerMin: number;
  readonly coldStartWasteSafetyCapMin: number;
  readonly churnThrottleDepth2Rate: number;
  readonly churnThrottleDepth1Rate: number;
  readonly cleanLandingsToRecover: number;
  readonly sustainedComputeBreachLimit: number;
  readonly trainEnabled: boolean;
  readonly canaryLiveMergeEnabled: boolean;
  readonly shadowOnly: boolean;
}

export function defaultTrainConfig(overrides: Partial<TrainConfig> = {}): TrainConfig {
  const sampleFloor = overrides.sampleFloor ?? 3;
  const wastedComputeCapRatio = overrides.wastedComputeCapRatio ?? 0.25;
  const baselineSlotRunnerMin =
    overrides.baselineSlotRunnerMin ?? DEFAULT_BASELINE_SLOT_PR_RUNNER_MIN;
  return Object.freeze({
    configuredMaxDepth: overrides.configuredMaxDepth ?? PROVISIONAL_DEFAULT_DEPTH,
    rollingWindowSize: overrides.rollingWindowSize ?? ROLLING_WINDOW_SLOTS,
    sampleFloor,
    wastedComputeCapRatio,
    baselineSlotRunnerMin,
    coldStartWasteSafetyCapMin:
      overrides.coldStartWasteSafetyCapMin ??
      Number((wastedComputeCapRatio * sampleFloor * baselineSlotRunnerMin).toFixed(2)),
    churnThrottleDepth2Rate: overrides.churnThrottleDepth2Rate ?? 0.35,
    churnThrottleDepth1Rate: overrides.churnThrottleDepth1Rate ?? 0.5,
    cleanLandingsToRecover: overrides.cleanLandingsToRecover ?? 3,
    sustainedComputeBreachLimit: overrides.sustainedComputeBreachLimit ?? 5,
    trainEnabled: overrides.trainEnabled ?? true,
    canaryLiveMergeEnabled: overrides.canaryLiveMergeEnabled ?? false,
    shadowOnly: overrides.shadowOnly ?? true,
  });
}

export type KillSwitchMode =
  | 'shadow_disabled'
  | 'shadow_only'
  | 'serial_fallback'
  | 'live_merge_requested';

/**
 * Total, fail-closed orthogonal kill-switch resolver (unset or invalid -> 0 / OFF):
 * - --shadow-only + GSTACK_MERGE_TRAIN_ENABLED=1 => shadow_only (ignores canary flag)
 * - --shadow-only + GSTACK_MERGE_TRAIN_ENABLED!=1 => shadow_disabled (exit 0, zero writes, never serial merge)
 * - non-shadow without BOTH flags == 1 => serial_fallback (Depth 1 serial)
 * - non-shadow with BOTH flags == 1 => live_merge_requested (hard-refused in Stage 2 zero-authority build)
 */
export function resolveKillSwitchMode(env: {
  readonly GSTACK_MERGE_TRAIN_ENABLED?: string;
  readonly GBRAIN_MERGE_TRAIN_CANARY?: string;
  readonly shadowOnlyFlag?: boolean;
}): KillSwitchMode {
  const engineOn = env.GSTACK_MERGE_TRAIN_ENABLED === '1';
  const canaryOn = env.GBRAIN_MERGE_TRAIN_CANARY === '1';
  if (env.shadowOnlyFlag) {
    return engineOn ? 'shadow_only' : 'shadow_disabled';
  }
  if (!engineOn || !canaryOn) return 'serial_fallback';
  return 'live_merge_requested';
}

export interface PullRequestCandidate {
  readonly pr: number;
  readonly headSha: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly isCrossRepository: boolean;
  readonly isDraft: boolean;
  readonly isRelease: boolean;
  readonly releaseVersion?: string;
  readonly priority: 'hotfix' | 'normal';
  readonly dependsOnPr?: number;
  readonly touchedFiles: readonly string[];
  readonly baseModifiedSinceMergeBaseFiles?: readonly string[];
  readonly hasPinAcceptance: boolean;
  readonly hasLandPlan: boolean;
  readonly reviewApproved: boolean;
  readonly openReviewFindingsCount?: number;
  readonly workflowEnvDigest: string;
  readonly requiredChecks: readonly CheckStatusRecord[];
  readonly tierBChecks?: readonly CheckStatusRecord[];
  readonly paginationComplete?: boolean;
  readonly joblessFailedWorkflowRuns?: number;
  readonly dependencyDriftWithPrefix?: boolean;
  readonly enqueuedAtMs: number;
}

export interface AncestorBinding {
  readonly pr: number;
  readonly headSha: string;
  readonly expectedLandedTreeSha: string;
  readonly mergeMethod: MergeMethod;
}

export interface SixTupleBindingProof {
  readonly baseSha: string;
  readonly orderedAncestors: readonly AncestorBinding[];
  readonly prHeadSha: string;
  readonly expectedLandedTreeSha: string;
  readonly mergeMethod: MergeMethod;
  readonly workflowEnvDigest: string;
  readonly requiredChecksDigest: string;
}

export interface BindingVerificationResult {
  readonly ok: boolean;
  readonly code?: TrainErrorCode;
  readonly reasons: readonly string[];
}

export interface AdmissionResult {
  readonly admitted: boolean;
  readonly mode: 'speculative' | 'serial_fallback' | 'refused';
  readonly reason?: string;
  readonly code?: TrainErrorCode;
}

export interface TrainSlot {
  readonly slotIndex: 0 | 1 | 2;
  readonly pr: number;
  readonly headSha: string;
  readonly priority: 'hotfix' | 'normal';
  readonly isRelease: boolean;
  readonly mergeMethod: MergeMethod;
  readonly touchedFiles: readonly string[];
  readonly status: SlotStatus;
  readonly binding: SixTupleBindingProof;
  readonly workerPidGroupId: string;
  readonly speculativeOutcome?: SpeculativeOutcome;
  readonly mergedChecksMinutes: number;
  readonly startedAtMs: number;
  readonly updatedAtMs: number;
}

export interface PendingLandOp {
  readonly opId: string;
  readonly pr: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly expectedLandedTreeSha: string;
  readonly mergeMethod: MergeMethod;
  readonly writerId: string;
  readonly startedAtMs: number;
}

export interface WriterLockState {
  readonly held: boolean;
  readonly ownerLaneId: string | null;
  readonly phase: 'between' | 'freeze';
  readonly pendingOp: PendingLandOp | null;
  /** Must stay null so process-scoped locks never auto-steal unreconciled merges. */
  readonly expiresAt: null;
  readonly freezeReason?: string;
}

/** Standard FreezeRecord shape compatible with merge-queue inventory readers. */
export interface SpecTrainFreezeRecord {
  readonly schema: 1;
  readonly kind: 'freeze';
  readonly train: 'spec-train';
  readonly note_key: string;
  readonly repo_key: string;
  readonly merged: readonly string[];
  readonly unmerged: readonly { readonly pr: string; readonly head: string }[];
  readonly main: { readonly sha: string; readonly tree: string };
  readonly backstop: { readonly nonce: string; readonly run: number | null; readonly state: string } | null;
  readonly repair: { readonly pr: string; readonly head: string; readonly train: string | null } | null;
  readonly reason: string;
  readonly pr: number;
  readonly head_sha: string;
  readonly expected_tree_sha: string;
  readonly actual_tree_sha: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly cleared_at: string | null;
  readonly cleared_by: string | null;
  readonly cleared_by_repair_sha?: string | null;
}

export interface ReleaseSnapshot {
  readonly releasePr: number;
  readonly releaseVersion: string;
  readonly previousBaseSha: string;
  readonly releaseCommitSha: string;
  readonly releaseTreeSha: string;
  readonly recordedAtMs: number;
}

export interface RollingSlotRecord {
  readonly seq: number;
  readonly pr: number;
  readonly kind:
    | 'landed'
    | 'invalidated_churn'
    | 'invalidated_author'
    | 'evicted_failed'
    | 'evicted_conflict'
    | 'spec_unknown';
  readonly mergedChecksMinutes: number;
  readonly speculativeDepth: TrainDepth;
}

export interface CancellationReceipt {
  readonly workerPidGroupId: string;
  readonly pr: number;
  readonly headSha: string;
  readonly reason: string;
  readonly atMs: number;
}

export interface DependencyWakeEvent {
  readonly wakeId: string;
  readonly dependentPr: number;
  readonly unblockedByPr: number;
  readonly baseSha: string;
  readonly atMs: number;
}

export interface AuditLogEntry {
  readonly seq: number;
  readonly atMs: number;
  readonly eventId: string;
  readonly action: string;
  readonly pr?: number;
  readonly code?: TrainErrorCode;
  readonly detail: string;
}

export interface EvictionBanKey {
  readonly pr: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reason: string;
}

export interface TrainState {
  readonly repo: string;
  readonly targetBranch: string;
  readonly currentBaseSha: string;
  readonly currentBaseTreeSha: string;
  readonly currentWorkflowEnvDigest: string;
  readonly config: TrainConfig;
  readonly policy: RepoPolicy;
  readonly effectiveDepth: TrainDepth;
  readonly activeSlots: readonly TrainSlot[];
  readonly waitingQueue: readonly PullRequestCandidate[];
  readonly heldDependencies: readonly PullRequestCandidate[];
  readonly serialFallbackQueue: readonly { pr: number; headSha: string; reason: string }[];
  readonly evictionBans: readonly EvictionBanKey[];
  readonly activeReleaseBarrierPr: number | null;
  readonly releaseSnapshots: readonly ReleaseSnapshot[];
  readonly writerLock: WriterLockState;
  readonly freezeRecord: SpecTrainFreezeRecord | null;
  readonly identityUncertain: boolean;
  readonly halted: boolean;
  readonly fallbackMode: 'train' | 'serial' | 'frozen';
  readonly rollbackTriggersFired: readonly AutoRollbackTrigger[];
  readonly processedEventIds: readonly string[];
  readonly emittedWakeIds: readonly string[];
  readonly dependencyWakes: readonly DependencyWakeEvent[];
  readonly cancellations: readonly CancellationReceipt[];
  readonly rollingWindow: readonly RollingSlotRecord[];
  readonly consecutiveChurnInvalidations: number;
  readonly consecutiveCleanLandings: number;
  readonly sustainedComputeBreachSlots: number;
  readonly lifetimeLandedCount: number;
  readonly lifetimeLandedCiMinutes: number;
  readonly lifetimeWastedSpecCiMinutes: number;
  readonly unknownOutcomesCount: number;
  readonly landedTreeMismatchCount: number;
  readonly unsafeDivergenceCount: number;
  readonly landedPrs: readonly number[];
  readonly seq: number;
  readonly auditLog: readonly AuditLogEntry[];
}

export type TrainEvent =
  | { readonly type: 'ENQUEUE_PR'; readonly eventId: string; readonly atMs: number; readonly candidate: PullRequestCandidate }
  | {
      readonly type: 'SPEC_RESULT';
      readonly eventId: string;
      readonly atMs: number;
      readonly pr: number;
      readonly headSha: string;
      readonly outcome: SpeculativeOutcome;
      readonly mergedChecksMinutes: number;
      readonly cause?: 'churn' | 'author' | 'conflict' | 'test_failure' | 'unknown';
      readonly retryableFlake?: boolean;
      readonly downstreamWastedMinutes?: number;
    }
  | { readonly type: 'HEAD_MOVED'; readonly eventId: string; readonly atMs: number; readonly pr: number; readonly newHeadSha: string }
  | {
      readonly type: 'BASE_MOVED_EXTERNAL';
      readonly eventId: string;
      readonly atMs: number;
      readonly newBaseSha: string;
      readonly newBaseTreeSha: string;
      readonly newWorkflowEnvDigest?: string;
    }
  | { readonly type: 'PRIORITY_REORDER'; readonly eventId: string; readonly atMs: number; readonly orderedWaitingPrs: readonly number[] }
  | {
      readonly type: 'START_LANDING_CAS';
      readonly eventId: string;
      readonly atMs: number;
      readonly pr: number;
      readonly writerId: string;
      readonly liveBaseSha: string;
      readonly liveWorkflowEnvDigest: string;
      readonly liveCandidate: PullRequestCandidate;
    }
  | {
      readonly type: 'COMPLETE_LANDING_CAS';
      readonly eventId: string;
      readonly atMs: number;
      readonly opId: string;
      readonly status: 'merged' | 'outcome_unknown';
      readonly landedCommitSha?: string;
      readonly landedTreeSha?: string;
      readonly observedRerootNextTreeSha?: string;
      readonly observedRerootTreeByPr?: Readonly<Record<number, string>>;
      readonly mergedChecksMinutes?: number;
    }
  | {
      readonly type: 'RECONCILE_PENDING_LAND';
      readonly eventId: string;
      readonly atMs: number;
      readonly readback:
        | { readonly kind: 'merged'; readonly landedCommitSha: string; readonly landedTreeSha: string; readonly observedRerootNextTreeSha?: string }
        | { readonly kind: 'open_base_unchanged' }
        | { readonly kind: 'unknown' };
    }
  | { readonly type: 'IDENTITY_STATUS'; readonly eventId: string; readonly atMs: number; readonly uncertain: boolean; readonly reason?: string }
  | { readonly type: 'KILL_SWITCH'; readonly eventId: string; readonly atMs: number; readonly enabled: boolean }
  | { readonly type: 'ATTRIBUTABLE_REVERT'; readonly eventId: string; readonly atMs: number; readonly pr: number; readonly reason: string };

export * from './event-types';
