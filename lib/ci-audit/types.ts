import type { CiAuditResultCode } from '../result-codes-ci-audit';

export const CI_AUDIT_SCHEMA_VERSION = 1 as const;

export type AuditMode = 'static' | 'diff';
export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FailOnLevel = 'critical' | 'high' | 'medium' | 'low' | 'none';
export type CheckId =
  | 'CI-01'
  | 'CI-03c'
  | 'CI-04'
  | 'CI-05'
  | 'CI-06'
  | 'CI-08'
  | 'CI-09a'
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
  'CI-01',
  'CI-03c',
  'CI-04',
  'CI-05',
  'CI-06',
  'CI-08',
  'CI-09a',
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
}

export const DEFAULT_THRESHOLDS: Readonly<ResolvedThresholds> = {
  premium_vcpu_min: 32,
  soak_vcpu_min: 8,
  soak_seconds_min: 60,
  vm_vcpu_max: 8,
  vm_ttl_max_hours: 24,
  billing_alert_max_age_days: 90,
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

export interface AuditReport {
  schema_version: 1;
  mode: AuditMode;
  status: 'pass' | 'findings' | 'incomplete';
  coverage: 'static';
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
