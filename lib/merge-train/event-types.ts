/**
 * Draft 2020-12 shadow event stream types (schema_version "1.0.0") and
 * 6-field bounded live-shadow receipt / writer-rotation lineage schemas.
 */
import type { AuthorityMode, CiReuseMissedReason, MergeMethod, ShadowDepth, TrainDepth } from './types';

export const SHADOW_RUN_MODES = ['stage1_historical_replay', 'stage1_fault_injection', 'stage2_bounded_live_shadow', 'stage3_reversible_canary'] as const;
export type ShadowRunMode = (typeof SHADOW_RUN_MODES)[number];
export const SHADOW_EPISTEMIC_CLASSES = ['OBSERVED_HISTORICAL', 'SIMULATED_COUNTERFACTUAL', 'BOUNDED_LIVE_SHADOW', 'REVERSIBLE_CANARY'] as const;
export type ShadowEpistemicClass = (typeof SHADOW_EPISTEMIC_CLASSES)[number];
export const SHADOW_TIMING_SOURCES = SHADOW_EPISTEMIC_CLASSES;
export const SHADOW_AUTHORITY_MODES = ['read_only_replay', 'shadow_zero_merge_authority', 'single_writer_canary'] as const;
export type ShadowAuthorityMode = (typeof SHADOW_AUTHORITY_MODES)[number];
export const SHADOW_CHECK_STATUSES = ['queued', 'in_progress', 'completed', 'missing', 'unknown'] as const;
export type ShadowCheckStatus = (typeof SHADOW_CHECK_STATUSES)[number];
export const SHADOW_CHECK_CONCLUSIONS = ['success', 'failure', 'pending', 'cancelled', 'timed_out', 'neutral', 'skipped', 'missing', 'unknown'] as const;
export type ShadowCheckConclusion = (typeof SHADOW_CHECK_CONCLUSIONS)[number];
export const SHADOW_EVENT_TYPES = [
  'train_formed', 'slot_admitted', 'spec_run_started', 'spec_run_completed',
  'slot_invalidated', 'suffix_invalidated', 'independent_slot_rebuilt', 'dependent_held',
  'release_barrier_entered', 'release_barrier_cleared', 'depth_throttled', 'depth_restored',
  'cas_merge_attempted', 'cas_merge_committed', 'cas_merge_aborted',
  'landed_tree_verified', 'landed_tree_mismatch', 'serial_fallback_triggered',
  'duplicate_event_ignored', 'worker_restart_reconciled', 'shadow_comparison_recorded', 'rollback_triggered',
] as const;
export type ShadowEventType = (typeof SHADOW_EVENT_TYPES)[number];
export const SHADOW_SLOT_STATES = [
  'queued', 'speculating', 'spec_green_bound', 'spec_unknown_counterfactual',
  'ready_for_cas', 'landing_cas', 'landed_verified', 'invalidated',
  'held_dependency', 'evicted_conflict', 'evicted_failed_checks', 'cancelled', 'serial_fallback', 'rolled_back',
] as const;
export type ShadowSlotState = (typeof SHADOW_SLOT_STATES)[number];
export const SHADOW_INVALIDATION_REASONS = [
  'none', 'stale_head', 'changed_head_mid_spec', 'release_interposition', 'base_sha_drift',
  'predecessor_failed', 'merge_conflict', 'missing_required_checks', 'speculative_green_not_substitutable',
  'cancelled_by_user_or_lane', 'queue_reordered', 'duplicate_event', 'worker_restart_reconciliation',
  'retry_reenqueue', 'workflow_env_drift', 'uncertain_identity_or_authority',
  'churn_depth_cap_reduced', 'wasted_compute_cap_exceeded', 'landed_tree_mismatch',
] as const;
export type ShadowInvalidationReason = (typeof SHADOW_INVALIDATION_REASONS)[number];
export const SHADOW_SPEC_OUTCOMES = ['pass', 'fail', 'conflict', 'cancelled', 'missing_checks', 'unknown'] as const;
export type ShadowSpecOutcome = (typeof SHADOW_SPEC_OUTCOMES)[number];
export const SHADOW_SPEC_EVIDENCE = ['observed_github_ci', 'exact_tree_match_observed', 'unobserved_counterfactual_unknown', 'injected_fault_test'] as const;
export type ShadowSpecEvidence = (typeof SHADOW_SPEC_EVIDENCE)[number];
export const SHADOW_CAS_RESULTS = [
  'not_attempted', 'acquired', 'committed', 'conflict_stale_base',
  'conflict_stale_head', 'aborted_uncertain_authority', 'reconciled_after_restart',
] as const;
export type ShadowCasResult = (typeof SHADOW_CAS_RESULTS)[number];
export const SHADOW_PREDICTED_OUTCOMES = ['would_land_clean', 'would_invalidate', 'would_hold_dependent', 'would_fallback_serial', 'unknown'] as const;
export type ShadowPredictedOutcome = (typeof SHADOW_PREDICTED_OUTCOMES)[number];
export const SHADOW_ACTUAL_OUTCOMES = [
  'landed_clean', 'landed_after_retry', 'landed_after_release_interposition',
  'reverted_post_merge', 'closed_unmerged', 'conflict_or_failed', 'not_yet_observed', 'unknown',
] as const;
export type ShadowActualOutcome = (typeof SHADOW_ACTUAL_OUTCOMES)[number];
export const SHADOW_MISMATCH_CLASSES = ['exact_match', 'safe_conservative_mismatch', 'unobservable_unknown', 'unsafe_divergence'] as const;
export type ShadowMismatchClass = (typeof SHADOW_MISMATCH_CLASSES)[number];
export const CI_REUSE_STATUSES = ['hit', 'miss', 'not_eligible_blocklist', 'unknown', 'not_landed'] as const;
export type CiReuseStatus = (typeof CI_REUSE_STATUSES)[number];

