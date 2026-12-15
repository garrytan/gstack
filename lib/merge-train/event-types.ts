/**
 * Draft 2020-12 shadow event stream and 6-field Stage-2 live shadow receipt types.
 */
import type {
  AuthorityMode,
  CiReuseMissedReason,
  MergeMethod,
  ShadowDepth,
  TrainDepth,
} from './types';

/** Draft 2020-12 shadow event schema structures. */
export interface BoundCheckEventRecord {
  readonly context: string;
  readonly integration_id: number | null;
  readonly check_run_id: number | null;
  readonly head_sha: string;
  readonly status: 'queued' | 'in_progress' | 'completed' | 'missing' | 'unknown';
  readonly conclusion: 'success' | 'failure' | 'pending' | 'cancelled' | 'timed_out' | 'neutral' | 'skipped' | 'missing' | 'unknown';
  readonly completed_at_utc: string | null;
}

export interface ShadowEventRecord {
  readonly event_id: string;
  readonly seq: number;
  readonly timestamp_utc: string;
  readonly train_id: string;
  readonly slot_index: 0 | 1 | 2;
  readonly slot_key: string;
  readonly active_depth_cap: 1 | 2 | 3;
  readonly pr_number: number;
  readonly pr_kind: 'ordinary' | 'release' | 'revert';
  readonly event_type:
    | 'train_formed'
    | 'slot_admitted'
    | 'spec_run_started'
    | 'spec_run_completed'
    | 'slot_invalidated'
    | 'suffix_invalidated'
    | 'independent_slot_rebuilt'
    | 'dependent_held'
    | 'release_barrier_entered'
    | 'release_barrier_cleared'
    | 'depth_throttled'
    | 'depth_restored'
    | 'cas_merge_attempted'
    | 'cas_merge_committed'
    | 'cas_merge_aborted'
    | 'landed_tree_verified'
    | 'landed_tree_mismatch'
    | 'serial_fallback_triggered'
    | 'duplicate_event_ignored'
    | 'worker_restart_reconciled'
    | 'shadow_comparison_recorded'
    | 'rollback_triggered';
  readonly slot_state:
    | 'queued'
    | 'speculating'
    | 'spec_green_bound'
    | 'spec_unknown_counterfactual'
    | 'ready_for_cas'
    | 'landing_cas'
    | 'landed_verified'
    | 'invalidated'
    | 'held_dependency'
    | 'evicted_conflict'
    | 'evicted_failed_checks'
    | 'cancelled'
    | 'serial_fallback'
    | 'rolled_back';
  readonly invalidation_reason:
    | 'none'
    | 'stale_head'
    | 'changed_head_mid_spec'
    | 'release_interposition'
    | 'base_sha_drift'
    | 'predecessor_failed'
    | 'merge_conflict'
    | 'missing_required_checks'
    | 'speculative_green_not_substitutable'
    | 'cancelled_by_user_or_lane'
    | 'queue_reordered'
    | 'duplicate_event'
    | 'worker_restart_reconciliation'
    | 'retry_reenqueue'
    | 'workflow_env_drift'
    | 'uncertain_identity_or_authority'
    | 'churn_depth_cap_reduced'
    | 'wasted_compute_cap_exceeded'
    | 'landed_tree_mismatch';
  readonly idempotency_key: string;
  readonly duplicate_event_suppressed: boolean;
  readonly dependent_pr_numbers: readonly number[];
  readonly dependent_hold_enforced: boolean;
  readonly speculative_ci_outcome: 'pass' | 'fail' | 'conflict' | 'cancelled' | 'missing_checks' | 'unknown';
  readonly speculative_outcome_evidence:
    | 'observed_github_ci'
    | 'exact_tree_match_observed'
    | 'unobserved_counterfactual_unknown'
    | 'injected_fault_test';
  readonly binding: {
    readonly base_sha: string;
    readonly ordered_ancestors: readonly {
      readonly slot_index: 0 | 1;
      readonly pr_number: number;
      readonly head_sha: string;
      readonly expected_squash_tree_sha: string;
    }[];
    readonly ordered_head_shas: readonly string[];
    readonly pr_head_sha: string;
    readonly expected_squash_tree_sha: string | null;
    readonly workflow_env_pin: {
      readonly workflow_tree_sha256: string;
      readonly runner_class: string;
      readonly workflow_paths: readonly string[];
      readonly env_drift_detected: boolean;
    };
    readonly required_checks_bound: {
      readonly ruleset_id: number;
      readonly integration_id: 15368;
      readonly speculative_green_substituted: false;
      readonly ruleset_checks: readonly BoundCheckEventRecord[];
      readonly tier_b_checks: readonly BoundCheckEventRecord[];
      readonly required_checks_digest: string;
      readonly all_required_checks_green: boolean;
      readonly review_receipt_bound: {
        readonly ship_receipt_head_sha: string | null;
        readonly open_review_findings_count: number;
        readonly reviewed_head_matches_pr_head: boolean;
      };
    };
    readonly identity_certain: boolean;
    readonly release_barrier_active: boolean;
    readonly release_snapshot_tag: string | null;
  };
  readonly cas: {
    readonly writer_id: string;
    readonly writer_authorized: boolean;
    readonly merge_mutation_attempted: boolean;
    readonly expected_base_sha: string;
    readonly observed_base_sha: string;
    readonly match_head_commit_sha: string;
    readonly cas_result:
      | 'not_attempted'
      | 'acquired'
      | 'committed'
      | 'conflict_stale_base'
      | 'conflict_stale_head'
      | 'aborted_uncertain_authority'
      | 'reconciled_after_restart';
    readonly landed_commit_sha: string | null;
    readonly landed_tree_sha: string | null;
    readonly landed_tree_verified: boolean;
    readonly train_cursor_advanced: boolean;
  };
  readonly predicted_vs_actual: {
    readonly predicted_outcome:
      | 'would_land_clean'
      | 'would_invalidate'
      | 'would_hold_dependent'
      | 'would_fallback_serial'
      | 'unknown';
    readonly actual_outcome:
      | 'landed_clean'
      | 'landed_after_retry'
      | 'landed_after_release_interposition'
      | 'reverted_post_merge'
      | 'closed_unmerged'
      | 'conflict_or_failed'
      | 'not_yet_observed'
      | 'unknown';
    readonly mismatch_class:
      | 'exact_match'
      | 'safe_conservative_mismatch'
      | 'unobservable_unknown'
      | 'unsafe_divergence';
    readonly divergence_reason: string | null;
  };
  readonly safety_flags: {
    readonly speculative_green_substituted_for_required_check: boolean;
    readonly stale_or_changed_head_bypassed: boolean;
    readonly release_barrier_violated: boolean;
    readonly failed_predecessor_corrupted_valid_prefix: boolean;
    readonly dependent_of_failed_slot_not_held: boolean;
    readonly landed_tree_mismatch: boolean;
    readonly duplicate_writer_detected: boolean;
    readonly uncertain_identity_proceeded_speculatively: boolean;
    readonly unknown_coerced_to_pass: boolean;
    readonly branch_protection_or_ci_weakened: boolean;
    readonly unsafe_divergence: boolean;
  };
  readonly timing: {
    readonly timing_source:
      | 'OBSERVED_HISTORICAL'
      | 'SIMULATED_COUNTERFACTUAL'
      | 'BOUNDED_LIVE_SHADOW'
      | 'REVERSIBLE_CANARY';
    readonly eligible_at_utc: string | null;
    readonly admitted_at_utc: string | null;
    readonly spec_started_at_utc: string | null;
    readonly spec_completed_at_utc: string | null;
    readonly landed_at_utc: string | null;
    readonly runner_minutes_spent: number;
    readonly runner_minutes_wasted: number;
    readonly wasted_compute_ratio_rolling: number | null;
    readonly invalidation_rate_rolling: number | null;
  };
  readonly notes: string | null;
}

