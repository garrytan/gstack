/**
 * Draft 2020-12 shadow event stream types for offline replay and bounded live shadow
 * telemetry (schema_version "1.0.0").
 */
import type { MergeMethod, ShadowDepth, TrainDepth } from './types';

export type AuthorityMode = 'read_only_replay' | 'shadow_zero_merge_authority';
export type CiReuseMissedReason =
  | 'non_strict_stale_base_tree_divergence' | 'release_pr_cheap_tier_no_full_ci_dispatch'
  | 'r81_docs_fast_path_no_full_ci_dispatch' | 'release_interposition_tree_divergence' | 'other_reuse_rejection';

export interface BoundCheckEventRecord {
  readonly context: string; readonly integration_id: number; readonly check_run_id: number;
  readonly head_sha: string; readonly status: 'completed' | 'in_progress' | 'queued';
  readonly conclusion: 'success' | 'failure' | 'cancelled' | 'timed_out' | 'skipped' | 'neutral' | 'action_required' | 'stale' | null;
  readonly completed_at_utc: string | null;
}

export interface ShadowEventRecord {
  readonly event_id: string; readonly seq: number; readonly timestamp_utc: string; readonly train_id: string;
  readonly slot_index: 0 | 1 | 2; readonly slot_key: string; readonly active_depth_cap: TrainDepth;
  readonly pr_number: number; readonly pr_kind: 'ordinary' | 'release' | 'revert';
  readonly event_type:
    | 'slot_admitted' | 'spec_started' | 'spec_completed' | 'slot_invalidated' | 'slot_evicted'
    | 'slot_rerooted' | 'dependent_held' | 'dependent_woken' | 'release_barrier_entered'
    | 'release_barrier_released' | 'cas_land_attempted' | 'cas_land_succeeded' | 'cas_land_refused'
    | 'landed_tree_verified' | 'landed_tree_mismatch_frozen' | 'duplicate_writer_frozen'
    | 'identity_uncertain_fallback' | 'depth_throttled' | 'depth_restored' | 'serial_fallback_triggered'
    | 'auto_rollback_triggered' | 'shadow_comparison_recorded';
  readonly slot_state:
    | 'queued' | 'spec_running' | 'spec_green_bound' | 'spec_unknown_counterfactual' | 'spec_failed'
    | 'invalidated' | 'evicted' | 'held_dependency' | 'landing_cas' | 'landed_verified'
    | 'frozen' | 'serial_fallback';
  readonly invalidation_reason:
    | 'none' | 'head_moved' | 'base_moved' | 'ancestor_failed' | 'ancestor_invalidated' | 'merge_conflict'
    | 'workflow_env_drift' | 'release_interposition' | 'missing_required_checks' | 'binding_mismatch'
    | 'retry_reenqueue' | 'unknown_outcome' | 'wasted_compute_cap' | 'churn_cap' | 'duplicate_writer'
    | 'landed_tree_mismatch' | 'identity_uncertain';
  readonly idempotency_key: string; readonly duplicate_event_suppressed: boolean;
  readonly dependent_pr_numbers: readonly number[]; readonly dependent_hold_enforced: boolean;
  readonly speculative_ci_outcome: 'pass' | 'fail' | 'conflict' | 'unknown' | 'not_run' | 'missing_checks' | 'cancelled';
  readonly speculative_outcome_evidence: 'observed_github_ci' | 'observed_bare_sandbox_merge' | 'unobserved_counterfactual_unknown' | 'synthetic_fault_injection';
  readonly binding: {
    readonly base_sha: string;
    readonly ordered_ancestors: readonly { readonly slot_index: 0 | 1; readonly pr_number: number; readonly head_sha: string; readonly expected_squash_tree_sha: string }[];
    readonly ordered_head_shas: readonly string[]; readonly pr_head_sha: string; readonly expected_squash_tree_sha: string;
    readonly workflow_env_pin: { readonly workflow_tree_sha256: string; readonly runner_class: string; readonly workflow_paths: readonly string[]; readonly env_drift_detected: boolean };
    readonly required_checks_bound: {
      readonly ruleset_id: number; readonly integration_id: number; readonly speculative_green_substituted: boolean;
      readonly ruleset_checks: readonly BoundCheckEventRecord[]; readonly tier_b_checks: readonly BoundCheckEventRecord[];
      readonly required_checks_digest: string; readonly all_required_checks_green: boolean;
      readonly review_receipt_bound: { readonly ship_receipt_head_sha: string; readonly open_review_findings_count: number; readonly reviewed_head_matches_pr_head: boolean };
    };
    readonly identity_certain: boolean; readonly release_barrier_active: boolean; readonly release_snapshot_tag: string | null;
  };
  readonly cas: {
    readonly writer_id: string; readonly writer_authorized: boolean; readonly merge_mutation_attempted: boolean;
    readonly expected_base_sha: string; readonly observed_base_sha: string; readonly match_head_commit_sha: string;
    readonly cas_result: 'not_attempted' | 'succeeded' | 'refused_base_mismatch' | 'refused_head_mismatch' | 'refused_binding_invalid' | 'refused_duplicate_writer' | 'refused_release_barrier' | 'refused_identity_uncertain' | 'outcome_unknown_locked';
    readonly landed_commit_sha: string | null; readonly landed_tree_sha: string | null;
    readonly landed_tree_verified: boolean; readonly train_cursor_advanced: boolean;
  };
  readonly predicted_vs_actual: {
    readonly predicted_outcome: 'would_land_clean' | 'would_invalidate' | 'would_hold_dependent' | 'would_fallback_serial' | 'unknown';
    readonly actual_outcome: 'landed_clean' | 'landed_after_retry' | 'landed_after_release_interposition' | 'reverted_post_merge' | 'not_merged_in_window';
    readonly mismatch_class: 'exact_match' | 'safe_conservative_mismatch' | 'unobservable_unknown' | 'unsafe_divergence';
    readonly divergence_reason: string | null;
  };
  readonly safety_flags: {
    readonly speculative_green_substituted_for_required_check: boolean; readonly stale_or_changed_head_bypassed: boolean;
    readonly release_barrier_violated: boolean; readonly failed_predecessor_corrupted_valid_prefix: boolean;
    readonly dependent_of_failed_slot_not_held: boolean; readonly landed_tree_mismatch: boolean;
    readonly duplicate_writer_detected: boolean; readonly uncertain_identity_proceeded_speculatively: boolean;
    readonly unknown_coerced_to_pass: boolean; readonly branch_protection_or_ci_weakened: boolean; readonly unsafe_divergence: boolean;
  };
  readonly timing: {
    readonly timing_source: 'OBSERVED_HISTORICAL' | 'SIMULATED_COUNTERFACTUAL' | 'BOUNDED_LIVE_SHADOW' | 'FAULT_INJECTION';
    readonly eligible_at_utc: string; readonly admitted_at_utc: string | null;
    readonly spec_started_at_utc: string | null; readonly spec_completed_at_utc: string | null; readonly landed_at_utc: string | null;
    readonly runner_minutes_spent: number; readonly runner_minutes_wasted: number;
    readonly wasted_compute_ratio_rolling: number | null; readonly invalidation_rate_rolling: number | null;
  };
  readonly notes: string | null;
}

