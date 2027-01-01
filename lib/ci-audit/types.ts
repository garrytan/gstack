import type { CiAuditResultCode } from '../result-codes-ci-audit';

export const CI_AUDIT_SCHEMA_VERSION = 1 as const;

export type AuditMode = 'static' | 'diff' | 'run' | 'speed';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FailOnLevel = 'critical' | 'high' | 'medium' | 'low' | 'none';

export const ORDERED_CHECK_IDS = [
  'CI-00',
  'CI-01',
  'CI-02',
  'CI-03a',
  'CI-03b',
  'CI-03c',
  'CI-04',
  'CI-05',
  'CI-06',
  'CI-07',
  'CI-08',
  'CI-09a',
  'CI-09b',
  'CI-09c',
  'CI-10',
  'CI-11',
  'CI-12',
  'CI-13',
  'CI-14',
  'CI-15',
  'CI-16',
  'CI-17',
  'CI-18',
  'CI-19',
  'CI-20',
  'CI-21',
] as const;

export type CheckId = (typeof ORDERED_CHECK_IDS)[number];

export type CheckStatus =
  | 'pass'
  | 'findings'
  | 'unverified'
  | 'unverified_dynamic'
  | 'not_applicable'
  | 'unavailable';

export type FindingStatus =
  | 'open'
  | 'waived'
  | 'expired_waiver'
  | 'candidate'
  | 'unverified_dynamic';

export type RunsOnKind = 'literal' | 'matrix' | 'runtime_dynamic' | 'unknown';
export type RepoVisibility = 'public' | 'private' | 'unknown';

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export const FAIL_ON_RANK: Readonly<Record<FailOnLevel, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  none: 99,
};

export const VALID_CHECK_IDS: ReadonlySet<string> = new Set<CheckId>(ORDERED_CHECK_IDS);

export interface RunsOnClassification {
  kind: RunsOnKind;
  raw: string;
  labels: string[];
  unresolved: boolean;
}

export interface WaiverInfo {
  reason: string;
  expires?: string;
  expired?: boolean;
  approved_by?: string;
}

export interface Finding {
  id: CheckId;
  fingerprint: string;
  severity: Severity;
  original_severity?: Severity;
  status: FindingStatus;
  category: string;
  title: string;
  file: string;
  key_path?: string;
  line?: number;
  evidence: string;
  recommendation: string;
  savings_usd?: number;
  savings_minutes?: number;
  estimated_delta_runner_min?: number;
  estimated_delta_usd?: number;
  waiver?: WaiverInfo;
}

/** Where a lead applies. `job` is the workflow job id, `step` the step name as GitHub shows it. */
export interface LeadLocation {
  workflow: string;
  job?: string;
  step?: string;
}

/** What the sampled runs say about a lead. Absent when no run times were read. */
export interface LeadMeasurement {
  /** Time the lead is about, per run unless `unit` says otherwise. */
  value: number;
  unit: 's_per_run' | 'runner_min_in_window';
  samples: number;
  summary: string;
  /** False when the measured time is too small to be worth a change. */
  worth_trying: boolean;
}

/**
 * Something that often makes CI slow, found in a workflow. A lead is a place to look, not a
 * verdict: it lives outside findings[], never changes status, counts or the exit code, and
 * stays a candidate until run times show that it costs something.
 */
export interface Lead extends Finding {
  where: LeadLocation[];
  measured?: LeadMeasurement;
}

export interface ExpiredWaiverNote {
  fingerprint: string;
  expires: string;
  reason: string;
  original_severity: Severity;
}

export interface CheckSummary {
  id: CheckId;
  status: CheckStatus;
  findings_count: number;
  note?: string;
}

export interface CiAuditThresholds {
  premium_vcpu_min?: number;
  soak_vcpu_min?: number;
  soak_seconds_min?: number;
  vm_vcpu_max?: number;
  vm_ttl_max_hours?: number;
  billing_alert_max_age_days?: number;
  weekly_jump_pct?: number;
  rate_multiplier_max?: number;
  redundant_pr_dispatch_max?: number;
  reuse_hit_rate_min_pct?: number;
  cache_quota_max_pct?: number;
  cache_unaccessed_max_pct?: number;
  failed_waste_max_pct?: number;
  github_standard_concurrency_limit?: number;
  vm_age_max_hours?: number;
  long_pole_unsharded_p50_s?: number;
  shard_skew_max?: number;
  shard_skew_min_tail_s?: number;
  min_speed_samples?: number;
  cache_overhead_min_s?: number;
  cache_save_pr_max_s?: number;
  queue_wait_p95_max_s?: number;
}

