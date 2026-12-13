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
import { extractReceipt, keptRuns, receiptRun, receiptRuns, runId, RUNS_FENCE, RUNS_RE, sameRun, type ReceiptRun } from './ship-receipt';
import { FULL_PASS_CAP } from './review-depth';

export interface PrReviewHistory {
  /** /ship runs that reviewed (stubs and carries excluded). */
  runs: number;
  /** R51 rounds: full and scoped passes, every run and started stub; a fix-check is no round (fix_checks counts it). */
  rounds: number;
  full: number;
  scoped: number;
  fix_checks: number;
  /** Scoped re-checks that carried the receipt to a new head before GST-2673 made them advice only. */
  rechecks: number;
  /** Runs that started and wrote no receipt yet. */
  stubs: number;
  heads: number;
  first_full: string | null;
  last_full: string | null;
  source: 'pr-body';
}

const nonNegInt = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
const nonFixRoundsOf = (l: ReceiptRun['review_loop']) => Math.max(0, nonNegInt(l?.rounds) - nonNegInt(l?.fix_checks));
const roundsOf = (l: ReceiptRun['review_loop']) => Math.max(nonNegInt(l?.passes), nonFixRoundsOf(l));
const scopedOf = (l: ReceiptRun['review_loop']) => nonNegInt(l?.scoped);
const fixChecksOf = (l: ReceiptRun['review_loop']) => nonNegInt(l?.fix_checks);
const fullOf = (l: ReceiptRun['review_loop']) => Math.max(0, roundsOf(l) - scopedOf(l));
export const PRIOR_HISTORY_RUN = 'prior-branch-history';
const hasLoopActivity = (l: ReceiptRun['review_loop']) => roundsOf(l) > 0 || fixChecksOf(l) > 0;
const isStopWithLoop = (e: ReceiptRun) => e.mark === 'stop' && hasLoopActivity(e.review_loop);
const isPriorWithLoop = (e: ReceiptRun) => e.mark === 'prior' && hasLoopActivity(e.review_loop);
const isInFlight = (e: ReceiptRun) => e.status === 'started' || isStopWithLoop(e);
const supersedesLoop = (next: ReceiptRun['review_loop'], prev: ReceiptRun['review_loop']) => {
  const dr = roundsOf(next) - roundsOf(prev);
  if (dr !== 0) return dr > 0;
  const df = fullOf(next) - fullOf(prev);
  if (df !== 0) return df > 0;
  return fixChecksOf(next) >= fixChecksOf(prev);
};

/** Every entry the body records, oldest first: the runs block, then the current receipt. */
function entries(body: string): ReceiptRun[] {
  const current = extractReceipt(body).receipt;
  return [...receiptRuns(body), ...(current && typeof current.head === 'string' ? [receiptRun(current)] : [])];
}

