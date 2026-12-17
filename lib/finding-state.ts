/**
 * finding-state: single allowlist-based classifier for finding severity,
 * lifecycle state, gate tags, non-blocking notes, and read-time disposition
 * sanitization across review-evidence, headless-artifacts, review-trailer-clearing,
 * review-convergence-approvals, review-convergence-shadow, branch-review-starts,
 * gate-dispositions, review-outside-defer, review-eligibility, and gstack-review-read.
 *
 * Pure leaf module (zero imports) to prevent dependency cycles.
 */

export type CanonicalFindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'advisory';

export const CRITICAL_SEVERITY_TOKENS: ReadonlySet<string> = new Set(['critical', 'p0']);

export const SAFE_NON_BLOCKING_SEVERITIES: ReadonlySet<string> = new Set([
  'informational', 'advisory', 'info', 'nit', 'minor', 'low', 'p3', 'non_blocking', 'non-blocking',
]);

export const KNOWN_BELOW_FLOOR_SEVERITIES: ReadonlySet<string> = new Set([
  'high', 'medium', 'p2', 'informational', 'advisory', 'info', 'nit', 'minor', 'low', 'p3',
  'non_blocking', 'non-blocking', 'investigate',
]);

export const NON_BLOCKING_ALLOWED_SEVERITIES: ReadonlySet<string> = new Set([
  ...KNOWN_BELOW_FLOOR_SEVERITIES, 'p1', 'fixable',
]);

export const KNOWN_SEVERITY_TOKENS: ReadonlySet<string> = new Set([
  ...CRITICAL_SEVERITY_TOKENS, ...NON_BLOCKING_ALLOWED_SEVERITIES,
]);

export const CLOSED_ACTIONS: ReadonlySet<string> = new Set(['fixed', 'auto-fixed']);
export const CLOSED_STATUS_TOKENS: ReadonlySet<string> = new Set(['resolved', 'fixed', 'closed', 'verified_closed']);
export const CLOSED_FINDING_TOKENS: ReadonlySet<string> = new Set(['fixed', 'auto-fixed', 'resolved', 'closed', 'verified_closed']);
export const CONVERGENCE_CLOSED_DISPOSITIONS: ReadonlySet<string> = new Set(['resolved', 'fixed']);
export const ARTIFACT_RESOLVED_DISPOSITIONS: ReadonlySet<string> = new Set([
  'accepted', 'partially_accepted', 'rejected', 'deferred', 'fixed', 'auto-fixed', 'resolved', 'closed', 'verified_closed',
]);
export const OPEN_LIFECYCLE_TOKENS: ReadonlySet<string> = new Set([
  'open', 'reopened', 'new_regression', 'unresolved', 'pending', 'in_progress',
]);
export const SAFE_NOTE_ACTIONS: ReadonlySet<string> = new Set(['noted', 'skipped']);
export const SAFE_NOTE_DISPOSITIONS: ReadonlySet<string> = new Set(['noted', 'non_blocking', 'non-blocking', 'advisory']);
export const SAFE_NOTE_STATUSES: ReadonlySet<string> = new Set(['noted', 'non_blocking', 'non-blocking', 'advisory']);
export const RULABLE_ACTIONS: ReadonlySet<string> = new Set(['open', 'skipped', 'noted', 'deferred']);
export const BELOW_FLOOR_ACTIONS: ReadonlySet<string> = new Set(['noted', 'deferred', 'skipped', 'kept']);

/** Canonical lifecycle token allowlist across action, status, and disposition fields. */
export const VALID_LIFECYCLE_TOKENS: ReadonlySet<string> = new Set([
  ...OPEN_LIFECYCLE_TOKENS,
  ...CLOSED_FINDING_TOKENS,
  ...ARTIFACT_RESOLVED_DISPOSITIONS,
  ...SAFE_NOTE_ACTIONS,
  ...SAFE_NOTE_DISPOSITIONS,
  ...SAFE_NOTE_STATUSES,
  ...BELOW_FLOOR_ACTIONS,
  'restored', 'addressed', 'waived', 'dismissed', 'irrelevant',
]);

