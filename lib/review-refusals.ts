/**
 * Every reason gstack refuses to run a review, and the step that clears it (docs/review-policy.md#what-can-refuse-a-review).
 * A reason in neither list below never refuses one: an old, missing, damaged or unmatched record proves nothing, so the
 * commit gets a fresh full review and what the record left open still blocks shipping.
 */
interface ReviewRefusal { why: string; codes: readonly string[]; text?: RegExp; clears: string }

export const REVIEW_REFUSALS: readonly ReviewRefusal[] = [
  {
    why: 'the approvals file cannot be read, so an owner hold or a rejection cannot be ruled out', codes: [], text: /APPROVAL_RECORD_UNREADABLE|approval store unreadable/,
    clears: 'confirm with the owner that nothing is on hold or rejected, then repair or delete {approvals}',
  },
  {
    why: 'an owner holds or stopped the branch', codes: ['prior_r171_stop_locked', 'stop_retroactive_unlock_forbidden', 'persisted_rollback_active'],
    text: /stop_owner_hold active|carried persisted convergence rollback|carried permanent stop lock|stop lock|permanent stop|shipping authorization hold/i,
    clears: 'whoever placed the hold or stop clears it: gstack-approvals for a hold, gstack-review-continuity for a task hold, or removing the stop from {settings}',
  },
  {
    why: 'a review approval was rejected or is missing', codes: [],
    text: /rejected read_only_review|read_only_review authorization|(?:read-only|Captain) .*authorization/i,
    clears: 'record a fresh read_only_review approval for this exact commit with gstack-approvals, or commit the change you want reviewed and run an ordinary review',
  },
  {
    why: 'a spend or time limit is reached or cannot be read',
    codes: ['objective_cost_ceiling_reached', 'objective_elapsed_time_ceiling_reached', 'active_convergence_ceiling_reached', 'invalid_cost_env', 'invalid_elapsed_hours_env'],
    text: /invalid GSTACK_OBJECTIVE_/i,
    clears: 'raise or unset the limit (GSTACK_OBJECTIVE_MAX_COST_USD, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS or {settings}), or correct the GSTACK_OBJECTIVE_* value named above',
  },
  {
    why: 'the branch settings file, which holds its limits and stops, cannot be read or contradicts the recorded history',
    codes: [
      'persisted_state_corrupt_json', 'persisted_state_not_object', 'persisted_state_path_unsafe', 'persisted_state_symlink_or_oversize', 'persisted_state_unreadable',
      'invalid_persisted_lineage', 'invalid_persisted_pilot_config', 'invalid_persisted_policy', 'invalid_persisted_rollback_state', 'invalid_persisted_rounds',
      'invalid_objective_started_at', 'invalid_lineage_metrics', 'invalid_predecessor_attempt', 'invalid_predecessor_metrics', 'invalid_project_slug',
      'anti_hindsight_violation', 'counter_reset_detected', 'cost_reset_detected', 'elapsed_reset_detected',
      'missing_supersedes_lineage', 'missing_material_redesign', 'missing_inherited_reproducers',
    ],
    text: /invalid (?:persisted|predecessor) convergence state|invalid merged predecessor attempts|persisted convergence (?:state|rollback|corrupt)|invalid_fail_closed/i,
    clears: 'ask whoever set the limit, then repair or delete {settings} (or the same file of the earlier branch named above)',
  },
  { why: 'the change went past its approved scope', codes: ['material_scope_drift'], clears: 'commit a change that is back in scope, then log a review of it with scope_drift_detected false, or have the owner approve the wider scope' },
  {
    why: 'a review may still be running', codes: ['unconsumed_review_starts'],
    text: /AMBIGUOUS_REVIEW_START|unconsumed|is already dispatched on|MANIFEST_MISMATCH|does not match the unconsumed/i,
    clears: 'finish that review and log it, or run gstack-review-log --abort-start <token> once nothing is running',
  },
  {
    why: 'this pass is finished, cancelled or was never admitted', codes: [],
    text: /\bmanifest\b|start a (?:new|fresh) pass|already finalized|already completed|read-only Step 11 voices blocked|active convergence round \S+ blocked/i,
    clears: 'start a new pass with gstack-review-dispatch pass',
  },
  {
    why: 'this exact code was already reviewed',
    codes: [
      'unfixed_blockers_on_reviewed_head', 'repeated_identical_findings', 'ineffective_fix_loop', 'unresolved_critical_defect',
      'mandatory_reviews_incomplete', 'exact_final_code_unverified', 'ci_not_green', 'hard_hold_active', 'native_decision_pending',
    ],
    text: /must be fixed in a new commit|--blocking-open|OPEN_BLOCKERS_REMAIN|names an open blocker|before Step 9 completes/i,
    clears: 'commit a change; the next review of the new commit always runs. If a finding is a false alarm, a test that passes on both commits closes it (gstack-review-log --not-a-bug), or its owner rules on it',
  },
  { why: 'the working tree does not match the commit', codes: ['working_tree_dirty'], text: /working tree changed/i, clears: 'commit or revert the uncommitted edits' },
  { why: 'GitHub could not be read, so an owner stop on the pull request cannot be ruled out', codes: ['hosted_pr_history_unavailable'], text: /PR_HISTORY_UNAVAILABLE|hosted PR history/i, clears: 'run again once gh can read the pull request' },
  {
    why: 'the branch review log is not a safe, readable file', codes: ['review_log_path_unsafe', 'review_log_symlink_or_oversize', 'review_log_unreadable'],
    clears: 'make the review log a regular, readable file under the gstack state root, or move it away',
  },
  {
    why: 'the link to an earlier branch is damaged, so an owner hold there cannot be ruled out', codes: [], text: /^TASK_CONTINUITY_HOLD/,
    clears: 'confirm with the owner that the earlier branch has no hold, then delete {link}; this branch is then reviewed on its own',
  },
];

