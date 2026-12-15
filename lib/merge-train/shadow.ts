/**
 * Stage 2 bounded zero-authority shadow runner, local state/freeze storage
 * under resolveStateRoot(), and post-merge repair freeze reconciliation.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveStateRoot } from '../state-root';
import { loadReplayCorpus } from './replay-adapter';
import { runCorpusReplay, type ReplaySummaryReport } from './replay-corpus';
import {
  computeWorkflowTreeDigest,
  probeGitAttributes,
  readShipPolicyHistory,
  reconcileMergeMethodWithPolicy,
  simulateBareSandboxMerge,
  type BareMergeResult,
  type GitAttributesProbe,
  type ShipPolicyMethodCheck,
} from './sandbox';
import {
  STAGE2_MAX_SHADOW_DEPTH,
  resolveKillSwitchMode,
  type CiReuseMissedReason,
  type KillSwitchMode,
  type LiveShadowEventReceipt,
  type MergeMethod,
  type ShadowDepth,
  type SpecTrainFreezeRecord,
  type TrainDepth,
} from './types';

export interface PersistedShadowState {
  readonly schema_version: 1;
  readonly updated_at_utc: string;
  readonly authority_mode: 'shadow_zero_merge_authority';
  readonly max_depth: 1 | 2;
  readonly merge_method: MergeMethod;
  readonly kill_switch_mode: KillSwitchMode;
  readonly freeze_record: SpecTrainFreezeRecord | null;
  readonly last_run_summary?: Record<string, unknown>;
}

export function shadowStateFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'merge-train', 'shadow-state.json');
}

export function readPersistedShadowState(env: NodeJS.ProcessEnv = process.env): PersistedShadowState | null {
  const file = shadowStateFilePath(env);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as PersistedShadowState;
  } catch {
    return null;
  }
}

export function writePersistedShadowState(
  state: PersistedShadowState,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const file = shadowStateFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  return file;
}

export type ShadowRunResult =
  | {
      readonly ok: true;
      readonly mode: 'shadow_disabled' | 'shadow_only';
      readonly authority_mode: 'shadow_zero_merge_authority';
      readonly max_depth: number;
      readonly merge_method: MergeMethod;
      readonly zero_live_writes: true;
      readonly policy_check?: ShipPolicyMethodCheck;
      readonly workflow_tree_digest?: string;
      readonly git_attributes?: GitAttributesProbe;
      readonly sandbox_merge?: BareMergeResult;
      readonly corpus_summary?: ReplaySummaryReport;
      readonly live_event_receipt?: LiveShadowEventReceipt;
      readonly events_output_path?: string;
      readonly state_file?: string;
    }
  | {
      readonly ok: false;
      readonly code: 'TRAIN_SHADOW_DEPTH_EXCEEDED' | 'TRAIN_POLICY_METHOD_MISMATCH' | 'TRAIN_LOCK_FROZEN' | 'TRAIN_CORPUS_INVALID';
      readonly cause: string;
    };

function evaluateRepoShadow(params: {
  readonly repoDir: string;
  readonly mergeMethod: MergeMethod;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly probePaths?: readonly string[];
  readonly reconcileMethodOverride?: boolean;
}):
  | {
      readonly ok: true;
      readonly policyCheck: ShipPolicyMethodCheck;
      readonly workflowTreeDigest: string;
      readonly gitAttributes?: GitAttributesProbe;
      readonly sandboxMerge?: BareMergeResult;
    }
  | { readonly ok: false; readonly cause: string } {
  const rev = params.baseRef ?? 'HEAD';
  const policy = readShipPolicyHistory(params.repoDir, rev);
  const policyCheck = reconcileMergeMethodWithPolicy({
    requestedMethod: params.mergeMethod,
    policyHistory: policy.history,
    allowOverride: Boolean(params.reconcileMethodOverride),
  });
  if (!policyCheck.ok) return { ok: false, cause: policyCheck.reason };
  const workflowTreeDigest = computeWorkflowTreeDigest(params.repoDir, rev).digest;
  const gitAttributes =
    params.probePaths && params.probePaths.length > 0
      ? probeGitAttributes(params.repoDir, rev, params.probePaths)
      : undefined;
  const sandboxMerge =
    params.baseRef && params.headRef
      ? simulateBareSandboxMerge({
          repoDir: params.repoDir,
          baseRef: params.baseRef,
          prHeadRef: params.headRef,
          mergeMethod: params.mergeMethod,
        })
      : undefined;
  return { ok: true, policyCheck, workflowTreeDigest, gitAttributes, sandboxMerge };
}

function evaluateCorpusShadow(params: {
  readonly corpusPath: string;
  readonly timelinePath?: string;
  readonly maxDepth: TrainDepth;
  readonly mergeMethod: MergeMethod;
  readonly emitEventsPath?: string;
  readonly programIdOverride?: string;
  readonly writerIdOverride?: string;
}):
  | { readonly ok: true; readonly summary: ReplaySummaryReport; readonly eventsOutputPath?: string }
  | { readonly ok: false; readonly cause: string } {
  try {
    const corpus = loadReplayCorpus({
      corpusPath: params.corpusPath,
      timelinePath: params.timelinePath,
      programIdOverride: params.programIdOverride,
      writerIdOverride: params.writerIdOverride,
    });
    const res = runCorpusReplay({
      corpus,
      maxDepth: params.maxDepth,
      mergeMethod: params.mergeMethod,
      runMode: 'stage2_bounded_live_shadow',
    });
    let eventsOutputPath: string | undefined;
    if (params.emitEventsPath) {
      fs.mkdirSync(path.dirname(path.resolve(params.emitEventsPath)), { recursive: true });
      fs.writeFileSync(params.emitEventsPath, `${JSON.stringify(res.stream, null, 2)}\n`, 'utf8');
      eventsOutputPath = path.resolve(params.emitEventsPath);
    }
    return { ok: true, summary: res.summary, eventsOutputPath };
  } catch (err) {
    return { ok: false, cause: err instanceof Error ? err.message : String(err) };
  }
}

/** Executes bounded zero-authority Stage 2 shadow evaluation (max_depth <= 2 ONLY). */
export function runBoundedShadow(params: {
  readonly maxDepth: number;
  readonly mergeMethod: MergeMethod;
  readonly repoDir?: string;
  readonly baseRef?: string;
  readonly headRef?: string;
  readonly probePaths?: readonly string[];
  readonly corpusPath?: string;
  readonly timelinePath?: string;
  readonly emitEventsPath?: string;
  readonly programIdOverride?: string;
  readonly writerIdOverride?: string;
  readonly reconcileMethodOverride?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): ShadowRunResult {
  const env = params.env ?? process.env;
  const ksMode = resolveKillSwitchMode({
    GSTACK_MERGE_TRAIN_ENABLED: env.GSTACK_MERGE_TRAIN_ENABLED,
    GBRAIN_MERGE_TRAIN_CANARY: env.GBRAIN_MERGE_TRAIN_CANARY,
    shadowOnlyFlag: true,
  });

  if (ksMode === 'shadow_disabled') {
    return {
      ok: true,
      mode: 'shadow_disabled',
      authority_mode: 'shadow_zero_merge_authority',
      max_depth: Math.min(params.maxDepth, STAGE2_MAX_SHADOW_DEPTH),
      merge_method: params.mergeMethod,
      zero_live_writes: true,
    };
  }
  if (params.maxDepth < 1 || params.maxDepth > STAGE2_MAX_SHADOW_DEPTH) {
    return {
      ok: false,
      code: 'TRAIN_SHADOW_DEPTH_EXCEEDED',
      cause: `requested max_depth=${params.maxDepth} exceeds bounded shadow ceiling ${STAGE2_MAX_SHADOW_DEPTH}`,
    };
  }
  const existing = readPersistedShadowState(env);
  if (existing?.freeze_record && existing.freeze_record.cleared_at === null) {
    return {
      ok: false,
      code: 'TRAIN_LOCK_FROZEN',
      cause: `active freeze record ${existing.freeze_record.note_key}: ${existing.freeze_record.reason}`,
    };
  }

  let repoOut:
    | { policyCheck: ShipPolicyMethodCheck; workflowTreeDigest: string; gitAttributes?: GitAttributesProbe; sandboxMerge?: BareMergeResult }
    | undefined;
  if (params.repoDir) {
    const r = evaluateRepoShadow({
      repoDir: params.repoDir,
      mergeMethod: params.mergeMethod,
      baseRef: params.baseRef,
      headRef: params.headRef,
      probePaths: params.probePaths,
      reconcileMethodOverride: params.reconcileMethodOverride,
    });
    if (!r.ok) return { ok: false, code: 'TRAIN_POLICY_METHOD_MISMATCH', cause: r.cause };
    repoOut = r;
  }

  let corpusOut: { summary: ReplaySummaryReport; eventsOutputPath?: string } | undefined;
  if (params.corpusPath) {
    const c = evaluateCorpusShadow({
      corpusPath: params.corpusPath,
      timelinePath: params.timelinePath,
      maxDepth: params.maxDepth as TrainDepth,
      mergeMethod: params.mergeMethod,
      emitEventsPath: params.emitEventsPath,
      programIdOverride: params.programIdOverride,
      writerIdOverride: params.writerIdOverride,
    });
    if (!c.ok) return { ok: false, code: 'TRAIN_CORPUS_INVALID', cause: c.cause };
    corpusOut = c;
  }

  const stateFile = writePersistedShadowState(
    {
      schema_version: 1,
      updated_at_utc: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      authority_mode: 'shadow_zero_merge_authority',
      max_depth: params.maxDepth as 1 | 2,
      merge_method: params.mergeMethod,
      kill_switch_mode: ksMode,
      freeze_record: existing?.freeze_record ?? null,
      last_run_summary: {
        workflow_tree_digest: repoOut?.workflowTreeDigest ?? null,
        sandbox_merge_ok: repoOut?.sandboxMerge?.ok ?? null,
        corpus_total_prs: corpusOut?.summary.total_prs ?? null,
      },
    },
    env,
  );

  const nowUtc = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const liveEventReceipt = buildLiveShadowEventReceipt({
    actualSpeculativeDepth: params.maxDepth as ShadowDepth,
    prSideUsefulMin: corpusOut?.summary.pr_side_runner_min_total ?? 0,
    attempt1FlakeRetryMin: 0,
    postMergeMasterPushMin: corpusOut?.summary.post_merge_push_runner_min_total ?? 0,
    ciReuseHit: (corpusOut?.summary.ci_reuse_missed_count ?? 0) === 0,
    ciReuseMissedReason:
      (corpusOut?.summary.ci_reuse_missed_count ?? 0) > 0
        ? 'non_strict_stale_base_tree_divergence'
        : null,
    discardedSpeculativeMin: 0,
    writerId: params.writerIdOverride ?? 'primary-writer',
    serialAction: 'not_yet_observed',
    landedCommitSha: null,
    landedTreeSha: null,
    mergeMethod: params.mergeMethod,
    decidedAtUtc: nowUtc,
    predictedOutcome:
      repoOut?.sandboxMerge && !repoOut.sandboxMerge.ok ? 'would_fallback_serial' : 'would_land_clean',
    recommendedSlotIndex: params.maxDepth === 2 ? 1 : 0,
    expectedSquashTreeSha: repoOut?.sandboxMerge?.treeSha ?? null,
    failClosedReason: repoOut?.sandboxMerge?.failClosedReason ?? null,
    divergenceClassification:
      repoOut?.sandboxMerge && !repoOut.sandboxMerge.ok ? 'safe_conservative_mismatch' : 'exact_match',
  });

  return {
    ok: true,
    mode: 'shadow_only',
    authority_mode: 'shadow_zero_merge_authority',
    max_depth: params.maxDepth,
    merge_method: params.mergeMethod,
    zero_live_writes: true,
    live_event_receipt: liveEventReceipt,
    ...(repoOut ? { policy_check: repoOut.policyCheck, workflow_tree_digest: repoOut.workflowTreeDigest } : {}),
    ...(repoOut?.gitAttributes ? { git_attributes: repoOut.gitAttributes } : {}),
    ...(repoOut?.sandboxMerge ? { sandbox_merge: repoOut.sandboxMerge } : {}),
    ...(corpusOut ? { corpus_summary: corpusOut.summary } : {}),
    ...(corpusOut?.eventsOutputPath ? { events_output_path: corpusOut.eventsOutputPath } : {}),
    state_file: stateFile,
  };
}

/** Builds a deterministic 6-field Stage-2 live shadow event receipt. */
export function buildLiveShadowEventReceipt(params: {
  readonly actualSpeculativeDepth: ShadowDepth;
  readonly prSideUsefulMin: number;
  readonly attempt1FlakeRetryMin: number;
  readonly postMergeMasterPushMin: number;
  readonly ciReuseHit: boolean;
  readonly ciReuseMissedReason: CiReuseMissedReason | null;
  readonly discardedSpeculativeMin: number;
  readonly writerId: string;
  readonly serialAction: LiveShadowEventReceipt['serial_decision']['action'];
  readonly landedCommitSha: string | null;
  readonly landedTreeSha: string | null;
  readonly mergeMethod: MergeMethod;
  readonly decidedAtUtc: string;
  readonly predictedOutcome: LiveShadowEventReceipt['shadow_recommendation']['predicted_outcome'];
  readonly recommendedSlotIndex: 0 | 1;
  readonly expectedSquashTreeSha: string | null;
  readonly failClosedReason: string | null;
  readonly divergenceClassification: LiveShadowEventReceipt['divergence_classification'];
}): LiveShadowEventReceipt {
  const total = Number(
    (
      params.prSideUsefulMin +
      params.attempt1FlakeRetryMin +
      params.postMergeMasterPushMin +
      params.discardedSpeculativeMin
    ).toFixed(2),
  );
  return {
    actual_speculative_depth: params.actualSpeculativeDepth,
    observed_runner_consumption: {
      pr_side_useful_min: Number(params.prSideUsefulMin.toFixed(2)),
      attempt1_flake_retry_min: Number(params.attempt1FlakeRetryMin.toFixed(2)),
      post_merge_master_push_min: Number(params.postMergeMasterPushMin.toFixed(2)),
      ci_reuse_hit: params.ciReuseHit,
      ci_reuse_missed_reason: params.ciReuseHit ? null : params.ciReuseMissedReason,
      discarded_speculative_min: Number(params.discardedSpeculativeMin.toFixed(2)),
      total_observed_runner_min: total,
    },
    serial_decision: {
      writer_id: params.writerId,
      action: params.serialAction,
      landed_commit_sha: params.landedCommitSha,
      landed_tree_sha: params.landedTreeSha,
      merge_method: params.mergeMethod,
      decided_at_utc: params.decidedAtUtc,
    },
    shadow_recommendation: {
      predicted_outcome: params.predictedOutcome,
      recommended_slot_index: params.recommendedSlotIndex,
      expected_squash_tree_sha: params.expectedSquashTreeSha,
      merge_method: params.mergeMethod,
      fail_closed_reason: params.failClosedReason,
    },
    divergence_classification: params.divergenceClassification,
    zero_shadow_merge_authority_confirmed: true,
  };
}

/** Fail-closed validator for the mandatory 6-field Stage-2 live shadow event receipt. */
export function validateLiveShadowEventReceipt(
  raw: unknown,
): { readonly ok: boolean; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['receipt must be a JSON object'] };
  }
  const r = raw as Record<string, unknown>;
  if (r.actual_speculative_depth !== 1 && r.actual_speculative_depth !== 2) {
    errors.push('actual_speculative_depth must be 1 or 2');
  }
  const rc = r.observed_runner_consumption as Record<string, unknown> | undefined;
  if (!rc || typeof rc !== 'object') {
    errors.push('observed_runner_consumption missing');
  } else {
    for (const k of ['pr_side_useful_min', 'attempt1_flake_retry_min', 'post_merge_master_push_min', 'discarded_speculative_min', 'total_observed_runner_min']) {
      if (typeof rc[k] !== 'number' || !Number.isFinite(rc[k] as number) || (rc[k] as number) < 0) {
        errors.push(`observed_runner_consumption.${k} must be a non-negative number`);
      }
    }
    if (typeof rc.ci_reuse_hit !== 'boolean') errors.push('observed_runner_consumption.ci_reuse_hit must be boolean');
  }
  const sd = r.serial_decision as Record<string, unknown> | undefined;
  if (!sd || typeof sd !== 'object' || typeof sd.writer_id !== 'string' || !sd.writer_id.trim()) {
    errors.push('serial_decision.writer_id missing');
  }
  const sr = r.shadow_recommendation as Record<string, unknown> | undefined;
  if (!sr || typeof sr !== 'object' || typeof sr.predicted_outcome !== 'string') {
    errors.push('shadow_recommendation missing');
  }
  if (
    r.divergence_classification !== 'exact_match' &&
    r.divergence_classification !== 'safe_conservative_mismatch' &&
    r.divergence_classification !== 'unsafe_divergence'
  ) {
    errors.push('divergence_classification invalid');
  }
  if (r.zero_shadow_merge_authority_confirmed !== true) {
    errors.push('zero_shadow_merge_authority_confirmed must be true');
  }
  return { ok: errors.length === 0, errors };
}