export interface ShadowEventStream {
  readonly schema_version: '1.0.0';
  readonly run_id: string;
  readonly program_id: string;
  readonly generated_at_utc: string;
  readonly repository: string;
  readonly ruleset_id: number;
  readonly run_mode:
    | 'stage1_historical_replay'
    | 'stage1_fault_injection'
    | 'stage2_bounded_live_shadow'
    | 'stage3_reversible_canary';
  readonly epistemic_class:
    | 'OBSERVED_HISTORICAL'
    | 'SIMULATED_COUNTERFACTUAL'
    | 'BOUNDED_LIVE_SHADOW'
    | 'REVERSIBLE_CANARY';
  readonly authority_mode: AuthorityMode;
  readonly max_depth: TrainDepth;
  readonly sole_protected_writer: string;
  readonly corpus_sha256: string | null;
  readonly contract_sha256: string;
  readonly events: readonly ShadowEventRecord[];
}

export interface LiveShadowEventReceipt {
  readonly actual_speculative_depth: ShadowDepth;
  readonly observed_runner_consumption: {
    readonly pr_side_useful_min: number;
    readonly attempt1_flake_retry_min: number;
    readonly post_merge_master_push_min: number;
    readonly ci_reuse_hit: boolean;
    readonly ci_reuse_missed_reason: CiReuseMissedReason | null;
    readonly discarded_speculative_min: number;
    readonly total_observed_runner_min: number;
  };
  readonly serial_decision: {
    readonly writer_id: string;
    readonly action: 'merged' | 'held' | 'deferred' | 'not_yet_observed';
    readonly landed_commit_sha: string | null;
    readonly landed_tree_sha: string | null;
    readonly merge_method: MergeMethod;
    readonly decided_at_utc: string;
  };
  readonly shadow_recommendation: {
    readonly predicted_outcome: 'would_land_clean' | 'would_invalidate' | 'would_hold_dependent' | 'would_fallback_serial' | 'unknown';
    readonly recommended_slot_index: 0 | 1;
    readonly expected_squash_tree_sha: string | null;
    readonly merge_method: MergeMethod;
    readonly fail_closed_reason: string | null;
  };
  readonly divergence_classification: 'exact_match' | 'safe_conservative_mismatch' | 'unsafe_divergence';
  readonly zero_shadow_merge_authority_confirmed: true;
}
