/**
 * review-exact-head-clearing — verified exact-head full-pass clearing of prior-pass
 * unrecorded blockers, built directly on canonical review-pass, review-ledger,
 * review-slices, and review-stages contracts (including split pN/ + pN-voices/ runs).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAuthoritativeForChannel } from './lab-provenance';
import {
  CLEAN_STATUS, SHA, ZERO_COUNT_KEYS, collapseVerifiedCleanPassRowsInPlace,
  dedupeVerifiedCleanPassRows, fileHasReopenedOrGate, gitOut, hasRealCodeChangeSincePriorPass,
  hasZeroBlockersInFindingsFile, isEnforcedGateFinding, isGateFinding, isOpenFindingEntry,
  isPathExcludedByManifests, isRealInside, isReopenedFinding, isVerifiedCleanPassRow, isVerifiedDerivedZeroBlockerRow,
  isZeroCount, mergedFileHasReopenedOrGate, parseTreeSha, resolveSafeFile, rowTimeMs,
  sha256Bytes, strictPass, validScope, type Row,
} from './review-clean-row-dedupe';
import { familyOf, unprovenCoverage } from './outside-voice-record';
import { checkReviewedTree, promptHash } from './review-brief-check';
import { readJsonl } from './headless-artifacts';
import { canonicalPath, classifyLedgerEvents, quarantinedIds, rank, readLedger, roleOf, verify, type LedgerBlocker, type LedgerEvent } from './review-ledger';
import { parsePassQualifiedLedgerId, positivePassNumber } from './review-ledger-id';
import type { Manifest, PassReader } from './review-pass';
import { verifySlices } from './review-slices';
import { isWorkdirClean, type ReviewStagesReport } from './review-stages-validate';
import { runDiffScope } from './diff-scope';
import { collectCommit } from './review-collect';
import { classifyDiff, classifyPath, depthOfCommitInput, scanNumbers, SCOPED_RANGE_LINES } from './review-depth';
import { targetedClasses } from './review-targeted';
import { isSecurityClassFinding, isSecurityLedgerId } from './review-trailer-clearing';
import { isSecurityFinding } from './security-findings';
import { runScriptSync } from './script-invocation';
import { isUnavailable } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';
import { reviewPolicy } from './ship-policy-review';
import { spawnSync } from './spawn-sync';

export { collapseVerifiedCleanPassRowsInPlace, dedupeVerifiedCleanPassRows, isEnforcedGateFinding, isGateFinding, isReopenedFinding, isVerifiedCleanPassRow };

const NON_REVIEW_LOOP_SKILLS = new Set(['review-fix-check', 'review-late-defer', 'adversarial-review', 'edge-case-audit', 'codex-review']);
const PASS_BEARING_EVENTS = new Set(['rendered', 'sent', 'output']);
const OUTSIDE_VOICE_BASE = new Set(['outside-voice', 'outside']);

function resolveBaseRef(root: string, base: string): string | null {
  const branch = base.replace(/^origin\//, '');
  const ref = gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${branch}^{commit}`])
    || gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`]);
  return SHA.test(ref) ? ref.toLowerCase() : null;
}

function uniqueMergeBase(root: string, baseRef: string, head: string): string | null {
  const bases = gitOut(root, ['merge-base', '--all', '--end-of-options', baseRef, head]).split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(s => SHA.test(s));
  return bases.length === 1 ? bases[0]! : null;
}

function resolveCommit(root: string, ref: unknown): string | null {
  if (typeof ref !== 'string') return null;
  const t = ref.trim();
  if (!t || t.startsWith('-') || !/^[0-9a-f]{7,64}$/i.test(t)) return null;
  const oid = gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${t}^{commit}`]);
  return SHA.test(oid) ? oid.toLowerCase() : null;
}

const safeRealpath = (p: string): string | null => { try { return fs.realpathSync(p); } catch { return null; } };

interface PassFileEntry { idx: number; indices: number[]; file: string; canonical: string; dirName: string; passNum: number; isVoices: boolean }
interface LoadedEntry { entry: PassFileEntry; manifest: Manifest; events: LedgerEvent[]; folder: string; ledgerReal: string; passKey: string; vRows?: readonly { kind: string; reader: string; status: string }[] }

function parsePassDir(file: string): { dirName: string; passNum: number; isVoices: boolean } | null {
  const dirName = path.basename(path.dirname(path.resolve(file)));
  const m = /^p([1-9]\d*)(-voices)?$/.exec(dirName);
  return m ? { dirName, passNum: Number(m[1]!), isVoices: Boolean(m[2]) } : null;
}

function readManifestSafe(mPath: string): Manifest | null {
  try {
    const raw = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1 || !Array.isArray(raw.readers)) return null;
    for (const r of raw.readers) {
      if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.reader !== 'string') return null;
      if ((r.checklists !== undefined && !Array.isArray(r.checklists)) || (r.classes !== undefined && !Array.isArray(r.classes))) return null;
    }
    return raw as Manifest;
  } catch { return null; }
}

const activeManifestReaders = (m: Manifest): PassReader[] => m.readers.filter(r => !r.prompt_file && !r.quarantined && !r.superseded_by);
const normalizedReaderExclude = (r: PassReader): string => {
  const sl = (r as Row).slice;
  const raw = sl && typeof sl === 'object' ? (typeof sl.base?.exclude === 'string' ? sl.base.exclude : '') : r.exclude;
  return typeof raw === 'string' ? raw.trim() : '';
};
const ledgerReaderName = (reader: string): string => /^(.+)#[2-9]\d*$/.exec(reader)?.[1] ?? reader;
const readerRoleKey = (r: PassReader): string => (r.role === 'specialist' && r.name
  ? `specialist/${r.name}`
  : (r.role ?? (r.reader.startsWith('specialist/') ? r.reader.replace(/#\d+(?:\/\d+)?$/, '') : roleOf(r.reader))));

function supersededEventIndices(evs: readonly LedgerEvent[], vRows?: readonly { kind: string; reader: string; status: string }[]): Set<number> {
  const cl = classifyLedgerEvents(evs);
  const supBriefs = new Set((vRows ?? []).filter(r => r.kind === 'BRIEF' && r.status === 'SUPERSEDED').map(r => r.reader));
  const skip = new Set<number>();
  for (const ep of cl.episodes) {
    const isSup = ep.quarantined
      || ep.refusalRetried
      || (ep.cancelValid && !ep.lateAfterCancel && ep.next < evs.length)
      || (ep.blockedValid && !ep.lateAfterBlocked && cl.episodes.some(q => q.at > ep.at && q.reader === ep.reader && q.clean))
      || supBriefs.has(ep.label);
    if (!isSup) continue;
    skip.add(ep.at);
    for (const s of ep.sent) skip.add(s.i);
    for (const o of ep.outputs) skip.add(o.i);
  }
  for (const [idx, out] of cl.outputs) {
    if (out.quarantined || out.kind === 'superseded_quarantined' || out.kind === 'superseded_refusal' || out.kind === 'superseded_unavailable' || out.kind === 'voided_replaced') {
      skip.add(idx);
    }
  }
  return skip;
}

function renderedExcludeDigest(evs: LedgerEvent[]): { ok: boolean; digest: string } {
  const qEvs = supersededEventIndices(evs);
  const digests = new Set<string>();
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    if (e.event === 'rendered' && !qEvs.has(i)) digests.add(typeof e.exclude === 'string' ? e.exclude : '');
  }
  return digests.size <= 1 ? { ok: true, digest: [...digests][0] ?? '' } : { ok: false, digest: '' };
}

function manifestPassKey(m: Manifest, ledgerExcludeDigest: string): string {
  const ex = m.review_exclude as Row | undefined;
  const fp = (m as Row).fetch_policy;
  const forbid = Array.isArray(fp?.forbid_paths) ? [...fp.forbid_paths].map(String).sort() : [];
  const isAbsentOrEmptyNone = ex === undefined || ex === null || (
    typeof ex === 'object' && !Array.isArray(ex) && ex.state === 'none'
    && !ex.digest
    && (!Array.isArray(ex.applied) || ex.applied.length === 0)
    && (!Array.isArray(ex.specs) || ex.specs.length === 0)
    && (!Array.isArray(ex.keep) || ex.keep.length === 0)
    && (!Array.isArray(ex.excerpt) || ex.excerpt.length === 0)
  );
  const exNorm = isAbsentOrEmptyNone
    ? { state: 'none' }
    : (ex && typeof ex === 'object' && !Array.isArray(ex)
      ? {
        state: ex.state ?? '',
        applied: Array.isArray(ex.applied) ? [...ex.applied].map(String).sort() : [],
        specs: Array.isArray(ex.specs) ? [...ex.specs].map(String).sort() : [],
        keep: Array.isArray(ex.keep) ? [...ex.keep].map(String).sort() : [],
        excerpt: Array.isArray(ex.excerpt) ? [...ex.excerpt].map(String).sort() : [],
        digest: typeof ex.digest === 'string' ? ex.digest : '',
      }
      : { raw: ex });
  return JSON.stringify({ ex: exNorm, forbid, ledgerExcludeDigest });
}

const validPassTag = (entry: PassFileEntry, tag: unknown): boolean =>
  typeof tag === 'string' && (tag === entry.dirName || (entry.isVoices && tag === `p${entry.passNum}`));

function loadPassEntry(entry: PassFileEntry, runDirReal: string, baseName: string): LoadedEntry | null {
  const ledgerReal = isRealInside(entry.file, runDirReal, true);
  if (!ledgerReal) return null;
  const folder = path.dirname(ledgerReal);
  const mPath = isRealInside(path.join(folder, 'pass-manifest.json'), runDirReal, true);
  if (!mPath) return null;
  const m = readManifestSafe(mPath);
  if (!m || m.citation || !validPassTag(entry, m.pass)) return null;
  if (typeof m.ledger !== 'string' || isRealInside(m.ledger, runDirReal, true) !== ledgerReal) return null;
  if (typeof m.out !== 'string' || isRealInside(m.out, runDirReal, false) !== folder) return null;
  if (typeof m.base !== 'string' || m.base.replace(/^origin\//, '') !== baseName) return null;
  let evs: LedgerEvent[];
  try { evs = readLedger(ledgerReal); } catch { return null; }
  if (!evs.length) return null;
  const exRec = renderedExcludeDigest(evs);
  if (!exRec.ok) return null;
  return { entry, manifest: m, events: evs, folder, ledgerReal, passKey: manifestPassKey(m, exRec.digest) };
}

function collectReaderExcludes(readers: readonly PassReader[]): Map<string, string> | null {
  const map = new Map<string, string>();
  for (const r of readers) {
    const key = readerRoleKey(r);
    const val = normalizedReaderExclude(r);
    const prev = map.get(key);
    if (prev !== undefined && prev !== val) return null;
    map.set(key, val);
  }
  return map;
}

const normChecklist = (c: string): string => (c === 'cross-cutting' ? 'red-team' : c);

function exclusionsCompatible(
  priorPassKeys: readonly string[], priorReaderExcludes: ReadonlyMap<string, string>, priorCov: PassCoverage,
  latestPassKeys: readonly string[], latestReaderExcludes: ReadonlyMap<string, string>, latestCov: PassCoverage,
): boolean {
  if (!priorPassKeys.length || !latestPassKeys.length) return false;
  const latestKeySet = new Set(latestPassKeys);
  if (latestKeySet.size !== 1 || priorPassKeys.some(pk => pk !== [...latestKeySet][0])) return false;
  const coversEx = (latestEx: string | undefined, priorEx: string) => latestEx !== undefined && (latestEx === priorEx || latestEx === '');
  const checklistEx = (raw: string): string | undefined => {
    const c = normChecklist(raw);
    if (c === 'red-team') {
      return latestReaderExcludes.get('red-team')
        ?? (latestCov.batchedChecklists.has('red-team') ? latestReaderExcludes.get('specialist-batched') : latestReaderExcludes.get('specialist/red-team'));
    }
    return latestCov.batchedChecklists.has(c) && latestReaderExcludes.has('specialist-batched')
      ? latestReaderExcludes.get('specialist-batched') : latestReaderExcludes.get(`specialist/${c}`);
  };
  for (const [role, priorEx] of priorReaderExcludes) {
    const direct = latestReaderExcludes.get(role);
    if (direct !== undefined) {
      if (!coversEx(direct, priorEx)) return false;
      if (role === 'specialist-batched') {
        for (const c of priorCov.batchedChecklists) if (!latestCov.batchedChecklists.has(c) && !coversEx(checklistEx(c), priorEx)) return false;
      } else if (role === 'adversarial-native') {
        for (const c of priorCov.adversarialChecklists) if (!latestCov.adversarialChecklists.has(c) && !coversEx(checklistEx(c), priorEx)) return false;
      }
      continue;
    }
    if (role.startsWith('specialist/')) {
      const name = normChecklist(role.slice('specialist/'.length));
      if (!coversEx(checklistEx(name), priorEx)) return false;
      continue;
    }
    if (role === 'specialist-batched' && priorCov.batchedChecklists.size > 0) {
      for (const c of priorCov.batchedChecklists) if (!coversEx(checklistEx(c), priorEx)) return false;
      continue;
    }
    return false;
  }
  return true;
}

interface PassCoverage {
  roles: Set<string>; checklists: Set<string>; batchedChecklists: Set<string>; fullProfileBatchedChecklists: Set<string>;
  adversarialChecklists: Set<string>; fullProfileAdversarialChecklists: Set<string>;
  targetedClasses: Set<string>; auditReaders: Set<string>; outsideDocsOnly: boolean; fullProfileRoles: Set<string>;
}
const emptyCoverage = (): PassCoverage => ({
  roles: new Set(), checklists: new Set(), batchedChecklists: new Set(), fullProfileBatchedChecklists: new Set(),
  adversarialChecklists: new Set(), fullProfileAdversarialChecklists: new Set(),
  targetedClasses: new Set(), auditReaders: new Set(), outsideDocsOnly: false, fullProfileRoles: new Set(),
});

function foldExecutedReaderCoverage(cov: PassCoverage, r: PassReader, renderedEv: LedgerEvent | undefined, mode: 'require' | 'provide'): void {
  const rk = readerRoleKey(r);
  cov.roles.add(rk);
  const ledgerProfile = typeof renderedEv?.brief_profile === 'string' ? renderedEv.brief_profile : undefined;
  const manifestFull = r.brief_profile !== 'light-reliability';
  const ledgerFull = ledgerProfile !== 'light-reliability';
  const isFullProfile = mode === 'require' ? (manifestFull || ledgerFull) : (manifestFull && ledgerFull);
  if (isFullProfile) cov.fullProfileRoles.add(rk);
  if (r.role === 'specialist-batched' && Array.isArray(r.checklists)) {
    for (const c of r.checklists) { const s = normChecklist(String(c)); cov.checklists.add(s); cov.batchedChecklists.add(s); if (isFullProfile) cov.fullProfileBatchedChecklists.add(s); }
  }
  if (r.role === 'adversarial-native' && Array.isArray(r.checklists)) {
    for (const c of r.checklists) { const s = normChecklist(String(c)); cov.adversarialChecklists.add(s); if (isFullProfile) cov.fullProfileAdversarialChecklists.add(s); }
  }
  if (r.role === 'specialist' && r.name) cov.checklists.add(normChecklist(r.name));
  const rClasses = Array.isArray(r.classes) ? r.classes.map(String) : [];
  const eClasses = Array.isArray(renderedEv?.classes) ? renderedEv.classes.map(String) : null;
  const effectiveClasses = mode === 'require'
    ? [...new Set([...rClasses, ...(eClasses ?? [])])]
    : (eClasses !== null ? rClasses.filter(x => eClasses.includes(x)) : rClasses);
  for (const c of effectiveClasses) cov.targetedClasses.add(c);
  if (rk === 'outside-voice') {
    const manifestDocs = r.docs_only === true;
    const ledgerDocs = renderedEv?.brief_scope === 'docs';
    if (mode === 'require' ? (manifestDocs && ledgerDocs) : (manifestDocs || ledgerDocs)) cov.outsideDocsOnly = true;
  }
}

function foldPriorAuditOrRejectUnmanifested(cov: PassCoverage, evs: LedgerEvent[], manifested: ReadonlySet<string>): boolean {
  const qEvs = supersededEventIndices(evs);
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    if (qEvs.has(i) || (e.event !== 'rendered' && e.event !== 'output') || typeof e.reader !== 'string' || manifested.has(e.reader)) continue;
    const baseReader = e.reader.replace(/#\d+\/\d+$/, '');
    if (baseReader.startsWith('audit/')) { cov.auditReaders.add(baseReader); continue; }
    return false;
  }
  return true;
}

function latestCoversPriorCoverage(prior: PassCoverage, latest: PassCoverage): boolean {
  if (!prior.roles.size || !latest.roles.size || (!prior.outsideDocsOnly && latest.outsideDocsOnly)) return false;
  const checklistCovered = (raw: string) => { const c = normChecklist(raw); return latest.checklists.has(c) || (c === 'red-team' && latest.roles.has('red-team')); };
  const fullChecklistCovered = (raw: string) => { const c = normChecklist(raw); return latest.fullProfileBatchedChecklists.has(c) || latest.fullProfileRoles.has(`specialist/${c}`) || (c === 'red-team' && latest.fullProfileRoles.has('red-team')); };
  for (const role of prior.roles) {
    if (role === 'specialist-batched') {
      if (!prior.batchedChecklists.size || ![...prior.batchedChecklists].every(checklistCovered)) return false;
    } else if (role.startsWith('specialist/')) {
      if (!checklistCovered(role.slice('specialist/'.length))) return false;
    } else if (!latest.roles.has(role)) return false;
  }
  for (const c of prior.checklists) if (!checklistCovered(c)) return false;
  for (const c of prior.adversarialChecklists) if (!latest.adversarialChecklists.has(c) && !checklistCovered(c)) return false;
  for (const c of prior.fullProfileAdversarialChecklists) if (!latest.fullProfileAdversarialChecklists.has(c) && !fullChecklistCovered(c)) return false;
  for (const cls of prior.targetedClasses) if (!latest.targetedClasses.has(cls)) return false;
  for (const audit of prior.auditReaders) if (!latest.auditReaders.has(audit)) return false;
  for (const fullRole of prior.fullProfileRoles) {
    if (fullRole === 'specialist-batched') {
      if (!prior.fullProfileBatchedChecklists.size || ![...prior.fullProfileBatchedChecklists].every(fullChecklistCovered)) return false;
    } else if (fullRole.startsWith('specialist/')) {
      if (!fullChecklistCovered(fullRole.slice('specialist/'.length))) return false;
    } else if (!latest.fullProfileRoles.has(fullRole)) return false;
  }
  return true;
}

function verifiedPassArtifacts(evs: LedgerEvent[], folder: string, vRows?: readonly { kind: string; reader: string; status: string }[]): { ok: boolean; judgedFiles: string[]; mergedFiles: string[] } {
  const fail = { ok: false, judgedFiles: [], mergedFiles: [] };
  const qIds = quarantinedIds(evs);
  const byJudged = new Map<string, LedgerEvent>();
  for (const e of evs) {
    if (e.event !== 'judge') continue;
    if (typeof e.judged !== 'string' || !e.judged) return fail;
    byJudged.set(path.resolve(e.judged), e);
  }
  const judgedFiles: string[] = [];
  const mergedSet = new Set<string>();
  const judgedMergedSet = new Set<string>();
  for (const [jf, e] of byJudged) {
    if (e.ok !== true || typeof e.judged_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(e.judged_sha256)) return fail;
    const safeJ = isRealInside(jf, folder, true);
    if (!safeJ) return fail;
    try { if (promptHash(fs.readFileSync(safeJ, 'utf8')) !== e.judged_sha256.toLowerCase()) return fail; } catch { return fail; }
    judgedFiles.push(safeJ);
    const mfRaw = typeof e.merged === 'string' && e.merged ? e.merged : path.join(folder, 'merged.jsonl');
    const hasMergedIds = Array.isArray(e.merged_ids) && e.merged_ids.length > 0;
    if (hasMergedIds || fs.existsSync(mfRaw)) {
      const safeM = isRealInside(mfRaw, folder, true);
      if (!safeM) return fail;
      mergedSet.add(safeM);
      judgedMergedSet.add(safeM);
    }
  }
  const qEvs = supersededEventIndices(evs, vRows);
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    if (e.event !== 'output' || qEvs.has(i)) continue;
    if (typeof e.merged !== 'string' || !e.merged) continue;
    const activeIds = Array.isArray(e.ids) ? e.ids.filter((id: unknown) => typeof id !== 'string' || !qIds.has(id)) : [];
    const hasIds = activeIds.length > 0;
    if (!hasIds && !fs.existsSync(e.merged)) continue;
    const safeOutM = isRealInside(e.merged, folder, true);
    if (!safeOutM) return fail;
    mergedSet.add(safeOutM);
    if (hasIds && !judgedMergedSet.has(safeOutM)) return fail;
  }
  return { ok: true, judgedFiles, mergedFiles: [...mergedSet] };
}

function checkOutsideVoiceOutputEvents(evs: LedgerEvent[], executedReaders: ReadonlySet<string>, vRows?: readonly { kind: string; reader: string; status: string }[]): boolean {
  const expected = [...executedReaders].filter(r => OUTSIDE_VOICE_BASE.has(roleOf(r)));
  if (!expected.length) return true;
  const qEvs = supersededEventIndices(evs, vRows);
  const byReader = new Map<string, LedgerEvent>();
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    if (e.event === 'output' && !qEvs.has(i) && typeof e.reader === 'string' && executedReaders.has(e.reader)) byReader.set(e.reader, e);
  }
  for (const r of expected) {
    const o = byReader.get(r);
    if (!o || o.review !== true || (typeof o.unavailable === 'string' && o.unavailable.trim())) return false;
    const p = o.outside && typeof o.outside === 'object' ? o.outside as Row : null;
    if (!p || p.reported || typeof p.model !== 'string' || !p.model.trim() || typeof p.family !== 'string' || !p.family.trim()) return false;
    if (unprovenCoverage({ model: p.model, family: p.family, native_family: typeof p.native_family === 'string' ? p.native_family : undefined }) !== undefined) return false;
    if (typeof p.native_model === 'string' && p.native_model.trim() && familyOf(p.native_model) !== p.native_family) return false;
  }
  return true;
}

export interface NarrowRecheckAnchor {
  anchorHead: string;
  anchorTree: string;
  rangeChangedPaths: Set<string>;
  rangeRuntimeLines: number;
  numbersChangedSinceAnchor: boolean;
}

const BIN_DIR = path.resolve(import.meta.dir, '..', 'bin');

function gateTagCountBetween(workdir: string, fromCommit: string, toCommit: string): number | null {
  const g = runScriptSync(path.join(BIN_DIR, 'gstack-gate-diff'), [fromCommit, '--head', toCommit, '--format', 'summary'], {
    cwd: workdir, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (g.status !== 0) return null;
  const m = /GATE_SUMMARY: .*?tagged=\{([^}]*)\}/.exec(g.stdout ?? '');
  if (!m) return null;
  return m[1]!.split(',').reduce((n, kv) => n + (Number(kv.split(':')[1]) || 0), 0);
}

function scopeOfRange(workdir: string, args: string[]): Record<string, string> {
  const r = runDiffScope(args, { cwd: workdir, env: process.env });
  const s: Record<string, string> = {};
  for (const l of (r.stdout ?? '').split('\n')) {
    const m = /^(SCOPE_[A-Z_]+)=(.*)$/.exec(l);
    if (m) s[m[1]!] = m[2]!;
  }
  if (r.exitCode !== 0 && !s.SCOPE_ERROR) s.SCOPE_ERROR = `exit ${r.exitCode}`;
  return s;
}

const hasNarrowChecklist = (cov: PassCoverage, name: string): boolean =>
  cov.checklists.has(name) || cov.adversarialChecklists.has(name);

function verifyNarrowRecheckAnchor(
  workdir: string, baseRef: string, mergeBase: string, expectedHead: string, manifest: Manifest,
): NarrowRecheckAnchor | null {
  const mRow = manifest as Row;
  if (manifest.next !== 'scoped' || mRow.narrow_recheck !== true || mRow.voices_only === true) return null;
  const anchorHead = resolveCommit(workdir, mRow.range_base);
  if (!anchorHead || anchorHead === expectedHead) return null;
  if (resolveCommit(workdir, manifest.diff_base) !== anchorHead) return null;
  if (resolveCommit(workdir, mRow.merge_base) !== mergeBase) return null;
  if (spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', anchorHead, expectedHead], { cwd: workdir, timeout: 30_000 }).status !== 0) return null;
  const anchorTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${anchorHead}^{tree}`]).toLowerCase();
  if (!SHA.test(anchorTree)) return null;
  const anchorBase = uniqueMergeBase(workdir, baseRef, anchorHead);
  if (!anchorBase || anchorBase !== mergeBase) return null;

  const planLines = Array.isArray(manifest.plan_lines) ? manifest.plan_lines.map(String) : [];
  if (planLines.some(l => /^REVIEW_CLASS:\s*gate\b/.test(l) || /^REVIEW_DEPTH:\s*full\b/.test(l) || (/^REVIEW_DEPTH:/.test(l) && /\bdeclared\b/.test(l)))) return null;

  const baseSha = resolveCommit(workdir, baseRef);
  const loadedPolicy = baseSha ? loadPolicyAt(workdir, baseSha, baseRef) : null;
  const review = reviewPolicy(loadedPolicy && !isUnavailable(loadedPolicy) ? loadedPolicy.policy : null);
  const riskPaths = review.risk_paths.length ? { riskPaths: review.risk_paths } : {};
  const revEx = mRow.review_exclude as Row | undefined;
  const excluded = new Set<string>(Array.isArray(revEx?.applied) ? revEx.applied.map(String) : []);
  const exOpt = excluded.size ? { excluded } : {};
  const kept = <T,>(rec: Record<string, T>) => (excluded.size ? Object.fromEntries(Object.entries(rec).filter(([p]) => !excluded.has(p))) : rec);

  const whole = collectCommit(workdir, mergeBase, expectedHead);
  if (whole.errors.length) return null;
  const wholeGate = gateTagCountBetween(workdir, mergeBase, expectedHead);
  if (wholeGate === null || wholeGate > 0) return null;
  const wholeScope = scopeOfRange(workdir, [mergeBase, '--head', expectedHead]);
  const wholeDepth = depthOfCommitInput({ ...whole, scope: wholeScope, gateTagged: wholeGate, ...riskPaths, ...exOpt });
  const wholeTargeted = targetedClasses({ ...whole, scope: wholeScope, gateTagged: wholeGate, ...exOpt });
  if (wholeDepth.errors.length || wholeDepth.class === 'gate' || wholeDepth.risk.length || wholeDepth.depth === 'full' || wholeTargeted.classes.length) return null;

  const prior = collectCommit(workdir, anchorBase, anchorHead);
  if (prior.errors.length) return null;
  const priorGate = gateTagCountBetween(workdir, anchorBase, anchorHead);
  if (priorGate === null || priorGate > 0) return null;
  const priorScope = scopeOfRange(workdir, [anchorBase, '--head', anchorHead]);
  const priorDepth = depthOfCommitInput({ ...prior, scope: priorScope, gateTagged: priorGate, ...riskPaths, ...exOpt });
  if (priorDepth.errors.length || priorDepth.class === 'gate' || priorDepth.risk.length || priorDepth.depth === 'full') return null;

  const range = collectCommit(workdir, anchorHead, expectedHead);
  if (range.errors.length || !range.paths.length || range.deleted.length || range.executables.length) return null;
  const rangeGate = gateTagCountBetween(workdir, anchorHead, expectedHead);
  if (rangeGate === null || rangeGate > 0) return null;
  const rangeScope = scopeOfRange(workdir, [anchorHead, '--head', expectedHead]);
  const rangeClass = classifyDiff({ ...range, scope: rangeScope, gateTagged: rangeGate, ...riskPaths, ...exOpt });
  if (rangeClass.errors.length || rangeClass.class === 'gate' || rangeClass.risk.length) return null;
  if (typeof rangeClass.runtimeLines !== 'number' || !Number.isFinite(rangeClass.runtimeLines) || rangeClass.runtimeLines < 0 || rangeClass.runtimeLines > SCOPED_RANGE_LINES) return null;
  const priorPaths = new Set(prior.paths);
  if (range.paths.some(p => !excluded.has(p) && classifyPath(p, workdir) === 'code' && !priorPaths.has(p))) return null;

  const wholeNums = scanNumbers(kept(whole.added));
  const priorNums = scanNumbers(kept(prior.added));
  const numbersChangedSinceAnchor = wholeNums.publishes && wholeNums.fingerprint !== priorNums.fingerprint;
  return {
    anchorHead,
    anchorTree,
    rangeChangedPaths: new Set(range.paths.map(p => p.replace(/^\.\//, ''))),
    rangeRuntimeLines: rangeClass.runtimeLines,
    numbersChangedSinceAnchor,
  };
}

export function resolveNarrowManifestPair(manifestArg?: string, ledgerArg?: string): { manifestPath: string; ledgerPath: string } | null {
  if (manifestArg && ledgerArg) return { manifestPath: manifestArg, ledgerPath: ledgerArg };
  if (ledgerArg) {
    const sibling = path.join(path.dirname(path.resolve(ledgerArg)), 'pass-manifest.json');
    if (fs.existsSync(sibling)) return { manifestPath: sibling, ledgerPath: ledgerArg };
    return null;
  }
  if (manifestArg) {
    const m = readManifestSafe(manifestArg);
    if (m && typeof m.ledger === 'string' && fs.existsSync(m.ledger)) return { manifestPath: manifestArg, ledgerPath: m.ledger };
    const sibling = path.join(path.dirname(path.resolve(manifestArg)), 'review-ledger.jsonl');
    if (fs.existsSync(sibling)) return { manifestPath: manifestArg, ledgerPath: sibling };
  }
  return null;
}

export function verifyNarrowRecheckManifest(
  workdir: string, base: string, expectedHead: string, expectedTree: string, manifestPath: string, ledgerPath: string,
): (NarrowRecheckAnchor & { reviewHead: string; reviewTree: string; excludedManifests: readonly Manifest[] }) | null {
  try {
    const baseName = base.replace(/^origin\//, '');
    const baseRef = resolveBaseRef(workdir, baseName);
    const mergeBase = baseRef ? uniqueMergeBase(workdir, baseRef, expectedHead) : null;
    if (!baseRef || !mergeBase) return null;
    const ledgerReal = safeRealpath(ledgerPath);
    const manifestReal = safeRealpath(manifestPath);
    if (!ledgerReal || !manifestReal) return null;
    const folder = path.dirname(ledgerReal);
    if (path.dirname(manifestReal) !== folder) return null;
    const parsedDir = parsePassDir(ledgerReal);
    const runDirReal = parsedDir ? path.dirname(folder) : folder;
    const safeMf = readManifestSafe(manifestReal);
    if (!safeMf || typeof safeMf.pass !== 'string' || !safeMf.pass.trim()) return null;
    const mainEntry: PassFileEntry = parsedDir
      ? { idx: 0, indices: [0], file: ledgerReal, canonical: canonicalPath(ledgerReal), ...parsedDir }
      : { idx: 0, indices: [0], file: ledgerReal, canonical: canonicalPath(ledgerReal), dirName: safeMf.pass, passNum: 1, isVoices: false };
    const entries: PassFileEntry[] = [mainEntry];
    if (parsedDir && !parsedDir.isVoices) {
      const voicesLedger = path.join(runDirReal, `p${parsedDir.passNum}-voices`, 'review-ledger.jsonl');
      const voicesReal = isRealInside(voicesLedger, runDirReal, true);
      const voicesParsed = voicesReal ? parsePassDir(voicesReal) : null;
      if (voicesReal && voicesParsed && voicesParsed.isVoices && voicesParsed.passNum === parsedDir.passNum) {
        entries.push({ idx: 1, indices: [1], file: voicesReal, canonical: canonicalPath(voicesReal), ...voicesParsed });
      }
    }
    const latest = verifyLatestPass(entries, runDirReal, workdir, baseName, baseRef, mergeBase, expectedHead, expectedTree, null, null);
    if (!latest?.narrowRecheckAnchor) return null;
    const anchor = latest.narrowRecheckAnchor;
    if (!hasNarrowChecklist(latest.coverage, 'testing') || (anchor.rangeRuntimeLines > 0 && !hasNarrowChecklist(latest.coverage, 'reliability'))) return null;
    if (anchor.numbersChangedSinceAnchor && !latest.coverage.roles.has('outside-voice')) return null;
    return { ...anchor, reviewHead: expectedHead, reviewTree: expectedTree, excludedManifests: latest.manifests };
  } catch { return null; }
}

interface VerifiedLatestPass { manifests: Manifest[]; coverage: PassCoverage; passKeys: string[]; readerExcludes: Map<string, string>; earliestStart: number; narrowRecheckAnchor?: NarrowRecheckAnchor }

function verifyLatestPass(
  latestEntries: readonly PassFileEntry[], runDirReal: string, workdir: string, baseName: string, baseRef: string,
  mergeBase: string, expectedHead: string, expectedTree: string, boundReaders: ReadonlySet<string> | null, ledgerPasses: readonly { started: number }[] | null,
): VerifiedLatestPass | null {
  const ordered = [...latestEntries].sort((a, b) => Number(a.isVoices) - Number(b.isVoices));
  const hasVoicesEntry = ordered.some(e => e.isVoices);
  const loaded: LoadedEntry[] = [];
  let narrowRecheckAnchor: NarrowRecheckAnchor | undefined;
  for (const entry of ordered) {
    const slot = loadPassEntry(entry, runDirReal, baseName);
    if (!slot) return null;
    const isNarrowScoped = !entry.isVoices && slot.manifest.next === 'scoped' && (slot.manifest as Row).narrow_recheck === true && (slot.manifest as Row).voices_only !== true;
    const validNext = entry.isVoices
      ? (slot.manifest.next === 'full' || slot.manifest.next === 'voices')
      : ((slot.manifest.next === 'full' || isNarrowScoped) && (slot.manifest as Row).voices_only !== true);
    if (!validNext) return null;
    if (isNarrowScoped) {
      const anchor = verifyNarrowRecheckAnchor(workdir, baseRef, mergeBase, expectedHead, slot.manifest);
      if (!anchor) return null;
      narrowRecheckAnchor = anchor;
    } else if (resolveCommit(workdir, slot.manifest.diff_base) !== mergeBase) return null;
    let v: ReturnType<typeof verify>;
    try { v = verify(slot.ledgerReal); } catch { return null; }
    if (!v.clean || v.unavailable > 0 || v.blocked.length > 0 || verifySlices(slot.events, v.rows).some(r => r.status !== 'MATCH')) return null;
    if (v.rows.some(r => (r.kind === 'BRIEF' && r.status !== 'MATCH' && r.status !== 'SUPERSEDED') || (r.kind === 'OUTPUT' && r.status !== 'MATCH' && r.status !== 'SUPERSEDED' && r.status !== 'VOIDED'))) return null;
    slot.vRows = v.rows;
    const arts = verifiedPassArtifacts(slot.events, slot.folder, v.rows);
    const qIds = quarantinedIds(slot.events);
    if (!arts.ok || arts.judgedFiles.some(jf => !hasZeroBlockersInFindingsFile(jf, undefined, slot.folder)) || arts.mergedFiles.some(mf => mergedFileHasReopenedOrGate(mf, qIds, slot.folder))) return null;
    loaded.push(slot);
  }

  const delegatedVoices = new Set<string>();
  const voicesExecuted = new Set<string>();
  const executedBySlot = new Map<LoadedEntry, Map<string, PassReader>>();
  const allExecutedReaders: PassReader[] = [];
  const coverage = emptyCoverage();
  for (const slot of loaded) {
    const slotReaders = new Map<string, PassReader>();
    for (const r of slot.manifest.readers) {
      if (r.prompt_file && !r.quarantined && !r.superseded_by) {
        if (r.state !== 'collected' || parseTreeSha(r.tree) !== expectedTree || typeof r.output !== 'string' || !r.output.trim()) return null;
        const outReal = isRealInside(r.output, runDirReal, true);
        if (!outReal) return null;
        try { if (!checkReviewedTree(fs.readFileSync(outReal, 'utf8'), r.tree ?? expectedTree).ok) return null; } catch { return null; }
        coverage.auditReaders.add(r.reader);
      }
    }
    for (const r of activeManifestReaders(slot.manifest)) {
      if (!slot.entry.isVoices && hasVoicesEntry && r.stage === 'voices' && r.state === 'planned') { delegatedVoices.add(r.reader); continue; }
      if (slotReaders.has(r.reader)) return null;
      slotReaders.set(r.reader, r);
      allExecutedReaders.push(r);
      if (slot.entry.isVoices) {
        const lr = ledgerReaderName(r.reader);
        voicesExecuted.add(r.reader);
        voicesExecuted.add(lr);
        if (OUTSIDE_VOICE_BASE.has(roleOf(lr))) {
          const sliceSuf = /#\d+\/\d+$/.exec(lr)?.[0] ?? '';
          voicesExecuted.add(`outside-voice${sliceSuf}`);
        }
      }
    }
    executedBySlot.set(slot, slotReaders);
  }
  for (const dv of delegatedVoices) if (!voicesExecuted.has(dv) && !voicesExecuted.has(ledgerReaderName(dv))) return null;
  if (!allExecutedReaders.length) return null;

  for (const slot of loaded) {
    const slotMap = executedBySlot.get(slot)!;
    const executedLedger = new Set<string>([...slotMap.keys()].flatMap(n => [n, ledgerReaderName(n)]));
    const expectedOutsideLedger = new Set<string>([...slotMap.keys()].map(ledgerReaderName));
    const qEvs = supersededEventIndices(slot.events, slot.vRows);
    const renderedByReader = new Map<string, LedgerEvent>();
    const outputByReader = new Map<string, LedgerEvent>();
    const readersDigests = new Set<string>();
    for (let i = 0; i < slot.events.length; i++) {
      const e = slot.events[i]!;
      if (qEvs.has(i)) continue;
      if (e.event === 'rendered' && !validPassTag(slot.entry, e.pass)) return null;
      if (PASS_BEARING_EVENTS.has(e.event) && e.pass !== undefined && !validPassTag(slot.entry, e.pass)) return null;
      if (typeof e.reader !== 'string') continue;
      if (e.event === 'rendered') {
        if (parseTreeSha(e.tree) !== expectedTree || e.diff_slice || (!e.reader.startsWith('audit/') && !executedLedger.has(e.reader))) return null;
        if (typeof e.readers === 'string' && e.readers) readersDigests.add(e.readers);
        renderedByReader.set(e.reader, e);
      } else if (e.event === 'output') {
        if (e.review !== true || (typeof e.unavailable === 'string' && e.unavailable.trim()) || (e.tree !== undefined && parseTreeSha(e.tree) !== expectedTree) || (!e.reader.startsWith('audit/') && !executedLedger.has(e.reader))) return null;
        outputByReader.set(e.reader, e);
      }
    }
    if (readersDigests.size > 1 || !checkOutsideVoiceOutputEvents(slot.events, expectedOutsideLedger, slot.vRows)) return null;
    for (const [rName, r] of slotMap) {
      const lr = ledgerReaderName(rName);
      const ren = renderedByReader.get(rName) ?? renderedByReader.get(lr);
      const outEv = outputByReader.get(rName) ?? outputByReader.get(lr);
      if (r.state !== 'collected' || (boundReaders !== null && !boundReaders.has(rName) && !boundReaders.has(lr)) || !ren || !outEv) return null;
      const effDiffBase = (ren.slice as Row | undefined)?.diff_base ?? ren.diff_base ?? r.diff_base ?? slot.manifest.diff_base;
      const effCommit = resolveCommit(workdir, effDiffBase);
      if (narrowRecheckAnchor && !slot.entry.isVoices && r.stage !== 'voices') {
        if (effCommit !== narrowRecheckAnchor.anchorHead) return null;
      } else if (narrowRecheckAnchor && r.stage === 'voices') {
        if (effCommit !== mergeBase && effCommit !== narrowRecheckAnchor.anchorHead) return null;
      } else if (effCommit !== mergeBase) return null;
      foldExecutedReaderCoverage(coverage, r, ren, 'provide');
    }
  }

  const readerExcludes = collectReaderExcludes(allExecutedReaders);
  if (!readerExcludes) return null;
  let earliestStart = 0;
  if (ledgerPasses !== null) {
    const starts = ordered.map(e => ledgerPasses[e.idx]?.started ?? NaN).filter(Number.isFinite);
    if (starts.length !== ordered.length) return null;
    earliestStart = Math.min(...starts);
  }
  return { manifests: loaded.map(s => s.manifest), coverage, passKeys: loaded.map(s => s.passKey), readerExcludes, earliestStart, ...(narrowRecheckAnchor ? { narrowRecheckAnchor } : {}) };
}

function coversWholePrRow(row: Row, workdir: string, mergeBase: string, expectedHead: string, narrowAnchor?: NarrowRecheckAnchor): boolean {
  if (row.fix_base !== undefined && row.fix_base !== null) return false;
  if (narrowAnchor) {
    if (row.scope !== undefined && row.scope !== null && row.scope !== 'full' && row.scope !== 'scoped') return false;
    const rb = resolveCommit(workdir, row.range_base);
    if (rb !== narrowAnchor.anchorHead) return false;
    if (row.diff_base !== undefined && row.diff_base !== null && resolveCommit(workdir, row.diff_base) !== narrowAnchor.anchorHead) return false;
    return true;
  }
  if (row.scope !== undefined && row.scope !== null && row.scope !== 'full') return false;
  if (row.diff_base !== undefined && row.diff_base !== null && resolveCommit(workdir, row.diff_base) !== mergeBase) return false;
  if (row.range_base !== undefined && row.range_base !== null) {
    const rb = resolveCommit(workdir, row.range_base);
    if (!rb || spawnSync('git', ['merge-base', '--is-ancestor', '--end-of-options', rb, expectedHead], { cwd: workdir, timeout: 30_000 }).status !== 0) return false;
  }
  return true;
}

function isRowOpenOrBlocking(row: Row, runDirReal?: string): boolean {
  if (!row || typeof row !== 'object' || row.completed === false || row.findings_unread) return true;
  if (row.status_source === 'derived') return !isVerifiedDerivedZeroBlockerRow(row, runDirReal);
  const st = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if ((st && !CLEAN_STATUS.has(st)) || !ZERO_COUNT_KEYS.every(k => isZeroCount(row[k]))) return true;
  if (typeof row.findings === 'number') return row.findings !== 0;
  if (row.findings !== undefined && !Array.isArray(row.findings)) return true;
  return Array.isArray(row.findings) && row.findings.some((f: Row) => isOpenFindingEntry(f, false));
}

function hasOpenSiblingRowAtOrAfter(inRunRows: readonly Row[], cutoffTime: number, expectedHead: string, expectedTree: string, runDirReal: string): boolean {
  return inRunRows.some(r => {
    if (!r || !NON_REVIEW_LOOP_SKILLS.has(String(r.skill))) return false;
    const t = rowTimeMs(r);
    const sameRev = (typeof r.commit_full === 'string' && r.commit_full.toLowerCase() === expectedHead)
      || [r.tree, r.wtree, r.review_binding?.start_wtree, r.review_binding?.end_wtree].some(v => parseTreeSha(v) === expectedTree);
    return (sameRev || (Number.isFinite(t) && t >= cutoffTime)) && isRowOpenOrBlocking(r, runDirReal);
  });
}

function priorSiblingHasGateOrReopened(inRunRows: readonly Row[], passNum: number, priorTrees: ReadonlySet<string>, priorCommit: string, runDirReal: string): boolean {
  for (const r of inRunRows) {
    if (!r || !NON_REVIEW_LOOP_SKILLS.has(String(r.skill))) continue;
    const rPass = positivePassNumber(r.pass);
    const matches = rPass === undefined || rPass === passNum
      || (priorCommit && typeof r.commit_full === 'string' && r.commit_full.toLowerCase() === priorCommit)
      || (parseTreeSha(r.tree) !== null && priorTrees.has(parseTreeSha(r.tree)!))
      || (parseTreeSha(r.review_binding?.start_wtree) !== null && priorTrees.has(parseTreeSha(r.review_binding?.start_wtree)!));
    if (!matches) continue;
    if (r.findings_unread || (Array.isArray(r.findings) && r.findings.some((f: Row) => isReopenedFinding(f) || isGateFinding(f)))) return true;
    if (r.status_source === 'derived') {
      if (typeof r.findings_file !== 'string' || typeof r.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(r.findings_sha256)) return true;
      const rf = resolveSafeFile(r.findings_file, runDirReal);
      if (!rf) return true;
      try { if (sha256Bytes(rf) !== r.findings_sha256.toLowerCase()) return true; } catch { return true; }
      if (fileHasReopenedOrGate(rf, runDirReal)) return true;
    }
  }
  return false;
}

export function resolveEffectiveRunDir(run: string | undefined, files: readonly string[]): string | undefined {
  if (run) return safeRealpath(run) ?? undefined;
  const roots = new Set<string>();
  for (const f of files) {
    if (!parsePassDir(f)) continue;
    const realFile = safeRealpath(f);
    if (!realFile) return undefined;
    const cand = path.dirname(path.dirname(realFile));
    if (cand === path.dirname(cand)) return undefined;
    roots.add(cand);
  }
  return roots.size === 1 ? [...roots][0] : undefined;
}

interface PriorPassContext {
  workdir: string; baseName: string; baseRef: string; expectedHead: string; expectedTree: string; runDirReal: string;
  latestRow: Row; latest: VerifiedLatestPass; inRunRows: readonly Row[]; dedupedPassRows: readonly Row[];
  ledgers: readonly (readonly LedgerBlocker[])[]; ledgerPasses: readonly { started: number }[];
}

function extractFindingFilePath(f: Row): string | null {
  for (const k of ['path', 'file'] as const) {
    if (typeof f[k] === 'string' && f[k].trim()) return f[k].trim();
  }
  if (typeof f.fingerprint === 'string' && f.fingerprint.includes(':')) {
    const head = f.fingerprint.slice(0, f.fingerprint.indexOf(':')).trim();
    if (head && head !== '?') return head;
  }
  return null;
}

function collectDisposedIds(findings: unknown, reviewScope: unknown): { deferredOutsideIds: Set<string>; notedNonBlockingIds: Set<string> } {
  const deferredOutsideIds = new Set<string>();
  const notedNonBlockingIds = new Set<string>();
  if (!Array.isArray(findings)) return { deferredOutsideIds, notedNonBlockingIds };
  const addExact = (set: Set<string>, raw: unknown) => { if (typeof raw === 'string' && raw.trim()) set.add(raw.trim()); };
  for (const f of findings) {
    if (!f || typeof f !== 'object' || isGateFinding(f) || isReopenedFinding(f)) continue;
    const sev = rank(f.severity);
    const isDefOut = reviewScope === 'frozen' && f.action === 'deferred' && f.locus === 'outside' && (f.scope === 'defer' || f.blocking !== true) && extractFindingFilePath(f) !== null;
    const isNotedNonBlk = f.action === 'noted' && f.blocking === false && (f.severity === undefined || (sev !== null && sev < 4));
    if (isDefOut) addExact(deferredOutsideIds, f.ledger_id);
    else if (isNotedNonBlk) addExact(notedNonBlockingIds, f.ledger_id);
  }
  return { deferredOutsideIds, notedNonBlockingIds };
}

function supplementPriorBlockers(base: readonly LedgerBlocker[], priorRow: Row, priorJudgedFiles: ReadonlySet<string>, hydratedDirPrefix?: string): { blockers: LedgerBlocker[]; deferredOutsideIds: Set<string> } {
  const { deferredOutsideIds, notedNonBlockingIds } = collectDisposedIds(priorRow.findings, priorRow.review_scope);
  const keyMatch = (set: ReadonlySet<string>, key?: string, id?: string) => Boolean((key && set.has(key)) || (!key && id && set.has(id)));
  const out: LedgerBlocker[] = [];
  const baseKeys = new Set<string>();
  const seenUndisposedFiles = new Set<string>();
  let hasUndisposedPathless = false;
  for (const b of base) {
    if (b.key) baseKeys.add(b.key);
    baseKeys.add(b.id);
    if (keyMatch(notedNonBlockingIds, b.key, b.id)) continue;
    const fp = b.locus?.replace(/:\d+(?:[:-]\d+)*$/, '') ?? null;
    const defOut = keyMatch(deferredOutsideIds, b.key, b.id);
    out.push(b);
    if (!defOut) { if (fp) seenUndisposedFiles.add(fp); else hasUndisposedPathless = true; }
  }
  const addFrom = (list: readonly Row[], dirPrefix?: string) => {
    for (const f of list) {
      if (!f || typeof f !== 'object' || f.duplicate_of) continue;
      const rawId = typeof f.ledger_id === 'string' && f.ledger_id ? f.ledger_id : (typeof f.id === 'string' && f.id ? f.id : undefined);
      const qKey = rawId && dirPrefix && !parsePassQualifiedLedgerId(rawId) ? `${dirPrefix}/${rawId}` : rawId;
      if (keyMatch(notedNonBlockingIds, qKey, rawId)) continue;
      const sev = rank(f.severity);
      const fp = extractFindingFilePath(f);
      const isFrozenDefOut = fp !== null && priorRow.review_scope === 'frozen' && f.action === 'deferred' && f.locus === 'outside' && (f.scope === 'defer' || f.blocking !== true);
      const defOutEntry = isFrozenDefOut || (fp !== null && keyMatch(deferredOutsideIds, qKey, rawId));
      const isBlocker = f.blocking === true || (f.blocking !== false && sev !== null && sev >= 4);
      if (!isBlocker && !defOutEntry) continue;
      if (defOutEntry) { if (qKey) deferredOutsideIds.add(qKey); continue; }
      if (fp) {
        if (!seenUndisposedFiles.has(fp)) { seenUndisposedFiles.add(fp); out.push({ id: rawId ?? fp, ...(qKey ? { key: qKey } : {}), locus: `${fp}:1` }); }
      } else if ((dirPrefix || (qKey && parsePassQualifiedLedgerId(qKey))) && qKey && baseKeys.has(qKey)) {
        continue;
      } else if (!hasUndisposedPathless) {
        hasUndisposedPathless = true;
        out.push({ id: rawId ?? 'pathless', ...(qKey ? { key: qKey } : {}), locus: null });
      }
    }
  };
  if (Array.isArray(priorRow.findings)) addFrom(priorRow.findings, hydratedDirPrefix);
  for (const jf of priorJudgedFiles) {
    const dirName = path.basename(path.dirname(jf));
    try { const r = readJsonl(jf); if (!r.errors.length) addFrom(r.rows, dirName); } catch { /* already verified */ }
  }
  return { blockers: out, deferredOutsideIds };
}

