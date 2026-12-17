import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { createHash } from 'node:crypto';
import { locate, readRecord } from './approval-record';
import { defaultBaseBranch } from './default-base';
import { readJsonl } from './headless-artifacts';
import { promptHash } from './review-brief-check';
import { rank, readLedger, roleOf, verify } from './review-ledger';
import { REVIEW_SCOPE_POLICIES, rowTime, type ReviewLoopSummary } from './review-scope';
import { isWorkdirClean } from './review-stages-validate';
import { clearByReview, clearByTrailer, type OpenBlocker } from './review-trailer-clearing';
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
const sliceSuffix = (reader: string) => { const k = reader.indexOf('#'); return k >= 0 ? reader.slice(k) : ''; };

interface LedgerEpisode { at: number; next: number; reader: string; retryOf?: string; quarantined: boolean; hasSent: boolean }

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isCleanTreeOk = (v: unknown): boolean => v === undefined || v === true;
const isAcceptedReview = (v: unknown): boolean => v === undefined || v === true;
const isCrossRetryRefusal = (ev: Row, reader: string): boolean =>
  (ev.blocked_kind === 'returned_refusal' && (ev.tree === undefined || ev.reported_tree === ev.tree || ev.reported_tree === 'none'))
  || (ev.tree === undefined && ev.reported_tree === undefined && ev.tree_ok === undefined && isNonEmptyStr(ev.unavailable) && roleOf(reader) === 'outside-voice');
const isLegitOmittedTreeRefusal = (ev: Row, reader: string): boolean =>
  ev.tree === undefined && ev.reported_tree === undefined && ev.tree_ok === undefined && isCrossRetryRefusal(ev, reader);
const isCleanAcceptedOutput = (ev: Row, treeMatches: (v: unknown) => boolean): boolean =>
  ev.event === 'output' && isAcceptedReview(ev.review) && (ev.ids === undefined || Array.isArray(ev.ids))
  && isCleanTreeOk(ev.tree_ok) && typeof ev.unavailable !== 'string' && typeof ev.incomplete_input !== 'string'
  && ev.blocked_kind !== 'returned_refusal' && typeof ev.tree === 'string' && ev.reported_tree === ev.tree && treeMatches(ev.tree);

function analyzeLedgerEpisodes(events: readonly Row[]) {
  const renders: number[] = [];
  for (let i = 0; i < events.length; i++) if (events[i]!.event === 'rendered' && isNonEmptyStr(events[i]!.reader)) renders.push(i);
  const byReader = new Map<string, LedgerEpisode[]>();
  for (let n = 0; n < renders.length; n++) {
    const at = renders[n]!, ev = events[at]!, reader = String(ev.reader);
    const next = renders.slice(n + 1).find(j => String(events[j]!.reader) === reader) ?? events.length;
    let quarantined = false, hasSent = false;
    for (let k = at + 1; k < next; k++) {
      if (events[k]!.reader !== reader) continue;
      if (events[k]!.event === 'quarantined') quarantined = true;
      if (events[k]!.event === 'sent') hasSent = true;
    }
    const retryOf = isNonEmptyStr(ev.retry_of) ? ev.retry_of.trim() : undefined;
    const list = byReader.get(reader) ?? [];
    list.push({ at, next, reader, ...(retryOf ? { retryOf } : {}), quarantined, hasSent });
    byReader.set(reader, list);
  }
  const episodeOf = (idx: number, reader: string) => (byReader.get(reader) ?? []).find(ep => ep.at < idx && idx < ep.next);
  const latestBefore = (reader: string, beforeIdx: number) => {
    const list = byReader.get(reader) ?? [];
    for (let k = list.length - 1; k >= 0; k--) if (list[k]!.at < beforeIdx) return list[k];
  };
  const validSendBefore = (ep: LedgerEpisode, idx: number, afterIdx = ep.at): boolean => {
    if (!ep.hasSent) return true;
    const sha = events[ep.at]!.sha256;
    if (typeof sha !== 'string') return false;
    let lastSha: unknown, found = false;
    for (let k = afterIdx + 1; k < idx; k++) if (events[k]!.reader === ep.reader && events[k]!.event === 'sent') { lastSha = events[k]!.sha256; found = true; }
    return found && lastSha === sha;
  };
  const noAbortBefore = (ep: LedgerEpisode, idx: number): boolean => {
    for (let k = ep.at + 1; k < idx; k++) {
      const ev = events[k]!;
      if (ev.reader === ep.reader && (ev.event === 'cancelled' || ev.event === 'quarantined' || (ev.event === 'blocked' && ev.kind === 'pre_dispatch_incompatible'))) return false;
    }
    return true;
  };
  const chainsEpisodeTo = (startEp: LedgerEpisode, targetReader: string, minAt: number): boolean => {
    const seen = new Set<number>();
    for (let cur: LedgerEpisode | undefined = startEp; cur && !seen.has(cur.at) && cur.at > minAt; cur = latestBefore(cur.retryOf, cur.at)) {
      seen.add(cur.at);
      if (!cur.retryOf) return false;
      if (cur.retryOf === targetReader) return true;
    }
    return false;
  };
  const validRefusedEpisode = (idx: number, reader: string): boolean => {
    const ep = episodeOf(idx, reader);
    return !!ep && noAbortBefore(ep, idx) && validSendBefore(ep, idx);
  };
  const isValidEpisodeOutput = (idx: number, reader: string): boolean => {
    const ep = episodeOf(idx, reader);
    return !!ep && !ep.quarantined && noAbortBefore(ep, idx) && validSendBefore(ep, idx);
  };
  const replacesRefused = (refusedIdx: number, refusedEv: Row, targetReader: string, laterIdx: number, laterReader: unknown): boolean => {
    if (!isNonEmptyStr(laterReader)) return false;
    const refusedEp = episodeOf(refusedIdx, targetReader), laterEp = episodeOf(laterIdx, laterReader);
    if (!refusedEp || !laterEp || laterEp.quarantined || !noAbortBefore(refusedEp, refusedIdx) || !noAbortBefore(laterEp, laterIdx) || !validSendBefore(refusedEp, refusedIdx)) return false;
    if (laterReader === targetReader) {
      if (laterEp.at === refusedEp.at) return validSendBefore(refusedEp, laterIdx, refusedIdx);
      const quarantinedAfter = events.slice(refusedIdx + 1, refusedEp.next).some(ev => ev.event === 'quarantined' && ev.reader === targetReader);
      return quarantinedAfter && validSendBefore(laterEp, laterIdx);
    }
    if (laterEp.at <= refusedEp.at || !validSendBefore(laterEp, laterIdx) || !isCrossRetryRefusal(refusedEv, targetReader)) return false;
    if (chainsEpisodeTo(laterEp, targetReader, refusedEp.at)) return true;
    return roleOf(targetReader) === 'outside-voice' && roleOf(laterReader) === 'outside-voice' && sliceSuffix(laterReader) === sliceSuffix(targetReader);
  };
  return { validRefusedEpisode, isValidEpisodeOutput, replacesRefused };
}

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