export interface CiAuditSpeedConfig {
  ignore_workflows?: string[];
  setup_step_patterns?: string[];
  shard_groups?: Record<string, string[]>;
}

export interface BillingAlertAttestation {
  provider?: string;
  threshold_usd?: number;
  verified_at?: string;
  owner?: string;
}

export interface WaiverEntry {
  fingerprint: string;
  check?: CheckId;
  reason: string;
  expires?: string;
  approved_by?: string;
}

export interface CiAuditConfig {
  schema_version: 1;
  repo_visibility?: RepoVisibility;
  rates?: Record<string, number>;
  reuse_jobs?: string[];
  thresholds?: CiAuditThresholds;
  speed?: CiAuditSpeedConfig;
  billing_alert?: BillingAlertAttestation;
  waivers?: WaiverEntry[];
}

export interface ResolvedThresholds {
  premium_vcpu_min: number;
  soak_vcpu_min: number;
  soak_seconds_min: number;
  vm_vcpu_max: number;
  vm_ttl_max_hours: number;
  billing_alert_max_age_days: number;
  weekly_jump_pct: number;
  rate_multiplier_max: number;
  redundant_pr_dispatch_max: number;
  reuse_hit_rate_min_pct: number;
  cache_quota_max_pct: number;
  cache_unaccessed_max_pct: number;
  failed_waste_max_pct: number;
  github_standard_concurrency_limit: number;
  vm_age_max_hours: number;
  long_pole_unsharded_p50_s: number;
  shard_skew_max: number;
  shard_skew_min_tail_s: number;
  min_speed_samples: number;
  cache_overhead_min_s: number;
  cache_save_pr_max_s: number;
  queue_wait_p95_max_s: number;
}

export const STARTER_DEFAULT_THRESHOLDS: Readonly<Record<string, number>> = {
  premium_vcpu_min: 32,
  soak_vcpu_min: 8,
  soak_seconds_min: 60,
  vm_vcpu_max: 8,
  vm_ttl_max_hours: 24,
  billing_alert_max_age_days: 90,
  weekly_jump_pct: 25,
  rate_multiplier_max: 1.15,
  redundant_pr_dispatch_max: 1.5,
  reuse_hit_rate_min_pct: 70,
  cache_quota_max_pct: 85,
  cache_unaccessed_max_pct: 40,
  failed_waste_max_pct: 15,
  github_standard_concurrency_limit: 20,
  vm_age_max_hours: 24,
};

export const DEFAULT_THRESHOLDS: Readonly<ResolvedThresholds> = {
  premium_vcpu_min: 32,
  soak_vcpu_min: 8,
  soak_seconds_min: 60,
  vm_vcpu_max: 8,
  vm_ttl_max_hours: 24,
  billing_alert_max_age_days: 90,
  weekly_jump_pct: 25,
  rate_multiplier_max: 1.15,
  redundant_pr_dispatch_max: 1.5,
  reuse_hit_rate_min_pct: 70,
  cache_quota_max_pct: 85,
  cache_unaccessed_max_pct: 40,
  failed_waste_max_pct: 15,
  github_standard_concurrency_limit: 20,
  vm_age_max_hours: 24,
  long_pole_unsharded_p50_s: 90,
  shard_skew_max: 1.5,
  shard_skew_min_tail_s: 15,
  min_speed_samples: 5,
  cache_overhead_min_s: 15,
  cache_save_pr_max_s: 15,
  queue_wait_p95_max_s: 10,
};

export interface WorkflowParseFailure {
  file: string;
  error: string;
}

export interface ReportCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
  unverified: number;
  waived: number;
  expired_waivers: number;
}

export interface DiffSection {
  base_ref: string;
  new_findings: Finding[];
  resolved_fingerprints: string[];
  unchanged_count: number;
  escape_hatch?: string;
}

export interface UncoveredRangeSummary {
  repo?: string;
  workflow: string;
  start_iso: string;
  end_iso: string;
  reason: 'list_call_cap' | 'job_call_cap' | 'deadline' | 'unsplittable_1s_burst' | 'api_error';
  reported_total_count?: number;
  fetched_count?: number;
}

export interface ReconciledLedger {
  provider_formats: string[];
  period_start: string;
  period_end: string;
  account_total_usd: number;
  matched_repos_usd: number;
  unallocated_pool_usd: number;
  adjustments_usd: number;
  non_actions_usd: number;
  reconciliation_delta_usd: number;
  by_repo_usd: Record<string, number>;
}

