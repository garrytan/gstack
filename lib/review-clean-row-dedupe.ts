/**
 * review-clean-row-dedupe — verified clean-row predicates, conflict-checked
 * duplicate clean-pass collapsing, merged/judged gate+reopened scanning, and
 * net PR patch-delta verification for exact-head review clearing.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readJsonl } from './headless-artifacts';
import { classifyFindingState, findingBlocks, hasGateTag, hasInvalidSeverity, hydrateRowFindings, isAuthorizedNonBlockingNote, isCriticalFinding, isEnforcedGateFinding, isGateFinding, isProtectedBlocker, isReopenedFinding, MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES, normalizeDerivedClosedAction } from './review-finding-state';
import { isLabOriginatedRecord } from './lab-provenance';
import { resolveStateRoot } from './state-root';

export { isEnforcedGateFinding, isGateFinding, isReopenedFinding };
import { classifyPath } from './review-depth';
import { forbiddenPath } from './review-fetch';
import { hydrateJudgedMonotonic, mergedFindingAttrsFromEvents, parseRawFindingAttrs, quarantinedIds, rank, readLedger, type LedgerBlocker } from './review-ledger';
import { parsePassQualifiedLedgerId } from './review-ledger-id';
import type { Manifest } from './review-pass';
import { spawnSync } from './spawn-sync';

export type Row = Record<string, any>;
export const SHA = /^[0-9a-f]{40}$/i;
export const CLEAN_STATUS = new Set(['clean', 'passed', 'clear', 'no_findings']);
export const ZERO_COUNT_KEYS = ['issues_found', 'critical', 'critical_gaps', 'unresolved', 'findings_open', 'blocking_found', 'unrecorded'] as const;
const VALID_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);

const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const RAW_GATE_OR_REOPENED_RE = /(?:"(?:category|kind)"\s*:\s*"(?:gate|gate-integrity|prereg-with-results)"|(?:^|[\s|,(*_`[-])(?:category|kind)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?:gate|gate-integrity|prereg-with-results)\b|"(?:gate|gate_id)"\s*:\s*(?!false\b|null\b|""|0\b)(?:true|"[^"\s][^"]*"|[1-9]\d*)|(?:^|[\s|,(*_`[-])(?:gate|gate_id)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?!false\b|null\b|none\b|0\b)[A-Za-z0-9_.-]+|"(?:reopened|is_regression)"\s*:\s*true|(?:^|[\s|,(*_`[-])(?:reopened|is_regression)[*_`]*\s*[:=][*_`]*\s*[*_`"']*true\b|"(?:action|status|disposition)"\s*:\s*"(?:reopened|new_regression|regression)"|(?:^|[\s|,(*_`[-])(?:action|status|disposition)[*_`]*\s*[:=][*_`]*\s*[*_`"']*(?:reopened|new_regression|regression)\b|\breopened[*_`]*\s*[:=]|\b(?:gate-integrity|prereg-with-results|new_regression)\b)/i;

export const isZeroCount = (v: unknown): boolean => v === undefined || v === null || v === 0;
export const validScope = (s: unknown): boolean => typeof s === 'string' && VALID_SCOPES.has(s);
export const strictPass = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined);

export function parseTreeSha(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const tok = v.trim().split(/\s+/)[0] ?? '';
  return SHA.test(tok) ? tok.toLowerCase() : null;
}

const LOOP_SKILLS = new Set(['review', 'review-late-defer', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review']);

export function rowTimeMs(r: Row): number {
  for (const v of [r?.review_binding?.started_at, r?.timestamp]) {
    if (typeof v !== 'string' || !v.trim()) continue;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return NaN;
}

export function gitOut(cwd: string, args: string[], input?: string): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER, ...(input !== undefined ? { input } : {}) });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

export const sha256Bytes = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export function isRealInside(candidate: string, root: string, requireFile = false): string | null {
  try {
    const realRoot = fs.realpathSync(root);
    const abs = path.resolve(candidate);
    const realCand = fs.realpathSync(abs);
    if (requireFile && !fs.statSync(realCand).isFile()) return null;
    if (realCand !== realRoot && !realCand.startsWith(realRoot + path.sep)) return null;
    let cur = abs;
    while (true) {
      if (fs.realpathSync(cur) === realRoot) break;
      if (fs.lstatSync(cur).isSymbolicLink()) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
    return realCand;
  } catch { return null; }
}

export function resolveSafeFile(file: string, runDirReal?: string): string | null {
  try {
    if (runDirReal) return isRealInside(file, runDirReal, true);
    const abs = path.resolve(file);
    if (fs.lstatSync(abs).isSymbolicLink()) return null;
    const real = fs.realpathSync(abs);
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}



export function isOpenFindingEntry(f: Row, fromHydratedDerived = false): boolean {
  if (!f || typeof f !== 'object') return true;
  const cs = classifyFindingState(f, { mode: 'disposition' });
  if (isGateFinding(f)) return !hasGateTag(f) || fromHydratedDerived || cs.isOpen;
  if (cs.isReopened || cs.isReg) return true;
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const fst = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  if (act === 'open') return true;
  if (isAuthorizedNonBlockingNote(f)) return false;
  if (f.blocking === false && (isCriticalFinding(f) || isProtectedBlocker(f) || hasInvalidSeverity(f) || (f.severity !== undefined && f.severity !== null && ((rank(f.severity) ?? 4) >= 4)))) return true;
  if (findingBlocks(f) || (f.blocking !== false && (isCriticalFinding(f) || rank(f.severity) === null || (rank(f.severity) ?? 4) >= 4))) {
    if (!fromHydratedDerived && act !== 'fixed' && act !== 'auto-fixed') return true;
    return cs.isOpen;
  }
  if (fromHydratedDerived) return false;
  return disp === 'open' || fst === 'open';
}

function canonicalJson(v: unknown, stripDisp = false): string {
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(x => canonicalJson(x)).join(',')}]`;
  const rec = v as Row;
  return `{${Object.keys(rec).filter(k => !(stripDisp && k === 'disposition')).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

function isZeroBlockerDiskRow(f: unknown): f is Row {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  const rec = f as Row, fAct = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : '';
  if (fAct === 'open' || findingBlocks(rec)) return false;
  if (isAuthorizedNonBlockingNote(rec)) return true;
  if (isCriticalFinding(rec)) return false;
  const r = rank(rec.severity);
  return r !== null && r < 4;
}

const JUDGED_BASENAME_RE = /^judged(?:-voices)?\.jsonl$/;

/** Hydrate colocated review-ledger.jsonl / merged.jsonl metadata for a judged*.jsonl file; fails closed on unreadable/escaped colocated artifacts. */
export function colocatedMergedContext(
  findingsFileReal: string,
  runDirReal?: string,
): { ok: boolean; attrs?: Map<string, Record<string, unknown>>; hasReopenedOrGate: boolean } {
  if (!JUDGED_BASENAME_RE.test(path.basename(findingsFileReal))) return { ok: true, hasReopenedOrGate: false };
  const dir = path.dirname(findingsFileReal);
  const ledgerPath = path.join(dir, 'review-ledger.jsonl');
  if (fs.existsSync(ledgerPath)) {
    const ledgerReal = resolveSafeFile(ledgerPath, runDirReal ?? dir);
    if (!ledgerReal) return { ok: false, hasReopenedOrGate: true };
    try {
      const events = readLedger(ledgerReal);
      const res = mergedFindingAttrsFromEvents(events, dir);
      if (!res.ok) return { ok: false, hasReopenedOrGate: true };
      const qIds = quarantinedIds(events);
      const mergedPaths = new Set<string>();
      for (const e of events) if (e.event === 'output' && typeof e.merged === 'string') mergedPaths.add(path.isAbsolute(e.merged) ? e.merged : path.resolve(dir, e.merged));
      const colocatedMerged = path.join(dir, 'merged.jsonl');
      if (fs.existsSync(colocatedMerged)) mergedPaths.add(colocatedMerged);
      for (const mf of mergedPaths) if (mergedFileHasReopenedOrGate(mf, qIds, dir)) return { ok: true, attrs: res.attrs, hasReopenedOrGate: true };
      return { ok: true, attrs: res.attrs, hasReopenedOrGate: false };
    } catch { return { ok: false, hasReopenedOrGate: true }; }
  }
  const mergedPath = path.join(dir, 'merged.jsonl');
  if (fs.existsSync(mergedPath)) {
    const mergedReal = resolveSafeFile(mergedPath, runDirReal ?? dir);
    if (!mergedReal) return { ok: false, hasReopenedOrGate: true };
    try {
      if (fs.lstatSync(mergedReal).size > MAX_AUTHORITATIVE_FINDINGS_FILE_BYTES) return { ok: false, hasReopenedOrGate: true };
      const read = readJsonl(mergedReal);
      if (read.errors.length) return { ok: false, hasReopenedOrGate: true };
      const attrs = new Map<string, Record<string, unknown>>();
      for (const row of read.rows) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
        const a = parseRawFindingAttrs(row.raw);
        if (a) attrs.set(row.id, a);
      }
      return { ok: true, attrs, hasReopenedOrGate: mergedFileHasReopenedOrGate(mergedReal, undefined, dir) };
    } catch { return { ok: false, hasReopenedOrGate: true }; }
  }
  return { ok: true, hasReopenedOrGate: false };
}

