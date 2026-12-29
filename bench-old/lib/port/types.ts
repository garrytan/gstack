import { PORT_RESULT_CODES, type PortExitCode, type PortResultCode } from '../result-codes-port';

export const PORT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const HARD_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_CONFIG_BYTES = 256 * 1024;
export const MAX_MEMBER_MAP_BYTES = 4 * 1024 * 1024;

export type PortCommandName =
  | 'init-config'
  | 'schema'
  | 'plan'
  | 'cut'
  | 'check-slice'
  | 'status'
  | 'sync'
  | 'audit'
  | 'parity'
  | 'gaps';

export type PortTrustMode = 'base' | 'worktree';
export type LineCountMode = 'changed' | 'added';
export type ConfigProvenance = 'base' | 'candidate';

export interface ResolvedLimits {
  cap_source_lines: number;
  line_count_mode: LineCountMode;
  max_open_slices: number;
  gap_warn_slices: number;
  sync_hours: number;
  ref_stale_hours: number;
  max_base_behind: number | null;
}

export const DEFAULT_LIMITS: ResolvedLimits = {
  cap_source_lines: 5000,
  line_count_mode: 'changed',
  max_open_slices: 4,
  gap_warn_slices: 2,
  sync_hours: 4,
  ref_stale_hours: 12,
  max_base_behind: 0,
};

export const KNOWN_FUTURE_KEYS: Readonly<Record<string, { minVersion: string; note: string }>> = {
  shadow_mode: { minVersion: '2.0.0.0', note: 'live dual-run shadow gates are reserved for future releases' },
  auto_stack: { minVersion: '2.0.0.0', note: 'automatic PR stack creation is handled by gh-stack and /gstack-ship' },
};

export interface PortPathsConfig {
  port_paths: string[];
  port_named_globs?: string[];
  shared_paths?: string[];
  test_globs?: string[];
  fixture_globs?: string[];
  lockfile_globs?: string[];
  strict_globs?: string[];
  guard_globs?: string[];
  binary_source_allow_globs?: string[];
}

export interface PortLimitsConfig {
  cap_source_lines?: number;
  line_count_mode?: LineCountMode;
  max_open_slices?: number;
  gap_warn_slices?: number;
  sync_hours?: number;
  ref_stale_hours?: number;
  max_base_behind?: number | null;
}

export interface PortGuardsConfig {
  accept_revert_label?: string | null;
}

export interface PortArmsConfig {
  reference_arm: string;
  port_arms: string[];
}

export interface CiParityConfig {
  globs: string[];
  require_per_slice?: boolean;
  workflow_globs?: string[];
}

export interface MemberMapEntry {
  id: string;
  paths: string[];
  depends_on?: string[];
  parity_files?: string[];
  strict?: boolean;
  description?: string;
}

export interface CommandSpec {
  argv: string[];
  cwd?: string;
  timeout_ms?: number;
  env?: Record<string, string>;
  bun_config?: string;
}

export type PortEdgeKind = 'type' | 'value' | 'implements' | 'import' | 'removes' | 'co_land' | 'order';

export interface PortEdgeEndpoint {
  path: string;
  line?: number;
  end_line?: number;
  member?: string;
  side?: 'trunk' | 'base';
}

export interface PortEdgeRecord {
  /** Dependent endpoint: `from` uses/depends on `to`, so `to` must land before or with `from`. */
  from: PortEdgeEndpoint;
  /** Dependency endpoint: must land before or with `from`. */
  to: PortEdgeEndpoint;
  kind?: PortEdgeKind;
  side?: 'trunk' | 'base';
  bidirectional?: boolean;
}

export interface PortCommandsConfig {
  setup_cmd?: CommandSpec;
  build_cmd?: CommandSpec;
  deps_cmd?: CommandSpec;
  edges_cmd?: CommandSpec;
  parity_test_cmd?: CommandSpec;
  gap_cmd?: CommandSpec;
  mutants_cmd?: CommandSpec;
  verify_cmd?: CommandSpec;
  smoke_cmd?: CommandSpec;
  verify_scope?: 'all' | 'port_paths';
  verify_skips_tests?: boolean;
  env_passthrough?: string[];
  max_output_bytes?: number;
  timeout_ms?: number;
  build_cache_env?: Record<string, string>;
}

export interface PortAuditConfig {
  mutants_file?: string;
  timeout_ms?: number;
  build_cache_env?: Record<string, string>;
  arm_env_var?: string;
}

export interface PortParityConfig {
  arm_cmd?: CommandSpec;
  cases_file?: string;
  line_endings?: 'exact' | 'lf';
  expiry_warn_days?: number;
  refusal_pattern?: string;
  tolerances?: unknown[];
}

