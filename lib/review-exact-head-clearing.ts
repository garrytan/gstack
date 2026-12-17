/**
 * review-exact-head-clearing — verified exact-head full-pass clearing of prior-pass
 * unrecorded blockers.
 *
 * Strictly fail-closed:
 *   - Never writes, mutates, or synthesizes review-log rows or commit trailers.
 *   - Prior-pass unrecorded blockers clear automatically ONLY when a strictly later,
 *     complete, identical-scope, whole-PR, exact-head clean full review pass is
 *     cryptographically verified on disk (git HEAD^{tree}, clean worktree, unique
 *     merge-base, real non-empty non-merge PR code change vs prior pass,
 *     pass-manifest.json on both prior and latest passes, verified dispatch ledger,
 *     complete slices, non-truncated diff, completed cross-family outside-voice,
 *     verified latest judged.jsonl, bound stage report with zero stale/incomplete/
 *     carried stages, verified clean review-log row, zero open sibling rows,
 *     identical review_scope/exclusions/forbid_paths, complete role/checklist/
 *     targeted-class/audit/profile coverage, and zero gate or reopened findings
 *     across rows, derived files, prior judged.jsonl files, and prior sibling rows).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isAuthoritativeForChannel } from './lab-provenance';
import { promptHash } from './review-brief-check';
import {
  CLEAN_STATUS,
  SHA,
  ZERO_COUNT_KEYS,
  collapseVerifiedCleanPassRowsInPlace,
  dedupeVerifiedCleanPassRows,
  fileHasReopenedOrGate,
  hasZeroBlockersInFindingsFile,
  isEnforcedGateFinding,
  isGateFinding,
  isOpenFindingEntry,
  isRealInside,
  isReopenedFinding,
  isVerifiedCleanPassRow,
  isVerifiedDerivedZeroBlockerRow,
  isZeroCount,
  parseTreeSha,
  resolveSafeFile,
  rowTimeMs,
  sha256Bytes,
  validScope,
  type Row,
} from './review-clean-row-dedupe';
import {
  canonicalPath,
  outsideVoiceRecord,
  readLedger,
  roleOf,
  verify,
  type LedgerBlocker,
  type LedgerEvent,
} from './review-ledger';
import type { Manifest, PassReader } from './review-pass';
import { verifySlices } from './review-slices';
import { isWorkdirClean, type ReviewStagesReport } from './review-stages-validate';
import { spawnSync } from './spawn-sync';

export {
  collapseVerifiedCleanPassRowsInPlace,
  dedupeVerifiedCleanPassRows,
  isEnforcedGateFinding,
  isGateFinding,
  isReopenedFinding,
  isVerifiedCleanPassRow,
};

const NON_REVIEW_LOOP_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'review-fix-check', 'review-late-defer', 'codex-review']);
const PASS_BEARING_EVENTS = new Set(['rendered', 'fetch-sweep', 'quarantined', 'stage-resumed', 'blocked']);
const DOC_OR_META_PATH = /^(?:changelog\.d\/|.*\.(?:md|txt|rst)$)/i;

function gitOut(root: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

function resolveCommit(root: string, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || !/^[0-9a-f]{7,64}$/i.test(trimmed)) return null;
  const out = gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${trimmed}^{commit}`]);
  return SHA.test(out) ? out.toLowerCase() : null;
}

function resolveCommitsBatch(root: string, refs: readonly string[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const valid: string[] = [];
  for (const raw of new Set(refs)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('-') || !/^[0-9a-f]{7,64}$/i.test(trimmed)) out.set(raw, null);
    else valid.push(raw);
  }
  if (!valid.length) return out;
  const res = spawnSync('git', ['cat-file', '--batch-check=%(objecttype) %(objectname)'], {
    cwd: root,
    encoding: 'utf8',
    input: valid.map(v => `${v.trim()}^{commit}\n`).join(''),
    timeout: 30_000,
  });
  if (res.status !== 0) {
    for (const raw of valid) out.set(raw, null);
    return out;
  }
  const lines = (res.stdout ?? '').split(/\r?\n/);
  valid.forEach((raw, idx) => {
    const [kind, oid] = (lines[idx] ?? '').trim().split(/\s+/);
    out.set(raw, kind === 'commit' && oid && SHA.test(oid) ? oid.toLowerCase() : null);
  });
  return out;
}

function uniqueMergeBase(root: string, base: string, head: string): string | null {
  const branch = base.replace(/^origin\//, '');
  const ref = gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${branch}^{commit}`])
    || gitOut(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${branch}^{commit}`]);
  if (!ref) return null;
  const raw = gitOut(root, ['merge-base', '--all', '--end-of-options', ref, head]);
  const bases = raw.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(s => SHA.test(s));
  return bases.length === 1 ? bases[0]! : null;
}

function safeRealpath(p: string): string | null {
  try { return fs.realpathSync(p); } catch { return null; }
}

interface PassFileEntry {
  idx: number;
  file: string;
  canonical: string;
  dirName: string;
  passNum: number;
  isVoices: boolean;
}

function parsePassDir(file: string): { dirName: string; passNum: number; isVoices: boolean } | null {
  const dirName = path.basename(path.dirname(path.resolve(file)));
  const m = /^p([1-9]\d*)(-voices)?$/.exec(dirName);
  if (!m) return null;
  return { dirName, passNum: Number(m[1]!), isVoices: Boolean(m[2]) };
}

function activeManifestReaders(m: Manifest): PassReader[] {
  return Array.isArray(m.readers) ? m.readers.filter(r => !r.prompt_file && !r.quarantined && !r.superseded_by) : [];
}

function renderedExcludeDigest(events: readonly LedgerEvent[]): { ok: true; digest: string } | { ok: false } {
  const newest = new Map<string, LedgerEvent>();
  for (const e of events) {
    if (e.event === 'rendered' && e.role && e.role !== 'fix-check' && typeof e.reader === 'string') {
      newest.set(e.reader, e);
    }
  }
  const named = [...newest.values()].map(e => (typeof e.exclude === 'string' && e.exclude.trim() ? e.exclude.trim() : 'none'));
  if (!named.some(d => d !== 'none')) return { ok: true, digest: 'none' };
  const unique = [...new Set(named)];
  return unique.length === 1 ? { ok: true, digest: unique[0]! } : { ok: false };
}

function manifestExclusionKey(m: Manifest, ledgerDigest: string): string {
  const ex = m.review_exclude as Record<string, unknown> | undefined;
  const exDigest = ex && typeof ex.digest === 'string' && ex.digest.trim()
    ? `digest:${ex.digest.trim()}`
    : ex && typeof ex.patterns_sha256 === 'string' && ex.patterns_sha256.trim()
      ? `pat:${ex.patterns_sha256.trim()}`
      : typeof m.disclosure === 'string' && m.disclosure.trim()
        ? `disc:${m.disclosure.trim()}`
        : '';
  const forbid = Array.isArray((m.fetch_policy as Row | undefined)?.forbid_paths)
    ? [...((m.fetch_policy as Row).forbid_paths as string[])].sort()
    : [];
  const readerExcludes = activeManifestReaders(m)
    .map(r => [r.role ?? roleOf(r.reader), typeof r.exclude === 'string' ? r.exclude.trim() : ''])
    .sort((a, b) => a[0]!.localeCompare(b[0]!) || a[1]!.localeCompare(b[1]!));
  return JSON.stringify({ exDigest, ledgerDigest, forbid, readerExcludes });
}

interface PassCoverage {
  roles: Set<string>;
  checklists: Set<string>;
  targetedClasses: Set<string>;
  specialistBatched: boolean;
  nonDocsOnlyOutsideVoice: boolean;
  fullProfileRoles: Set<string>;
  auditReaders: Set<string>;
}

function collectPassCoverage(
  entries: readonly PassFileEntry[],
  manifests: ReadonlyMap<number, Manifest>,
  eventsByIdx: ReadonlyMap<number, readonly LedgerEvent[]>,
): PassCoverage {
  const roles = new Set<string>();
  const checklists = new Set<string>();
  const targetedClasses = new Set<string>();
  const fullProfileRoles = new Set<string>();
  const auditReaders = new Set<string>();
  let specialistBatched = false;
  let nonDocsOnlyOutsideVoice = false;

  for (const entry of entries) {
    const m = manifests.get(entry.idx);
    if (!m) continue;
    for (const r of activeManifestReaders(m)) {
      const role = r.role ?? roleOf(r.reader);
      if (role === 'specialist-batched') {
        specialistBatched = true;
        roles.add('specialist-batched');
        for (const c of r.checklists ?? []) checklists.add(c);
      } else if (role === 'specialist' && r.name) {
        roles.add(`specialist/${r.name}`);
        checklists.add(r.name);
      } else {
        roles.add(role);
        for (const c of r.checklists ?? []) checklists.add(c);
      }
      for (const cls of r.classes ?? []) targetedClasses.add(cls);
      if (role === 'outside-voice' && r.docs_only !== true) nonDocsOnlyOutsideVoice = true;
      if (r.brief_profile !== 'light-reliability') fullProfileRoles.add(role === 'specialist' && r.name ? `specialist/${r.name}` : role);
    }
    // Include any audit readers that produced outputs in the ledger (outside-voice#3).
    const evs = eventsByIdx.get(entry.idx) ?? [];
    for (const e of evs) {
      if (e.event === 'output' && typeof e.reader === 'string' && roleOf(e.reader) === 'audit') {
        auditReaders.add(e.reader.split('#')[0]!);
      }
    }
  }
  return { roles, checklists, targetedClasses, specialistBatched, nonDocsOnlyOutsideVoice, fullProfileRoles, auditReaders };
}

function latestCoversPriorCoverage(prior: PassCoverage, latest: PassCoverage): boolean {
  if (prior.roles.size === 0 && prior.auditReaders.size === 0) return false;
  for (const role of prior.roles) {
    if (role === 'specialist-batched') {
      const coveredByIndividuals = prior.checklists.size > 0 && [...prior.checklists].every(c => latest.checklists.has(c));
      if (!latest.specialistBatched && !coveredByIndividuals) return false;
    } else if (role.startsWith('specialist/')) {
      const name = role.slice('specialist/'.length);
      if (!latest.roles.has(role) && !(latest.specialistBatched && latest.checklists.has(name))) return false;
    } else if (!latest.roles.has(role)) {
      return false;
    }
  }
  for (const c of prior.checklists) if (!latest.checklists.has(c)) return false;
  for (const cls of prior.targetedClasses) if (!latest.targetedClasses.has(cls)) return false;
  for (const aud of prior.auditReaders) if (!latest.auditReaders.has(aud)) return false;
  if (prior.nonDocsOnlyOutsideVoice && !latest.nonDocsOnlyOutsideVoice) return false;
  for (const fullRole of prior.fullProfileRoles) {
    if (fullRole.startsWith('specialist/') && latest.fullProfileRoles.has('specialist-batched')) continue;
    if (!latest.fullProfileRoles.has(fullRole)) return false;
  }
  return true;
}

function latestJudgeEventsByPath(events: readonly LedgerEvent[], folder: string): { ok: true; judgedFiles: string[] } | { ok: false } {
  const lastByJudged = new Map<string, LedgerEvent>();
  let anyJudge = false;
  for (const e of events) {
    if (e.event !== 'judge') continue;
    anyJudge = true;
    const key = typeof e.judged === 'string' ? path.resolve(e.judged) : '';
    if (!key) return { ok: false };
    lastByJudged.set(key, e);
  }
  if (!anyJudge || lastByJudged.size === 0) return { ok: false };
  const judgedFiles: string[] = [];
  for (const e of lastByJudged.values()) {
    if (e.ok !== true || typeof e.judged !== 'string' || typeof e.judged_sha256 !== 'string') return { ok: false };
    const judgedReal = isRealInside(e.judged, folder, true);
    if (!judgedReal) return { ok: false };
    try {
      if (promptHash(fs.readFileSync(judgedReal, 'utf8')) !== e.judged_sha256) return { ok: false };
    } catch {
      return { ok: false };
    }
    judgedFiles.push(judgedReal);
  }
  return { ok: true, judgedFiles };
}

function verifyLatestPassFile(
  entry: PassFileEntry,
  dirReal: string,
  workdir: string,
  baseName: string,
  mergeBase: string,
  expectedHead: string,
  expectedTree: string,
  boundReaders: ReadonlySet<string>,
): { ok: true; manifest: Manifest; events: LedgerEvent[]; exclusionKey: string } | { ok: false } {
  const ledgerReal = isRealInside(entry.file, dirReal, true);
  if (!ledgerReal) return { ok: false };
  const folder = path.dirname(ledgerReal);
  const manifestReal = isRealInside(path.join(folder, 'pass-manifest.json'), dirReal, true);
  if (!manifestReal) return { ok: false };
  let m: Manifest;
  try { m = JSON.parse(fs.readFileSync(manifestReal, 'utf8')) as Manifest; } catch { return { ok: false }; }
  if (typeof m.pass !== 'string' || !m.pass.trim() || m.pass !== m.pass.trim()) return { ok: false };
  if (m.pass !== `p${entry.passNum}` && m.pass !== entry.dirName) return { ok: false };
  if (typeof m.ledger !== 'string' || isRealInside(m.ledger, dirReal, true) !== ledgerReal) return { ok: false };
  if (typeof m.out !== 'string' || isRealInside(m.out, dirReal, false) !== folder) return { ok: false };
  if (m.citation) return { ok: false };
  if (typeof m.base !== 'string' || m.base.replace(/^origin\//, '') !== baseName) return { ok: false };
  if (resolveCommit(workdir, m.diff_base) !== mergeBase) return { ok: false };
  if (m.bound_head !== undefined && (typeof m.bound_head !== 'string' || m.bound_head.toLowerCase() !== expectedHead.toLowerCase())) return { ok: false };
  if (m.bound_tree !== undefined && parseTreeSha(m.bound_tree) !== expectedTree) return { ok: false };
  if (!entry.isVoices && (m.next !== 'full' || m.voices_only === true)) return { ok: false };

  const active = activeManifestReaders(m);
  if (!active.length) return { ok: false };
  const readerBases = resolveCommitsBatch(
    workdir,
    active.map(r => r.diff_base).filter((b): b is string => typeof b === 'string' && b.length > 0),
  );
  for (const r of active) {
    if (r.state !== 'collected') return { ok: false };
    if (r.diff_base && readerBases.get(r.diff_base) !== mergeBase) return { ok: false };
    if (!boundReaders.has(r.reader)) return { ok: false };
  }

  let v: ReturnType<typeof verify>;
  let events: LedgerEvent[];
  try {
    v = verify(ledgerReal);
    events = readLedger(ledgerReal);
  } catch {
    return { ok: false };
  }
  if (!v.clean || v.briefs <= 0 || v.voided > 0 || v.unavailable > 0 || v.cancelled > 0 || v.blocked.length > 0) return { ok: false };
  if (v.rows.some(r => (r.kind === 'OUTSIDE' && r.status === 'SAME_FAMILY') || (r.kind === 'FETCH' && r.status === 'VIOLATION'))) return { ok: false };
  if (!v.rows.some(r => r.kind === 'JUDGE' && r.status === 'OK')) return { ok: false };

  // Slice completeness (red-team#3)
  const sliceRows = verifySlices(events, v.rows);
  if (sliceRows.some(r => r.status !== 'MATCH')) return { ok: false };

  // Outside-voice provenance (red-team#3): if an outside-voice reader ran, require completed cross-family proof
  const hasOutsideVoice = active.some(r => (r.role ?? roleOf(r.reader)) === 'outside-voice');
  if (hasOutsideVoice) {
    const ov = outsideVoiceRecord(ledgerReal);
    if (!ov || ov.status !== 'completed') return { ok: false };
  }

  // Exclude-record consistency (red-team#3)
  const exRec = renderedExcludeDigest(events);
  if (!exRec.ok) return { ok: false };

  const activeNames = new Set(active.map(r => r.reader));
  const renderedActive = new Set<string>();
  const outputActive = new Set<string>();
  for (const e of events) {
    if ((PASS_BEARING_EVENTS.has(e.event) || e.pass !== undefined) && e.pass !== undefined && e.pass !== m.pass) return { ok: false };
    for (const pField of [e.file, e.merged]) {
      if (typeof pField === 'string' && !isRealInside(pField, folder, true)) return { ok: false };
    }
    if (e.event === 'rendered' && typeof e.reader === 'string' && activeNames.has(e.reader)) {
      if (parseTreeSha(e.tree) !== expectedTree) return { ok: false };
      if (e.diff_slice !== undefined && e.diff_slice !== null && e.diff_slice !== false) return { ok: false };
      renderedActive.add(e.reader);
    } else if (e.event === 'output' && typeof e.reader === 'string' && activeNames.has(e.reader)) {
      if (parseTreeSha(e.tree) !== expectedTree || e.reported_tree !== e.tree || e.tree_ok !== true) return { ok: false };
      outputActive.add(e.reader);
    }
  }
  if (renderedActive.size !== activeNames.size || outputActive.size !== activeNames.size) return { ok: false };

  const judged = latestJudgeEventsByPath(events, folder);
  if (!judged.ok) return { ok: false };
  for (const jf of judged.judgedFiles) {
    if (!hasZeroBlockersInFindingsFile(jf)) return { ok: false };
  }
  return { ok: true, manifest: m, events, exclusionKey: manifestExclusionKey(m, exRec.digest) };
}

function coversWholePrRow(row: Row, workdir: string, mergeBase: string): boolean {
  if (row.fix_base !== undefined && row.fix_base !== null) return false;
  if (row.scope !== undefined && row.scope !== null && row.scope !== 'full') return false;
  if (row.diff_base !== undefined && row.diff_base !== null) return resolveCommit(workdir, row.diff_base) === mergeBase;
  if (row.range_base !== undefined && row.range_base !== null) return resolveCommit(workdir, row.range_base) === mergeBase;
  return true;
}

function isRowOpenOrBlocking(r: Row, runDirReal?: string): boolean {
  if (r.findings_unread) return true;
  if (typeof r.findings === 'number' && Number.isFinite(r.findings) && r.findings > 0) return true;
  if (Array.isArray(r.findings)) {
    for (const f of r.findings) {
      if (!f || typeof f !== 'object') return true;
      if (isReopenedFinding(f) || isGateFinding(f) || isOpenFindingEntry(f)) return true;
    }
  }
  if (r.status_source === 'derived') return !isVerifiedDerivedZeroBlockerRow(r, runDirReal);
  if (typeof r.status === 'string') {
    const st = r.status.trim().toLowerCase();
    if (st && !CLEAN_STATUS.has(st)) return true;
  }
  for (const k of ZERO_COUNT_KEYS) if (!isZeroCount(r[k])) return true;
  return false;
}

function hasOpenSiblingRowAtOrAfter(
  rows: readonly Row[],
  afterMs: number,
  expectedHead: string,
  expectedTree: string,
  runDirReal?: string,
): boolean {
  for (const r of rows) {
    if (!r || !NON_REVIEW_LOOP_SKILLS.has(r.skill)) continue;
    const ts = rowTimeMs(r);
    const sameHead = typeof r.commit_full === 'string' && r.commit_full.toLowerCase() === expectedHead;
    const sameTree = parseTreeSha(r.tree) === expectedTree
      || parseTreeSha(r.wtree) === expectedTree
      || parseTreeSha(r.review_binding?.start_wtree) === expectedTree
      || parseTreeSha(r.review_binding?.end_wtree) === expectedTree;
    if ((!Number.isFinite(ts) || ts < afterMs) && !sameHead && !sameTree) continue;
    if (isRowOpenOrBlocking(r, runDirReal)) return true;
  }
  return false;
}

function priorSiblingHasGateOrReopened(rows: readonly Row[], passNum: number, priorTrees: ReadonlySet<string>, priorCommit: string, runDirReal?: string): boolean {
  const passPrefix = `p${passNum}/`;
  const voicesPrefix = `p${passNum}-voices/`;
  for (const r of rows) {
    if (!r || !NON_REVIEW_LOOP_SKILLS.has(r.skill)) continue;
    const matchesPass = r.pass === passNum
      || (typeof r.commit_full === 'string' && priorCommit && r.commit_full.toLowerCase() === priorCommit)
      || priorTrees.has(parseTreeSha(r.tree))
      || priorTrees.has(parseTreeSha(r.wtree))
      || priorTrees.has(parseTreeSha(r.review_binding?.start_wtree))
      || (Array.isArray(r.findings) && r.findings.some((f: Row) => typeof f?.ledger_id === 'string' && (f.ledger_id.startsWith(passPrefix) || f.ledger_id.startsWith(voicesPrefix))));
    if (!matchesPass) continue;
    if (Array.isArray(r.findings) && r.findings.some((f: Row) => isReopenedFinding(f) || isGateFinding(f))) return true;
    if (r.status_source === 'derived' && typeof r.findings_file === 'string') {
      const resolved = resolveSafeFile(r.findings_file, runDirReal);
      if (!resolved || typeof r.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(r.findings_sha256)) return true;
      try { if (sha256Bytes(resolved) !== r.findings_sha256.toLowerCase()) return true; } catch { return true; }
      if (fileHasReopenedOrGate(resolved)) return true;
    }
  }
  return false;
}

interface BranchCommitEntry {
  sha: string;
  tree: string;
  isMerge: boolean;
  changes: Array<{ file: string; oldBlob: string; newBlob: string }>;
}

interface BranchHistory {
  ancestors: Set<string>;
  mergeBaseTree: string;
  /** First-parent commits from oldest (child of mergeBase) to newest (expectedHead). */
  commitsOldestFirst: BranchCommitEntry[];
}

