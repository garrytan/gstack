import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLabOriginatedRecord } from './lab-provenance';
import { isGateFinding, isReopenedFinding } from './review-exact-head-clearing';
import { parsePassQualifiedLedgerId, positivePassNumber } from './review-ledger-id';

const VOICES_SKILLS = ['adversarial-review', 'codex-review'] as const;
const sameNonEmptyStr = (a: unknown, b: unknown): boolean => typeof a === 'string' && a.length > 0 && a === b;

export interface HydratedLedgerPassInfo {
  name?: string;
  judged?: boolean;
  judgedOk?: boolean;
  judgedFile?: string;
}

export interface PriorClosedFp<T> {
  finding: T;
  pass?: number;
  commit?: string;
  tree?: string;
  lab: boolean;
}

export function rowReviewedTree(r: Record<string, any>): string | undefined {
  const t = r.skill === 'review'
    ? (r.review_binding?.state === 'changed' ? r.review_binding?.start_wtree : (r.review_binding?.start_wtree ?? r.tree))
    : (r.review_binding?.start_wtree ?? r.wtree ?? r.tree);
  return typeof t === 'string' && t.length > 0 ? t : undefined;
}

export function voicesRowMatchesParentReview(
  row: Record<string, any>,
  loopRows: readonly Record<string, any>[],
  opts?: { requireDerivedFile?: string; requiredPass?: number; clearedPassNumbers?: ReadonlySet<number> },
): boolean {
  if (!VOICES_SKILLS.includes(row.skill)) return false;
  const rowPass = positivePassNumber(row.pass);
  if (opts?.requiredPass !== undefined && rowPass !== undefined && rowPass !== opts.requiredPass) return false;
  const matched = loopRows.filter(r => {
    if (r.skill !== 'review' || r.via !== row.via || isLabOriginatedRecord(r) !== isLabOriginatedRecord(row)) return false;
    const rp = positivePassNumber(r.pass);
    if ((opts?.requiredPass !== undefined && rp !== opts.requiredPass) || (rowPass !== undefined && rp !== rowPass)) return false;
    if (!sameNonEmptyStr(r.commit_full, row.commit_full)) return false;
    const reviewTree = rowReviewedTree(r);
    const rowStartTree = row.review_binding?.start_wtree;
    const sameReviewed = sameNonEmptyStr(reviewTree, rowStartTree ?? row.wtree ?? row.tree);
    const sameEnd = rowPass !== undefined && (!rowStartTree || sameNonEmptyStr(reviewTree, rowStartTree)) && (!row.wtree || sameNonEmptyStr(reviewTree, row.wtree)) && sameNonEmptyStr(r.review_binding?.end_wtree, row.review_binding?.end_wtree);
    return (sameReviewed || sameEnd) && (!opts?.requireDerivedFile || (r.status_source === 'derived' && r.findings_file === opts.requireDerivedFile && r.findings_from === opts.requireDerivedFile));
  });
  if (!matched.length) return false;
  if (!opts?.clearedPassNumbers) return true;
  if (rowPass === undefined && matched.some(r => { const rp = positivePassNumber(r.pass); return rp === undefined || !opts.clearedPassNumbers!.has(rp); })) return false;
  return matched.some(r => { const rp = positivePassNumber(r.pass); return rp !== undefined && opts.clearedPassNumbers!.has(rp); });
}

export function resolvedRowPassForVoiceSibling(
  row: Record<string, any>,
  hydratedDir: string | undefined,
  loopRows: readonly Record<string, any>[],
): number | undefined {
  const rp = positivePassNumber(row.pass);
  if (row.skill === 'review') return rp;
  if (!VOICES_SKILLS.includes(row.skill)) return undefined;
  if (rp !== undefined) return rp;
  const dm = hydratedDir ? /^p([1-9]\d*)(?:-voices)?$/.exec(hydratedDir) : null;
  if (dm) return Number(dm[1]);
  const passNums = [...new Set(loopRows.filter(r => r.skill === 'review').map(r => positivePassNumber(r.pass)).filter((n): n is number => n !== undefined))];
  const matched = passNums.filter(n => voicesRowMatchesParentReview(row, loopRows, { clearedPassNumbers: new Set([n]) }));
  return matched.length === 1 ? matched[0] : undefined;
}

export function isSamePassVoiceSibling<T>(
  row: Record<string, any>,
  closedEntry: PriorClosedFp<T> | undefined,
  loopRows: readonly Record<string, any>[],
): boolean {
  if (!closedEntry || !VOICES_SKILLS.includes(row.skill) || closedEntry.pass === undefined) return false;
  if (isLabOriginatedRecord(row) !== closedEntry.lab) return false;
  if (!sameNonEmptyStr(row.commit_full, closedEntry.commit)) return false;
  if (!sameNonEmptyStr(rowReviewedTree(row), closedEntry.tree)) return false;
  const rowPass = positivePassNumber(row.pass);
  if (rowPass !== undefined) return rowPass === closedEntry.pass;
  return voicesRowMatchesParentReview(row, loopRows, { clearedPassNumbers: new Set([closedEntry.pass]) });
}

