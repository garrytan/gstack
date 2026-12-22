/**
 * review-stop-policy — unified stop-reason sanitization, stop-permanence
 * classification, and active review elapsed-time accounting shared across
 * branch dispatch, convergence evaluation, receipt stop recording, and
 * legacy cap reconciliation.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS = 24;
export const MAX_UNKNOWN_ORPHAN_SECONDS = 3600;
const MAX_ACTIVITY_FILE_BYTES = 4 * 1024 * 1024;

const STOP_REASON_HOME_PATH_RE =
  /(?<![\w.~-])(?:\/(?:home|Users)\/|\/root\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'\)\]]*/gi;

export const sanitizeStopReason = (reason: string): string =>
  reason
    .replace(/\bbranch=\S+/gi, "branch=<redacted>")
    .replace(/\bbranch\s+\S+/gi, "branch <redacted>")
    .replace(/\bmanifest\s+(?:(?:\/|[A-Za-z]:[\\/])[^\n]*?pass-manifest\.json|\S+)/gi, "manifest <redacted>")
    .replace(/\bvoices (pass|stage) \((?:\/|[A-Za-z]:[\\/])[^\n]*?\)(?= is already dispatched)/gi, "voices $1 (<redacted>)")
    .replace(/\[scope=[^\]]*\]/gi, "[scope=<redacted>]")
    .replace(STOP_REASON_HOME_PATH_RE, "<redacted-path>");

const REAL_RESCOPE_REASON_RE =
  /(?:material_scope_drift|repeated_identical_findings|ineffective_fix_loop)/i;

const DIRECT_PERMANENT_CONVERGENCE_STOP_RE =
  /(?:stop_objective_elapsed_ceiling|objective_elapsed_time_ceiling_reached|stop_critical_defect|stop_captain_rescope|stop_severe_regression|stop_scope_drift|material_scope_drift|repeated_identical_findings|ineffective_fix_loop|stop_anti_hindsight_violation|anti_hindsight_violation|anti_hindsight|counter_reset_detected|cost_reset_detected|elapsed_reset_detected|stop_counter_reset|prior_r171_stop_locked|persisted_state_unreadable|persisted_state_not_object|persisted_state_symlink_or_oversize|persisted_state_path_unsafe|invalid_project_slug|invalid_persisted_|invalid persisted convergence state|cumulative objective elapsed time \([^)]*\) reached ceiling)/i;

const PERMANENT_CONVERGENCE_STOP_RE = DIRECT_PERMANENT_CONVERGENCE_STOP_RE;

const PRESERVED_MACHINE_LOCAL_STOP_RE =
  /(?:stop_churning|stop_objective_cost_ceiling|cumulative objective cost\b[^;\n]*(?:reached ceiling|ceiling reached))/i;

const MACHINE_LOCAL_REFUSAL_STOP_RE =
  /(?:persisted_state_corrupt_json|stop_retroactive_unlock_forbidden|stop_churning|stop_objective_cost_ceiling|cumulative objective cost\b[^;\n]*(?:reached ceiling|ceiling reached))/i;

const NON_CAP_TRANSIENT_REFUSAL_RE =
  /working_tree_dirty|(?<![a-z0-9_])dirty_tree\b|working tree changed during active convergence round|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|hosted PR history|unconsumed_review_starts|unconsumed unmatched review start\(s\)|AMBIGUOUS_REVIEW_START|TASK_CONTINUITY_HOLD[^.\n]*stop_owner_hold|--blocking-open/i;

export const REVERSIBLE_TWO_ROUND_CAP_RE =
  /(?<!pilot_config\.)review_cap_mode=fixed2|fixed2_opt_out|(?<![a-z0-9_.=])fixed2\b|(?<![a-z0-9_])rollback_active\b|convergence rollback is active|enforcing hard 2-round review cap|PR_ROUND_CAP:[^\n]*?(?:reached the 2-round review cap\s*\(\d+\/2\)|already spent \d+\/2 review rounds\b[^\n]*?refusing a third automated review round)/i;

export const TRANSIENT_OR_REVERSIBLE_REFUSAL_RE =
  /working_tree_dirty|(?<![a-z0-9_])dirty_tree\b|working tree changed during active convergence round|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|hosted PR history|unconsumed_review_starts|unconsumed unmatched review start\(s\)|AMBIGUOUS_REVIEW_START|TASK_CONTINUITY_HOLD[^.\n]*stop_owner_hold|(?<!pilot_config\.)review_cap_mode=fixed2|fixed2_opt_out|(?<![a-z0-9_.=])fixed2\b|(?<![a-z0-9_])rollback_active\b|convergence rollback is active|enforcing hard 2-round review cap|--blocking-open|PR_ROUND_CAP:[^\n]*?(?:reached the 2-round review cap\s*\(\d+\/2\)|already spent \d+\/2 review rounds\b[^\n]*?refusing a third automated review round)/i;

const ATTEMPT_SCOPED_CONVERGENCE_STOP_RE =
  /(?:stop_risk_escalation|risk_escalation_detected|stop_lineage_violation|lineage_violation|missing_supersedes_ref|missing_supersedes_lineage|missing_material_redesign|missing_inherited_reproducers|invalid_lineage_metrics|future_round_timestamp|invalid_objective_started_at|hard_stop_after_r4|hard_stop_after_r4_no_r5_loop|r5_loop_prohibited|exceeds persisted max_rounds|stop_stale_revision|stop_evidence_incomplete|stop_hard_two_round_cap|stop_rollback_active|invalid_fail_closed|invalid GSTACK_OBJECTIVE_|invalid_cost_env|invalid_elapsed_hours_env|convergence fail-closed:|converged_zero_blockers|advisory_only_no_extra_pass)/i;

const ATTEMPT_SCOPED_TEXT_RE = new RegExp(ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.source, "gi");

const FORMATTED_REJECTED_SHIP_HOLD_REASON_RE =
  /^(?:PR_ROUND_CAP:\s*(?:branch=\S+\s+rounds=\d+\/\d+(?:\s+head=\S+\s+tree=\S+\s+wtree=\S+\s+dirty=\S+)?\s*\()?)?explicit rejected shipping authorization hold active(?:\s+on\s+branch=\S+)?\s+\([^()]*;\s*outcome=rejected\)\)?$/i;

