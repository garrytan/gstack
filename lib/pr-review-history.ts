/**
 * pr-review-history — R51 per pull request (GST-2673, docs/review-policy.md#rounds-per-pull-request). gstack caps a
 * PR at two review rounds across every head, /ship run and reader, but each /ship run starts its own count, so a PR
 * pushed N times could get 2N rounds. The PR body already keeps every run's review loop (the receipt plus the
 * gstack-receipt-runs block, lib/ship-receipt.ts), on GitHub, where every host reads it the same way: this module adds
 * it up, records runs that stop before their receipt (a started stub), and says what review the next head gets. The
 * PR's last review before merge is a full review of its final head: a diff-only re-check caught 0 of 8 real faults
 * that full rounds had caught (GST-2673), so a re-check is advice only and never carries a receipt.
 */
import type { ShipReceipt } from './headless-artifacts';
import { withAgentNotes, splitAgentNotes } from './agent-notes';
import { extractReceipt, hasUnclosedReceiptBlock, isBaseRed, isCountableLoop, isValidReceiptCarry, keptRuns, mergeCountableLoops, parseReceiptRuns, receiptRun, runId, RUNS_FENCE, RUNS_RE, sameRun, unclosedBlockMarker, UNCLOSED_RUNS_TAIL_RE, type ReceiptRun } from './ship-receipt';
import { FULL_PASS_CAP } from './review-depth';