export function isFindingRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseOptionalToken(value: unknown): { ok: boolean; value: string } {
  if (value === undefined || value === null) return { ok: true, value: '' };
  if (typeof value !== 'string') return { ok: false, value: '' };
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? { ok: true, value: trimmed } : { ok: false, value: '' };
}

export function normalizeSeverityToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/^\[|\]$/g, '').toLowerCase() : '';
}

export function hasGateField(f: Record<string, unknown>): boolean {
  return (f.gate !== undefined && f.gate !== null && f.gate !== '' && f.gate !== false)
    || (f.gate_id !== undefined && f.gate_id !== null && f.gate_id !== '' && f.gate_id !== false);
}

export function hasValidGateString(f: Record<string, unknown>): boolean {
  return typeof f.gate === 'string' && f.gate.trim().length > 0;
}

export function hasValidBlockingFlag(f: Record<string, unknown>): boolean {
  return f.blocking === undefined || f.blocking === null || typeof f.blocking === 'boolean';
}

export function isCriticalToken(value: unknown): boolean {
  return CRITICAL_SEVERITY_TOKENS.has(normalizeSeverityToken(value));
}

export function isCriticalSeverity(f: Record<string, unknown>): boolean {
  return isCriticalToken(f.severity) || isCriticalToken(f.severity_tier);
}

export function isKnownSeverityToken(value: unknown): boolean {
  return KNOWN_SEVERITY_TOKENS.has(normalizeSeverityToken(value));
}

export function hasInvalidOptionalSeverity(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return !isKnownSeverityToken(value);
}

export function isKnownBelowFloorSeverity(value: unknown): boolean {
  return KNOWN_BELOW_FLOOR_SEVERITIES.has(normalizeSeverityToken(value));
}

export function isNonBlockingAllowedSeverity(value: unknown): boolean {
  return value === undefined || NON_BLOCKING_ALLOWED_SEVERITIES.has(normalizeSeverityToken(value));
}

function mapNormalizedSeverity(token: string): CanonicalFindingSeverity | null {
  if (token === 'critical' || token === 'p0') return 'critical';
  if (token === 'high' || token === 'p1' || token === 'fixable') return 'high';
  if (token === 'medium' || token === 'p2') return 'medium';
  if (token === 'low' || token === 'p3') return 'low';
  if (
    token === 'informational' || token === 'advisory' || token === 'info' || token === 'nit'
    || token === 'minor' || token === 'non_blocking' || token === 'non-blocking' || token === 'investigate'
  ) return 'advisory';
  return null;
}

/**
 * Map a finding's severity (and optional severity_tier override) to the canonical
 * convergence severity scale. Fails closed (null) on non-string, blank, or unknown
 * severity_tier overrides. Preserves all-caps Step-9 label CRITICAL -> high.
 */
export function mapFindingSeverity(raw: unknown, tierOverride?: unknown): CanonicalFindingSeverity | null {
  if (tierOverride !== undefined && tierOverride !== null) {
    if (typeof tierOverride !== 'string' || !tierOverride.trim()) return null;
    return mapNormalizedSeverity(normalizeSeverityToken(tierOverride));
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed) return null;
  if (trimmed === 'CRITICAL') return 'high';
  return mapNormalizedSeverity(trimmed.toLowerCase());
}

export interface FindingStateSummary {
  act: string;
  disp: string;
  st: string;
  tokensValid: boolean;
  unknownAction: boolean;
  unknownDisposition: boolean;
  unknownStatus: boolean;
  unknownToken: boolean;
  blockingValid: boolean;
  hasGate: boolean;
  validGateString: boolean;
  tierInvalid: boolean;
  sevInvalid: boolean;
  isReopened: boolean;
  isRegression: boolean;
  isExplicitOpen: boolean;
}

