/**
 * review-exact-head-clearing — verified exact-head full-pass clearing of prior-pass
 * unrecorded blockers and safe deduplication of consistent verified-clean pass rows.
 *
 * Strictly fail-closed:
 *   - Never writes, mutates, or synthesizes review-log rows or commit trailers.
 *   - Prior-pass unrecorded blockers clear automatically ONLY when a strictly later,
 *     complete, identical-scope, whole-PR, exact-head clean full review pass is
 *     cryptographically verified on disk (git HEAD^{tree}, clean worktree, unique
 *     merge-base, pass-manifest.json, verified dispatch ledger, verified judged.jsonl,
 *     bound stage report with zero stale/incomplete/carried stages, verified clean
 *     review-log row, non-empty code change vs prior tree, identical review_scope and
 *     exclusions, and complete coverage of every prior pass role and checklist).
 *   - Duplicate skill="review" rows on the exact same (pass, commit_full, tree)
 *     collapse ONLY when every row in the group is independently verified-clean,
 *     shares identical scope metadata, and carries zero conflicting or reopened
 *     findings. Any conflict, ambiguity, or unverified row stays uncollapsed so
 *     eligibility refuses with REVIEW_EVIDENCE_AMBIGUOUS.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readJsonl } from './headless-artifacts';
import { isAuthoritativeForChannel, isLabOriginatedRecord } from './lab-provenance';
import { promptHash } from './review-brief-check';
import { rank, readLedger, roleOf, verify, type LedgerBlocker } from './review-ledger';
import type { Manifest, PassReader } from './review-pass';
import { isWorkdirClean, type ReviewStagesReport } from './review-stages-validate';
import { spawnSync } from './spawn-sync';

type Row = Record<string, any>;

const SHA = /^[0-9a-f]{40,64}$/i;
const VALID_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);
const CLEAN_STATUS = new Set(['clean', 'passed']);
const CLOSED_ACTIONS = new Set(['fixed', 'auto-fixed', 'deferred', 'noted', 'skipped', 'kept', 'restored']);
const ZERO_COUNT_KEYS = ['issues_found', 'critical', 'findings_open', 'unresolved', 'critical_gaps'] as const;
const NON_REVIEW_LOOP_SKILLS = new Set(['adversarial-review', 'edge-case-audit', 'review-fix-check', 'review-late-defer']);

const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const validScope = (v: unknown): v is string => typeof v === 'string' && VALID_SCOPES.has(v);
const isZeroCount = (v: unknown): boolean => v === undefined || v === null || v === 0;

function parseTreeSha(value: unknown): string {
  if (typeof value !== 'string') return '';
  const sha = value.trim().split(/\s+/)[0] ?? '';
  return SHA.test(sha) ? sha.toLowerCase() : '';
}

function rowTimeMs(row: Row): number {
  const raw = row.review_binding?.started_at ?? row.timestamp;
  return typeof raw === 'string' ? Date.parse(raw) : NaN;
}

function sha256Bytes(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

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
    if (!trimmed || trimmed.startsWith('-') || !/^[0-9a-f]{7,64}$/i.test(trimmed)) {
      out.set(raw, null);
    } else {
      valid.push(raw);
    }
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

function isRealInside(target: string, rootReal: string): string | null {
  if (!target || !fs.existsSync(target)) return null;
  const resolved = fs.realpathSync(target);
  const rel = path.relative(rootReal, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let cur = path.resolve(target);
  while (true) {
    if (fs.lstatSync(cur).isSymbolicLink()) return null;
    if (fs.realpathSync(cur) === rootReal) break;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return resolved;
}

function resolveSafeFile(target: string, rootReal?: string): string | null {
  if (rootReal) return isRealInside(target, rootReal);
  if (!target || !fs.existsSync(target)) return null;
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return null;
    const resolved = fs.realpathSync(target);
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

export function isGateFinding(f: Row): boolean {
  if (!f || typeof f !== 'object') return false;
  return (f.gate !== undefined && f.gate !== null) || (f.gate_id !== undefined && f.gate_id !== null);
}

function isOpenFindingEntry(f: Row): boolean {
  if (!f || typeof f !== 'object') return true;
  const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
  const fst = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
  const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
  if (act === 'open' || fst === 'open' || disp === 'open') return true;
  if (f.blocking === true && !CLOSED_ACTIONS.has(act)) return true;
  return false;
}

function hasZeroBlockersInFindingsFile(file: string): boolean {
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

function fileHasReopenedOrGate(file: string): boolean {
  let read: ReturnType<typeof readJsonl>;
  try { read = readJsonl(file); } catch { return true; }
  if (read.errors.length) return true;
  return read.rows.some(j => isReopenedFinding(j) || isGateFinding(j));
}

function isVerifiedDerivedZeroBlockerRow(row: Row, runDirReal?: string): boolean {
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
  if (row.wtree !== undefined && parseTreeSha(row.wtree) !== tree) return false;
  if (parseTreeSha(row.review_binding?.start_wtree) !== tree || parseTreeSha(row.review_binding?.end_wtree) !== tree) return false;
  if (row.status_source === 'derived') {
    if (!isVerifiedDerivedZeroBlockerRow(row, runDirReal)) return false;
    if (row.findings !== undefined) {
      if (!Array.isArray(row.findings)) return false;
      for (const f of row.findings) {
        if (!f || typeof f !== 'object') return false;
        if (isReopenedFinding(f) || isGateFinding(f) || f.blocking === true) return false;
        const r = rank(f.severity);
        if (isOpenFindingEntry(f) && (r === null || r >= 4)) return false;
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

function findingMergeKey(f: Row): string | null {
  if (typeof f.ledger_id === 'string' && f.ledger_id.trim()) return `lid:${f.ledger_id.trim()}`;
  if (typeof f.fingerprint === 'string' && f.fingerprint.trim()) return `fp:${f.fingerprint.trim()}`;
  if (typeof f.id === 'string' && f.id.trim()) return `id:${f.id.trim()}`;
  return null;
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

function mergeConsistentVerifiedCleanGroup(group: readonly Row[], runDirReal?: string): Row | null {
  const sig = scopeSignature(group[0]!);
  const byKey = new Map<string, Row>();
  const keyless: Row[] = [];
  for (const row of group) {
    if (!isVerifiedCleanPassRow(row, runDirReal) || scopeSignature(row) !== sig) return null;
    if (!Array.isArray(row.findings) || typeof row.findings_from === 'string') continue;
    for (const f of row.findings) {
      const k = findingMergeKey(f);
      if (!k) { keyless.push(f); continue; }
      const prev = byKey.get(k);
      if (prev) {
        const prevAct = typeof prev.action === 'string' ? prev.action.trim().toLowerCase() : '';
        const nextAct = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
        if (prevAct && nextAct && prevAct !== nextAct) return null;
        if (typeof prev.blocking === 'boolean' && typeof f.blocking === 'boolean' && prev.blocking !== f.blocking) return null;
      }
      byKey.set(k, f);
    }
  }
  const base = group[group.length - 1]!;
  const mergedFindings = [...byKey.values(), ...keyless];
  return mergedFindings.length > 0 || Array.isArray(base.findings) ? { ...base, findings: mergedFindings } : base;
}

/**
 * Deduplicate skill="review" rows:
 *   1. Collapse exact (pass, head, started_at|timestamp) duplicates (keeping latest).
 *   2. Collapse duplicate rows on the exact same (pass, commit_full, tree) ONLY when
 *      every row in the group is independently verified-clean, shares identical scope
 *      metadata, and has zero conflicting dispositions. Otherwise preserve all rows so
 *      downstream eligibility fails closed with REVIEW_EVIDENCE_AMBIGUOUS.
 */