function loadBranchHistory(workdir: string, mergeBase: string, expectedHead: string): BranchHistory {
  const ancestors = new Set<string>([mergeBase.toLowerCase()]);
  const revOut = gitOut(workdir, ['rev-list', '--end-of-options', `^${mergeBase}`, expectedHead]);
  for (const line of revOut.split(/\r?\n/)) {
    const sha = line.trim().toLowerCase();
    if (SHA.test(sha)) ancestors.add(sha);
  }
  const mergeBaseTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${mergeBase}^{tree}`]).toLowerCase();
  const raw = gitOut(workdir, [
    '-c', 'core.quotePath=false',
    'log', '--first-parent', '-m', '--no-renames', '--no-abbrev',
    '--format=%x1e%H%x00%T%x00%P', '--raw',
    '--end-of-options', `${mergeBase}..${expectedHead}`,
  ]);
  const newestFirst: BranchCommitEntry[] = [];
  for (const rec of raw.split('\x1e')) {
    const trimmed = rec.trim();
    if (!trimmed) continue;
    const lines = trimmed.split(/\r?\n/);
    const [shaRaw, treeRaw, parentsRaw] = (lines[0] ?? '').split('\0');
    const sha = (shaRaw ?? '').trim().toLowerCase();
    const tree = (treeRaw ?? '').trim().toLowerCase();
    if (!SHA.test(sha) || !SHA.test(tree)) continue;
    const parents = (parentsRaw ?? '').trim().split(/\s+/).filter(Boolean);
    const changes: Array<{ file: string; oldBlob: string; newBlob: string }> = [];
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i]!;
      if (!l.startsWith(':')) continue;
      const tabIdx = l.indexOf('\t');
      if (tabIdx < 0) continue;
      const parts = l.slice(1, tabIdx).trim().split(/\s+/);
      const file = l.slice(tabIdx + 1).trim();
      if (parts.length >= 4 && file) {
        changes.push({ file, oldBlob: parts[2]!.toLowerCase(), newBlob: parts[3]!.toLowerCase() });
      }
    }
    newestFirst.push({ sha, tree, isMerge: parents.length > 1, changes });
  }
  return { ancestors, mergeBaseTree, commitsOldestFirst: newestFirst.reverse() };
}

function excludedPathSetFromManifest(m: Manifest | undefined): Set<string> {
  const out = new Set<string>();
  const ex = m?.review_exclude as Row | undefined;
  if (Array.isArray(ex?.applied)) for (const p of ex.applied) if (typeof p === 'string') out.add(p);
  if (Array.isArray(ex?.patterns)) for (const p of ex.patterns) if (typeof p === 'string') out.add(p);
  return out;
}

/**
 * Verify a real non-empty non-merge PR code change occurred between the prior pass and expectedHead.
 * Uses preloaded branch history (zero subprocess spawns per pass). Blocks pure base merges,
 * revert bounces back to identical blobs, and doc/excluded-only tweaks for code blockers.
 */
function hasRealCodeChangeSincePriorPass(
  history: BranchHistory,
  expectedTree: string,
  priorRow: Row,
  priorTrees: ReadonlySet<string>,
  priorBlockers: readonly LedgerBlocker[],
  latestManifest: Manifest | undefined,
): boolean {
  const priorCommit = typeof priorRow.commit_full === 'string' && SHA.test(priorRow.commit_full) ? priorRow.commit_full.toLowerCase() : '';
  if (!priorCommit || !history.ancestors.has(priorCommit)) return false;

  const startTree = parseTreeSha(priorRow.review_binding?.start_wtree) || [...priorTrees][0] || '';
  if (!startTree || startTree === expectedTree) return false;

  let afterIdx = -1;
  for (let i = history.commitsOldestFirst.length - 1; i >= 0; i--) {
    if (history.commitsOldestFirst[i]!.tree === startTree) { afterIdx = i + 1; break; }
  }
  if (afterIdx < 0 && history.mergeBaseTree === startTree) afterIdx = 0;
  if (afterIdx < 0 || afterIdx >= history.commitsOldestFirst.length) return false;

  let nonMergeCount = 0;
  const touchedByNonMerge = new Set<string>();
  const firstOldBlob = new Map<string, string>();
  const lastNewBlob = new Map<string, string>();
  for (let i = afterIdx; i < history.commitsOldestFirst.length; i++) {
    const commit = history.commitsOldestFirst[i]!;
    if (!commit.isMerge) nonMergeCount += 1;
    for (const ch of commit.changes) {
      if (!firstOldBlob.has(ch.file)) firstOldBlob.set(ch.file, ch.oldBlob);
      lastNewBlob.set(ch.file, ch.newBlob);
      if (!commit.isMerge) touchedByNonMerge.add(ch.file);
    }
  }
  if (nonMergeCount === 0 || touchedByNonMerge.size === 0) return false;

  const excluded = excludedPathSetFromManifest(latestManifest);
  const priorBlockerPaths = new Set(
    priorBlockers.map(b => (typeof b.locus === 'string' ? b.locus.replace(/:\d+$/, '').replace(/^\.\//, '') : '')).filter(Boolean),
  );

  for (const file of touchedByNonMerge) {
    if (firstOldBlob.get(file) === lastNewBlob.get(file)) continue;
    if (excluded.has(file)) continue;
    if (!DOC_OR_META_PATH.test(file) || priorBlockerPaths.has(file)) return true;
  }
  return false;
}

export function resolveEffectiveRunDir(run: string | undefined, files: readonly string[]): string | undefined {
  if (run) {
    const r = safeRealpath(run);
    if (r) return r;
  }
  const parents = files.map(f => safeRealpath(path.dirname(path.dirname(path.resolve(f))))).filter((p): p is string => Boolean(p));
  if (!parents.length) return undefined;
  let common = parents[0]!;
  for (const p of parents.slice(1)) {
    while (common && p !== common && !p.startsWith(common + path.sep)) {
      const next = path.dirname(common);
      if (next === common) return undefined;
      common = next;
    }
  }
  return common || undefined;
}

interface VerifiedPriorPassContext {
  history: BranchHistory;
  expectedTree: string;
  runDirReal: string;
  latestRow: Row;
  latestPassStarted: number;
  latestCoverage: PassCoverage;
  latestExclusionKeys: ReadonlyMap<boolean, string>;
  primaryLatestManifest: Manifest | undefined;
  inRunRows: readonly Row[];
  dedupedPassRows: readonly Row[];
  ledgers: readonly (readonly LedgerBlocker[])[];
  ledgerPasses: readonly { started: number }[];
}

function canClearPriorPass(passNum: number, priorEntries: readonly PassFileEntry[], ctx: VerifiedPriorPassContext): boolean {
  if (!priorEntries.every(e => Number.isFinite(ctx.ledgerPasses[e.idx]?.started) && ctx.ledgerPasses[e.idx]!.started < ctx.latestPassStarted)) return false;
  const priorRows = ctx.dedupedPassRows.filter(r => r.pass === passNum);
  if (priorRows.length !== 1) return false;
  const priorRow = priorRows[0]!;
  if (!validScope(priorRow.review_scope) || priorRow.review_scope !== ctx.latestRow.review_scope) return false;
  if (Array.isArray(priorRow.findings) && priorRow.findings.some(f => isReopenedFinding(f) || isGateFinding(f))) return false;
  if (priorRow.status_source === 'derived') {
    if (typeof priorRow.findings_file !== 'string' || typeof priorRow.findings_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(priorRow.findings_sha256)) return false;
    const resolvedPrior = resolveSafeFile(priorRow.findings_file, ctx.runDirReal);
    if (!resolvedPrior) return false;
    try { if (sha256Bytes(resolvedPrior) !== priorRow.findings_sha256.toLowerCase()) return false; } catch { return false; }
    if (fileHasReopenedOrGate(resolvedPrior)) return false;
  }

  const priorTrees = new Set<string>();
  const rowStartTree = parseTreeSha(priorRow.review_binding?.start_wtree);
  if (rowStartTree) priorTrees.add(rowStartTree);
  const priorManifests = new Map<number, Manifest>();
  const priorEvents = new Map<number, LedgerEvent[]>();

  for (const pe of priorEntries) {
    const ledgerReal = isRealInside(pe.file, ctx.runDirReal, true);
    if (!ledgerReal) return false;
    const folder = path.dirname(ledgerReal);
    const mPath = isRealInside(path.join(folder, 'pass-manifest.json'), ctx.runDirReal, true);
    if (!mPath) return false;
    let m: Manifest;
    let evs: LedgerEvent[];
    try {
      m = JSON.parse(fs.readFileSync(mPath, 'utf8')) as Manifest;
      evs = readLedger(ledgerReal);
    } catch {
      return false;
    }
    const exRec = renderedExcludeDigest(evs);
    if (!exRec.ok) return false;
    const priorExKey = manifestExclusionKey(m, exRec.digest);
    const latestExKey = ctx.latestExclusionKeys.get(pe.isVoices) ?? ctx.latestExclusionKeys.get(false);
    if (latestExKey === undefined || priorExKey !== latestExKey) return false;

    const judged = latestJudgeEventsByPath(evs, folder);
    if (!judged.ok || judged.judgedFiles.some(jf => fileHasReopenedOrGate(jf))) return false;

    for (const e of evs) {
      if (e.event === 'rendered' || e.event === 'output') {
        const t = parseTreeSha(e.tree);
        if (t) priorTrees.add(t);
      }
    }
    priorManifests.set(pe.idx, m);
    priorEvents.set(pe.idx, evs);
  }
  if (priorTrees.size === 0 || priorTrees.has(ctx.expectedTree)) return false;

  const priorCommit = typeof priorRow.commit_full === 'string' ? priorRow.commit_full.toLowerCase() : '';
  if (priorSiblingHasGateOrReopened(ctx.inRunRows, passNum, priorTrees, priorCommit, ctx.runDirReal)) return false;

  const priorBlockers = priorEntries.flatMap(pe => ctx.ledgers[pe.idx] ?? []);
  if (!hasRealCodeChangeSincePriorPass(ctx.history, ctx.expectedTree, priorRow, priorTrees, priorBlockers, ctx.primaryLatestManifest)) {
    return false;
  }

  const priorCoverage = collectPassCoverage(priorEntries, priorManifests, priorEvents);
  return latestCoversPriorCoverage(priorCoverage, ctx.latestCoverage);
}

function collectPassEntries(files: readonly string[], ledgerPasses: readonly { fixCheck?: boolean }[]): PassFileEntry[] | null {
  const entries: PassFileEntry[] = [];
  const seenCanon = new Set<string>();
  const seenDirName = new Map<string, string>();
  for (let i = 0; i < files.length; i++) {
    const parsed = parsePassDir(files[i]!);
    if (!parsed) continue;
    if (ledgerPasses[i]?.fixCheck) continue;
    const canon = canonicalPath(path.resolve(files[i]!));
    if (seenCanon.has(canon)) continue;
    const prevCanon = seenDirName.get(parsed.dirName);
    if (prevCanon !== undefined && prevCanon !== canon) return null;
    seenCanon.add(canon);
    seenDirName.set(parsed.dirName, canon);
    entries.push({ idx: i, file: files[i]!, canonical: canon, ...parsed });
  }
  return entries;
}

export interface ExactHeadClearingInput {
  workdir: string;
  head: string;
  base: string;
  since: string;
  run?: string;
  files: readonly string[];
  rows: readonly Row[];
  ledgers: readonly (readonly LedgerBlocker[])[];
  ledgerPasses: readonly { name?: string; started: number; fixCheck?: boolean; targetedOnly?: boolean; judged?: boolean; ids?: readonly string[] }[];
  runStages: ReviewStagesReport;
  reviewedTree?: string;
}

/**
 * Determine which prior-pass ledger file indices (0-based indices into `input.files`)
 * have their unrecorded blockers verified-cleared by a strictly later, complete,
 * identical-scope, whole-PR, exact-head clean full review pass on disk.
 */
export function computeExactHeadClearedPasses(input: ExactHeadClearingInput): { clearedFileIndices: Set<number>; runDirReal?: string } {
  const empty = { clearedFileIndices: new Set<number>() };
  const { workdir, head, base, since, run, files, rows, ledgers, ledgerPasses, runStages, reviewedTree } = input;
  if (files.length < 2 || !SHA.test(head)) return empty;
  if (!runStages.review_complete || !runStages.workdir_clean || runStages.incomplete.length > 0 || runStages.stale.length > 0 || runStages.carried !== undefined || !runStages.bound.length) {
    return empty;
  }

  const runDirReal = resolveEffectiveRunDir(run, files);
  if (!runDirReal) return empty;

  const sinceMs = Date.parse(since);
  const inRunRows = rows.filter(r => r && r.via === 'ship' && isAuthoritativeForChannel(r) && Number.isFinite(rowTimeMs(r)) && (!Number.isFinite(sinceMs) || rowTimeMs(r) >= sinceMs));
  const dedupedPassRows = dedupeVerifiedCleanPassRows(inRunRows, { runDirReal, keyByChannel: true });

  const entries = collectPassEntries(files, ledgerPasses);
  if (!entries || entries.length < 2) return { clearedFileIndices: new Set<number>(), runDirReal };

  const latestPassNum = Math.max(...entries.map(e => e.passNum));
  const latestEntries = entries.filter(e => e.passNum === latestPassNum);
  const primaryLatest = latestEntries.find(e => !e.isVoices);
  if (!primaryLatest || latestEntries.some(e => (ledgers[e.idx]?.length ?? 0) > 0)) return { clearedFileIndices: new Set<number>(), runDirReal };

  const latestRows = dedupedPassRows.filter(r => r.pass === latestPassNum);
  if (latestRows.length !== 1) return { clearedFileIndices: new Set<number>(), runDirReal };
  const latestRow = latestRows[0]!;
  if (!isVerifiedCleanPassRow(latestRow, runDirReal)) return { clearedFileIndices: new Set<number>(), runDirReal };

  let expectedHead = head.toLowerCase();
  let expectedTree = '';
  if (reviewedTree) {
    if (!SHA.test(reviewedTree)) return { clearedFileIndices: new Set<number>(), runDirReal };
    const rowHead = typeof latestRow.commit_full === 'string' && SHA.test(latestRow.commit_full) ? latestRow.commit_full.toLowerCase() : '';
    if (!rowHead || spawnSync('git', ['merge-base', '--is-ancestor', rowHead, head], { cwd: workdir, timeout: 30_000 }).status !== 0) {
      return { clearedFileIndices: new Set<number>(), runDirReal };
    }
    if (gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${rowHead}^{tree}`]).toLowerCase() !== reviewedTree.toLowerCase()) {
      return { clearedFileIndices: new Set<number>(), runDirReal };
    }
    expectedHead = rowHead;
    expectedTree = reviewedTree.toLowerCase();
  } else {
    if (!isWorkdirClean(workdir)) return { clearedFileIndices: new Set<number>(), runDirReal };
    expectedTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]).toLowerCase();
    if (!SHA.test(expectedTree)) return { clearedFileIndices: new Set<number>(), runDirReal };
  }

  if (parseTreeSha(runStages.tree) !== expectedTree || latestRow.commit_full.toLowerCase() !== expectedHead) return { clearedFileIndices: new Set<number>(), runDirReal };
  if (parseTreeSha(latestRow.tree) !== expectedTree || parseTreeSha(latestRow.wtree) !== expectedTree) return { clearedFileIndices: new Set<number>(), runDirReal };
  if (parseTreeSha(latestRow.review_binding?.start_wtree) !== expectedTree || parseTreeSha(latestRow.review_binding?.end_wtree) !== expectedTree) {
    return { clearedFileIndices: new Set<number>(), runDirReal };
  }

  const baseName = base.replace(/^origin\//, '');
  const mergeBase = uniqueMergeBase(workdir, baseName, expectedHead);
  if (!mergeBase || !coversWholePrRow(latestRow, workdir, mergeBase)) return { clearedFileIndices: new Set<number>(), runDirReal };
  const latestRowTime = rowTimeMs(latestRow);
  if (hasOpenSiblingRowAtOrAfter(inRunRows, Number.isFinite(latestRowTime) ? latestRowTime : Infinity, expectedHead, expectedTree, runDirReal)) {
    return { clearedFileIndices: new Set<number>(), runDirReal };
  }

  const boundReaders = new Set(runStages.bound.map(s => s.reader));
  const latestManifests = new Map<number, Manifest>();
  const latestEvents = new Map<number, LedgerEvent[]>();
  const latestExclusionKeys = new Map<boolean, string>();
  for (const entry of latestEntries) {
    const verified = verifyLatestPassFile(entry, runDirReal, workdir, baseName, mergeBase, expectedHead, expectedTree, boundReaders);
    if (!verified.ok) return { clearedFileIndices: new Set<number>(), runDirReal };
    latestManifests.set(entry.idx, verified.manifest);
    latestEvents.set(entry.idx, verified.events);
    latestExclusionKeys.set(entry.isVoices, verified.exclusionKey);
  }
  const latestCoverage = collectPassCoverage(latestEntries, latestManifests, latestEvents);
  const latestStarts = latestEntries.map(e => ledgerPasses[e.idx]?.started ?? NaN).filter(Number.isFinite);
  if (!latestStarts.length) return { clearedFileIndices: new Set<number>(), runDirReal };
  const latestPassStarted = Math.min(...latestStarts);

  const history = loadBranchHistory(workdir, mergeBase, expectedHead);
  const clearedFileIndices = new Set<number>();
  const priorCtx: VerifiedPriorPassContext = {
    history, expectedTree, runDirReal, latestRow, latestPassStarted,
    latestCoverage, latestExclusionKeys, primaryLatestManifest: latestManifests.get(primaryLatest.idx),
    inRunRows, dedupedPassRows, ledgers, ledgerPasses,
  };
  for (const k of new Set(entries.filter(e => e.passNum < latestPassNum).map(e => e.passNum))) {
    const priorEntries = entries.filter(e => e.passNum === k);
    if (canClearPriorPass(k, priorEntries, priorCtx)) {
      for (const pe of priorEntries) clearedFileIndices.add(pe.idx);
    }
  }
  return { clearedFileIndices, runDirReal };
}
