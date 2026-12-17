/**
 * review-convergence-types — schema v1.0.0 contract types and policy defaults
 * for evidence-gated, reversible convergence-based review continuation.
 */

export const CONVERGENCE_SCHEMA_VERSION = "1.0.0" as const;
export const CONVERGENCE_SCHEMA_VERSION_V2 = "2.0.0" as const;
export type ConvergenceSchemaVersion = typeof CONVERGENCE_SCHEMA_VERSION | typeof CONVERGENCE_SCHEMA_VERSION_V2;
export const SHADOW_SCHEMA_VERSION = 2 as const;
export const TELEMETRY_CUTOVER = "pr-b-v2" as const;
export const CONVERGENCE_TOGGLE_ENV = "GSTACK_REVIEW_CONVERGENCE_PILOT" as const;
export const CONVERGENCE_DISABLED_ENV = "GSTACK_CONVERGENCE_DISABLED" as const;
export const CONVERGENCE_ROLLBACK_ENV = "GSTACK_REVIEW_CONVERGENCE_ROLLBACK" as const;
export const FUTURE_CLOCK_SKEW_MS = 5_000;
export const sanitizeStopReason = (reason: string): string =>
  reason.replace(/\bbranch=\S+/gi, "branch=<redacted>").replace(/\bbranch\s+\S+/gi, "branch <redacted>").replace(/\bmanifest\s+\S+/gi, "manifest <redacted>").replace(/(?:\/Users\/|\/home\/|C:\\\\Users\\\\)[^\s"'\)\]]+/g, "<redacted-path>");
const PERMANENT_CONVERGENCE_STOP_RE = /(?:stop_objective_cost_ceiling|stop_objective_elapsed_ceiling|stop_critical_defect|stop_captain_rescope|stop_churning|stop_severe_regression|stop_scope_drift|stop_retroactive_unlock_forbidden|persisted_rollback_active|persisted_state_unreadable|persisted_state_corrupt_json|persisted_state_not_object|persisted_state_symlink_or_oversize|persisted_state_path_unsafe|invalid_project_slug|invalid_persisted_|invalid persisted convergence state|persisted rollback_state\.active=true|persisted pilot_config\.|persisted convergence rollback\/corrupt state|cumulative objective (?:cost|elapsed time) \([^)]*\) reached ceiling)/i;
export const TRANSIENT_OR_REVERSIBLE_REFUSAL_RE = /working_tree_dirty|(?<![a-z0-9_])dirty_tree\b|working tree changed during active convergence round|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|hosted PR history|unconsumed_review_starts|unconsumed unmatched review start\(s\)|AMBIGUOUS_REVIEW_START|(?<!pilot_config\.)review_cap_mode=fixed2|fixed2_opt_out|(?<![a-z0-9_.=])fixed2\b|(?<![a-z0-9_])rollback_active\b|convergence rollback is active|enforcing hard 2-round review cap|--blocking-open|PR_ROUND_CAP:[^\n]*?(?:reached the 2-round review cap\s*\(\d+\/2\)|already spent \d+\/2 review rounds\b[^\n]*?refusing a third automated review round)/i;
export function isTransientOrReversibleStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  if (/invalid_fail_closed|persisted_rollback_active|persisted\s+pilot_config\.|pilot_config\.review_cap_mode=fixed2/i.test(sanitized) || PERMANENT_CONVERGENCE_STOP_RE.test(sanitized)) return false;
  return TRANSIENT_OR_REVERSIBLE_REFUSAL_RE.test(sanitized);
}
const ATTEMPT_SCOPED_CONVERGENCE_STOP_RE = /(?:stop_risk_escalation|risk_escalation_detected|stop_lineage_violation|lineage_violation|counter_reset_detected|missing_supersedes_ref|missing_supersedes_lineage|cost_reset_detected|elapsed_reset_detected|missing_material_redesign|missing_inherited_reproducers|invalid_lineage_metrics|stop_anti_hindsight_violation|anti_hindsight_violation|anti_hindsight|future_round_timestamp|invalid_objective_started_at|hard_stop_after_r4|hard_stop_after_r4_no_r5_loop|r5_loop_prohibited|exceeds persisted max_rounds|stop_stale_revision|stop_evidence_incomplete|stop_hard_two_round_cap|stop_rollback_active|invalid_fail_closed|invalid GSTACK_OBJECTIVE_|invalid_cost_env|invalid_elapsed_hours_env|convergence fail-closed:|converged_zero_blockers|advisory_only_no_extra_pass)/i;
export interface PermanentStopLike {
  source?: string; mark?: string; reason?: string; reversible_opt_out?: true; transient_refusal?: true; explicit_human_stop?: true;
  rounds?: number; unresolved_blockers?: readonly string[]; review_loop?: { passes?: number; rounds?: number; blocking_found?: number };
}
export function isTransientOrReversibleStop(stop: { source?: string; reason?: string; reversible_opt_out?: true; transient_refusal?: true; explicit_human_stop?: true }): boolean {
  if (stop.explicit_human_stop === true) return false;
  return stop.reversible_opt_out === true || stop.transient_refusal === true || isTransientOrReversibleStopReason(stop.reason);
}
export function isAttemptScopedStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  return !PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) && ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.test(sanitized);
}
export function isPermanentStopLock(stop: PermanentStopLike): boolean {
  if (stop.mark !== undefined && stop.mark !== "stop") return false;
  if (stop.explicit_human_stop === true) return true;
  if (isTransientOrReversibleStop(stop)) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  const sanitized = raw ? sanitizeStopReason(raw) : "";
  if (sanitized && PERMANENT_CONVERGENCE_STOP_RE.test(sanitized)) return true;
  if (sanitized && ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.test(sanitized)) return false;
  if (stop.source === "stop" || stop.mark === "stop") {
    if (sanitized && !/^PR_ROUND_CAP(?::|\s|$)/i.test(sanitized)) return true;
    const loop = stop.review_loop;
    if (loop) return (loop.passes ?? 0) >= 2 || (loop.rounds ?? 0) >= 2 || (loop.blocking_found ?? 0) > 0;
    return typeof stop.rounds === "number" && stop.rounds >= 2;
  }
  return false;
}
export function isHardPermanentStopLock(stop: PermanentStopLike): boolean {
  if (!isPermanentStopLock(stop)) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  return stop.explicit_human_stop === true || (raw.length > 0 && !/^PR_ROUND_CAP$/i.test(raw));
}
export const isPermanentConvergenceStop = (stop: PermanentStopLike): boolean => isPermanentStopLock(stop);
export const isPermanentReceiptStop = (r: { mark?: string; reason?: string; explicit_human_stop?: true; review_loop?: { passes?: number; rounds?: number; blocking_found?: number } }): boolean =>
  r.mark === "stop" && isPermanentStopLock({ source: "stop", mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop });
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
  | "allow_normal_r2" | "allow_autonomous_r3" | "allow_converging_continue" | "allow_captain_r4"
  | "converged_zero_blockers" | "advisory_only_no_extra_pass"
  | "stop_hard_two_round_cap" | "stop_rollback_active" | "stop_retroactive_unlock_forbidden"
  | "stop_anti_hindsight_violation" | "stop_lineage_violation" | "stop_stale_revision"
  | "stop_evidence_incomplete" | "stop_objective_cost_ceiling" | "stop_objective_elapsed_ceiling"
  | "stop_critical_defect" | "stop_severe_regression" | "stop_risk_escalation"
  | "stop_captain_rescope" | "hard_stop_after_r4";