export interface PrReviewHistory {
  /** /ship runs that reviewed (stubs and carries excluded). */
  runs: number;
  /** Review rounds: full and scoped passes, every run and started stub; a fix-check is no round (fix_checks counts it). */
  rounds: number;
  full: number;
  scoped: number;
  fix_checks: number;
  /** Scoped re-checks that carried the receipt to a new head before they became advice only. */
  rechecks: number;
  /** Runs that started and wrote no receipt yet. */
  stubs: number;
  /** Receipts or history blocks/lines that could not be counted (missing/invalid review_loop or malformed JSON). */
  uncounted: number;
  /** Malformed receipt or runs JSON blocks/lines (included in uncounted). */
  malformed: number;
  heads: number;
  first_full: string | null;
  last_full: string | null;
  source: 'pr-body';
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const nonNegInt = (v: unknown) => (isNonNegInt(v) ? v : 0);
const roundsOf = (l: ReceiptRun['review_loop']) => nonNegInt(l?.passes);
const scopedOf = (l: ReceiptRun['review_loop']) => nonNegInt(l?.scoped);
const fixChecksOf = (l: ReceiptRun['review_loop']) => nonNegInt(l?.fix_checks);
const fullOf = (l: ReceiptRun['review_loop']) => Math.max(0, roundsOf(l) - scopedOf(l));
const hasLoopActivity = (l: ReceiptRun['review_loop']) => roundsOf(l) > 0 || fixChecksOf(l) > 0;
const isStopWithLoop = (e: ReceiptRun) => e.mark === 'stop' && hasLoopActivity(e.review_loop);
const isInFlight = (e: ReceiptRun) => e.status === 'started' || isStopWithLoop(e);
const isExemptWithoutLoop = (e: ReceiptRun) => e.depth === 'platform' || isBaseRed(e.base_red);

const hasCountableLoop = isCountableLoop;

/** Every entry the body records, oldest first: the runs block, then the current receipt, plus malformed JSON counts. */
function inspectEntries(body: string): { list: ReceiptRun[]; malformed: number } {
  const parsedRuns = parseReceiptRuns(body);
  let malformed = parsedRuns.malformed + (parsedRuns.unclosed ? 1 : 0);
  const ex = extractReceipt(body);
  const list = [...parsedRuns.runs];
  if (ex.found) {
    const cur = ex.receipt;
    if (cur && typeof cur === 'object' && !Array.isArray(cur) && typeof cur.head === 'string' && cur.head.trim() && isValidReceiptCarry(cur.carry)) {
      list.push(receiptRun(cur));
    } else malformed++;
  } else if (hasUnclosedReceiptBlock(body)) {
    malformed++;
  }
  return { list, malformed };
}

/** Every entry the body records, oldest first: the runs block, then the current receipt. */
function entries(body: string): ReceiptRun[] {
  return inspectEntries(body).list;
}

/**
 * Sums review rounds across receipts, started stubs, and stop records that carry review_loop counts.
 * Non-platform, non-base_red receipts missing a countable review_loop and malformed receipt/runs JSON
 * increment uncounted so callers hold fail-closed instead of resetting rounds to first (intentionally
 * hold-only with no automated self-clear or override).
 * Within a run, an active started stub is superseded when that run writes its stop record or voided
 * stub (even across heads after a fix commit), and a review_loop-less entry sharing run@head never
 * shadows an entry that carries review_loop.
 */
export function prReviewHistory(body: string): PrReviewHistory {
  const { list, malformed } = inspectEntries(body);
  const all = list.filter(e => !e.mark || isStopWithLoop(e));
  const carriedHeads = new Set(all.filter(x => !x.carry_kind && !x.carried_from && !x.mark && x.status !== 'voided').map(x => x.head));
  const reviewed = new Map<string, ReceiptRun>();
  const activeStub = new Map<string, string>();
  const supersededStub = new Map<string, string>();
  const uncountedKeys = new Set<string>();
  let rechecks = 0;
  let uncounted = malformed;
  const markUncounted = (key: string) => {
    if (!uncountedKeys.has(key)) { uncountedKeys.add(key); uncounted++; }
  };
  all.forEach((e, i) => {
    const rid = typeof e.run === 'string' && e.run ? runId(e.run) : undefined;
    if (e.status === 'voided') {
      if (rid && activeStub.has(rid)) {
        reviewed.delete(activeStub.get(rid)!);
        activeStub.delete(rid);
      }
      return;
    }
    if (e.carry_kind === 'recheck') {
      rechecks++;
      if (!hasCountableLoop(e.review_loop) && !isExemptWithoutLoop(e) && (!e.carried_from || !carriedHeads.has(e.carried_from))) {
        markUncounted(rid ? `run:${rid}@${e.head}` : `#${i}`);
      }
      return;
    }
    if (e.carry_kind || e.carried_from) {
      if (!hasCountableLoop(e.review_loop) && !isExemptWithoutLoop(e) && (!e.carried_from || !carriedHeads.has(e.carried_from))) {
        markUncounted(rid ? `run:${rid}@${e.head}` : `#${i}`);
      }
      return;
    }
    if (e.status === 'started') {
      if (rid && e.superseded_by) {
        const supKey = `sup:${rid}@${e.superseded_by}`;
        const prev = reviewed.get(supKey);
        reviewed.set(supKey, prev ? { ...e, review_loop: mergeCountableLoops(prev.review_loop, e.review_loop) } : e);
        supersededStub.set(`${rid}@${e.superseded_by}`, supKey);
        return;
      }
      if (rid) {
        const headKey = `run:${rid}@${e.head}`;
        const existingAtHead = reviewed.get(headKey);
        if (existingAtHead) {
          if (hasCountableLoop(e.review_loop) && !hasCountableLoop(existingAtHead.review_loop)) {
            activeStub.set(rid, headKey);
            reviewed.set(headKey, e);
          } else if (isStopWithLoop(existingAtHead) && hasCountableLoop(e.review_loop)) {
            reviewed.set(headKey, { ...existingAtHead, review_loop: mergeCountableLoops(existingAtHead.review_loop, e.review_loop) });
          }
          return;
        }
        const prevKey = activeStub.get(rid);
        if (prevKey) {
          const prev = reviewed.get(prevKey)!;
          reviewed.set(prevKey, { ...e, review_loop: mergeCountableLoops(prev.review_loop, e.review_loop) });
          return;
        }
        const key = `stub:${rid}#${i}`;
        activeStub.set(rid, key);
        reviewed.set(key, e);
        return;
      }
      reviewed.set(`#${i}`, e);
      return;
    }
    if (isStopWithLoop(e)) {
      let merged: ReceiptRun = e;
      if (rid && activeStub.has(rid)) {
        const prevKey = activeStub.get(rid)!;
        const prev = reviewed.get(prevKey);
        reviewed.delete(prevKey);
        activeStub.delete(rid);
        if (prev && hasCountableLoop(prev.review_loop)) {
          merged = { ...merged, review_loop: mergeCountableLoops(prev.review_loop, merged.review_loop) };
        }
      }
      const key = rid ? `run:${rid}@${e.head}` : `#${i}`;
      const existing = reviewed.get(key);
      if (existing) {
        if (!hasCountableLoop(existing.review_loop)) reviewed.set(key, merged);
        else if (isStopWithLoop(existing)) reviewed.set(key, { ...merged, review_loop: mergeCountableLoops(existing.review_loop, merged.review_loop) });
        return;
      }
      reviewed.set(key, merged);
      return;
    }
    const key = rid ? `run:${rid}@${e.head}` : `#${i}`;
    if (!hasCountableLoop(e.review_loop)) {
      if (!isExemptWithoutLoop(e)) markUncounted(key);
      const supKey = rid ? supersededStub.get(`${rid}@${e.head}`) : undefined;
      const supStub = supKey ? reviewed.get(supKey) : undefined;
      if (supKey && supStub && hasCountableLoop(supStub.review_loop)) return;
      const prevKey = rid ? activeStub.get(rid) : undefined;
      const prevStub = prevKey ? reviewed.get(prevKey) : undefined;
      if (prevKey && prevStub && prevStub.head === e.head) {
        if (hasCountableLoop(prevStub.review_loop)) return;
        reviewed.delete(prevKey);
        activeStub.delete(rid!);
      }
      const existing = reviewed.get(key);
      if (existing && hasCountableLoop(existing.review_loop)) return;
      reviewed.set(key, e);
      return;
    }
    let mergedReceipt: ReceiptRun = e;
    if (rid) {
      const supKey = supersededStub.get(`${rid}@${e.head}`);
      if (supKey) {
        const supStub = reviewed.get(supKey);
        if (supStub && hasCountableLoop(supStub.review_loop)) mergedReceipt = { ...mergedReceipt, review_loop: mergeCountableLoops(supStub.review_loop, mergedReceipt.review_loop) };
        reviewed.delete(supKey);
        supersededStub.delete(`${rid}@${e.head}`);
      }
      if (activeStub.has(rid)) {
        const prevKey = activeStub.get(rid)!;
        const prevStub = reviewed.get(prevKey);
        if (prevStub?.head === e.head) {
          if (hasCountableLoop(prevStub.review_loop)) mergedReceipt = { ...mergedReceipt, review_loop: mergeCountableLoops(prevStub.review_loop, mergedReceipt.review_loop) };
          reviewed.delete(prevKey);
          activeStub.delete(rid);
        }
      }
    }
    const existing = reviewed.get(key);
    if (existing && hasCountableLoop(existing.review_loop)) {
      reviewed.set(key, { ...mergedReceipt, review_loop: mergeCountableLoops(existing.review_loop, mergedReceipt.review_loop) });
      return;
    }
    reviewed.set(key, mergedReceipt);
  });
  const h: PrReviewHistory = { runs: 0, rounds: 0, full: 0, scoped: 0, fix_checks: 0, rechecks, stubs: 0, uncounted, malformed, heads: new Set(all.map(e => e.head)).size, first_full: null, last_full: null, source: 'pr-body' };
  for (const e of reviewed.values()) {
    if (!hasCountableLoop(e.review_loop)) {
      if (e.status === 'started' || isStopWithLoop(e)) { h.uncounted++; h.stubs++; }
      continue;
    }
    const l = e.review_loop;
    const scoped = scopedOf(l), full = fullOf(l);
    h.rounds += roundsOf(l); h.scoped += scoped; h.full += full; h.fix_checks += fixChecksOf(l);
    if (isInFlight(e)) h.stubs++; else h.runs++;
    if (full > 0) { h.first_full ??= e.head; h.last_full = e.head; }
  }
  return h;
}

/**
 * Put one entry in the runs block: a stub replaces the same run's earlier started stub (keeping voided audit rows),
 * and any other entry is appended. The receipt, when there is one, is unchanged; a body without one gets the block
 * in its Agent notes section.
 */
export function placeRunEntry(body: string, entry: ReceiptRun): string {
  const parsed = parseReceiptRuns(body);
  const runs = parsed.runs.filter(r => !(entry.status && sameRun(r.run, entry.run) && ((r.status === 'started' && !r.superseded_by) || (entry.status === 'voided' && r.status === 'voided' && r.head === entry.head))));
  const [placed] = keptRuns([JSON.parse(JSON.stringify(entry)) as ReceiptRun]);
  if (entry.mark && !parsed.unclosed && keptRuns(runs).some(r => JSON.stringify(r) === JSON.stringify(placed))) return body;
  const unclosed = unclosedBlockMarker(body, 'runs');
  const lines = [...keptRuns([...runs, placed!]).map(r => JSON.stringify(r)), ...parsed.malformedLines, ...(unclosed ? [unclosed] : [])];
  const block = '```' + RUNS_FENCE + '\n' + lines.join('\n') + '\n```\n';
  const notes = splitAgentNotes(body).notes;
  if (notes !== null) {
    const nextNotes = RUNS_RE.test(notes) ? notes.replace(RUNS_RE, () => block)
      : unclosed ? ((notes.replace(UNCLOSED_RUNS_TAIL_RE, '').trim() ? notes.replace(UNCLOSED_RUNS_TAIL_RE, '').trim() + '\n\n' : '') + block)
      : ((notes.trim() ? notes.trim() + '\n\n' : '') + block);
    return withAgentNotes(body.replace(/^\s+/, ''), nextNotes);
  }
  if (RUNS_RE.test(body)) return body.replace(RUNS_RE, () => block);
  if (unclosed) return body.replace(UNCLOSED_RUNS_TAIL_RE, () => block);
  if (extractReceipt(body).found) {
    const end = /```gstack-ship-receipt[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)/.exec(body)!;
    const at = end.index + end[0].length;
    return body.slice(0, at) + '\n' + block + body.slice(at);
  }
  return withAgentNotes(body.replace(/^\s+/, ''), block);
}

/** A started (or voided) stub for a /ship run that has not written its receipt yet. */
export const runStub = (o: { head: string; run: string; status: 'started' | 'voided'; loop: NonNullable<ShipReceipt['review_loop']> }): ReceiptRun =>
  ({ head: o.head, run: o.run, status: o.status, review_loop: o.loop });

/**
 * A stop record: the review a /ship run stopped on, written by gstack-ship-receipt stop when the plan prints NEXT: stop.
 * head is the commit that review read, tree its tree, and review_loop preserves the run's review counts when present so
 * stopped runs without a separate stub still count in prReviewHistory. Markers are never trimmed; legacy stop markers
 * without review_loop and non-stop markers (abandoned, legacy grant) stay readable and count nothing.
 */
export const stopMarker = (o: { head: string; tree: string; run: string; at?: string; review_loop?: ShipReceipt['review_loop'] }): ReceiptRun => ({
  head: o.head,
  run: o.run,
  mark: 'stop',
  tree: o.tree,
  at: o.at ?? new Date().toISOString(),
  ...(o.review_loop ? { review_loop: o.review_loop } : {}),
});
/** gstack-ship-run abandon's entry (GST-3260): who ended a run that stopped working, and why, at the head it was abandoned on. */
export const abandonMarker = (o: { head: string; run: string; by: string; reason: string }): ReceiptRun => ({ head: o.head, run: o.run, mark: 'abandoned', by: o.by, reason: o.reason });
/** The newest receipt a run id already wrote, in the runs block or current: a run id names one /ship run (gstack-evals#406). */
export const receiptedRun = (body: string, run: string) => entries(body).filter(e => sameRun(e.run, run) && !e.mark && !e.status).at(-1);

/** The rows a /ship stop can follow: a full pass or a Step 11 voice (#4591 stopped on its voices); a legacy fix-check row too. */
const STOP_READERS = new Set(['review', 'review-fix-check', 'adversarial-review', 'edge-case-audit', 'codex-review']);
const STOP_LOOP_SKILLS = new Set(['review', 'review-late-defer', 'review-fix-check', 'adversarial-review', 'edge-case-audit']);
const REVIEW_SCOPES = new Set(['frozen', 'diff-plus-blocking', 'all']);

/**
 * When a review-log row started: the logger's own `review_binding.started_at` first, then `timestamp`.
 * Mirrors `rowTime` in `lib/review-scope.ts` without pulling `review-brief` -> `scripts/` into installed `lib/`.
 */
export function stopRowTime(row: Record<string, any>): number {
  for (const value of [row?.review_binding?.started_at, row?.timestamp]) {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

const stopFindingId = (f: Record<string, any>) => {
  if (typeof f.ledger_id === 'string' && f.ledger_id) return f.ledger_id;
  if (typeof f.fingerprint === 'string' && f.fingerprint) return f.fingerprint;
  return `${String(f.path ?? '?')}:${String(f.line ?? '')}:${String(f.category ?? '')}`;
};

const stopRowKey = (r: Record<string, any>) => JSON.stringify([
  r.skill,
  r.pass ?? null,
  r.commit_full ?? r.commit ?? '',
  (Array.isArray(r.findings) ? r.findings : []).map((f: any) => (f && typeof f === 'object' ? stopFindingId(f) : '')).sort(),
]);

/**
 * Pure row-based review_loop summary for `gstack-ship-receipt stop`: mirrors `summarizeReviewLoop(rows, since)`
 * with the same `stopRowTime` boundary and row dedup, without importing `lib/review-scope.ts` (which pulls
 * `scripts/resolvers/` unavailable in installed `~/.claude/skills/gstack/` trees).
 */
export function stopReviewLoop(rows: readonly Record<string, any>[], since: string): NonNullable<ShipReceipt['review_loop']> {
  const sinceMs = Date.parse(since);
  const inRun = (r: Record<string, any>) => r && r.via === 'ship' && STOP_LOOP_SKILLS.has(r.skill)
    && Number.isFinite(stopRowTime(r)) && (!Number.isFinite(sinceMs) || stopRowTime(r) >= sinceMs);
  const deduped = new Map<string, Record<string, any>>();
  for (const [i, r] of rows.filter(inRun).entries()) {
    const key = r.commit_full || r.commit ? stopRowKey(r) : `#${i}`;
    if (deduped.has(key)) deduped.delete(key);
    deduped.set(key, r);
  }
  const loopRows = [...deduped.values()];
  const passes = loopRows.filter(r => r.skill === 'review');
  const scoped = passes.filter(r => r.scope === 'scoped').length;
  const fixChecks = loopRows.filter(r => r.skill === 'review-fix-check').length;
  const isRank4 = (s: unknown) => {
    if (typeof s !== 'string') return false;
    const k = s.trim().replace(/^\[|\]$/g, '').toLowerCase();
    return k === 'critical' || k === 'p0';
  };
  const rowBlocks = (f: Record<string, any>) =>
    f.blocking === true || (f.blocking === undefined && f.advisory !== true && isRank4(f.severity) && String(f.stated?.blocks ?? '').toLowerCase() !== 'no');
  const seen = new Map<string, { classified: boolean; blocks: boolean }>();
  const deferred = new Set<string>(), noted = new Set<string>(), fixed = new Set<string>();
  let scope: string | undefined;
  for (const row of loopRows) {
    if (typeof row.review_scope === 'string' && REVIEW_SCOPES.has(row.review_scope)) scope = row.review_scope;
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object') continue;
      const id = stopFindingId(f);
      const prior = seen.get(id);
      const classified = typeof f.blocking === 'boolean';
      const blocks = classified ? f.blocking : prior?.classified ? prior.blocks : !!prior?.blocks || rowBlocks(f);
      seen.set(id, { classified: classified || !!prior?.classified, blocks });
      if (f.action === 'deferred') deferred.add(id);
      if (f.action === 'noted') noted.add(id);
      if (f.action === 'fixed' || f.action === 'auto-fixed') fixed.add(id);
    }
  }
  const blockingFound = [...seen.values()].filter(s => s.blocks).length;
  return {
    passes: passes.length,
    blocking_found: blockingFound,
    deferred: deferred.size,
    rounds: passes.length,
    ...(noted.size ? { noted: noted.size } : {}),
    ...(fixed.size ? { fixed: fixed.size } : {}),
    ...(scope ? { scope } : {}),
    ...(fixChecks ? { fix_checks: fixChecks } : {}),
    ...(scoped ? { scoped } : {}),
  };
}