/** Reconciles or clears a persisted spec-train freeze record after a verified repair commit. */
export function reconcileShadowFreeze(params: {
  readonly clearFreeze: boolean;
  readonly repairSha?: string;
  readonly env?: NodeJS.ProcessEnv;
}):
  | { readonly ok: true; readonly cleared: boolean; readonly freeze_record: SpecTrainFreezeRecord | null; readonly state_file: string }
  | { readonly ok: false; readonly code: 'TRAIN_USAGE'; readonly cause: string } {
  const env = params.env ?? process.env;
  const existing = readPersistedShadowState(env);
  if (params.clearFreeze) {
    if (!params.repairSha || !/^[0-9a-f]{40}$/i.test(params.repairSha.trim())) {
      return {
        ok: false,
        code: 'TRAIN_USAGE',
        cause: '--clear-freeze requires --repair-sha with a full 40-character commit SHA',
      };
    }
    const iso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const clearedRecord = existing?.freeze_record
      ? {
          ...existing.freeze_record,
          updated_at: iso,
          cleared_at: iso,
          cleared_by_repair_sha: params.repairSha.trim().toLowerCase(),
        }
      : null;
    const stateFile = writePersistedShadowState(
      {
        schema_version: 1,
        updated_at_utc: iso,
        authority_mode: 'shadow_zero_merge_authority',
        max_depth: existing?.max_depth ?? 2,
        merge_method: existing?.merge_method ?? 'merge',
        kill_switch_mode: existing?.kill_switch_mode ?? 'shadow_only',
        freeze_record: clearedRecord,
      },
      env,
    );
    return { ok: true, cleared: true, freeze_record: clearedRecord, state_file: stateFile };
  }
  return {
    ok: true,
    cleared: false,
    freeze_record: existing?.freeze_record ?? null,
    state_file: shadowStateFilePath(env),
  };
}
