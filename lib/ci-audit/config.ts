import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import {
  SafeReportRootError,
  assertNoUserSymlinks,
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
} from '../safe-report-root';
import { spawnSync } from '../spawn-sync';
import {
  CI_AUDIT_SCHEMA_VERSION,
  CiAuditError,
  DEFAULT_THRESHOLDS,
  STARTER_DEFAULT_THRESHOLDS,
  VALID_CHECK_IDS,
  type BillingAlertAttestation,
  type CheckId,
  type CiAuditConfig,
  type CiAuditSpeedConfig,
  type CiAuditThresholds,
  type ExpiredWaiverNote,
  type Finding,
  type ResolvedThresholds,
  type WaiverEntry,
} from './types';

export const DEFAULT_CONFIG_REL_PATH = '.gstack/ci-audit.json';
const MAX_CONFIG_BYTES = 128 * 1024;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ALLOWED_TOP_KEYS = new Set([
  'schema_version',
  'repo_visibility',
  'rates',
  'reuse_jobs',
  'thresholds',
  'speed',
  'billing_alert',
  'waivers',
]);

const ALLOWED_THRESHOLD_KEYS = new Set([
  'premium_vcpu_min',
  'soak_vcpu_min',
  'soak_seconds_min',
  'vm_vcpu_max',
  'vm_ttl_max_hours',
  'billing_alert_max_age_days',
  'weekly_jump_pct',
  'rate_multiplier_max',
  'redundant_pr_dispatch_max',
  'reuse_hit_rate_min_pct',
  'cache_quota_max_pct',
  'cache_unaccessed_max_pct',
  'failed_waste_max_pct',
  'github_standard_concurrency_limit',
  'vm_age_max_hours',
  'long_pole_unsharded_p50_s',
  'shard_skew_max',
  'shard_skew_min_tail_s',
  'min_speed_samples',
  'cache_overhead_min_s',
  'cache_save_pr_max_s',
  'queue_wait_p95_max_s',
]);

const FLOAT_THRESHOLD_KEYS = new Set(['rate_multiplier_max', 'redundant_pr_dispatch_max', 'shard_skew_max']);
const ALLOWED_SPEED_KEYS = new Set(['ignore_workflows', 'setup_step_patterns', 'shard_groups']);
const PCT_THRESHOLD_KEYS = new Set([
  'reuse_hit_rate_min_pct',
  'cache_quota_max_pct',
  'cache_unaccessed_max_pct',
  'failed_waste_max_pct',
]);

const ALLOWED_ALERT_KEYS = new Set(['provider', 'threshold_usd', 'verified_at', 'owner']);
const ALLOWED_WAIVER_KEYS = new Set(['fingerprint', 'check', 'reason', 'expires', 'approved_by']);

function invalid(detail: string): never {
  throw new CiAuditError('CI_AUDIT_CONFIG_INVALID', 2, `Invalid ci-audit config: ${detail}`, detail);
}

function assertIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    invalid(`${field} must be YYYY-MM-DD`);
  }
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    invalid(`${field} is not a valid calendar date: ${value}`);
  }
  return value;
}

function validateThresholds(raw: unknown): CiAuditThresholds {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('thresholds must be an object');
  }
  const out: CiAuditThresholds = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_THRESHOLD_KEYS.has(k)) invalid(`unknown thresholds key: ${k}`);
    if (FLOAT_THRESHOLD_KEYS.has(k)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 1) {
        invalid(`thresholds.${k} must be a number >= 1`);
      }
    } else {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
        invalid(`thresholds.${k} must be a positive integer`);
      }
      if (PCT_THRESHOLD_KEYS.has(k) && v > 100) {
        invalid(`thresholds.${k} must be between 1 and 100`);
      }
    }
    out[k as keyof CiAuditThresholds] = v;
  }
  return out;
}

