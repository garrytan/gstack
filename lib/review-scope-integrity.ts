/**
 * review-scope-integrity — dispatch ledger verification, raw-blocker vs claimed-clean
 * contradiction checks, and deduped dispatch accounting for gstack-review-scope
 * and gstack-review-read. Kept free of ship-receipt-patch / restamp / crew imports
 * so lib/review-scope.ts and doc generators retain a minimal import closure.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ledgerBlockers, quarantinedIds, readLedger, roleOf, verify, type LedgerBlocker } from './review-ledger';
import type { LedgerPass } from './review-scope';

const HEX_SHA = /^[0-9a-f]{40,64}$/i;

export interface LedgerIntegrityResult {
  ledger_verify_dirty: string[];
  diff_base_mismatch: string[];
}

/** Discover review-ledger.jsonl files under a run directory or explicit ledger list. */
export function discoverLedgers(runDir?: string, ledgerFiles: readonly string[] = []): string[] {
  const out = [...ledgerFiles];
  if (runDir && fs.existsSync(runDir)) {
    try {
      const found = (fs.readdirSync(runDir, { recursive: true }) as string[])
        .filter(p => path.basename(p) === 'review-ledger.jsonl')
        .sort()
        .map(p => path.join(runDir, p));
      out.push(...found);
    } catch { /* unreadable run dir */ }
  }
  return out;
}

export interface RawBlockerByPassResult {
  counts: Map<string, number>;
  dirty: Map<string, string>;
}

