/**
 * review-scope-integrity — dispatch ledger verification, raw-blocker vs claimed-clean
 * contradiction checks, and deduped dispatch accounting for gstack-review-scope
 * and gstack-review-read. Kept free of ship-receipt-patch / restamp / crew imports
 * so lib/review-scope.ts and doc generators retain a minimal import closure.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ledgerBlockers, quarantinedIds, readLedger, roleOf, verify, type LedgerBlocker } from './review-ledger';
import { hasCoveringWholePrPass, isVerifiedWholePrRow } from './review-row-coverage';
export { hasCoveringWholePrPass, isVerifiedWholePrRow };
import type { LedgerPass } from './review-scope';

const HEX_SHA = /^[0-9a-f]{40,64}$/i;

export function coversReviewSnapshot(file: string, snapshot: string, since: number): boolean {
  if (!HEX_SHA.test(snapshot)) return false;
  const events = readLedger(file);
  if (!(Date.parse(String(events[0]?.at)) >= since)) return false;
  const rendered = new Map<string, boolean>();
  for (const event of events) {
    const reader = String(event.reader);
    if (event.event === 'rendered') {
      const tree = 'review_wtree' in event ? event.review_wtree : String(event.tree ?? '').split(' ')[0];
      rendered.set(reader, tree === snapshot && Date.parse(String(event.at)) >= since);
    }
    if (event.event === 'output' && rendered.get(reader) && event.review === true && event.tree_ok !== false && !event.unavailable) return true;
  }
  return false;
}

export interface LedgerIntegrityResult {
  ledger_verify_dirty: string[];
  diff_base_mismatch: string[];
}

/** True when passDir holds a valid --audit-only pass-manifest.json (every reader is an audit prompt_file with no review role). */
export function isAuditOnlyPassDir(passDir: string): boolean {
  const mf = path.join(passDir, 'pass-manifest.json');
  if (!fs.existsSync(mf)) return false;
  try {
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    return m?.version === 1
      && Array.isArray(m.readers) && m.readers.length > 0
      && m.readers.every((r: any) => r && typeof r.prompt_file === 'string' && r.prompt_file.length > 0 && !r.role);
  } catch {
    return false;
  }
}

/** True when a ledger belongs to an --audit-only pass directory and records no review rendered/output events (e.g. Step 14.5 fetch-sweep only). */
export function isAuditOnlyLedger(file: string): boolean {
  const passDir = path.dirname(path.resolve(file));
  if (!isAuditOnlyPassDir(passDir)) return false;
  try {
    const events = readLedger(file);
    return !events.some(e => e.event === 'rendered' || e.event === 'output');
  } catch {
    return false;
  }
}

/** Discover review-ledger.jsonl files under a run directory or explicit ledger list (excluding audit-only sweep ledgers). */
export function discoverLedgers(runDir?: string, ledgerFiles: readonly string[] = []): string[] {
  const out = [...ledgerFiles];
  if (runDir && fs.existsSync(runDir)) {
    try {
      const found = (fs.readdirSync(runDir, { recursive: true }) as string[])
        .filter(p => path.basename(p) === 'review-ledger.jsonl')
        .sort()
        .map(p => path.join(runDir, p))
        .filter(f => !isAuditOnlyLedger(f));
      out.push(...found);
    } catch { /* unreadable run dir */ }
  }
  return out;
}

export interface RawBlockerByPassResult {
  counts: Map<string, number>;
  dirty: Map<string, string>;
}

function isVoiceBlocker(b: LedgerBlocker): boolean {
  const bare = (b.id ?? '').split('/').pop() ?? '';
  const role = b.reader ? roleOf(b.reader) : (bare ? roleOf(bare) : '');
  return role === 'outside-voice' || role === 'codex' || role === 'claude-voice' || role === 'voices'
    || role === 'adversarial-native' || role === 'adversarial' || role === 'targeted';
}

function voiceBlockerRecorded(
  passNum: string,
  voiceBlockers: readonly LedgerBlocker[],
  allRows: readonly Record<string, any>[],
): { voiceRows: Record<string, any>[]; recorded: boolean } {
  const voiceRows = allRows.filter(r =>
    r.skill === 'adversarial-review'
    && (String(r.pass) === passNum
      || (Array.isArray(r.findings) && r.findings.some((f: any) => typeof f?.ledger_id === 'string' && f.ledger_id.startsWith(`p${passNum}/`)))));
  const recorded = voiceRows.some(r => !isClaimedCleanRow(r) && (Number(r.issues_found ?? 0) > 0 || Number(r.critical ?? 0) > 0 || (Array.isArray(r.findings) && r.findings.length > 0)))
    || (voiceBlockers.length > 0 && voiceBlockers.every(b => allRows.some(r => !isClaimedCleanRow(r) && Array.isArray(r.findings) && r.findings.some((f: any) => f?.ledger_id === b.id || f?.ledger_id === `p${passNum}/${b.id}`))));
  return { voiceRows, recorded };
}