/** Reject backtracking regex constructs (nested/excessive/unbounded quantifiers, quantified alternations, lookarounds, backreferences). */
function isSafeLinearRegex(pattern: string): boolean {
  if (/\\[1-9]/.test(pattern)) return false;
  if (/\(\?[=!<]/.test(pattern)) return false;
  let inClass = false;
  let escaped = false;
  let totalQuantifiers = 0;
  let unboundedQuantifiers = 0;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlt: boolean }> = [];
  const isQuant = (ch: string | undefined) => ch === '*' || ch === '+' || ch === '?' || ch === '{';
  const parseBraceQuant = (idx: number): { len: number; unbounded: boolean; max: number } | null => {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (!m) return null;
    const min = Number(m[1]);
    const hasComma = m[2] !== undefined;
    if (hasComma && m[2] === '') return { len: m[0].length, unbounded: true, max: Number.POSITIVE_INFINITY };
    const max = hasComma ? Number(m[2]) : min;
    return { len: m[0].length, unbounded: false, max };
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      groupStack.push({ hasQuantifier: false, hasAlt: false });
      if (pattern[i + 1] === '?' && pattern[i + 2] === ':') i += 2;
      continue;
    }
    if (ch === '|') {
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasAlt = true;
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      const next = pattern[i + 1];
      if (closed && isQuant(next)) {
        if (closed.hasQuantifier || closed.hasAlt) return false;
      }
      const parent = groupStack[groupStack.length - 1];
      if (parent && closed && (closed.hasQuantifier || isQuant(next))) {
        parent.hasQuantifier = true;
      }
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      const brace = ch === '{' ? parseBraceQuant(i) : null;
      if (ch === '{' && !brace) continue;
      const top = groupStack[groupStack.length - 1];
      if (top) top.hasQuantifier = true;
      totalQuantifiers++;
      if (totalQuantifiers > 2) return false;
      const isUnbounded = ch === '*' || ch === '+' || Boolean(brace?.unbounded);
      if (isUnbounded) {
        unboundedQuantifiers++;
        if (unboundedQuantifiers >= 2) return false;
      } else if (brace && brace.max > 32) {
        return false;
      }
      if (brace) i += brace.len - 1;
      const after = pattern[i + 1];
      if (after === '*' || after === '+') return false;
      if (after === '?') i++;
    }
  }
  return true;
}

function validateSpeedConfig(raw: unknown): CiAuditSpeedConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('speed must be an object');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_SPEED_KEYS.has(k)) invalid(`unknown speed key: ${k}`);
  }
  const out: CiAuditSpeedConfig = {};
  if (obj.ignore_workflows !== undefined) {
    if (!Array.isArray(obj.ignore_workflows) || obj.ignore_workflows.some((x) => typeof x !== 'string' || !x.trim())) {
      invalid('speed.ignore_workflows must be an array of non-empty strings');
    }
    out.ignore_workflows = (obj.ignore_workflows as string[]).map((s) => s.trim());
  }
  if (obj.setup_step_patterns !== undefined) {
    if (!Array.isArray(obj.setup_step_patterns) || obj.setup_step_patterns.some((x) => typeof x !== 'string' || !x.trim())) {
      invalid('speed.setup_step_patterns must be an array of non-empty strings');
    }
    for (const pat of obj.setup_step_patterns as string[]) {
      if (pat.length > 128) invalid('speed.setup_step_patterns entries must be <= 128 chars');
      if (!isSafeLinearRegex(pat)) {
        invalid(`speed.setup_step_patterns rejects potentially backtracking regex (nested/excessive/unbounded quantifiers, lookarounds, or backreferences): ${pat}`);
      }
      try { new RegExp(pat, 'i'); } catch { invalid(`speed.setup_step_patterns contains invalid regex: ${pat}`); }
    }
    out.setup_step_patterns = (obj.setup_step_patterns as string[]).map((s) => s.trim());
  }
  if (obj.shard_groups !== undefined) {
    if (!obj.shard_groups || typeof obj.shard_groups !== 'object' || Array.isArray(obj.shard_groups)) {
      invalid('speed.shard_groups must be an object mapping group names to string arrays');
    }
    const groups: Record<string, string[]> = {};
    for (const [gName, gMembers] of Object.entries(obj.shard_groups as Record<string, unknown>)) {
      if (!gName.trim()) invalid('speed.shard_groups keys must be non-empty');
      if (!Array.isArray(gMembers) || gMembers.length === 0 || gMembers.some((m) => typeof m !== 'string' || !m.trim())) {
        invalid(`speed.shard_groups["${gName}"] must be a non-empty array of strings`);
      }
      groups[gName.trim()] = (gMembers as string[]).map((m) => m.trim());
    }
    out.shard_groups = groups;
  }
  return out;
}