export interface ShadowEventStream {
  readonly schema_version: '1.0.0'; readonly run_id: string; readonly program_id: string;
  readonly generated_at_utc: string; readonly repository: string; readonly ruleset_id: number;
  readonly run_mode: 'stage1_historical_replay' | 'stage1_fault_injection' | 'stage2_bounded_live_shadow';
  readonly epistemic_class: 'OBSERVED_HISTORICAL' | 'SIMULATED_COUNTERFACTUAL' | 'BOUNDED_LIVE_SHADOW' | 'FAULT_INJECTION';
  readonly authority_mode: AuthorityMode; readonly max_depth: TrainDepth;
  readonly sole_protected_writer: string; readonly corpus_sha256: string; readonly contract_sha256: string;
  readonly events: readonly ShadowEventRecord[];
}

export interface LiveShadowEventReceipt {
  readonly actual_speculative_depth: ShadowDepth;
  readonly observed_runner_consumption: {
    readonly pr_side_useful_min: number; readonly attempt1_flake_retry_min: number;
    readonly post_merge_master_push_min: number; readonly ci_reuse_hit: boolean;
    readonly ci_reuse_missed_reason: CiReuseMissedReason | null;
    readonly discarded_speculative_min: number; readonly total_observed_runner_min: number;
  };
  readonly serial_decision: {
    readonly writer_id: string; readonly action: 'merged' | 'held' | 'deferred' | 'not_yet_observed';
    readonly landed_commit_sha: string | null; readonly landed_tree_sha: string | null;
    readonly merge_method: MergeMethod; readonly decided_at_utc: string;
  };
  readonly shadow_recommendation: {
    readonly predicted_outcome: 'would_land_clean' | 'would_invalidate' | 'would_hold_dependent' | 'would_fallback_serial' | 'unknown';
    readonly recommended_slot_index: 0 | 1; readonly expected_squash_tree_sha: string | null;
    readonly merge_method: MergeMethod; readonly fail_closed_reason: string | null;
  };
  readonly divergence_classification: 'exact_match' | 'safe_conservative_mismatch' | 'unsafe_divergence';
  readonly zero_shadow_merge_authority_confirmed: true;
}