export interface CiAuditWeeklySnapshot {
  schema_version: 1;
  week_end: string;
  window_days: number;
  repos: string[];
  total_minutes: number;
  estimated_usd: number;
  billed_usd?: number;
  billed_scope?: 'account_total' | 'actions_only';
  cost_basis: 'billed_csv' | 'estimated_minutes_only';
  ci95_half_width_minutes: number;
  sample_insufficient?: boolean;
  coverage: 'exact' | 'lower_bound';
  runs_count: number;
  pr_wall_p50_s?: number;
  pr_wall_p95_s?: number;
  pr_long_pole_job?: string;
  pr_long_pole_p50_s?: number;
  pr_rerun_rate_pct?: number;
}

export interface RepoRuntimeBreakdown {
  repo: string;
  visibility: RepoVisibility;
  local_checkout: boolean;
  runs_count: number;
  jobs_sampled: number;
  total_minutes: number;
  estimated_usd: number;
  billed_usd?: number;
  peak_standard_concurrency: number;
  peak_concurrency_coverage: 'exact' | 'lower_bound';
  observed_failed_minutes: number;
  avoidable_waste_minutes: number;
  deduplicated_savings_usd: number;
  deduplicated_savings_minutes: number;
}

export interface RuntimeSection {
  window_start: string;
  window_end: string;
  repos: string[];
  cost_basis: 'billed_csv' | 'estimated_minutes_only';
  total_runs: number;
  total_minutes: number;
  estimated_usd: number;
  billed_usd?: number;
  ci95_half_width_minutes: number;
  observed_failed_minutes: number;
  avoidable_waste_minutes: number;
  deduplicated_savings_usd: number;
  deduplicated_savings_minutes: number;
  savings_by_check_usd: Record<string, number>;
  truncation_flags: string[];
  uncovered_ranges: UncoveredRangeSummary[];
  ledger?: ReconciledLedger;
  snapshot?: CiAuditWeeklySnapshot;
  per_repo: RepoRuntimeBreakdown[];
}

export interface AuditReport {
  schema_version: 1;
  mode: AuditMode;
  status: 'pass' | 'findings' | 'incomplete';
  coverage: 'exact' | 'lower_bound' | 'static';
  rates_as_of: string;
  generated_at: string;
  repo_root: string;
  base_ref?: string;
  config_source: 'none' | 'worktree' | 'base_ref' | 'explicit';
  workflows_discovered: number;
  workflows_parsed: number;
  workflows_failed: WorkflowParseFailure[];
  checks: CheckSummary[];
  findings: Finding[];
  waived_findings: Finding[];
  expired_waivers: ExpiredWaiverNote[];
  counts: ReportCounts;
  /** Speed leads (CI-15..CI-21), measured ones first. Advisory only. */
  leads: Lead[];
  diff?: DiffSection;
  runtime?: RuntimeSection;
  speed?: SpeedSection;
}

export type SpeedStepBucket =
  | 'checkout'
  | 'cache_restore'
  | 'cache_save'
  | 'install'
  | 'setup'
  | 'running';

export interface SpeedStepHotspot {
  name: string;
  bucket: SpeedStepBucket;
  p50_s: number;
  p95_s: number;
  share_of_job_pct: number;
  sample_count: number;
}

export interface SpeedBottleneck {
  rank: number;
  workflow: string;
  job: string;
  job_id?: string;
  critical_path_share_pct: number;
  active_p50_s: number;
  active_p95_s: number;
  setup_p50_s: number | null;
  running_p50_s: number | null;
  on_critical_path: boolean;
  lever: string;
  check_id?: CheckId;
  top_steps: SpeedStepHotspot[];
  sample_count: number;
}

export interface SpeedShardGroup {
  workflow: string;
  group: string;
  os_family: string;
  shard_count: number;
  classification: 'explicit_axis' | 'config_group' | 'unknown';
  max_shard_p50_s: number;
  median_shard_p50_s: number;
  skew_ratio_p50: number;
  wasted_tail_p50_s: number;
  slowest_shard: string;
  sample_count: number;
}

export interface SpeedQueueWait {
  waiting_p50_s: number | null;
  waiting_p95_s: number | null;
  distinct_heads_affected: number;
  gating_jobs_sampled: number;
  elevated: boolean;
  policy_wait_detected: boolean;
  note: string;
}

export interface SpeedCohort {
  name: 'full_suite' | 'fast_path';
  runs: number;
  wall_p50_s: number | null;
  wall_p95_s: number | null;
}