/**
 * The stop record for the newest via:ship reading row of this run (at or after since): a full pass, a fix-check or a Step 11 voice,
 * whichever read last, so the stop binds to the head that row read (#4591). Or why none binds: the row must be complete,
 * bound to one tree from start to end (verified, or incomplete because it stopped) that is its commit's own tree, read on a clean
 * worktree, and that commit must be HEAD or an ancestor of it.
 */
export function stopFrom(rows: readonly Record<string, any>[], since: string, o: { treeOf: (commit: string) => string | undefined; onHead: (commit: string) => boolean }): { ok: true; head: string; tree: string } | { ok: false; why: string } {
  const sinceMs = Date.parse(since);
  const row = rows.filter(r => r && r.via === 'ship' && STOP_READERS.has(r.skill) && Number.isFinite(stopRowTime(r)) && (!Number.isFinite(sinceMs) || stopRowTime(r) >= sinceMs)).at(-1);
  if (!row) return { ok: false, why: `no via:ship review row at or after ${since}` };
  const b = row.review_binding, head = typeof row.commit_full === 'string' ? row.commit_full.toLowerCase() : '';
  if (row.completed !== true) return { ok: false, why: 'the stopping review is not complete (a reader is missing)' };
  if (!b || (b.state !== 'verified' && b.state !== 'incomplete') || typeof row.tree !== 'string' || b.start_wtree !== row.tree || b.end_wtree !== row.tree || (row.wtree !== undefined && row.wtree !== row.tree)) return { ok: false, why: `the stopping review is not bound to one committed tree (binding ${b?.state ?? 'missing'})` };
  if (!/^[0-9a-f]{40}$/.test(head) || o.treeOf(head) !== row.tree) return { ok: false, why: `the stopping review's commit ${head.slice(0, 12) || 'missing'} does not hold the tree it read` };
  if (!o.onHead(head)) return { ok: false, why: `the stopping review's commit ${head.slice(0, 12)} is not HEAD or an ancestor of it` };
  return { ok: true, head, tree: row.tree };
}