function validateBillingAlert(raw: unknown): BillingAlertAttestation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    invalid('billing_alert must be an object');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_ALERT_KEYS.has(k)) invalid(`unknown billing_alert key: ${k}`);
  }
  const out: BillingAlertAttestation = {};
  if (obj.provider !== undefined) {
    if (typeof obj.provider !== 'string' || !obj.provider.trim()) invalid('billing_alert.provider must be a string');
    out.provider = obj.provider.trim();
  }
  if (obj.threshold_usd !== undefined) {
    if (typeof obj.threshold_usd !== 'number' || !Number.isFinite(obj.threshold_usd) || obj.threshold_usd < 0) {
      invalid('billing_alert.threshold_usd must be a non-negative number');
    }
    out.threshold_usd = obj.threshold_usd;
  }
  if (obj.verified_at !== undefined) {
    out.verified_at = assertIsoDate(obj.verified_at, 'billing_alert.verified_at');
  }
  if (obj.owner !== undefined) {
    if (typeof obj.owner !== 'string' || !obj.owner.trim()) invalid('billing_alert.owner must be a string');
    out.owner = obj.owner.trim();
  }
  return out;
}

function validateWaivers(raw: unknown): WaiverEntry[] {
  if (!Array.isArray(raw)) invalid('waivers must be an array');
  const out: WaiverEntry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(`waivers[${i}] must be an object`);
    }
    const w = item as Record<string, unknown>;
    for (const k of Object.keys(w)) {
      if (!ALLOWED_WAIVER_KEYS.has(k)) invalid(`unknown waivers[${i}] key: ${k}`);
    }
    if (typeof w.fingerprint !== 'string' || !w.fingerprint.trim()) {
      invalid(`waivers[${i}].fingerprint must be a non-empty string`);
    }
    if (typeof w.reason !== 'string' || !w.reason.trim()) {
      invalid(`waivers[${i}].reason must be a non-empty string`);
    }
    let check: CheckId | undefined;
    if (w.check !== undefined) {
      if (typeof w.check !== 'string' || !VALID_CHECK_IDS.has(w.check)) {
        invalid(`waivers[${i}].check is not a supported check id`);
      }
      check = w.check as CheckId;
    }
    const expires = w.expires !== undefined ? assertIsoDate(w.expires, `waivers[${i}].expires`) : undefined;
    const approved_by = w.approved_by !== undefined
      ? (typeof w.approved_by === 'string' && w.approved_by.trim() ? w.approved_by.trim() : invalid(`waivers[${i}].approved_by must be a string`))
      : undefined;
    out.push({ fingerprint: w.fingerprint.trim(), check, reason: w.reason.trim(), expires, approved_by });
  }
  return out;
}