export interface SpeedCacheLead {
  workflow: string;
  job: string;
  step: string;
  cache_p50_s: number;
  save_p50_s: number | null;
  note: string;
}

export interface SpeedApiCalls {
  list: number;
  jobs: number;
  remote_workflows: number;
  cache_hits: number;
}

export interface SpeedSection {
  status: 'ok' | 'no_eligible_runs' | 'insufficient_samples';
  repo: string;
  window_start: string;
  window_end: string;
  sampling_basis: 'focused_pr' | 'opportunistic_run_sample';
  gate_basis: 'verified_terminal_gate' | 'observed_workflow_elapsed';
  step_breakdown: 'available' | 'partial' | 'unavailable';
  workflows_profiled: string[];
  distinct_heads: number;
  runs_analyzed: number;
  /** Sibling workflow runs on the sampled commits counted from run-list timing only (no job detail). */
  timing_only_runs: number;
  runs_excluded_cancelled: number;
  runs_excluded_failed: number;
  jobs_skipped: number;
  clock_skew_clamped: number;
  wall_p50_s: number | null;
  wall_p95_s: number | null;
  waiting_p50_s: number | null;
  waiting_p95_s: number | null;
  setup_p50_s: number | null;
  setup_p95_s: number | null;
  running_p50_s: number | null;
  running_p95_s: number | null;
  unclassified_active_p50_s: number | null;
  unattributed_boot_p50_s: number | null;
  rerun_rate_pct: number | null;
  effective_commit_to_green_p95_s: number | null;
  long_pole_job: string | null;
  long_pole_p50_s: number | null;
  cohorts: SpeedCohort[];
  bottlenecks: SpeedBottleneck[];
  top_steps: SpeedStepHotspot[];
  shard_groups: SpeedShardGroup[];
  queue_wait: SpeedQueueWait;
  cache_leads: SpeedCacheLead[];
  api_calls?: SpeedApiCalls;
  note?: string;
  per_repo?: SpeedSection[];
}

export interface CiAuditRecoveryMeta {
  side_effect?: 'none' | 'partial';
  committed_files?: string[];
  cache_reuse?: boolean;
  retry_advice?: string;
  budget_remaining?: number | null;
  budget_planned?: number | null;
  reset_at?: string | null;
}

export class CiAuditError extends Error {
  readonly code: CiAuditResultCode;
  readonly exitCode: 2 | 3 | 4 | 70;
  readonly detail?: string;
  readonly recovery?: CiAuditRecoveryMeta;

  constructor(
    code: CiAuditResultCode,
    exitCode: 2 | 3 | 4 | 70,
    message: string,
    detail?: string,
    recovery?: CiAuditRecoveryMeta,
  ) {
    super(message);
    this.name = 'CiAuditError';
    this.code = code;
    this.exitCode = exitCode;
    this.detail = detail;
    this.recovery = recovery;
  }
}

