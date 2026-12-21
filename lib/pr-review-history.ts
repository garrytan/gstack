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
import { classifyFindingState, findingBlocks, hasInvalidSeverity, isCriticalFinding, isGateFinding, isProtectedBlocker } from './review-finding-state';
import { isAuthoritativeForChannel, isLabOriginatedRecord, isLabSession, stampToolProvenance } from './lab-provenance';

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
function entries(body: string, env: NodeJS.ProcessEnv = process.env): ReceiptRun[] {
  const current = extractReceipt(body).receipt;
  return [...receiptRuns(body), ...(current && typeof current.head === 'string' ? [receiptRun(current)] : [])].filter(r => isAuthoritativeForChannel(r, env));
}

function reviewedEntries(body: string, env: NodeJS.ProcessEnv = process.env): { all: ReceiptRun[]; reviewed: Map<string, ReceiptRun>; rechecks: number } {
  const all = entries(body, env).filter(e => !e.mark || isStopWithLoop(e) || isPriorWithLoop(e));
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
      const chan = isLabOriginatedRecord(e) ? 'lab' : 'stable';
      const key = `prior:${chan}:${rid ?? PRIOR_HISTORY_RUN}`;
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
  presentRuns: Set<string>;
  priorMarkRounds: number;
  priorMarkFull: number;
  priorMarkCoveredRuns: string[];
}

function retirePriorAgainst(
  prior: ReceiptRun,
  nonPriors: readonly ReceiptRun[],
): { rounds: number; full: number; coveredRuns: string[]; retired: number } {
  const baseR = roundsOf(prior.review_loop);
  const baseF = fullOf(prior.review_loop);
  const covRuns = Array.isArray(prior.covered_runs) ? prior.covered_runs.filter((c): c is string => typeof c === 'string' && c.length > 0).map(runId) : [];
  if (!covRuns.length) return { rounds: baseR, full: baseF, coveredRuns: [], retired: 0 };

  const byRun = new Map<string, { r: number; f: number }>();
  for (const e of nonPriors) {
    const r = roundsOf(e.review_loop), f = fullOf(e.review_loop);
    if (r <= 0 || typeof e.run !== 'string' || !e.run) continue;
    const k = runId(e.run);
    const cur = byRun.get(k) ?? { r: 0, f: 0 };
    cur.r += r; cur.f += f; byRun.set(k, cur);
  }

  let retiredR = 0, retiredF = 0;
  const remainingRuns: string[] = [];
  for (const cid of covRuns) {
    const avail = byRun.get(cid);
    if (avail && avail.r > 0) {
      avail.r--; retiredR++;
      if (avail.f > 0) { avail.f--; retiredF++; }
    } else remainingRuns.push(cid);
  }
  const rounds = Math.max(0, baseR - retiredR);
  const full = Math.min(rounds, Math.max(0, baseF - retiredF));
  return { rounds, full, coveredRuns: remainingRuns, retired: retiredR };
}

export function otherPrPriorRounds(body: string, excludeRun?: string, env: NodeJS.ProcessEnv = process.env): PrPriorTotals {
  const out: PrPriorTotals = { rounds: 0, full: 0, byHead: new Map(), presentRuns: new Set(), priorMarkRounds: 0, priorMarkFull: 0, priorMarkCoveredRuns: [] };
  if (!body) return out;
  const { reviewed } = reviewedEntries(body, env);
  const nonPriors: ReceiptRun[] = [];
  const priors: ReceiptRun[] = [];
  for (const e of reviewed.values()) {
    if (isPriorWithLoop(e)) priors.push(e);
    else if (!(excludeRun && sameRun(e.run, excludeRun))) nonPriors.push(e);
  }
  for (const e of nonPriors) {
    const r = roundsOf(e.review_loop);
    const f = fullOf(e.review_loop);
    if (r <= 0) continue;
    out.rounds += r;
    out.full += f;
    if (typeof e.run === 'string' && e.run) out.presentRuns.add(runId(e.run));
    if (typeof e.head === 'string' && e.head) {
      const h = e.head.toLowerCase();
      out.byHead.set(h, (out.byHead.get(h) ?? 0) + r);
    }
  }
  for (const e of priors) {
    const eff = retirePriorAgainst(e, nonPriors);
    if (eff.rounds <= 0) continue;
    out.rounds += eff.rounds;
    out.full += eff.full;
    out.priorMarkRounds += eff.rounds;
    out.priorMarkFull += eff.full;
    out.priorMarkCoveredRuns.push(...eff.coveredRuns);
  }
  return out;
}

