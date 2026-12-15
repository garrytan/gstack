/**
 * review-convergence-types — schema v1.0.0 contract types and policy defaults
 * for bounded, reversible convergence-based review continuation.
 */

export const CONVERGENCE_SCHEMA_VERSION = "1.0.0" as const;
export const CONVERGENCE_TOGGLE_ENV = "GSTACK_REVIEW_CONVERGENCE_PILOT" as const;
export const CONVERGENCE_ROLLBACK_ENV = "GSTACK_REVIEW_CONVERGENCE_ROLLBACK" as const;
export const DEFAULT_MAX_ROUNDS = 4 as const;
export const DEFAULT_MAX_CUMULATIVE_COST_USD = 150;
export const DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS = 24;
export const DEFAULT_MAX_COST_RATIO_WITHOUT_COMPLETION_GAIN = 1.25;
export const DEFAULT_MAX_LATENCY_RATIO_WITHOUT_COMPLETION_GAIN = 1.2;

export type TrajectoryClass = "converging" | "churning" | "architecturally_blocked";
export type StopDisposition = "implementation_rejected" | "temporarily_blocked" | "objective_invalidated";
export type R171StopDisposition = StopDisposition;
export type FindingSeverity = "critical" | "high" | "medium" | "low" | "advisory";
export type FindingClassification = "substantive_blocker" | "cosmetic_advisory";
export type FindingStatus = "open" | "verified_closed" | "reopened" | "new_regression";
export type ReproducerType = "failing_regression_test" | "deterministic_command" | "trace_or_diff_proof" | "none";

export type DecisionAction =
  | "allow_normal_r2"
  | "allow_autonomous_r3"
  | "allow_captain_r4"
  | "converged_zero_blockers"
  | "advisory_only_no_extra_pass"
  | "stop_hard_two_round_cap"
  | "stop_rollback_active"
  | "stop_retroactive_unlock_forbidden"
  | "stop_anti_hindsight_violation"
  | "stop_lineage_violation"
  | "stop_stale_revision"
  | "stop_evidence_incomplete"
  | "stop_objective_cost_ceiling"
  | "stop_objective_elapsed_ceiling"
  | "stop_critical_defect"
  | "stop_severe_regression"
  | "stop_captain_rescope"
  | "hard_stop_after_r4";

export interface Evidence {
  revision_sha: string;
  reproducer_type: ReproducerType;
  reproducer_ref: string;
  verification_receipt: string;
}

export interface Finding {
  finding_id: string;
  root_cause_id: string;
  classification: FindingClassification;
  severity: FindingSeverity;
  status: FindingStatus;
  is_regression: boolean;
  summary?: string;
  evidence: Evidence | null;
}

export interface RoundSnapshot {
  round_number: number;
  pr_ref: string;
  evaluated_head_sha: string;
  evaluated_tree_sha?: string | null;
  evaluated_at_utc: string;
  review_roles_completed?: string[];
  model_families_used?: string[];
  scope_drift_detected: boolean;
  scope_drift_details?: string | null;
  round_review_cost_usd?: number;
  round_implementation_cost_usd?: number;
  findings: Finding[];
}

export interface PredecessorAttempt {
  pr_ref: string;
  head_sha: string;
  rounds_used: number;
  elapsed_wall_seconds: number;
  review_cost_usd: number;
  implementation_cost_usd: number;
  disposition: StopDisposition;
  preserved_reproducers: string[];
  stopped_at_utc: string;
}

export interface ObjectiveLineage {
  objective_id: string;
  owner_captain: string;
  objective_started_at_utc: string;
  checkpoint_utc?: string | null;
  observable_trigger?: string | null;
  current_pr_ref: string;
  current_pr_elapsed_wall_seconds: number;
  current_pr_review_cost_usd: number;
  current_pr_implementation_cost_usd: number;
  predecessor_attempts: PredecessorAttempt[];
  supersedes_ref: string | null;
  material_redesign_declared: boolean;
  material_redesign_rationale?: string | null;
  architectural_delta_summary?: string | null;
  redesign_approved_by_captain?: string | null;
  inherited_reproducers: string[];
  claimed_cumulative_rounds?: number | null;
  prior_r171_stop_locked: boolean;
  prior_stopped_attempt_exists?: boolean;
}

export interface CaptainRoundAuthorization {
  captain_id: string;
  authorized_for_round: number;
  rationale: string;
  authorized_at_utc: string;
  within_existing_authority: boolean;
  target_head_sha: string;
}

