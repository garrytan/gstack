import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { createHash } from 'node:crypto';
import { locate, readRecord } from './approval-record';
import { isAuthoritativeForChannel, isLabSession, stampToolProvenance } from './lab-provenance';
import { defaultBaseBranch } from './default-base';
import { readJsonl } from './headless-artifacts';
import { promptHash } from './review-brief-check';
import { resolveStateRoot } from './state-root';
import { dedupeVerifiedCleanPassRows, resolveEffectiveRunDir, resolveNarrowManifestPair, verifyNarrowRecheckManifest } from './review-exact-head-clearing';
import { canonicalPath, classifyLedgerEvents, mayBeUnavailable, normalizeRetryParent, rank, readLedger, verify, type ClassifiedLedger, type ClassifiedOutput, type LedgerEvent } from './review-ledger';
import { REVIEW_SCOPE_POLICIES, rowTime, type ReviewLoopSummary } from './review-scope';
import { isWorkdirClean } from './review-stages-validate';
import { clearByReview, clearByTrailer, type OpenBlocker, type VerifiedNarrowRecheckProof } from './review-trailer-clearing';
import { fingerprintAliases, ruledNotes, shiftedRulings } from './ruled-notes';
import { runScriptSync } from './script-invocation';
import { readRunRecord } from './ship-run-record';

type Row = Record<string, any>;
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const validScope = (scope: any) => REVIEW_SCOPE_POLICIES.includes(scope);
const missing = 'REVIEW_SUBSTANTIVE_MISSING';
const ambiguous = 'REVIEW_EVIDENCE_AMBIGUOUS';
const mismatch = 'REVIEW_TREE_MISMATCH';
const incomplete = 'REVIEW_STAGES_INCOMPLETE';
const omitted = 'REVIEW_UNRECORDED_BLOCKERS';
const metadata = 'REVIEW_METADATA_MISSING';
const legacy = 'legacy-unique-proof';
const dispositions = new Set(['fixed', 'auto-fixed', 'deferred', 'noted', 'skipped', 'kept', 'restored', 'open']);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

const hasRecordedDisposition = (f: Row, derived: boolean): boolean => {
  if (!f || typeof f !== 'object') return false;
  if (dispositions.has(f.action)) return true;
  return derived && (typeof f.disposition === 'string' || typeof f.status === 'string');
};

function resolveRowFindings(row: Row, derivedFindings?: readonly Row[]): { rows: readonly Row[]; derived: boolean } | { error: string } {
  if (derivedFindings !== undefined) return { rows: derivedFindings, derived: true };
  const inline = Array.isArray(row.findings) ? row.findings : [];
  if (inline.length > 0 || row.status_source !== 'derived' || typeof row.findings_file !== 'string') {
    return { rows: inline, derived: row.status_source === 'derived' };
  }
  try {
    const read = readJsonl(row.findings_file);
    if (read.errors.length) return { error: `REVIEW_CRITICAL_WITHOUT_FINDINGS: findings_file ${row.findings_file} is malformed` };
    return { rows: read.rows, derived: true };
  } catch {
    return { error: `REVIEW_CRITICAL_WITHOUT_FINDINGS: findings_file ${row.findings_file} is unreadable` };
  }
}

function scalarProblem(row: Row, derivedFindings?: readonly Row[]): string | undefined {
  const hasClaim = (row.critical !== undefined && row.critical !== null) || (row.issues_found !== undefined && row.issues_found !== null);
  if (!hasClaim) return;
  const resolved = resolveRowFindings(row, derivedFindings);
  if ('error' in resolved) {
    const claimed = Number(row.critical ?? 0) > 0 || Number(row.issues_found ?? 0) > 0;
    return claimed ? resolved.error : undefined;
  }
  const recorded = resolved.rows.filter(f => hasRecordedDisposition(f, resolved.derived));
  const critical = recorded.filter(f => rank(f.severity) === 4);
  for (const [field, count] of [['critical', critical.length], ['issues_found', recorded.length]] as const) {
    const n = row[field];
    if (n !== undefined && n !== null && (!Number.isSafeInteger(n) || n < 0 || n > count)) {
      return `REVIEW_CRITICAL_WITHOUT_FINDINGS: ${field}=${n} but only ${count} matching findings with dispositions`;
    }
  }
}

export function validateShipRow(row: Row, derivedFindings?: readonly Row[]): void {
  if (row.via !== 'ship') return;
  if (row.skill === 'review' || row.skill === 'review-fix-check' || row.skill === 'adversarial-review') {
    const problem = scalarProblem(row, derivedFindings);
    if (problem) throw new Error(problem);
  }
  const badMeta = row.completed === false
    ? ((row.pass !== undefined && row.pass !== null && !positive(row.pass)) || (row.review_scope !== undefined && row.review_scope !== null && !validScope(row.review_scope)))
    : (!positive(row.pass) || !validScope(row.review_scope));
  if (row.skill === 'review' && badMeta) {
    throw new Error(`${metadata}: supply a positive numeric pass and review_scope (frozen, diff-plus-blocking or all)`);
  }
}

function git(root: string, args: string[]): string {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0 ? r.stdout.trim() : '';
}