function reviewedEntries(body: string): { all: ReceiptRun[]; reviewed: Map<string, ReceiptRun>; rechecks: number } {
  const all = entries(body).filter(e => !e.mark || isStopWithLoop(e) || isPriorWithLoop(e));
  const reviewed = new Map<string, ReceiptRun>();
  const activeStub = new Map<string, string>();
  let rechecks = 0;
  all.forEach((e, i) => {
    const rid = typeof e.run === 'string' && e.run ? runId(e.run) : undefined;
    if (e.status === 'voided') {
      if (rid && activeStub.has(rid)) {
        reviewed.delete(activeStub.get(rid)!);
        activeStub.delete(rid);
      }
      return;
    }
    if (e.carry_kind === 'recheck') { rechecks++; return; }
    if (e.carry_kind || e.carried_from) return;
    if (isPriorWithLoop(e)) {
      const key = `prior:${rid ?? PRIOR_HISTORY_RUN}`;
      const existing = reviewed.get(key);
      if (!existing || supersedesLoop(e.review_loop, existing.review_loop)) reviewed.set(key, e);
      return;
    }
    if (e.status === 'started') {
      if (rid) {
        const headKey = `run:${rid}@${e.head}`;
        const existingAtHead = reviewed.get(headKey);
        if (existingAtHead) {
          if (isStopWithLoop(existingAtHead) && supersedesLoop(e.review_loop, existingAtHead.review_loop)) {
            reviewed.set(headKey, { ...existingAtHead, review_loop: e.review_loop });
          }
          return;
        }
        const prevKey = activeStub.get(rid);
        if (prevKey) {
          const prev = reviewed.get(prevKey)!;
          if (supersedesLoop(e.review_loop, prev.review_loop)) reviewed.set(prevKey, e);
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
        if (prev && !supersedesLoop(merged.review_loop, prev.review_loop)) {
          merged = { ...merged, review_loop: prev.review_loop };
        }
      }
      const key = rid ? `run:${rid}@${e.head}` : `#${i}`;
      const existing = reviewed.get(key);
      if (existing) {
        if (isStopWithLoop(existing) && supersedesLoop(merged.review_loop, existing.review_loop)) {
          reviewed.set(key, merged);
        }
        return;
      }
      reviewed.set(key, merged);
      return;
    }
    if (rid && activeStub.has(rid)) {
      const prevKey = activeStub.get(rid)!;
      if (reviewed.get(prevKey)?.head === e.head) {
        reviewed.delete(prevKey);
        activeStub.delete(rid);
      }
    }
    const key = rid ? `run:${rid}@${e.head}` : `#${i}`;
    reviewed.set(key, e);
  });
  return { all, reviewed, rechecks };
}

export interface PrPriorTotals {
  rounds: number;
  full: number;
  byHead: Map<string, number>;
  priorMarkRounds: number;
  priorMarkFull: number;
}

export function otherPrPriorRounds(body: string, excludeRun?: string): PrPriorTotals {
  const out: PrPriorTotals = { rounds: 0, full: 0, byHead: new Map(), priorMarkRounds: 0, priorMarkFull: 0 };
  if (!body) return out;
  const { reviewed } = reviewedEntries(body);
  for (const e of reviewed.values()) {
    if (!isPriorWithLoop(e) && excludeRun && sameRun(e.run, excludeRun)) continue;
    const r = roundsOf(e.review_loop);
    const f = fullOf(e.review_loop);
    if (r <= 0) continue;
    out.rounds += r;
    out.full += f;
    if (isPriorWithLoop(e)) {
      out.priorMarkRounds += r;
      out.priorMarkFull += f;
    } else if (typeof e.head === 'string' && e.head) {
      const h = e.head.toLowerCase();
      out.byHead.set(h, (out.byHead.get(h) ?? 0) + r);
    }
  }
  return out;
}

export const priorMarker = (o: { head: string; rounds: number; full?: number; run?: string }): ReceiptRun => {
  const rounds = Math.max(0, Math.floor(o.rounds));
  const full = Math.min(rounds, Math.max(0, Math.floor(o.full ?? rounds)));
  const scoped = Math.max(0, rounds - full);
  return {
    head: o.head,
    run: o.run ?? PRIOR_HISTORY_RUN,
    mark: 'prior',
    review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds, ...(scoped ? { scoped } : {}) },
  };
};

/**
 * Sums review rounds across receipts, started stubs, stop records, and unreceipted prior-history
 * markers that carry review_loop counts. Within a run, an active started stub is superseded when
 * that run writes its stop record or voided stub (even across heads after a fix commit), and
 * placeReceipt strips a completing run's stub on write. Receipts and stop records key by
 * (run, head), so an existing receipt never erases a newer stub at a different head and a run id
 * reused at a different head never hides earlier rounds.
 */