function canClearPriorPass(passNum: number, priorEntries: readonly PassFileEntry[], ctx: PriorPassContext): string[] | null {
  if (!priorEntries.every(e => Number.isFinite(ctx.ledgerPasses[e.idx]?.started) && ctx.ledgerPasses[e.idx]!.started < ctx.latest.earliestStart)) return null;
  const priorRows = ctx.dedupedPassRows.filter(r => r.pass === passNum);
  if (priorRows.length !== 1) return null;
  const priorRow = priorRows[0]!;
  if (priorRow.findings_unread || !validScope(priorRow.review_scope) || priorRow.review_scope !== ctx.latestRow.review_scope) return null;
  if (Array.isArray(priorRow.findings) && priorRow.findings.some((f: Row) => isReopenedFinding(f) || isGateFinding(f))) return null;

  let resolvedPriorDerived: string | null = null;
  if (priorRow.status_source === 'derived') {
    if (typeof priorRow.findings_file !== 'string' || typeof priorRow.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(priorRow.findings_sha256)) return null;
    if (Array.isArray(priorRow.findings) && priorRow.findings.length > 0 && priorRow.findings_from !== priorRow.findings_file) return null;
    resolvedPriorDerived = resolveSafeFile(priorRow.findings_file, ctx.runDirReal);
    if (!resolvedPriorDerived) return null;
    try { if (sha256Bytes(resolvedPriorDerived) !== priorRow.findings_sha256.toLowerCase()) return null; } catch { return null; }
    if (fileHasReopenedOrGate(resolvedPriorDerived, ctx.runDirReal)) return null;
  }

  const ordered = [...priorEntries].sort((a, b) => Number(a.isVoices) - Number(b.isVoices));
  const hasVoicesEntry = ordered.some(e => e.isVoices);
  const priorTrees = new Set<string>();
  const rowStartTree = parseTreeSha(priorRow.review_binding?.start_wtree);
  if (rowStartTree) priorTrees.add(rowStartTree);
  const priorJudgedFiles = new Set<string>();
  const priorPassKeys: string[] = [];
  const priorEffectiveReaders: Array<{ reader: PassReader; events: LedgerEvent[] }> = [];
  const priorCoverage = emptyCoverage();

  for (const pe of ordered) {
    const slot = loadPassEntry(pe, ctx.runDirReal, ctx.baseName);
    if (!slot) return null;
    priorPassKeys.push(slot.passKey);
    const arts = verifiedPassArtifacts(slot.events, slot.folder);
    const qIds = quarantinedIds(slot.events);
    if (!arts.ok || arts.judgedFiles.some(jf => fileHasReopenedOrGate(jf, slot.folder)) || arts.mergedFiles.some(mf => mergedFileHasReopenedOrGate(mf, qIds, slot.folder))) return null;
    for (const jf of arts.judgedFiles) priorJudgedFiles.add(jf);

    const manifested = new Set<string>();
    for (const r of slot.manifest.readers) {
      if (r.prompt_file && !r.quarantined && !r.superseded_by) { priorCoverage.auditReaders.add(r.reader); manifested.add(r.reader); }
    }
    for (const r of activeManifestReaders(slot.manifest)) {
      if (!pe.isVoices && hasVoicesEntry && r.stage === 'voices' && r.state === 'planned') continue;
      manifested.add(r.reader);
      manifested.add(ledgerReaderName(r.reader));
      priorEffectiveReaders.push({ reader: r, events: slot.events });
    }
    if (!foldPriorAuditOrRejectUnmanifested(priorCoverage, slot.events, manifested)) return null;
    for (const e of slot.events) if (e.event === 'rendered' || e.event === 'output') { const t = parseTreeSha(e.tree); if (t) priorTrees.add(t); }
  }

  for (const { reader: r, events: evs } of priorEffectiveReaders) {
    const qEvs = supersededEventIndices(evs);
    const lr = ledgerReaderName(r.reader);
    let ren: LedgerEvent | undefined;
    for (let i = evs.length - 1; i >= 0; i--) {
      if (!qEvs.has(i) && evs[i]!.event === 'rendered' && (evs[i]!.reader === r.reader || evs[i]!.reader === lr)) { ren = evs[i]!; break; }
    }
    foldExecutedReaderCoverage(priorCoverage, r, ren, 'require');
  }
  const priorReaderExcludes = collectReaderExcludes(priorEffectiveReaders.map(v => v.reader));
  if (!priorReaderExcludes) return null;
  if (ctx.latest.narrowRecheckAnchor) {
    const latestKeySet = new Set(ctx.latest.passKeys);
    if (!priorPassKeys.length || latestKeySet.size !== 1 || priorPassKeys.some(pk => pk !== [...latestKeySet][0])) return null;
    const latestNarrowEx = ctx.latest.readerExcludes.get('specialist-batched') ?? ctx.latest.readerExcludes.get('adversarial-native');
    const priorNarrowEx = priorReaderExcludes.get('specialist-batched') ?? priorReaderExcludes.get('adversarial-native');
    if (latestNarrowEx === undefined || (priorNarrowEx !== undefined && latestNarrowEx !== priorNarrowEx && latestNarrowEx !== '')) return null;
  } else if (!exclusionsCompatible(priorPassKeys, priorReaderExcludes, priorCoverage, ctx.latest.passKeys, ctx.latest.readerExcludes, ctx.latest.coverage)) return null;
  if (!priorTrees.size || priorTrees.has(ctx.expectedTree) || (resolvedPriorDerived && !priorJudgedFiles.has(resolvedPriorDerived))) return null;

  const priorCommit = typeof priorRow.commit_full === 'string' ? priorRow.commit_full.toLowerCase() : '';
  if (priorSiblingHasGateOrReopened(ctx.inRunRows, passNum, priorTrees, priorCommit, ctx.runDirReal)) return null;
  const hydratedDirPrefix = priorRow.status_source === 'derived' && resolvedPriorDerived && priorJudgedFiles.has(resolvedPriorDerived) && priorRow.findings_from === priorRow.findings_file ? path.basename(path.dirname(resolvedPriorDerived)) : undefined;
  const { blockers: priorBlockers, deferredOutsideIds } = supplementPriorBlockers(priorEntries.flatMap(pe => ctx.ledgers[pe.idx] ?? []), priorRow, priorJudgedFiles, hydratedDirPrefix);
  if (!hasRealCodeChangeSincePriorPass({
    workdir: ctx.workdir, baseRef: ctx.baseRef, priorCommit, expectedHead: ctx.expectedHead,
    expectedTree: ctx.expectedTree, priorTrees, priorBlockers, deferredOutsideIds, latestManifests: ctx.latest.manifests,
  })) return null;
  const anchor = ctx.latest.narrowRecheckAnchor;
  if (anchor) {
    const priorNonVoice = ordered.filter(pe => !pe.isVoices).map(pe => loadPassEntry(pe, ctx.runDirReal, ctx.baseName));
    const anchorMb = uniqueMergeBase(ctx.workdir, ctx.baseRef, anchor.anchorHead);
    if (!anchorMb || !priorNonVoice.length || priorNonVoice.some(s => !s || s.manifest.next !== 'full' || resolveCommit(ctx.workdir, s.manifest.diff_base) !== anchorMb)) return null;
    if (!priorTrees.has(anchor.anchorTree)) return null;
    const priorFindingsHasSecurity = (list: unknown): boolean => Array.isArray(list) && list.some(f => {
      if (!f || typeof f !== 'object') return false;
      const r = f as Row;
      const rawId = typeof r.ledger_id === 'string' && r.ledger_id ? r.ledger_id : (typeof r.id === 'string' ? r.id : '');
      const qKey = rawId && hydratedDirPrefix && !parsePassQualifiedLedgerId(rawId) ? `${hydratedDirPrefix}/${rawId}` : rawId;
      if ((qKey && deferredOutsideIds.has(qKey)) || (rawId && deferredOutsideIds.has(rawId))) return false;
      const sev = rank(r.severity);
      const isBlocker = r.blocking === true || (r.blocking !== false && sev !== null && sev >= 4);
      return isBlocker && isSecurityClassFinding(r);
    });
    if (priorFindingsHasSecurity(priorRow.findings)) return null;
    for (const jf of priorJudgedFiles) {
      const safeJf = resolveSafeFile(jf, ctx.runDirReal);
      if (!safeJf) return null;
      try { if (priorFindingsHasSecurity(readJsonl(safeJf).rows)) return null; } catch { return null; }
    }
    for (const b of priorBlockers) {
      if ((b.key && deferredOutsideIds.has(b.key)) || (!b.key && deferredOutsideIds.has(b.id))) continue;
      if (isSecurityFinding(b.id) || isSecurityLedgerId(b.id) || (b.key && (isSecurityFinding(b.key) || isSecurityLedgerId(b.key)))) return null;
      const fp = b.locus?.replace(/:\d+(?:[:-]\d+)*$/, '').replace(/^\.\//, '') ?? null;
      if (!fp || !anchor.rangeChangedPaths.has(fp) || isPathExcludedByManifests(fp, ctx.latest.manifests)) return null;
    }
    if (!hasNarrowChecklist(ctx.latest.coverage, 'testing')) return null;
    if (anchor.rangeRuntimeLines > 0 && !hasNarrowChecklist(ctx.latest.coverage, 'reliability')) return null;
    if (anchor.numbersChangedSinceAnchor && !ctx.latest.coverage.roles.has('outside-voice')) return null;
    return [...priorJudgedFiles];
  }
  return latestCoversPriorCoverage(priorCoverage, ctx.latest.coverage) ? [...priorJudgedFiles] : null;
}

function collectPassEntries(files: readonly string[], ledgerPasses: readonly { fixCheck?: boolean }[]): PassFileEntry[] | null {
  const entries: PassFileEntry[] = [];
  const byCanon = new Map<string, PassFileEntry>();
  const seenDirName = new Map<string, string>();
  for (let i = 0; i < files.length; i++) {
    const parsed = parsePassDir(files[i]!);
    if (!parsed || ledgerPasses[i]?.fixCheck) continue;
    const canon = canonicalPath(path.resolve(files[i]!));
    const existing = byCanon.get(canon);
    if (existing) { existing.indices.push(i); continue; }
    const prev = seenDirName.get(parsed.dirName);
    if (prev !== undefined && prev !== canon) return null;
    const entry: PassFileEntry = { idx: i, indices: [i], file: files[i]!, canonical: canon, ...parsed };
    byCanon.set(canon, entry);
    seenDirName.set(parsed.dirName, canon);
    entries.push(entry);
  }
  return entries;
}

export interface ExactHeadClearingInput {
  workdir: string; head: string; base: string; since: string; run?: string; files: readonly string[];
  rows: readonly Row[]; ledgers: readonly (readonly LedgerBlocker[])[];
  ledgerPasses: readonly { name?: string; started: number; fixCheck?: boolean; targetedOnly?: boolean; judged?: boolean; ids?: readonly string[] }[];
  runStages: ReviewStagesReport; reviewedTree?: string;
}
export interface ExactHeadClearingResult {
  clearedFileIndices: Set<number>; clearedFindingFiles: Set<string>; clearedPassNumbers: Set<number>; runDirReal?: string;
}

export function computeExactHeadClearedPasses(input: ExactHeadClearingInput): ExactHeadClearingResult {
  const { workdir, head, base, since, run, files, rows, ledgers, ledgerPasses, runStages, reviewedTree } = input;
  const runDirReal = resolveEffectiveRunDir(run, files);
  const none = (): ExactHeadClearingResult => ({ clearedFileIndices: new Set(), clearedFindingFiles: new Set(), clearedPassNumbers: new Set(), ...(runDirReal ? { runDirReal } : {}) });
  if (!runDirReal || files.length < 2 || !SHA.test(head) || !runStages.review_complete || !runStages.workdir_clean || runStages.incomplete.length || runStages.stale.length || runStages.carried !== undefined || !runStages.bound.length) return none();

  const sinceMs = Date.parse(since);
  const inRunRows = rows.filter(r => r && r.via === 'ship' && isAuthoritativeForChannel(r) && Number.isFinite(rowTimeMs(r)) && (!Number.isFinite(sinceMs) || rowTimeMs(r) >= sinceMs));
  const dedupedPassRows = dedupeVerifiedCleanPassRows(inRunRows, { runDirReal, keyByChannel: true });
  const entries = collectPassEntries(files, ledgerPasses);
  if (!entries || entries.length < 2) return none();

  const latestPassNum = Math.max(...entries.map(e => e.passNum));
  if (inRunRows.some(r => r.skill === 'review' && (strictPass(r.pass) === undefined || Number(r.pass) > latestPassNum))) return none();
  const latestEntries = entries.filter(e => e.passNum === latestPassNum);
  if (!latestEntries.some(e => !e.isVoices) || latestEntries.some(e => e.indices.some(idx => (ledgers[idx]?.length ?? 0) > 0))) return none();

  const latestRows = dedupedPassRows.filter(r => r.pass === latestPassNum);
  if (latestRows.length !== 1) return none();
  const latestRow = latestRows[0]!;
  if (!isVerifiedCleanPassRow(latestRow, runDirReal)) return none();

  let expectedHead = head.toLowerCase();
  let expectedTree = '';
  if (reviewedTree) {
    if (!SHA.test(reviewedTree)) return none();
    const rowHead = typeof latestRow.commit_full === 'string' && SHA.test(latestRow.commit_full) ? latestRow.commit_full.toLowerCase() : '';
    if (!rowHead || spawnSync('git', ['merge-base', '--is-ancestor', rowHead, head], { cwd: workdir, timeout: 30_000 }).status !== 0) return none();
    if (gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${rowHead}^{tree}`]).toLowerCase() !== reviewedTree.toLowerCase()) return none();
    expectedHead = rowHead;
    expectedTree = reviewedTree.toLowerCase();
  } else {
    if (!isWorkdirClean(workdir)) return none();
    expectedTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]).toLowerCase();
    if (!SHA.test(expectedTree)) return none();
  }

  if (parseTreeSha(runStages.tree) !== expectedTree || latestRow.commit_full.toLowerCase() !== expectedHead || parseTreeSha(latestRow.tree) !== expectedTree || parseTreeSha(latestRow.wtree) !== expectedTree || parseTreeSha(latestRow.review_binding?.start_wtree) !== expectedTree || parseTreeSha(latestRow.review_binding?.end_wtree) !== expectedTree) return none();

  const baseName = base.replace(/^origin\//, '');
  const baseRef = resolveBaseRef(workdir, baseName);
  const mergeBase = baseRef ? uniqueMergeBase(workdir, baseRef, expectedHead) : null;
  if (!baseRef || !mergeBase) return none();

  const latest = verifyLatestPass(latestEntries, runDirReal, workdir, baseName, baseRef, mergeBase, expectedHead, expectedTree, new Set(runStages.bound.map(s => s.reader)), ledgerPasses);
  if (!latest || !coversWholePrRow(latestRow, workdir, mergeBase, expectedHead, latest.narrowRecheckAnchor)) return none();
  const latestTimes = [
    ...inRunRows.filter(r => r.skill === 'review' && typeof r.pass === 'number' && r.pass === latestPassNum).map(rowTimeMs),
    latest.earliestStart,
  ].filter(Number.isFinite);
  if (hasOpenSiblingRowAtOrAfter(inRunRows, latestTimes.length ? Math.min(...latestTimes) : Infinity, expectedHead, expectedTree, runDirReal)) return none();

  const clearedFileIndices = new Set<number>();
  const clearedFindingFiles = new Set<string>();
  const clearedPassNumbers = new Set<number>();
  const priorCtx: PriorPassContext = { workdir, baseName, baseRef, expectedHead, expectedTree, runDirReal, latestRow, latest, inRunRows, dedupedPassRows, ledgers, ledgerPasses };
  for (const k of new Set(entries.filter(e => e.passNum < latestPassNum).map(e => e.passNum))) {
    const priorEntries = entries.filter(e => e.passNum === k);
    const clearedJudged = canClearPriorPass(k, priorEntries, priorCtx);
    if (clearedJudged) {
      clearedPassNumbers.add(k);
      for (const pe of priorEntries) for (const idx of pe.indices) clearedFileIndices.add(idx);
      for (const jf of clearedJudged) clearedFindingFiles.add(jf);
    }
  }
  return { clearedFileIndices, clearedFindingFiles, clearedPassNumbers, runDirReal };
}