function identity(root: string, base: string, head: string) {
  const branch = base.replace(/^origin\//, '');
  const ref = git(root, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`])
    || git(root, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  const mergeBase = ref && git(root, ['merge-base', ref, head]);
  const tree = git(root, ['rev-parse', '--verify', `${head}^{tree}`]);
  return { head, tree, mergeBase };
}

function isRealInside(target: string, rootReal: string): string | null {
  if (!fs.existsSync(target)) return null;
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

interface RunInput {
  summary: ReviewLoopSummary;
  rows: Row[];
  files: string[];
  run?: string;
  since: string;
  base: string;
  unlogged: string[];
  blockers: number;
  allowLegacy: boolean;
  reviewedTree?: string;
  citationVerified?: boolean;
  carriedFromTree?: string;
}

const TREE_SHA = /^[0-9a-f]{40,64}$/;
function parseTreeSha(value: unknown): string {
  if (typeof value !== 'string') return '';
  const sha = value.trim().split(/\s+/)[0] ?? '';
  return TREE_SHA.test(sha) ? sha : '';
}

type PassLedgerEntry = { passNum: number; dirName: string; rowTree: unknown; events: LedgerEvent[]; classified: ClassifiedLedger };

function eventTreeMatches(eventTree: string, rowTree: unknown, carriedPair: ReadonlySet<string> | null): boolean {
  return typeof rowTree === 'string' && TREE_SHA.test(rowTree) && !!eventTree && (
    eventTree === rowTree || (!!carriedPair && carriedPair.has(rowTree) && carriedPair.has(eventTree))
  );
}

function parseSlice(reader: string): { base: string; index: number; total: number } | null {
  const m = /^(.*)#([1-9]\d*)\/([1-9]\d*)$/.exec(reader);
  if (!m) return null;
  const index = Number(m[2]), total = Number(m[3]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 2 || index > total) return null;
  return { base: m[1]!, index, total };
}

function stripSliceSuffix(reader: string): string {
  const k = reader.indexOf('#');
  return k >= 0 ? reader.slice(0, k) : reader;
}

function sliceSuffixOf(reader: string): string {
  const k = reader.indexOf('#');
  return k >= 0 ? reader.slice(k) : '';
}

function splitRetryMatchesTarget(
  self: PassLedgerEntry,
  other: PassLedgerEntry,
  epIdx: number,
  targetReader: string,
  targetEpAt: number,
  requireRetry: boolean,
  targetAt: number,
  allowEqualAt: boolean,
): boolean {
  const cand = other.classified.episodes[epIdx]!;
  const eventMs = (entry: PassLedgerEntry, atIdx: number) =>
    typeof entry.events[atIdx]?.at === 'string' ? Date.parse(entry.events[atIdx]!.at as string) : NaN;
  const candMs = eventMs(other, cand.at);
  if (!Number.isFinite(candMs) || !(allowEqualAt ? candMs >= targetAt : candMs > targetAt)) return false;
  if (cand.reader === targetReader) return !requireRetry;
  if (!mayBeUnavailable(targetReader) || !mayBeUnavailable(cand.reader)) return false;
  const suffix = sliceSuffixOf(targetReader);
  if (sliceSuffixOf(cand.reader) !== suffix) return false;
  if (!cand.retryOf) return true;
  const seen = new Set<string>([`${other.dirName}:${cand.at}`]);
  let curEntry = other;
  let cur = cand;
  let curMs = candMs;
  while (cur.retryOf) {
    const parentReader = normalizeRetryParent(cur.retryOf, suffix);
    if (!parentReader) return false;
    if (parentReader === targetReader) return true;
    let parentEntry: PassLedgerEntry | undefined;
    let parentEp: typeof cand | undefined;
    let parentMs = NaN;
    for (const src of curEntry === other ? [other, self] : [self]) {
      const eps = src.classified.episodes;
      for (let k = eps.length - 1; k >= 0; k--) {
        const ep = eps[k]!;
        if (ep.reader !== parentReader) continue;
        if (src === curEntry && ep.at >= cur.at) continue;
        if (src === self && ep.at <= targetEpAt) continue;
        const ms = eventMs(src, ep.at);
        const afterTarget = src === self ? (Number.isFinite(ms) && ms >= targetAt) : (Number.isFinite(ms) && (allowEqualAt ? ms >= targetAt : ms > targetAt));
        const beforeCur = src === curEntry ? true : (Number.isFinite(ms) && ms <= curMs);
        if (!afterTarget || !beforeCur) continue;
        parentEntry = src; parentEp = ep; parentMs = ms;
        break;
      }
      if (parentEp) break;
    }
    if (!parentEntry || !parentEp) return false;
    const key = `${parentEntry.dirName}:${parentEp.at}`;
    if (seen.has(key)) return false;
    seen.add(key);
    curEntry = parentEntry;
    cur = parentEp;
    curMs = parentMs;
  }
  return false;
}

function supersededAcrossLedgers(
  entries: readonly PassLedgerEntry[],
  selfIdx: number,
  co: ClassifiedOutput,
  carriedPair: ReadonlySet<string> | null,
): boolean {
  if (co.kind !== 'unavailable' && co.kind !== 'refusal' && co.kind !== 'quarantined' && co.kind !== 'not_reviewed') return false;
  const self = entries[selfIdx]!;
  const targetReader = co.reader;
  const targetBase = stripSliceSuffix(targetReader);
  const targetIsOutside = mayBeUnavailable(targetReader);
  const targetAt = typeof co.renderAtIso === 'string' ? Date.parse(co.renderAtIso) : NaN;
  const allowSamePass = co.kind === 'unavailable' || (co.kind === 'refusal' && co.cyberPolicy && targetIsOutside);
  const requireRetry = co.cyberPolicy || co.kind === 'refusal';
  const laterPassSlices = new Map<string, Set<number>>();
  for (let i = 0; i < entries.length; i++) {
    if (i === selfIdx) continue;
    const other = entries[i]!;
    const isLaterPass = other.passNum > self.passNum;
    const isSamePassSibling = allowSamePass && other.passNum === self.passNum && other.dirName !== self.dirName && Number.isFinite(targetAt);
    if (!isLaterPass && !isSamePassSibling) continue;
    const allowEqualAt = self.dirName === `p${self.passNum}` && other.dirName === `p${self.passNum}-voices`;
    for (let epIdx = 0; epIdx < other.classified.episodes.length; epIdx++) {
      const ep = other.classified.episodes[epIdx]!;
      const laterRetriedSlice = isLaterPass && targetIsOutside && !ep.quarantined && ep.mismatched === 0 && !ep.blockedValid && !ep.cancelValid
        && (ep.refusalRetried || (ep.unavailable && ep.retriedClean));
      if (!ep.clean && !laterRetriedSlice) continue;
      if (!eventTreeMatches(parseTreeSha(other.events[ep.at]?.tree), other.rowTree, carriedPair)) continue;
      if (isLaterPass) {
        const matchesTarget = targetIsOutside ? mayBeUnavailable(ep.reader) : stripSliceSuffix(ep.reader) === targetBase;
        if (!matchesTarget) continue;
        if (!ep.reader.includes('#')) {
          if (ep.clean) return true;
          continue;
        }
        const slice = parseSlice(ep.reader);
        if (!slice) continue;
        const sliceKey = `${other.passNum}\0${slice.base}\0${slice.total}`;
        let indices = laterPassSlices.get(sliceKey);
        if (!indices) { indices = new Set(); laterPassSlices.set(sliceKey, indices); }
        indices.add(slice.index);
        if (indices.size === slice.total) return true;
        continue;
      }
      if (splitRetryMatchesTarget(self, other, epIdx, targetReader, co.episodeAt, requireRetry, targetAt, allowEqualAt)) return true;
    }
  }
  return false;
}

function bindingProblem(row: Row, tree: string | readonly string[], allowOpen = false) {
  const b = row.review_binding;
  if (row.completed !== true) return missing;
  if (!allowOpen && (row.converged !== true || b?.state !== 'verified')) return missing;
  if (allowOpen && b?.state !== 'verified' && b?.state !== 'incomplete') return missing;
  const trees = (typeof tree === 'string' ? [tree] : tree).filter(t => TREE_SHA.test(t));
  if (!trees.length) return mismatch;
  const boundTo = (t: string) =>
    b?.start_wtree === t &&
    b?.end_wtree === t &&
    (!allowOpen ? (row.tree === t && row.wtree === t) : (!row.tree || row.tree === t));
  if (!trees.some(boundTo)) return mismatch;
}

function hasJudgedBlockers(judgedFile: string): boolean {
  const read = readJsonl(judgedFile);
  if (read.errors.length) return true;
  const byId = new Map<string, Row>();
  for (const j of read.rows) {
    if (!j || typeof j !== 'object' || typeof j.id !== 'string' || !j.id) return true;
    byId.set(j.id, j);
  }
  return read.rows.some(j => {
    const r = rank(j.severity);
    if (r === null || r >= 4 || j.blocking === true) return true;
    if (j.duplicate_of !== undefined && j.duplicate_of !== null) {
      if (typeof j.duplicate_of !== 'string') return true;
      const target = byId.get(j.duplicate_of);
      return !target || Boolean(target.duplicate_of) || j.duplicate_of === j.id || (rank(target.severity) ?? 4) >= 4 || target.blocking === true;
    }
    return false;
  });
}

const PASS_BEARING_EVENTS = new Set(['rendered', 'fetch-sweep', 'quarantined', 'stage-resumed', 'blocked']);

function verifyLegacyLedger(
  ledgerPath: string,
  dirReal: string,
  base: string,
  mergeBase: string,
  expectedTree: string,
  sinceMs: number,
  now: number,
  allowVoicesJudge: boolean,
): { ok: true; payload: [string, string]; outputs: Set<string>; planned: string[] } | { ok: false; code: string } {
  const ledger = isRealInside(ledgerPath, dirReal);
  if (!ledger) return { ok: false, code: ambiguous };
  const folder = path.dirname(ledger);
  const manifest = isRealInside(path.join(folder, 'pass-manifest.json'), dirReal);
  if (!manifest) return { ok: false, code: ambiguous };
  const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const manifestPass = typeof m.pass === 'string' && m.pass.trim().length > 0 && m.pass === m.pass.trim() ? m.pass : null;
  if (!manifestPass || typeof m.ledger !== 'string' || typeof m.out !== 'string' ||
      isRealInside(m.ledger, dirReal) !== ledger || isRealInside(m.out, dirReal) !== folder ||
      m.diff_base !== mergeBase || m.base?.replace(/^origin\//, '') !== base.replace(/^origin\//, '') ||
      !Array.isArray(m.readers) || m.readers.some((r: Row) => r.diff_base && r.diff_base !== mergeBase)) {
    return { ok: false, code: ambiguous };
  }
  const v = verify(ledger);
  if (!v.clean || !v.briefs || v.voided || v.unavailable || v.cancelled || v.blocked.length) return { ok: false, code: incomplete };
  let last = sinceMs;
  const outputs = new Set<string>();
  const judgedFiles: string[] = [];
  const expectedJudged = isRealInside(path.join(folder, 'judged.jsonl'), folder);
  if (!expectedJudged) return { ok: false, code: incomplete };
  const expectedJudgedVoices = allowVoicesJudge ? isRealInside(path.join(folder, 'judged-voices.jsonl'), folder) : null;
  for (const event of readLedger(ledger)) {
    const at = Date.parse(String(event.at));
    if (!Number.isFinite(at) || at < last || at > now + 5_000) return { ok: false, code: ambiguous };
    last = at;
    if ((PASS_BEARING_EVENTS.has(event.event) || event.pass !== undefined) && event.pass !== manifestPass) return { ok: false, code: ambiguous };
    if (event.event === 'rendered' || event.event === 'output') {
      if (event.tree !== expectedTree) return { ok: false, code: mismatch };
    }
    if (event.event === 'output') {
      if (event.reported_tree !== expectedTree || event.tree_ok !== true) return { ok: false, code: mismatch };
      if (outputs.has(String(event.reader))) return { ok: false, code: ambiguous };
      outputs.add(String(event.reader));
    }
    for (const name of [event.file, event.merged, event.judged]) {
      if (typeof name === 'string' && !isRealInside(name, folder)) return { ok: false, code: ambiguous };
    }
    if (event.event === 'judge') {
      if (event.ok !== true || typeof event.judged !== 'string') return { ok: false, code: incomplete };
      const resolvedJudged = isRealInside(event.judged, folder);
      if (!resolvedJudged) return { ok: false, code: ambiguous };
      if (typeof event.judged_sha256 !== 'string' || promptHash(fs.readFileSync(resolvedJudged, 'utf8')) !== event.judged_sha256) {
        return { ok: false, code: ambiguous };
      }
      if (hasJudgedBlockers(resolvedJudged)) return { ok: false, code: omitted };
      judgedFiles.push(resolvedJudged);
    }
  }
  const singleJudge = judgedFiles.length === 1 && judgedFiles[0] === expectedJudged;
  const combinedJudge = judgedFiles.length === 2 && expectedJudgedVoices !== null &&
    judgedFiles[0] === expectedJudged && judgedFiles[1] === expectedJudgedVoices;
  if (!singleJudge && !combinedJudge) return { ok: false, code: judgedFiles.length === 0 ? incomplete : ambiguous };
  if (outputs.size !== v.briefs) return { ok: false, code: incomplete };
  const planned = m.readers.filter((r: Row) => !r.prompt_file && !r.quarantined && !r.superseded_by).map((r: Row) => String(r.reader));
  return { ok: true, payload: [fs.readFileSync(ledger, 'utf8'), JSON.stringify(m)], outputs, planned };
}

function proveLegacy(input: RunInput, row: Row) {
  const { run, summary, files, since, base } = input;
  if (!run || !summary.review_complete || !files.length || !row.findings_file) return missing;
  if (input.blockers || summary.blocking_found || row.critical || row.findings_open || summary.open?.length || (row.status && row.status !== 'clean')) return omitted;
  const dir = fs.realpathSync(run);
  const id = path.basename(dir);
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() || e.isSymbolicLink());
  const passes = entries.filter(e => /^p\d+$/.test(e.name)).map(e => e.name);
  const voiceDirs = entries.filter(e => /^p\d+-voices$/.test(e.name)).map(e => e.name);
  const pass = passes[0];
  if (passes.length !== 1 || !pass || !/^p[1-9]\d*$/.test(pass) || voiceDirs.some(d => d !== `${pass}-voices`)) return ambiguous;
  if (row.pass !== undefined && `p${row.pass}` !== pass) return ambiguous;
  if (row.run !== undefined && row.run !== id) return ambiguous;
  if (input.unlogged.some(name => name !== pass) || (summary.unbound ?? []).some(u => !u.startsWith(`pass ${pass.slice(1)} (ledger ${pass}): no review-log row`))) return ambiguous;
  const primary = path.join(dir, pass);
  const expectedJudged = isRealInside(path.join(primary, 'judged.jsonl'), dir);
  if (!expectedJudged || isRealInside(row.findings_file, dir) !== expectedJudged) return ambiguous;
  if (hasJudgedBlockers(expectedJudged)) return omitted;
  const expected = [primary, path.join(dir, `${pass}-voices`)].filter(p => fs.existsSync(p));
  const fileReals = files.map(f => fs.realpathSync(f));
  if (files.length !== expected.length || !expected.every(p => fileReals.includes(fs.realpathSync(path.join(p, 'review-ledger.jsonl'))))) return ambiguous;
  const root = process.cwd();
  const targetHead = input.reviewedTree
    ? (typeof row.commit_full === 'string' && /^[0-9a-f]{40,64}$/.test(row.commit_full) && spawnSync('git', ['merge-base', '--is-ancestor', row.commit_full, 'HEAD'], { cwd: root, timeout: 30_000 }).status === 0 ? row.commit_full : '')
    : git(root, ['rev-parse', 'HEAD']);
  const { head, tree, mergeBase } = identity(root, base, targetHead);
  if (!head || !mergeBase || row.commit_full !== head || (input.reviewedTree && tree !== input.reviewedTree)) return mismatch;
  const binding = bindingProblem(row, tree);
  if (binding) return binding;
  const expectedCheckoutTree = `${tree} ${fs.realpathSync(root)}`;
  if (summary.review_tree !== expectedCheckoutTree) return mismatch;
  const sinceMs = Date.parse(since);
  const start = Date.parse(row.review_binding.started_at);
  const hasTs = typeof row.timestamp === 'string' && row.timestamp.length > 0;
  const end = hasTs ? Date.parse(row.timestamp) : start;
  const minEnd = hasTs && !/\.\d+/.test(row.timestamp) ? Math.floor(start / 1000) * 1000 : start;
  const now = Date.now();
  if (!Number.isFinite(sinceMs) || !Number.isFinite(start) || !Number.isFinite(end) || sinceMs > start || minEnd > end || end > now + 5_000) return ambiguous;
  const evidence = [JSON.stringify(row)];
  const allOutputs = new Set<string>();
  const allPlanned = new Set<string>();
  for (const file of files) {
    const checked = verifyLegacyLedger(file, dir, base, mergeBase, expectedCheckoutTree, sinceMs, now, expected.length === 1);
    if (!checked.ok) return checked.code;
    evidence.push(...checked.payload);
    for (const r of checked.outputs) allOutputs.add(r);
    for (const r of checked.planned) allPlanned.add(r);
  }
  if ([...allPlanned].some(r => !allOutputs.has(r))) return incomplete;
  return { run: id, head, tree, merge_base: mergeBase, since, pass, digest: hash(JSON.stringify(evidence)) };
}

function hardProblem(loop: Row): string | undefined {
  if (loop.unrecorded !== undefined && loop.unrecorded !== 0) return `${omitted}: unrecorded=${loop.unrecorded}`;
  if (loop.stale_stages?.length) return mismatch;
  if (loop.blocked || loop.review_complete === false || loop.incomplete_stages?.length) return incomplete;
  if (loop.refusal) return String(loop.refusal);
}

function dedupePassRows(rows: Row[], runDirReal?: string): Row[] {
  return dedupeVerifiedCleanPassRows(rows, { runDirReal, keyByChannel: true });
}

export function evaluateReviewRun(input: RunInput) {
  const { summary } = input;
  const rows = input.rows.filter(r => isAuthoritativeForChannel(r));
  const loopRows = rows.filter(r => r.skill === 'review' || r.skill === 'review-fix-check' || r.skill === 'adversarial-review');
  const runDirReal = resolveEffectiveRunDir(input.run, input.files);
  const passes = dedupePassRows(rows, runDirReal);
  const problem = loopRows.map(r => scalarProblem(r)).find(Boolean) ?? hardProblem(summary);
  if (problem) return { refusal: problem };
  if (!passes.length) {
    if (input.citationVerified && !input.unlogged.length && !(summary.unbound?.length)) return { mode: 'strict' as const };
    if ((summary.fix_checks ?? 0) > 0 && !input.unlogged.length && !(summary.unbound?.length)) return { mode: 'strict' as const };
    return { refusal: missing };
  }
  const gaps = passes.filter(r => !positive(r.pass) || !validScope(r.review_scope));
  if (gaps.length) {
    if (passes.length !== 1 || gaps.some(r => (r.pass !== undefined && !positive(r.pass)) || (r.review_scope !== undefined && !validScope(r.review_scope)))) return { refusal: ambiguous };
    try {
      const proof = proveLegacy(input, gaps[0]!);
      if (typeof proof === 'string') return { refusal: proof };
      return input.allowLegacy ? { mode: legacy as 'legacy-unique-proof', proof } : { refusal: metadata };
    } catch {
      return { refusal: `${missing}: legacy proof files are missing or unreadable` };
    }
  }
  if (input.unlogged.length || summary.unbound?.length || !validScope(summary.scope)) return { refusal: ambiguous };
  if (summary.review_complete) {
    const latest = Math.max(...passes.map(p => p.pass));
    const final = passes.filter(p => p.pass === latest);
    if (final.length !== 1) return { refusal: ambiguous };
    const currentTree = parseTreeSha(summary.review_tree);
    const hasCarry = input.carriedFromTree !== undefined;
    const carriedTree = hasCarry && typeof input.carriedFromTree === 'string' && TREE_SHA.test(input.carriedFromTree)
      ? input.carriedFromTree
      : '';
    const allowedTrees = !currentTree || (hasCarry && !carriedTree)
      ? []
      : carriedTree && carriedTree !== currentTree
        ? [currentTree, carriedTree]
        : [currentTree];
    const gap = bindingProblem(final[0]!, allowedTrees, Boolean(summary.open?.length));
    if (gap) return { refusal: gap };
    const carriedPair = allowedTrees.length === 2 ? new Set(allowedTrees) : null;
    const voidedDirs = new Set((summary.voided ?? []).map(v => /^pass ([^:]+):/.exec(v)?.[1]).filter((s): s is string => !!s));
    const seenFiles = new Map<string, string>();
    const entries: PassLedgerEntry[] = [];
    for (const file of input.files) {
      const resolved = path.resolve(file);
      const dirName = path.basename(path.dirname(resolved));
      if (voidedDirs.has(dirName)) continue;
      const canonicalMatch = /^p([1-9]\d*)(?:-voices)?$/.exec(dirName);
      if (!canonicalMatch) {
        if (/^p\d+(?:-voices)?$/.test(dirName)) return { refusal: ambiguous };
        continue;
      }
      const n = canonicalMatch[1]!;
      const canonical = canonicalPath(resolved);
      const prevDir = seenFiles.get(canonical);
      if (prevDir !== undefined) {
        if (prevDir !== dirName) return { refusal: ambiguous };
        continue;
      }
      seenFiles.set(canonical, dirName);
      const passNum = Number(n);
      const matching = passes.filter(r => r.pass === passNum);
      if (matching.length !== 1) return { refusal: ambiguous };
      const events = readLedger(file);
      entries.push({ passNum, dirName, rowTree: matching[0]!.review_binding?.start_wtree, events, classified: classifyLedgerEvents(events) });
    }
    for (let i = 0; i < entries.length; i++) {
      const { rowTree, events, classified } = entries[i]!;
      for (let idx = 0; idx < events.length; idx++) {
        const e = events[idx]!;
        if (e.event !== 'rendered' && e.event !== 'output') continue;
        if (e.event === 'output') {
          const isUnavailable = e.unavailable !== undefined && e.unavailable !== null && e.unavailable !== false;
          const isRefusal = e.blocked_kind === 'returned_refusal';
          const co = classified.outputs.get(idx);
          if (co?.kind !== 'reviewed') {
            const hasTreeFields = e.tree !== undefined || e.reported_tree !== undefined || e.tree_ok !== undefined;
            if (isUnavailable && hasTreeFields) return { refusal: mismatch };
            if (isRefusal && hasTreeFields && (!eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair) || e.reported_tree !== e.tree || e.tree_ok === false)) {
              return { refusal: mismatch };
            }
            if (!co || co.kind === 'invalid') {
              if (!isUnavailable && !isRefusal && (!eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair) || e.reported_tree !== e.tree || e.tree_ok === false)) {
                return { refusal: mismatch };
              }
              return { refusal: incomplete };
            }
            if (co.kind === 'voided_replaced' || co.kind === 'superseded_quarantined') {
              if (e.tree !== undefined && !eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair)) return { refusal: mismatch };
              if (co.kind === 'superseded_quarantined' && e.review === true && (!eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair) || e.reported_tree !== e.tree || e.tree_ok === false)) {
                return { refusal: mismatch };
              }
              continue;
            }
            if (co.kind === 'superseded_unavailable' || co.kind === 'superseded_refusal') continue;
            if (co.kind === 'not_reviewed' && (!eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair) || e.reported_tree !== e.tree || e.tree_ok === false)) {
              return { refusal: mismatch };
            }
            if (co.kind === 'quarantined') {
              if (e.tree !== undefined && !eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair)) return { refusal: mismatch };
              if (e.review === true && (!eventTreeMatches(parseTreeSha(e.tree), rowTree, carriedPair) || e.reported_tree !== e.tree || e.tree_ok === false)) {
                return { refusal: mismatch };
              }
            }
            if (supersededAcrossLedgers(entries, i, co, carriedPair)) continue;
            return { refusal: incomplete };
          }
        }
        const eventTree = parseTreeSha(e.tree);
        const treeOk = eventTreeMatches(eventTree, rowTree, carriedPair);
        if (!treeOk || (e.event === 'output' && (e.reported_tree !== e.tree || e.tree_ok === false))) return { refusal: mismatch };
      }
    }
  }
  return { mode: 'strict' as const };
}

export type ProductPatchFn = (root: string, baseName: string, baseRef: string, commit: string) => string | { error: string };
export function receiptReviewProblem(receipt: Row, root?: string, base?: string, productPatch?: ProductPatchFn): string | undefined {
  const loop = receipt.review_loop;
  if (loop === undefined) return;
  if (!loop || typeof loop !== 'object') return missing;
  const problem = hardProblem(loop);
  if (problem) return problem;
  const count = Array.isArray(loop.unbound) ? loop.unbound.length : loop.unbound ?? 0;
  if (loop.mode !== legacy) {
    if (loop.proof || count !== 0) return ambiguous;
    const fixCheckOnly = loop.passes === 0 && positive(loop.fix_checks) && (loop.scope === undefined || loop.scope === 'unknown');
    const citationOnly = loop.passes === 0 && loop.rounds === 2 && !loop.fix_checks && (loop.scope === undefined || loop.scope === 'unknown')
      && Array.isArray(receipt.cleared_by_trailer) && receipt.cleared_by_trailer.length === 1;
    if (!fixCheckOnly && !citationOnly && (loop.scope !== undefined || loop.ledgers_read || loop.mode) && !validScope(loop.scope)) return missing;
    return;
  }
  const p = loop.proof;
  const carry = receipt.carry && typeof receipt.carry === 'object' ? receipt.carry : undefined;
  const coveredTrees = carry
    ? [receipt.head_tree, ...(Array.isArray(carry.trees) ? carry.trees : [])].filter((t): t is string => typeof t === 'string')
    : [receipt.head_tree];
  const headOk = carry ? carry.from === p?.head : receipt.head === p?.head;
  const treeOk = !!p?.tree && coveredTrees.includes(p.tree);
  const patchOk = !carry || (typeof receipt.product_patch_id === 'string' && receipt.product_patch_id.length > 0 && receipt.product_patch_id === carry.product_patch_id);
  if (!p || !p.run || receipt.run !== p.run || !p.head || !headOk || !treeOk || !patchOk ||
      !/^[0-9a-f]{40,64}$/.test(p.merge_base) || !/^[0-9a-f]{64}$/.test(p.digest) || !/^p[1-9]\d*$/.test(p.pass) ||
      !Number.isFinite(Date.parse(p.since)) || loop.passes !== 1 || loop.blocking_found !== 0 ||
      ![1, 2].includes(loop.ledgers_read) || ![0, 1].includes(count) || (loop.scope !== 'unknown' && !validScope(loop.scope))) return ambiguous;
  if (root) {
    const baseName = (base ?? receipt.base ?? 'main').replace(/^origin\//, '');
    const baseRef = git(root, ['rev-parse', '--verify', `refs/remotes/origin/${baseName}^{commit}`])
      || git(root, ['rev-parse', '--verify', `refs/heads/${baseName}^{commit}`]);
    if (carry) {
      const headTree = git(root, ['rev-parse', '--verify', `${receipt.head}^{tree}`]);
      const mbInBase = !!baseRef && spawnSync('git', ['merge-base', '--is-ancestor', p.merge_base, baseRef], { cwd: root, timeout: 30_000 }).status === 0;
      const hasProofCommit = git(root, ['cat-file', '-t', p.head]) === 'commit';
      if (!headTree || headTree !== receipt.head_tree || !mbInBase || (!hasProofCommit && carry.ancestry !== 'rewritten')) return mismatch;
      if (!productPatch) return mismatch;
      const headPatch = productPatch(root, baseName, baseRef, receipt.head);
      if (typeof headPatch !== 'string' || (headPatch || 'none') !== receipt.product_patch_id) return mismatch;
      if (hasProofCommit) {
        const proofTree = git(root, ['rev-parse', '--verify', `${p.head}^{tree}`]);
        const mbInProof = spawnSync('git', ['merge-base', '--is-ancestor', p.merge_base, p.head], { cwd: root, timeout: 30_000 }).status === 0;
        const headAnc = carry.ancestry === 'rewritten' || spawnSync('git', ['merge-base', '--is-ancestor', p.head, receipt.head], { cwd: root, timeout: 30_000 }).status === 0;
        const proofPatch = productPatch(root, baseName, p.merge_base, p.head);
        if (proofTree !== p.tree || !mbInProof || !headAnc || typeof proofPatch !== 'string' || (proofPatch || 'none') !== receipt.product_patch_id) return mismatch;
      }
    } else {
      const actual = identity(root, base ?? receipt.base, receipt.head);
      if (actual.tree !== p.tree || actual.mergeBase !== p.merge_base) return mismatch;
    }
  }
}

const TARGETED_DESC = '(?:[a-z0-9_-]+(?:,[a-z0-9_-]+)*|docs-claim\\([a-z0-9_-]+(?:,[a-z0-9_-]+)*\\))';
const TARGETED_ONLY_CAP_HINT = new RegExp(`^branch \\S+ (?:ruled edits since [0-9a-f]+ touch targeted class\\(es\\) \\(${TARGETED_DESC}\\), requiring a passing non-round targeted review|carries targeted class\\(es\\) \\(${TARGETED_DESC}\\) requiring a passing review_targeted record) on [0-9a-f]+ before shipping$`);

function readReviewRows(root: string, base?: string): Row[] {
  const read = runScriptSync(path.join(import.meta.dir, '../bin/gstack-review-read'), base ? ['--base', base] : [], {
    cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (read.status !== 0) return [];
  return (read.stdout ?? '').split(/\r?\n---CONFIG---/)[0]!.split('\n').flatMap(line => {
    if (!line.trim() || line === 'NO_REVIEWS') return [];
    try { const parsed = JSON.parse(line); return parsed && typeof parsed === 'object' && isAuthoritativeForChannel(parsed, process.env) ? [parsed as Row] : []; } catch { return []; }
  });
}

function normalizeBaseName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\x00-\x1f\x7f~^:?*\[\\]/.test(trimmed)) return undefined;
  const stripped = trimmed.startsWith('origin/') ? trimmed.slice('origin/'.length) : trimmed;
  if (!stripped || stripped === 'HEAD' || stripped.startsWith('-') || stripped.startsWith('/') || stripped.endsWith('/') ||
      stripped.startsWith('refs/') || stripped.includes('..') || stripped.includes('//') ||
      stripped.includes('@{') || stripped.endsWith('.') || stripped.endsWith('.lock') ||
      stripped.split('/').some(seg => !seg || seg.startsWith('.') || seg.endsWith('.lock'))) {
    return undefined;
  }
  return stripped;
}

function isValidBaseName(root: string, name: string): boolean {
  return spawnSync('git', ['check-ref-format', `refs/heads/${name}`], { cwd: root, timeout: 10_000 }).status === 0;
}

function resolveValidatedBase(root: string | undefined, raw: unknown): string | undefined {
  const name = normalizeBaseName(raw);
  if (!name) return undefined;
  return root && !isValidBaseName(root, name) ? undefined : name;
}

function resolveDefaultBase(root: string): string {
  const raw = defaultBaseBranch(root).branch;
  return resolveValidatedBase(root, raw) ?? 'main';
}

function parseBaseArgs(args: readonly string[], root?: string): { base?: string; invalid?: string; rest: string[] } {
  const rest: string[] = [];
  let base: string | undefined;
  let invalid: string | undefined;
  let hardInvalid: string | undefined;
  const recordBase = (raw: string) => {
    const v = resolveValidatedBase(root, raw);
    if (v) {
      base = v;
      invalid = undefined;
    } else {
      base = undefined;
      invalid = raw;
      if (raw.trim().length > 0) hardInvalid = raw;
    }
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--base') {
      if (i + 1 >= args.length) {
        base = undefined;
        invalid = '';
      } else {
        recordBase(args[++i]!);
      }
    } else if (a.startsWith('--base=')) {
      recordBase(a.slice('--base='.length));
    } else {
      rest.push(a);
    }
  }
  return { base: hardInvalid !== undefined ? undefined : base, invalid: hardInvalid ?? invalid, rest };
}

function discoverNarrowProof(root: string, baseName: string, head: string, scopeArgs: readonly string[]): VerifiedNarrowRecheckProof | undefined {
  const headTree = git(root, ['rev-parse', '--verify', '--quiet', `${head}^{tree}`]).toLowerCase();
  if (!/^[0-9a-f]{40}$/i.test(headTree)) return undefined;
  const candidates: Array<{ manifestPath: string; ledgerPath: string }> = [];
  const ledgers: string[] = [];
  let runDir = '';
  for (let i = 0; i < scopeArgs.length; i++) {
    const a = scopeArgs[i]!;
    if ((a === '--ledger' || a === '--review-ledger') && scopeArgs[i + 1]) ledgers.push(scopeArgs[++i]!);
    else if (a.startsWith('--ledger=')) ledgers.push(a.slice('--ledger='.length));
    else if (a.startsWith('--review-ledger=')) ledgers.push(a.slice('--review-ledger='.length));
    else if (a === '--run' && scopeArgs[i + 1]) runDir = scopeArgs[++i]!;
    else if (a.startsWith('--run=')) runDir = a.slice('--run='.length);
  }
  for (let i = ledgers.length - 1; i >= 0; i--) {
    const pair = resolveNarrowManifestPair(undefined, ledgers[i]);
    if (pair) candidates.push(pair);
  }
  if (runDir && fs.existsSync(runDir)) {
    try {
      const passDirs = fs.readdirSync(runDir)
        .filter(d => /^p[1-9]\d*$/.test(d))
        .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
      for (const d of passDirs) {
        const pair = resolveNarrowManifestPair(undefined, path.join(runDir, d, 'review-ledger.jsonl'));
        if (pair) candidates.push(pair);
      }
    } catch { /* ignore */ }
  }
  try {
    const slugRes = runScriptSync(path.join(import.meta.dir, '../bin/gstack-slug'), [], { cwd: root, encoding: 'utf8', timeout: 15_000 });
    const slugLine = slugRes.status === 0 ? (slugRes.stdout ?? '').split('\n').find(l => l.startsWith('SLUG=')) : undefined;
    const slug = slugLine ? slugLine.slice('SLUG='.length).trim() : '';
    const roundsDir = slug ? path.join(resolveStateRoot(process.env), 'projects', slug, 'review-rounds') : '';
    if (roundsDir && fs.existsSync(roundsDir)) {
      const headLc = head.toLowerCase();
      for (const file of fs.readdirSync(roundsDir).filter(f => f.endsWith('.json')).sort()) {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(roundsDir, file), 'utf8')) as { rounds?: Row[] };
          const recs = Array.isArray(parsed?.rounds) ? parsed.rounds : [];
          for (let i = recs.length - 1; i >= 0; i--) {
            const r = recs[i];
            if (
              r && isAuthoritativeForChannel(r, process.env) && !r.voices_only && r.round_kind === 'scoped'
              && (r.status === 'clean' || r.status === 'in_progress') && typeof r.head === 'string' && r.head.toLowerCase() === headLc
              && typeof r.tree === 'string' && r.tree.toLowerCase() === headTree && typeof r.out === 'string' && r.out
            ) {
              const pair = resolveNarrowManifestPair(path.join(r.out, 'pass-manifest.json'), typeof r.ledger === 'string' ? r.ledger : path.join(r.out, 'review-ledger.jsonl'));
              if (pair) candidates.push(pair);
            }
          }
        } catch { /* ignore malformed round file */ }
      }
    }
  } catch { /* ignore */ }
  for (const c of candidates) {
    const verified = verifyNarrowRecheckManifest(root, baseName, head.toLowerCase(), headTree, c.manifestPath, c.ledgerPath);
    if (verified) return verified;
  }
  return undefined;
}

function unruledOpenCount(root: string, openList: unknown[], base = 'main', scopeArgs: readonly string[] = []): number {
  const open = openList.flatMap((o: unknown) => typeof o === 'string' ? [{ raw: o as OpenBlocker, id: o, names: [o] }]
    : o && typeof o === 'object' && typeof (o as any).id === 'string'
      ? [{ raw: o as OpenBlocker, id: String((o as any).id), names: [(o as any).id, (o as any).fingerprint].filter((n): n is string => typeof n === 'string') }] : []);
  if (!open.length) return 0;
  let ruled: ReturnType<typeof ruledNotes> = [];
  try {
    const loc = locate({ cwd: root, env: process.env });
    if ('file' in loc) ruled = ruledNotes(readRecord(loc).rows.filter(r => isAuthoritativeForChannel(r, process.env)));
  } catch { /* fail closed: treat rulings as empty */ }
  const head = git(root, ['rev-parse', 'HEAD']);
  const onHead = (ruledHead: string) => !!ruledHead && spawnSync('git', ['merge-base', '--is-ancestor', ruledHead, head || 'HEAD'], { cwd: root, timeout: 30_000 }).status === 0;
  const baseName = resolveValidatedBase(root, base);
  const rows = baseName ? readReviewRows(root, baseName) : [];
  const shifted = rows.length && ruled.length ? shiftedRulings(root, openList, rows, ruled, onHead) : [];
  const live = [...ruled, ...shifted].filter(n => onHead(n.head));
  const remaining = open.filter(o => !live.some(n => fingerprintAliases(n.finding).some(alias => o.names.includes(alias))));
  if (!remaining.length || !rows.length || !baseName || !/^[0-9a-f]{40}$/i.test(head)) return remaining.length;
  const baseRef = git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/remotes/origin/${baseName}^{commit}`]) ? `origin/${baseName}` : baseName;
  const blockers = remaining.map(o => o.raw).filter((b): b is OpenBlocker => typeof b === 'string' || (typeof b.id === 'string' && typeof b.fingerprint === 'string'));
  const verifiedNarrowRecheck = discoverNarrowProof(root, baseName, head, scopeArgs);
  const byTrailer = clearByTrailer(root, { head, baseRef, rows, open: blockers, verifiedNarrowRecheck });
  const trailerIds = new Set(byTrailer.map(t => t.id));
  const byReview = clearByReview(root, { head, baseRef, rows, open: blockers.filter(b => !trailerIds.has(typeof b === 'string' ? b : b.id)), verifiedNarrowRecheck });
  const clearedIds = new Set([...trailerIds, ...byReview.map(t => t.id)]);
  return remaining.filter(o => !clearedIds.has(o.id)).length;
}