/** Validate a raw parsed JSON value as a schema_version 1 ci-audit config. */
export function parseCiAuditConfigJson(rawText: string, sourceLabel: string): CiAuditConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    invalid(`${sourceLabel} is not valid JSON (${(err as Error).message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    invalid(`${sourceLabel} root must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(k)) invalid(`unknown config key: ${k}`);
  }
  if (obj.schema_version !== CI_AUDIT_SCHEMA_VERSION) {
    invalid(`schema_version must be ${CI_AUDIT_SCHEMA_VERSION}`);
  }
  const config: CiAuditConfig = { schema_version: 1 };
  if (obj.repo_visibility !== undefined) {
    if (obj.repo_visibility !== 'public' && obj.repo_visibility !== 'private' && obj.repo_visibility !== 'unknown') {
      invalid('repo_visibility must be public, private, or unknown');
    }
    config.repo_visibility = obj.repo_visibility;
  }
  if (obj.rates !== undefined) {
    if (!obj.rates || typeof obj.rates !== 'object' || Array.isArray(obj.rates)) {
      invalid('rates must be a map of runner label to USD/min');
    }
    const rates: Record<string, number> = {};
    for (const [k, v] of Object.entries(obj.rates as Record<string, unknown>)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
        invalid(`rates["${k}"] must be a non-negative number`);
      }
      rates[k] = v;
    }
    config.rates = rates;
  }
  if (obj.reuse_jobs !== undefined) {
    if (!Array.isArray(obj.reuse_jobs) || obj.reuse_jobs.some((j) => typeof j !== 'string' || !j.trim())) {
      invalid('reuse_jobs must be an array of non-empty strings');
    }
    config.reuse_jobs = (obj.reuse_jobs as string[]).map((s) => s.trim());
  }
  if (obj.thresholds !== undefined) config.thresholds = validateThresholds(obj.thresholds);
  if (obj.speed !== undefined) config.speed = validateSpeedConfig(obj.speed);
  if (obj.billing_alert !== undefined) config.billing_alert = validateBillingAlert(obj.billing_alert);
  if (obj.waivers !== undefined) config.waivers = validateWaivers(obj.waivers);
  return config;
}

export function resolveThresholds(config: CiAuditConfig | null): ResolvedThresholds {
  return { ...DEFAULT_THRESHOLDS, ...(config?.thresholds ?? {}) };
}

export function loadWorktreeConfig(
  repoRoot: string,
  explicitPath?: string,
): { config: CiAuditConfig | null; source: 'none' | 'worktree' | 'explicit' } {
  try {
    const safeRoot = explicitPath ? null : assertSafeReportRoot(repoRoot);
    const target = explicitPath ? path.resolve(explicitPath) : path.join(safeRoot!, DEFAULT_CONFIG_REL_PATH);
    if (!explicitPath && !fs.existsSync(target)) {
      return { config: null, source: 'none' };
    }
    const safePath = explicitPath
      ? assertNoUserSymlinks(target)
      : assertOwnedPath(safeRoot!, target);
    if (!fs.existsSync(safePath)) {
      throw new CiAuditError('CI_AUDIT_CONFIG_INVALID', 2, `Config file not found: ${explicitPath}`);
    }
    const read = readRegularFileBounded(safePath, MAX_CONFIG_BYTES);
    if (read.oversize) {
      throw new CiAuditError('CI_AUDIT_CONFIG_INVALID', 2, `Config file exceeds ${MAX_CONFIG_BYTES} byte limit`);
    }
    const raw = read.data.toString('utf8');
    return {
      config: parseCiAuditConfigJson(raw, explicitPath ?? DEFAULT_CONFIG_REL_PATH),
      source: explicitPath ? 'explicit' : 'worktree',
    };
  } catch (err) {
    if (err instanceof CiAuditError) throw err;
    if (err instanceof SafeReportRootError) {
      throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, err.message);
    }
    throw new CiAuditError('CI_AUDIT_CONFIG_INVALID', 2, (err as Error).message);
  }
}

export const OFFLINE_GIT_FLAGS = ['--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false'] as const;