/** Map pass directory name (e.g. "p1") -> raw CRITICAL blocker count attributable to Step 9 review rows; unreadable/corrupt ledgers fail closed in dirty. */
export function ledgerRawBlockerCountByPass(files: readonly string[], rows?: readonly Record<string, any>[]): RawBlockerByPassResult {
  const counts = new Map<string, number>();
  const dirty = new Map<string, string>();
  for (const f of files) {
    const name = path.basename(path.dirname(path.resolve(f)));
    try {
      const blockers = ledgerBlockers(f);
      let n = blockers.length;
      if (rows) {
        const m = /^p(\d+)$/.exec(name);
        if (m) {
          const nativeBlockers = blockers.filter(b => !isVoiceBlocker(b));
          const voiceBlockers = blockers.filter(isVoiceBlocker);
          const { recorded } = voiceBlockers.length ? voiceBlockerRecorded(m[1]!, voiceBlockers, rows) : { recorded: false };
          n = nativeBlockers.length + (recorded ? 0 : voiceBlockers.length);
        }
      }
      counts.set(name, (counts.get(name) ?? 0) + n);
    } catch (e: any) {
      dirty.set(name, String(e?.message ?? e ?? 'unreadable ledger'));
    }
  }
  return { counts, dirty };
}

/** Extract deduped non-voided, non-quarantined dispatched roles from one ledger file. */
export function ledgerDispatchedRoles(ledger: string): string[] {
  const events = readLedger(ledger);
  const gone = quarantinedIds(events);
  const seen = new Set<string>();
  const roles: string[] = [];
  for (const e of events) {
    if (e.event !== 'output' || typeof e.reader !== 'string') continue;
    if (e.tree_ok === false || e.unavailable) continue;
    const ids = Array.isArray(e.ids) ? (e.ids as string[]) : [];
    if (ids.length > 0 && ids.every(id => gone.has(id))) continue;
    const reader = String(e.reader);
    if (seen.has(reader)) continue;
    seen.add(reader);
    roles.push(roleOf(reader));
  }
  return roles;
}

/**
 * Count dispatches without inflating on duplicate incomplete / uncaptured /
 * fresh --start review rows for the same pass. When ledgers record outputs,
 * ledger outputs are the source of truth for dispatched passes.
 */
export function countDedupedDispatches(
  rows: readonly Record<string, any>[],
  inRun: (r: Record<string, any>) => boolean,
  dispatchSkills: readonly string[],
  rowDispatches: (row: Record<string, any>) => Array<{ role: string; bytes: number | null }>,
  ledgerPasses: readonly LedgerPass[],
): { dispatches?: Record<string, number>; est_input_tokens?: number } {
  const byRole: Record<string, number> = {};
  let bytes = 0;
  let measured = false;

  const eligible = rows.filter(r => inRun(r) && dispatchSkills.includes(r.skill));
  const reviewByPass = new Map<string, Record<string, any>>();
  const keptRows: Record<string, any>[] = [];

  const rank = (r: Record<string, any>): number => {
    const st = r.review_binding?.state;
    if (st === 'verified') return 3;
    if (st === 'changed' && r.completed === true) return 2;
    if (st !== 'changed' && r.completed === true) return 1;
    return 0;
  };
  for (const row of eligible) {
    const bState = row.review_binding?.state;
    if (bState === 'uncaptured') continue;
    if (bState === 'changed' && row.completed !== true) continue;
    if (row.skill === 'review' && row.pass !== undefined && row.pass !== null) {
      const key = String(row.pass);
      const prev = reviewByPass.get(key);
      if (!prev || rank(row) >= rank(prev)) {
        reviewByPass.set(key, row);
      }
      continue;
    }
    keptRows.push(row);
  }
  keptRows.push(...reviewByPass.values());

  let rowDispatchCount = 0;
  for (const row of keptRows) {
    for (const d of rowDispatches(row)) {
      rowDispatchCount++;
      byRole[d.role] = (byRole[d.role] ?? 0) + 1;
      if (d.bytes !== null) { bytes += d.bytes; measured = true; }
    }
  }
  const ledgerRoles = ledgerPasses.flatMap(p => p.dispatchedRoles ?? []);
  if (rowDispatchCount > 0 && ledgerRoles.length > 0) {
    const ledgerCounts: Record<string, number> = {};
    for (const role of ledgerRoles) ledgerCounts[role] = (ledgerCounts[role] ?? 0) + 1;
    for (const role of Object.keys(byRole)) {
      if (ledgerCounts[role] !== undefined && byRole[role]! > ledgerCounts[role]!) {
        byRole[role] = ledgerCounts[role]!;
      }
    }
  }

  return {
    ...(Object.keys(byRole).length ? { dispatches: byRole } : {}),
    ...(measured ? { est_input_tokens: Math.round(bytes / 4) } : {}),
  };
}