const MACHINE_STOP_REASON_RE =
  /^(?:PR_ROUND_CAP(?::|\s|$)|PR_HISTORY_UNAVAILABLE(?::|\s|$)|AMBIGUOUS_REVIEW_START(?::|\s|$)|TASK_CONTINUITY_HOLD(?::|\s|$)|--blocking-open(?::|\s|$)|working_tree_dirty$|dirty_tree$|fixed2$|fixed2_opt_out$|rollback_active$|unconsumed_review_starts$|hosted_pr_history_unavailable$|convergence (?:fail-closed:|stopped\b|rollback is active)|review_cap_mode=fixed2\b|active convergence round\b|invalid GSTACK_OBJECTIVE_|invalid_(?:elapsed_hours_env|cost_env|fail_closed|persisted_|project_slug)|stop_(?:risk_escalation|lineage_violation|anti_hindsight_violation|counter_reset|stale_revision|evidence_incomplete|hard_two_round_cap|rollback_active|critical_defect|churning|severe_regression|scope_drift|captain_rescope|objective_cost_ceiling|objective_elapsed_ceiling|retroactive_unlock_forbidden)\b|hard_stop_after_r4|anti_hindsight_violation|working tree changed during active convergence round|cumulative objective (?:cost|elapsed time) \([^)]*\) reached ceiling|persisted_(?:rollback_active|state_unreadable|state_corrupt_json|state_not_object|state_symlink_or_oversize|state_path_unsafe)\b|persisted convergence (?:corrupt|rollback\/corrupt) state\b|persisted (?:rollback_state|pilot_config|lineage)\.|invalid persisted convergence state\b|prior (?:(?:local\/)?PR|permanent) stop lock\b|explicit rejected shipping authorization hold active(?:\s+on\s+branch=\S+)?\s+\([^()]*;\s*outcome=rejected\)$)/i;

const NON_CAP_PERMANENT_OR_CORRUPT_RE =
  /(?:stop_objective_elapsed_ceiling|objective_elapsed_time_ceiling_reached|stop_objective_cost_ceiling|cumulative objective (?:cost|elapsed time)\b[^;\n]*(?:reached ceiling|ceiling reached)|stop_critical_defect|unresolved_critical_defect|stop_severe_regression|stop_scope_drift|material_scope_drift|repeated_identical_findings|ineffective_fix_loop|stop_anti_hindsight_violation|anti_hindsight_violation|anti_hindsight|counter_reset_detected|cost_reset_detected|elapsed_reset_detected|stop_counter_reset|prior_r171_stop_locked|persisted_state_unreadable|persisted_state_corrupt_json|persisted_state_not_object|persisted_state_symlink_or_oversize|persisted_state_path_unsafe|invalid_project_slug|invalid_persisted_|invalid persisted convergence state|explicit rejected shipping authorization hold active|AMBIGUOUS_REVIEW_START|unconsumed_review_starts|unconsumed unmatched review start\(s\)|PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable|TASK_CONTINUITY_HOLD|working_tree_dirty|(?<![a-z0-9_])dirty_tree\b|--blocking-open)/i;

const STALE_CAP_ONLY_REASON_RE =
  /(?:^PR_ROUND_CAP$|(?:blocked|retried) at review cap|\d+-round (?:review )?cap\b|already spent \d+\/\d+ review rounds|already had \d+ full review rounds?|PR_ROUND_CAP:[^\n]*?(?:reached the \d+-round review cap|already spent \d+\/\d+ review rounds|already had \d+ full review rounds?|is at the \d+-round cap|hit the \d+-round cap|has reached the \d+-round cap|two-round (?:branch )?review cap|refusing a third automated review round)|review_cap_mode=fixed2|fixed2_opt_out|(?<![a-z0-9_.=])fixed2\b|(?<![a-z0-9_])rollback_active\b|persisted_rollback_active|persisted\s+rollback_state\.active=true|persisted\s+pilot_config\.(?:review_cap_mode|pilot_enabled|max_rounds)|convergence rollback is active|enforcing hard 2-round review cap|stop_hard_two_round_cap|stop_rollback_active|pilot_disabled_hard_two_round_cap|explicit_opt_out_fixed_two_round_cap|rollback_active_reverted_to_two_round_cap|hard_stop_after_r4|r5_loop_prohibited|exceeds persisted max_rounds|closures_not_greater_than_new)/i;

const FAIL_CLOSED_OR_PERSISTED_FIXED2_RE =
  /persisted_state_(?:unreadable|corrupt_json|not_object|symlink_or_oversize|path_unsafe)|invalid_persisted_|invalid persisted convergence state/i;

/** Every decision and reason code gstack has put inside a stop of its own. A code outside this list was typed by someone. */
const STOP_CODE = `(?:stop_(?:anti_hindsight_violation|captain_rescope|churning|counter_reset|critical_defect|evidence_incomplete|hard_two_round_cap|lineage_violation|objective_cost_ceiling|objective_elapsed_ceiling|retroactive_unlock_forbidden|risk_escalation|rollback_active|scope_drift|severe_regression|stale_revision)|${`
  active_convergence_ceiling_reached advisory_only_no_extra_pass anti_hindsight_violation authoritative_round_count_mismatch
  branch_binding_digest_mismatch branch_binding_unreadable ci_not_green closures_not_greater_than_new config_symlink_or_oversize config_unreadable
  consecutive_legacy_scalar_rounds_unverified continuity_binding_digest_mismatch continuity_binding_non_authoritative continuity_binding_unreadable
  continuity_lineage_digest_mismatch continuity_transition_invalid converged_zero_blockers cost_reset_detected counter_reset_bypass_detected
  counter_reset_detected elapsed_reset_detected exact_final_code_unverified explicit_opt_out_fixed_two_round_cap findings_file_derived_mismatch
  findings_file_digest_invalid findings_file_digest_mismatch findings_file_escapes_roots findings_file_invalid findings_file_malformed
  findings_file_not_derived findings_file_symlink_or_oversize findings_file_unreadable fixed2_opt_out future_round_timestamp git_tree_mismatch
  governance_invalid hard_two_round_cap hosted_pr_history_unavailable identity_mismatch incomplete_authoritative_voice_row
  incomplete_or_unlocated_round_record ineffective_fix_loop insufficient_local_rounds_for_loop_check invalid_cost_env invalid_elapsed_hours_env
  invalid_evidence_reproducer_type invalid_fail_closed invalid_finding_enum invalid_finding_evidence_shape invalid_lineage_metrics
  invalid_objective_started_at invalid_or_unreadable_convergence_state invalid_persisted_lineage invalid_persisted_pilot_config invalid_persisted_policy
  invalid_persisted_rollback_state invalid_persisted_rounds invalid_predecessor_attempt invalid_predecessor_metrics invalid_project_slug
  invalid_range_base invalid_rollback_metric invalid_round_commit_or_tree invalid_target_head_sha lab_binding_non_authoritative
  lab_stable_binding_conflict legacy_scalar_latest_round_unverified lineage_digest_mismatch live_head_not_descendant_of_reviewed_head
  mandatory_reviews_incomplete material_scope_drift merge_with_unresolved_verified_blocker
  missing_authoritative_review_log_row missing_evidence_or_reproducer missing_inherited_reproducers
  missing_material_redesign missing_predecessor_snapshot missing_supersedes_lineage missing_supersedes_ref missing_transition native_decision_pending
  no_ship_rows no_structured_convergence_state non_monotonic_git_ancestry non_monotonic_round_timestamps non_verified_in_progress_round
  non_verified_stopped_round not_object objective_cost_ceiling_reached objective_elapsed_time_ceiling_reached origin_binding_mismatch
  orphan_findings_sha256 persisted_rollback_active persisted_state_corrupt_json persisted_state_not_object persisted_state_path_unsafe
  persisted_state_symlink_or_oversize persisted_state_unreadable pilot_disabled_hard_two_round_cap predecessor_artifact_modified_after_snapshot
  predecessor_artifact_unsafe predecessor_has_no_review_artifacts r4_approval_mirror_error repeated_identical_findings review_binding_wtree_mismatch
  review_log_malformed_json review_log_missing review_log_path_unsafe review_log_row_not_object review_log_symlink_or_oversize review_log_unreadable
  review_row_claimed_counts_mismatch review_row_derived_mismatch review_row_finding_not_object review_row_findings_not_array
  review_row_invalid_status_or_counts review_row_missing_findings_payload risk_escalation_detected rollback_active runaway_loop_unstopped
  same_tree_closure_unverified serious_regression_detected severe_regression_detected severity_not_falling snapshot_digest_mismatch
  snapshot_git_integrity_mismatch snapshot_invalid snapshot_source_digests_invalid stale_evidence_sha stale_revision_sha stale_tree_sha
  symlink_or_oversize tainted_skipped_voice_row tainted_unavailable_voice_row task_record_invalid unaccounted_prior_blocker unaccounted_review_log_row
  unavailable_authoritative_voice_row unconsumed_review_starts unfinished_review_pass unfixed_blockers_on_reviewed_head unknown_blocking_severity
  unlocated_blocking_finding unmatched_authoritative_voice_row unreadable_file unreadable_or_corrupt_json unresolved_blockers_mismatch
  unresolved_critical_defect unsafe_or_symlink_path unverified_review_binding working_tree_dirty
