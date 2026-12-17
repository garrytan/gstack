/**
 * review-clean-row-dedupe — verified-clean review-row predicates and safe,
 * conflict-checked deduplication of duplicate skill="review" rows.
 *
 * Pure/read-only helpers; never mutates review logs or synthesizes dispositions.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { deriveReviewStatus, readJsonl } from './headless-artifacts';
import { isLabOriginatedRecord } from './lab-provenance';
import { rank } from './review-ledger';

export type Row = Record<string, any>;

export const SHA = /^[0-9a-f]{40,64}$/i;
export const VALID_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);
export const CLEAN_STATUS = new Set(['clean', 'passed']);
export const CLOSED_BLOCKING_ACTIONS = new Set(['fixed', 'auto-fixed']);
export const ZERO_COUNT_KEYS = ['issues_found', 'critical', 'findings_open', 'unresolved', 'critical_gaps'] as const;
const DERIVED_COMPARE_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open', 'findings_resolved'] as const;

export const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
export const validScope = (v: unknown): v is string => typeof v === 'string' && VALID_SCOPES.has(v);
export const isZeroCount = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v === 0);

export function parseTreeSha(value: unknown): string {
  if (typeof value !== 'string') return '';
  const sha = value.trim().split(/\s+/)[0] ?? '';
  return SHA.test(sha) ? sha.toLowerCase() : '';
}

/** Finite timestamp matching lib/review-scope.ts rowTime(): review_binding.started_at if parseable, else timestamp. */
export function rowTimeMs(row: Row): number {
  for (const raw of [row?.review_binding?.started_at, row?.timestamp]) {
    const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

export function sha256Bytes(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Resolve `target` strictly inside `rootReal`, rejecting symlink components inside
 * `rootReal` (while allowing `rootReal` itself or its ancestors to traverse a symlinked
 * home/temp root). Never throws on fs errors.
 */
export function isRealInside(target: string, rootReal: string, expectFile = true): string | null {
  if (!target || !rootReal || target.includes('\0') || rootReal.includes('\0')) return null;
  try {
    const rootCanon = fs.realpathSync(rootReal);
    const abs = path.resolve(target);
    if (!fs.existsSync(abs)) return null;
    const resolved = fs.realpathSync(abs);
    const rel = path.relative(rootCanon, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (expectFile && !fs.statSync(resolved).isFile()) return null;
    // Walk upward from raw target until hitting rootCanon so any symlink component strictly below rootCanon fails closed,
    // while allowing rootCanon itself or its ancestors (e.g. symlinked ~/.gstack or /tmp) to be symlinks.
    let cur = abs;
    while (true) {
      if (fs.realpathSync(cur) === rootCanon) break;
      if (fs.lstatSync(cur).isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function resolveSafeFile(target: string, rootReal?: string): string | null {
  if (!target || target.includes('\0')) return null;
  if (rootReal) return isRealInside(target, rootReal, true);
  try {
    const abs = path.resolve(target);
    if (!fs.existsSync(abs) || fs.lstatSync(abs).isSymbolicLink()) return null;
    const resolved = fs.realpathSync(abs);
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

export function isReopenedFinding(f: Row): boolean {
  if (!f || typeof f !== 'object') return false;
  if (f.reopened === true || f.is_regression === true) return true;
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const fst = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  return act === 'reopened' || fst === 'reopened' || fst === 'new_regression' || disp === 'reopened';
}

/** Excludes falsy/empty gate fields (false, 0, '', null, undefined) while recognizing real gate/gate_id/gate-integrity markers. */
export function isGateFinding(f: Row): boolean {
  if (!f || typeof f !== 'object') return false;
  const hasGate = f.gate === true || (typeof f.gate === 'string' && f.gate.trim().length > 0);
  const hasGateId = f.gate_id === true || (typeof f.gate_id === 'string' && f.gate_id.trim().length > 0);
  const cat = typeof f.category === 'string' ? f.category.trim().toLowerCase() : '';
  const kind = typeof f.kind === 'string' ? f.kind.trim().toLowerCase() : '';
  return hasGate || hasGateId || cat === 'gate' || cat === 'gate-integrity' || cat === 'prereg-with-results' || kind === 'gate' || kind === 'gate-integrity';
}

/** Strict gate-policy predicate matching stampGateFindings / dispositionedOn (non-empty string f.gate). */
export function isEnforcedGateFinding(f: Row): boolean {
  return Boolean(f && typeof f === 'object' && typeof f.gate === 'string' && f.gate.trim().length > 0);
}

/**
 * True when an inline finding represents an unresolved or unfixed blocking finding:
 *   - Explicit open action/status/disposition
 *   - blocking === true without a closed fix disposition (fixed / auto-fixed)
 *   - Unclassified rank >= 4 (CRITICAL/P0) without explicit blocking:false or closed fix disposition
 */
export function isOpenFindingEntry(f: Row): boolean {
  if (!f || typeof f !== 'object') return true;
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const fst = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  if (act === 'open' || fst === 'open' || disp === 'open') return true;
  if (f.blocking === true && !CLOSED_BLOCKING_ACTIONS.has(act)) return true;
  const sevRank = rank(f.severity);
  const statedNo = typeof f.stated?.blocks === 'string' && f.stated.blocks.trim().toLowerCase() === 'no';
  if (f.blocking !== false && f.advisory !== true && !statedNo && sevRank !== null && sevRank >= 4 && !CLOSED_BLOCKING_ACTIONS.has(act)) {
    return true;
  }
  return false;
}

export function hasZeroBlockersInFindingsFile(file: string): boolean {
  let read: ReturnType<typeof readJsonl>;
  try { read = readJsonl(file); } catch { return false; }
  if (read.errors.length) return false;
  const byId = new Map<string, Row>();
  for (const j of read.rows) {
    if (!j || typeof j !== 'object' || typeof j.id !== 'string' || !j.id) return false;
    byId.set(j.id, j);
  }
  for (const j of read.rows) {
    if (isReopenedFinding(j) || isGateFinding(j)) return false;
    const r = rank(j.severity);
    if (r === null || r >= 4 || j.blocking === true) return false;
    if (j.duplicate_of !== undefined && j.duplicate_of !== null) {
      if (typeof j.duplicate_of !== 'string') return false;
      const target = byId.get(j.duplicate_of);
      if (!target || Boolean(target.duplicate_of) || j.duplicate_of === j.id) return false;
      if ((rank(target.severity) ?? 4) >= 4 || target.blocking === true || isReopenedFinding(target) || isGateFinding(target)) return false;
    }
  }
  return true;
}

export function fileHasReopenedOrGate(file: string): boolean {
  let read: ReturnType<typeof readJsonl>;
  try { read = readJsonl(file); } catch { return true; }
  if (read.errors.length) return true;
  return read.rows.some(j => isReopenedFinding(j) || isGateFinding(j));
}

export function isVerifiedDerivedZeroBlockerRow(row: Row, runDirReal?: string): boolean {
  if (row.status_source !== 'derived') return false;
  const st = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if (!CLEAN_STATUS.has(st) && st !== 'issues_open') return false;
  if (!isZeroCount(row.critical) || !isZeroCount(row.critical_gaps)) return false;
  if (typeof row.findings_file !== 'string' || typeof row.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(row.findings_sha256)) return false;
  const resolved = resolveSafeFile(row.findings_file, runDirReal);
  if (!resolved) return false;
  try {
    if (sha256Bytes(resolved) !== row.findings_sha256.toLowerCase()) return false;
  } catch {
    return false;
  }
  let read: ReturnType<typeof readJsonl>;
  try { read = readJsonl(resolved); } catch { return false; }
  if (read.errors.length) return false;
  const derived = deriveReviewStatus(read.rows);
  for (const key of DERIVED_COMPARE_KEYS) {
    if (row[key] !== undefined && row[key] !== derived[key as keyof typeof derived]) return false;
  }
  return hasZeroBlockersInFindingsFile(resolved);
}

export function isVerifiedCleanPassRow(row: Row, runDirReal?: string): boolean {
  if (!row || typeof row !== 'object' || row.skill !== 'review') return false;
  if (!positive(row.pass) || !validScope(row.review_scope)) return false;
  if (row.completed !== true || row.converged !== true) return false;
  if (typeof row.commit_full !== 'string' || !SHA.test(row.commit_full)) return false;
  if (row.review_binding?.state !== 'verified') return false;
  const tree = parseTreeSha(row.tree);
  if (!tree) return false;
  if (parseTreeSha(row.wtree) !== tree) return false;
  if (parseTreeSha(row.review_binding?.start_wtree) !== tree || parseTreeSha(row.review_binding?.end_wtree) !== tree) return false;
  if (row.findings_unread) return false;
  if (row.status_source === 'derived') {
    if (!isVerifiedDerivedZeroBlockerRow(row, runDirReal)) return false;
    if (row.findings !== undefined) {
      if (!Array.isArray(row.findings)) return false;
      for (const f of row.findings) {
        if (!f || typeof f !== 'object') return false;
        if (isReopenedFinding(f) || isGateFinding(f) || f.blocking === true) return false;
        const r = rank(f.severity);
        if (r === null || r >= 4) return false;
      }
    }
    return true;
  }
  if (row.findings !== undefined) {
    if (!Array.isArray(row.findings)) return false;
    for (const f of row.findings) {
      if (!f || typeof f !== 'object') return false;
      if (isReopenedFinding(f) || isGateFinding(f) || isOpenFindingEntry(f)) return false;
    }
  }
  const st = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if (row.status !== undefined && !CLEAN_STATUS.has(st)) return false;
  for (const key of ZERO_COUNT_KEYS) if (!isZeroCount(row[key])) return false;
  return true;
}

function findingIdentityKeys(f: Row): string[] {
  const keys: string[] = [];
  if (typeof f.ledger_id === 'string' && f.ledger_id.trim()) keys.push(`lid:${f.ledger_id.trim()}`);
  if (typeof f.fingerprint === 'string' && f.fingerprint.trim()) keys.push(`fp:${f.fingerprint.trim()}`);
  if (typeof f.path === 'string' && f.path.trim() && Number.isInteger(f.line)) {
    const p = f.path.trim().replace(/^\.\//, '');
    const cat = typeof f.category === 'string' ? f.category.trim() : '';
    keys.push(`loc:${p}:${f.line}:${cat}`);
  }
  if (typeof f.id === 'string' && f.id.trim()) keys.push(`id:${f.id.trim()}`);
  return keys;
}

function scopeSignature(row: Row): string {
  return JSON.stringify([
    row.review_scope ?? null,
    row.scope ?? 'full',
    row.diff_base ?? null,
    row.range_base ?? null,
    row.fix_base ?? null,
  ]);
}

function normStr(v: unknown): string {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}

function findingsCompatible(a: Row, b: Row): boolean {
  if (normStr(a.action) !== normStr(b.action)) return false;
  if ((typeof a.blocking === 'boolean' ? a.blocking : null) !== (typeof b.blocking === 'boolean' ? b.blocking : null)) return false;
  if (normStr(a.severity) !== normStr(b.severity)) return false;
  for (const idField of ['ledger_id', 'fingerprint', 'id'] as const) {
    const va = typeof a[idField] === 'string' ? a[idField].trim() : '';
    const vb = typeof b[idField] === 'string' ? b[idField].trim() : '';
    if (va && vb && va !== vb) return false;
  }
  return true;
}

function mergeConsistentVerifiedCleanGroup(group: readonly Row[], runDirReal?: string): Row | null {
  const sig = scopeSignature(group[0]!);
  let derivedSig: string | null = null;
  let hydratedFrom: string | null = null;
  const canonicalFindings: Row[] = [];
  const keyToSlot = new Map<string, number>();
  let explicitInlineRowCount = 0;

  for (const row of group) {
    if (!isVerifiedCleanPassRow(row, runDirReal) || scopeSignature(row) !== sig) return null;
    if (row.status_source === 'derived') {
      const ds = JSON.stringify([path.resolve(String(row.findings_file)), String(row.findings_sha256).toLowerCase()]);
      if (derivedSig !== null && derivedSig !== ds) return null;
      derivedSig = ds;
    }
    const isHydratedDerived = typeof row.findings_from === 'string' && row.findings_from.length > 0;
    if (isHydratedDerived) {
      const hf = path.resolve(row.findings_from);
      if (hydratedFrom !== null && hydratedFrom !== hf) return null;
      hydratedFrom = hf;
    }
    if (!Array.isArray(row.findings) || isHydratedDerived) continue;
    explicitInlineRowCount += 1;
    for (const f of row.findings) {
      const keys = findingIdentityKeys(f);
      const matchedSlots = new Set<number>();
      for (const k of keys) {
        const s = keyToSlot.get(k);
        if (s !== undefined) matchedSlots.add(s);
      }
      if (matchedSlots.size > 1) return null;
      if (matchedSlots.size === 1) {
        const slot = [...matchedSlots][0]!;
        if (!findingsCompatible(canonicalFindings[slot]!, f)) return null;
        canonicalFindings[slot] = { ...canonicalFindings[slot]!, ...f };
        for (const k of keys) keyToSlot.set(k, slot);
      } else {
        const slot = canonicalFindings.length;
        canonicalFindings.push(f);
        for (const k of keys) keyToSlot.set(k, slot);
      }
    }
  }

  // Prefer the latest explicit-inline row if any exists; otherwise preserve the latest row intact (including hydrated findings_from).
  if (explicitInlineRowCount > 0) {
    const inlineBase = [...group].reverse().find(r => !(typeof r.findings_from === 'string' && r.findings_from.length > 0)) ?? group[group.length - 1]!;
    return { ...inlineBase, findings: canonicalFindings };
  }
  return group[group.length - 1]!;
}

/**
 * Collapse duplicate verified-clean skill="review" rows IN-PLACE within `rows`,
 * preserving the exact relative chronological position of every non-review row
 * and every non-collapsed review row.
 */
export function collapseVerifiedCleanPassRowsInPlace(
  rows: readonly Row[],
  opts?: { runDirReal?: string; keyByChannel?: boolean },
): Row[] {
  const keyByChannel = opts?.keyByChannel !== false;
  const groups = new Map<string, number[]>();
  rows.forEach((r, idx) => {
    if (!r || r.skill !== 'review') return;
    const tree = parseTreeSha(r.tree);
    if (!positive(r.pass) || typeof r.commit_full !== 'string' || !SHA.test(r.commit_full) || !tree) return;
    const ch = keyByChannel ? (isLabOriginatedRecord(r) ? 'lab' : 'stable') : '';
    const gKey = JSON.stringify([ch, r.pass, r.commit_full.toLowerCase(), tree]);
    const list = groups.get(gKey) ?? [];
    list.push(idx);
    groups.set(gKey, list);
  });
  const collapsedAt = new Map<number, Row>();
  const skip = new Set<number>();
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const merged = mergeConsistentVerifiedCleanGroup(indices.map(i => rows[i]!), opts?.runDirReal);
    if (!merged) continue;
    const keepIdx = indices[indices.length - 1]!;
    collapsedAt.set(keepIdx, merged);
    for (const i of indices) if (i !== keepIdx) skip.add(i);
  }
  const out: Row[] = [];
  rows.forEach((r, idx) => {
    if (skip.has(idx)) return;
    out.push(collapsedAt.get(idx) ?? r);
  });
  return out;
}

function exactRowSignature(r: Row, keyByChannel: boolean): string {
  const ch = keyByChannel ? (isLabOriginatedRecord(r) ? 'lab' : 'stable') : '';
  const head = r.commit_full ?? r.commit;
  const findingsSig = Array.isArray(r.findings)
    ? r.findings.map((f: Row) => [findingIdentityKeys(f)[0] ?? '', normStr(f?.action), f?.blocking ?? null, normStr(f?.severity)]).sort()
    : r.findings ?? null;
  return JSON.stringify([
    ch,
    r.pass ?? null,
    head,
    r.review_binding?.started_at ?? r.timestamp ?? '',
    r.status ?? null,
    r.status_source ?? null,
    r.findings_sha256 ?? null,
    scopeSignature(r),
    findingsSig,
  ]);
}

/**
 * Deduplicate skill="review" rows for eligibility & exact-head clearing:
 *   1. Collapse truly identical (channel, pass, head, started_at|timestamp, status, scope, findings) rows.
 *   2. Collapse duplicate verified-clean rows on the exact same (channel, pass, commit_full, tree)
 *      when scope metadata and findings are completely consistent. Conflicting rows remain uncollapsed
 *      so eligibility fails closed with REVIEW_EVIDENCE_AMBIGUOUS.
 */
export function dedupeVerifiedCleanPassRows(
  rows: readonly Row[],
  opts?: { runDirReal?: string; keyByChannel?: boolean },
): Row[] {
  const keyByChannel = opts?.keyByChannel !== false;
  const byExact = new Map<string, Row>();
  rows.filter(r => r && r.skill === 'review').forEach((r, i) => {
    const head = r.commit_full ?? r.commit;
    const key = head ? exactRowSignature(r, keyByChannel) : `#${i}`;
    if (byExact.has(key)) byExact.delete(key);
    byExact.set(key, r);
  });
  return collapseVerifiedCleanPassRowsInPlace([...byExact.values()], { runDirReal: opts?.runDirReal, keyByChannel });
}