export function offlineGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** Load .gstack/ci-audit.json exclusively from <baseRef> so PRs cannot self-waive or loosen thresholds. Fails closed on oversize/corrupt/unreadable base config and never triggers lazy network fetches. */
export function loadBaseRefConfig(
  repoRoot: string,
  baseRef: string,
): { config: CiAuditConfig | null; source: 'none' | 'base_ref' } {
  const absRoot = path.resolve(repoRoot);
  const env = offlineGitEnv();
  const lsRes = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'ls-tree', '-l', baseRef, '--', DEFAULT_CONFIG_REL_PATH],
    { encoding: 'utf8', env, timeout: 15_000, maxBuffer: 64 * 1024 },
  );
  if (lsRes.status !== 0 || lsRes.error) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `Could not inspect ${DEFAULT_CONFIG_REL_PATH} at base ref "${baseRef}"`,
      lsRes.stderr?.trim() || lsRes.error?.message,
    );
  }
  const entryLine = lsRes.stdout.trim();
  if (!entryLine) {
    return { config: null, source: 'none' };
  }
  const meta = entryLine.split('\t')[0]?.trim().split(/\s+/) ?? [];
  const mode = meta[0];
  const objType = meta[1];
  const oid = meta[2];
  const sizeRaw = meta[3] ?? '';
  const sizeBytes = Number.parseInt(sizeRaw, 10);
  if (objType !== 'blob' || mode === '120000' || !oid) {
    throw new CiAuditError(
      'CI_AUDIT_CONFIG_INVALID',
      2,
      `Base ${DEFAULT_CONFIG_REL_PATH} at ${baseRef} must be a regular file (found mode ${mode ?? 'unknown'})`,
    );
  }
  if (!Number.isFinite(sizeBytes)) {
    throw new CiAuditError(
      'CI_AUDIT_BASE_REF_MISSING',
      2,
      `Base ${DEFAULT_CONFIG_REL_PATH} at ${baseRef} is unavailable locally (partial clone blob status: ${sizeRaw || 'unknown'})`,
    );
  }
  if (sizeBytes > MAX_CONFIG_BYTES) {
    throw new CiAuditError(
      'CI_AUDIT_CONFIG_INVALID',
      2,
      `Base ${DEFAULT_CONFIG_REL_PATH} at ${baseRef} exceeds ${MAX_CONFIG_BYTES} byte limit`,
    );
  }
  const res = spawnSync(
    'git',
    [...OFFLINE_GIT_FLAGS, '-C', absRoot, 'cat-file', 'blob', oid],
    { encoding: 'utf8', env, timeout: 15_000, maxBuffer: MAX_CONFIG_BYTES + 4096 },
  );
  if (res.status !== 0 || res.error) {
    throw new CiAuditError(
      'CI_AUDIT_CONFIG_INVALID',
      2,
      `Failed to read ${DEFAULT_CONFIG_REL_PATH} at base ref "${baseRef}"`,
      res.stderr?.trim() || res.error?.message,
    );
  }
  return {
    config: parseCiAuditConfigJson(res.stdout, `${baseRef}:${DEFAULT_CONFIG_REL_PATH}`),
    source: 'base_ref',
  };
}

/**
 * Apply config waivers to open findings. Expired waivers ALWAYS restore
 * the finding's original severity and emit a separate expiry note.
 */