`.trim().split(/\s+/).join("|")})(?![a-z0-9_])`;
const CAP_MODE_SOURCE = "(?:default|env:(?:rollback|disabled|pilot_off|fixed2|convergence|invalid_fail_closed)|config:(?:fixed2|convergence|invalid_fail_closed))";
/** What gstack and gh write when the PR's history cannot be read. Any other error text is unknown here, so it reads as typed. */
const HOSTED_ERROR = `(?:${[
  "GSTACK_OFFLINE is set", "(?:malformed|unparseable) gh pr (?:list|view \\d+) JSON", "unexpected non-JSON gh pr list output", "gh pr (?:list exited (?:\\d+|null)|view \\d+ failed)",
  "HTTP \\d{3}(?:: (?:Bad gateway|Service unavailable|Gateway time-?out|(?:Internal )?server error|Bad credentials|Requires authentication|Unauthorized|Forbidden|Not found|Too many requests|We couldn't respond to your request in time\\. Sorry about that\\. Please try resubmitting your request and contact us if the problem persists\\.))?(?: \\(https://api\\.github\\.com/\\S*\\))?",
  "GraphQL: API rate limit (?:already )?exceeded for user ID \\d+\\.?", "error connecting to api\\.github\\.com(?: check your internet connection or https://githubstatus\\.com)?",
  "(?:Get|Post) \"https://api\\.github\\.com/\\S*\": (?:EOF|unexpected EOF|context deadline exceeded(?: \\(Client\\.Timeout exceeded while awaiting headers\\))?|net/http: TLS handshake timeout|dial tcp[^()]*: (?:i/o timeout|connect: connection refused|no such host|lookup [\\w.-]+: no such host))",
  "To get started with GitHub CLI, please run:\\s+gh auth login",
].join("|")})`;

/** Every phrase gstack's own round-count and ratio stops were written with. Text outside this list was typed by someone, or names another reason. */
const COUNT_STOP_TEXT_RE = new RegExp([
  "PR_ROUND_CAP\\b:?",
  "\\bbranch=\\S+", "\\brounds=\\d+/\\d+", "\\b(?:head|tree|wtree)=[0-9a-f]+\\b", "\\bdirty=(?:true|false)\\b",
  "manifest <redacted> already finalized round \\S+ and(?= branch)",
  "(?:\\bbranch(?: <redacted>)? )?(?:has )?(?:reached the \\d+-round review cap|(?:is at|hit|reached) the \\d+-round cap|already spent \\d+/\\d+ review rounds)(?: \\(\\d+/\\d+\\))?(?: \\(\\d+ full, \\d+ scoped\\))?",
  "\\bunder(?= review_cap_mode=)",
  "at head [0-9a-f]{7,64} tree [0-9a-f]{7,64}",
  "and holds valid clean evidence on exact HEAD [0-9a-f]{7,64} tree [0-9a-f]{7,64}",
  "branch <redacted> stopped at head [0-9a-f]{7,64} tree [0-9a-f]{7,64} and needs a disposition for the blockers below; the round count is telemetry only",
  "branch <redacted> already holds valid clean evidence on exact HEAD [0-9a-f]{7,64} tree [0-9a-f]{7,64}; nothing new to review",
  "refusing further automated review dispatch until human disposition", "refusing a third automated review round",
  "(?:branch )?two-round (?:branch )?review cap(?: reached)?",
  "this PR already had \\d+ full review rounds? across its heads and /ship runs; a blocker goes to the lane's Captain \\(ship with it as a ruled note, or park\\), not an owner ask",
  "the read-only final review of a PR that already had \\d+ full review rounds? found a blocker; the lane's Captain decides \\(ship with the note, or park\\), not an owner ask",
  `(?:(?:predecessor )?persisted pilot_config\\.)?review_cap_mode=fixed2(?: \\(${CAP_MODE_SOURCE}\\))?`,
  "(?:predecessor )?persisted (?:pilot_config\\.(?:pilot_enabled=false|max_rounds(?:=\\d+)?)|rollback_state\\.active=true)",
  "persisted convergence (?:rollback/)?corrupt state",
  "manifest <redacted> is not an active admitted round and(?= branch)", "\\bcapped(?= \\(branch)", "pre-PR; further automated review dispatch is blocked until human disposition",
  "at [0-9a-f]{7,64}/[0-9a-f]{7,64} (?:with no valid clean review on this exact revision; park for human review|and targeted classes for ruled edits since [0-9a-f]{7,64} could not be computed; fail closed)",
  "(?:(?:Step 11 voices|post-review scoped|review render) )?dispatch blocked at review cap", "incomplete review round cannot be retried at review cap",
  "convergence rollback is active", "enforcing hard 2-round review cap", "halting active convergence round",
  "\\b(?:predecessor )?persisted_rollback_active\\b", "\\b(?:rollback_active|fixed2_opt_out|fixed2|stop_hard_two_round_cap|stop_rollback_active)\\b",
  "\\b(?:pilot_disabled_hard_two_round_cap|explicit_opt_out_fixed_two_round_cap|rollback_active_reverted_to_two_round_cap)\\b",
  "\\b(?:hard_stop_after_r4(?:_no_r5_loop)?|r5_loop_prohibited)\\b", "(?:(?:active convergence )?round \\d+ )?exceeds persisted max_rounds(?:[ =]\\(?\\d+\\)?)?",
  "convergence (?:fail-closed:|stopped\\b)", "\\b(?:stop_captain_rescope|stop_churning|closures_not_greater_than_new)\\b",
  "prior (?:(?:local/)?PR |permanent )?stop lock\\b", "prohibits further review rounds", "prohibits (?:continuing active convergence round|retroactive unlock)", "\\bstop_retroactive_unlock_forbidden\\b",
].join("|"), "gi");