export function checkReviewSummary(root: string, args: string[], expected?: Row): string | undefined {
  const parsed = parseBaseArgs(args, root);
  if (parsed.invalid !== undefined) return `${ambiguous}: invalid --base ${JSON.stringify(parsed.invalid)}`;
  const scopeArgs = parsed.base ? [...parsed.rest, '--base', parsed.base] : [...parsed.rest];
  const result = runScriptSync(path.join(import.meta.dir, '../bin/gstack-review-scope'), ['summary', '--json', ...scopeArgs], {
    cwd: root, encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) return result.stderr?.trim() || missing;
  const actual = JSON.parse(result.stdout);
  if (expected && JSON.stringify(actual) !== JSON.stringify(expected)) return `${ambiguous}: summary does not match the original run`;
  if (!expected) {
    const capStopLine = (result.stderr ?? '').split('\n').find(l => l.startsWith('REVIEW_CAP_STOP:'));
    const capStopReason = capStopLine ? capStopLine.slice('REVIEW_CAP_STOP:'.length).trim() : '';
    if (capStopLine !== undefined && !TARGETED_ONLY_CAP_HINT.test(capStopReason)) {
      return `${omitted}: ${capStopReason || 'unresolved cap stop'}`;
    }
  }
  if (!expected && actual.open?.length) {
    const resolvedBase = parsed.base ?? resolveDefaultBase(root);
    const open = unruledOpenCount(root, actual.open, resolvedBase, scopeArgs);
    if (open) return `${omitted}: ${open} open blockers`;
  }
}

export function checkReviewWrite(root: string, base: string, head: string, tree: string | undefined, run: string | undefined,
  loop: Row | undefined, ledger: string | undefined, allowLegacy: boolean, clearedByTrailer?: unknown[]): string | undefined {
  const problem = receiptReviewProblem({ review_loop: loop, head, head_tree: tree, run, ...(clearedByTrailer?.length ? { cleared_by_trailer: clearedByTrailer } : {}) }, root, base);
  if (problem) return problem;
  if (loop?.mode !== legacy) return;
  if (!allowLegacy || !ledger) return `${metadata}: pass --legacy-unique-proof and the original --ledger to recheck the proof`;
  const folder = path.dirname(path.resolve(ledger));
  const dir = path.dirname(folder);
  if (path.basename(dir) !== run || path.basename(folder) !== loop.proof.pass || path.basename(ledger) !== 'review-ledger.jsonl') return ambiguous;
  return checkReviewSummary(root, ['--run', dir, '--base', base, '--since', loop.proof.since, '--legacy-unique-proof'], loop);
}

function hasLedgersInDir(dir: string): boolean {
  try {
    return (fs.readdirSync(dir, { recursive: true }) as string[]).some(p => path.basename(p) === 'review-ledger.jsonl');
  } catch {
    return false;
  }
}

function hasShipRowsSince(root: string, since: string): boolean {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) return false;
  const read = runScriptSync(path.join(import.meta.dir, '../bin/gstack-review-read'), [], {
    cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (read.status !== 0) return false;
  for (const line of (read.stdout ?? '').split('---CONFIG---')[0]!.split('\n')) {
    if (!line.trim() || line === 'NO_REVIEWS') continue;
    try {
      const r = JSON.parse(line);
      if (r?.via === 'ship' && isAuthoritativeForChannel(r) && rowTime(r) >= sinceMs) return true;
    } catch { /* ignore malformed row */ }
  }
  return false;
}

interface FinishReviewContext {
  run?: string;
  since: string;
  base?: string;
  reviewed_tree?: string;
  head: string;
  head_tree: string;
}

function finishContextFile(root: string, env = process.env): string | null {
  const rel = git(root, ['rev-parse', '--git-path', isLabSession(env) ? 'gstack/review-finish.lab.json' : 'gstack/review-finish.json']);
  return rel ? path.resolve(root, rel) : null;
}

function readFinishReviewContext(root: string, env = process.env, head?: string, headTree?: string): FinishReviewContext | undefined {
  const names = isLabSession(env) ? ['gstack/review-finish.lab.json', 'gstack/review-finish.json'] : ['gstack/review-finish.json'];
  let fallback: FinishReviewContext | undefined;
  for (const name of names) {
    const rel = git(root, ['rev-parse', '--git-path', name]);
    const file = rel ? path.resolve(root, rel) : null;
    if (!file || !fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isAuthoritativeForChannel(raw, env) || typeof raw?.since !== 'string' || typeof raw?.head !== 'string' || typeof raw?.head_tree !== 'string') continue;
      if (head && headTree && raw.head === head && raw.head_tree === headTree) return raw;
      fallback ??= raw;
    } catch { /* ignore unreadable context */ }
  }
  return fallback;
}

export function saveFinishReviewContext(root: string, argv: readonly string[]): void {
  const flag = (key: string) => argv.includes(key) ? argv[argv.lastIndexOf(key) + 1] : undefined;
  const record = readRunRecord(root);
  const active = record.kind === 'record' && record.record.state === 'open' ? record.record : undefined;
  const phase = process.env.GSTACK_SHIP_PHASE_LOG;
  const phaseRun = phase ? path.resolve(path.dirname(phase), '../..') : undefined;
  const run = flag('--review-run') ?? (phaseRun && hasLedgersInDir(phaseRun) ? phaseRun : undefined);
  const since = flag('--review-since') ?? active?.started_at;
  if (!since && !run) return;
  const file = finishContextFile(root);
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  if (!file || !since || !head || !headTree) return;
  const parsedBase = parseBaseArgs(argv, root);
  const baseArg = parsedBase.invalid === undefined ? parsedBase.base : undefined;
  const reviewedTree = flag('--reviewed-tree');
  const ctx: FinishReviewContext = {
    ...(run ? { run: path.basename(path.resolve(run)) } : active ? { run: active.run } : {}),
    since,
    ...(baseArg ? { base: baseArg } : {}),
    ...(reviewedTree && /^[0-9a-f]{40,64}$/.test(reviewedTree) ? { reviewed_tree: reviewedTree } : {}),
    head,
    head_tree: headTree,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ ...ctx, ...stampToolProvenance(process.env) }) + '\n', { mode: 0o600 });
  } catch { /* non-fatal if git dir is read-only */ }
}