export interface BoundCheckEventRecord {
  readonly context: string; readonly integration_id: number | null; readonly check_run_id?: number | null;
  readonly head_sha: string; readonly status?: ShadowCheckStatus; readonly conclusion: ShadowCheckConclusion;
  readonly completed_at_utc?: string | null;
}

export interface ShadowEventRecord {
  readonly event_id: string; readonly seq: number; readonly timestamp_utc: string; readonly train_id: string;
  readonly slot_index: 0 | 1 | 2; readonly slot_key: string; readonly active_depth_cap: TrainDepth;
  readonly pr_number: number; readonly pr_kind: 'ordinary' | 'release' | 'revert';
  readonly event_type: ShadowEventType; readonly slot_state: ShadowSlotState; readonly invalidation_reason: ShadowInvalidationReason;
  readonly idempotency_key: string; readonly duplicate_event_suppressed: boolean;
  readonly dependent_pr_numbers: readonly number[]; readonly dependent_hold_enforced: boolean;
  readonly speculative_ci_outcome: ShadowSpecOutcome; readonly speculative_outcome_evidence: ShadowSpecEvidence;
  readonly binding: {
    readonly base_sha: string;
    readonly ordered_ancestors: readonly { readonly slot_index: 0 | 1; readonly pr_number: number; readonly head_sha: string; readonly expected_squash_tree_sha: string }[];
    readonly ordered_head_shas: readonly string[]; readonly pr_head_sha: string; readonly expected_squash_tree_sha: string | null;
    readonly workflow_env_pin: { readonly workflow_tree_sha256: string; readonly runner_class: string; readonly workflow_paths: readonly string[]; readonly env_drift_detected: boolean };
    readonly required_checks_bound: {
      readonly ruleset_id: number; readonly integration_id: number; readonly speculative_green_substituted: false;
      readonly ruleset_checks: readonly BoundCheckEventRecord[]; readonly tier_b_checks: readonly BoundCheckEventRecord[];
      readonly required_checks_digest: string; readonly all_required_checks_green: boolean;
      readonly review_receipt_bound: { readonly ship_receipt_head_sha: string | null; readonly open_review_findings_count: number; readonly reviewed_head_matches_pr_head: boolean };
    };
    readonly identity_certain: boolean; readonly release_barrier_active: boolean; readonly release_snapshot_tag?: string | null;
  };
  readonly cas: {
    readonly writer_id: string; readonly writer_authorized: boolean; readonly merge_mutation_attempted: boolean;
    readonly expected_base_sha: string; readonly observed_base_sha: string; readonly match_head_commit_sha: string;
    readonly cas_result: ShadowCasResult; readonly landed_commit_sha: string | null; readonly landed_tree_sha: string | null;
    readonly landed_tree_verified: boolean; readonly train_cursor_advanced: boolean;
  };
  readonly predicted_vs_actual: {
    readonly predicted_outcome: ShadowPredictedOutcome; readonly actual_outcome: ShadowActualOutcome;
    readonly mismatch_class: ShadowMismatchClass; readonly divergence_reason: string | null;
  };
  readonly safety_flags: {
    readonly speculative_green_substituted_for_required_check: boolean; readonly stale_or_changed_head_bypassed: boolean;
    readonly release_barrier_violated: boolean; readonly failed_predecessor_corrupted_valid_prefix: boolean;
    readonly dependent_of_failed_slot_not_held: boolean; readonly landed_tree_mismatch: boolean;
    readonly duplicate_writer_detected: boolean; readonly uncertain_identity_proceeded_speculatively: boolean;
    readonly unknown_coerced_to_pass: boolean; readonly branch_protection_or_ci_weakened: boolean; readonly unsafe_divergence: boolean;
  };
  readonly timing: {
    readonly timing_source: ShadowEpistemicClass;
    readonly eligible_at_utc?: string | null; readonly admitted_at_utc?: string | null;
    readonly spec_started_at_utc?: string | null; readonly spec_completed_at_utc?: string | null; readonly landed_at_utc?: string | null;
    readonly runner_minutes_spent: number; readonly runner_minutes_wasted: number;
    readonly wasted_compute_ratio_rolling?: number | null; readonly invalidation_rate_rolling?: number | null;
  };
  readonly notes?: string | null;
}