const TASK_CONTINUITY_TEXT = [
  "(?:stop_owner_hold|ship_hold|explicit hold) active", "(?:carried )?persisted convergence rollback (?:or stop lock )?active",
  "(?:carried )?permanent stop lock (?:active|prohibits further review rounds) \\(stop_retroactive_unlock_forbidden\\)",
  "origin branch owned by task continuity", "no cross-branch task continuity binding for this branch",
  "unbound_branch_for_claimed_task \\(\\S+\\): task name alone never transfers review continuity or approval",
  "claimed_task_mismatch: expected \\S+, got \\S+", `${STOP_CODE}(?:: (?:${STOP_CODE}|missing|not_object))?(?: \\([\\w./-]+\\))?`,
  "verified identical task \\S+ \\(\\S+ -> \\S+\\): \\d+ verified round\\(s\\) retained on unchanged tree\\+diff",
  "verified task \\S+ unchanged on \\S+ but predecessor has unreviewed head, open blockers, or unverified status",
  "verified task \\S+ changed \\(\\d+ file\\(s\\), dirty=\\w+, base_moved=\\w+\\): retaining \\d+ prior round\\(s\\) and blockers; full review and fresh approval required",
];

const FINDING_IDS = "[^\\s,()]*:\\d*:[^\\s,()]*(?:, [^\\s,()]*:\\d*:[^\\s,()]*)*";
/** gstack's refusals that are not about a count. A stop may carry one beside the count text without anyone having typed it. */
const OTHER_REFUSAL_TEXT_RE = new RegExp([
  "(?:branch (?:<redacted> )?)?(?:has )?\\d+ unconsumed unmatched review start\\(s\\)(?: not bound to a recorded round)?(?: on branch <redacted>)?",
  "manifest <redacted> does not match the unconsumed unmatched review start\\(s\\) on branch <redacted>", "\\(?verified rounds=\\d+(?:/\\d+)?\\)?", "\\brounds=\\d+(?:/\\d+)?", "\\bunconsumed_starts=\\d+",
  "refusing to assume zero prior (?:rounds|dispatch(?: or launch a new pass| until reconciled)?)", "refusing unrelated manifest (?:dispatch|<redacted>)",
  "cap reached alongside unconsumed unmatched review start\\(s\\)", "\\bunconsumed_review_starts\\b", "unconsumed (?:unmatched review )?start(?:\\(s\\)| on branch)?", "\\bAMBIGUOUS_REVIEW_START\\b:?",
  `\\(PR_HISTORY_UNAVAILABLE: hosted PR history check failed: (?:${HOSTED_ERROR})?\\)$`, "PR_HISTORY_UNAVAILABLE: (?:transient )?gh (?:offline|timeout|auth failed)",
  `(?:hosted PR history (?:check failed|unavailable)|hosted check failed)(?: \\((?:${HOSTED_ERROR})?\\))?`, "\\b(?:PR_HISTORY_UNAVAILABLE|hosted_pr_history_unavailable)\\b",
  "an active Step-11 voices (?:pass|stage) \\(\\S+\\) is already dispatched on [0-9a-f]+/[0-9a-f]+; refusing duplicate voice (?:manifest <redacted>|fan-out)",
  "working tree changed (?:during read-only final verification|after round \\S+ finished) \\([0-9a-f]+/[0-9a-f]+\\); refusing (?:mutated read-only dispatch|Step 11 voices(?: on mutated tree)?)(?: at \\d+/\\d+)?",
  "read-only final verification manifest <redacted> already finalized round \\S+(?: at \\d+/\\d+)?", "manifest <redacted> was cancelled with zero dispatched readers and retired; start a fresh pass with gstack-review-dispatch pass instead of resuming it",
  "(?:read-only|convergence|read-only Step 11 voices) manifest <redacted> lacks (?:an admitted read-only verification round and Captain authorization|an admitted convergence round in ledger|valid read-only verification authorization) for [0-9a-f]+",
  "read-only Step 11 voices blocked at [0-9a-f]+", "read-only final verification voices already completed on [0-9a-f]+; no fix round follows a read-only pass",
  "read-only final verification already ran after the latest fix round; no mutating fix round may follow a read-only pass without explicit Captain authorization", "--voices cannot run on NEXT: full read-only pass before Step 9 completes",
  "Captain rejected read_only_review (?:for this HEAD|after the latest reviewed commit; explicit Captain authorization is required)", "approval store unreadable or malformed",
  `persisted convergence state lock \\(${STOP_CODE}\\)`, `invalid (?:predecessor convergence state|merged predecessor attempts) \\(${STOP_CODE}\\)`,
  `OPEN_BLOCKERS_REMAIN: (?:unresolved blocking findings remain open \\(${FINDING_IDS}\\)|unlocated or unreadable blocking review findings remain open); cannot emit NEXT: done`,
  "discovered PR review history could not be persisted", "branch <redacted> stop reached \\(see the reason above; round counts never stop a review\\)",
  `\\bTASK_CONTINUITY_HOLD\\b(?: \\((?:stop_owner_hold|ship_hold)\\))?(?:: (?:${TASK_CONTINUITY_TEXT.join("|")}))?`,
  "--blocking-open: fix open blockers before dispatching another pass", "--blocking-open",
  "working_tree_dirty(?:: clean or commit edits before post-review read-only verification)?", "\\bdirty_tree\\b", "working tree changed during active convergence round(?: \\d+)?(?: \\([0-9a-f]+/[0-9a-f]+\\))?",
  "open blockers on reviewed HEAD must be fixed in a new commit before dispatching another pass",
  `convergence fail-closed: (?:predecessor )?${STOP_CODE}(?: \\((?:${CAP_MODE_SOURCE}|${STOP_CODE})\\))?`, "persisted convergence state invalid",
  `convergence stopped \\(${STOP_CODE}: ${STOP_CODE}(?:,${STOP_CODE})*\\)`, "(?:predecessor )?(?:persisted lineage\\.prior_r171_stop_locked=true )?prohibits continuing active convergence round", "\\bpredecessor (?=persisted_)", "(?:halting )?active convergence round(?: \\d+)?(?: blocked)?",
  `invalid (?:GSTACK_OBJECTIVE_[A-Z_]+|persisted convergence state)(?:; halting convergence continuation)?(?: \\(${STOP_CODE}\\))?`, "\\b(?<!:)(?:invalid_(?:elapsed_hours_env|cost_env|fail_closed)|persisted_state_corrupt_json)\\b",
  "explicit rejected shipping authorization hold active(?: on branch(?:=\\S+| <redacted>))? \\((?:[^()]*; outcome=rejected|scope=\\w+)\\)",
  `^(?=stop_)${STOP_CODE}: ${STOP_CODE}(?:,${STOP_CODE})*$`,
].join("|"), "gi");