export function inspectFindingState(f: Record<string, unknown>): FindingStateSummary {
  const actRes = parseOptionalToken(f.action);
  const dispRes = parseOptionalToken(f.disposition);
  const stRes = parseOptionalToken(f.status);
  const act = actRes.value;
  const disp = dispRes.value;
  const st = stRes.value;
  const tokensValid = actRes.ok && dispRes.ok && stRes.ok;
  const unknownAction = act !== '' && !VALID_LIFECYCLE_TOKENS.has(act);
  const unknownDisposition = disp !== '' && !VALID_LIFECYCLE_TOKENS.has(disp);
  const unknownStatus = st !== '' && !VALID_LIFECYCLE_TOKENS.has(st);
  const unknownToken = unknownAction || unknownDisposition || unknownStatus;
  const isReopened = f.reopened === true || st === 'reopened' || act === 'reopened' || disp === 'reopened';
  const isRegression = f.is_regression === true || st === 'new_regression' || act === 'new_regression' || disp === 'new_regression';
  const isExplicitOpen = isReopened || isRegression
    || OPEN_LIFECYCLE_TOKENS.has(act) || OPEN_LIFECYCLE_TOKENS.has(disp) || OPEN_LIFECYCLE_TOKENS.has(st);
  return {
    act,
    disp,
    st,
    tokensValid,
    unknownAction,
    unknownDisposition,
    unknownStatus,
    unknownToken,
    blockingValid: hasValidBlockingFlag(f),
    hasGate: hasGateField(f),
    validGateString: hasValidGateString(f),
    tierInvalid: hasInvalidOptionalSeverity(f.severity_tier),
    sevInvalid: hasInvalidOptionalSeverity(f.severity),
    isReopened,
    isRegression,
    isExplicitOpen,
  };
}

export function isExplicitlyOpenFinding(f: unknown): boolean {
  if (!isFindingRecord(f)) return false;
  return inspectFindingState(f).isExplicitOpen;
}

/**
 * Strict allowlist for a safe, non-blocking minor/low/informational/advisory note:
 * non-critical minor/low/advisory severity (and optional tier), non-blocking, non-gated,
 * non-reopened/non-regression, and explicitly accounted with a safe note action/disposition/status.
 */
export function isSafeNonBlockingNote(f: unknown): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.hasGate || s.isReopened || s.isRegression) return false;
  if (f.blocking === true) return false;
  if (typeof f.severity !== 'string' || !SAFE_NON_BLOCKING_SEVERITIES.has(normalizeSeverityToken(f.severity))) return false;
  if (f.severity_tier !== undefined && f.severity_tier !== null) {
    if (typeof f.severity_tier !== 'string' || !SAFE_NON_BLOCKING_SEVERITIES.has(normalizeSeverityToken(f.severity_tier))) return false;
  }
  if (!s.act) return false;
  if (!SAFE_NOTE_ACTIONS.has(s.act) && !(f.blocking === false && s.act === 'deferred')) return false;
  if (s.disp && !SAFE_NOTE_DISPOSITIONS.has(s.disp) && !(f.blocking === false && s.disp === 'deferred')) return false;
  if (s.st && !SAFE_NOTE_STATUSES.has(s.st)) return false;
  return true;
}

export function isCleanlyFixedFinding(f: unknown): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.hasGate || s.tierInvalid || s.sevInvalid || s.isReopened || s.isRegression) return false;
  if (!CLOSED_ACTIONS.has(s.act)) return false;
  if (s.disp && !CLOSED_FINDING_TOKENS.has(s.disp)) return false;
  if (s.st && !CLOSED_STATUS_TOKENS.has(s.st)) return false;
  return true;
}

export function isInteractiveClosedGate(f: unknown, mode: 'restored' | 'kept_or_restored'): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (!s.validGateString || f.actor !== 'interactive') return false;
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.tierInvalid || s.sevInvalid || s.isReopened || s.isRegression) return false;
  const allowedAction = mode === 'restored' ? s.act === 'restored' : (s.act === 'kept' || s.act === 'restored');
  if (!allowedAction) return false;
  const dispOk = !s.disp || CLOSED_FINDING_TOKENS.has(s.disp);
  const stOk = !s.st || CLOSED_STATUS_TOKENS.has(s.st);
  return dispOk && stOk;
}