/** Map pass directory name (e.g. "p1") -> raw CRITICAL blocker count; unreadable/corrupt ledgers fail closed in dirty. */
export function ledgerRawBlockerCountByPass(files: readonly string[]): RawBlockerByPassResult {
  const counts = new Map<string, number>();
  const dirty = new Map<string, string>();
  for (const f of files) {
    const name = path.basename(path.dirname(path.resolve(f)));
    try {
      const n = ledgerBlockers(f).length;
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

  for (const row of eligible) {
    const bState = row.review_binding?.state;
    if (bState === 'uncaptured' || bState === 'changed') continue;
    if (row.skill === 'review' && row.pass !== undefined && row.pass !== null) {
      const key = String(row.pass);
      const prev = reviewByPass.get(key);
      if (!prev || bState === 'verified' || prev.review_binding?.state !== 'verified') {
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
    const isVoiceBlocker = (b: LedgerBlocker) => {
      const bare = (b.id ?? '').split('/').pop() ?? '';
      const role = bare ? roleOf(bare) : '';
      return role === 'outside-voice' || role === 'codex' || role === 'claude-voice' || role === 'voices';
    };
    const nativeBlockers = blockers.filter(b => !isVoiceBlocker(b));
    const voiceBlockers = blockers.filter(isVoiceBlocker);
    const voiceRows = allRunRows.filter(r =>
      r.skill === 'adversarial-review'
      && (String(r.pass) === passNum
        || (Array.isArray(r.findings) && r.findings.some((f: any) => typeof f?.ledger_id === 'string' && f.ledger_id.startsWith(`p${passNum}/`)))));
    const voiceRecorded = voiceRows.some(r => !isClaimedCleanRow(r) && (Number(r.issues_found ?? 0) > 0 || Number(r.critical ?? 0) > 0 || (Array.isArray(r.findings) && r.findings.length > 0)));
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
        if (isClaimedCleanRow(vr)) {
          conflicts.push(`pass p${passNum}: claimed clean adversarial-review row contradicts ${voiceBlockers.length} raw voice blocker(s) in its dispatch ledger`);
        }
      }
    }
  }
  return conflicts;
}

function isWholePrPassShape(r: Record<string, any>, mergeBase: string | null, mergeBaseOf?: (commit: string) => string | null): boolean {
  if (!r || r.via !== 'ship' || r.skill !== 'review') return false;
  if (r.completed !== true) return false;
  if (r.scope === 'scoped' || r.scope === 'fix-range') return false;
  if (r.range_base == null) return true;
  if (typeof r.range_base !== 'string') return false;
  const rb = r.range_base.toLowerCase();
  if (mergeBase && rb === mergeBase.toLowerCase()) return true;
  const commit = typeof r.commit_full === 'string' && HEX_SHA.test(r.commit_full) ? r.commit_full.toLowerCase() : null;
  if (commit && mergeBaseOf) {
    const rowMb = mergeBaseOf(commit);
    if (rowMb && rb === rowMb.toLowerCase()) return true;
  }
  return false;
}

export function isVerifiedWholePrRow(r: Record<string, any>, mergeBase: string | null, mergeBaseOf?: (commit: string) => string | null): boolean {
  if (!isWholePrPassShape(r, mergeBase, mergeBaseOf)) return false;
  const st = r.review_binding?.state;
  return st === 'verified' || st === 'incomplete';
}

/**
 * True when an earlier completed whole-PR review pass covers mergeBase..targetCommit.
 * Also accepts Step 9.4 fix-first Pass 1 rows (review_binding.state === 'changed') when
 * start_wtree matches targetCommit^{tree} and targetCommit is at or before commit_full.
 */
export function hasCoveringWholePrPass(
  rows: readonly Record<string, any>[],
  targetCommit: string,
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
  treeOf?: (commit: string) => string | null,
  mergeBaseOf?: (commit: string) => string | null,
): boolean {
  const target = targetCommit.toLowerCase();
  let targetTree: string | null | undefined;
  const resolveTargetTree = () => {
    if (targetTree === undefined) targetTree = treeOf?.(target)?.toLowerCase() ?? null;
    return targetTree;
  };
  return rows.some(r => {
    if (!isWholePrPassShape(r, mergeBase, mergeBaseOf)) return false;
    const commit = typeof r.commit_full === 'string' ? r.commit_full.toLowerCase() : '';
    if (!HEX_SHA.test(commit)) return false;
    const st = r.review_binding?.state;
    if (st === 'verified' || st === 'incomplete') {
      return commit === target || isAncestor(target, commit);
    }
    if (st === 'changed') {
      const startWtree = typeof r.review_binding?.start_wtree === 'string' ? r.review_binding.start_wtree.toLowerCase() : '';
      if (!HEX_SHA.test(startWtree)) return false;
      const tTree = resolveTargetTree();
      if (!tTree || startWtree !== tTree) return false;
      return commit === target || isAncestor(target, commit);
    }
    return false;
  });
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
    const hasPassManifest = fs.existsSync(path.join(passDir, 'pass-manifest.json'));
    if (!hasRendered && !hasOutput) {
      dirty.push(`${passName}: empty or program-only dispatch ledger (no rendered briefs or collected outputs)`);
      continue;
    }
    const syntheticInMemoryOutputsOnly = v.briefs === 0 && !hasPassManifest && hasOutput
      && v.rows.filter(r => r.kind === 'OUTPUT' && r.status === 'MISMATCH').every(r =>
        r.detail.includes('output_file_unrecorded')
        && !r.detail.includes('output_file_missing')
        && !r.detail.includes('merged_unreadable')
        && !r.detail.includes('merged_lines=')
        && !r.detail.includes('merged_line_from_other_output')
        && !r.detail.includes('merged_count_differs')
        && !r.detail.includes('unavailable_output_has_findings')
        && !r.detail.includes('merged_line_differs'));
    for (const row of v.rows) {
      if (row.kind === 'JUDGE' && (row.status === 'MISMATCH' || row.status === 'REJECTED')) {
        const hasHardTamper = row.status === 'REJECTED'
          || /\b(judge_merged_not_collected|judged_changed_since_judge|merged_rows_not_collected|judged_or_merged_unreadable|rerun_rejects)\b/.test(row.detail);
        if (hasHardTamper || !syntheticInMemoryOutputsOnly) {
          dirty.push(`${passName}: JUDGE ${row.status} (${row.detail})`);
        }
      } else if (row.kind === 'FETCH' && row.status === 'VIOLATION') {
        dirty.push(`${passName}: FETCH VIOLATION (${row.reader})`);
      } else if (row.kind === 'OUTSIDE' && row.status === 'SAME_FAMILY') {
        dirty.push(`${passName}: OUTSIDE SAME_FAMILY (${row.reader})`);
      } else if (row.kind === 'DIFF_BASE' && row.status === 'MISMATCH') {
        diffMismatch.push(`${passName}: ${row.reader} ${row.detail}`);
      }
    }
    const needsCleanVerify = v.briefs > 0 || hasPassManifest || !syntheticInMemoryOutputsOnly;
    if (needsCleanVerify && !v.clean && !dirty.some(d => d.startsWith(`${passName}:`)) && !diffMismatch.some(d => d.startsWith(`${passName}:`))) {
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