export interface PortGapsConfig {
  baseline_file?: string;
  accept_new_rows?: 'never' | 'label' | 'codeowners';
  accept_known_gap_rows?: 'never' | 'label' | 'codeowners';
  accept_label?: string;
}

export interface PortPlanHints {
  co_land?: string[][];
  land_after?: Array<{ path: string; after: string }>;
}

export interface PortConfig {
  schema_version: 1;
  base_branch: string;
  trunk_branch: string;
  paths: PortPathsConfig;
  limits?: PortLimitsConfig;
  arms?: PortArmsConfig;
  ci_parity?: CiParityConfig;
  member_map?: MemberMapEntry[];
  member_map_file?: string;
  commands?: PortCommandsConfig;
  audit?: PortAuditConfig;
  parity?: PortParityConfig;
  gaps?: PortGapsConfig;
  guards?: PortGuardsConfig;
  plan_hints?: PortPlanHints;
}

export interface LoadedPortConfig {
  mode: 'normal' | 'bootstrap';
  config: PortConfig;
  limits: ResolvedLimits;
  memberMap: MemberMapEntry[];
  configSource: string;
  configSha: string;
  trust: PortTrustMode;
  effectiveCi: boolean;
  baseRef: string;
  baseSha: string;
  trunkRef: string;
  trunkSha: string | null;
  shallow: boolean;
  warnings: string[];
  structuredWarnings?: PortStructuredWarning[];
}

export interface PortRefs {
  base: string | null;
  base_sha: string | null;
  trunk: string | null;
  trunk_sha: string | null;
  shallow: boolean;
}

export interface GitDiffEntry {
  path: string;
  oldPath?: string;
  status: string;
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  added: number;
  deleted: number;
  binary: boolean;
  symlink: boolean;
}

export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  oid: string;
}

export interface SliceFilePart {
  path: string;
  part_id: string;
  part_index: number;
  total_parts: number;
  lines: number;
  members: string[];
  ranges: Array<{ start_line: number; end_line: number }>;
  patch: string;
  expected_blob_oid?: string;
  expected_mode?: string;
}

export interface SliceUnit {
  id: string;
  files: string[];
  file_parts?: SliceFilePart[];
  deleted_files: string[];
  source_lines: number;
  excluded_lines: number;
  strict: boolean;
  strict_reasons: string[];
  depends_on: string[];
  parity_files: string[];
}

export interface SliceSpec {
  index: number;
  id: string;
  members: string[];
  files: string[];
  file_parts?: SliceFilePart[];
  deleted_files: string[];
  source_lines: number;
  excluded_lines: number;
  strict: boolean;
  strict_reasons: string[];
  depends_on_slices: string[];
  parity_files: string[];
  cut_mode: 'base_ancestor_of_trunk' | 'diverged_3way';
  cut_commands: string[];
  /** 'verified' only after the repository's verify_cmd (and smoke_cmd, when set) passed on this slice stacked on every earlier one. */
  verification?: 'unverified' | 'verified';
  verified_tree?: string;
  /** true only when this slice and every slice before it are verified; an unverified slice is never ready to cut. */
  ready_to_cut?: boolean;
}

export interface PlanVerifyRepair {
  slice: string;
  action: 'pull' | 'defer' | 'bisect_defer' | 'split';
  items: string[];
  reason: string;
}

export interface PlanVerifySummary {
  runs: number;
  verified_slices: number;
  total_slices: number;
  /** id of the first slice that is not verified, or null when every slice is. */
  first_unverified_slice: string | null;
  smoke: boolean;
  scope: 'all' | 'port_paths';
  config_sha?: string;
  repairs: PlanVerifyRepair[];
  hint_notes: string[];
  warnings?: PortStructuredWarning[];
  unrepaired?: { items: string[]; diagnostics: string };
}

export interface OversizedScc {
  members: string[];
  source_lines: number;
  cap_source_lines: number;
  cycle_break: {
    from: string;
    to: string;
    suggestion: string;
  };
}

export interface PlanResult {
  /** 'draft' until plan --verify has passed the repository's own checks on every slice in order. */
  plan_status: 'draft' | 'partial' | 'verified';
  verify?: PlanVerifySummary;
  merge_base: string;
  trunk_sha?: string;
  base_is_ancestor_of_trunk: boolean;
  line_count_mode: LineCountMode;
  cap_source_lines: number;
  dep_order: 'full' | 'static' | 'partial_no_exec' | 'none';
  total_source_lines: number;
  total_excluded_lines: number;
  slices: SliceSpec[];
  oversized_units: Array<{ id: string; source_lines: number; cap_source_lines: number }>;
  oversized_sccs: OversizedScc[];
  mixed_strict_sccs?: OversizedScc[];
  missing_parity_slices: string[];
  uncountable_sources: string[];
  warnings?: string[];
  written_path?: string;
}