const leftover = (text: string, ...known: RegExp[]): string => known.reduce((t, re) => t.replace(re, " "), text).replace(/[\s()[\];:,.]+/g, " ").trim();

const hasCountStopText = (sanitized: string): boolean => /^PR_ROUND_CAP\b/i.test(sanitized) || /closures_not_greater_than_new/i.test(sanitized) || STALE_CAP_ONLY_REASON_RE.test(sanitized);

const LIMIT = "\\([$\\d.,hs>= ]+\\)";
/** The rest of what gstack writes in a stop that stays locked. Its codes may stand alone there. */
const LASTING_STOP_TEXT_RE = new RegExp([
  "(?:\\b(?:permanent|preserved) )?\\b(?:persisted convergence (?:state|stop)|(?:PR-body|external PR|PR) stop|stop) lock(?: on \\S+(?= \\(| at [0-9a-f]))?(?: at [0-9a-f]{7,64}(?:/[0-9a-f]{7,64})?)?(?= \\()",
  "\\bprior PR hard stop(?=;)", "\\binvalid persisted convergence state\\b", "\\bpersisted convergence rollback/corrupt state\\b",
  `\\bcumulative objective (?:cost|elapsed time) (?:${LIMIT} reached ceiling ${LIMIT}|ceiling reached ${LIMIT})`,
  "\\bprior_r171_stop_locked\\b", `(?<![a-z0-9_])${STOP_CODE}`,
].join("|"), "gi");

/** True when a stop says something gstack never writes, such as an owner's typed hold after one of gstack's own codes. */
function hasTypedText(reason: string | undefined): boolean {
  const sanitized = sanitizeStopReason(reason ?? "").trim();
  const lasting = PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) || MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized) ? [LASTING_STOP_TEXT_RE] : [];
  return leftover(sanitized, OTHER_REFUSAL_TEXT_RE, COUNT_STOP_TEXT_RE, ATTEMPT_SCOPED_TEXT_RE, ...lasting) !== "";
}

/** True when a round-count or ratio stop also says something gstack never writes, such as an owner's typed hold. Only that text is known not to be about the count, so the stop stays locked. */
export function hasTypedTextBesideCount(reason: string | undefined): boolean {
  const sanitized = sanitizeStopReason(reason ?? "").trim();
  return hasCountStopText(sanitized) && hasTypedText(reason);
}

const REFUSAL_DETAIL_RE = /(\bhosted PR history (?:check failed|unavailable)|\bapproval store unreadable or malformed)(?:: | \()[^\n]*$/i;
/** The reason inside the line a refusal is printed as; the ledger records the refusal under either form. */
const printedReason = (reason: string): string =>
  reason.trim().replace(/^(?:PR_ROUND_CAP|AMBIGUOUS_REVIEW_START): branch=\S+ rounds=\S+(?: unconsumed_starts=\d+)?(?: head=\S+ tree=\S+ wtree=\S+ dirty=\S+)? \((.*)\)$/i, "$1").trim();

/**
 * The stop with an error text gstack only passed on removed, when `stops` holds the refusal it was copied from word for word.
 * Without that record the text could have been typed, so it stays and the stop stays locked.
 */
export function fromRecordedRefusal<S extends PermanentStopLike>(stop: S, stops: readonly PermanentStopLike[] = []): S {
  if (stop.explicit_human_stop === true || typeof stop.reason !== "string" || stop.source === "cap-refusal" || !REFUSAL_DETAIL_RE.test(stop.reason)) return stop;
  const text = sanitizeStopReason(printedReason(stop.reason));
  return stops.some((s) => s.source === "cap-refusal" && typeof s.reason === "string" && sanitizeStopReason(printedReason(s.reason)) === text)
    ? { ...stop, reason: stop.reason.replace(REFUSAL_DETAIL_RE, "$1") } : stop;
}

/** True when a new stop is gstack's own words from start to end. A refusal prefix with anything typed after it is a person's stop. */
export const isMachineWrittenStopReason = (reason: string | undefined): boolean =>
  (isMachineStopReason(reason) || isStaleCapOnlyStopReason(reason)) && (isPreservedMachineLocalStopReason(reason) || !hasTypedText(reason));

export function isStaleCapOnlyStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason).trim();
  if (!sanitized) return false;
  if (NON_CAP_PERMANENT_OR_CORRUPT_RE.test(sanitized)) return false;
  if (leftover(sanitized, COUNT_STOP_TEXT_RE) !== "") return false;
  if (/stop_captain_rescope/i.test(sanitized)) {
    return /closures_not_greater_than_new/i.test(sanitized) && !REAL_RESCOPE_REASON_RE.test(sanitized);
  }
  if (/stop_churning/i.test(sanitized)) {
    return /closures_not_greater_than_new/i.test(sanitized) && !REAL_RESCOPE_REASON_RE.test(sanitized);
  }
  return STALE_CAP_ONLY_REASON_RE.test(sanitized);
}

export function isStaleCapOnlyStop(stop: PermanentStopLike): boolean {
  if (stop.explicit_human_stop === true) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  // A stop that records no reason is unknown, never proven count-only.
  if (!raw) return false;
  return isStaleCapOnlyStopReason(raw);
}

/** The convergence reasons that only say a finding is open: a critical, one reported again, or one that came back after it was closed. */
const OPEN_FINDING_REASON = "(?:unresolved_critical_defect|repeated_identical_findings|ineffective_fix_loop)";
const OPEN_FINDING_REASONS_RE = new RegExp(`^${OPEN_FINDING_REASON}$`);
const OPEN_FINDING_STOP_RE = new RegExp(
  `convergence stopped \\((?:stop_critical_defect|stop_captain_rescope): (?=[^)]*${OPEN_FINDING_REASON})(?:${OPEN_FINDING_REASON}|closures_not_greater_than_new)(?:,(?:${OPEN_FINDING_REASON}|closures_not_greater_than_new))*\\)`, "gi");