export interface Evidence {
  revision_sha: string;
  reproducer_type: ReproducerType;
  reproducer_ref: string;
  verification_receipt: string;
}

export interface Finding {
  finding_id: string;
  root_cause_id: string;
  defect_fingerprint?: string | null;
  replaces_root_cause_id?: string | null;
  parent_root_cause_id?: string | null;
  split_from?: string | null;
  renamed_from?: string | null;
  classification: FindingClassification;
  severity: FindingSeverity;
  status: FindingStatus;
  is_regression: boolean;
  voice_class?: string | null;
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
  risk_escalation_detected?: boolean;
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
  closed_root_cause_ids?: string[];
  open_root_cause_ids_at_stop?: string[];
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
  claimed_cumulative_cost_usd?: number | null;
  claimed_cumulative_elapsed_wall_seconds?: number | null;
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
  review_cap_mode?: "convergence" | "fixed2";
  pilot_activated_at_utc?: string | null;
  max_rounds?: number | null;
  max_cumulative_cost_usd: number;
  max_cumulative_elapsed_hours: number;
  rollback_state: RollbackState;
}

export interface DecisionPointInput {
  schema_version: ConvergenceSchemaVersion;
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
  schema_version: ConvergenceSchemaVersion;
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
  r3_r4_post_merge_escapes?: number;
  r3_r4_post_merge_reverts?: number;
  r3_plus_post_merge_escapes?: number;
  r3_plus_post_merge_reverts?: number;
  merges_with_unresolved_verified_blockers: number;
  counter_reset_bypasses: number;
  runaway_unstopped_loops?: number;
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
  recommended_cap_mode?: "convergence" | "fixed2";
}

export const FORBIDDEN_HINDSIGHT_FIELDS: ReadonlySet<string> = new Set([
  "hidden_outcome", "eventual_outcome", "eventual_status", "final_disposition", "merged_at_utc",
  "actual_land_timestamp_utc", "post_merge_revert", "post_merge_escape", "post_merge_defects",
  "reverted", "reverted_at_utc", "future_rounds", "subsequent_rounds", "post_decision_outcomes", "post_decision_metrics",
]);