export interface ShipGateState {
  mandatory_reviews_complete: boolean;
  exact_final_code_verified: boolean;
  required_ci_green: boolean;
  hard_holds_clear: boolean;
  native_decisions_clear: boolean;
}

export interface RollbackState {
  active: boolean;
  triggered_at_utc?: string | null;
  triggered_reasons: string[];
  reverted_to_policy?: "hard_two_round_cap" | "pilot_active";
}

export interface PilotPolicyConfig {
  pilot_enabled: boolean;
  toggle_env_var: typeof CONVERGENCE_TOGGLE_ENV;
  pilot_activated_at_utc?: string | null;
  max_rounds: number;
  max_cumulative_cost_usd: number;
  max_cumulative_elapsed_hours: number;
  rollback_state: RollbackState;
}

export interface DecisionPointInput {
  schema_version: typeof CONVERGENCE_SCHEMA_VERSION;
  decision_timestamp_utc: string;
  current_head_sha: string;
  current_tree_sha?: string | null;
  lineage: ObjectiveLineage;
  rounds: RoundSnapshot[];
  captain_authorization?: CaptainRoundAuthorization | null;
  ship_gates: ShipGateState;
  pilot_config: PilotPolicyConfig;
}

export interface DedupSummary {
  raw_substantive_count: number;
  deduped_open_substantive_count: number;
  previous_deduped_open_count: number | null;
  verified_closures_count: number;
  new_substantive_count: number;
  recurring_closed_count: number;
  serious_regression_count: number;
  unresolved_critical_count: number;
  cosmetic_advisory_count: number;
  current_max_severity_rank: number;
  previous_max_severity_rank: number | null;
  current_weighted_severity: number;
  previous_weighted_severity: number | null;
  failing_regression_test_reproducer_count: number;
  total_substantive_evidence_checked: number;
}

export interface ObjectiveTotals {
  objective_id: string;
  predecessor_count: number;
  objective_total_rounds: number;
  objective_elapsed_wall_seconds: number;
  objective_elapsed_hours: number;
  objective_total_review_cost_usd: number;
  objective_total_implementation_cost_usd: number;
  objective_total_cost_usd: number;
  lineage_chain: string[];
}

export interface GateResults {
  root_cause_dedup_applied: boolean;
  closures_gt_new_substantive: boolean;
  falling_severity: boolean;
  zero_serious_regressions: boolean;
  zero_scope_drift: boolean;
  fresh_evidence_and_reproducer: boolean;
  zero_unresolved_critical: boolean;
  within_cost_ceiling: boolean;
  within_elapsed_ceiling: boolean;
}

export interface ConvergenceDecision {
  schema_version: typeof CONVERGENCE_SCHEMA_VERSION;
  decision: DecisionAction;
  trajectory: TrajectoryClass;
  allow_continue: boolean;
  can_ship: boolean;
  stop_reasons: string[];
  requires_captain_rationale: boolean;
  rollback_triggered: boolean;
  next_allowed_round: number | null;
  pilot_active: boolean;
  anti_hindsight_verified: boolean;
  r171_recommended_disposition: StopDisposition | null;
  gate_results: GateResults;
  dedup_summary: DedupSummary;
  objective_totals: ObjectiveTotals;
}

export interface RollbackEvaluationInput {
  r3_r4_post_merge_escapes: number;
  r3_r4_post_merge_reverts: number;
  merges_with_unresolved_verified_blockers: number;
  counter_reset_bypasses: number;
  pilot_cost_per_correct_shipment_usd: number;
  baseline_cost_per_correct_shipment_usd: number;
  pilot_median_elapsed_hours_to_safe_land: number;
  baseline_median_elapsed_hours_to_safe_land: number;
  pilot_safe_completion_rate: number;
  baseline_safe_completion_rate: number;
  max_cost_ratio_without_completion_gain?: number;
  max_latency_ratio_without_completion_gain?: number;
}

export interface RollbackDecision {
  rollback_triggered: boolean;
  revert_to_hard_two_round_cap: boolean;
  triggered_reasons: string[];
  recommended_toggle_value: "0" | "1";
}

export const FORBIDDEN_HINDSIGHT_FIELDS: ReadonlySet<string> = new Set([
  "hidden_outcome",
  "eventual_outcome",
  "eventual_status",
  "final_disposition",
  "merged_at_utc",
  "actual_land_timestamp_utc",
  "post_merge_revert",
  "post_merge_escape",
  "post_merge_defects",
  "reverted",
  "reverted_at_utc",
  "future_rounds",
  "subsequent_rounds",
  "post_decision_outcomes",
  "post_decision_metrics",
]);
