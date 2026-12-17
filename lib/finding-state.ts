/**
 * finding-state — pure leaf allowlist classifier for safe non-blocking review
 * notes (`minor`, `low`, `p3`, `info`, `informational`, `nit`, `advisory`,
 * `non_blocking`, `non-blocking`).
 *
 * Fail-closed invariants:
 * - Unknown, blank, or non-string severities never classify as safe notes.
 * - `CRITICAL` and `P0` (in `severity` or `severity_tier`) never classify as
 *   safe notes or below-floor severities, even with `blocking: false`.
 * - Explicit `blocking: true`, malformed non-boolean `blocking`, any gate tag
 *   (`gate` / `gate_id`), `stated.blocks` escalation, `reopened`,
 *   `is_regression`, `urgent`, `outside_plan`, or a non-safe `severity_tier`
 *   always fail closed.
 */

export type MappedSeverity = 'critical' | 'high' | 'medium' | 'low' | 'advisory';
export type ShadowSeverityBucket = 'critical' | 'high' | 'medium' | 'low' | 'cosmetic' | 'unknown';

const ADVISORY_NOTE_SEVERITIES: ReadonlySet<string> = new Set([
  'minor',
  'info',
  'informational',
  'nit',
  'advisory',
  'non_blocking',
  'non-blocking',
]);

const SAFE_NON_BLOCKING_SEVERITIES: ReadonlySet<string> = new Set([
  ...ADVISORY_NOTE_SEVERITIES,
  'low',
  'p3',
]);

const BELOW_FLOOR_SEVERITIES: ReadonlySet<string> = new Set([
  ...SAFE_NON_BLOCKING_SEVERITIES,
  'high',
  'medium',
  'p2',
  'investigate',
]);

const NON_BLOCKING_ALLOWED_SEVERITIES: ReadonlySet<string> = new Set([
  ...BELOW_FLOOR_SEVERITIES,
  'p1',
  'fixable',
]);

const SEVERITY_RANK: Record<MappedSeverity, number> = {
  advisory: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const SAFE_NOTE_ACTIONS: ReadonlySet<string> = new Set(['noted', 'skipped']);
const OPEN_STATE_TOKENS: ReadonlySet<string> = new Set(['open', 'reopened', 'new_regression']);

export const isFlagSet = (v: unknown): boolean => v !== undefined && v !== null && v !== false;

/** Unwrap at most one balanced outer bracket pair, preserving original case. */
export function unwrapSeverityToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
  return unwrapped.length > 0 ? unwrapped : null;
}

function normalizeSeverityToken(raw: unknown): string | null {
  const token = unwrapSeverityToken(raw);
  return token ? token.toLowerCase() : null;
}

/** Fail-closed rank-4 check: strips unbalanced/nested brackets and inner whitespace around CRITICAL or P0. */
export function isRank4Severity(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const norm = raw.replace(/^[\s\[]+|[\s\]]+$/g, '').toLowerCase();
  return norm === 'critical' || norm === 'p0';
}

export function isFindingRank4(f: Record<string, unknown>): boolean {
  return isRank4Severity(f.severity) || isRank4Severity(f.severity_tier);
}

export function hasGateTag(f: Record<string, unknown>): boolean {
  return (
    (f.gate !== undefined && f.gate !== null && f.gate !== '' && f.gate !== false) ||
    (f.gate_id !== undefined && f.gate_id !== null && f.gate_id !== '' && f.gate_id !== false)
  );
}

function hasMalformedBlocking(f: Record<string, unknown>): boolean {
  return f.blocking !== undefined && f.blocking !== null && typeof f.blocking !== 'boolean';
}

function hasStatedBlocking(f: Record<string, unknown>): boolean {
  const stated = f.stated;
  if (stated === undefined || stated === null) return false;
  if (typeof stated !== 'object' || Array.isArray(stated)) return true;
  const blocks = (stated as Record<string, unknown>).blocks;
  if (blocks === undefined || blocks === null || blocks === false) return false;
  if (blocks === true) return true;
  if (typeof blocks === 'string') {
    const norm = blocks.trim().toLowerCase();
    return norm !== '' && norm !== 'no' && norm !== 'false';
  }
  return true;
}