export interface ShadowBranchRound {
  id: string; round_kind: "full" | "scoped"; head: string; tree: string; started_at: string; completed_at?: string;
  status: "in_progress" | "clean" | "issues_found" | "stopped"; blocking_open: string[];
  unlocated_blocking?: true; read_only?: true; convergence_mode?: true; convergence_round?: number;
}
export interface ShadowBranchStop {
  at: string; run?: string; head: string; tree: string; rounds: number; cap: number; reason: string;
  unresolved_blockers: string[]; source: "stop" | "cap-refusal"; reversible_opt_out?: true; transient_refusal?: true;
}
export interface ShadowBranchLedger {
  branch: string; slug: string; rounds: ShadowBranchRound[]; stops: ShadowBranchStop[];
  external_prior_rounds?: number; external_prior_full?: number; external_prior_stop_locked?: true;
}

export interface ShadowBranchSummary {
  branch: string;
  slug: string;
  file: string;
  review_log: string;
  revision: { head: string; tree: string; wtree: string; dirty: boolean; branch: string; slug: string };
  cap: number;
  rounds: number;
  full: number;
  records: ShadowBranchRound[];
  stops: ShadowBranchStop[];
  unresolved_blockers: string[];
  unconsumed_starts: readonly unknown[];
  evidence?: { valid: boolean; head: string; tree: string };
}

export interface ShadowTimingTelemetry {
  observed: boolean;
  objective_started_at_utc: string | null;
  cumulative_wall_clock_hours: number | null;
  cumulative_active_execution_hours: number | null;
  wall_clock_elapsed_ms: number | null;
  active_execution_ms: number | null;
}

export interface ShadowCostTelemetry {
  observed: boolean;
  source: "convergence_state" | "env" | "unavailable";
  decision_point_cumulative_list_usd: number | null;
  decision_point_cumulative_charged_usd: number | null;
  round_review_cost_usd: number | null;
  round_implementation_cost_usd: number | null;
  parse_errors: string[];
}

export interface ShadowFindingsTelemetry {
  observed: boolean;
  source: "convergence_state" | "review_log" | "unavailable";
  open_critical: number | null;
  open_high: number | null;
  open_medium: number | null;
  open_low: number | null;
  cosmetic_only_findings: number | null;
  unknown_severity: number | null;
  closures_since_prev: number | null;
  new_substantive_since_prev: number | null;
  reopened_closed_count: number | null;
  severe_regression_count: number | null;
  scope_drift_detected: boolean | null;
  missing_evidence_blockers: number | null;
  stale_revision: boolean;
  open_blockers_count: number;
  open_blocker_ids: string[];
  per_round_counts: Array<{ round: number; head: string; status: string; blocking_open: number }>;
}

export interface ShadowLineageTelemetry {
  objective_id: string;
  repo: string;
  pr_number: number | null;
  attempt_index: number;
  round_index: number;
  supersedes_pr: string | null;
  head_sha: string;
  verified_head_sha: string | null;
  tree_sha: string;
  wtree_sha: string;
  dirty: boolean;
  branch: string;
  thread_id: string | null;
  multi_pr_shared_thread: boolean;
  predecessor_count: number;
  objective_rounds_total: number;
  prior_stop_locked: boolean;
}

export type ShadowObservationStatus = "complete" | "incomplete";
export type ShadowReviewLogStatus = "ok" | "missing" | "no_ship_rows" | "malformed" | "unreadable";
export type ResolvedCapMode = "default_on" | "env_convergence" | "config_convergence" | "fixed2" | "config_fixed2" | "pilot0" | "rollback" | "invalid_fail_closed";

export interface ShadowConvergenceTelemetry {
  schema_version: typeof CONVERGENCE_SCHEMA_VERSION;
  shadow_schema_version: 2;
  telemetry_cutover: string;
  gstack_version: string;
  cap_mode: "convergence" | "fixed2";
  resolved_cap_mode: ResolvedCapMode;
  cap_mode_source: string;
  head_sha: string;
  round_index: number;
  recorded_at_utc: string;
  observation_status: ShadowObservationStatus;
  missing_fields: string[];
  pilot_enabled: boolean;
  pilot_env_requested: boolean;
  shadow_only: boolean;
  non_mutating: boolean;
  event_kind: "plan" | "pass" | "stop" | "dispatch";
  next_step: string | null;
  standing_allowed: boolean;
  standing_mode: string;
  standing_cap: number;
  completed_rounds: number;
  timing: ShadowTimingTelemetry;
  cost: ShadowCostTelemetry;
  findings: ShadowFindingsTelemetry;
  lineage: ShadowLineageTelemetry;
  outcome_accounting: {
    first_attempt_clean_land: boolean | null;
    eventual_safe_land: boolean | null;
    soak_maturity: "in_progress" | "provisional" | "mature";
  };
  shadow_evaluation: {
    evaluated: boolean;
    would_decision: string | null;
    would_allow_continue: boolean | null;
    would_next_round: number | null;
    would_stop_reasons: string[];
    note?: string;
  };
}