/** True when open findings are all a convergence decision stopped on. */
export const stopsOnlyOnOpenFindings = (reasons: readonly string[]): boolean => reasons.length > 0 && reasons.every((r) => OPEN_FINDING_REASONS_RE.test(r));

/** True when open findings are the only thing this machine-recorded stop names. */
export function isOpenFindingStop(stop: PermanentStopLike): boolean {
  if (stop.explicit_human_stop === true || typeof stop.reason !== "string") return false;
  const sanitized = sanitizeStopReason(stop.reason);
  const rest = sanitized.replace(OPEN_FINDING_STOP_RE, "");
  return rest !== sanitized && leftover(rest, COUNT_STOP_TEXT_RE) === "";
}

/**
 * True when an open-finding stop was recorded on an earlier commit than `rev`, or repeats one that was. Such a stop never
 * refuses the review of the new commit; it still blocks shipping until that review verifies each finding closed.
 */
export function isOpenFindingStopBehind<S extends PermanentStopLike & { head: string; tree: string }>(s: S, stops: readonly S[], rev: { head: string; tree: string }): boolean {
  if (!isOpenFindingStop(s)) return false;
  const behind = (x: S): boolean => x.head !== rev.head && x.tree !== rev.tree;
  return behind(s) || (repeatsEarlierStop(s) && stops.some((x) => isOpenFindingStop(x) && !repeatsEarlierStop(x) && behind(x)));
}

export const repeatsEarlierStop = (s: PermanentStopLike): boolean => /stop_retroactive_unlock_forbidden/i.test(s.reason ?? "");

/** A `stop` record holding a person's words, whichever version of gstack recorded it. */
export const isTypedStop = (s: { source?: string; reason?: string; explicit_human_stop?: true }): boolean =>
  s.source === "stop" && (s.explicit_human_stop === true || hasTypedText(s.reason));

export interface PermanentStopLike {
  source?: string;
  mark?: string;
  reason?: string;
  reversible_opt_out?: true;
  transient_refusal?: true;
  soft_stop_refusal?: true;
  explicit_human_stop?: true;
  rounds?: number;
  unresolved_blockers?: readonly string[];
  review_loop?: { passes?: number; rounds?: number; blocking_found?: number };
}

export interface ActiveRoundLike {
  id?: string;
  round_kind?: "full" | "scoped";
  head: string;
  tree: string;
  started_at: string;
  completed_at?: string;
  status: "in_progress" | "clean" | "issues_found" | "stopped";
  blocking_open?: readonly string[];
  unlocated_blocking?: true;
  read_only?: true;
  convergence_mode?: true;
  convergence_round?: number;
  out?: string;
  ledger?: string;
  last_activity_at?: string;
  superseded?: true;
  superseded_attempts?: ReadonlyArray<{ pass_id?: string; out?: string; ledger?: string; started_at?: string; at: string; reason: string }>;
}

export function isMachineStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return MACHINE_STOP_REASON_RE.test(reason.trim());
}

export function isMachineLocalRefusalReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  return !PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) && MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized);
}

export function isPreservedMachineLocalStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  if (isStaleCapOnlyStopReason(sanitized)) return false;
  return !PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) && PRESERVED_MACHINE_LOCAL_STOP_RE.test(sanitized);
}

export function isReversibleTwoRoundCapReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  if (isStaleCapOnlyStopReason(sanitized)) return true;
  if (hasTypedTextBesideCount(sanitized)) return false;
  if (FAIL_CLOSED_OR_PERSISTED_FIXED2_RE.test(sanitized) || PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) || MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized)) {
    return false;
  }
  return REVERSIBLE_TWO_ROUND_CAP_RE.test(sanitized);
}

export function isTransientRefusalReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  if (FAIL_CLOSED_OR_PERSISTED_FIXED2_RE.test(sanitized) || PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) || MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized)) {
    return false;
  }
  return NON_CAP_TRANSIENT_REFUSAL_RE.test(sanitized);
}

export function isTransientOrReversibleStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  if (FAIL_CLOSED_OR_PERSISTED_FIXED2_RE.test(sanitized) || PERMANENT_CONVERGENCE_STOP_RE.test(sanitized) || MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized)) {
    return false;
  }
  return TRANSIENT_OR_REVERSIBLE_REFUSAL_RE.test(sanitized);
}

export function isTransientOrReversibleStop(stop: {
  source?: string;
  reason?: string;
  reversible_opt_out?: true;
  transient_refusal?: true;
  explicit_human_stop?: true;
}): boolean {
  if (stop.explicit_human_stop === true) return false;
  return stop.reversible_opt_out === true || stop.transient_refusal === true || isTransientOrReversibleStopReason(stop.reason);
}

export function isAttemptScopedStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  return (
    !PERMANENT_CONVERGENCE_STOP_RE.test(sanitized)
    && !MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized)
    && ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.test(sanitized)
  );
}

export function isDerivedRetroactiveUnlockRefusal(reason: string | undefined): boolean {
  if (!reason) return false;
  const sanitized = sanitizeStopReason(reason);
  return (
    /stop_retroactive_unlock_forbidden/i.test(sanitized)
    && !/prior_r171_stop_locked/i.test(sanitized)
    && !DIRECT_PERMANENT_CONVERGENCE_STOP_RE.test(sanitized)
  );
}

export function isPermanentStopLock(stop: PermanentStopLike): boolean {
  if (stop.mark !== undefined && stop.mark !== "stop") return false;
  if (stop.explicit_human_stop === true) return true;
  if (stop.soft_stop_refusal === true) return false;
  if (isStaleCapOnlyStop(stop)) return false;
  if (stop.source === "stop" || stop.mark === "stop") {
    if (hasTypedText(stop.reason) || /\bpersisted convergence state lock\b/i.test(stop.reason ?? "")) return true;
  }
  if (isTransientOrReversibleStop(stop)) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  const sanitized = raw ? sanitizeStopReason(raw) : "";
  if (sanitized && PERMANENT_CONVERGENCE_STOP_RE.test(sanitized)) return true;
  if (sanitized && isPreservedMachineLocalStopReason(sanitized)) {
    if (stop.source === "stop" || stop.mark === "stop") return true;
    return false;
  }
  if (sanitized && /persisted_state_corrupt_json/i.test(sanitized)) return false;
  if (sanitized && MACHINE_LOCAL_REFUSAL_STOP_RE.test(sanitized)) {
    if (stop.source === "stop" || stop.mark === "stop") return true;
    return false;
  }
  if (sanitized && FORMATTED_REJECTED_SHIP_HOLD_REASON_RE.test(sanitized)) {
    return false;
  }
  if (sanitized && ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.test(sanitized)) return false;
  if (stop.source === "stop" || stop.mark === "stop") {
    if (sanitized) return !/^PR_ROUND_CAP(?::|\s|$)/i.test(sanitized);
    // Reasonless legacy stop: a blocker it names holds it. Its counts never do: blocking_found includes findings already fixed.
    return stop.unresolved_blockers?.some((b) => Boolean(b && b !== "?::")) ?? false;
  }
  return false;
}