export interface ShadowEventStream {
  readonly schema_version: '1.0.0'; readonly run_id: string; readonly program_id: string;
  readonly generated_at_utc: string; readonly repository: string; readonly ruleset_id: number;
  readonly run_mode: ShadowRunMode; readonly epistemic_class: ShadowEpistemicClass;
  readonly authority_mode: AuthorityMode; readonly max_depth: TrainDepth;
  readonly sole_protected_writer: string; readonly corpus_sha256?: string | null; readonly contract_sha256?: string;
  readonly events: readonly ShadowEventRecord[];
}

export interface WriterLineageEpoch {
  readonly lane_number: number; readonly thread: string; readonly issue: string;
  readonly status: 'retired' | 'active'; readonly active_from_utc: string | null; readonly retired_at_utc: string | null;
  readonly predecessor_thread?: string; readonly predecessor_issue?: string;
  readonly successor_thread?: string; readonly successor_issue?: string;
  readonly handoff_receipt_file?: string; readonly handoff_receipt_sha256?: string;
  readonly handoff_receipt_sha256_prefix?: string; readonly handoff_head_sha_prefix?: string;
}

export interface WriterLineage {
  readonly schema_version: '1.0.0'; readonly lineage_type: string;
  readonly repository: string; readonly ruleset_id: number; readonly epochs: readonly WriterLineageEpoch[];
}

export interface LiveShadowEventReceipt {
  readonly schema_version: '2.0.0'; readonly receipt_type: string; readonly program_id?: string; readonly issue?: string;
  readonly epistemic_class: 'BOUNDED_LIVE_SHADOW'; readonly repository: string; readonly pr_number: number;
  readonly observed_at_utc: string; readonly flake_regime: 'existing_flake' | 'improved_flake'; readonly flake_epoch?: string;
  readonly writer_lineage?: WriterLineage; readonly actual_speculative_depth: ShadowDepth;
  readonly observed_runner_consumption: {
    readonly job_id_deduped: boolean; readonly unique_job_ids: number; readonly duplicate_job_ids_deduped: number;
    readonly duplicate_runner_minutes_removed: number; readonly total_inclusive_runner_min: number;
    readonly pr_required_runner_min: number; readonly pr_retry_runner_min: number;
    readonly speculative_useful_runner_min: number; readonly speculative_discarded_runner_min: number;
    readonly post_merge_master_runner_min: number; readonly ci_reuse_status: CiReuseStatus;
    readonly ci_reuse_missed_reason?: CiReuseMissedReason | null; readonly avoidable_post_merge_recompute_runner_min: number;
  };
  readonly serial_decision: {
    readonly sole_protected_writer: string; readonly writer_id: string; readonly writer_issue: string;
    readonly lane_number: number | null; readonly handoff_receipt_file: string | null; readonly handoff_receipt_sha256_prefix: string | null;
    readonly paired_serial_observation_present: boolean; readonly action?: 'merged' | 'held' | 'deferred' | 'not_yet_observed';
    readonly actual_outcome: string; readonly landed: boolean; readonly landed_commit_sha?: string | null;
    readonly actual_landed_tree_sha: string | null; readonly merge_method?: MergeMethod; readonly decided_at_utc: string;
  };
  readonly shadow_recommendation: {
    readonly predicted_outcome: ShadowPredictedOutcome; readonly recommended_slot_index?: 0 | 1;
    readonly speculative_ci_executed: boolean; readonly speculative_ci_outcome: ShadowSpecOutcome;
    readonly unknown_preserved: boolean; readonly expected_squash_tree_sha: string | null;
    readonly merge_method?: MergeMethod; readonly fail_closed_reason?: string | null;
  };
  readonly divergence_classification: 'exact_match' | 'safe_conservative_mismatch' | 'unsafe_divergence';
  readonly zero_shadow_merge_authority_confirmed: true;
  readonly zero_shadow_merge_authority_proof: {
    readonly merge_mutations_by_train: 0; readonly authority_mode: 'shadow_zero_merge_authority';
    readonly shadow_only: true; readonly sole_protected_writer: string; readonly sole_protected_writer_issue: string;
    readonly sole_protected_writer_unchanged: true; readonly sole_protected_writer_lineage_verified: boolean;
    readonly stage3_authorized: false;
  };
}