function readVerifiedZeroBlockerRows(file: string, expectedSha?: string, runDirReal?: string, mergedAttrs?: ReadonlyMap<string, Record<string, unknown>>): Row[] | null {
  const real = resolveSafeFile(file, runDirReal);
  if (!real) return null;
  let attrs = mergedAttrs;
  if (attrs === undefined) {
    const ctx = colocatedMergedContext(real, runDirReal);
    if (!ctx.ok || ctx.hasReopenedOrGate) return null;
    attrs = ctx.attrs;
  }
  try {
    const buf = fs.readFileSync(real);
    if (expectedSha && crypto.createHash('sha256').update(buf).digest('hex') !== expectedSha.toLowerCase()) return null;
    const rows: Row[] = [];
    for (const raw of buf.toString('utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const f = JSON.parse(line);
      const merged = attrs && f && typeof f === 'object' && !Array.isArray(f) && typeof f.id === 'string' && attrs.has(f.id)
        ? hydrateJudgedMonotonic(f, attrs.get(f.id)) : f;
      if (!isZeroBlockerDiskRow(merged)) return null;
      rows.push(f);
    }
    return rows;
  } catch { return null; }
}

export function hasZeroBlockersInFindingsFile(file: string, expectedSha?: string, runDirReal?: string, mergedAttrs?: ReadonlyMap<string, Record<string, unknown>>): boolean {
  return readVerifiedZeroBlockerRows(file, expectedSha, runDirReal, mergedAttrs) !== null;
}

export function fileHasReopenedOrGate(file: string, runDirReal?: string): boolean {
  const real = resolveSafeFile(file, runDirReal);
  if (!real) return true;
  const ctx = colocatedMergedContext(real, runDirReal);
  if (!ctx.ok || ctx.hasReopenedOrGate) return true;
  try {
    const read = readJsonl(real);
    if (read.errors.length) return true;
    return read.rows.some((f: Row) => {
      const h = ctx.attrs && f && typeof f === 'object' && typeof f.id === 'string' && ctx.attrs.has(f.id) ? hydrateJudgedMonotonic(f, ctx.attrs.get(f.id)) : f;
      return isReopenedFinding(h) || isGateFinding(h);
    });
  } catch {
    return true;
  }
}

export function mergedFileHasReopenedOrGate(file: string, quarantined?: ReadonlySet<string>, runDirReal?: string): boolean {
  const real = resolveSafeFile(file, runDirReal);
  if (!real) return true;
  try {
    const read = readJsonl(real);
    if (read.errors.length) return true;
    for (const row of read.rows) {
      if (!row || typeof row !== 'object') return true;
      if (typeof row.id === 'string' && quarantined?.has(row.id)) continue;
      if (isReopenedFinding(row) || isGateFinding(row)) return true;
      if (typeof row.raw === 'string' && row.raw.trim()) {
        const trimmed = row.raw.trim();
        let parsed: Row | null = null;
        let splitTail = '';
        if (trimmed.startsWith('{')) {
          try { parsed = JSON.parse(trimmed) as Row; } catch {
            const sep = trimmed.indexOf(' | ');
            if (sep > 0) {
              try { parsed = JSON.parse(trimmed.slice(0, sep)) as Row; splitTail = trimmed.slice(sep + 3); } catch { parsed = null; }
            }
          }
        }
        if (parsed && typeof parsed === 'object') {
          if (isReopenedFinding(parsed) || isGateFinding(parsed)) return true;
          if (splitTail && RAW_GATE_OR_REOPENED_RE.test(splitTail)) return true;
        } else if (RAW_GATE_OR_REOPENED_RE.test(trimmed)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return true;
  }
}

export function isVerifiedDerivedZeroBlockerRow(row: Row, runDirReal?: string): boolean {
  if (!isZeroCount(row.critical) || !isZeroCount(row.blocking_found) || !isZeroCount(row.unrecorded)) return false;
  if (row.findings !== undefined && !Array.isArray(row.findings)) return false;
  const realFile = typeof row.findings_file === 'string' ? resolveSafeFile(row.findings_file, runDirReal) : null;
  if (!realFile) return false;
  const ctx = colocatedMergedContext(realFile, runDirReal);
  if (!ctx.ok || ctx.hasReopenedOrGate) return false;
  const h = hydrateRowFindings(row, { stateRoot: resolveStateRoot(process.env), cwd: runDirReal || process.cwd(), allowHydratedFrom: true, requireSha256: true });
  if (!h.ok || h.derived.critical_gaps !== 0) return false;
  const hydrated = ctx.attrs?.size ? h.findings.map(f => (f && typeof f === 'object' && typeof f.id === 'string' && ctx.attrs!.has(f.id) ? hydrateJudgedMonotonic(f, ctx.attrs!.get(f.id)) : f)) : h.findings;
  if (!hydrated.every(isZeroBlockerDiskRow)) return false;
  if (Array.isArray(row.findings) && typeof row.findings_from === 'string' && row.findings_from === row.findings_file) {
    return row.findings.length === h.findings.length && h.findings.every((f, i) => {
      const rf = row.findings[i];
      return !!rf && typeof rf === 'object' && !Array.isArray(rf) && canonicalJson(rf) === canonicalJson(f, !('disposition' in rf));
    });
  }
  return true;
}

export function isVerifiedCleanPassRow(row: Row, runDirReal?: string): boolean {
  if (!row || typeof row !== 'object') return false;
  if (row.skill !== 'review' || row.via !== 'ship') return false;
  if (strictPass(row.pass) === undefined || !validScope(row.review_scope)) return false;
  if (row.completed !== true || row.converged !== true || row.dirty === true || row.findings_unread) return false;
  if (typeof row.commit_full !== 'string' || !SHA.test(row.commit_full)) return false;
  const tree = parseTreeSha(row.tree);
  if (!tree) return false;
  if (parseTreeSha(row.wtree) !== tree) return false;
  const binding = row.review_binding;
  if (!binding || typeof binding !== 'object' || binding.state !== 'verified') return false;
  if (parseTreeSha(binding.start_wtree) !== tree || parseTreeSha(binding.end_wtree) !== tree) return false;
  if (row.status_source === 'derived') return isVerifiedDerivedZeroBlockerRow(row, runDirReal);
  const st = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if (!CLEAN_STATUS.has(st)) return false;
  if (!ZERO_COUNT_KEYS.every(k => isZeroCount(row[k]))) return false;
  if (row.findings !== undefined && !Array.isArray(row.findings)) return false;
  if (Array.isArray(row.findings)) {
    for (const f of row.findings) if (isOpenFindingEntry(f, false)) return false;
  }
  return true;
}

function findingIdentityKeys(f: Row, dirPrefix?: string): { strongKeys: string[]; locKeys: string[]; hasId: boolean } {
  if (!f || typeof f !== 'object') return { strongKeys: [], locKeys: [], hasId: false };
  const strongKeys: string[] = [], locKeys: string[] = [];
  const rawId = typeof f.ledger_id === 'string' && f.ledger_id.trim() ? f.ledger_id.trim() : (dirPrefix && typeof f.id === 'string' && f.id.trim() ? f.id.trim() : '');
  if (rawId) { strongKeys.push(`id:${rawId}`); if (dirPrefix && !parsePassQualifiedLedgerId(rawId)) strongKeys.push(`id:${dirPrefix}/${rawId}`); }
  if (typeof f.fingerprint === 'string' && f.fingerprint.trim()) strongKeys.push(`fp:${f.fingerprint.trim()}`);
  if (typeof f.path === 'string' && f.path.trim()) locKeys.push(`loc:${f.path.trim()}:${f.line ?? ''}:${f.category ?? ''}`);
  if (!strongKeys.length && !locKeys.length) locKeys.push(`raw:${JSON.stringify(f)}`);
  return { strongKeys, locKeys, hasId: Boolean(rawId) };
}

const sameOptField = (a: unknown, b: unknown): boolean => a === undefined || b === undefined || JSON.stringify(a) === JSON.stringify(b);

function findingsCompatible(a: Row, b: Row, allowHydratedNote: boolean): boolean {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (a.ledger_id && b.ledger_id && a.ledger_id !== b.ledger_id) return false;
  if (a.fingerprint && b.fingerprint && a.fingerprint !== b.fingerprint) return false;
  if (a.severity !== undefined && b.severity !== undefined && String(a.severity).toLowerCase() !== String(b.severity).toLowerCase()) return false;
  if (typeof a.blocking === 'boolean' && typeof b.blocking === 'boolean' && a.blocking !== b.blocking) return false;
  if (a.action !== undefined && b.action !== undefined && a.action !== b.action) return false;
  if (isGateFinding(a) !== isGateFinding(b) || isReopenedFinding(a) !== isReopenedFinding(b)) return false;
  for (const k of ['path', 'line', 'locus', 'raised_by', 'category', 'gate', 'gate_id'] as const) {
    if (!sameOptField(a[k], b[k])) return false;
  }
  if (!allowHydratedNote) {
    if (!sameOptField(a.status, b.status) || !sameOptField(a.disposition, b.disposition)) return false;
    if (Boolean(a.action) !== Boolean(b.action)) return false;
    if (a.action && isOpenFindingEntry(a)) return false;
  }
  return true;
}

function scopeSignature(r: Row): string {
  return JSON.stringify([
    r.review_scope ?? '', r.scope ?? '', r.diff_base ?? '', r.range_base ?? '',
    r.fix_base ?? '', r.base ?? '',
  ]);
}

function exactRowSignature(r: Row): string {
  return JSON.stringify([
    r.skill ?? '', r.via ?? '', r.pass ?? null, r.review_scope ?? '', r.scope ?? '', r.base ?? '', r.run ?? '',
    r.status ?? '', r.status_source ?? '', r.completed ?? null, r.converged ?? null,
    r.dirty ?? null, r.findings_unread ?? null, r.findings_file ?? '', r.findings_sha256 ?? '',
    r.findings_from ?? '', r.commit_full ?? r.commit ?? '', r.tree ?? '', r.wtree ?? '',
    r.diff_base ?? '', r.range_base ?? '', r.fix_base ?? '', r.outside_voice ?? '',
    r.issues_found ?? null, r.critical ?? null, r.critical_gaps ?? null, r.blocking_found ?? null, r.unrecorded ?? null,
    r.unresolved ?? null, r.findings_open ?? null, r.findings_total ?? null, r.findings_resolved ?? null,
    r.review_binding?.state ?? '', r.review_binding?.started_at ?? '', r.review_binding?.branch_id ?? '',
    r.review_binding?.start_wtree ?? '', r.review_binding?.end_wtree ?? '',
    r.review_binding?.started_at ? '' : (r.timestamp ?? ''), r.finish_wtree ?? null,
    Array.isArray(r.findings) ? r.findings.map((f: any) => canonicalJson(f)).sort() : r.findings ?? null,
  ]);
}

function mergeConsistentVerifiedCleanGroup(group: readonly Row[], runDirReal?: string): Row | null {
  const sig = scopeSignature(group[0]!);
  let outsideVoice: unknown = undefined;
  let derivedSig: string | null = null;
  let derivedDirPrefix: string | undefined;
  let derivedFileRows: Row[] = [];
  const canonicalFindings: Row[] = [];
  const keyToSlots = new Map<string, Set<number>>();
  const indexKeys = (ks: readonly string[], slot: number) => { for (const k of ks) (keyToSlots.get(k) ?? keyToSlots.set(k, new Set()).get(k)!).add(slot); };
  const matchSlots = (strongKeys: readonly string[], locKeys: readonly string[], hasId: boolean): Set<number> => {
    const out = new Set<number>();
    for (const k of strongKeys) for (const s of keyToSlots.get(k) ?? []) out.add(s);
    for (const k of locKeys) for (const s of keyToSlots.get(k) ?? []) if (!hasId || !(typeof canonicalFindings[s]?.ledger_id === 'string' && canonicalFindings[s]!.ledger_id.trim())) out.add(s);
    return out;
  };
  let explicitInlineRowCount = 0;

  for (const row of group) {
    if (!isVerifiedCleanPassRow(row, runDirReal) || scopeSignature(row) !== sig) return null;
    const ov = row.outside_voice;
    if (ov !== undefined && ov !== null && ov !== '') {
      if (outsideVoice !== undefined && JSON.stringify(outsideVoice) !== JSON.stringify(ov)) return null;
      outsideVoice = ov;
    }
    if (row.status_source === 'derived') {
      const ds = JSON.stringify([path.resolve(String(row.findings_file)), String(row.findings_sha256).toLowerCase()]);
      if (derivedSig !== null && derivedSig !== ds) return null;
      if (derivedSig === null) {
        const diskRows = readVerifiedZeroBlockerRows(row.findings_file, row.findings_sha256, runDirReal);
        if (!diskRows) return null;
        derivedFileRows = diskRows;
        derivedDirPrefix = path.basename(path.dirname(path.resolve(String(row.findings_file)))) || undefined;
      }
      derivedSig = ds;
      if ((typeof row.findings_from === 'string' && row.findings_from === row.findings_file) || !Array.isArray(row.findings) || row.findings.length === 0) continue;
    }
    if (!Array.isArray(row.findings)) continue;
    explicitInlineRowCount += 1;
    for (const f of row.findings) {
      if (!f || typeof f !== 'object') return null;
      const { strongKeys, locKeys, hasId } = findingIdentityKeys(f);
      const matchedSlots = matchSlots(strongKeys, locKeys, hasId);
      if (matchedSlots.size > 1) return null;
      if (matchedSlots.size === 1) {
        const slot = [...matchedSlots][0]!;
        if (!findingsCompatible(canonicalFindings[slot]!, f, false)) return null;
        canonicalFindings[slot] = { ...canonicalFindings[slot]!, ...f };
        indexKeys([...strongKeys, ...locKeys], slot);
      } else {
        const slot = canonicalFindings.length;
        canonicalFindings.push(f);
        indexKeys([...strongKeys, ...locKeys], slot);
      }
    }
  }

  const unmatchedDerived: Row[] = [];
  for (const df of derivedFileRows) {
    const { strongKeys, locKeys, hasId } = findingIdentityKeys(df, derivedDirPrefix);
    const matchedSlots = matchSlots(strongKeys, locKeys, hasId);
    if (matchedSlots.size > 1) return null;
    if (matchedSlots.size === 1) {
      if (!findingsCompatible(canonicalFindings[[...matchedSlots][0]!]!, df, true)) return null;
    } else {
      if (isOpenFindingEntry(df, true)) return null;
      unmatchedDerived.push(df);
    }
  }

  if (explicitInlineRowCount > 0) {
    const chosenBase = [...group].reverse().find(r => r.status_source !== 'derived' && !(typeof r.findings_from === 'string' && r.findings_from.length > 0));
    if (!chosenBase || (unmatchedDerived.length > 0 && canonicalFindings.length === 0)) return null;
    const closedDerived = unmatchedDerived.map(f => {
      const { status: _s, disposition: rawDisp, ...rest } = f;
      return { ...rest, blocking: false, action: normalizeDerivedClosedAction(f.action, rawDisp) };
    });
    const merged = { ...chosenBase, ...(outsideVoice !== undefined ? { outside_voice: outsideVoice } : {}), findings: [...canonicalFindings, ...closedDerived] };
    return isVerifiedCleanPassRow(merged, runDirReal) ? merged : null;
  }
  const baseRow = (derivedFileRows.length > 0
    ? ([...group].reverse().find(r => r.status_source === 'derived' && Array.isArray(r.findings) && r.findings.length > 0) ?? [...group].reverse().find(r => r.status_source === 'derived'))
    : undefined) ?? group[group.length - 1]!;
  const chosenBase = outsideVoice !== undefined && (baseRow.outside_voice === undefined || baseRow.outside_voice === null || baseRow.outside_voice === '')
    ? { ...baseRow, outside_voice: outsideVoice } : baseRow;
  return isVerifiedCleanPassRow(chosenBase, runDirReal) ? chosenBase : null;
}

/**
 * Collapse consistent duplicate verified-clean skill="review" rows in-place at the
 * latest index of each group, preserving intervening non-review rows and refusing
 * to shift non-adjacent rows carrying inline findings past intervening rows.
 */
export function collapseVerifiedCleanPassRowsInPlace(
  rows: readonly Row[],
  options?: { runDirReal?: string; keyByChannel?: boolean },
): Row[] {
  const runDirReal = options?.runDirReal;
  const keyByChannel = options?.keyByChannel !== false;
  const cleanGroupKey = (r: Row): string | null => {
    if (r?.skill !== 'review') return null;
    const p = strictPass(r.pass);
    const head = typeof r.commit_full === 'string' && SHA.test(r.commit_full) ? r.commit_full.toLowerCase() : '';
    const tree = parseTreeSha(r.tree);
    if (p === undefined || !head || !tree) return null;
    return keyByChannel ? `${isLabOriginatedRecord(r) ? 'lab' : 'stable'}:${p}:${head}:${tree}` : `${p}:${head}:${tree}`;
  };
  const groupIndices = new Map<string, number[]>();
  rows.forEach((r, idx) => {
    const ck = cleanGroupKey(r);
    if (!ck) return;
    const list = groupIndices.get(ck) ?? [];
    list.push(idx);
    groupIndices.set(ck, list);
  });
  const dropIndices = new Set<number>();
  const replaceAt = new Map<number, Row>();
  for (const idxs of groupIndices.values()) {
    if (idxs.length <= 1) continue;
    const grp = idxs.map(i => rows[i]!);
    if (!grp.every(r => isVerifiedCleanPassRow(r, runDirReal))) continue;
    const firstIdx = idxs[0]!;
    const lastIdx = idxs[idxs.length - 1]!;
    const idxsSet = new Set(idxs);
    const hasInterveningFindings = rows.slice(firstIdx + 1, lastIdx).some((ir, off) => !idxsSet.has(firstIdx + 1 + off) && Array.isArray(ir.findings) && ir.findings.length > 0);
    const rowHasFindings = (r: Row): boolean => {
      if (Array.isArray(r.findings) && r.findings.length > 0) return true;
      if (r.status_source !== 'derived') return false;
      if (Number(r.findings_total ?? 0) > 0 || Number(r.issues_found ?? 0) > 0) return true;
      const disk = typeof r.findings_file === 'string' && r.findings_file ? readVerifiedZeroBlockerRows(r.findings_file, r.findings_sha256, runDirReal) : null;
      return !disk || disk.length > 0;
    };
    if (hasInterveningFindings && idxs.slice(0, -1).some(i => rowHasFindings(rows[i]!))) continue;
    const merged = mergeConsistentVerifiedCleanGroup(grp, runDirReal);
    if (!merged) continue;
    for (let j = 0; j < idxs.length - 1; j++) dropIndices.add(idxs[j]!);
    replaceAt.set(lastIdx, merged);
  }
  const out: Row[] = [];
  rows.forEach((r, idx) => {
    if (dropIndices.has(idx)) return;
    out.push(replaceAt.get(idx) ?? r);
  });
  return out;
}

/**
 * Deduplicate ship skill="review" rows while preserving full chronological order
 * across intervening non-review rows before filtering to skill="review".
 */
export function dedupeVerifiedCleanPassRows(rows: readonly Row[], options?: { runDirReal?: string; keyByChannel?: boolean }): Row[] {
  const keyByChannel = options?.keyByChannel !== false;
  const auth = rows.filter(r => r && LOOP_SKILLS.has(String(r.skill)));
  const byExact = new Map<string, number>();
  const dropExact = new Set<number>();
  for (let i = 0; i < auth.length; i++) {
    const r = auth[i]!;
    if (r.skill !== 'review') continue;
    const ch = keyByChannel ? (isLabOriginatedRecord(r) ? 'lab:' : 'stable:') : '';
    const exactKey = `${ch}${exactRowSignature(r)}`;
    const prev = byExact.get(exactKey);
    if (prev !== undefined) dropExact.add(prev);
    byExact.set(exactKey, i);
  }
  const afterExact = auth.filter((_, i) => !dropExact.has(i));
  const collapsed = collapseVerifiedCleanPassRowsInPlace(afterExact, options);
  return collapsed.filter(r => r.skill === 'review');
}

export function isDocPath(file: string, workdir?: string): boolean {
  const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
  return classifyPath(norm, workdir) === 'docs';
}

function stripPathspecPrefix(raw: string): string {
  let s = raw.trim().replace(/^['"]|['"]$/g, '');
  if (s.startsWith(':(')) {
    const close = s.indexOf(')');
    if (close >= 0) s = s.slice(close + 1);
  }
  s = s.replace(/^:(?:!|\^)/, '').replace(/^!/, '').replace(/^\^/, '').replace(/^\/+/, '');
  return s;
}

function matchesGlobOrPath(normFile: string, rawPattern: string): boolean {
  const pat = stripPathspecPrefix(rawPattern).replace(/\\/g, '/');
  if (!pat) return false;
  if (normFile === pat || normFile.startsWith(pat.endsWith('/') ? pat : `${pat}/`) ) return true;
  try { if (forbiddenPath([new Bun.Glob(pat.replace(/\/+$/, ''))], normFile)) return true; } catch { return true; }
  try {
    if (new Bun.Glob(pat).match(normFile)) return true;
    if (!pat.includes('/') && new Bun.Glob(pat).match(path.posix.basename(normFile))) return true;
  } catch { /* fall through */ }
  return false;
}

function isPathExcludedByManifest(file: string, manifest: Manifest | undefined): boolean {
  if (!manifest) return false;
  const norm = file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const fp = (manifest as Row).fetch_policy;
  if (fp && typeof fp === 'object' && Array.isArray(fp.forbid_paths)) {
    const forbid = fp.forbid_paths.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0);
    if (forbid.length) {
      try {
        const globs = forbid.map((p: string) => new Bun.Glob(stripPathspecPrefix(p).replace(/\/+$/, '')));
        if (forbiddenPath(globs, norm)) return true;
      } catch { return true; }
      if (forbid.some((p: string) => matchesGlobOrPath(norm, p))) return true;
    }
  }
  const ex = manifest.review_exclude as Row | undefined;
  if (!ex || typeof ex !== 'object') return false;
  if (ex.state !== 'active') return false;
  const kept = new Set<string>();
  for (const list of [ex.keep, ex.excerpt]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const raw = typeof item === 'string' ? item : (item && typeof item === 'object' && typeof item.path === 'string' ? item.path : '');
      const clean = stripPathspecPrefix(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
      if (clean) kept.add(clean);
    }
  }
  if (kept.has(norm)) return false;
  const patterns: string[] = [];
  for (const list of [ex.applied, ex.specs]) {
    if (!Array.isArray(list)) continue;
    for (const p of list) if (typeof p === 'string' && p.trim()) patterns.push(p);
  }
  return patterns.some(p => matchesGlobOrPath(norm, p));
}

const isPathExcludedByManifests = (file: string, manifests: readonly Manifest[]): boolean => manifests.some(m => isPathExcludedByManifest(file, m));

function prFileBlobs(workdir: string, mergeBase: string, commit: string): Map<string, { oldBlob: string; newBlob: string }> | null {
  const r = spawnSync('git', ['diff', '--raw', '--no-abbrev', '--no-renames', '-z', '--end-of-options', mergeBase, commit], {
    cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER,
  });
  if (r.status !== 0) return null;
  const tokens = (r.stdout ?? '').split('\0');
  const map = new Map<string, { oldBlob: string; newBlob: string }>();
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const meta = tokens[i]!;
    const file = tokens[i + 1]!;
    if (!meta || !file) continue;
    const parts = meta.trim().split(/\s+/);
    const oldBlob = (parts[2] ?? '').toLowerCase();
    const newBlob = (parts[3] ?? '').toLowerCase();
    if (!oldBlob || !newBlob || oldBlob === newBlob) continue;
    map.set(file.replace(/\\/g, '/'), { oldBlob, newBlob });
  }
  return map;
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const bytes: number[] = [];
  const inner = raw.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const nxt = inner[++i];
    if (nxt === undefined) break;
    if (nxt >= '0' && nxt <= '7' && i + 2 < inner.length && /^[0-7]{3}$/.test(inner.slice(i, i + 3))) {
      bytes.push(parseInt(inner.slice(i, i + 3), 8));
      i += 2;
    } else {
      const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
      bytes.push(esc[nxt] ?? nxt.charCodeAt(0));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffGitPath(headerLine: string): string | null {
  if (!headerLine.startsWith('diff --git ')) return null;
  const rest = headerLine.slice('diff --git '.length);
  if (rest.length < 5 || rest.length % 2 === 0) return null;
  const mid = (rest.length - 1) / 2;
  if (rest[mid] !== ' ') return null;
  const left = unquoteGitPath(rest.slice(0, mid));
  const right = unquoteGitPath(rest.slice(mid + 1));
  if (!left.startsWith('a/') || !right.startsWith('b/')) return null;
  const lp = left.slice(2).replace(/\\/g, '/');
  return lp === right.slice(2).replace(/\\/g, '/') ? lp : null;
}

function batchFilePatchIds(workdir: string, baseSha: string, commitSha: string, wantedFiles: readonly string[]): Map<string, string> | null {
  if (!wantedFiles.length) return new Map();
  const wanted = new Set(wantedFiles);
  const sections = new Map<string, string[]>();
  const CHUNK_SIZE = 100;
  for (let off = 0; off < wantedFiles.length; off += CHUNK_SIZE) {
    const slice = wantedFiles.slice(off, off + CHUNK_SIZE);
    // diff-guard-ok: bounded 100-pathspec chunks prevent ARG_MAX and large excluded-asset OOM
    const diff = spawnSync('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '-U0', '--no-ext-diff', '--no-color', '--no-textconv', '--binary', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--end-of-options', baseSha, commitSha, '--', ...slice], {
      cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER,
    });
    if (diff.status !== 0) return null;
    let curFile: string | null = null;
    let inHunk = false;
    for (const line of (diff.stdout ?? '').split('\n')) {
      if (line.startsWith('diff --git ')) {
        const parsed = parseDiffGitPath(line);
        curFile = parsed && wanted.has(parsed) ? parsed : null;
        inHunk = false;
        if (curFile) {
          const prev = sections.get(curFile);
          if (prev) prev.push(line); else sections.set(curFile, [line]);
        }
      } else if (curFile) {
        if (!inHunk) {
          if (line.startsWith('@@ ') || line === 'GIT binary patch' || line.startsWith('Binary files ')) inHunk = true;
          else if (/^(?:old|new) mode 100(?:644|755)$/.test(line)) continue;
          else if (/^(?:new|deleted) file mode 100755$/.test(line)) {
            sections.get(curFile)!.push(line.replace(/100755$/, '100644'));
            continue;
          }
        }
        sections.get(curFile)!.push(line);
      }
    }
  }
  const chunks: string[] = [];
  const idxToFile = new Map<string, string>();
  for (let i = 0; i < wantedFiles.length; i++) {
    const f = wantedFiles[i]!;
    const sec = sections.get(f);
    if (!sec) return null;
    const tag = String(i + 1).padStart(40, '0');
    idxToFile.set(tag, f);
    chunks.push(`commit ${tag}\n${sec.join('\n')}\n`);
  }
  const pid = spawnSync('git', ['patch-id', '--verbatim'], {
    cwd: workdir, encoding: 'utf8', input: chunks.join(''), timeout: 30_000, maxBuffer: GIT_MAX_BUFFER,
  });
  if (pid.status !== 0) return null;
  const out = new Map<string, string>();
  for (const line of (pid.stdout ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const f = idxToFile.get(parts[1]!);
    if (f) out.set(f, parts[0]!);
  }
  return out.size === wantedFiles.length ? out : null;
}

function uniqueMergeBaseLocal(workdir: string, baseRef: string, commit: string): string | null {
  const raw = gitOut(workdir, ['merge-base', '--all', '--end-of-options', baseRef, commit]);
  const bases = raw.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(s => SHA.test(s));
  return bases.length === 1 ? bases[0]! : null;
}

export interface NetPrChangeInput {
  workdir: string; baseRef: string; priorCommit?: string; expectedHead: string; expectedTree: string;
  priorTrees: ReadonlySet<string>; priorBlockers: readonly LedgerBlocker[];
  deferredOutsideIds?: ReadonlySet<string>; latestManifests: readonly Manifest[];
}

function resolvePriorReviewedCommit(workdir: string, latestMb: string, expectedHead: string, priorTrees: ReadonlySet<string>, hintCommit?: string): string | null {
  if (hintCommit && SHA.test(hintCommit) && hintCommit.toLowerCase() !== expectedHead.toLowerCase()) {
    const hTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${hintCommit}^{tree}`]).toLowerCase();
    if (SHA.test(hTree) && priorTrees.has(hTree)) {
      const anc = spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', hintCommit, expectedHead], { cwd: workdir, timeout: 30_000 });
      if (anc.status === 0) return hintCommit.toLowerCase();
    }
  }
  const raw = gitOut(workdir, ['rev-list', '--format=%H %T', '--end-of-options', `${latestMb}..${expectedHead}`]);
  for (const line of raw.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40})\s+([0-9a-f]{40})$/i.exec(line.trim());
    if (!m) continue;
    const sha = m[1]!.toLowerCase();
    const tree = m[2]!.toLowerCase();
    if (sha !== expectedHead.toLowerCase() && priorTrees.has(tree)) return sha;
  }
  const mbTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${latestMb}^{tree}`]).toLowerCase();
  if (SHA.test(mbTree) && priorTrees.has(mbTree) && latestMb !== expectedHead.toLowerCase()) return latestMb;
  return null;
}

function isBaseAttributedEdgeMerge(workdir: string, b0: string, pBlob: string, b1: string): boolean {
  if (b0 === b1) return false;
  if (/^0+$/.test(b0) || /^0+$/.test(b1)) return true;
  if (/^0+$/.test(pBlob)) return false;
  const cat = (sha: string) => { const r = spawnSync('git', ['cat-file', 'blob', sha], { cwd: workdir, timeout: 30_000, maxBuffer: GIT_MAX_BUFFER }); return r.status === 0 ? r.stdout : null; };
  const [buf0, bufP, buf1] = [cat(b0), cat(pBlob), cat(b1)];
  if (!buf0 || !bufP || !buf1) return true;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-merge3-'));
  try {
    const [fP, f0, f1] = [path.join(tmpDir, 'p'), path.join(tmpDir, '0'), path.join(tmpDir, '1')];
    fs.writeFileSync(fP, bufP); fs.writeFileSync(f0, buf0); fs.writeFileSync(f1, buf1);
    const m = spawnSync('git', ['merge-file', '-p', '-q', fP, f0, f1], { cwd: workdir, timeout: 30_000, maxBuffer: GIT_MAX_BUFFER });
    return m.status === 0 && Buffer.isBuffer(m.stdout) && m.stdout.equals(buf1);
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

/** Verify a real net non-excluded PR code change occurred since the prior pass (fail-closed on base merges, base absorptions, and mode-only edits). */
export function hasRealCodeChangeSincePriorPass(input: NetPrChangeInput): boolean {
  const { workdir, baseRef, priorCommit, expectedHead, expectedTree, priorTrees, priorBlockers, deferredOutsideIds, latestManifests } = input;
  if (!SHA.test(expectedHead) || !SHA.test(expectedTree) || priorTrees.size === 0) return false;
  if (priorTrees.has(expectedTree.toLowerCase())) return false;

  const latestMb = uniqueMergeBaseLocal(workdir, baseRef, expectedHead);
  if (!latestMb) return false;
  const resolvedPrior = resolvePriorReviewedCommit(workdir, latestMb, expectedHead, priorTrees, priorCommit);
  if (!resolvedPrior || resolvedPrior === expectedHead.toLowerCase()) return false;

  const priorMb = uniqueMergeBaseLocal(workdir, baseRef, resolvedPrior);
  if (!priorMb) return false;

  const priorPr = prFileBlobs(workdir, priorMb, resolvedPrior);
  const latestPr = prFileBlobs(workdir, latestMb, expectedHead);
  if (!priorPr || !latestPr) return false;

  const changedAll = new Set<string>();
  const changedCode = new Set<string>();
  const markChanged = (file: string) => { changedAll.add(file); if (!isDocPath(file, workdir)) changedCode.add(file); };
  const needPatchFiles: string[] = [];
  const edgeFiles: string[] = [];
  for (const file of new Set<string>([...priorPr.keys(), ...latestPr.keys()])) {
    if (isPathExcludedByManifests(file, latestManifests)) continue;
    const p = priorPr.get(file), l = latestPr.get(file);
    if (!p || !l) { if (priorMb === latestMb) markChanged(file); else edgeFiles.push(file); }
    else if (priorMb === latestMb) { if (p.oldBlob !== l.oldBlob || p.newBlob !== l.newBlob) markChanged(file); }
    else if (p.oldBlob !== l.oldBlob || p.newBlob !== l.newBlob) needPatchFiles.push(file);
  }
  if (edgeFiles.length > 0) {
    const between = prFileBlobs(workdir, resolvedPrior, expectedHead);
    if (!between) return false;
    for (const file of edgeFiles) {
      const b = between.get(file);
      if (!b) continue;
      const p = priorPr.get(file);
      if (p && isBaseAttributedEdgeMerge(workdir, p.oldBlob, p.newBlob, b.newBlob)) continue;
      markChanged(file);
    }
  }
  if (needPatchFiles.length > 0) {
    const priorPatchIds = batchFilePatchIds(workdir, priorMb, resolvedPrior, needPatchFiles);
    const latestPatchIds = batchFilePatchIds(workdir, latestMb, expectedHead, needPatchFiles);
    if (!priorPatchIds || !latestPatchIds) return false;
    for (const file of needPatchFiles) if (priorPatchIds.get(file) !== latestPatchIds.get(file)) markChanged(file);
  }

  const locatedBlockerFiles = new Set<string>();
  let hasPathlessBlocker = false;
  for (const b of priorBlockers) {
    const isDefOut = Boolean(deferredOutsideIds && ((b.key && deferredOutsideIds.has(b.key)) || (!b.key && deferredOutsideIds.has(b.id))));
    if (!b.locus) { hasPathlessBlocker = true; continue; }
    const f = b.locus.replace(/:\d+(?:[:-]\d+)*$/, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!f) { hasPathlessBlocker = true; continue; }
    if (isDefOut && !priorPr.has(f)) continue;
    if (isPathExcludedByManifests(f, latestManifests)) return false;
    locatedBlockerFiles.add(f);
  }
  for (const bf of locatedBlockerFiles) if (!changedAll.has(bf)) return false;
  if (hasPathlessBlocker || locatedBlockerFiles.size === 0) return changedCode.size > 0;
  return changedCode.size > 0 || [...locatedBlockerFiles].every(bf => isDocPath(bf, workdir) && changedAll.has(bf));
}
