import type { CiAuditResultCode } from '../result-codes-ci-audit';

export const CI_AUDIT_SCHEMA_VERSION = 1 as const;

export type AuditMode = 'static' | 'diff' | 'run';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FailOnLevel = 'critical' | 'high' | 'medium' | 'low' | 'none';
export type CheckId =
  | 'CI-00'
  | 'CI-01'
  | 'CI-02'
  | 'CI-03a'
  | 'CI-03b'
  | 'CI-03c'
  | 'CI-04'
  | 'CI-05'
  | 'CI-06'
  | 'CI-07'
  | 'CI-08'
  | 'CI-09a'
  | 'CI-09b'
  | 'CI-09c';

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

export const VALID_CHECK_IDS: ReadonlySet<string> = new Set<CheckId>([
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
]);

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
  waiver?: WaiverInfo;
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
}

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
  diff?: DiffSection;
  runtime?: RuntimeSection;
}

export class CiAuditError extends Error {
  readonly code: CiAuditResultCode;
  readonly exitCode: 2 | 3 | 4 | 70;
  readonly detail?: string;

  constructor(code: CiAuditResultCode, exitCode: 2 | 3 | 4 | 70, message: string, detail?: string) {
    super(message);
    this.name = 'CiAuditError';
    this.code = code;
    this.exitCode = exitCode;
    this.detail = detail;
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
            check: { enum: [...VALID_CHECK_IDS] },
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
  },
} as const;