export function rowHydratedFindingFile(row: Record<string, any>, loopRows: readonly Record<string, any>[]): string | undefined {
  if ((row.skill === 'review' || VOICES_SKILLS.includes(row.skill)) && row.status_source === 'derived') {
    if (typeof row.findings_file === 'string' && row.findings_file && row.findings_from === row.findings_file) {
      try { return fs.realpathSync(row.findings_file); } catch { return undefined; }
    }
    if (row.skill === 'review') return undefined;
  }
  const m = VOICES_SKILLS.includes(row.skill) && typeof row.findings_from === 'string' ? /^the pass (\d+) review row \((.+)\)$/.exec(row.findings_from) : null;
  if (m && voicesRowMatchesParentReview(row, loopRows, { requireDerivedFile: m[2]!, requiredPass: Number(m[1]) })) {
    try { return fs.realpathSync(m[2]!); } catch { return undefined; }
  }
  return undefined;
}

export function hydratedLedgerDirForRow(
  row: Record<string, any>,
  hydratedFile: string | undefined,
  loopRows: readonly Record<string, any>[],
  ledgerPasses: readonly HydratedLedgerPassInfo[],
  runDirReal?: string,
): string | undefined {
  if (!hydratedFile || !runDirReal) return undefined;
  const dir = path.basename(path.dirname(hydratedFile));
  if (path.dirname(hydratedFile) !== path.join(runDirReal, dir)) return undefined;
  let expectedDir: string | undefined;
  const rp = positivePassNumber(row.pass);
  if (row.skill === 'review') {
    expectedDir = rp !== undefined && dir === `p${rp}` ? dir : undefined;
  } else if (VOICES_SKILLS.includes(row.skill)) {
    const m = typeof row.findings_from === 'string' ? /^the pass (\d+) review row \((.+)\)$/.exec(row.findings_from) : null;
    if (m) expectedDir = dir === `p${Number(m[1])}` ? dir : undefined;
    else if (rp !== undefined) expectedDir = dir === `p${rp}-voices` ? dir : undefined;
    else {
      const vm = /^p([1-9]\d*)-voices$/.exec(dir);
      expectedDir = vm && voicesRowMatchesParentReview(row, loopRows, { clearedPassNumbers: new Set([Number(vm[1])]) }) ? dir : undefined;
    }
  }
  if (!expectedDir) return undefined;
  const matching = ledgerPasses.filter(p => p.name === expectedDir);
  if (matching.length !== 1) return undefined;
  const lp = matching[0]!;
  if (lp.judged === false || lp.judgedOk === false) return undefined;
  if (lp.judgedOk === true || lp.judgedFile !== undefined) {
    return lp.judgedFile === hydratedFile ? expectedDir : undefined;
  }
  return path.basename(hydratedFile) === 'judged.jsonl' ? expectedDir : undefined;
}

export function isVerifiedFoldedDuplicate(
  f: Record<string, any>,
  hydratedDir: string | undefined,
  hydratedLedgerId: string | undefined,
  rowFindings: readonly any[],
  ledgerBlockerKeys: ReadonlySet<string>,
  rowBlocksFn: (entry: Record<string, any>) => boolean,
  concreteIdFn: (entry: Record<string, any>) => string | undefined,
  requireTargetFp?: string,
): boolean {
  if (!hydratedDir || !hydratedLedgerId || ledgerBlockerKeys.has(hydratedLedgerId)) return false;
  const dupOf = typeof f.duplicate_of === 'string' ? f.duplicate_of.trim() : '';
  if (!dupOf || isReopenedFinding(f) || isGateFinding(f) || String(f.action ?? '').trim().toLowerCase() === 'open') return false;
  const dupTarget = parsePassQualifiedLedgerId(dupOf) ? (dupOf.startsWith(`${hydratedDir}/`) ? dupOf : '') : `${hydratedDir}/${dupOf}`;
  const fBlocks = rowBlocksFn(f) || f.blocking === true;
  if (!dupTarget || dupTarget === hydratedLedgerId || (fBlocks && !ledgerBlockerKeys.has(dupTarget))) return false;
  const matches = rowFindings.filter(t => {
    if (!t || typeof t !== 'object') return false;
    const tid = typeof t.id === 'string' ? t.id.trim() : '';
    if (!tid) return false;
    const norm = parsePassQualifiedLedgerId(tid) ? (tid.startsWith(`${hydratedDir}/`) ? tid : '') : `${hydratedDir}/${tid}`;
    return norm === dupTarget;
  });
  if (matches.length !== 1) return false;
  const t = matches[0]!;
  if (typeof t.duplicate_of === 'string' && t.duplicate_of.trim()) return false;
  if (typeof t.ledger_id === 'string' && t.ledger_id && t.ledger_id !== dupTarget) return false;
  if (fBlocks && (t.blocking === false || !rowBlocksFn(t))) return false;
  if (requireTargetFp && (concreteIdFn(t) !== requireTargetFp || (typeof t.action === 'string' && t.action !== 'open' && typeof f.action !== 'string'))) return false;
  return true;
}