/** What a record can get wrong. None of these ever refuses a review, after one round or a hundred. */
export const FRESH_REVIEW_REASONS: readonly string[] = [
  'insufficient_local_rounds_for_loop_check', 'evidence_incomplete',
  'unfinished_review_pass', 'incomplete_or_unlocated_round_record', 'missing_authoritative_review_log_row', 'unaccounted_review_log_row', 'legacy_scalar_latest_round_unverified', 'consecutive_legacy_scalar_rounds_unverified',
  'review_log_malformed_json', 'review_log_row_not_object', 'review_row_missing_findings_payload', 'unlocated_blocking_finding', 'unknown_blocking_severity',
  'review_row_invalid_status_or_counts', 'review_row_claimed_counts_mismatch', 'review_row_findings_not_array', 'review_row_finding_not_object', 'review_row_derived_mismatch', 'orphan_findings_sha256', 'hybrid_derived_findings_row',
  'findings_file_invalid', 'findings_file_escapes_roots', 'findings_file_unreadable', 'findings_file_symlink_or_oversize', 'findings_file_not_derived',
  'findings_file_digest_invalid', 'findings_file_digest_mismatch', 'findings_file_malformed', 'findings_file_derived_mismatch',
  'unverified_review_binding', 'review_binding_wtree_mismatch', 'git_tree_mismatch', 'invalid_round_commit_or_tree', 'invalid_range_base',
  'non_monotonic_git_ancestry', 'live_head_not_descendant_of_reviewed_head', 'future_round_timestamp', 'non_monotonic_round_timestamps', 'same_tree_closure_unverified',
  'tainted_unavailable_voice_row', 'tainted_skipped_voice_row', 'incomplete_authoritative_voice_row', 'unavailable_authoritative_voice_row', 'unmatched_authoritative_voice_row',
  'stale_revision_sha', 'stale_tree_sha', 'stale_evidence_sha', 'invalid_finding_enum', 'missing_evidence_or_reproducer', 'invalid_evidence_reproducer_type', 'invalid_finding_evidence_shape',
];

const REFUSING_CODES: ReadonlySet<string> = new Set(REVIEW_REFUSALS.flatMap(r => r.codes));

export const canRefuseReview = (code: string | undefined): boolean => REFUSING_CODES.has(code ?? '');

/** The step that clears a refusal, or null for text no entry covers. */
export function clearsRefusal(reason: string | undefined, files = { settings: 'the branch settings file', link: 'the branch link file', approvals: 'the branch approvals file' }): string | null {
  const text = reason ?? '', words = new Set(text.match(/[a-z0-9]+(?:_[a-z0-9]+)+/g) ?? []);
  const found = REVIEW_REFUSALS.find(r => r.text?.test(text)) ?? REVIEW_REFUSALS.find(r => r.codes.some(c => words.has(c)));
  return found ? found.clears.replace('{settings}', files.settings).replace('{link}', files.link).replace('{approvals}', files.approvals) : null;
}