export const OBJECTIVE_COST_ENV = "GSTACK_OBJECTIVE_COST_USD" as const;
export const OBJECTIVE_LIST_COST_ENV = "GSTACK_OBJECTIVE_LIST_COST_USD" as const;
export const OBJECTIVE_CHARGED_COST_ENV = "GSTACK_OBJECTIVE_CHARGED_COST_USD" as const;

const VALID_CLASSIFICATIONS = new Set(["substantive_blocker", "cosmetic_advisory"]);
const VALID_SEVERITIES = new Set(["critical", "high", "medium", "low", "advisory"]);
const VALID_STATUSES = new Set(["open", "verified_closed", "reopened", "new_regression"]);
const VALID_REPRODUCER_TYPES = new Set(["failing_regression_test", "deterministic_command", "trace_or_diff_proof", "none"]);

const isPlainObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
export const isFiniteNonNegative = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isFinitePositive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
export const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
export const nonEmpty = (value: string | null | undefined): boolean => typeof value === "string" && value.trim().length > 0;
export const sortedUnique = (items: Iterable<string>): string[] => Array.from(new Set(items)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const ISO_UTC_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
export const parseIsoUtcMs = (ts: string | null | undefined): number | null => {
  if (typeof ts !== "string") return null;
  const trimmed = ts.trim();
  if (!ISO_UTC_TZ_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
};

export function hasForbiddenHindsightKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => hasForbiddenHindsightKey(item, seen));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_HINDSIGHT_FIELDS.has(k) || hasForbiddenHindsightKey(v, seen)) return true;
  }
  return false;
}

export function emptyDedupSummary(): DedupSummary {
  return {
    raw_substantive_count: 0,
    deduped_open_substantive_count: 0,
    previous_deduped_open_count: null,
    verified_closures_count: 0,
    new_substantive_count: 0,
    recurring_closed_count: 0,
    serious_regression_count: 0,
    unresolved_critical_count: 0,
    cosmetic_advisory_count: 0,
    current_max_severity_rank: 0,
    previous_max_severity_rank: null,
    current_weighted_severity: 0,
    previous_weighted_severity: null,
    failing_regression_test_reproducer_count: 0,
    total_substantive_evidence_checked: 0,
  };
}

export function emptyGateResults(withinCost: boolean, withinElapsed: boolean): GateResults {
  return {
    root_cause_dedup_applied: false,
    closures_gt_new_substantive: false,
    falling_severity: false,
    zero_serious_regressions: false,
    zero_scope_drift: false,
    fresh_evidence_and_reproducer: false,
    zero_unresolved_critical: false,
    within_cost_ceiling: withinCost,
    within_elapsed_ceiling: withinElapsed,
  };
}

function isValidFindingShape(f: unknown): boolean {
  if (!isPlainObj(f) || !isNonEmptyStr(f.finding_id) || !isNonEmptyStr(f.root_cause_id)) return false;
  if (typeof f.classification !== "string" || !VALID_CLASSIFICATIONS.has(f.classification)) return false;
  if (typeof f.severity !== "string" || !VALID_SEVERITIES.has(f.severity)) return false;
  if (typeof f.status !== "string" || !VALID_STATUSES.has(f.status)) return false;
  if (f.is_regression !== undefined && typeof f.is_regression !== "boolean") return false;
  if (f.classification === "cosmetic_advisory" && (f.severity !== "advisory" || f.is_regression === true || f.status === "new_regression")) return false;
  if (f.classification === "substantive_blocker" && f.severity === "advisory") return false;
  if (f.evidence !== undefined && f.evidence !== null) {
    if (!isPlainObj(f.evidence) || typeof f.evidence.revision_sha !== "string") return false;
    if (typeof f.evidence.reproducer_type !== "string" || !VALID_REPRODUCER_TYPES.has(f.evidence.reproducer_type)) return false;
    if (f.evidence.reproducer_ref !== undefined && f.evidence.reproducer_ref !== null && typeof f.evidence.reproducer_ref !== "string") return false;
    if (f.evidence.verification_receipt !== undefined && f.evidence.verification_receipt !== null && typeof f.evidence.verification_receipt !== "string") return false;
  }
  return true;
}