export function isHardPermanentStopLock(stop: PermanentStopLike): boolean {
  if (stop.mark !== undefined && stop.mark !== "stop") return false;
  if (stop.explicit_human_stop === true) return true;
  if (!isPermanentStopLock(stop)) return false;
  if (stop.soft_stop_refusal === true) return false;
  const raw = typeof stop.reason === "string" ? stop.reason.trim() : "";
  return raw.length > 0 && !/^PR_ROUND_CAP$/i.test(raw);
}

const NON_SHIP_HOLD_SCOPE_RE = /^(?:ruled_note|gate_disposition|test_lane_exception|read_only_review)\b/i;
const SHIP_HOLD_SCOPE_RE =
  /(?:^|[\s:/_-])(?:ship(?:ping)?[_-]hold|merge[_-]hold|release[_-]hold|owner[_-]hold|publish[_-]hold|land[_-]hold|deploy[_-]hold|ship(?:ping)?[_-]auth(?:orization)?|merge[_-]auth(?:orization)?|release[_-]auth(?:orization)?)(?:$|[\s:/_-])|\b(?:hold\s+(?:ship|shipping|merge|release|publish|land)|(?:ship|shipping|merge|release|publish|land)\s+hold)\b|^(?:ship|shipping|merge|release|publish|land)(?:\s+(?:authorization|approval|this\b|pr\b|branch\b|changes?\b|release\b)|$)/i;

export interface ApprovalHoldRowLike {
  id: string;
  scope: string;
  outcome: string;
  by: string;
  words: string;
  ask: string;
  recorded_at: string;
  source?: string;
  words_by?: string;
}

export interface RejectedShipHold {
  id: string;
  scope: string;
  by: string;
  words: string;
  ask: string;
  recorded_at: string;
}

export function isShippingHoldScope(scope: string): boolean {
  const trimmed = scope.trim();
  if (!trimmed || NON_SHIP_HOLD_SCOPE_RE.test(trimmed)) return false;
  return SHIP_HOLD_SCOPE_RE.test(trimmed);
}

export function activeRejectedShipHolds(
  rows: readonly ApprovalHoldRowLike[],
  isHumanActor: (by: string) => boolean,
): RejectedShipHold[] {
  const indexed = rows.map((row, idx) => {
    const parsed = typeof row.recorded_at === "string" ? Date.parse(row.recorded_at) : Number.NaN;
    const sortMs = Number.isFinite(parsed)
      ? parsed
      : row.outcome === "rejected"
        ? Number.POSITIVE_INFINITY
        : Number.NEGATIVE_INFINITY;
    return { row, idx, parsed, sortMs };
  });
  indexed.sort((a, b) => {
    if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
    const aRej = a.row.outcome === "rejected" ? 1 : 0;
    const bRej = b.row.outcome === "rejected" ? 1 : 0;
    if (aRej !== bRej) return aRej - bRej;
    return a.idx - b.idx;
  });
  const active = new Map<string, RejectedShipHold>();
  for (const { row, parsed } of indexed) {
    const src = typeof row.source === "string" ? row.source.trim() : "";
    const scope = typeof row.scope === "string" ? row.scope.trim() : "";
    if (/^autoplan:.+@gate_rev=\d+$/i.test(src) && /^the reviewed plan \(sha256 [0-9a-f]+\)/i.test(scope)) continue;
    if (!isShippingHoldScope(scope)) continue;
    const key = scope.toLowerCase().replace(/[\s_-]+/g, "_");
    if (row.outcome === "rejected") {
      active.set(key, {
        id: row.id,
        scope,
        by: typeof row.by === "string" ? row.by.trim() : "",
        words: typeof row.words === "string" ? row.words.trim() : "",
        ask: typeof row.ask === "string" ? row.ask.trim() : "",
        recorded_at: row.recorded_at,
      });
    } else if (row.outcome === "approved") {
      if (!Number.isFinite(parsed) || /^autoplan:/i.test(src)) continue;
      const by = typeof row.by === "string" ? row.by.trim() : "";
      const words = typeof row.words === "string" ? row.words.trim() : "";
      if (by && isHumanActor(by) && words && !row.words_by) {
        active.delete(key);
      }
    }
  }
  return [...active.values()];
}

export const isPermanentConvergenceStop = (stop: PermanentStopLike): boolean => isPermanentStopLock(stop);

export const isPermanentReceiptStop = (r: {
  mark?: string;
  reason?: string;
  explicit_human_stop?: true;
  review_loop?: { passes?: number; rounds?: number; blocking_found?: number };
}): boolean =>
  r.mark === "stop"
  && isPermanentStopLock({
    source: "stop",
    mark: r.mark,
    reason: r.reason,
    explicit_human_stop: r.explicit_human_stop,
    review_loop: r.review_loop,
  });

