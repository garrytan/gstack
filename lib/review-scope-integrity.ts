/**
 * review-scope-integrity — dispatch ledger verification, raw-blocker vs claimed-clean
 * contradiction checks, deduped dispatch accounting, and live gstack-review-read
 * coverage verification for gstack-review-scope summary and gstack-ship-receipt write.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeSlug, slugFromEnvironment } from './bin-context';
import { dispositionedOn, gateKey, readGateDispositions, ruledOn, showDispositioned } from './gate-dispositions';
import { prOutsideDiffChecker, reviewFreshness, rulingGap, withCollectedFindings } from './review-evidence';
import { ledgerBlockers, quarantinedIds, readLedger, roleOf, verify, type LedgerBlocker } from './review-ledger';
import { readRuledNotes } from './ruled-notes';
import { runScriptSync } from './script-invocation';
import { resolveBaseBranch } from './ship-policy';
import { baseMergeOnly } from './ship-receipt-patch';
import { resolveStateRoot } from './state-root';
import type { LedgerPass } from './review-scope';
import { spawnSync } from './spawn-sync';

const HEX_SHA = /^[0-9a-f]{40,64}$/i;

export interface LedgerIntegrityResult {
  ledger_verify_dirty: string[];
  diff_base_mismatch: string[];
}

export interface LiveCoverageResult {
  ok: true;
  reviewedTree: string;
  reviewedCommit?: string;
}

export type LiveCoverageVerdict =
  | LiveCoverageResult
  | { ok: false; code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE'; message: string };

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

/** Map pass directory name (e.g. "p1") -> raw CRITICAL blocker count from its ledger. */
export function ledgerRawBlockerCountByPass(files: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const f of files) {
    const name = path.basename(path.dirname(path.resolve(f)));
    try {
      const n = ledgerBlockers(f).length;
      map.set(name, (map.get(name) ?? 0) + n);
    } catch { /* skip unreadable */ }
  }
  return map;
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

function isVerifiedWholePrRow(r: Record<string, any>, mergeBase: string | null): boolean {
  if (!r || r.via !== 'ship' || r.skill !== 'review') return false;
  if (r.completed !== true) return false;
  if (r.scope === 'scoped' || r.scope === 'fix-range') return false;
  const st = r.review_binding?.state;
  if (st !== 'verified' && st !== 'incomplete') return false;
  if (r.range_base == null) return true;
  if (mergeBase && typeof r.range_base === 'string' && r.range_base.toLowerCase() === mergeBase.toLowerCase()) return true;
  return false;
}

function hasCoveringWholePrPass(
  rows: readonly Record<string, any>[],
  targetCommit: string,
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
): boolean {
  const target = targetCommit.toLowerCase();
  return rows.some(r => {
    if (!isVerifiedWholePrRow(r, mergeBase)) return false;
    const commit = typeof r.commit_full === 'string' ? r.commit_full.toLowerCase() : '';
    if (!HEX_SHA.test(commit)) return false;
    return commit === target || isAncestor(target, commit);
  });
}

/**
 * Inspect dispatch ledgers for dirty verification (e.g. judge_merged_not_collected,
 * fetch violations, same-family outside voice) and DIFF_BASE mismatches against
 * promised full / read-only passes.
 */
