/**
 * Result codes for the opt-in /port migration CLI (bin/gstack-port, lib/port/*).
 * Kept beside lib/result-codes.ts (which spreads PORT_RESULT_CODES into RESULT_CODES)
 * so every owner module stays within the module-size ratchet. Every code maps to a
 * stable anchor in docs/troubleshooting.md and declares deterministic metadata
 * (exit_code, side_effects, recovery, max_retries, fix).
 */
import type { ResultCode } from './result-codes';

export type PortExitCode = 1 | 2 | 3 | 4 | 70;
export type PortSideEffects =
  | 'none'
  | 'local_worktree_only'
  | 'state_root_only'
  | 'ref_updated'
  | 'remote_pushed';
export type PortRecovery =
  | 'fix_input'
  | 'fix_code'
  | 'ask_human'
  | 'retry_after_sync'
  | 'retry_after_lock'
  | 'rerun_upgrade'
  | 'inspect_trace';

export interface PortResultCodeEntry extends ResultCode {
  exit_code: PortExitCode;
  side_effects: PortSideEffects;
  recovery: PortRecovery;
  max_retries: number;
}

export const PORT_RESULT_CODES = {
  // Exit 1 — actionable gate failures
  PORT_SLICE_MISSING_PARITY: {
    anchor: 'port-slice-missing-parity',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a port slice lacks required CI-run parity test coverage or skipped required parity files/arms',
    fix: 'add or run the listed required parity test files across every configured arm, then rerun gstack-port',
  },
  PORT_SLICE_OVERSIZED: {
    anchor: 'port-slice-oversized',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a port slice exceeds cap_source_lines after excluding test, fixture, and lockfile globs',
    fix: 'split the oversized unit into smaller reviewable slices at or below cap_source_lines and rerun',
  },
  PORT_SLICE_STRICT_MIXED: {
    anchor: 'port-slice-strict-mixed',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a port slice mixes strict paths (shared code, lockfiles, CI workflows, migrations, or strict members) with non-strict port source files',
    fix: 'move the strict path changes into their own dedicated slice PR and rerun check-slice',
  },
  PORT_SLICE_SCC_OVERSIZED: {
    anchor: 'port-slice-scc-oversized',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a strongly connected dependency cycle exceeds cap_source_lines and cannot be packed into one slice',
    fix: 'break the dependency cycle at the suggested cycle_break edge with a thin interface slice first, then rerun plan',
  },
  PORT_SLICE_VERIFY_FAILED: {
    anchor: 'port-slice-verify-failed',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'plan --verify could not find an order in which every slice passes verify_cmd and smoke_cmd under the source-line cap',
    fix: 'read the listed items and diagnostics, then split the named file further or add a plan_hints entry (co_land or land_after) and rerun plan --verify; the cap is never raised',
  },
  PORT_STATUS_WARN: {
    anchor: 'port-status-warn',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'port status reported warnings (gap threshold, open-slice cap, stale refs, or unknown open count) under --strict-warnings',
    fix: 'land open slices, refresh remote refs, or resolve the listed warnings before starting new trunk work',
  },
  PORT_SYNC_OVERDUE: {
    anchor: 'port-sync-overdue',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'base-to-trunk sync lag exceeds limits.sync_hours while base has unmerged commits',
    fix: 'run gstack-port sync --dry-run to preview conflicts, then sync trunk with base before continuing port work',
  },
  PORT_SYNC_CONFLICTS: {
    anchor: 'port-sync-conflicts',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'off-checkout base-to-trunk merge produced conflicts sorted by risk tier',
    fix: 'resolve the listed conflicts starting from Tier 1 (shared paths), or rerun with --materialize-conflicts on a clean trunk checkout',
  },
  PORT_SYNC_RACED: {
    anchor: 'port-sync-raced',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 2,
    summary: 'the target trunk ref moved concurrently before the compare-and-swap ref update completed',
    fix: 'fetch the updated trunk ref and rerun gstack-port sync against the latest commit',
  },
  PORT_MULTI_MERGE_BASE: {
    anchor: 'port-multi-merge-base',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'ask_human',
    max_retries: 0,
    summary: 'criss-cross merge history produced multiple merge bases between trunk and base',
    fix: 'audit the listed merge-base commits manually and reconcile history before running automated sync',
  },
  PORT_PARITY_FAILED: {
    anchor: 'port-parity-failed',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'parity verification failed on one or more configured arms or test files',
    fix: 'inspect the redacted parity diff or test failure output, fix the divergence, and rerun verification',
  },
  PORT_AUDIT_SURVIVORS: {
    anchor: 'port-audit-survivors',
    exit_code: 1,
    side_effects: 'state_root_only',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'one or more reachable injected mutants survived the parity suite',
    fix: 'add parity assertions that catch each surviving mutant ID and rerun gstack-port audit',
  },
  PORT_GAP_REGRESSION: {
    anchor: 'port-gap-regression',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a base-branch change introduced new refused calls not covered by the checked-in baseline',
    fix: 'port the newly added call or update the baseline through the configured acceptance policy',
  },
  PORT_GAP_BASELINE_WEAKENED: {
    anchor: 'port-gap-baseline-weakened',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a change weakened the checked-in refused-call baseline by raising counts or adding unaccepted known-gap rows',
    fix: 'restore the baseline counts or port the call so the capability gap only ratchets down',
  },
  PORT_BASE_STALE: {
    anchor: 'port-base-stale',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'the candidate or --onto commit is behind the live base branch beyond limits.max_base_behind',
    fix: 'fetch and merge or rebase onto the latest base commit (behind=0), then rerun gstack-port',
  },
  PORT_SLICE_BLOB_REVERT: {
    anchor: 'port-slice-blob-revert',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a slice reverts a modified file to a superseded base blob, overwrites concurrent base edits from an unsynced trunk, or deletes a file changed on base',
    fix: 'recut the slice with gstack-port cut (3-way merge) against live base, or for an intentional revert add a Port-Revert-Reason trailer (and maintainer approval label in CI)',
  },
  PORT_SLICE_UNEXPLAINED_DELETE: {
    anchor: 'port-slice-unexplained-delete',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'a slice deletes, renames out of coverage, or replaces with a symlink a test or guard file without an exact-path Port-Delete-Reason commit trailer (or deletes an unlisted plan path)',
    fix: 'restore the deleted test or guard file, or explain the exact repo-relative path in a Port-Delete-Reason: <path> -- <reason> commit trailer',
  },
  PORT_CUT_CONFLICT: {
    anchor: 'port-cut-conflict',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'tree-level 3-way integration of the slice onto live base produced merge conflicts',
    fix: 'sync trunk with live base via gstack-port sync, refresh the plan if needed, and rerun gstack-port cut',
  },
  PORT_CUT_PREDECESSOR_UNLANDED: {
    anchor: 'port-cut-predecessor-unlanded',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 0,
    summary: 'one or more prerequisite slices or earlier file_parts have not landed on the target base yet',
    fix: 'land the listed predecessor slice(s) onto base first, or pass --onto <predecessor-branch> for a stacked local cut',
  },
  PORT_GAP_BASELINE_STALE: {
    anchor: 'port-gap-baseline-stale',
    exit_code: 1,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'the checked-in refused-call baseline lists rows whose counts exceed the current codebase',
    fix: 'ratchet down the stale baseline rows to match the reduced refused-call counts',
  },

  // Exit 2 — usage, schema, ref, path, git-version, or CI-trust violations
  PORT_USAGE: {
    anchor: 'port-usage',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'invalid CLI arguments, incompatible flags, or conflicting --base vs config.base_branch',
    fix: 'run gstack-port --help to check flags, or pass --override-base when intentionally targeting a different base ref',
  },
  PORT_COMMAND_UNAVAILABLE: {
    anchor: 'port-command-unavailable',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'rerun_upgrade',
    max_retries: 0,
    summary: 'this gstack-port subcommand is not shipped in this release yet',
    fix: 'run gstack-port --help for the commands this release ships, or run /gstack-upgrade',
  },
  PORT_CONFIG_INVALID: {
    anchor: 'port-config-invalid',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: '.gstack/port.json or a referenced catalog failed strict schema validation',
    fix: 'fix the reported JSON pointer field or run gstack-port init-config --detect to generate a valid schema_version 1 config',
  },
  PORT_BASE_REF_MISSING: {
    anchor: 'port-base-ref-missing',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 1,
    summary: 'the required base or trunk git ref could not be resolved locally',
    fix: 'fetch the base and trunk branches (git fetch --no-tags origin <base> <trunk>) or pass --base <ref> explicitly',
  },
  PORT_SHALLOW_CLONE: {
    anchor: 'port-shallow-clone',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 1,
    summary: 'repository is a shallow clone or partial clone with promisor remote and cannot prove merge-base or full history',
    fix: 'fetch complete history (git fetch --unshallow or actions/checkout with fetch-depth: 0) before rerunning',
  },
  PORT_GIT_TOO_OLD: {
    anchor: 'port-git-too-old',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'installed git version is older than required for off-checkout merge-tree operations',
    fix: 'upgrade git to 2.38 or newer on this machine and rerun gstack-port',
  },
  PORT_GIT_IDENTITY_MISSING: {
    anchor: 'port-git-identity-missing',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'git committer identity (GIT_COMMITTER_IDENT) is not configured for creating sync commits',
    fix: 'configure git user.name and user.email (or GIT_COMMITTER_NAME/GIT_COMMITTER_EMAIL) before rerunning sync',
  },
  PORT_DIRTY_WORKTREE: {
    anchor: 'port-dirty-worktree',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'the checkout has uncommitted or untracked changes where a clean worktree is required',
    fix: 'commit, stash, or discard local changes before rerunning with --materialize-conflicts',
  },
  PORT_TRUNK_CHECKED_OUT: {
    anchor: 'port-trunk-checked-out',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'refused to update the trunk branch ref because it is currently checked out in a worktree',
    fix: 'fast-forward that checkout explicitly with git merge --ff-only <candidate_sha> or switch it off the trunk branch first',
  },
  PORT_UNSAFE_PATH: {
    anchor: 'port-unsafe-path',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'a configured or requested path escapes the repository/state root or traverses a symlink',
    fix: 'use a repo-relative path without parent traversal or symlinks and rerun gstack-port',
  },
  PORT_UNSAFE_CI_EVENT: {
    anchor: 'port-unsafe-ci-event',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'refused to execute candidate-code adapter commands under an elevated CI event (pull_request_target or workflow_run)',
    fix: 'move candidate-code runners (check-slice --run-parity, sync, audit) to an unprivileged pull_request job with read-only permissions',
  },
  PORT_UNTRUSTED_RECEIPT: {
    anchor: 'port-untrusted-receipt',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'refused a slice parity receipt that is tracked inside the candidate commit or fails tree OID binding',
    fix: 'generate receipts under $GSTACK_STATE_ROOT via check-slice --run-parity instead of committing receipts into the PR tree',
  },
  PORT_AUDIT_RESUME_MISMATCH: {
    anchor: 'port-audit-resume-mismatch',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'the audit journal to resume does not match the current tree OID, config hash, catalog hash, or mutant ID set',
    fix: 'start a fresh gstack-port audit run without --resume, or pass --resume <run_id> matching the exact inputs',
  },
  PORT_TOLERANCE_WILDCARD: {
    anchor: 'port-tolerance-wildcard',
    exit_code: 2,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'parity tolerances may not use global wildcards or overlapping field rules',
    fix: 'scope each parity tolerance to an explicit case file and non-overlapping JSON field path',
  },

  // Exit 3 — execution prerequisites, consent, locks, push, adapter, or harness/baseline failures
  PORT_COMMANDS_DISABLED: {
    anchor: 'port-commands-disabled',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'ask_human',
    max_retries: 0,
    summary: 'repository adapter commands are disabled by default and require explicit opt-in',
    fix: 'ask the user before rerunning with --allow-repo-commands after reviewing the exact argv tuple to execute',
  },
  PORT_SYNC_LOCKED: {
    anchor: 'port-sync-locked',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'retry_after_lock',
    max_retries: 2,
    summary: 'another gstack-port sync process currently holds the per-trunk lock',
    fix: 'wait for the active sync process to finish before rerunning gstack-port sync',
  },
  PORT_SYNC_PUSH_REJECTED: {
    anchor: 'port-sync-push-rejected',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 2,
    summary: 'fast-forward push of the verified candidate commit to the remote trunk branch was rejected',
    fix: 'fetch the remote trunk branch and rerun gstack-port sync so the candidate includes the latest remote commits',
  },
  PORT_ADAPTER_FAILED: {
    anchor: 'port-adapter-failed',
    exit_code: 3,
    side_effects: 'local_worktree_only',
    recovery: 'fix_code',
    max_retries: 1,
    summary: 'a configured adapter command (setup_cmd, build_cmd, deps_cmd, gap_cmd, or mutants_cmd) exited non-zero',
    fix: 'inspect the redacted adapter output, fix the command or environment prerequisite, and rerun',
  },
  PORT_ADAPTER_TIMEOUT: {
    anchor: 'port-adapter-timeout',
    exit_code: 3,
    side_effects: 'local_worktree_only',
    recovery: 'fix_input',
    max_retries: 1,
    summary: 'an adapter command exceeded its timeout and its process group was terminated',
    fix: 'optimize the adapter command or raise commands.timeout_ms in .gstack/port.json before rerunning',
  },
  PORT_AUDIT_BASELINE_FAILED: {
    anchor: 'port-audit-baseline-failed',
    exit_code: 3,
    side_effects: 'state_root_only',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'the unmodified baseline failed setup, build, or parity tests before any mutant was injected',
    fix: 'make the baseline parity suite pass on the reported arm and file before running gstack-port audit',
  },
  PORT_BASE_FETCH_FAILED: {
    anchor: 'port-base-fetch-failed',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'retry_after_sync',
    max_retries: 1,
    summary: 'failed to fetch the configured remote base branch before evaluating or cutting a slice',
    fix: 'verify remote connectivity and branch name, then rerun gstack-port (or pass --no-fetch locally when offline)',
  },
  PORT_PARITY_HARNESS_FAILED: {
    anchor: 'port-parity-harness-failed',
    exit_code: 3,
    side_effects: 'none',
    recovery: 'fix_code',
    max_retries: 1,
    summary: 'the parity runner harness crashed or failed to emit a valid envelope before comparing product bytes',
    fix: 'repair the parity runner invocation or artifact directory setup and rerun',
  },

  // Exit 4 — incomplete coverage, uncountable binary source, or output cap exceeded
  PORT_AUDIT_INCOMPLETE: {
    anchor: 'port-audit-incomplete',
    exit_code: 4,
    side_effects: 'state_root_only',
    recovery: 'fix_code',
    max_retries: 0,
    summary: 'mutation audit coverage is incomplete due to stale, unbuildable, timed-out, or zero reachable mutants',
    fix: 'update stale or unbuildable mutant definitions so every expected mutant ID cleanly executes and reconciles',
  },
  PORT_ADAPTER_OUTPUT_CAP: {
    anchor: 'port-adapter-output-cap',
    exit_code: 4,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'adapter stdout or stderr exceeded commands.max_output_bytes so output was terminated and withheld',
    fix: 'reduce adapter log verbosity or raise commands.max_output_bytes (or pass --max-output-bytes up to 128 MiB) and rerun',
  },
  PORT_SLICE_UNCOUNTABLE_SOURCE: {
    anchor: 'port-slice-uncountable-source',
    exit_code: 4,
    side_effects: 'none',
    recovery: 'fix_input',
    max_retries: 0,
    summary: 'a byte-binary file under port_paths or shared_paths cannot be line-counted for slice cap enforcement',
    fix: 'convert UTF-16/binary source to UTF-8 text or explicitly classify intentional binary assets under paths.fixture_globs or paths.binary_source_allow_globs',
  },

  // Exit 70 — unexpected internal error
  PORT_INTERNAL: {
    anchor: 'port-internal',
    exit_code: 70,
    side_effects: 'state_root_only',
    recovery: 'inspect_trace',
    max_retries: 0,
    summary: 'gstack-port encountered an unexpected internal error and wrote a redacted trace log under the state root',
    fix: 'inspect the redacted error trace locator printed to stderr and file a bug report if reproducible',
  },
} as const satisfies Record<string, PortResultCodeEntry>;

export type PortResultCode = keyof typeof PORT_RESULT_CODES;