export function releaseReviewProblem(root: string, argv: readonly string[], allowReviewedTree = false): string | undefined {
  const flag = (key: string) => argv.includes(key) ? argv[argv.lastIndexOf(key) + 1] : undefined;
  if (!allowReviewedTree && argv.includes('--reviewed-tree')) return `${ambiguous}: --reviewed-tree is only valid on finish`;
  const parsedBase = parseBaseArgs(argv, root);
  if (parsedBase.invalid !== undefined) return `${ambiguous}: invalid --base ${JSON.stringify(parsedBase.invalid)}`;
  const explicit = argv.includes('--review-run') || argv.includes('--review-since') || argv.includes('--legacy-unique-proof');
  const record = readRunRecord(root);
  const active = record.kind === 'record' && record.record.state === 'open' ? record.record : undefined;
  const phase = process.env.GSTACK_SHIP_PHASE_LOG;
  const phaseRun = phase ? path.resolve(path.dirname(phase), '../..') : undefined;
  const run = flag('--review-run') ?? (phaseRun && hasLedgersInDir(phaseRun) ? phaseRun : undefined);
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const saved = readFinishReviewContext(root, process.env, head, headTree);
  const runName = run ? path.basename(path.resolve(run)) : undefined;
  const savedMatchesRun = !!saved && (!runName || !saved.run || saved.run === runName);
  const savedMatchesHead = savedMatchesRun && !!head && saved.head === head && saved.head_tree === headTree && isWorkdirClean(root);
  const since = flag('--review-since') ?? active?.started_at ?? (savedMatchesRun ? saved.since : undefined);
  const reviewedTree = allowReviewedTree ? flag('--reviewed-tree') : (savedMatchesHead ? saved.reviewed_tree : undefined);
  const opts = [
    ...(argv.includes('--legacy-unique-proof') ? ['--legacy-unique-proof'] : []),
    ...(reviewedTree ? ['--reviewed-tree', reviewedTree] : []),
  ];
  if (!explicit && !run) {
    if (!active || !hasShipRowsSince(root, active.started_at)) return;
  }
  if (!since || (active && runName && runName !== active.run)) return ambiguous;
  const savedBase = savedMatchesHead ? resolveValidatedBase(root, saved?.base) : undefined;
  const base = parsedBase.base ?? savedBase ?? resolveDefaultBase(root);
  return checkReviewSummary(root, ['--base', base, '--since', since, ...(run ? ['--run', run] : ['--no-ledger']), ...opts]);
}