export function dedupeVerifiedCleanPassRows(
  rows: readonly Row[],
  opts?: { runDirReal?: string; keyByChannel?: boolean },
): Row[] {
  const byExact = new Map<string, Row>();
  rows.filter(r => r && r.skill === 'review').forEach((r, i) => {
    const head = r.commit_full ?? r.commit;
    const ch = opts?.keyByChannel ? (isLabOriginatedRecord(r) ? 'lab' : 'stable') : '';
    const key = head ? JSON.stringify([ch, r.pass ?? null, head, r.review_binding?.started_at ?? r.timestamp ?? '']) : `#${i}`;
    if (byExact.has(key)) byExact.delete(key);
    byExact.set(key, r);
  });
  const exact = [...byExact.values()];
  const groups = new Map<string, number[]>();
  exact.forEach((r, idx) => {
    const tree = parseTreeSha(r.tree);
    if (!positive(r.pass) || typeof r.commit_full !== 'string' || !SHA.test(r.commit_full) || !tree) return;
    const ch = opts?.keyByChannel ? (isLabOriginatedRecord(r) ? 'lab' : 'stable') : '';
    const gKey = JSON.stringify([ch, r.pass, r.commit_full.toLowerCase(), tree]);
    const list = groups.get(gKey) ?? [];
    list.push(idx);
    groups.set(gKey, list);
  });
  const collapsedAt = new Map<number, Row>();
  const skip = new Set<number>();
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const merged = mergeConsistentVerifiedCleanGroup(indices.map(i => exact[i]!), opts?.runDirReal);
    if (!merged) continue;
    const keepIdx = indices[indices.length - 1]!;
    collapsedAt.set(keepIdx, merged);
    for (const i of indices) if (i !== keepIdx) skip.add(i);
  }
  const out: Row[] = [];
  exact.forEach((r, idx) => {
    if (skip.has(idx)) return;
    out.push(collapsedAt.get(idx) ?? r);
  });
  return out;
}