export type Route = { route: 'first' | 'final' | 'read-only' | 'held'; reason: string };

/**
 * What review a head of the PR gets when carry can't keep its receipt (the PR's own lines changed; a head that only
 * merges in the base keeps it). When any non-platform, non-base_red receipt lacks a countable review_loop or the
 * receipt/runs JSON is malformed, the PR is held instead of resetting to first. Before any full round: the first
 * review. Below the cap: a fresh full review of this head, the PR's last before merge. At the cap: one read-only
 * full review of the final head, with no fix round, whose blocker goes to the lane's Captain as a decision.
 */
export function reviewRoute(h: Pick<PrReviewHistory, 'full'> & Partial<Pick<PrReviewHistory, 'uncounted' | 'malformed'>>): Route {
  const uncounted = h.uncounted ?? 0;
  const malformed = h.malformed ?? 0;
  if (uncounted > 0 || malformed > 0) {
    const missing = Math.max(0, uncounted - malformed);
    const parts = [
      ...(missing > 0 ? [`${missing} receipt${missing === 1 ? '' : 's'} without review_loop`] : []),
      ...(malformed > 0 ? [`${malformed} malformed receipt/runs JSON ${malformed === 1 ? 'entry' : 'entries'}`] : []),
    ];
    const detail = parts.length ? parts.join(' and ') : `${uncounted} uncounted history ${uncounted === 1 ? 'entry' : 'entries'}`;
    return {
      route: 'held',
      reason: `review history has ${detail}; cannot reset to first — resolve the held history before running another review pass`,
    };
  }
  if (!h.full) return { route: 'first', reason: 'no full review round on this PR yet' };
  if (h.full < FULL_PASS_CAP) return { route: 'final', reason: `the PR had ${h.full} full review round${h.full === 1 ? '' : 's'}; this head gets a fresh full review, the PR's round ${h.full + 1} of ${FULL_PASS_CAP} and its last before merge (R51)` };
  return { route: 'read-only', reason: `the PR had ${h.full} full review rounds; this head gets one read-only full review: no fix round, a blocker goes to the lane's Captain as a decision, and the count does not reopen (R51)` };
}

const s12 = (s: string | null) => (s ? s.slice(0, 12) : 'none');

export function historyLine(pr: string, h: PrReviewHistory): string {
  return `PR_REVIEW_HISTORY: pr=#${pr} rounds=${h.rounds} cap=${FULL_PASS_CAP} full=${h.full} scoped=${h.scoped} fix_checks=${h.fix_checks} rechecks=${h.rechecks} runs=${h.runs} stubs=${h.stubs} uncounted=${h.uncounted} heads_reviewed=${h.heads} first_full=${s12(h.first_full)} last_full=${s12(h.last_full)} source=${h.source}`;
}