function dedupePassRows(rows: Row[]): Row[] {
  const byKey = new Map<string, Row>();
  rows.filter(r => r.skill === 'review').forEach((r, i) => {
    const head = r.commit_full ?? r.commit;
    const key = head ? JSON.stringify([r.pass ?? null, head, r.review_binding?.started_at ?? r.timestamp ?? '']) : `#${i}`;
    if (byKey.has(key)) byKey.delete(key);
    byKey.set(key, r);
  });
  return [...byKey.values()];
}

export function evaluateReviewRun(input: RunInput) {
  const { summary, rows } = input;
  const loopRows = rows.filter(r => r.skill === 'review' || r.skill === 'review-fix-check' || r.skill === 'adversarial-review');
  const passes = dedupePassRows(rows);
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
    const parsedLedgers: Array<{ passNum: number; validRowTree: boolean; events: Row[]; ep: ReturnType<typeof analyzeLedgerEpisodes>; treeMatches: (v: unknown) => boolean }> = [];
    const cleanByPass = new Map<number, Set<string>>();
    for (const file of input.files) {
      const dirName = path.basename(path.dirname(path.resolve(file)));
      if (voidedDirs.has(dirName)) continue;
      const n = /^p(\d+)(?:-voices)?$/.exec(dirName)?.[1];
      if (!n) continue;
      const passNum = Number(n);
      const matching = passes.filter(r => r.pass === passNum);
      if (matching.length !== 1) return { refusal: ambiguous };
      const rowTree = typeof matching[0]!.review_binding?.start_wtree === 'string' ? matching[0]!.review_binding.start_wtree : '';
      const validRowTree = TREE_SHA.test(rowTree);
      const events = readLedger(file);
      const ep = analyzeLedgerEpisodes(events);
      const treeMatches = (v: unknown): boolean => {
        const t = parseTreeSha(v);
        return validRowTree && !!t && (t === rowTree || (!!carriedPair && carriedPair.has(rowTree) && carriedPair.has(t)));
      };
      parsedLedgers.push({ passNum, validRowTree, events, ep, treeMatches });
      const covered = cleanByPass.get(passNum) ?? new Set<string>();
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        if (!isCleanAcceptedOutput(ev, treeMatches)) continue;
        const reader = isNonEmptyStr(ev.reader) ? ev.reader : '';
        if (!reader || !ep.isValidEpisodeOutput(i, reader)) continue;
        covered.add(reader);
        if (roleOf(reader) === 'outside-voice') covered.add(`outside-voice::${sliceSuffix(reader)}`);
      }
      cleanByPass.set(passNum, covered);
    }
    const coveredInLaterPass = (passNum: number, targetReader: string): boolean => {
      const ovKey = roleOf(targetReader) === 'outside-voice' ? `outside-voice::${sliceSuffix(targetReader)}` : null;
      for (const [laterPass, covered] of cleanByPass) {
        if (laterPass <= passNum || laterPass > latest) continue;
        if (covered.has(targetReader) || (ovKey && covered.has(ovKey))) return true;
      }
      return false;
    };
    for (const { passNum, validRowTree, events, ep, treeMatches } of parsedLedgers) {
      for (let i = 0; i < events.length; i++) {
        const e = events[i]!;
        if (e.event !== 'rendered' && e.event !== 'output') continue;
        if (!validRowTree) return { refusal: mismatch };
        if (e.event === 'output' && e.review === false && Array.isArray(e.ids) && e.ids.length === 0) {
          const targetReader = isNonEmptyStr(e.reader) ? e.reader : '';
          if (!targetReader) return { refusal: mismatch };
          const omittedTreeOk = isLegitOmittedTreeRefusal(e, targetReader);
          if (!omittedTreeOk && !treeMatches(e.tree)) return { refusal: mismatch };
          let replacedLater = false;
          for (let j = i + 1; j < events.length; j++) {
            const later = events[j]!;
            if (isCleanAcceptedOutput(later, treeMatches) && ep.replacesRefused(i, e, targetReader, j, later.reader)) {
              replacedLater = true;
              break;
            }
          }
          if (replacedLater || (passNum < latest && ep.validRefusedEpisode(i, targetReader) && coveredInLaterPass(passNum, targetReader))) continue;
          if (omittedTreeOk) return { refusal: incomplete };
          return { refusal: (!treeMatches(e.tree) || e.reported_tree !== e.tree || !isCleanTreeOk(e.tree_ok)) ? mismatch : incomplete };
        }
        if (!treeMatches(e.tree) || (e.event === 'output' && (e.reported_tree !== e.tree || !isCleanTreeOk(e.tree_ok)))) return { refusal: mismatch };
        if (e.event === 'output' && (!isAcceptedReview(e.review) || typeof e.unavailable === 'string' || typeof e.incomplete_input === 'string' || e.blocked_kind === 'returned_refusal' || (e.ids !== undefined && !Array.isArray(e.ids)))) {
          return { refusal: incomplete };
        }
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
    try { const parsed = JSON.parse(line); return parsed && typeof parsed === 'object' ? [parsed as Row] : []; } catch { return []; }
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

function unruledOpenCount(root: string, openList: unknown[], base = 'main'): number {
  const open = openList.flatMap((o: unknown) => typeof o === 'string' ? [{ raw: o as OpenBlocker, id: o, names: [o] }]
    : o && typeof o === 'object' && typeof (o as any).id === 'string'
      ? [{ raw: o as OpenBlocker, id: String((o as any).id), names: [(o as any).id, (o as any).fingerprint].filter((n): n is string => typeof n === 'string') }] : []);
  if (!open.length) return 0;
  let ruled: ReturnType<typeof ruledNotes> = [];
  try {
    const loc = locate({ cwd: root, env: process.env });
    if ('file' in loc) ruled = ruledNotes(readRecord(loc).rows);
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
  const byTrailer = clearByTrailer(root, { head, baseRef, rows, open: blockers });
  const trailerIds = new Set(byTrailer.map(t => t.id));
  const byReview = clearByReview(root, { head, baseRef, rows, open: blockers.filter(b => !trailerIds.has(typeof b === 'string' ? b : b.id)) });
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
    const open = unruledOpenCount(root, actual.open, resolvedBase);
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
      if (r?.via === 'ship' && rowTime(r) >= sinceMs) return true;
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

function finishContextFile(root: string): string | null {
  const rel = git(root, ['rev-parse', '--git-path', 'gstack/review-finish.json']);
  return rel ? path.resolve(root, rel) : null;
}

function readFinishReviewContext(root: string): FinishReviewContext | undefined {
  const file = finishContextFile(root);
  if (!file || !fs.existsSync(file)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw?.since === 'string' && typeof raw?.head === 'string' && typeof raw?.head_tree === 'string') return raw;
  } catch { /* ignore unreadable context */ }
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
    fs.writeFileSync(file, JSON.stringify(ctx) + '\n', { mode: 0o600 });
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
  const saved = readFinishReviewContext(root);
  const runName = run ? path.basename(path.resolve(run)) : undefined;
  const savedMatchesRun = !!saved && (!runName || !saved.run || saved.run === runName);
  const head = git(root, ['rev-parse', 'HEAD']);
  const headTree = git(root, ['rev-parse', '--verify', 'HEAD^{tree}']);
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