/**
 * Pure allowlist for action-only resolution (lib/headless-artifacts.ts#isOpenByAction):
 * fixed/auto-fixed resolve non-gated valid findings; deferred/noted resolve only when
 * marked blocking:false, non-critical, non-gated, and with known severity/tier.
 */
export function isActionFindingOpen(row: Record<string, unknown>): boolean {
  const s = inspectFindingState(row);
  if (s.isReopened || s.isRegression || s.hasGate || !s.blockingValid || s.tierInvalid || s.sevInvalid || !s.tokensValid || s.unknownToken) return true;
  if (!s.act) return true;
  if (CLOSED_ACTIONS.has(s.act)) return false;
  if (s.act === 'deferred' || s.act === 'noted') {
    return row.blocking !== false || isCriticalSeverity(row);
  }
  return true;
}

/**
 * Pure allowlist for artifact/findings.jsonl openness (lib/headless-artifacts.ts#isOpenFinding):
 * validates all fail-closed invariants before evaluating disposition/status/action agreement.
 * Preserves autoplan RESOLVED dispositions on action-less rows and on non-critical noted/deferred
 * rows while rejecting contradictory action + disposition/status combinations.
 */
export function isArtifactFindingOpen(row: Record<string, unknown>): boolean {
  const s = inspectFindingState(row);
  if (s.isReopened || s.isRegression || !s.blockingValid || s.hasGate || s.tierInvalid || s.sevInvalid || !s.tokensValid || s.unknownToken) return true;
  if (s.isExplicitOpen) return true;
  if (s.st && !CLOSED_STATUS_TOKENS.has(s.st)) return true;
  if (s.disp && !ARTIFACT_RESOLVED_DISPOSITIONS.has(s.disp)) return true;
  if (s.act) {
    if (CLOSED_ACTIONS.has(s.act)) {
      return Boolean(s.disp && !CLOSED_FINDING_TOKENS.has(s.disp));
    }
    if (s.act === 'deferred' || s.act === 'noted') {
      if (isCriticalSeverity(row) || row.blocking === true) return true;
      if (s.disp || s.st) return false;
      return isActionFindingOpen(row);
    }
    return true;
  }
  if (s.disp || s.st) return false;
  return isActionFindingOpen(row);
}

/**
 * Pure allowlist for diff-review unresolved check (lib/review-evidence.ts#unresolvedFinding):
 * strictly validates gate, fixed, safe minor note, below-floor action, and derived action-less rows.
 * Rejects unfixed autoplan dispositions (accepted/partially_accepted/rejected/deferred) on
 * action-less diff findings and rejects non-closed disposition/status tokens (e.g. pending)
 * on interactive gates and non-blocking notes.
 */
export function isDiffFindingUnresolved(f: unknown, isOutsideDeferred: boolean, derived = false): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (s.isReopened || s.isRegression || !s.blockingValid || s.tierInvalid || s.sevInvalid || !s.tokensValid || s.unknownToken) return true;
  if (isOutsideDeferred) return false;
  if (s.hasGate) return !isInteractiveClosedGate(f, 'kept_or_restored');
  if (s.isExplicitOpen) return true;
  if (CLOSED_ACTIONS.has(s.act)) {
    return !((!s.disp || CLOSED_FINDING_TOKENS.has(s.disp)) && (!s.st || CLOSED_STATUS_TOKENS.has(s.st)));
  }
  if (isSafeNonBlockingNote(f)) return false;
  if (s.act === 'deferred' || s.act === 'noted') {
    if (isCriticalSeverity(f) || f.blocking === true) return true;
    const tierSafeMinor = f.severity_tier === undefined || f.severity_tier === null
      || (typeof f.severity_tier === 'string' && SAFE_NON_BLOCKING_SEVERITIES.has(normalizeSeverityToken(f.severity_tier)));
    const isMinorSev = tierSafeMinor && typeof f.severity === 'string' && SAFE_NON_BLOCKING_SEVERITIES.has(normalizeSeverityToken(f.severity));
    const dispOk = !s.disp
      || CLOSED_FINDING_TOKENS.has(s.disp)
      || SAFE_NOTE_DISPOSITIONS.has(s.disp)
      || s.disp === 'deferred'
      || (isMinorSev && s.act === 'deferred' && (s.disp === 'accepted' || s.disp === 'partially_accepted'));
    const stOk = !s.st || CLOSED_STATUS_TOKENS.has(s.st) || SAFE_NOTE_STATUSES.has(s.st);
    return !(dispOk && stOk);
  }
  if (s.act === 'skipped') {
    if (isCriticalSeverity(f) || f.blocking === true) return true;
    const dispOk = !s.disp || CLOSED_FINDING_TOKENS.has(s.disp) || SAFE_NOTE_DISPOSITIONS.has(s.disp);
    const stOk = !s.st || CLOSED_STATUS_TOKENS.has(s.st) || SAFE_NOTE_STATUSES.has(s.st);
    return !(dispOk && stOk);
  }
  if (!s.act) {
    if (!derived || (!s.disp && !s.st)) return true;
    return !((!s.disp || CLOSED_FINDING_TOKENS.has(s.disp)) && (!s.st || CLOSED_STATUS_TOKENS.has(s.st)));
  }
  return true;
}