function isValidRoundShape(r: unknown): boolean {
  if (!isPlainObj(r)) return false;
  if (typeof r.round_number !== "number" || !Number.isInteger(r.round_number) || r.round_number < 1) return false;
  if (!isNonEmptyStr(r.evaluated_head_sha) || !isNonEmptyStr(r.evaluated_at_utc)) return false;
  if (r.evaluated_tree_sha !== undefined && r.evaluated_tree_sha !== null && typeof r.evaluated_tree_sha !== "string") return false;
  if (typeof r.scope_drift_detected !== "boolean") return false;
  if (r.round_review_cost_usd !== undefined && !isFiniteNonNegative(r.round_review_cost_usd)) return false;
  if (r.round_implementation_cost_usd !== undefined && !isFiniteNonNegative(r.round_implementation_cost_usd)) return false;
  return Array.isArray(r.findings) && r.findings.every(isValidFindingShape);
}

export function isStructurallyValidInput(raw: unknown): raw is DecisionPointInput {
  if (!isPlainObj(raw) || (raw.schema_version !== CONVERGENCE_SCHEMA_VERSION && raw.schema_version !== CONVERGENCE_SCHEMA_VERSION_V2)) return false;
  if (!isNonEmptyStr(raw.decision_timestamp_utc) || !isNonEmptyStr(raw.current_head_sha)) return false;
  if (raw.current_tree_sha !== undefined && raw.current_tree_sha !== null && typeof raw.current_tree_sha !== "string") return false;
  const lin = raw.lineage;
  if (!isPlainObj(lin) || !isNonEmptyStr(lin.objective_id) || !isNonEmptyStr(lin.current_pr_ref)) return false;
  if (!isNonEmptyStr(lin.objective_started_at_utc) || !Number.isFinite(Date.parse(lin.objective_started_at_utc))) return false;
  if (!isFiniteNonNegative(lin.current_pr_elapsed_wall_seconds)) return false;
  if (!isFiniteNonNegative(lin.current_pr_review_cost_usd) || !isFiniteNonNegative(lin.current_pr_implementation_cost_usd)) return false;
  if (typeof lin.material_redesign_declared !== "boolean" || typeof lin.prior_r171_stop_locked !== "boolean") return false;
  if (lin.prior_stopped_attempt_exists !== undefined && typeof lin.prior_stopped_attempt_exists !== "boolean") return false;
  if (lin.supersedes_ref !== undefined && lin.supersedes_ref !== null && typeof lin.supersedes_ref !== "string") return false;
  if (lin.material_redesign_rationale !== undefined && lin.material_redesign_rationale !== null && typeof lin.material_redesign_rationale !== "string") return false;
  if (lin.architectural_delta_summary !== undefined && lin.architectural_delta_summary !== null && typeof lin.architectural_delta_summary !== "string") return false;
  if (lin.claimed_cumulative_rounds !== undefined && lin.claimed_cumulative_rounds !== null && (typeof lin.claimed_cumulative_rounds !== "number" || !Number.isInteger(lin.claimed_cumulative_rounds) || lin.claimed_cumulative_rounds < 0)) return false;
  if (lin.inherited_reproducers !== undefined && !isStrArray(lin.inherited_reproducers)) return false;
  if (!Array.isArray(lin.predecessor_attempts)) return false;
  for (const p of lin.predecessor_attempts) {
    if (!isPlainObj(p) || !isNonEmptyStr(p.pr_ref) || !isNonEmptyStr(p.stopped_at_utc)) return false;
    if (typeof p.rounds_used !== "number" || !Number.isInteger(p.rounds_used) || p.rounds_used < 0 || !isFiniteNonNegative(p.elapsed_wall_seconds)) return false;
    if (!isFiniteNonNegative(p.review_cost_usd) || !isFiniteNonNegative(p.implementation_cost_usd)) return false;
    if (p.preserved_reproducers !== undefined && !isStrArray(p.preserved_reproducers)) return false;
  }
  if (!Array.isArray(raw.rounds) || raw.rounds.length === 0 || !raw.rounds.every(isValidRoundShape)) return false;
  const g = raw.ship_gates;
  if (!isPlainObj(g) || typeof g.mandatory_reviews_complete !== "boolean" || typeof g.exact_final_code_verified !== "boolean" || typeof g.required_ci_green !== "boolean" || typeof g.hard_holds_clear !== "boolean" || typeof g.native_decisions_clear !== "boolean") return false;
  const cfg = raw.pilot_config;
  if (!isPlainObj(cfg) || typeof cfg.pilot_enabled !== "boolean") return false;
  if (cfg.max_rounds !== undefined && cfg.max_rounds !== null && (typeof cfg.max_rounds !== "number" || !Number.isInteger(cfg.max_rounds) || cfg.max_rounds < 1)) return false;
  if (cfg.max_cumulative_cost_usd !== undefined && !isFinitePositive(cfg.max_cumulative_cost_usd)) return false;
  if (cfg.max_cumulative_elapsed_hours !== undefined && !isFinitePositive(cfg.max_cumulative_elapsed_hours)) return false;
  if (cfg.rollback_state !== undefined && cfg.rollback_state !== null) {
    if (!isPlainObj(cfg.rollback_state) || typeof cfg.rollback_state.active !== "boolean") return false;
    if (cfg.rollback_state.triggered_reasons !== undefined && !isStrArray(cfg.rollback_state.triggered_reasons)) return false;
  }
  if (raw.captain_authorization !== undefined && raw.captain_authorization !== null) {
    const auth = raw.captain_authorization;
    if (!isPlainObj(auth) || typeof auth.captain_id !== "string" || typeof auth.rationale !== "string") return false;
    if (typeof auth.authorized_for_round !== "number" || !Number.isInteger(auth.authorized_for_round)) return false;
    if (typeof auth.within_existing_authority !== "boolean" || typeof auth.authorized_at_utc !== "string" || typeof auth.target_head_sha !== "string") return false;
  }
  return true;
}