export function mergeActiveIntervalsMs(intervals: Array<[number, number]>): number {
  const sorted = intervals
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
    .sort((x, y) => x[0] - y[0]);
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

function readSafeRegularText(filePath: string): string | null {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_ACTIVITY_FILE_BYTES) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function isContainedPath(dir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate));
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveRoundLastActivityMs(
  round: Pick<ActiveRoundLike, "out" | "ledger" | "last_activity_at">,
  startMs: number,
  upperBoundMs: number,
  maxObservedMs: number = upperBoundMs,
): number | null {
  const maxValidMs = Math.max(upperBoundMs, maxObservedMs);
  let best: number | null = null;
  const consider = (raw: unknown): void => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms) || ms < startMs || ms > maxValidMs) return;
    const clamped = Math.min(ms, upperBoundMs);
    if (best === null || clamped > best) best = clamped;
  };
  consider(round.last_activity_at);
  if (best !== null) return best;

  const ledgerPaths = new Set<string>();
  if (typeof round.ledger === "string" && round.ledger.trim()) ledgerPaths.add(round.ledger);
  if (typeof round.out === "string" && round.out.trim()) ledgerPaths.add(path.join(round.out, "review-ledger.jsonl"));

  if (typeof round.out === "string" && round.out.trim()) {
    const manifestText = readSafeRegularText(path.join(round.out, "pass-manifest.json"));
    if (manifestText) {
      try {
        const mf = JSON.parse(manifestText) as {
          ledger?: unknown;
          readers?: Array<{ state_at?: unknown; quarantined?: { at?: unknown } }>;
          sweeps?: Record<string, { start?: { at?: unknown }; end?: { at?: unknown }; history?: Array<{ at?: unknown; start?: { at?: unknown }; end?: { at?: unknown } }> }>;
        };
        if (mf && typeof mf === "object" && !Array.isArray(mf)) {
          if (typeof mf.ledger === "string" && mf.ledger.trim() && isContainedPath(round.out, mf.ledger)) {
            ledgerPaths.add(path.resolve(mf.ledger));
          }
          if (Array.isArray(mf.readers)) {
            for (const reader of mf.readers) {
              if (!reader || typeof reader !== "object") continue;
              consider(reader.state_at);
              consider(reader.quarantined?.at);
            }
          }
          if (mf.sweeps && typeof mf.sweeps === "object" && !Array.isArray(mf.sweeps)) {
            for (const sw of Object.values(mf.sweeps)) {
              if (!sw || typeof sw !== "object") continue;
              consider(sw.start?.at);
              consider(sw.end?.at);
              if (Array.isArray(sw.history)) {
                for (const h of sw.history) {
                  if (!h || typeof h !== "object") continue;
                  consider(h.at);
                  consider(h.start?.at);
                  consider(h.end?.at);
                }
              }
            }
          }
        }
      } catch {
        // Ignore malformed manifest JSON.
      }
    }
  }

  for (const ledgerFile of ledgerPaths) {
    const text = readSafeRegularText(ledgerFile);
    if (!text) continue;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as { at?: unknown };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) consider(parsed.at);
      } catch {
        // Ignore malformed trailing ledger lines.
      }
    }
  }
  return best;
}

export function earliestRecordStartMs(records: readonly ActiveRoundLike[], fallbackMs: number): number {
  let min = fallbackMs;
  for (const r of records) {
    const ms = Date.parse(r.started_at);
    if (Number.isFinite(ms) && ms < min) min = ms;
    if (Array.isArray(r.superseded_attempts)) {
      for (const att of r.superseded_attempts) {
        const aMs = att.started_at ? Date.parse(att.started_at) : NaN;
        if (Number.isFinite(aMs) && aMs < min) min = aMs;
      }
    }
  }
  return min;
}

export function computeActiveReviewSeconds(
  records: readonly ActiveRoundLike[],
  nowMs: number,
  resolveLastActivityMs: (
    round: Pick<ActiveRoundLike, "out" | "ledger" | "last_activity_at">,
    startMs: number,
    upperBoundMs: number,
    maxObservedMs?: number,
  ) => number | null = resolveRoundLastActivityMs,
): number {
  const intervals: Array<[number, number]> = [];
  const ordered: Array<{ r: ActiveRoundLike; sMs: number; idx: number }> = [];
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i]!;
    if (Array.isArray(r.superseded_attempts)) {
      for (const att of r.superseded_attempts) {
        const attStartMs = att.started_at ? Date.parse(att.started_at) : NaN;
        const attAtMs = Date.parse(att.at);
        if (!Number.isFinite(attStartMs) || !Number.isFinite(attAtMs)) continue;
        const boundMs = Math.min(attAtMs, nowMs);
        if (attStartMs > boundMs) continue;
        const lastAct = resolveLastActivityMs({ out: att.out, ledger: att.ledger }, attStartMs, boundMs, nowMs);
        const endMs =
          lastAct !== null && Number.isFinite(lastAct) && lastAct >= attStartMs && lastAct <= boundMs
            ? lastAct
            : Math.min(boundMs, attStartMs + MAX_UNKNOWN_ORPHAN_SECONDS * 1000);
        intervals.push([attStartMs, Math.max(attStartMs, endMs)]);
      }
    }
    const sMs = Date.parse(r.started_at);
    if (!Number.isFinite(sMs)) continue;
    ordered.push({ r, sMs, idx: i });
  }
  ordered.sort((a, b) => a.sMs - b.sMs || a.idx - b.idx);
  for (let k = 0; k < ordered.length; k += 1) {
    const { r, sMs } = ordered[k]!;
    const cMs = r.completed_at ? Date.parse(r.completed_at) : NaN;
    if (Number.isFinite(cMs)) {
      intervals.push([sMs, Math.max(sMs, cMs)]);
      continue;
    }
    if (r.status !== "in_progress" && r.status !== "clean" && r.superseded !== true) continue;
    let nextStartMs: number | null = null;
    for (let j = k + 1; j < ordered.length; j += 1) {
      const later = ordered[j]!;
      if (later.sMs > sMs || later.r.head !== r.head || later.r.tree !== r.tree) {
        nextStartMs = later.sMs;
        break;
      }
    }
    if (nextStartMs === null && r.superseded !== true) {
      intervals.push([sMs, Math.max(sMs, nowMs)]);
      continue;
    }
    const boundMs = nextStartMs !== null ? Math.min(nextStartMs, nowMs) : nowMs;
    if (sMs > boundMs) {
      intervals.push([sMs, sMs]);
      continue;
    }
    const lastAct = resolveLastActivityMs(r, sMs, boundMs, nowMs);
    const endMs =
      lastAct !== null && Number.isFinite(lastAct) && lastAct >= sMs && lastAct <= boundMs
        ? lastAct
        : Math.min(boundMs, sMs + MAX_UNKNOWN_ORPHAN_SECONDS * 1000);
    intervals.push([sMs, Math.max(sMs, endMs)]);
  }
  return Math.max(0, Math.round(mergeActiveIntervalsMs(intervals) / 1000));
}

export function resolveElapsedCapPolicy(
  env: NodeJS.ProcessEnv,
  persistedMaxHours: number | null,
): { ok: true; maxHours: number; enforceRawWallClock: boolean } | { ok: false; reason: string } {
  const rawEnv =
    typeof env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS === "string" && env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS.trim() !== ""
      ? Number(env.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS.trim())
      : null;
  if (rawEnv !== null && (!Number.isFinite(rawEnv) || rawEnv <= 0)) {
    return { ok: false, reason: "invalid_elapsed_hours_env" };
  }
  const baseMax =
    persistedMaxHours !== null
      ? Math.min(DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS, persistedMaxHours)
      : DEFAULT_MAX_CUMULATIVE_ELAPSED_HOURS;
  return {
    ok: true,
    maxHours: rawEnv !== null ? Math.min(baseMax, rawEnv) : baseMax,
    enforceRawWallClock:
      rawEnv !== null || env.GSTACK_OBJECTIVE_ENFORCE_WALL_CLOCK === "1" || persistedMaxHours !== null,
  };
}