export interface SliceParityArmResult {
  arm: string;
  files_requested: string[];
  files_executed: string[];
  executed_cases: number;
  passed_cases: number;
  skipped_cases: number;
  failed_cases: number;
  ok: boolean;
  detail?: string;
}

export interface SliceReceipt {
  schema_version: 1;
  tree_oid: string;
  head_oid: string;
  base_oid: string;
  required_files: string[];
  executed_files: string[];
  arms: string[];
  executed_cases: number;
  created_at: string;
  config_sha: string;
}

export interface ScopedLabelApproval {
  label: string;
  fromRef: string;
  toRef: string;
  anchorRef?: string;
}

export interface BlobRevertFinding {
  path: string;
  kind: 'superseded_base_blob' | 'unsynced_trunk_overwrite' | 'base_changed_file_deleted';
  reverted_to_oid?: string;
  base_oid?: string;
  superseding_commit?: string;
  source_ref?: string;
  detail: string;
}

export interface UnexplainedDeleteFinding {
  path: string;
  new_path?: string;
  kind: 'test_deleted' | 'guard_deleted' | 'renamed_out' | 'type_changed' | 'unlisted_plan_deletion';
  status: string;
  detail: string;
}

export interface AcknowledgedGuardEntry {
  path: string;
  reason: string;
  kind: 'delete' | 'revert';
  accepted_by: string;
}

export interface ContentGuardResult {
  history_floor: string | null;
  blob_reverts: BlobRevertFinding[];
  unexplained_deletions: UnexplainedDeleteFinding[];
  acknowledged_deletions: AcknowledgedGuardEntry[];
  acknowledged_reverts: AcknowledgedGuardEntry[];
}

export interface CheckSliceResult {
  head_ref: string;
  head_sha: string;
  tree_oid: string;
  merge_base: string;
  behind_base: number;
  max_base_behind: number | null;
  cap_source_lines: number;
  line_count_mode: LineCountMode;
  source_lines: number;
  excluded_lines: number;
  strict: boolean;
  strict_paths: string[];
  changed_files: string[];
  required_parity_files: string[];
  missing_parity_files: string[];
  required_arms: string[];
  missing_arms: string[];
  uncountable_sources: string[];
  blob_reverts: BlobRevertFinding[];
  unexplained_deletions: UnexplainedDeleteFinding[];
  acknowledged_deletions: AcknowledgedGuardEntry[];
  acknowledged_reverts: AcknowledgedGuardEntry[];
  parity_executed: boolean;
  arm_results: SliceParityArmResult[];
  receipt_path?: string;
  receipt_verified?: boolean;
}

export interface CutResult {
  slice_id: string;
  plan_path: string;
  branch: string;
  dry_run: boolean;
  base_ref: string;
  base_sha: string;
  onto_ref: string;
  onto_sha: string;
  pre_slice_tree: string;
  post_slice_tree: string;
  merged_tree: string | null;
  commit_sha: string | null;
  behind_base: number;
  ref_state: 'updated' | 'dry_run' | 'unchanged';
  conflicts: string[];
  unlanded_predecessors: Array<{ slice_id: string; paths: string[] }>;
  slice_check?: CheckSliceResult;
}

export interface StatusGapBucket {
  files: number;
  source_lines: number;
  total_lines: number;
}

export interface StatusSliceProgress {
  id: string;
  paths_checked: number;
  landed: boolean;
  unlanded_paths: string[];
  /** present only when status read a saved plan (--plan). */
  verification?: 'unverified' | 'verified';
  ready_to_cut?: boolean;
}

export interface StatusPlanFile {
  plan_status: 'draft' | 'partial' | 'verified';
  merge_base: string;
  trunk_sha: string;
  /** false when the merge base or trunk commit moved after the plan was written. */
  current: boolean;
  verified_slices: number;
  total_slices: number;
  first_unverified_slice: string | null;
  /** slice ids whose source_lines exceed the active cap; omitted when every slice fits. */
  over_cap_slices?: string[];
}

export interface StatusResult {
  now_iso: string;
  base_ahead: number;
  trunk_ahead: number;
  gap: {
    port_paths: StatusGapBucket;
    port_named_globs: StatusGapBucket;
    shared_paths: StatusGapBucket;
  };
  slices_planned: number | null;
  slices_landed: number | null;
  unlanded_slices: number;
  slice_progress: StatusSliceProgress[];
  /** 'static' recomputes the plan without repository commands; 'plan_file' uses the slices of the plan given with --plan. */
  plan_source: 'static' | 'plan_file';
  plan_file?: StatusPlanFile;
  plan_note?: string;
  /** first slice that has not landed, or null when all have. */
  next_slice: string | null;
  plan_error?: string;
  open_slices: number | null;
  max_open_slices: number;
  open_source: 'local_branches' | 'open_prs_file' | 'gh' | 'unknown';
  open_cap_cleared: boolean;
  ref_freshness: 'ok' | 'stale' | 'unknown';
  sync_lag_hours: number;
  sync_hours: number;
  sync_overdue: boolean;
  overall_status: 'pass' | 'warn' | 'incident';
  warnings: string[];
}