/**
 * Whether an owner ruling can clear a non-gate finding (used by review-evidence,
 * gate-dispositions, and review-trailer-clearing). Rejects reopened, regressed,
 * malformed, or invalid-tier findings.
 */
export function isFindingRulableByOwner(f: unknown, derived = false): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (s.hasGate || typeof f.fingerprint !== 'string' || !f.fingerprint) return false;
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.tierInvalid || s.sevInvalid || s.isReopened || s.isRegression) return false;
  if (s.act) return RULABLE_ACTIONS.has(s.act) && (!s.disp || s.disp === 'open' || BELOW_FLOOR_ACTIONS.has(s.disp)) && (!s.st || s.st === 'open');
  return derived && (((s.disp === 'open' || BELOW_FLOOR_ACTIONS.has(s.disp)) && (!s.st || s.st === 'open')) || (!s.disp && s.st === 'open'));
}

/**
 * Whether an approved gate disposition can match/display on a gate finding
 * (used by review-evidence, gate-dispositions, and gstack-review-read).
 * Rejects reopened, regressed, rejected, pending, malformed, or invalid-tier gate findings.
 */
export function isFindingGateDispositionable(f: unknown, allowedApprovals?: ReadonlySet<string>): boolean {
  if (!isFindingRecord(f)) return false;
  const s = inspectFindingState(f);
  if (!s.validGateString || typeof f.fingerprint !== 'string' || !f.fingerprint) return false;
  if (typeof f.gate_id !== 'string' || !f.gate_id.trim()) return false;
  if (!s.tokensValid || s.unknownAction || s.unknownStatus || !s.blockingValid || s.tierInvalid || s.sevInvalid || s.isReopened || s.isRegression) return false;
  const actionOk = s.act === 'open' || (s.act === 'kept' && f.actor !== 'interactive');
  if (!actionOk) return false;
  const isVerifiedApprovalDisp = typeof f.disposition === 'string' && Boolean(allowedApprovals?.has(f.disposition));
  const dispOk = isVerifiedApprovalDisp || (!s.unknownDisposition && (!s.disp || s.disp === 'open' || CLOSED_FINDING_TOKENS.has(s.disp)));
  const stOk = !s.st || s.st === 'open' || CLOSED_STATUS_TOKENS.has(s.st);
  return dispOk && stOk;
}

/**
 * Claimed clean row with issues_found > 0 whose findings are fully accounted for by
 * distinct safe non-blocking minor/low notes (optionally alongside cleanly fixed findings).
 */