export function inspectLedgerIntegrity(
  files: readonly string[],
  rows: readonly Record<string, any>[],
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
): LedgerIntegrityResult {
  const dirty: string[] = [];
  const diffMismatch: string[] = [];
  const reviewRows = rows.filter(r => r && r.via === 'ship' && r.skill === 'review');

  for (const file of files) {
    const passName = path.basename(path.dirname(path.resolve(file)));
    const events = readLedger(file);
    const v = verify(file);
    const syntheticInMemoryOutputsOnly = v.briefs === 0
      && v.rows.filter(r => r.kind === 'OUTPUT' && r.status === 'MISMATCH').every(r =>
        r.detail.includes('output_file_unrecorded')
        && !r.detail.includes('output_file_missing')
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
    if (v.briefs > 0 && !v.clean && !dirty.some(d => d.startsWith(`${passName}:`)) && !diffMismatch.some(d => d.startsWith(`${passName}:`))) {
      const bad = v.rows.filter(r => !['MATCH', 'OK', 'VOIDED', 'UNAVAILABLE', 'SUPERSEDED', 'CLEAN', 'PARTIAL', 'RESOLVED', 'AGREES'].includes(r.status)).slice(0, 2);
      dirty.push(`${passName}: verify dirty (${bad.map(b => `${b.kind} ${b.reader} ${b.status}`).join(', ') || 'unverified'})`);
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
      if (!hasCoveringWholePrPass(reviewRows, db, mb, isAncestor)) {
        diffMismatch.push(`${passName}/${String(e.reader)}: narrowed diff_base=${db.slice(0, 12)} has no earlier verified whole-PR pass covering ${mb.slice(0, 12)}..${db.slice(0, 12)}`);
      }
    }
  }

  return { ledger_verify_dirty: dirty, diff_base_mismatch: diffMismatch };
}

function openBlockersClearedBy(row: Record<string, any>, cleared: ReadonlySet<string>): boolean {
  if (!cleared.size || !Array.isArray(row.findings) || !row.findings.length) return false;
  const openCritical = row.findings.filter((f: any) =>
    f && typeof f === 'object' && f.severity === 'CRITICAL' && f.blocking !== false && f.advisory !== true
    && f.action !== 'fixed' && f.action !== 'auto-fixed' && f.action !== 'false-positive');
  return openCritical.length > 0 && openCritical.every((f: any) => typeof f.fingerprint === 'string' && cleared.has(f.fingerprint));
}

function rowCoversHeadViaClearedRulings(row: Record<string, any>, headTree: string | undefined, cleared: ReadonlySet<string>): boolean {
  if (!headTree || !cleared.size) return false;
  if (row.completed !== true) return false;
  const rowTree = typeof row.tree === 'string' ? row.tree.toLowerCase() : '';
  if (rowTree !== headTree) return false;
  const st = row.review_binding?.state;
  if (st !== 'verified' && st !== 'incomplete') return false;
  if (row.review_freshness?.status !== 'UNVERIFIED') return false;
  return openBlockersClearedBy(row, cleared);
}

/** Find the newest CURRENT non-scoped full review row covering HEAD and the full mergeBase..HEAD range. */
export function findCurrentFullReviewRow(
  rows: readonly Record<string, any>[],
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
  opts: { headTree?: string; clearedFingerprints?: ReadonlySet<string> } = {},
): { row: Record<string, any> | null; reason?: string } {
  const reviewRows = rows.filter(r => r && r.via === 'ship' && r.skill === 'review');
  if (!reviewRows.length) return { row: null, reason: 'no via:ship review rows exist for this branch in gstack-review-read' };
  const headTree = opts.headTree && HEX_SHA.test(opts.headTree) ? opts.headTree.toLowerCase() : undefined;
  const cleared = opts.clearedFingerprints ?? new Set<string>();
  const current = reviewRows.filter(r =>
    r.scope !== 'scoped' && r.scope !== 'fix-range'
    && (r.review_freshness?.status === 'CURRENT' || rowCoversHeadViaClearedRulings(r, headTree, cleared)));
  if (!current.length) {
    // Allow a HEAD-bound review-fix-check row whose findings are clean or cleared when backed by an earlier verified whole-PR pass.
    const hasWholePr = reviewRows.some(r => isVerifiedWholePrRow(r, mergeBase));
    if (hasWholePr && headTree) {
      const fixCheckAtHead = rows.filter(r =>
        r && r.via === 'ship' && r.skill === 'review-fix-check'
        && typeof r.tree === 'string' && r.tree.toLowerCase() === headTree
        && (r.review_freshness?.status === 'CURRENT' || rowCoversHeadViaClearedRulings(r, headTree, cleared)));
      if (fixCheckAtHead.length) return { row: fixCheckAtHead.at(-1)! };
    }
    const latest = reviewRows.at(-1)!;
    const status = latest.review_freshness?.status ?? 'UNKNOWN';
    const why = latest.review_freshness?.reason ?? 'not CURRENT';
    return { row: null, reason: `no CURRENT full review covers HEAD (newest review row is ${status}: ${why})` };
  }
  for (let i = current.length - 1; i >= 0; i--) {
    const row = current[i]!;
    if (row.range_base == null || (mergeBase && typeof row.range_base === 'string' && row.range_base.toLowerCase() === mergeBase.toLowerCase())) {
      return { row };
    }
    if (typeof row.range_base === 'string' && HEX_SHA.test(row.range_base) && hasCoveringWholePrPass(reviewRows, row.range_base, mergeBase, isAncestor)) {
      return { row };
    }
  }
  return { row: null, reason: 'CURRENT review row only covered a narrowed range_base with no earlier verified whole-PR pass from the merge base' };
}

/**
 * Cross-check live gstack-review-read rows at write time so stale reviews,
 * scoped-only checks, unreviewed product commits, and hand-composed inline
 * --review-loop JSON can never pass gstack-ship-receipt write.
 */
/**
 * In-process equivalent of bin/gstack-review-read for fast review-log loading
 * inside gstack-ship-receipt without spawning nested bash + bun runtimes.
 */
export function readLiveReviewRows(repoRoot: string, base?: string): Record<string, any>[] | null {
  try {
    const rev = spawnSync('git', ['rev-parse', 'HEAD', 'HEAD^{tree}', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
    if (rev.status !== 0) return null;
    const lines = (rev.stdout ?? '').trim().split(/\r?\n/);
    const tree = (lines[1] ?? '').trim();
    const rawBranch = (lines[2] ?? '').trim();
    const branch = (rawBranch && rawBranch !== 'HEAD' ? sanitizeSlug(rawBranch.replace(/\//g, '-')) : 'unknown') || 'unknown';
    const stateRoot = resolveStateRoot();
    const slug = slugFromEnvironment(stateRoot, repoRoot, { scope: 'repository' });
    const logFile = path.join(stateRoot, 'projects', slug, `${branch}-reviews.jsonl`);
    if (!fs.existsSync(logFile)) return [];
    const recs = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => {
      try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null; }
      catch { return null; }
    });
    withCollectedFindings(recs.filter((r): r is Record<string, any> => r !== null));
    const dirty = (spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 }).stdout ?? '').trim();
    let now = tree || 'unknown';
    if (dirty) {
      const wtreeBin = path.resolve(import.meta.dir, '..', 'bin', 'gstack-wtree');
      const wr = runScriptSync(wtreeBin, ['--review'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
      now = (wr.status === 0 ? (wr.stdout ?? '').trim() : '') || 'unknown';
    }
    let dispositions: ReturnType<typeof readGateDispositions> = [];
    try { dispositions = readGateDispositions(repoRoot); } catch { /* none */ }
    let rulings: ReturnType<typeof readRuledNotes> = [];
    try { rulings = readRuledNotes(repoRoot); } catch { /* none */ }
    let resolvedBase: string | undefined;
    const getBase = () => (resolvedBase ??= (base?.trim() || (rawBranch && rawBranch !== 'HEAD'
      ? (spawnSync('git', ['config', '--get', `branch.${rawBranch}.gh-merge-base`], { cwd: repoRoot, encoding: 'utf8', timeout: 5_000 }).stdout ?? '').trim()
      : '') || resolveBaseBranch(repoRoot)));
    let baseMerged: ((rec: any, wtree: string) => any) | undefined;
    if (now && now !== 'unknown' && recs.some(r => r && [r.wtree, r.review_binding?.end_wtree].some(w => typeof w === 'string' && w !== now))) {
      const targetBase = getBase();
      const merges = new Map<string, any>();
      baseMerged = (rec, wtree) => {
        const key = `${rec.commit_full} ${wtree}`;
        if (!merges.has(key)) merges.set(key, baseMergeOnly(repoRoot, targetBase, rec.commit_full, wtree, now));
        return merges.get(key);
      };
    }
    let outsideChecker: ((rec: any) => any) | undefined;
    if (recs.some(r => r && Array.isArray(r.findings) && r.findings.some((f: any) => f && f.action === 'deferred' && f.locus === 'outside' && !f.gate && !f.gate_id))) {
      const targetBase = getBase();
      const checkers = new Map<string, any>();
      outsideChecker = rec => {
        const commit = typeof rec.commit_full === 'string' ? rec.commit_full : '';
        if (!checkers.has(commit)) checkers.set(commit, prOutsideDiffChecker(repoRoot, targetBase, commit || undefined));
        return checkers.get(commit);
      };
    }
    const out: Record<string, any>[] = [];
    for (const rec of recs) {
      if (!rec) continue;
      delete rec.review_freshness;
      delete rec.gate_dispositions;
      delete rec.ruled_notes;
      for (const f of Array.isArray(rec.findings) ? rec.findings : []) if (f && typeof f === 'object') delete f.disposition;
      const closed = dispositionedOn(repoRoot, rec, dispositions);
      const ruled = ruledOn(repoRoot, rec, rulings);
      const ruledSet = new Set(ruled.map(n => n.finding));
      const gatedSet = new Set(closed.map(d => gateKey(d.finding, d.gate_id)));
      const hasEmptyPrDiff = outsideChecker?.(rec);
      const freshness = reviewFreshness(rec, now, ruledSet, gatedSet, baseMerged, hasEmptyPrDiff);
      const gap = freshness?.status === 'UNVERIFIED' ? rulingGap(rec, ruledSet, gatedSet, hasEmptyPrDiff) : undefined;
      if (freshness) rec.review_freshness = gap ? { ...freshness, reason: `${freshness.reason}: ${gap}` } : freshness;
      if (ruled.length) rec.ruled_notes = ruled.map(n => n.approval);
      showDispositioned(rec, closed);
      out.push(rec);
    }
    return out;
  } catch {
    return null;
  }
}

export function checkLiveReviewCoverage(opts: {
  repoRoot: string;
  base: string;
  head: string;
  headTree: string | undefined;
  rows: readonly Record<string, any>[] | null;
  loopRaw: Record<string, unknown> | undefined;
  clearedFingerprints?: ReadonlySet<string>;
}): LiveCoverageVerdict {
  if (!opts.rows) {
    return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: 'gstack-review-read failed while verifying CURRENT review coverage for HEAD' };
  }
  const baseName = opts.base.replace(/^origin\//, '');
  const mbRes = spawnSync('git', ['merge-base', `origin/${baseName}`, opts.head], { cwd: opts.repoRoot, encoding: 'utf8', timeout: 15_000 });
  const mergeBase = mbRes.status === 0 ? (mbRes.stdout ?? '').trim().toLowerCase() : null;
  const isAncestor = (anc: string, desc: string) =>
    spawnSync('git', ['merge-base', '--is-ancestor', anc, desc], { cwd: opts.repoRoot, timeout: 15_000 }).status === 0;

  const found = findCurrentFullReviewRow(opts.rows, mergeBase, isAncestor, {
    headTree: opts.headTree,
    clearedFingerprints: opts.clearedFingerprints,
  });
  if (!found.row) {
    return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: found.reason ?? 'no CURRENT full review covers HEAD' };
  }
  const rowTree = typeof found.row.tree === 'string' && HEX_SHA.test(found.row.tree) ? found.row.tree.toLowerCase() : undefined;
  const headTree = opts.headTree && HEX_SHA.test(opts.headTree) ? opts.headTree.toLowerCase() : undefined;
  const declaredTree = typeof opts.loopRaw?.reviewed_tree === 'string' && HEX_SHA.test(opts.loopRaw.reviewed_tree)
    ? opts.loopRaw.reviewed_tree.toLowerCase()
    : undefined;
  if (declaredTree && headTree && declaredTree !== headTree && (!rowTree || declaredTree !== rowTree)) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
      message: `--review-loop reviewed_tree (${declaredTree.slice(0, 12)}) does not match HEAD tree (${headTree.slice(0, 12)})`,
    };
  }
  return {
    ok: true,
    reviewedTree: headTree ?? rowTree ?? '',
    ...(typeof found.row.commit_full === 'string' ? { reviewedCommit: found.row.commit_full } : {}),
  };
}