export function parseEnvUsdStrict(env: Record<string, string | undefined>, key: string, parseErrors: string[]): number | null {
  const raw = env[key];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw.trim());
  if (!isFiniteNonNegative(n)) {
    if (!parseErrors.includes(key)) parseErrors.push(key);
    return null;
  }
  return round6(n);
}

export function clampLiveCosts(raw: DecisionPointInput, env: Record<string, string | undefined>, parseErrors: string[] = []): { reviewUsd: number; implUsd: number } {
  let sumReview = 0;
  let sumImpl = 0;
  for (const r of raw.rounds) {
    if (isFiniteNonNegative(r.round_review_cost_usd)) sumReview += r.round_review_cost_usd;
    if (isFiniteNonNegative(r.round_implementation_cost_usd)) sumImpl += r.round_implementation_cost_usd;
  }
  let reviewUsd = Math.max(raw.lineage.current_pr_review_cost_usd, sumReview);
  const implUsd = Math.max(raw.lineage.current_pr_implementation_cost_usd, sumImpl);
  const listEnv = parseEnvUsdStrict(env, OBJECTIVE_LIST_COST_ENV, parseErrors);
  const genericEnv = parseEnvUsdStrict(env, OBJECTIVE_COST_ENV, parseErrors);
  const chargedEnv = parseEnvUsdStrict(env, OBJECTIVE_CHARGED_COST_ENV, parseErrors);
  const envVals = [listEnv, genericEnv, chargedEnv].filter((v): v is number => v !== null);
  const envTotal = envVals.length > 0 ? Math.max(...envVals) : null;
  if (envTotal !== null) {
    const predCost = raw.lineage.predecessor_attempts.reduce((acc, p) => acc + p.review_cost_usd + p.implementation_cost_usd, 0);
    const shortfall = envTotal - (predCost + reviewUsd + implUsd);
    if (shortfall > 0) reviewUsd = round6(reviewUsd + shortfall);
  }
  return { reviewUsd, implUsd };
}

export function computeShadowCost(env: Record<string, string | undefined>, state: DecisionPointInput | null): ShadowCostTelemetry {
  const parseErrors: string[] = [];
  const envCharged = parseEnvUsdStrict(env, OBJECTIVE_CHARGED_COST_ENV, parseErrors);
  if (state) {
    const predCost = state.lineage.predecessor_attempts.reduce((acc, p) => acc + p.review_cost_usd + p.implementation_cost_usd, 0);
    const { reviewUsd, implUsd } = clampLiveCosts(state, env, parseErrors);
    const latest = state.rounds[state.rounds.length - 1];
    return {
      observed: true,
      source: "convergence_state",
      decision_point_cumulative_list_usd: round6(predCost + reviewUsd + implUsd),
      decision_point_cumulative_charged_usd: envCharged,
      round_review_cost_usd: isFiniteNonNegative(latest?.round_review_cost_usd) ? latest!.round_review_cost_usd! : null,
      round_implementation_cost_usd: isFiniteNonNegative(latest?.round_implementation_cost_usd) ? latest!.round_implementation_cost_usd! : null,
      parse_errors: parseErrors,
    };
  }
  const envListVal = parseEnvUsdStrict(env, OBJECTIVE_LIST_COST_ENV, parseErrors);
  const envGenericVal = parseEnvUsdStrict(env, OBJECTIVE_COST_ENV, parseErrors);
  const envList = envListVal !== null && envGenericVal !== null ? Math.max(envListVal, envGenericVal) : (envListVal ?? envGenericVal);
  if (envList !== null || envCharged !== null) {
    return {
      observed: true,
      source: "env",
      decision_point_cumulative_list_usd: envList,
      decision_point_cumulative_charged_usd: envCharged,
      round_review_cost_usd: null,
      round_implementation_cost_usd: null,
      parse_errors: parseErrors,
    };
  }
  return {
    observed: false,
    source: "unavailable",
    decision_point_cumulative_list_usd: null,
    decision_point_cumulative_charged_usd: null,
    round_review_cost_usd: null,
    round_implementation_cost_usd: null,
    parse_errors: parseErrors,
  };
}