function isClaimedCleanRow(r: Record<string, any>): boolean {
  const hasFindings = Array.isArray(r.findings) && r.findings.length > 0;
  return r.status_source === 'claimed'
    && r.status === 'clean'
    && Number(r.issues_found ?? 0) === 0
    && Number(r.critical ?? 0) === 0
    && !hasFindings;
}

/** Detect status_source="claimed" clean review/voice rows contradicting raw blockers in their pass ledger. */
export function claimedCleanConflicts(
  passes: readonly Record<string, any>[],
  ledgers: readonly (readonly LedgerBlocker[])[],
  ledgerPasses: readonly LedgerPass[],
  allRunRows: readonly Record<string, any>[] = passes,
): string[] {
  const conflicts: string[] = [];
  for (let i = 0; i < ledgerPasses.length; i++) {
    const blockers = ledgers[i] ?? [];
    if (!blockers.length) continue;
    const p = ledgerPasses[i]!;
    const m = /^p(\d+)$/.exec(p.name ?? '');
    if (!m) continue;
    const passNum = m[1]!;
    const nativeBlockers = blockers.filter(b => !isVoiceBlocker(b));
    const voiceBlockers = blockers.filter(isVoiceBlocker);
    const { voiceRows, recorded: voiceRecorded } = voiceBlockerRecorded(passNum, voiceBlockers, allRunRows);
    for (const r of passes.filter(r => String(r.pass) === passNum)) {
      if (!isClaimedCleanRow(r)) continue;
      if (nativeBlockers.length > 0) {
        conflicts.push(`pass p${passNum}: claimed clean row (issues_found=0, critical=0) contradicts ${nativeBlockers.length} raw blocker(s) in its dispatch ledger`);
      } else if (voiceBlockers.length > 0 && !voiceRecorded) {
        conflicts.push(`pass p${passNum}: claimed clean row (issues_found=0, critical=0) contradicts ${voiceBlockers.length} raw voice blocker(s) with no adversarial-review row recording them`);
      }
    }
    if (voiceBlockers.length > 0) {
      for (const vr of voiceRows) {
        if (!isClaimedCleanRow(vr)) continue;
        const srcRaw = typeof vr.source === 'string' && vr.source.trim()
          ? vr.source.trim().toLowerCase()
          : typeof vr.reader === 'string' && vr.reader.trim()
            ? vr.reader.trim().toLowerCase()
            : '';
        if (srcRaw) {
          const own = voiceBlockers.filter(b => {
            const bare = (b.id ?? '').split('/').pop() ?? '';
            const role = b.reader ? roleOf(b.reader) : (bare ? roleOf(bare) : '');
            if (srcRaw === 'adversarial-native' || srcRaw === 'adversarial' || srcRaw === 'native') return role === 'adversarial-native' || role === 'adversarial';
            if (srcRaw === 'outside-voice' || srcRaw === 'outside' || srcRaw === 'codex' || srcRaw === 'claude-voice' || srcRaw === 'voices') return role === 'outside-voice' || role === 'codex' || role === 'claude-voice' || role === 'voices';
            return role === srcRaw;
          });
          if (own.length > 0) {
            conflicts.push(`pass p${passNum}: claimed clean adversarial-review row (${srcRaw}) contradicts ${own.length} raw voice blocker(s) in its dispatch ledger`);
          }
        } else if (!voiceRecorded) {
          conflicts.push(`pass p${passNum}: claimed clean adversarial-review row contradicts ${voiceBlockers.length} raw voice blocker(s) in its dispatch ledger`);
        }
      }
    }
  }
  return conflicts;
}

/**
 * Inspect dispatch ledgers for dirty verification (e.g. empty/program-only ledgers,
 * judge_merged_not_collected, fetch violations, same-family outside voice) and
 * DIFF_BASE mismatches against promised full / read-only passes.
 */