interface PassFileEntry {
  idx: number;
  file: string;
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

function excludeFingerprint(m: Manifest | null): string {
  if (!m) return '';
  const ex = m.review_exclude as Record<string, unknown> | undefined;
  if (ex && typeof ex.digest === 'string' && ex.digest.trim()) return `digest:${ex.digest.trim()}`;
  if (ex && typeof ex.patterns_sha256 === 'string' && ex.patterns_sha256.trim()) return `pat:${ex.patterns_sha256.trim()}`;
  if (typeof m.disclosure === 'string' && m.disclosure.trim()) return `disc:${m.disclosure.trim()}`;
  return '';
}

function activeManifestReaders(m: Manifest): PassReader[] {
  return Array.isArray(m.readers) ? m.readers.filter(r => !r.prompt_file && !r.quarantined && !r.superseded_by) : [];
}

function collectRolesAndChecklists(
  files: readonly PassFileEntry[],
  manifests: ReadonlyMap<string, Manifest>,
): { roles: Set<string>; checklists: Set<string>; specialistBatched: boolean } {
  const roles = new Set<string>();
  const checklists = new Set<string>();
  let specialistBatched = false;
  for (const entry of files) {
    const m = manifests.get(entry.dirName);
    if (m) {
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
        }
      }
    } else {
      for (const e of readLedger(entry.file)) {
        if ((e.event !== 'rendered' && e.event !== 'output') || typeof e.reader !== 'string') continue;
        const role = roleOf(e.reader);
        if (role === 'specialist-batched') {
          specialistBatched = true;
          roles.add('specialist-batched');
        } else if (role === 'specialist') {
          const name = e.reader.replace(/^specialist\//, '').split('#')[0]!;
          roles.add(`specialist/${name}`);
          checklists.add(name);
        } else {
          roles.add(role);
        }
      }
    }
  }
  return { roles, checklists, specialistBatched };
}