export function mergeActiveIntervalsMs(intervals: Array<[number, number]>): number {
  const sorted = intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a).sort((x, y) => x[0] - y[0]);
  if (sorted.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = sorted[0]!;
  for (let i = 1; i < sorted.length; i += 1) {
    const [nextStart, nextEnd] = sorted[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  return Math.max(0, Math.round(total + (curEnd - curStart)));
}

export function computeActiveReviewSeconds(records: readonly ShadowBranchRound[], nowMs: number): number {
  const intervals: Array<[number, number]> = [];
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!, sMs = Date.parse(r.started_at);
    if (!Number.isFinite(sMs)) continue;
    const eMs = r.completed_at ? Date.parse(r.completed_at) : (r.status === "in_progress" ? nowMs : NaN);
    if (Number.isFinite(eMs)) intervals.push([sMs, Math.max(sMs, eMs)]);
  }
  return Math.max(0, Math.round(mergeActiveIntervalsMs(intervals) / 1000));
}
export function resolveElapsedCapPolicy(env: NodeJS.ProcessEnv, persistedMaxHours: number | null): { ok: true; maxHours: number; enforceRawWallClock: boolean } | { ok: false; reason: string } {
  const rawEnv = typeof env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS === "string" && env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS.trim() !== "" ? Number(env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS.trim()) : null;
  if (rawEnv !== null && (!Number.isFinite(rawEnv) || rawEnv <= 0)) return { ok: false, reason: "invalid_elapsed_hours_env" };
  const baseMax = persistedMaxHours !== null ? Math.min(DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS, persistedMaxHours) : DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS;
  return { ok: true, maxHours: rawEnv !== null ? Math.min(baseMax, rawEnv) : baseMax, enforceRawWallClock: rawEnv !== null || env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK === "1" || persistedMaxHours !== null };
}

export function parsePrNumber(ref: string | null | undefined, explicit?: number | null): number | null {
  if (typeof explicit === "number" && Number.isInteger(explicit) && explicit > 0) return explicit;
  if (typeof ref !== "string") return null;
  const m = /#(\d+)\b/.exec(ref) ?? /^(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export interface ShadowReviewLogMeta {
  status: ShadowReviewLogStatus;
  earliestTsMs: number | null;
  counts: { critical: number; high: number; medium: number; low: number; cosmetic: number; unknown: number };
  malformedLines: number;
  lastHeadSha?: string | null;
  lastTreeSha?: string | null;
  lastBindingState?: string | null;
}

export function buildShadowFindings(
  summary: ShadowBranchSummary,
  logMeta: ShadowReviewLogMeta,
  raw: DecisionPointInput | null,
  shadowDecision: ConvergenceDecision | null,
): ShadowFindingsTelemetry {
  let staleRevision = summary.revision.dirty || summary.revision.wtree !== summary.revision.tree;
  const perRoundCounts = summary.records.map((r, idx) => ({ round: idx + 1, head: r.head.slice(0, 12), status: r.status, blocking_open: r.blocking_open.length }));
  if (raw && raw.rounds.length > 0) {
    const latest = raw.rounds[raw.rounds.length - 1]!;
    if (latest.evaluated_head_sha.trim().toLowerCase() !== summary.revision.head.trim().toLowerCase()) staleRevision = true;
    if (latest.evaluated_tree_sha && latest.evaluated_tree_sha.trim().toLowerCase() !== summary.revision.tree.trim().toLowerCase()) staleRevision = true;
    const open = (latest.findings ?? []).filter((f) => f.status === "open" || f.status === "reopened" || f.status === "new_regression");
    const missingEv = (latest.findings ?? []).filter((f) => f.classification === "substantive_blocker" && (!f.evidence || !f.evidence.revision_sha?.trim() || f.evidence.reproducer_type === "none" || !f.evidence.reproducer_ref?.trim() || !f.evidence.verification_receipt?.trim())).length;
    return {
      observed: true, source: "convergence_state",
      open_critical: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "critical").length,
      open_high: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "high").length,
      open_medium: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "medium").length,
      open_low: open.filter((f) => f.classification === "substantive_blocker" && f.severity === "low").length,
      cosmetic_only_findings: open.filter((f) => f.classification === "cosmetic_advisory").length,
      unknown_severity: 0,
      closures_since_prev: shadowDecision ? shadowDecision.dedup_summary.verified_closures_count : null,
      new_substantive_since_prev: shadowDecision ? shadowDecision.dedup_summary.new_substantive_count : null,
      reopened_closed_count: shadowDecision ? shadowDecision.dedup_summary.recurring_closed_count : null,
      severe_regression_count: shadowDecision ? shadowDecision.dedup_summary.serious_regression_count : null,
      scope_drift_detected: Boolean(latest.scope_drift_detected),
      missing_evidence_blockers: missingEv,
      stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
    };
  }
  if (logMeta.status === "ok") {
    if (logMeta.lastHeadSha && logMeta.lastHeadSha !== summary.revision.head.trim().toLowerCase()) staleRevision = true;
    if (logMeta.lastTreeSha && logMeta.lastTreeSha !== summary.revision.tree.trim().toLowerCase()) staleRevision = true;
    if (logMeta.lastBindingState === "changed") staleRevision = true;
    return {
      observed: true, source: "review_log",
      open_critical: logMeta.counts.critical, open_high: logMeta.counts.high, open_medium: logMeta.counts.medium, open_low: logMeta.counts.low,
      cosmetic_only_findings: logMeta.counts.cosmetic, unknown_severity: logMeta.counts.unknown,
      closures_since_prev: null, new_substantive_since_prev: null, reopened_closed_count: null, severe_regression_count: null, scope_drift_detected: null, missing_evidence_blockers: null,
      stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
    };
  }
  return {
    observed: false, source: "unavailable",
    open_critical: null, open_high: null, open_medium: null, open_low: null, cosmetic_only_findings: null, unknown_severity: null,
    closures_since_prev: null, new_substantive_since_prev: null, reopened_closed_count: null, severe_regression_count: null, scope_drift_detected: null, missing_evidence_blockers: null,
    stale_revision: staleRevision, open_blockers_count: summary.unresolved_blockers.length, open_blocker_ids: [...summary.unresolved_blockers], per_round_counts: perRoundCounts,
  };
}