export function inspectLedgerIntegrity(
  files: readonly string[],
  rows: readonly Record<string, any>[],
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
  treeOf?: (commit: string) => string | null,
  mergeBaseOf?: (commit: string) => string | null,
): LedgerIntegrityResult {
  const dirty: string[] = [];
  const diffMismatch: string[] = [];
  const reviewRows = rows.filter(r => r && r.via === 'ship' && r.skill === 'review');

  for (const file of files) {
    const resolved = path.resolve(file);
    const passDir = path.dirname(resolved);
    const passName = path.basename(passDir);
    try {
      ledgerBlockers(file);
    } catch (e: any) {
      dirty.push(`${passName}: unreadable or tampered ledger (${String(e?.message ?? e)})`);
      continue;
    }
    const events = readLedger(file);
    const v = verify(file);
    const hasRendered = v.briefs > 0 || events.some(e => e.event === 'rendered');
    const hasOutput = events.some(e => e.event === 'output');
    if (!hasRendered && !hasOutput) {
      if (isAuditOnlyPassDir(passDir)) {
        for (const row of v.rows) {
          if (row.kind === 'FETCH' && row.status === 'VIOLATION') {
            dirty.push(`${passName}: FETCH VIOLATION (${row.reader})`);
          }
        }
        continue;
      }
      dirty.push(`${passName}: empty or program-only dispatch ledger (no rendered briefs or collected outputs)`);
      continue;
    }
    for (const row of v.rows) {
      if (row.kind === 'JUDGE' && (row.status === 'MISMATCH' || row.status === 'REJECTED')) {
        dirty.push(`${passName}: JUDGE ${row.status} (${row.detail})`);
      } else if (row.kind === 'FETCH' && row.status === 'VIOLATION') {
        dirty.push(`${passName}: FETCH VIOLATION (${row.reader})`);
      } else if (row.kind === 'OUTSIDE' && row.status === 'SAME_FAMILY') {
        dirty.push(`${passName}: OUTSIDE SAME_FAMILY (${row.reader})`);
      } else if (row.kind === 'DIFF_BASE' && row.status === 'MISMATCH') {
        diffMismatch.push(`${passName}: ${row.reader} ${row.detail}`);
      }
    }
    if (!v.clean && !dirty.some(d => d.startsWith(`${passName}:`)) && !diffMismatch.some(d => d.startsWith(`${passName}:`))) {
      const bad = v.rows.filter(r => !['MATCH', 'OK', 'VOIDED', 'UNAVAILABLE', 'SUPERSEDED', 'CLEAN', 'PARTIAL', 'RESOLVED', 'AGREES'].includes(r.status)).slice(0, 2);
      dirty.push(`${passName}: verify dirty (${bad.map(b => `${b.kind} ${b.reader} ${b.status}`).join(', ') || (v.briefs === 0 ? 'no rendered briefs in dispatched pass' : 'unverified')})`);
    }

    const passMatch = /^p(\d+)$/.exec(passName);
    const matchingRow = passMatch ? reviewRows.filter(r => String(r.pass) === passMatch[1]).at(-1) : undefined;
    for (const e of events) {
      if (e.event !== 'rendered') continue;
      const role = typeof e.role === 'string' ? e.role : roleOf(String(e.reader ?? ''));
      if (role === 'fix-check') continue;
      const db = typeof e.diff_base === 'string' && HEX_SHA.test(e.diff_base) ? e.diff_base.toLowerCase() : null;
      const mb = (typeof e.merge_base === 'string' && HEX_SHA.test(e.merge_base) ? e.merge_base.toLowerCase() : null) ?? mergeBase?.toLowerCase() ?? null;
      if (!db || !mb || db === mb) continue;
      if (e.read_only === true) {
        diffMismatch.push(`${passName}/${String(e.reader)}: read-only final review used diff_base=${db.slice(0, 12)} instead of merge_base=${mb.slice(0, 12)}`);
        continue;
      }
      if (role === 'targeted') {
        diffMismatch.push(`${passName}/${String(e.reader)}: targeted reader used diff_base=${db.slice(0, 12)} instead of merge_base=${mb.slice(0, 12)}`);
        continue;
      }
      if (matchingRow && matchingRow.range_base == null) {
        diffMismatch.push(`${passName}/${String(e.reader)}: ledger used narrowed diff_base=${db.slice(0, 12)} (!= merge_base ${mb.slice(0, 12)}) while review-log row claimed range_base=null`);
        continue;
      }
      if (!hasCoveringWholePrPass(reviewRows, db, mb, isAncestor, treeOf, mergeBaseOf)) {
        diffMismatch.push(`${passName}/${String(e.reader)}: narrowed diff_base=${db.slice(0, 12)} has no earlier verified whole-PR pass covering ${mb.slice(0, 12)}..${db.slice(0, 12)}`);
      }
    }
  }

  return { ledger_verify_dirty: dirty, diff_base_mismatch: diffMismatch };
}