export const priorMarker = (o: { head: string; rounds: number; full?: number; run?: string; coveredRuns?: readonly string[]; env?: NodeJS.ProcessEnv }): ReceiptRun => {
  const rounds = Math.max(0, Math.floor(o.rounds));
  const full = Math.min(rounds, Math.max(0, Math.floor(o.full ?? rounds)));
  const scoped = Math.max(0, rounds - full);
  const coveredRuns = (o.coveredRuns ?? []).map(runId).filter(Boolean);
  return {
    head: o.head,
    run: o.run ?? PRIOR_HISTORY_RUN,
    mark: 'prior',
    review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds, ...(scoped ? { scoped } : {}) },
    ...(coveredRuns.length ? { covered_runs: coveredRuns } : {}),
    ...stampToolProvenance(o.env ?? process.env),
  };
};

export function removePriorEntry(body: string, run: string = PRIOR_HISTORY_RUN, env: NodeJS.ProcessEnv = process.env): string {
  if (!RUNS_RE.test(body)) return body;
  const existing = receiptRuns(body);
  const callerLab = isLabSession(env);
  const runs = existing.filter(r => !(r.mark === 'prior' && sameRun(r.run ?? PRIOR_HISTORY_RUN, run) && isLabOriginatedRecord(r) === callerLab));
  if (runs.length === existing.length) return body;
  if (!runs.length) return body.replace(RUNS_RE, '');
  const kept = keptRuns(runs);
  const block = '```' + RUNS_FENCE + '\n' + kept.map(r => JSON.stringify(r)).join('\n') + '\n```\n';
  return body.replace(RUNS_RE, () => block);
}

export function retirePriorMarkInBody(
  body: string,
  landing: { run?: string; head: string; rounds: number; full?: number },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!body || landing.rounds <= 0) return body;
  const callerLab = isLabSession(env);
  const prior = receiptRuns(body).find(r => isPriorWithLoop(r) && isLabOriginatedRecord(r) === callerLab);
  if (!prior) return body;
  const { reviewed } = reviewedEntries(body, env);
  const nonPriors = [...reviewed.values()].filter(e => !isPriorWithLoop(e) && !(landing.run && sameRun(e.run, landing.run)));
  const full = Math.min(landing.rounds, Math.max(0, landing.full ?? landing.rounds));
  const scoped = Math.max(0, landing.rounds - full);
  const synthetic: ReceiptRun = {
    head: landing.head,
    ...(landing.run ? { run: landing.run } : {}),
    review_loop: { passes: 0, blocking_found: 0, deferred: 0, rounds: landing.rounds, ...(scoped ? { scoped } : {}) },
  };
  const eff = retirePriorAgainst(prior, [...nonPriors, synthetic]);
  if (eff.retired === 0) return body;
  if (eff.rounds <= 0) return removePriorEntry(body, prior.run ?? PRIOR_HISTORY_RUN, env);
  const nextCoveredRuns = landing.run ? eff.coveredRuns.filter(c => !sameRun(c, landing.run)) : eff.coveredRuns;
  return placeRunEntry(body, priorMarker({
    head: prior.head,
    run: prior.run,
    rounds: eff.rounds,
    full: eff.full,
    coveredRuns: nextCoveredRuns,
    env,
  }));
}

/**
 * Sums review rounds across receipts, started stubs, stop records, and unreceipted prior-history
 * markers that carry review_loop counts. Within a run, an active started stub is superseded when
 * that run writes its stop record or voided stub (even across heads after a fix commit), and
 * placeReceipt strips a completing run's stub on write. Receipts and stop records key by
 * (run, head), so an existing receipt never erases a newer stub at a different head and a run id
 * reused at a different head never hides earlier rounds.
 */