export interface SyncConflict {
  path: string;
  tier: 1 | 2 | 3 | 4 | 5;
  tier_label: string;
  reason: string;
}

export interface GapRow {
  path: string;
  symbol: string;
  member: string;
  callee: string;
  site_id?: string;
  count: number;
  status: 'safe' | 'known-gap' | 'refused';
  cite?: string;
  reason?: string;
  extra_columns?: Record<string, string>;
}

export interface GapDiff {
  added: GapRow[];
  increased: Array<{ key: string; before: number; after: number; delta: number; row: GapRow }>;
  removed: GapRow[];
  decreased: Array<{ key: string; before: number; after: number; delta: number; row: GapRow }>;
}

export interface SyncResult {
  dry_run: boolean;
  already_up_to_date: boolean;
  merge_bases: string[];
  trunk_old: string;
  base_sha: string;
  candidate_sha: string | null;
  conflicts: SyncConflict[];
  materialized_conflicts: boolean;
  parity_verified: boolean;
  arm_results: SliceParityArmResult[];
  new_gaps: number | 'skipped';
  gap_diff?: GapDiff;
  local_ref_state: 'unchanged' | 'updated' | 'raced' | 'checked_out' | 'skipped';
  remote_ref_state: 'skipped' | 'pushed' | 'rejected';
  push: 'pushed' | 'skipped' | 'rejected';
  trunk_checked_out_worktree?: string;
  ff_command?: string;
}

export interface MutantSpec {
  id: string;
  file: string;
  description?: string;
  find?: string;
  replace?: string;
  patch?: string;
  equivalent?: boolean;
  equivalent_reason?: string;
  timeout_ms?: number;
  arm?: string;
}

export type MutantStatus =
  | 'caught'
  | 'survived'
  | 'unbuildable'
  | 'timeout'
  | 'stale'
  | 'declared_equivalent';

export interface MutantVerdict {
  id: string;
  file: string;
  status: MutantStatus;
  duration_ms: number;
  caught_by?: string;
  detail?: string;
  exit_code?: number | null;
}

export interface AuditResult {
  run_id: string;
  mode: 'run' | 'list' | 'cleanup';
  head_sha: string;
  tree_oid: string;
  catalog_sha: string;
  order: 'forward' | 'reverse';
  resumed_from?: string;
  journal_path?: string;
  total: number;
  reachable: number;
  caught: number;
  survived: number;
  unbuildable: number;
  timeout: number;
  stale: number;
  declared_equivalent: number;
  reconciled: boolean;
  verdicts: MutantVerdict[];
  listed?: Array<{ id: string; file: string; equivalent: boolean; description?: string }>;
  cleanup?: { cleaned: string[]; skipped_live: string[]; skipped_unrelated: string[] };
}

export interface PortJsonError {
  code: PortResultCode;
  exit_code: PortExitCode;
  summary: string;
  detail?: string;
  fix: string;
  anchor: string;
  side_effects: string;
  recovery: string;
  max_retries: number;
}

export type PortWarningCode = 'PORT_VERIFY_NO_TESTS';

export interface PortStructuredWarning {
  code: PortWarningCode;
  message: string;
}

export interface PortJsonEnvelope {
  schema_version: 1;
  command: PortCommandName;
  ok: boolean;
  exit_code: number;
  config_source: string;
  trust: PortTrustMode;
  refs: PortRefs;
  warnings?: string[];
  structured_warnings?: PortStructuredWarning[];
  status?: 'verify_incomplete';
  first_unverified_slice?: string;
  verified_slices?: number;
  total_slices?: number;
  result?: unknown;
  error?: PortJsonError;
}

export class PortError extends Error {
  readonly code: PortResultCode;
  readonly exitCode: PortExitCode;
  readonly detail?: string;
  readonly gateResult?: unknown;
  readonly fixOverride?: string;

  constructor(
    code: PortResultCode,
    detail?: string,
    opts: { gateResult?: unknown; fixOverride?: string } = {},
  ) {
    const entry = PORT_RESULT_CODES[code];
    super(detail ? `${entry.summary} (${detail})` : entry.summary);
    this.name = 'PortError';
    this.code = code;
    this.exitCode = entry.exit_code;
    this.detail = detail;
    this.gateResult = opts.gateResult;
    this.fixOverride = opts.fixOverride;
  }
}