export function hasReopenedOrRegression(f: Record<string, unknown>): boolean {
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  return (
    isFlagSet(f.reopened) ||
    isFlagSet(f.is_regression) ||
    act === 'reopened' ||
    st === 'reopened' ||
    st === 'new_regression'
  );
}

export function hasOpenStateField(f: Record<string, unknown>): boolean {
  const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  return OPEN_STATE_TOKENS.has(st) || OPEN_STATE_TOKENS.has(disp);
}

export function hasNonRank4Escalation(f: Record<string, unknown>): boolean {
  return (
    f.blocking === true ||
    hasMalformedBlocking(f) ||
    hasGateTag(f) ||
    hasStatedBlocking(f) ||
    hasReopenedOrRegression(f) ||
    isFlagSet(f.urgent) ||
    isFlagSet(f.outside_plan)
  );
}

export function hasBlockingEscalation(f: Record<string, unknown>): boolean {
  return isFindingRank4(f) || hasNonRank4Escalation(f);
}

export function isKnownBelowFloorSeverity(raw: unknown): boolean {
  const token = normalizeSeverityToken(raw);
  return token !== null && BELOW_FLOOR_SEVERITIES.has(token);
}

export function isNonBlockingAllowedSeverity(raw: unknown): boolean {
  if (raw === undefined) return true;
  const token = normalizeSeverityToken(raw);
  return token !== null && NON_BLOCKING_ALLOWED_SEVERITIES.has(token);
}

function mapLowerSeverity(s: string): MappedSeverity | null {
  if (s === 'critical' || s === 'p0') return 'critical';
  if (s === 'high' || s === 'p1') return 'high';
  if (s === 'medium' || s === 'p2') return 'medium';
  if (s === 'low' || s === 'p3') return 'low';
  if (ADVISORY_NOTE_SEVERITIES.has(s)) return 'advisory';
  return null;
}

export function mapFindingSeverity(raw: unknown, tierOverride?: unknown): MappedSeverity | null {
  const hasRaw = raw !== undefined && raw !== null;
  let rawMapped: MappedSeverity | null = null;
  let isLegacyUpperCritical = false;
  if (hasRaw) {
    const unwrapped = unwrapSeverityToken(raw);
    if (!unwrapped) return null;
    isLegacyUpperCritical = unwrapped === 'CRITICAL';
    rawMapped = isLegacyUpperCritical ? 'high' : mapLowerSeverity(unwrapped.toLowerCase());
    if (!rawMapped) return null;
  }
  if (tierOverride !== undefined && tierOverride !== null) {
    if (typeof tierOverride !== 'string') return null;
    const tier = normalizeSeverityToken(tierOverride);
    const tierMapped = tier ? mapLowerSeverity(tier) : null;
    if (!tierMapped) return null;
    if (!hasRaw || isLegacyUpperCritical) return tierMapped;
    return SEVERITY_RANK[tierMapped] >= SEVERITY_RANK[rawMapped!] ? tierMapped : rawMapped;
  }
  return rawMapped;
}

export function shadowSeverityBucket(f: Record<string, unknown>): ShadowSeverityBucket {
  if (isFindingRank4(f)) return 'critical';
  const mapped = mapFindingSeverity(f.severity, f.severity_tier);
  if (mapped === 'advisory') return 'cosmetic';
  return mapped ?? 'unknown';
}

export function isSafeNonBlockingNote(f: unknown): boolean {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  const row = f as Record<string, unknown>;
  if (hasBlockingEscalation(row)) return false;
  const sev = normalizeSeverityToken(row.severity);
  if (!sev || !SAFE_NON_BLOCKING_SEVERITIES.has(sev)) return false;
  if (row.severity_tier !== undefined && row.severity_tier !== null) {
    const tier = normalizeSeverityToken(row.severity_tier);
    if (!tier || !SAFE_NON_BLOCKING_SEVERITIES.has(tier)) return false;
  }
  if (row.disposition !== undefined || row.status !== undefined) return false;
  return typeof row.action === 'string' && SAFE_NOTE_ACTIONS.has(row.action);
}