export function prReviewHistory(body: string, env: NodeJS.ProcessEnv = process.env): PrReviewHistory {
  const { all, reviewed, rechecks } = reviewedEntries(body, env);
  const nonPriors = [...reviewed.values()].filter(e => !isPriorWithLoop(e));
  const activeAll = all.filter(e => !(isPriorWithLoop(e) && retirePriorAgainst(e, nonPriors).rounds <= 0));
  const h: PrReviewHistory = { runs: 0, rounds: 0, full: 0, scoped: 0, fix_checks: 0, rechecks, stubs: 0, heads: new Set(activeAll.map(e => e.head)).size, first_full: null, last_full: null, source: 'pr-body' };
  for (const e of reviewed.values()) {
    if (isPriorWithLoop(e)) {
      const eff = retirePriorAgainst(e, nonPriors);
      if (eff.rounds <= 0) continue;
      const scoped = Math.max(0, eff.rounds - eff.full);
      h.rounds += eff.rounds; h.scoped += scoped; h.full += eff.full; h.runs++;
      if (eff.full > 0) { h.first_full ??= e.head; h.last_full = e.head; }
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
 * External PR-body review rounds prior to the current active run's already-counted in-run passes,
 * plus the subset of PR-body rounds that are disjoint from `opts.localRecords` (unmatched by run id
 * or by head for run-less local records). Reads only PR-body entries and excludes only the active
 * open run's own non-prior in-flight `status: 'started'` full rounds up to `passedInRun` (never
 * receipts, stops, prior markers, other runs, scoped stub rounds, or excess stub rounds).
 */
export function prExternalPriorRounds(
  body: string,
  opts: {
    activeRun?: string;
    passedInRun?: number;
    localRecords?: readonly { run?: string; head: string; round_kind?: 'full' | 'scoped'; read_only?: boolean }[];
    isAncestor?: (ancestor: string, descendant: string) => boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): { rounds: number; full: number; unmatchedRounds: number; unmatchedFull: number; matchedReadOnlyRounds?: number; matchedReadOnlyFull?: number; selfStubDeducted?: boolean } {
  const env = opts.env ?? process.env;
  const raw = prReviewHistory(body, env);
  if (raw.rounds <= 0 && raw.full <= 0) {
    return { rounds: 0, full: 0, unmatchedRounds: 0, unmatchedFull: 0 };
  }
  const passedInRun = Number.isFinite(opts.passedInRun) ? Math.max(0, Math.floor(opts.passedInRun!)) : 0;
  const { reviewed } = reviewedEntries(body, env);
  const nonPriors = [...reviewed.values()].filter(e => !isPriorWithLoop(e));
  const localRecords = opts.localRecords ?? [];
  const pool = localRecords.map(rec => ({
    run: typeof rec.run === 'string' && rec.run ? runId(rec.run) : null,
    head: typeof rec.head === 'string' && rec.head ? rec.head.toLowerCase() : '',
    isFull: rec.round_kind !== 'scoped',
    readOnly: rec.read_only === true,
    used: false,
  }));
  const isAnc = (ancestor: string, descendant: string): boolean => {
    if (!ancestor || !descendant) return false;
    if (ancestor === descendant) return true;
    return opts.isAncestor ? opts.isAncestor(ancestor, descendant) : false;
  };
  // Avoid double-counting a sole in-flight started PR stub (rounds=1, full=1, no receipts/stops/priors/abandon)
  // that represents the sole local Pass 1 on the same head or a post-fix descendant even when a mismatched
  // budget run ID was passed to gstack-ship-receipt stub.
  const hasActivePrior = [...reviewed.values()].some(e => isPriorWithLoop(e) && retirePriorAgainst(e, nonPriors).rounds > 0);
  const soleStartedStub = !hasActivePrior
    && nonPriors.length === 1
    && !nonPriors[0]!.mark
    && nonPriors[0]!.status === 'started'
    && roundsOf(nonPriors[0]!.review_loop) === 1
    && fullOf(nonPriors[0]!.review_loop) === 1
    ? nonPriors[0]!
    : null;
  const soleStubHead = typeof soleStartedStub?.head === 'string' ? soleStartedStub.head.toLowerCase() : '';
  const soleStubAbandoned = soleStartedStub
    ? receiptRuns(body).some(r => isAuthoritativeForChannel(r, env) && r.mark === 'abandoned' && sameRun(r.run, soleStartedStub.run))
    : false;
  const isSoleSelfStubMatch = Boolean(
    soleStartedStub
    && !soleStubAbandoned
    && soleStubHead
    && pool.length === 1
    && !pool[0]!.readOnly
    && pool[0]!.isFull
    && (!opts.activeRun || pool[0]!.run === null || pool[0]!.run === runId(opts.activeRun))
    && Boolean(pool[0]!.head)
    && (pool[0]!.head === soleStubHead || isAnc(pool[0]!.head, soleStubHead)),
  );
  let stubF = 0;
  if (opts.activeRun && passedInRun > 0) {
    for (const e of nonPriors) {
      if (!e.mark && e.status === 'started' && (sameRun(e.run, opts.activeRun) || (isSoleSelfStubMatch && e === soleStartedStub))) {
        stubF += fullOf(e.review_loop);
      }
    }
  }
  const stubDeduct = opts.activeRun && passedInRun > 0 ? Math.min(stubF, passedInRun) : 0;
  const rounds = Math.max(0, raw.rounds - stubDeduct);
  const full = Math.max(0, raw.full - stubDeduct);

  if (!localRecords.length) {
    return { rounds, full, unmatchedRounds: rounds, unmatchedFull: full };
  }
  if (isSoleSelfStubMatch) {
    return { rounds, full, unmatchedRounds: 0, unmatchedFull: 0, selfStubDeducted: true };
  }
  const takeMatching = (pred: (item: (typeof pool)[number]) => boolean, r: number, f: number): { r: number; f: number; takenR: number; takenFull: number } => {
    let remR = r;
    let remF = f;
    let takenR = 0;
    let takenFull = 0;
    for (const item of pool) {
      if (remR <= 0) break;
      if (item.used || !pred(item)) continue;
      if (remF > 0 && !item.isFull) continue;
      item.used = true;
      remR -= 1; takenR += 1;
      if (item.isFull) { takenFull += 1; if (remF > 0) remF -= 1; }
    }
    for (const item of pool) {
      if (remR <= 0) break;
      if (item.used || !pred(item)) continue;
      item.used = true;
      remR -= 1; takenR += 1;
      if (item.isFull) { takenFull += 1; if (remF > 0) remF -= 1; }
    }
    return { r: remR, f: Math.min(remR, remF), takenR, takenFull };
  };

  let remainingStubDeduct = stubDeduct;
  const work: Array<{ eRun: string | null; eHead: string; remR: number; remF: number }> = [];
  for (const e of nonPriors) {
    let remR = roundsOf(e.review_loop);
    let remF = fullOf(e.review_loop);
    if (remR <= 0) continue;
    const eRun = typeof e.run === 'string' && e.run ? runId(e.run) : null;
    const eHead = typeof e.head === 'string' ? e.head.toLowerCase() : '';
    if (!e.mark && e.status === 'started' && opts.activeRun && sameRun(e.run, opts.activeRun) && remainingStubDeduct > 0) {
      const d = Math.min(remF, remainingStubDeduct);
      remainingStubDeduct -= d;
      remR -= d;
      remF -= d;
      const activeKey = runId(opts.activeRun);
      let left = eHead ? takeMatching(x => !x.readOnly && x.run === activeKey && x.head === eHead, d, d) : { r: d, f: d, takenR: 0, takenFull: 0 };
      if (left.r > 0) left = takeMatching(x => !x.readOnly && x.run === activeKey, left.r, left.f);
      if (left.r > 0 && eHead) left = takeMatching(x => !x.readOnly && x.run === null && x.head === eHead, left.r, left.f);
      while (left.r > 0 && eHead) {
        const next = takeMatching(
          x => !x.readOnly && x.run === null && isAnc(x.head, eHead)
            && !pool.some(y => !y.used && !y.readOnly && y.run === null && y.head !== x.head && isAnc(x.head, y.head) && isAnc(y.head, eHead)),
          1, left.f > 0 ? 1 : 0,
        );
        if (next.takenR === 0) break;
        left = { r: left.r - next.takenR, f: Math.max(0, left.f - next.takenFull), takenR: next.takenR, takenFull: next.takenFull };
      }
    }
    if (remR > 0) work.push({ eRun, eHead, remR, remF });
  }
  const nonPriorRem: Array<{ eRun: string | null; eHead: string; remR: number; remF: number }> = [];
  for (const item of work) {
    let { remR, remF } = item;
    const { eRun, eHead } = item;
    if (remR > 0 && eRun) {
      if (eHead) {
        const next = takeMatching(x => !x.readOnly && x.run === eRun && x.head === eHead, remR, remF);
        remR = next.r; remF = next.f;
      }
      if (remR > 0) {
        const next = takeMatching(x => !x.readOnly && x.run === eRun, remR, remF);
        remR = next.r; remF = next.f;
      }
    }
    if (remR > 0 && eHead) {
      const next = takeMatching(x => !x.readOnly && (eRun === null || x.run === null) && x.head === eHead, remR, remF);
      remR = next.r; remF = next.f;
    }
    if (remR > 0) nonPriorRem.push({ eRun, eHead, remR, remF });
  }
  const ancRem = [...nonPriorRem];
  while (ancRem.length > 0) {
    const idx = ancRem.findIndex((a, i) => !ancRem.some((b, j) => j !== i && b.eHead && a.eHead && b.eHead !== a.eHead && isAnc(b.eHead, a.eHead)));
    const item = ancRem.splice(idx >= 0 ? idx : 0, 1)[0]!;
    if (item.remR > 0 && item.eHead) {
      const next = takeMatching(x => !x.readOnly && (item.eRun === null || x.run === null) && isAnc(x.head, item.eHead), item.remR, item.remF);
      item.remR = next.r; item.remF = next.f;
    }
  }
  let matchedReadOnlyRounds = 0;
  let matchedReadOnlyFull = 0;
  let unmatchedRounds = 0;
  let unmatchedFull = 0;
  for (const item of nonPriorRem) {
    if (item.remF > 0 && item.eRun && item.eHead) {
      const next = takeMatching(x => x.readOnly && x.isFull && x.run === item.eRun && x.head === item.eHead, item.remF, item.remF);
      item.remR -= next.takenFull;
      item.remF -= next.takenFull;
      matchedReadOnlyRounds += next.takenFull;
      matchedReadOnlyFull += next.takenFull;
    }
    unmatchedRounds += item.remR;
    unmatchedFull += Math.min(item.remR, item.remF);
  }
  for (const e of reviewed.values()) {
    if (!isPriorWithLoop(e)) continue;
    const eff = retirePriorAgainst(e, nonPriors);
    if (eff.rounds <= 0) continue;
    let remR = eff.rounds;
    let remF = eff.full;
    const pHead = typeof e.head === 'string' ? e.head.toLowerCase() : '';
    if (eff.coveredRuns.length > 0) {
      for (const cid of eff.coveredRuns) {
        if (remR <= 0) break;
        const next = takeMatching(x => !x.readOnly && x.run === cid, 1, remF > 0 ? 1 : 0);
        if (next.takenR > 0) { remR -= next.takenR; remF = Math.max(0, remF - next.takenFull); }
      }
    } else if (pHead) {
      const next = takeMatching(x => !x.readOnly && x.head === pHead, remR, remF);
      remR = next.r; remF = next.f;
    }
    unmatchedRounds += remR;
    unmatchedFull += Math.min(remR, remF);
  }
  return {
    rounds,
    full,
    unmatchedRounds: Math.min(rounds, unmatchedRounds),
    unmatchedFull: Math.min(full, unmatchedFull),
    ...(matchedReadOnlyRounds > 0 ? { matchedReadOnlyRounds, matchedReadOnlyFull } : {}),
  };
}

/**
 * Put one entry in the runs block: a stub replaces the same run's earlier stub, a prior marker
 * replaces the matching prior singleton, and any other entry is appended.
 * The receipt, when there is one, is unchanged; a body without one gets the block in its Agent notes section.
 */
export function placeRunEntry(body: string, entry: ReceiptRun): string {
  const entryLab = isLabOriginatedRecord(entry);
  const runs = receiptRuns(body).filter(r =>
    !(entry.status && r.status && sameRun(r.run, entry.run) && isLabOriginatedRecord(r) === entryLab)
    && !(entry.mark === 'prior' && r.mark === 'prior' && sameRun(r.run ?? PRIOR_HISTORY_RUN, entry.run ?? PRIOR_HISTORY_RUN) && isLabOriginatedRecord(r) === entryLab)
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
export const runStub = (o: { head: string; run: string; status: 'started' | 'voided'; loop: NonNullable<ShipReceipt['review_loop']>; env?: NodeJS.ProcessEnv }): ReceiptRun =>
  ({ head: o.head, run: o.run, status: o.status, review_loop: o.loop, ...stampToolProvenance(o.env ?? process.env) });

/**
 * A stop record: the review a /ship run stopped on, written by gstack-ship-receipt stop when the plan prints NEXT: stop.
 * head is the commit that review read, tree its tree, and review_loop preserves the run's review counts when present so
 * stopped runs without a separate stub still count in prReviewHistory. Markers are never trimmed; legacy stop markers
 * without review_loop and non-stop markers (abandoned, legacy grant) stay readable and count nothing.
 */
export const stopMarker = (o: { head: string; tree: string; run: string; at?: string; reason?: string; explicit_human_stop?: true; review_loop?: ShipReceipt['review_loop']; env?: NodeJS.ProcessEnv }): ReceiptRun => ({
  head: o.head,
  run: o.run,
  mark: 'stop',
  tree: o.tree,
  at: o.at ?? new Date().toISOString(),
  ...(o.reason ? { reason: o.reason } : {}),
  ...(o.explicit_human_stop ? { explicit_human_stop: true as const } : {}),
  ...(o.review_loop ? { review_loop: o.review_loop } : {}),
  ...stampToolProvenance(o.env ?? process.env),
});
/** gstack-ship-run abandon's entry (GST-3260): who ended a run that stopped working, and why, at the head it was abandoned on. */
export const abandonMarker = (o: { head: string; run: string; by: string; reason: string; env?: NodeJS.ProcessEnv }): ReceiptRun => ({ head: o.head, run: o.run, mark: 'abandoned', by: o.by, reason: o.reason, ...stampToolProvenance(o.env ?? process.env) });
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
    const chan = isLabOriginatedRecord(r) ? 'lab' : 'stable';
    const key = r.commit_full || r.commit ? `${chan}:${stopRowKey(r)}` : `#${i}`;
    if (deduped.has(key)) deduped.delete(key);
    deduped.set(key, r);
  }
  const loopRows = [...deduped.values()];
  const passes = loopRows.filter(r => r.skill === 'review');
  const scoped = passes.filter(r => r.scope === 'scoped').length;
  const fixChecks = loopRows.filter(r => r.skill === 'review-fix-check').length;
  const seen = new Map<string, { classified: boolean; blocks: boolean; protected: boolean; gate: boolean; tagGate: boolean; critical: boolean }>();
  const deferred = new Set<string>(), noted = new Set<string>(), fixed = new Set<string>();
  let scope: string | undefined;
  for (const row of loopRows) {
    if (typeof row.review_scope === 'string' && REVIEW_SCOPES.has(row.review_scope)) scope = row.review_scope;
    for (const f of Array.isArray(row.findings) ? row.findings : []) {
      if (!f || typeof f !== 'object') continue;
      const id = stopFindingId(f);
      const prior = seen.get(id);
      const classified = typeof f.blocking === 'boolean';
      const cs = classifyFindingState(f, { mode: 'disposition' });
      const hasTagGate = cs.hasGate || Boolean(prior?.tagGate);
      const isGate = hasTagGate || Boolean(prior?.gate) || isGateFinding(f);
      const isProt = Boolean(prior?.protected) || isGate || isProtectedBlocker(f);
      const act = typeof f.action === 'string' ? f.action.trim().toLowerCase() : '';
      const st = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
      const disp = typeof f.disposition === 'string' ? f.disposition.trim().toLowerCase() : '';
      const gateClosed = hasTagGate && cs.hasGate && cs.isClosed;
      const protClosed = hasTagGate ? gateClosed : (f.blocking !== false && !cs.isOpen && (act === 'fixed' || act === 'auto-fixed'));
      const isExplicitOpen = act === 'open' || (!act && (st === 'open' || disp === 'open'));
      const protDowngrade = (Boolean(prior?.protected || prior?.gate) && !protClosed && ((!isExplicitOpen && act !== 'deferred') || f.blocking === false || !findingBlocks(f)))
        || (isProt && !protClosed && f.blocking === false && (act === 'fixed' || act === 'auto-fixed'));
      const blocksNow = findingBlocks(f) || protDowngrade;
      const isCrit = isCriticalFinding(f);
      const isNotedRepeat = act === 'noted' && (!st || st === 'noted') && (!disp || disp === 'noted');
      const nonEscRepeat = !classified && Boolean(prior?.classified && !prior.blocks) && !isProt && !hasInvalidSeverity(f) && isNotedRepeat && (!isCrit || Boolean(prior?.critical));
      const blocks = classified
        ? (blocksNow || (Boolean(prior?.protected || prior?.gate) && !!prior?.blocks))
        : (nonEscRepeat ? false : (!!prior?.blocks || blocksNow));
      seen.set(id, { classified: classified || !!prior?.classified, blocks, protected: isProt, gate: isGate, tagGate: hasTagGate, critical: (classified && !blocks && isCrit) || Boolean(prior?.critical && !blocks) });
      if (protDowngrade || isExplicitOpen || cs.isReopened || cs.isReg || (isGate && cs.isOpen)) { deferred.delete(id); noted.delete(id); fixed.delete(id); }
      if (f.action === 'deferred' && !protDowngrade && !(isGate && cs.isOpen)) deferred.add(id);
      if (f.action === 'noted' && !protDowngrade && !blocks) noted.add(id);
      if ((f.action === 'fixed' || f.action === 'auto-fixed') && !protDowngrade && !cs.isOpen) fixed.add(id);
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