export function allRecordedAccountedNotes(rec: Record<string, any>): boolean {
  if (rec.status_source === 'derived' || typeof rec.findings_from === 'string') return false;
  if (rec.findings_open !== undefined && rec.findings_open !== null) return false;
  if (!Array.isArray(rec.findings) || rec.findings.length === 0) return false;
  const claimed = Number(rec.issues_found ?? 0);
  if (!Number.isSafeInteger(claimed) || claimed <= 0) return false;
  if (Number(rec.critical ?? 0) > 0) return false;
  const keys = new Set<string>();
  let hasSafeNote = false;
  for (const f of rec.findings) {
    if (!isFindingRecord(f)) return false;
    const isNote = isSafeNonBlockingNote(f);
    const isFixed = isCleanlyFixedFinding(f);
    if (!isNote && !isFixed) return false;
    if (isNote) hasSafeNote = true;
    const k = (typeof f.fingerprint === 'string' && f.fingerprint.trim())
      || (typeof f.ledger_id === 'string' && f.ledger_id.trim())
      || (typeof f.id === 'string' && f.id.trim())
      || '';
    if (!k) return false;
    keys.add(k);
  }
  return hasSafeNote && keys.size >= claimed;
}

/**
 * Convergence blocking & severity classifier (lib/review-convergence-approvals.ts):
 * strictly separates blocking severity from lifecycle state.
 * - Advisory/informational/minor/non_blocking/investigate stay non-blocking even when
 *   open/dismissed, unless blocking:true, gated, reopened/regression, or malformed.
 * - Low/p3 stay blocking by default (preserving open-low blocking and claimed blocking_count
 *   parity) and become non-blocking when blocking:false or recorded as a safe non-blocking note.
 * - Omitted severity with blocking:false stays non-blocking (base parity), while present
 *   unrecognized/malformed severity or severity_tier always fails closed.
 */
export function resolveFindingBlockingAndSeverityCore(item: Record<string, unknown>): {
  isBlocking: boolean;
  severity: CanonicalFindingSeverity | null;
} {
  const rawTrim = typeof item.severity === 'string' ? item.severity.trim().replace(/^\[|\]$/g, '') : '';
  const rawLow = rawTrim.toLowerCase();
  const isExplicitP0 = rawLow === 'p0' || (rawLow === 'critical' && rawTrim !== 'CRITICAL');
  if (isExplicitP0) return { isBlocking: true, severity: 'critical' };
  const mapped = mapFindingSeverity(item.severity, item.severity_tier);
  if (mapped === 'critical') return { isBlocking: true, severity: 'critical' };
  const isRawCrit = rawLow === 'critical';
  const s = inspectFindingState(item);
  const explicitBlocking = item.blocking === true || !s.blockingValid || s.hasGate || isRawCrit
    || s.tierInvalid || s.sevInvalid || !s.tokensValid || s.unknownToken || s.isReopened || s.isRegression;
  const isLowSafeNote = mapped === 'low' && isSafeNonBlockingNote(item);
  const isBlocking = explicitBlocking || (item.blocking !== false && mapped !== 'advisory' && !isLowSafeNote);
  const severity: CanonicalFindingSeverity | null = isRawCrit && mapped === 'advisory'
    ? 'high'
    : (isBlocking && mapped === 'advisory' ? 'medium' : mapped);
  return { isBlocking, severity };
}

/**
 * Convergence lifecycle open/closed/reopened/regression classifier
 * (lib/review-convergence-approvals.ts#classifyFindingOpenState).
 */
export function classifyFindingOpenStateCore(
  item: Record<string, unknown>,
  isOutsideDeferred: boolean,
): { isOpen: boolean; isClosed: boolean; isReopened: boolean; isReg: boolean } {
  const s = inspectFindingState(item);
  const inPassUnverifiedFix = CLOSED_ACTIONS.has(s.act);
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.tierInvalid || s.sevInvalid) {
    return { isOpen: true, isClosed: false, isReopened: s.isReopened, isReg: s.isRegression };
  }
  if (s.hasGate) {
    const ok = !s.isReopened && !s.isRegression && isInteractiveClosedGate(item, 'restored')
      && (!s.disp || CONVERGENCE_CLOSED_DISPOSITIONS.has(s.disp));
    return { isOpen: !ok, isClosed: ok, isReopened: s.isReopened, isReg: s.isRegression };
  }
  const allClosed = (Boolean(s.st) || Boolean(s.disp) || Boolean(s.act))
    && (!s.st || CLOSED_STATUS_TOKENS.has(s.st))
    && (!s.disp || CONVERGENCE_CLOSED_DISPOSITIONS.has(s.disp))
    && (!s.act || s.act === 'closed' || s.act === 'resolved');
  const isClosed = !s.isReopened && !s.isRegression && !s.isExplicitOpen && !inPassUnverifiedFix && (allClosed || isOutsideDeferred);
  return { isOpen: !isClosed, isClosed, isReopened: s.isReopened, isReg: s.isRegression };
}