export function collectShadowMissingFields(
  timing: ShadowTimingTelemetry,
  cost: ShadowCostTelemetry,
  findings: ShadowFindingsTelemetry,
  lineage: ShadowLineageTelemetry,
  shadowEval: ShadowConvergenceTelemetry["shadow_evaluation"],
  logStatus: ShadowReviewLogStatus,
  logMalformedLines: number,
  stateStatus: "absent" | "valid" | "invalid",
): string[] {
  const missing: string[] = [];
  if (!timing.observed || timing.objective_started_at_utc === null || timing.wall_clock_elapsed_ms === null) {
    missing.push("timing.objective_started_at_utc");
  }
  if (timing.active_execution_ms === null) missing.push("timing.active_execution_ms");
  if (cost.parse_errors.length > 0) missing.push("cost.env_parse_error");
  if (cost.decision_point_cumulative_list_usd === null) missing.push("cost.decision_point_cumulative_list_usd");
  if (cost.decision_point_cumulative_charged_usd === null) missing.push("cost.decision_point_cumulative_charged_usd");
  if (cost.round_review_cost_usd === null) missing.push("cost.round_review_cost_usd");
  if (cost.round_implementation_cost_usd === null) missing.push("cost.round_implementation_cost_usd");
  if (!findings.observed) {
    if (logStatus === "missing") missing.push("findings.review_log_missing");
    else if (logStatus === "no_ship_rows") missing.push("findings.review_log_no_ship_rows");
    else if (logStatus === "malformed") missing.push("findings.review_log_malformed");
    else missing.push("findings.review_log_unreadable");
  } else {
    if (findings.source === "review_log" && logMalformedLines > 0) missing.push("findings.review_log_malformed_lines");
    if ((findings.unknown_severity ?? 0) > 0) missing.push("findings.unknown_severity");
    if (findings.closures_since_prev === null || findings.new_substantive_since_prev === null || findings.reopened_closed_count === null || findings.severe_regression_count === null) {
      missing.push("findings.convergence_deltas");
    }
    if (findings.scope_drift_detected === null) missing.push("findings.scope_drift_detected");
    if (findings.missing_evidence_blockers === null) missing.push("findings.missing_evidence_blockers");
  }
  if (lineage.pr_number === null) missing.push("lineage.pr_number");
  if (lineage.thread_id === null) missing.push("lineage.thread_id");
  if (stateStatus === "invalid") missing.push("shadow_evaluation.invalid_convergence_state");
  if (!shadowEval.evaluated) missing.push("shadow_evaluation");
  return [...new Set(missing)].sort();
}