export function prReviewHistory(body: string): PrReviewHistory {
  const { all, reviewed, rechecks } = reviewedEntries(body);
  const h: PrReviewHistory = { runs: 0, rounds: 0, full: 0, scoped: 0, fix_checks: 0, rechecks, stubs: 0, heads: new Set(all.map(e => e.head)).size, first_full: null, last_full: null, source: 'pr-body' };
  for (const e of reviewed.values()) {
    const l = e.review_loop;
    const scoped = scopedOf(l), full = fullOf(l);
    h.rounds += roundsOf(l); h.scoped += scoped; h.full += full; h.fix_checks += fixChecksOf(l);
    if (isInFlight(e)) h.stubs++; else h.runs++;
    if (full > 0) { h.first_full ??= e.head; h.last_full = e.head; }
  }
  return h;
}

/**
 * Put one entry in the runs block: a stub replaces the same run's earlier stub, a prior marker
 * replaces the matching prior singleton, and any other entry is appended.
 * The receipt, when there is one, is unchanged; a body without one gets the block in its Agent notes section.
 */
export function placeRunEntry(body: string, entry: ReceiptRun): string {
  const runs = receiptRuns(body).filter(r =>
    !(entry.status && r.status && sameRun(r.run, entry.run))
    && !(entry.mark === 'prior' && r.mark === 'prior' && sameRun(r.run ?? PRIOR_HISTORY_RUN, entry.run ?? PRIOR_HISTORY_RUN))
  );
  const [placed] = keptRuns([JSON.parse(JSON.stringify(entry)) as ReceiptRun]);
  if (entry.mark && keptRuns(runs).some(r => JSON.stringify(r) === JSON.stringify(placed))) return body;
  const kept = keptRuns([...runs, placed!]);
  const block = '```' + RUNS_FENCE + '\n' + kept.map(r => JSON.stringify(r)).join('\n') + '\n```\n';
  if (RUNS_RE.test(body)) return body.replace(RUNS_RE, () => block);
  if (extractReceipt(body).found) {
    const end = /```gstack-ship-receipt[ \t]*\r?\n[\s\S]*?\r?\n```[ \t]*(?:\r?\n|$)/.exec(body)!;
    const at = end.index + end[0].length;
    return body.slice(0, at) + '\n' + block + body.slice(at);
  }
  const notes = (splitAgentNotes(body).notes ?? '').trim();
  return withAgentNotes(body.replace(/^\s+/, ''), (notes ? notes + '\n\n' : '') + block);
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

export type Route = { route: 'first' | 'final' | 'read-only'; reason: string };

/**
 * What review a head of the PR gets when carry can't keep its receipt (the PR's own lines changed; a head that only
 * merges in the base keeps it). Before any full round: the first review, as today. Below the cap: a fresh full review
 * of this head, the PR's last before merge. At the cap: one read-only full review of the final head, with no fix round,
 * whose blocker goes to the lane's Captain as a decision.
 * A scoped re-check is advice only and never stands in (GST-2673).
 */
export function reviewRoute(h: Pick<PrReviewHistory, 'full'>): Route {
  if (!h.full) return { route: 'first', reason: 'no full review round on this PR yet' };
  if (h.full < FULL_PASS_CAP) return { route: 'final', reason: `the PR had ${h.full} full review round${h.full === 1 ? '' : 's'}; this head gets a fresh full review, the PR's round ${h.full + 1} of ${FULL_PASS_CAP} and its last before merge (R51)` };
  return { route: 'read-only', reason: `the PR had ${h.full} full review rounds; this head gets one read-only full review: no fix round, a blocker goes to the lane's Captain as a decision, and the count does not reopen (R51)` };
}

const s12 = (s: string | null) => (s ? s.slice(0, 12) : 'none');

export function historyLine(pr: string, h: PrReviewHistory): string {
  return `PR_REVIEW_HISTORY: pr=#${pr} rounds=${h.rounds} cap=${FULL_PASS_CAP} full=${h.full} scoped=${h.scoped} fix_checks=${h.fix_checks} rechecks=${h.rechecks} runs=${h.runs} stubs=${h.stubs} heads_reviewed=${h.heads} first_full=${s12(h.first_full)} last_full=${s12(h.last_full)} source=${h.source}`;
}