export const CI_AUDIT_SCHEMAS = {
  schema_version: CI_AUDIT_SCHEMA_VERSION,
  config: {
    type: 'object',
    additionalProperties: false,
    required: ['schema_version'],
    properties: {
      schema_version: { const: 1 },
      repo_visibility: { enum: ['public', 'private', 'unknown'] },
      rates: { type: 'object', additionalProperties: { type: 'number', minimum: 0 } },
      reuse_jobs: { type: 'array', items: { type: 'string' } },
      thresholds: {
        type: 'object',
        additionalProperties: false,
        properties: {
          premium_vcpu_min: { type: 'integer', minimum: 1 },
          soak_vcpu_min: { type: 'integer', minimum: 1 },
          soak_seconds_min: { type: 'integer', minimum: 1 },
          vm_vcpu_max: { type: 'integer', minimum: 1 },
          vm_ttl_max_hours: { type: 'integer', minimum: 1 },
          billing_alert_max_age_days: { type: 'integer', minimum: 1 },
          weekly_jump_pct: { type: 'integer', minimum: 1 },
          rate_multiplier_max: { type: 'number', minimum: 1 },
          redundant_pr_dispatch_max: { type: 'number', minimum: 1 },
          reuse_hit_rate_min_pct: { type: 'integer', minimum: 1, maximum: 100 },
          cache_quota_max_pct: { type: 'integer', minimum: 1, maximum: 100 },
          cache_unaccessed_max_pct: { type: 'integer', minimum: 1, maximum: 100 },
          failed_waste_max_pct: { type: 'integer', minimum: 1, maximum: 100 },
          github_standard_concurrency_limit: { type: 'integer', minimum: 1 },
          vm_age_max_hours: { type: 'integer', minimum: 1 },
          long_pole_unsharded_p50_s: { type: 'integer', minimum: 1 },
          shard_skew_max: { type: 'number', minimum: 1 },
          shard_skew_min_tail_s: { type: 'integer', minimum: 1 },
          min_speed_samples: { type: 'integer', minimum: 1 },
          cache_overhead_min_s: { type: 'integer', minimum: 1 },
          cache_save_pr_max_s: { type: 'integer', minimum: 1 },
          queue_wait_p95_max_s: { type: 'integer', minimum: 1 },
        },
      },
      speed: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ignore_workflows: { type: 'array', items: { type: 'string', minLength: 1 } },
          setup_step_patterns: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 } },
          shard_groups: {
            type: 'object',
            additionalProperties: { type: 'array', items: { type: 'string', minLength: 1 } },
          },
        },
      },
      billing_alert: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string' },
          threshold_usd: { type: 'number', minimum: 0 },
          verified_at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          owner: { type: 'string' },
        },
      },
      waivers: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['fingerprint', 'reason'],
          properties: {
            fingerprint: { type: 'string', minLength: 1 },
            check: { enum: [...ORDERED_CHECK_IDS] },
            reason: { type: 'string', minLength: 1 },
            expires: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            approved_by: { type: 'string' },
          },
        },
      },
    },
  },
  report: {
    type: 'object',
    required: [
      'schema_version',
      'mode',
      'status',
      'coverage',
      'rates_as_of',
      'generated_at',
      'workflows_discovered',
      'workflows_parsed',
      'workflows_failed',
      'checks',
      'findings',
      'waived_findings',
      'expired_waivers',
      'counts',
    ],
    properties: {
      mode: { enum: ['static', 'diff', 'run', 'speed'] },
      leads: {
        type: 'array',
        description: 'Speed leads (CI-15..CI-21). Advisory: they never change status, counts or the exit code. status is candidate until run times show a cost (open).',
      },
      speed: {
        type: 'object',
        description: 'PR wall-clock critical-path profiling section. Percentile fields are null when no eligible runs or step timings are unavailable (never fake 0s).',
        required: [
          'status',
          'repo',
          'window_start',
          'window_end',
          'sampling_basis',
          'gate_basis',
          'step_breakdown',
          'workflows_profiled',
          'distinct_heads',
          'runs_analyzed',
          'timing_only_runs',
          'runs_excluded_cancelled',
          'runs_excluded_failed',
          'jobs_skipped',
          'clock_skew_clamped',
          'wall_p50_s',
          'wall_p95_s',
          'waiting_p50_s',
          'waiting_p95_s',
          'setup_p50_s',
          'setup_p95_s',
          'running_p50_s',
          'running_p95_s',
          'unclassified_active_p50_s',
          'unattributed_boot_p50_s',
          'rerun_rate_pct',
          'effective_commit_to_green_p95_s',
          'long_pole_job',
          'long_pole_p50_s',
          'cohorts',
          'bottlenecks',
          'top_steps',
          'shard_groups',
          'queue_wait',
          'cache_leads',
        ],
        properties: {
          status: { enum: ['ok', 'no_eligible_runs', 'insufficient_samples'] },
          sampling_basis: { enum: ['focused_pr', 'opportunistic_run_sample'] },
          gate_basis: { enum: ['verified_terminal_gate', 'observed_workflow_elapsed'] },
          step_breakdown: { enum: ['available', 'partial', 'unavailable'] },
          wall_p50_s: { type: ['number', 'null'] },
          wall_p95_s: { type: ['number', 'null'] },
          waiting_p50_s: { type: ['number', 'null'] },
          waiting_p95_s: { type: ['number', 'null'] },
          setup_p50_s: { type: ['number', 'null'] },
          setup_p95_s: { type: ['number', 'null'] },
          running_p50_s: { type: ['number', 'null'] },
          running_p95_s: { type: ['number', 'null'] },
          unclassified_active_p50_s: { type: ['number', 'null'] },
          unattributed_boot_p50_s: { type: ['number', 'null'] },
          rerun_rate_pct: { type: ['number', 'null'] },
          effective_commit_to_green_p95_s: { type: ['number', 'null'] },
          long_pole_job: { type: ['string', 'null'] },
          long_pole_p50_s: { type: ['number', 'null'] },
        },
      },
    },
  },
} as const;