/** Branch review-starts blocking check (lib/branch-review-starts.ts#findingBlocks). */
export function isBranchFindingBlocking(f: Record<string, any>): boolean {
  const s = inspectFindingState(f);
  if (f.blocking === true || s.hasGate || !s.blockingValid || s.tierInvalid || s.isReopened || s.isRegression) return true;
  if (isCriticalSeverity(f)) {
    const statedNo = String(f.stated?.blocks ?? '').toLowerCase() === 'no';
    return !(statedNo && f.blocking !== true && !isCriticalToken(f.severity_tier));
  }
  if (f.blocking === false || f.advisory === true || isSafeNonBlockingNote(f)) return false;
  return false;
}

/** Branch review-starts openness check (lib/branch-review-starts.ts#isFindingOpenLocal). */
export function isBranchFindingOpen(f: Record<string, any>, isOutsideDeferred: boolean): boolean {
  const s = inspectFindingState(f);
  if (!s.tokensValid || s.unknownToken || !s.blockingValid || s.tierInvalid || s.sevInvalid || s.isReopened || s.isRegression || s.isExplicitOpen) return true;
  if (s.hasGate) return !isInteractiveClosedGate(f, 'restored');
  if (isOutsideDeferred) return false;
  if (s.act || s.st || s.disp) {
    return !((!s.act || CLOSED_FINDING_TOKENS.has(s.act))
      && (!s.st || CLOSED_STATUS_TOKENS.has(s.st))
      && (!s.disp || CLOSED_FINDING_TOKENS.has(s.disp)));
  }
  return isArtifactFindingOpen(f);
}

/**
 * Monotonic disposition sanitizer for bin/gstack-review-read stdout (after
 * reviewFreshness/rulingGap and before showDispositioned):
 * - Always removes untrusted raw f.disposition so emitted rows only carry f.disposition
 *   when showDispositioned stamps a verified approval id.
 * - On derived rows, leaves other fields untouched so downstream disk-vs-inline verification
 *   matches the immutable findings_file on disk.
 * - On claimed rows, if stripping f.disposition would turn an unresolved finding (or an
 *   outside-deferred finding carrying a non-'deferred' disposition) into a resolved one,
 *   promotes f.action = 'open' so downstream readers still fail closed.
 */
export function sanitizeFindingDispositionForRead(f: unknown, derived = false): void {
  if (!isFindingRecord(f)) return;
  if (f.disposition === undefined) return;
  if (derived) {
    delete f.disposition;
    return;
  }
  const s = inspectFindingState(f);
  const beforeSafeNote = isSafeNonBlockingNote(f);
  const beforeUnresolved = isDiffFindingUnresolved(f, false, false);
  const beforeRulable = isFindingRulableByOwner(f, false);
  const beforeGateDisp = isFindingGateDispositionable(f);
  const hadBadOutsideDisp = f.locus === 'outside'
    && s.act === 'deferred'
    && f.disposition !== null
    && (typeof f.disposition !== 'string' || f.disposition.trim().toLowerCase() !== 'deferred');
  if (s.isReopened) f.reopened = true;
  if (s.isRegression) f.is_regression = true;
  delete f.disposition;
  if (beforeSafeNote) return;
  if (hadBadOutsideDisp || (beforeUnresolved && !isDiffFindingUnresolved(f, false, false))) {
    f.action = 'open';
  }
  if ((!beforeRulable && isFindingRulableByOwner(f, false)) || (!beforeGateDisp && isFindingGateDispositionable(f))) {
    f.status = 'unresolved';
  }
}
