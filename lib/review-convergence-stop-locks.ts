/**
 * review-convergence-stop-locks — stop-lock permanence, hard-lock, and transient/attempt-scoped
 * classification predicates shared by branch-review-rounds, convergence bridge, and receipts.
 */

export const sanitizeStopReason = (reason: string): string =>
  reason.replace(/\bbranch=\S+/gi, "branch=<redacted>").replace(/\bbranch\s+\S+/gi, "branch <redacted>").replace(/\bmanifest\s+\S+/gi, "manifest <redacted>").replace(/(?:\/Users\/|\/home\/|C:\\\\Users\\\\)[^\s"'\)\]]+/g, "<redacted-path>");

const RETROACTIVE_UNLOCK_ECHO_RE = /stop_retroactive_unlock_forbidden/i;
const DERIVED_RETROACTIVE_UNLOCK_ECHO_RE = /^(?:PR_ROUND_CAP:\s*(?:branch=\S+\s+rounds=\d+\/\d+(?:\s+head=[0-9a-f]+\s+tree=[0-9a-f]+\s+wtree=[0-9a-f]+\s+dirty=(?:true|false))?\s+\()?)?(?:prior (?:PR|permanent|local\/PR) stop lock prohibits (?:further review rounds|continuing active convergence round)|convergence fail-closed: prior stop lock prohibits retroactive unlock)\s*\(stop_retroactive_unlock_forbidden\)\)?$/i;
const NON_ECHO_PERMANENT_CONVERGENCE_STOP_RE = /(?:stop_objective_cost_ceiling|stop_objective_elapsed_ceiling|stop_critical_defect|stop_captain_rescope|stop_churning|stop_severe_regression|stop_scope_drift|persisted_rollback_active|persisted_state_unreadable|persisted_state_corrupt_json|persisted_state_not_object|persisted_state_symlink_or_oversize|persisted_state_path_unsafe|invalid_project_slug|invalid_persisted_|invalid persisted convergence state|persisted rollback_state\.active=true|persisted pilot_config\.|persisted convergence rollback\/corrupt state|persisted lineage\.prior_r171_stop_locked=true|\bprior_r171_stop_locked\b|cumulative objective (?:cost|elapsed time) \([^)]*\) reached ceiling)/i;
const PERMANENT_CONVERGENCE_STOP_RE = new RegExp(`(?:${NON_ECHO_PERMANENT_CONVERGENCE_STOP_RE.source}|${RETROACTIVE_UNLOCK_ECHO_RE.source})`, "i");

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

export function isDerivedRetroactiveUnlockEcho(stop: Pick<PermanentStopLike, "source" | "reason" | "explicit_human_stop">): boolean {
  if (stop.source !== "cap-refusal" || stop.explicit_human_stop === true) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  if (!raw) return false;
  const sanitized = sanitizeStopReason(raw);
  return DERIVED_RETROACTIVE_UNLOCK_ECHO_RE.test(sanitized) && !NON_ECHO_PERMANENT_CONVERGENCE_STOP_RE.test(sanitized);
}

export function isHardPermanentStopLock(stop: PermanentStopLike): boolean {
  if (!isPermanentStopLock(stop)) return false;
  if (isDerivedRetroactiveUnlockEcho(stop)) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  return stop.explicit_human_stop === true || (raw.length > 0 && !/^PR_ROUND_CAP$/i.test(raw));
}

export const isPermanentConvergenceStop = (stop: PermanentStopLike): boolean => isPermanentStopLock(stop);
export const isPermanentReceiptStop = (r: { mark?: string; reason?: string; explicit_human_stop?: true; review_loop?: { passes?: number; rounds?: number; blocking_found?: number } }): boolean =>
  r.mark === "stop" && isPermanentStopLock({ source: "stop", mark: r.mark, reason: r.reason, explicit_human_stop: r.explicit_human_stop, review_loop: r.review_loop });
