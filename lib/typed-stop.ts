/**
 * Whether a stop an older gstack recorded holds a person's words. Older versions wrote their own stops (round counts, refusals) in the
 * same place as an owner's typed hold; everything they ever wrote is listed here, and any other text was typed by someone.
 */

const STOP_REASON_HOME_PATH_RE =
  /(?<![\w.~-])(?:\/(?:home|Users)\/|\/root\/|[A-Za-z]:[\\/]+Users[\\/]+)[^\s"'\)\]]*/gi;

const sanitizeStopReason = (reason: string): string =>
  reason
    .replace(/\bbranch=\S+/gi, "branch=<redacted>")
    .replace(/\bbranch\s+\S+/gi, "branch <redacted>")
    .replace(/\bmanifest\s+(?:(?:\/|[A-Za-z]:[\\/])[^\n]*?pass-manifest\.json|\S+)/gi, "manifest <redacted>")
    .replace(/\bvoices (pass|stage) \((?:\/|[A-Za-z]:[\\/])[^\n]*?\)(?= is already dispatched)/gi, "voices $1 (<redacted>)")
    .replace(/\[scope=[^\]]*\]/gi, "[scope=<redacted>]")
    .replace(STOP_REASON_HOME_PATH_RE, "<redacted-path>");

const DIRECT_PERMANENT_CONVERGENCE_STOP_RE =
  /(?:stop_objective_elapsed_ceiling|objective_elapsed_time_ceiling_reached|stop_critical_defect|stop_captain_rescope|stop_severe_regression|stop_scope_drift|stop_anti_hindsight_violation|anti_hindsight_violation|anti_hindsight|counter_reset_detected|cost_reset_detected|elapsed_reset_detected|stop_counter_reset|prior_r171_stop_locked|persisted_rollback_active|persisted_state_unreadable|persisted_state_not_object|persisted_state_symlink_or_oversize|persisted_state_path_unsafe|invalid_project_slug|invalid_persisted_|invalid persisted convergence state|persisted rollback_state\.active=true|persisted pilot_config\.|persisted convergence rollback\/corrupt state(?!\s*\(\s*persisted_state_corrupt_json\s*\))|cumulative objective elapsed time \([^)]*\) reached ceiling)/i;

const PERMANENT_CONVERGENCE_STOP_RE = DIRECT_PERMANENT_CONVERGENCE_STOP_RE;

const MACHINE_LOCAL_REFUSAL_STOP_RE =
  /(?:persisted_state_corrupt_json|stop_retroactive_unlock_forbidden|stop_churning|stop_objective_cost_ceiling|cumulative objective cost\b[^;\n]*(?:reached ceiling|ceiling reached))/i;

const ATTEMPT_SCOPED_CONVERGENCE_STOP_RE =
  /(?:stop_risk_escalation|risk_escalation_detected|stop_lineage_violation|lineage_violation|missing_supersedes_ref|missing_supersedes_lineage|missing_material_redesign|missing_inherited_reproducers|invalid_lineage_metrics|future_round_timestamp|invalid_objective_started_at|hard_stop_after_r4|hard_stop_after_r4_no_r5_loop|r5_loop_prohibited|exceeds persisted max_rounds|stop_stale_revision|stop_evidence_incomplete|stop_hard_two_round_cap|stop_rollback_active|invalid_fail_closed|invalid GSTACK_OBJECTIVE_|invalid_cost_env|invalid_elapsed_hours_env|convergence fail-closed:|converged_zero_blockers|advisory_only_no_extra_pass)/i;

const ATTEMPT_SCOPED_TEXT_RE = new RegExp(ATTEMPT_SCOPED_CONVERGENCE_STOP_RE.source, "gi");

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

/** Every phrase gstack's own round-count and ratio stops were written with. */
const COUNT_STOP_TEXT_RE = new RegExp([
  "\\b(?:PR_ROUND_CAP|REVIEW_STOPPED)\\b:?",
  "\\bbranch=\\S+", "\\brounds=\\d+(?:/\\d+)?", "\\b(?:head|tree|wtree)=[0-9a-f]+\\b", "\\bdirty=(?:true|false)\\b",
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
  "persisted convergence state lock(?: on \\S+)?(?: at [0-9a-f]{7,64}/[0-9a-f]{7,64})?(?= \\(persisted_rollback_active\\))",
  "\\b(?:predecessor )?persisted_rollback_active\\b", "\\b(?:rollback_active|fixed2_opt_out|fixed2|stop_hard_two_round_cap|stop_rollback_active)\\b",
  "\\b(?:pilot_disabled_hard_two_round_cap|explicit_opt_out_fixed_two_round_cap|rollback_active_reverted_to_two_round_cap)\\b",
  "\\b(?:hard_stop_after_r4(?:_no_r5_loop)?|r5_loop_prohibited)\\b", "(?:(?:active convergence )?round \\d+ )?exceeds persisted max_rounds(?:[ =]\\(?\\d+\\)?)?",
  "convergence (?:fail-closed:|stopped\\b)", "\\b(?:stop_captain_rescope|stop_churning|closures_not_greater_than_new|severity_not_falling|ineffective_fix_loop|repeated_identical_findings)\\b",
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
  `open blocking findings at this commit need a fix before another review(?: \\(${FINDING_IDS}\\))?`, "has open blocking findings at this commit",
  "this exact code was already reviewed; change it before another review", "(?:spending|time) limit reached:",
  "the outside voice already started on this exact code in another pass \\([0-9a-f]+/[0-9a-f]+\\); refusing to start it twice",
  "manifest <redacted> belongs to a review the (?:stable|lab) gstack started; start a new pass",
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

/** A `stop` record holding a person's words, whichever version of gstack recorded it. */
export const isTypedStop = (s: { source?: string; reason?: string; explicit_human_stop?: true }): boolean =>
  s.source === "stop" && (s.explicit_human_stop === true || hasTypedText(s.reason));