export function applyWaivers(
  findings: Finding[],
  config: CiAuditConfig | null,
  todayIsoDate: string,
  noWaivers = false,
): { active: Finding[]; waived: Finding[]; expired: ExpiredWaiverNote[] } {
  if (noWaivers || !config?.waivers?.length) {
    return { active: findings, waived: [], expired: [] };
  }
  const remainingByFp = new Map<string, WaiverEntry[]>();
  for (const w of config.waivers) {
    const list = remainingByFp.get(w.fingerprint) ?? [];
    list.push(w);
    remainingByFp.set(w.fingerprint, list);
  }

  const active: Finding[] = [];
  const waived: Finding[] = [];
  const expired: ExpiredWaiverNote[] = [];

  for (const finding of findings) {
    let pool = remainingByFp.get(finding.fingerprint);
    let matchIdx = pool ? pool.findIndex((w) => !w.check || w.check === finding.id) : -1;
    // Backward-compatible fallback strictly for fingerprints newly repo-scoped in multi-repo fleet mode
    // (static-suite checks + CI-13/CI-14). Keep exact matching for runtime checks (CI-02/03a/03b/07 and runtime CI-04/05/06)
    // that always carried owner/repo so an unscoped waiver never silently silences findings across fleet repos.
    if (matchIdx < 0) {
      const mScoped = finding.fingerprint.match(/^(CI-[0-9]+[a-z]?):[^/:]+\/[^/:]+:(.+)$/);
      if (mScoped) {
        const checkId = mScoped[1]!;
        const rest = mScoped[2]!;
        const newlyScopedStaticOrSpeed =
          checkId === 'CI-01' || checkId === 'CI-03c' || checkId === 'CI-08'
          || checkId === 'CI-09' || checkId === 'CI-09a' || checkId === 'CI-09b' || checkId === 'CI-09c'
          || checkId === 'CI-10' || checkId === 'CI-11' || checkId === 'CI-12'
          || checkId === 'CI-13' || checkId === 'CI-14'
          || ((checkId === 'CI-04' || checkId === 'CI-05') && rest.includes(':jobs.'))
          || (checkId === 'CI-06' && (rest.endsWith(':workflow') || rest.endsWith(':workflow:push')));
        if (newlyScopedStaticOrSpeed) {
          const unscoped = `${checkId}:${rest}`;
          const fallbackPool = remainingByFp.get(unscoped);
          const fbIdx = fallbackPool ? fallbackPool.findIndex((w) => !w.check || w.check === finding.id) : -1;
          if (fbIdx >= 0) {
            pool = fallbackPool;
            matchIdx = fbIdx;
          }
        }
      }
    }
    if (matchIdx < 0) {
      active.push(finding);
      continue;
    }
    const match = pool!.splice(matchIdx, 1)[0]!;
    const isExpired = Boolean(match.expires && match.expires < todayIsoDate);
    if (isExpired) {
      const originalSeverity = finding.original_severity ?? finding.severity;
      active.push({
        ...finding,
        severity: originalSeverity,
        original_severity: originalSeverity,
        status: 'expired_waiver',
        waiver: {
          reason: match.reason,
          expires: match.expires,
          expired: true,
          approved_by: match.approved_by,
        },
      });
      expired.push({
        fingerprint: finding.fingerprint,
        expires: match.expires!,
        reason: match.reason,
        original_severity: originalSeverity,
      });
    } else {
      waived.push({
        ...finding,
        original_severity: finding.severity,
        status: 'waived',
        waiver: {
          reason: match.reason,
          expires: match.expires,
          expired: false,
          approved_by: match.approved_by,
        },
      });
    }
  }

  return { active, waived, expired };
}

export function initConfigFile(repoRoot: string, opts: { force?: boolean } = {}): string {
  const safeRoot = (() => {
    try {
      return assertSafeReportRoot(repoRoot);
    } catch (err) {
      throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
    }
  })();
  const dir = path.join(safeRoot, '.gstack');
  const dest = path.join(dir, 'ci-audit.json');
  try {
    if (fs.existsSync(dir)) assertOwnedPath(safeRoot, dir);
    else fs.mkdirSync(dir, { recursive: true });
    assertOwnedPath(safeRoot, dest);
  } catch (err) {
    throw new CiAuditError('CI_AUDIT_UNSAFE_OUTPUT_PATH', 2, (err as Error).message);
  }
  if (fs.existsSync(dest) && !opts.force) {
    throw new CiAuditError(
      'CI_AUDIT_CONFIG_INVALID',
      2,
      `.gstack/ci-audit.json already exists (pass --force to overwrite)`,
    );
  }
  // Keep starter init-config forward-compatible with CI templates pinned to older GSTACK_REF tags.
  const starter: CiAuditConfig = {
    schema_version: 1,
    repo_visibility: 'unknown',
    reuse_jobs: ['reuse'],
    thresholds: { ...STARTER_DEFAULT_THRESHOLDS },
    billing_alert: {
      provider: 'github-actions',
      threshold_usd: 500,
    },
    waivers: [],
  };
  try {
    atomicWriteSync(dest, JSON.stringify(starter, null, 2) + '\n', { noReplace: !opts.force });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new CiAuditError(
        'CI_AUDIT_CONFIG_INVALID',
        2,
        '.gstack/ci-audit.json already exists (pass --force to overwrite)',
      );
    }
    throw err;
  }
  return dest;
}