function latestCoversPriorRoles(
  prior: { roles: Set<string>; checklists: Set<string>; specialistBatched: boolean },
  latest: { roles: Set<string>; checklists: Set<string>; specialistBatched: boolean },
): boolean {
  if (prior.roles.size === 0) return false;
  for (const role of prior.roles) {
    if (role === 'specialist-batched') {
      if (!latest.specialistBatched && ![...prior.checklists].every(c => latest.checklists.has(c))) return false;
    } else if (role.startsWith('specialist/')) {
      const name = role.slice('specialist/'.length);
      if (!latest.roles.has(role) && !(latest.specialistBatched && latest.checklists.has(name))) return false;
    } else if (!latest.roles.has(role)) {
      return false;
    }
  }
  for (const c of prior.checklists) if (!latest.checklists.has(c)) return false;
  return true;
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
): { ok: true; manifest: Manifest } | { ok: false } {
  const ledgerReal = isRealInside(entry.file, dirReal);
  if (!ledgerReal) return { ok: false };
  const folder = path.dirname(ledgerReal);
  const manifestReal = isRealInside(path.join(folder, 'pass-manifest.json'), dirReal);
  if (!manifestReal) return { ok: false };
  let m: Manifest;
  try { m = JSON.parse(fs.readFileSync(manifestReal, 'utf8')) as Manifest; } catch { return { ok: false }; }
  if (typeof m.pass !== 'string' || !m.pass.trim()) return { ok: false };
  if (typeof m.base !== 'string' || m.base.replace(/^origin\//, '') !== baseName) return { ok: false };
  if (resolveCommit(workdir, m.diff_base) !== mergeBase) return { ok: false };
  if (m.bound_head && m.bound_head.toLowerCase() !== expectedHead.toLowerCase()) return { ok: false };
  if (m.bound_tree && parseTreeSha(m.bound_tree) !== expectedTree) return { ok: false };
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
  const v = verify(ledgerReal);
  if (!v.clean || v.briefs <= 0 || v.voided > 0 || v.unavailable > 0 || v.cancelled > 0 || v.blocked.length > 0) return { ok: false };
  if (v.rows.some(r => (r.kind === 'OUTSIDE' && r.status === 'SAME_FAMILY') || (r.kind === 'FETCH' && r.status === 'VIOLATION'))) return { ok: false };
  if (!v.rows.some(r => r.kind === 'JUDGE' && r.status === 'OK')) return { ok: false };

  const activeNames = new Set(active.map(r => r.reader));
  const renderedActive = new Set<string>();
  const outputActive = new Set<string>();
  let judgeCount = 0;
  for (const e of readLedger(ledgerReal)) {
    if (e.event === 'rendered' && typeof e.reader === 'string' && activeNames.has(e.reader)) {
      if (parseTreeSha(e.tree) !== expectedTree) return { ok: false };
      renderedActive.add(e.reader);
    } else if (e.event === 'output' && typeof e.reader === 'string' && activeNames.has(e.reader)) {
      if (parseTreeSha(e.tree) !== expectedTree || e.reported_tree !== e.tree || e.tree_ok !== true) return { ok: false };
      outputActive.add(e.reader);
    } else if (e.event === 'judge') {
      if (e.ok !== true || typeof e.judged !== 'string' || typeof e.judged_sha256 !== 'string') return { ok: false };
      const judgedReal = isRealInside(e.judged, folder);
      if (!judgedReal) return { ok: false };
      try {
        if (promptHash(fs.readFileSync(judgedReal, 'utf8')) !== e.judged_sha256) return { ok: false };
      } catch {
        return { ok: false };
      }
      if (!hasZeroBlockersInFindingsFile(judgedReal)) return { ok: false };
      judgeCount += 1;
    }
  }
  if (judgeCount === 0 || renderedActive.size !== activeNames.size || outputActive.size !== activeNames.size) return { ok: false };
  return { ok: true, manifest: m };
}

function coversWholePrRow(row: Row, workdir: string, mergeBase: string): boolean {
  if (row.fix_base !== undefined && row.fix_base !== null) return false;
  if (row.scope !== undefined && row.scope !== null && row.scope !== 'full') return false;
  if (row.diff_base !== undefined && row.diff_base !== null) return resolveCommit(workdir, row.diff_base) === mergeBase;
  if (row.range_base !== undefined && row.range_base !== null) return resolveCommit(workdir, row.range_base) === mergeBase;
  return true;
}

function hasOpenSiblingRowAtOrAfter(rows: readonly Row[], afterMs: number, expectedHead: string, expectedTree: string, runDirReal?: string): boolean {
  for (const r of rows) {
    if (!r || !NON_REVIEW_LOOP_SKILLS.has(r.skill)) continue;
    const ts = rowTimeMs(r);
    const sameHead = typeof r.commit_full === 'string' && r.commit_full.toLowerCase() === expectedHead;
    const sameTree = parseTreeSha(r.tree) === expectedTree || parseTreeSha(r.wtree) === expectedTree;
    if ((!Number.isFinite(ts) || ts < afterMs) && !sameHead && !sameTree) continue;
    if (Array.isArray(r.findings)) {
      for (const f of r.findings) {
        if (!f || typeof f !== 'object') return true;
        if (isReopenedFinding(f) || isGateFinding(f) || isOpenFindingEntry(f)) return true;
      }
    }
    if (r.status_source === 'derived' && !isVerifiedDerivedZeroBlockerRow(r, runDirReal)) return true;
    if (r.status_source !== 'derived' && typeof r.status === 'string') {
      const st = r.status.trim().toLowerCase();
      if (st && !CLEAN_STATUS.has(st)) return true;
    }
    if (!isZeroCount(r.critical) || !isZeroCount(r.critical_gaps) || !isZeroCount(r.findings_open)) {
      if (r.status_source !== 'derived') return true;
    }
  }
  return false;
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
 * Determine which prior-pass ledger directory names (e.g. "p1", "p1-voices", "p2")
 * have their unrecorded blockers verified-cleared by a strictly later, complete,
 * identical-scope, whole-PR, exact-head clean full review pass on disk.
 */
export function computeExactHeadClearedPasses(input: ExactHeadClearingInput): { clearedPassDirs: Set<string> } {
  const empty = { clearedPassDirs: new Set<string>() };
  const { workdir, head, base, since, run, files, rows, ledgers, ledgerPasses, runStages, reviewedTree } = input;
  if (files.length < 2 || !SHA.test(head)) return empty;
  if (!runStages.review_complete || !runStages.workdir_clean || runStages.incomplete.length > 0 || runStages.stale.length > 0 || runStages.carried !== undefined || !runStages.bound.length) {
    return empty;
  }

  const sinceMs = Date.parse(since);
  const inRunRows = rows.filter(r => r && r.via === 'ship' && isAuthoritativeForChannel(r) && Number.isFinite(rowTimeMs(r)) && (!Number.isFinite(sinceMs) || rowTimeMs(r) >= sinceMs));
  const runDirReal = run && fs.existsSync(run) ? fs.realpathSync(run) : undefined;
  const dedupedPassRows = dedupeVerifiedCleanPassRows(inRunRows, { runDirReal });

  const entries: PassFileEntry[] = [];
  for (let i = 0; i < files.length; i++) {
    const parsed = parsePassDir(files[i]!);
    if (!parsed) continue;
    const p = ledgerPasses[i];
    if (p?.fixCheck) continue;
    entries.push({ idx: i, file: files[i]!, ...parsed });
  }
  if (entries.length < 2) return empty;

  const latestPassNum = Math.max(...entries.map(e => e.passNum));
  const latestEntries = entries.filter(e => e.passNum === latestPassNum);
  const primaryLatest = latestEntries.find(e => !e.isVoices);
  if (!primaryLatest) return empty;
  if (latestEntries.some(e => (ledgers[e.idx]?.length ?? 0) > 0)) return empty;

  const latestRows = dedupedPassRows.filter(r => r.pass === latestPassNum);
  if (latestRows.length !== 1) return empty;
  const latestRow = latestRows[0]!;
  if (!isVerifiedCleanPassRow(latestRow, runDirReal)) return empty;

  let expectedHead = head.toLowerCase();
  let expectedTree = '';
  if (reviewedTree) {
    if (!SHA.test(reviewedTree)) return empty;
    const rowHead = typeof latestRow.commit_full === 'string' && SHA.test(latestRow.commit_full) ? latestRow.commit_full.toLowerCase() : '';
    if (!rowHead) return empty;
    if (spawnSync('git', ['merge-base', '--is-ancestor', rowHead, head], { cwd: workdir, timeout: 30_000 }).status !== 0) return empty;
    const rowCommitTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${rowHead}^{tree}`]).toLowerCase();
    if (rowCommitTree !== reviewedTree.toLowerCase()) return empty;
    expectedHead = rowHead;
    expectedTree = reviewedTree.toLowerCase();
  } else {
    if (!isWorkdirClean(workdir)) return empty;
    expectedTree = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]).toLowerCase();
    if (!SHA.test(expectedTree)) return empty;
  }

  if (parseTreeSha(runStages.tree) !== expectedTree) return empty;
  if (latestRow.commit_full.toLowerCase() !== expectedHead) return empty;
  if (parseTreeSha(latestRow.tree) !== expectedTree || parseTreeSha(latestRow.wtree) !== expectedTree) return empty;
  if (parseTreeSha(latestRow.review_binding?.start_wtree) !== expectedTree || parseTreeSha(latestRow.review_binding?.end_wtree) !== expectedTree) return empty;

  const baseName = base.replace(/^origin\//, '');
  const mergeBase = uniqueMergeBase(workdir, baseName, expectedHead);
  if (!mergeBase || !coversWholePrRow(latestRow, workdir, mergeBase)) return empty;
  const latestRowTime = rowTimeMs(latestRow);
  if (hasOpenSiblingRowAtOrAfter(inRunRows, Number.isFinite(latestRowTime) ? latestRowTime : Infinity, expectedHead, expectedTree, runDirReal)) return empty;

  const boundReaders = new Set(runStages.bound.map(s => s.reader));
  const latestManifests = new Map<string, Manifest>();
  for (const entry of latestEntries) {
    const dirReal = runDirReal ?? path.dirname(path.dirname(fs.realpathSync(entry.file)));
    const verified = verifyLatestPassFile(entry, dirReal, workdir, baseName, mergeBase, expectedHead, expectedTree, boundReaders);
    if (!verified.ok) return empty;
    latestManifests.set(entry.dirName, verified.manifest);
  }
  const latestCoverage = collectRolesAndChecklists(latestEntries, latestManifests);
  const latestExclude = excludeFingerprint(latestManifests.get(primaryLatest.dirName) ?? null);
  const latestStarts = latestEntries.map(e => ledgerPasses[e.idx]?.started ?? NaN).filter(Number.isFinite);
  if (!latestStarts.length) return empty;
  const latestPassStarted = Math.min(...latestStarts);

  const clearedPassDirs = new Set<string>();
  const priorPassNums = [...new Set(entries.filter(e => e.passNum < latestPassNum).map(e => e.passNum))];
  for (const k of priorPassNums) {
    const priorEntries = entries.filter(e => e.passNum === k);
    if (!priorEntries.every(e => Number.isFinite(ledgerPasses[e.idx]?.started) && ledgerPasses[e.idx]!.started < latestPassStarted)) continue;
    const priorRows = dedupedPassRows.filter(r => r.pass === k);
    if (priorRows.length !== 1) continue;
    const priorRow = priorRows[0]!;
    if (!validScope(priorRow.review_scope) || priorRow.review_scope !== latestRow.review_scope) continue;
    if (Array.isArray(priorRow.findings) && priorRow.findings.some(f => isReopenedFinding(f) || isGateFinding(f))) continue;
    if (priorRow.status_source === 'derived' && typeof priorRow.findings_file === 'string') {
      const resolvedPrior = resolveSafeFile(priorRow.findings_file, runDirReal);
      if (!resolvedPrior || fileHasReopenedOrGate(resolvedPrior)) continue;
    }

    const priorTrees = new Set<string>();
    const rowStartTree = parseTreeSha(priorRow.review_binding?.start_wtree);
    if (rowStartTree) priorTrees.add(rowStartTree);
    const priorManifests = new Map<string, Manifest>();
    let manifestBad = false;
    for (const pe of priorEntries) {
      for (const e of readLedger(pe.file)) {
        if (e.event === 'rendered' || e.event === 'output') {
          const t = parseTreeSha(e.tree);
          if (t) priorTrees.add(t);
        }
      }
      const dirReal = runDirReal ?? path.dirname(path.dirname(fs.realpathSync(pe.file)));
      const mPath = isRealInside(path.join(path.dirname(path.resolve(pe.file)), 'pass-manifest.json'), dirReal);
      if (mPath) {
        try { priorManifests.set(pe.dirName, JSON.parse(fs.readFileSync(mPath, 'utf8')) as Manifest); } catch { manifestBad = true; break; }
      }
    }
    if (manifestBad || priorTrees.size === 0 || priorTrees.has(expectedTree)) continue;

    const primaryPrior = priorEntries.find(e => !e.isVoices);
    if (primaryPrior && priorManifests.has(primaryPrior.dirName)) {
      if (excludeFingerprint(priorManifests.get(primaryPrior.dirName)!) !== latestExclude) continue;
    }
    const priorCoverage = collectRolesAndChecklists(priorEntries, priorManifests);
    if (!latestCoversPriorRoles(priorCoverage, latestCoverage)) continue;

    for (const pe of priorEntries) clearedPassDirs.add(pe.dirName);
  }
  return { clearedPassDirs };
}
