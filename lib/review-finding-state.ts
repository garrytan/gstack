/** Single canonical owner for finding state classification, visibility, and authoritative findings_file hydration. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { STRICT_GATE_CATEGORIES, isVerifiedOutsideDeferred } from './review-outside-defer';
import { isSecurityFinding, isSecurityLedgerId, isSecurityRaiser, isStrictSecurityLedgerId, isStrictSecurityRaiser } from './security-findings';
import type { FindingSeverity as Severity } from './review-convergence-types';

export const MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES = 8 * 1024 * 1024;
export const RESOLVED_FINDINGS_SYM = Symbol('gstack.resolved_findings');
export const DERIVED_FAILED_SYM = Symbol('gstack.derived_failed');
export const VOICE_BLOCKING_OPEN_SYM = Symbol('gstack.voice_blocking_open');
export const VOICE_UNLOCATED_BLOCKING_SYM = Symbol('gstack.voice_unlocated_blocking');
export type FindingsPathValidationResult = { ok: true; filePath: string; realPath: string } | { ok: false; reason: 'findings_file_invalid' | 'findings_file_escapes_roots' | 'findings_file_unreadable' | 'findings_file_symlink_or_oversize'; filePath: string };
export interface DerivedReviewStatus { status: 'clean' | 'issues_open'; unresolved: number; issues_found: number; critical_gaps: number; findings_total: number; findings_open: number; findings_resolved: number; }

const DERIVED_CHECK_KEYS = ['status', 'issues_found', 'findings_open', 'unresolved', 'critical_gaps', 'findings_total'] as const;
const NUMERIC_COUNT_KEYS = ['issues_found', 'issues_open', 'findings_open', 'findings_fixed', 'unresolved', 'critical', 'critical_gaps', 'informational', 'findings_total', 'blocking_count'] as const;
const GATE_STAMP_KINDS = new Set(['unattended', 'spawned', 'headless']);
const CATASTROPHIC_CATEGORIES = new Set(['data-loss', 'dataloss', 'data-corruption', 'security', 'intrusion', 'auth', 'authn', 'authz', 'auth-bypass', 'authority', 'authority-breach', 'privacy', 'privacy-breach', 'secret', 'secrets', 'red-team', 'cross-cutting', 'credential-leak', 'token-leak', 'rce', 'injection', 'sql-injection', 'sqli', 'command-injection', 'xss', 'ssrf', 'csrf', 'idor', 'xxe', 'path-traversal', 'deserialization', 'prototype-pollution', 'privilege-escalation', 'trust-boundary', 'catastrophic', 'one-way', 'irreversible']);
const NON_SECURITY_CATEGORIES = new Set(['logic', 'correctness', 'testing', 'test-gap', 'state-matrix', 'docs', 'doc', 'style', 'naming', 'typo', 'cosmetic', 'nit', 'perf', 'performance', 'readability', 'maintainability', 'clarity']);
const REOPENED_VALUES = new Set(['reopened', 'new_regression', 'regression']);
const CLOSED_DISP = new Set(['fixed', 'auto-fixed', 'resolved', 'closed', 'verified_closed']);
const VERIFIED_DISP = new Set(['resolved', 'fixed']);
const RESOLVED_DISPOSITIONS = new Set(['accepted', 'partially_accepted', 'rejected', 'deferred', 'fixed']);
const CLOSED_STATUSES = new Set(['resolved', 'fixed', 'closed']);
export const CLOSED_DERIVED_ACTIONS = new Set(['fixed', 'auto-fixed', 'resolved', 'closed']);
export const BELOW_FLOOR_ACTIONS = new Set(['noted', 'deferred', 'skipped', 'kept']);
const NORMALIZE_DERIVED_ACTIONS = new Set(['fixed', 'auto-fixed', 'deferred', 'noted']);
const SEV_MAP: Record<string, Severity> = { critical: 'critical', p0: 'critical', high: 'high', p1: 'high', medium: 'medium', p2: 'medium', low: 'low', p3: 'low', informational: 'advisory', advisory: 'advisory', info: 'advisory', nit: 'advisory' };

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const tok = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : ''), catTok = (v: unknown): string => tok(v).replace(/[\s_]+/g, '-');
const fpCategory = (fp: unknown): string => (typeof fp === 'string' && fp.includes(':') ? catTok(fp.slice(fp.lastIndexOf(':') + 1)) : '');
const stripVoiceMeta = ({ _voice_class: _a, voice_class: _b, voice: _c, ...rest }: Record<string, unknown>) => rest;

export const isRank4Severity = (s: unknown): boolean => typeof s === 'string' && /^(?:critical|p0)$/i.test(s.trim().replace(/^\[|\]$/g, ''));
export const isCriticalFinding = (row: Record<string, unknown>): boolean => isRank4Severity(row.severity) || isRank4Severity(row.severity_tier);
export const isKnownBelowFloorSeverity = (s: unknown): boolean => typeof s === 'string' && /^(?:high|medium|p2|informational|low|p3|investigate)$/i.test(s.trim().replace(/^\[|\]$/g, ''));
export const isNonBlockingAllowedSeverity = (s: unknown): boolean => s === undefined || isKnownBelowFloorSeverity(s) || (typeof s === 'string' && /^(?:p1|fixable)$/i.test(s.trim().replace(/^\[|\]$/g, '')));
const badSev = (v: unknown): boolean => v !== undefined && !isRank4Severity(v) && !isNonBlockingAllowedSeverity(v) && mapSeverity(v) === null;
export const hasInvalidSeverity = (f: unknown): boolean => isPlainObj(f) && (badSev(f.severity) || badSev(f.severity_tier));
const hasUnratedOpenSev = (f: Record<string, unknown>): boolean => f.severity === undefined && f.severity_tier === undefined && !(f.blocking === undefined && (tok(f.action) === 'fixed' || tok(f.action) === 'auto-fixed') && [tok(f.status), tok(f.disposition)].filter(Boolean).every(t => CLOSED_DISP.has(t)));
const hasExplicitCatastrophicAttr = (f: Record<string, unknown>): boolean => { const rev = catTok(f.reversibility); return f.catastrophic === true || f.one_way === true || rev === 'one-way' || rev === 'irreversible' || CATASTROPHIC_CATEGORIES.has(catTok(f.consequence)) || CATASTROPHIC_CATEGORIES.has(catTok(f.harm)); };
export const isEnforcedGateFinding = (f: unknown): boolean => isPlainObj(f) && (f.gate === true || (typeof f.gate === 'string' && f.gate.trim().length > 0));
export const hasGateTag = (f: unknown): boolean => isPlainObj(f) && (isEnforcedGateFinding(f) || (typeof f.gate_id === 'string' && f.gate_id.trim().length > 0));
export const isGateFinding = (f: unknown): boolean => isPlainObj(f) && (hasGateTag(f) || STRICT_GATE_CATEGORIES.has(catTok(f.category)) || STRICT_GATE_CATEGORIES.has(catTok(f.kind)) || STRICT_GATE_CATEGORIES.has(fpCategory(f.fingerprint)) || ((catTok(f.category) === 'gate' || catTok(f.kind) === 'gate' || fpCategory(f.fingerprint) === 'gate') && (isCriticalFinding(f) || hasInvalidSeverity(f) || hasUnratedOpenSev(f) || f.blocking === true)));
export const isReopenedFinding = (f: unknown): boolean => isPlainObj(f) && (f.reopened === true || f.is_regression === true || REOPENED_VALUES.has(tok(f.status)) || REOPENED_VALUES.has(tok(f.action)) || REOPENED_VALUES.has(tok(f.disposition)));
export const hasExplicitNonSecurityTopic = (f: Record<string, unknown>): boolean => { const t = [catTok(f.category), fpCategory(f.fingerprint)].filter(Boolean); return t.length > 0 && t.every(x => NON_SECURITY_CATEGORIES.has(x)); };
export const isCatastrophicOrOneWayFinding = (f: unknown): boolean =>
  isPlainObj(f) && (hasExplicitCatastrophicAttr(f) || ((isRank4Severity(f.severity) || isRank4Severity(f.severity_tier) || hasInvalidSeverity(f) || hasUnratedOpenSev(f) || (f.severity !== undefined && mapSeverity(f.severity) === null) || (f.severity_tier !== undefined && mapSeverity(f.severity_tier) === null)) && (isSecurityFinding(f) || CATASTROPHIC_CATEGORIES.has(catTok(f.category)) || CATASTROPHIC_CATEGORIES.has(catTok(f.kind)) || CATASTROPHIC_CATEGORIES.has(catTok(f.specialist)) || CATASTROPHIC_CATEGORIES.has(fpCategory(f.fingerprint)) || (isStrictSecurityRaiser(f.raised_by) && !(f.advisory === true && hasExplicitNonSecurityTopic(f))) || isStrictSecurityLedgerId(f.ledger_id) || isStrictSecurityLedgerId(f.id) || ((isSecurityRaiser(f.raised_by) || isSecurityLedgerId(f.ledger_id) || isSecurityLedgerId(f.id)) && (hasInvalidSeverity(f) || hasUnratedOpenSev(f) || !hasExplicitNonSecurityTopic(f))))));
export const isProtectedBlocker = (f: unknown): boolean => isPlainObj(f) && (hasGateTag(f) || isGateFinding(f) || isReopenedFinding(f) || isCatastrophicOrOneWayFinding(f));
export const isUncertifiableBlocker = (f: unknown): boolean => isPlainObj(f) && (isReopenedFinding(f) || (isRank4Severity(f.severity_tier) && tok((f.stated as Record<string, unknown> | undefined)?.blocks) === 'no'));
export const isVerifiedInteractiveGateAcceptance = (f: unknown): boolean =>
  isPlainObj(f) && typeof f.gate === 'string' && f.gate.trim().length > 0 && f.actor === 'interactive' && tok(f.action) === 'kept' && typeof f.reason === 'string' && f.reason.trim().length > 0 && !isReopenedFinding(f);
export const isAuthorizedNonBlockingNote = (f: unknown): boolean => {
  if (!isPlainObj(f) || isProtectedBlocker(f) || isUncertifiableBlocker(f) || f.blocking === true || hasInvalidSeverity(f)) return false;
  const act = tok(f.action), st = tok(f.status), disp = tok(f.disposition);
  if (act === 'open' || st === 'open' || disp === 'open') return false;
  if ((f.blocking === false || f.advisory === true) && !isRank4Severity(f.severity_tier) && act === 'noted' && (!st || st === 'noted') && (!disp || disp === 'noted')) return true;
  return tok(f.severity) === 'informational' && !isRank4Severity(f.severity_tier) && (act === 'skipped' || act === 'noted') && f.disposition === undefined && f.status === undefined;
};
export const isVisibleNonBlockingNote = (f: unknown): boolean => isAuthorizedNonBlockingNote(f);
export const isNonBlockingBelowFloor = (f: unknown): boolean =>
  isPlainObj(f) && (isAuthorizedNonBlockingNote(f) || (!isProtectedBlocker(f) && !hasInvalidSeverity(f) && !isRank4Severity(f.severity_tier) && ((f.blocking === false && isNonBlockingAllowedSeverity(f.severity)) || (f.blocking !== true && isKnownBelowFloorSeverity(f.severity)))));
export const normalizeDerivedClosedAction = (action: unknown, disposition: unknown): string =>
  typeof action === 'string' && action !== 'open' ? action : (NORMALIZE_DERIVED_ACTIONS.has(tok(disposition)) ? tok(disposition) : 'noted');
export const isPathContainedIn = (rootDir: string, candidate: string): boolean => {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
export const canonicalOrResolved = (dir: string): string => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };

function resolveCheckoutRoot(dir: string): string {
  let cur = canonicalOrResolved(dir), prev = '';
  while (cur && cur !== prev) { if (fs.existsSync(path.join(cur, '.git'))) return cur; prev = cur; cur = path.dirname(cur); }
  return dir;
}

export function validateAuthoritativeFindingsPath(rawFindingsFile: string, stateRoot: string, cwd: string, resolveBase?: string): FindingsPathValidationResult {
  const rawFp = rawFindingsFile.trim();
  if (!rawFp) return { ok: false, reason: 'findings_file_invalid', filePath: '' };
  const isAbs = path.isAbsolute(rawFp), filePath = isAbs ? path.resolve(rawFp) : path.resolve(resolveBase || cwd, rawFp);
  const checkoutRoot = cwd ? resolveCheckoutRoot(cwd) : '';
  const rawRoots = isAbs ? [stateRoot, checkoutRoot, cwd, os.tmpdir()].filter(Boolean) : [checkoutRoot, cwd].filter(Boolean);
  const allowedRoots = [...new Set(rawRoots.flatMap(r => { try { return [r, fs.realpathSync(r)]; } catch { return [r]; } }))];
  if (!allowedRoots.length || !allowedRoots.some(r => isPathContainedIn(r, filePath))) return { ok: false, reason: 'findings_file_escapes_roots', filePath };
  let st: fs.Stats;
  try { st = fs.lstatSync(filePath); } catch { return { ok: false, reason: 'findings_file_unreadable', filePath }; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES) return { ok: false, reason: 'findings_file_symlink_or_oversize', filePath };
  try {
    const realPath = fs.realpathSync(filePath);
    return allowedRoots.some(r => { try { return isPathContainedIn(fs.realpathSync(r), realPath); } catch { return false; } })
      ? { ok: true, filePath, realPath } : { ok: false, reason: 'findings_file_escapes_roots', filePath };
  } catch { return { ok: false, reason: 'findings_file_unreadable', filePath }; }
}

export function stampGateFindings(findings: unknown, sessionKind: string | undefined): void {
  if (!Array.isArray(findings)) return;
  const actor = sessionKind && GATE_STAMP_KINDS.has(sessionKind) ? sessionKind : 'interactive';
  for (const f of findings) {
    if (!isPlainObj(f) || !isEnforcedGateFinding(f)) continue;
    f.actor = actor;
    const hasStringGate = typeof f.gate === 'string' && f.gate.trim().length > 0;
    const hasReason = typeof f.reason === 'string' && f.reason.trim().length > 0;
    const act = tok(f.action);
    if (actor !== 'interactive' || !hasStringGate || (act !== 'restored' && !(act === 'kept' && hasReason))) f.action = 'open';
    if (f.action === 'open') delete f.reason;
  }
}
export function stampDerivedGateFindings(findings: unknown, sessionKind: string | undefined): void {
  if (!Array.isArray(findings)) return;
  const raw = typeof sessionKind === 'string' ? sessionKind.trim().toLowerCase() : '', kind = GATE_STAMP_KINDS.has(raw) ? raw : 'unattended';
  for (const f of findings) if (isPlainObj(f) && (isEnforcedGateFinding(f) || hasGateTag(f))) { if (isEnforcedGateFinding(f)) f.actor = kind; f.action = 'open'; delete f.reason; }
  stampGateFindings(findings, kind);
}

export function findingId(f: Record<string, any>): string {
  for (const k of ['fingerprint', 'ledger_id', 'id'] as const) if (typeof f[k] === 'string' && f[k].trim() && f[k].trim() !== '?::') return f[k].trim();
  const loc = typeof f.path === 'string' && f.path.trim() ? f.path.trim() : (typeof f.file === 'string' && f.file.trim() ? f.file.trim() : '');
  const line = f.line !== undefined && f.line !== null ? String(f.line).trim() : '', cat = typeof f.category === 'string' ? f.category.trim() : '';
  return loc && loc !== '?' ? `${loc}:${line}:${cat}` : (line || cat ? `?:${line}:${cat}` : '');
}
export function visibleNonBlockingNotes(rec: Record<string, any>, ruled?: ReadonlySet<string>): string[] {
  if (!Array.isArray(rec.findings)) return [];
  return rec.findings.flatMap((f: any) => {
    if (!isVisibleNonBlockingNote(f)) return [];
    const fp = typeof f.fingerprint === 'string' && f.fingerprint.trim() ? f.fingerprint.trim() : findingId(f);
    return fp && ruled?.has(fp) ? [] : [`${fp || 'unfingerprinted'} (${f.severity ?? 'INFORMATIONAL'}, ${f.action ?? 'noted'})`];
  });
}
export function mapSeverity(raw: unknown, tierOverride?: unknown): Severity | null {
  const src = typeof tierOverride === 'string' && tierOverride.trim() ? [tierOverride, false] as const : (typeof raw === 'string' ? [raw, true] as const : null);
  if (!src) return null;
  const trimmed = src[0].trim().replace(/^\[|\]$/g, ''), low = trimmed.toLowerCase();
  return src[1] && trimmed === 'CRITICAL' ? 'high' : (Object.hasOwn(SEV_MAP, low) ? SEV_MAP[low]! : null);
}
export function findingBlocks(f: Record<string, any>): boolean {
  if (isProtectedBlocker(f) || f.blocking === true || hasInvalidSeverity(f)) return true;
  if (isAuthorizedNonBlockingNote(f)) return false;
  return isRank4Severity(f.severity_tier) || (isRank4Severity(f.severity) && String(f.stated?.blocks ?? '').toLowerCase() !== 'no');
}

export function resolveFindingBlockingAndSeverity(item: Record<string, unknown>): { isBlocking: boolean; severity: Severity | null } {
  const mapped = mapSeverity(item.severity, item.severity_tier);
  if (isCatastrophicOrOneWayFinding(item)) return { isBlocking: true, severity: hasInvalidSeverity(item) ? null : (mapped === 'advisory' ? 'critical' : (mapped === null ? (hasExplicitCatastrophicAttr(item) ? 'critical' : null) : mapped)) };
  if (hasInvalidSeverity(item)) return { isBlocking: true, severity: null };
  if (isAuthorizedNonBlockingNote(item)) return { isBlocking: false, severity: mapped ?? 'advisory' };
  const rawTrim = typeof item.severity === 'string' ? item.severity.trim().replace(/^\[|\]$/g, '') : '', rawLow = rawTrim.toLowerCase();
  if (rawLow === 'p0' || (rawLow === 'critical' && rawTrim !== 'CRITICAL') || mapped === 'critical') return { isBlocking: true, severity: 'critical' };
  const isRawCrit = rawLow === 'critical', isBlocking = item.blocking === true || isProtectedBlocker(item) || isRawCrit || (item.blocking !== false && mapped !== 'advisory');
  return { isBlocking, severity: isRawCrit && mapped === 'advisory' ? 'high' : (isBlocking && mapped === 'advisory' ? 'medium' : mapped) };
}

export function classifyFindingState(
  item: Record<string, unknown>,
  opts: { mode?: 'disposition' | 'convergence_verified'; outsideDiff?: (p: string) => boolean } = {},
): { isOpen: boolean; isClosed: boolean; isReopened: boolean; isReg: boolean; hasGate: boolean; isVerifiedOutsideDeferred: boolean } {
  const mode = opts.mode ?? 'convergence_verified', act = tok(item.action), st = tok(item.status), disp = tok(item.disposition);
  const isReg = item.is_regression === true || st === 'new_regression' || st === 'regression' || act === 'regression' || disp === 'regression';
  const isReopened = isReopenedFinding(item) && !isReg;
  const explicitOpen = st === 'open' || act === 'open' || disp === 'open', stClosed = st === 'verified_closed' || st === 'closed' || st === 'resolved' || st === 'fixed';
  if (hasGateTag(item)) {
    const okSet = mode === 'disposition' ? CLOSED_DISP : VERIFIED_DISP;
    const restoredInteractive = act === 'restored' && typeof item.gate === 'string' && item.gate.trim().length > 0 && item.actor === 'interactive';
    const closed = !isReopened && !isReg && !explicitOpen && (restoredInteractive || isVerifiedInteractiveGateAcceptance(item))
      && (!disp || okSet.has(disp)) && (!st || (mode === 'disposition' ? CLOSED_DISP.has(st) : stClosed));
    return { isOpen: !closed, isClosed: closed, isReopened, isReg, hasGate: true, isVerifiedOutsideDeferred: false };
  }
  const outsideDef = !isGateFinding(item) && act === 'deferred' && (!disp || disp === 'deferred') && (!st || st === 'deferred') && isVerifiedOutsideDeferred(item, opts.outsideDiff);
  const closed = !isReopened && !isReg && !explicitOpen && !(item.blocking === false && isProtectedBlocker(item)) && (
    outsideDef || (mode === 'disposition'
      ? ((p => p.length ? p.every(t => CLOSED_DISP.has(t)) : !isOpenFinding(item))([act, st, disp].filter(Boolean)))
      : (act !== 'auto-fixed' && act !== 'fixed' && Boolean(st || disp || act) && (!st || stClosed) && (!disp || VERIFIED_DISP.has(disp)) && (!act || act === 'closed' || act === 'resolved')))
  );
  return { isOpen: !closed, isClosed: closed, isReopened, isReg, hasGate: false, isVerifiedOutsideDeferred: outsideDef };
}

export function isOpenByAction(row: Record<string, unknown>): boolean {
  if (isReopenedFinding(row)) return true;
  if (hasGateTag(row)) return classifyFindingState(row, { mode: 'disposition' }).isOpen;
  if (row.blocking === false && isProtectedBlocker(row)) return true;
  if (row.action === 'fixed' || row.action === 'auto-fixed') return false;
  if (row.action === 'noted') return !isAuthorizedNonBlockingNote(row) || row.blocking !== false;
  if (row.action === 'deferred') return row.blocking !== false || isCriticalFinding(row) || isProtectedBlocker(row) || hasInvalidSeverity(row);
  return true;
}

export function isOpenFinding(row: Record<string, unknown>): boolean {
  if (row.action === 'open' || isReopenedFinding(row) || (!hasGateTag(row) && row.blocking === false && isProtectedBlocker(row))) return true;
  if (hasGateTag(row)) return isOpenByAction(row);
  if (row.blocking === false && tok(row.action) === 'noted' && isAuthorizedNonBlockingNote(row)) return false;
  if (typeof row.disposition === 'string') return isGateFinding(row) ? !CLOSED_DISP.has(tok(row.disposition)) : !RESOLVED_DISPOSITIONS.has(row.disposition);
  if (typeof row.status === 'string') return !CLOSED_STATUSES.has(row.status);
  return isOpenByAction(row);
}
export function deriveReviewStatus(rows: Record<string, unknown>[]): DerivedReviewStatus {
  const open = rows.filter(isOpenFinding);
  return { status: open.length === 0 ? 'clean' : 'issues_open', unresolved: open.length, issues_found: rows.length, critical_gaps: open.filter(isCriticalFinding).length, findings_total: rows.length, findings_open: open.length, findings_resolved: rows.length - open.length };
}

export const classifyFindingOpenState = (item: Record<string, unknown>, outsideDiff?: (p: string) => boolean) => classifyFindingState(item, { mode: 'convergence_verified', outsideDiff });
const isOpenDisp = (f: any, out?: (p: string) => boolean) => Boolean(f && typeof f === 'object' && findingBlocks(f) && classifyFindingState(f, { mode: 'disposition', outsideDiff: out }).isOpen);
export const rowHasOpenBlockingFinding = (row: Record<string, any>, out?: (p: string) => boolean): boolean => (Array.isArray(row.findings) ? row.findings : []).some(f => isOpenDisp(f, out));
export const rowHasAnonymousOpenBlocker = (row: Record<string, any>, out?: (p: string) => boolean): boolean => (Array.isArray(row.findings) ? row.findings : []).some(f => isOpenDisp(f, out) && !findingId(f));
export const rowOpenBlockers = (row: Record<string, any>, out?: (p: string) => boolean): string[] => [...new Set((Array.isArray(row.findings) ? row.findings : []).filter(f => isOpenDisp(f, out)).map(findingId).filter(Boolean))];
export function classifyReviewLogRowStatus(row: Record<string, any>, open: readonly string[], out?: (p: string) => boolean): 'clean' | 'issues_found' | 'stopped' {
  const raw = tok(row.status), rawGate = tok(row.gate);
  if (open.length > 0 || rawGate === 'fail' || rawGate === 'failed' || raw === 'issues_found' || raw === 'issues_open' || Number(row.findings_open ?? 0) > 0 || Number(row.unresolved ?? 0) > 0 || rowHasOpenBlockingFinding(row, out)) return 'issues_found';
  return row.completed === true && row.converged === true && tok(row.review_binding?.state) === 'verified' && (raw === 'clean' || raw === 'passed') ? 'clean' : 'stopped';
}

function matchDerivedFindings(row: Record<string, unknown>, findings: Array<Record<string, unknown>>, requireAll = false): { matched: Array<Record<string, unknown>> | null; derived?: Record<string, unknown> } {
  const rawKind = typeof row.session_kind === 'string' ? row.session_kind.trim().toLowerCase() : undefined;
  if (rawKind !== undefined && !GATE_STAMP_KINDS.has(rawKind)) return { matched: null };
  const stamped = findings.map(r => ({ ...r }));
  stampDerivedGateFindings(stamped, rawKind);
  const derived = deriveReviewStatus(stamped) as unknown as Record<string, unknown>;
  const matches = (d: Record<string, unknown>) => (row.findings_resolved === undefined || row.findings_resolved === null || row.findings_resolved === d.findings_resolved) && DERIVED_CHECK_KEYS.every(k => (requireAll ? row[k] === d[k] : (row[k] === undefined || row[k] === null || row[k] === d[k])));
  if (matches(derived)) return { matched: stamped, derived };
  const legacyOpen = stamped.filter(r => isOpenFinding(r) || (isCriticalFinding(r) && isAuthorizedNonBlockingNote(r)));
  const legacy: Record<string, unknown> = { status: legacyOpen.length === 0 ? 'clean' : 'issues_open', unresolved: legacyOpen.length, issues_found: stamped.length, critical_gaps: legacyOpen.filter(isCriticalFinding).length, findings_total: stamped.length, findings_open: legacyOpen.length, findings_resolved: stamped.length - legacyOpen.length };
  return { matched: matches(legacy) ? stamped : null, derived };
}

export function hydrateRowFindings(
  row: Record<string, unknown>,
  ctx: { stateRoot: string; cwd: string; requireAllDerivedKeys?: boolean; allowHydratedFrom?: boolean; requireSha256?: boolean; verifySha256?: boolean },
): { ok: true; findings: Array<Record<string, unknown>>; derived: Record<string, unknown> } | { ok: false; reason: string; detail: string } {
  if (typeof row.findings_file !== 'string' || !row.findings_file.trim()) return { ok: false, reason: 'findings_file_invalid', detail: 'findings_file is empty or invalid' };
  if (row.status_source !== 'derived') return { ok: false, reason: 'findings_file_not_derived', detail: 'findings_file requires status_source=derived' };
  const hydratedFrom = ctx.allowHydratedFrom === true && typeof row.findings_from === 'string' && row.findings_from === row.findings_file;
  if (Array.isArray(row.findings) && row.findings.length > 0 && !hydratedFrom) return { ok: false, reason: 'hybrid_derived_findings_row', detail: 'row carries both inline findings and findings_file' };
  const rawFp = row.findings_file.trim(), stateRoot = typeof ctx.stateRoot === 'string' ? ctx.stateRoot.trim() : '', cwd = typeof ctx.cwd === 'string' ? ctx.cwd.trim() : '';
  if (!stateRoot || !cwd) return { ok: false, reason: 'findings_file_escapes_roots', detail: `its findings file ${rawFp} failed containment (missing stateRoot or cwd)` };
  const checked = validateAuthoritativeFindingsPath(rawFp, stateRoot, cwd);
  if (!checked.ok) return { ok: false, reason: checked.reason, detail: `its findings file ${rawFp} failed containment (${checked.reason})` };
  let rawBuf: Buffer;
  try { rawBuf = fs.readFileSync(checked.realPath); } catch (e: any) { return { ok: false, reason: 'findings_file_unreadable', detail: `its findings file ${rawFp} is unreadable (${e?.code ?? e?.message})` }; }
  const badDigest = ctx.verifySha256 !== false && (row.findings_sha256 !== undefined || ctx.requireSha256 === true)
    ? (typeof row.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(row.findings_sha256.trim())
      ? { ok: false as const, reason: 'findings_file_digest_invalid', detail: `its findings file ${rawFp} has invalid findings_sha256` }
      : createHash('sha256').update(rawBuf).digest('hex') !== row.findings_sha256.trim().toLowerCase()
        ? { ok: false as const, reason: 'findings_file_digest_mismatch', detail: `its findings file ${rawFp} digest no longer matches findings_sha256` } : null)
    : null;
  if (ctx.requireAllDerivedKeys !== true && badDigest) return badDigest;
  const rows: Array<Record<string, unknown>> = [];
  for (const line of rawBuf.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return { ok: false, reason: 'findings_file_malformed', detail: `its findings file ${rawFp} no longer holds what the row recorded (malformed)` }; }
    if (!isPlainObj(parsed)) return { ok: false, reason: 'findings_file_malformed', detail: `its findings file ${rawFp} no longer holds what the row recorded (malformed)` };
    rows.push(parsed);
  }
  const { matched, derived } = matchDerivedFindings(row, rows, ctx.requireAllDerivedKeys === true);
  if (!matched || !derived) return { ok: false, reason: 'findings_file_derived_mismatch', detail: `its findings file ${rawFp} no longer holds what the row recorded (${derived?.findings_open ?? '?'} open of ${derived?.findings_total ?? '?'} now, ${row.findings_open} of ${row.findings_total} logged)` };
  if (badDigest) return badDigest;
  return { ok: true, findings: matched, derived };
}

function validateClaimedInlineFindings(row: Record<string, unknown>, list: Array<Record<string, unknown>>): boolean {
  let recT = 0, openT = 0, openB = 0, allC = 0, openC = 0;
  for (const item of list) {
    const isOpen = classifyFindingState(item, { mode: 'convergence_verified' }).isOpen;
    if (isOpen || ['disposition', 'action', 'status'].some(k => typeof item[k] === 'string' && (item[k] as string).trim())) recT += 1;
    const { isBlocking, severity } = resolveFindingBlockingAndSeverity(item);
    const rawTrim = typeof item.severity === 'string' ? item.severity.trim().replace(/^\[|\]$/g, '') : '';
    const isCrit = severity === 'critical' || rawTrim === 'CRITICAL' || rawTrim.toLowerCase() === 'p0';
    if (isCrit) allC += 1;
    if (isOpen) { openT += 1; if (isBlocking) { openB += 1; if (isCrit) openC += 1; } }
  }
  if ([[row.findings_total, list.length], [row.issues_found, recT], [row.findings_open, openT], [row.unresolved, openT], [row.blocking_count, openB], [row.critical, allC], [row.critical_gaps, openC]].some(([v, max]) => typeof v === 'number' && v > (max as number))) return false;
  return ['clean', 'passed'].includes(tok(row.status)) || recT > 0;
}

export function resolveAuthoritativeRowFindings(row: Record<string, unknown>, stateRoot: string, cwd: string): { ok: true; findings: Array<Record<string, unknown>> } | { ok: false; reason: string } {
  if (typeof row.status !== 'string' || !row.status.trim() || NUMERIC_COUNT_KEYS.some(k => row[k] !== undefined && (typeof row[k] !== 'number' || !Number.isFinite(row[k]) || (row[k] as number) < 0))) return { ok: false, reason: 'review_row_invalid_status_or_counts' };
  if (row.findings_file !== undefined && row.findings_file !== null) {
    const h = hydrateRowFindings(row, { stateRoot, cwd });
    return h.ok ? { ok: true, findings: h.findings.map(stripVoiceMeta) } : { ok: false, reason: h.reason };
  }
  if (row.findings_sha256 !== undefined && row.findings_sha256 !== null) return { ok: false, reason: 'orphan_findings_sha256' };
  if (typeof row.findings === 'number' && Number.isInteger(row.findings) && row.findings >= 0 && row.findings <= 200 && row.status_source !== 'derived' && (row.via === null || row.via === undefined || row.via === 'ship')) {
    const stLow = tok(row.status), gateLow = tok(row.gate), critClaim = Math.max(Number(row.critical ?? 0), Number(row.critical_gaps ?? 0));
    const claimedMinOpen = Math.max(critClaim, Number(row.findings_open ?? 0), Number(row.issues_open ?? 0), Number(row.unresolved ?? 0), Number(row.blocking_count ?? 0));
    const openCount = row.findings - (typeof row.findings_fixed === 'number' && Number.isInteger(row.findings_fixed) && row.findings_fixed >= 0 ? Math.min(row.findings_fixed, row.findings) : 0);
    if (claimedMinOpen === 0 && Number(row.issues_found ?? 0) === 0 && Number(row.findings_total ?? 0) === 0 && (stLow === 'clean' || stLow === 'passed' || (stLow === 'completed' && (gateLow === 'passed' || row.converged === true)))) return { ok: true, findings: [] };
    if (row.via !== 'ship' && (row.skill === undefined || row.skill === 'review') && openCount > 0 && openCount >= claimedMinOpen && critClaim <= openCount) return { ok: true, findings: Array.from({ length: openCount }, (_, i) => ({ finding_id: `legacy-preupgrade-${i + 1}`, root_cause_id: `legacy-preupgrade-finding-${i + 1}`, path: 'legacy-preupgrade', severity: i < critClaim ? 'critical' : 'high', blocking: true, status: 'open', action: 'open', _legacy_scalar: true, summary: `legacy pre-upgrade blocking finding #${i + 1}` })) };
  } else if (row.findings !== undefined) {
    if (!Array.isArray(row.findings)) return { ok: false, reason: 'review_row_findings_not_array' };
    const list: Array<Record<string, unknown>> = [];
    for (const item of row.findings) { if (!isPlainObj(item)) return { ok: false, reason: 'review_row_finding_not_object' }; list.push(stripVoiceMeta(item)); }
    if (list.length > 0) return row.status_source === 'derived' ? ((m => m ? { ok: true, findings: m } : { ok: false, reason: 'review_row_derived_mismatch' })(matchDerivedFindings(row, list).matched)) : (validateClaimedInlineFindings(row, list) ? { ok: true, findings: list } : { ok: false, reason: 'review_row_claimed_counts_mismatch' });
  }
  if (row.status_source === 'derived' && !matchDerivedFindings(row, []).matched) return { ok: false, reason: 'review_row_derived_mismatch' };
  const claimedOpen = ['issues_found', 'issues_open', 'findings_open', 'unresolved', 'critical', 'critical_gaps', 'findings_total', 'blocking_count'].some(k => Number(row[k] ?? 0) > 0) || !['clean', 'passed'].includes(tok(row.status));
  return claimedOpen ? { ok: false, reason: 'review_row_missing_findings_payload' } : { ok: true, findings: [] };
}
