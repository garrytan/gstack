import { readFileSync, statSync } from 'node:fs';
import { digest, requireData, sha, type Check, type Pull, type Target } from './provider';

const categories = ['review', 'test', 'reservation', 'idle'] as const;
type Category = typeof categories[number];
type Span = [number, number];
export interface Evidence {
  pr: number; id: string; repo: string; base: string; sha: string; at: string;
  kind: Category | 'handoff' | 'discard' | 'revert' | 'depends';
  owner?: string; end?: string; predecessor?: number;
  available?: boolean; eligible?: boolean; active?: boolean;
  run?: string; attempt?: number; invalidated?: boolean; minutes?: number; billedUSD?: number;
  revertPR?: number;
}
const instant = (s?: string) => s && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(s) ? Date.parse(s) : NaN;
export function bounds(since: string, until: string | undefined, now: number): Span {
  const parse = (s: string) => {
    const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s);
    if (!m) return instant(s);
    const [y, mo, d] = [+m[1], +m[2], +m[3]];
    const ts = Date.UTC(y, mo - 1, d);
    const dt = new Date(ts);
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? ts : NaN;
  };
  const start = parse(since), end = until ? parse(until) : now;
  requireData(start < end && end <= now, 'Use --since and an optional later --until, no later than now.');
  return [start, end];
}
const positive = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
export function evidence(file: string | undefined, target: Target) {
  if (file === undefined) return [];
  requireData(file.length > 0, 'Use a regular event file up to 8 MiB.');
  const info = statSync(file);
  requireData(info.isFile() && info.size <= 8_388_608, 'Use a regular event file up to 8 MiB.');
  const input: Evidence[] = JSON.parse(readFileSync(file, 'utf8'));
  requireData(Array.isArray(input) && input.length <= 50000);
  const unique = new Map<string, Evidence>();
  for (const e of input) {
    requireData(e?.repo === target.repo && e.base === target.base && positive(e.pr) && sha(e.sha) &&
      typeof e.id === 'string' && /^[\w:.-]{1,128}$/.test(e.id) && Number.isFinite(instant(e.at)) &&
      (e.owner === undefined || (typeof e.owner === 'string' && /^[\w-]{1,64}$/.test(e.owner))) && [...categories, 'handoff', 'depends', 'discard', 'revert'].includes(e.kind),
    'Check event target, ID, kind, PR, SHA and timestamp.');
    if (categories.includes(e.kind as Category)) requireData(instant(e.end) > instant(e.at));
    if (e.kind === 'depends') requireData(positive(e.predecessor));
    if (e.kind === 'revert') requireData(positive(e.revertPR) && e.revertPR !== e.pr);
    if (e.kind === 'discard') requireData(typeof e.run === 'string' && e.run.length && positive(e.attempt) &&
      [e.minutes, e.billedUSD].every(n => n === undefined || (Number.isFinite(n) && n >= 0)));
    const key = `${e.pr}:${e.id}`;
    requireData(!unique.has(key) || digest(unique.get(key)) === digest(e), 'Conflicting event IDs.');
    unique.set(key, e);
  }
  return [...unique.values()];
}
const CLOCK_SKEW_MS = 60_000;
export function handoff(p: Pull, source: string | undefined, events: Evidence[], now: number) {
  if (!source) return null;
  const isLabel = source.startsWith('label:');
  const times = isLabel ? p.timelineItems?.filter(e =>
    e.__typename === 'LabeledEvent' && e.label?.name === source.slice(6)).map(e => instant(e.createdAt)) :
    events.filter(e => e.pr === p.number && e.kind === 'handoff').map(e => instant(e.at));
  const upper = isLabel || source.startsWith('notes') ? now + CLOCK_SKEW_MS : now;
  requireData(times?.every(t => Number.isFinite(t) && t >= instant(p.createdAt) && t <= upper), 'Invalid handoff time.');
  return times.length ? Math.min(...times) : null;
}
function stats(samples: number[]) {
  const s = samples.sort((a, b) => a - b), n = s.length;
  return { n, median: n ? (s[Math.floor((n - 1) / 2)] + s[Math.floor(n / 2)]) / 2 : null,
    p90: n ? s[Math.ceil(n * .9) - 1] : null };
}
function unionMs(spans: Span[]) {
  let right = -Infinity, total = 0;
  for (const [a, b] of [...spans].sort(([a], [b]) => a - b)) {
    total += Math.max(0, b - Math.max(a, right));
    right = Math.max(right, b);
  }
  return total;
}
type Delay = Pick<Evidence, 'kind' | 'at' | 'end' | 'available' | 'eligible' | 'active'>;
function measuredDelays(p: Pull, checks: Check[]) {
  const requests = new Map<string, string>(), result: Delay[] = [];
  for (const e of p.timelineItems) {
    const user = e.requestedReviewer?.login;
    if (user && e.__typename === 'ReviewRequestedEvent') requests.set(user, e.createdAt);
    if (user && e.__typename === 'ReviewRequestRemovedEvent') requests.delete(user);
    if (e.__typename === 'PullRequestReview' && e.author?.login && e.submittedAt) {
      const at = requests.get(e.author.login);
      if (at && instant(at) < instant(e.submittedAt)) result.push({ kind: 'review', at, end: e.submittedAt });
      requests.delete(e.author.login);
    }
  }
  for (const c of checks) if (c.startedAt && instant(c.completedAt) > instant(c.startedAt))
    result.push({ kind: 'test', at: c.startedAt, end: c.completedAt });
  return result;
}
function delays(events: Delay[], periods: Span[]) {
  const all: Span[] = [];
  const ms = categories.map(kind => {
    const spans: Span[] = [];
    for (const e of events) {
      if (e.kind !== kind || (kind === 'idle' && !(e.available === true && e.eligible === true && e.active === false))) continue;
      for (const [start, end] of periods) {
        const a = Math.max(instant(e.at), start), b = Math.min(instant(e.end), end);
        if (b > a) spans.push([a, b]);
      }
    }
    all.push(...spans);
    return spans.length ? unionMs(spans) : null;
  });
  return {
    values: ms.map(v => v === null ? null : v / 60000),
    overlap: unionMs(all) < ms.reduce<number>((a, b) => a + (b ?? 0), 0),
  };
}
export function retro(pulls: Pull[], range: Span, source: string | undefined, events: Evidence[],
  now: number, verified: (p: Pull) => boolean, checks: (p: Pull) => Check[] = () => []) {
  const [start, end] = range;
  const flow = { opening: 0, arrivals: 0, reopens: 0, landed: 0, withdrawals: 0, survivors: 0 };
  const missingStarts: number[] = [], missingEnds: number[] = [], waits: number[] = [];
  const survivors: { pr: number; url: string; minutes: number }[] = [];
  const sums = categories.map(() => ({ minutes: null as number | null, n: 0 }));
  const attempts = new Map<string, Evidence>(), reverted = new Set<number>();
  let overlap = false, measured = 0;
  for (const p of pulls) {
    if (instant(p.createdAt) >= end) continue;
    const merged = p.mergedAt ? instant(p.mergedAt) : Infinity;
    if (merged < start) continue;
    const transitions = p.timelineItems.filter(e => ['ClosedEvent', 'ReopenedEvent'].includes(e.__typename))
      .map(e => ({ at: instant(e.createdAt), open: e.__typename === 'ReopenedEvent' }))
      .sort((a, b) => a.at - b.at);
    if (p.state === 'CLOSED' && !p.mergedAt && transitions.length) {
      let stateOpen = true, ok = true;
      for (const t of transitions) {
        if (!Number.isFinite(t.at) || stateOpen === t.open || t.at < instant(p.createdAt)) ok = false;
        stateOpen = t.open;
      }
      if (ok && !stateOpen && transitions.at(-1)!.at < start) continue;
    }
    const local = events.filter(e => e.pr === p.number);
    const first = handoff(p, source, local, now);
    if (first === null) { missingStarts.push(p.number); continue; }
    if (first >= end) continue;
    if (!(first <= merged) || (merged < end && !verified(p))) { missingEnds.push(p.number); continue; }
    let open = true, valid = true;
    for (const t of transitions) {
      if (t.at >= merged) continue;
      if (!Number.isFinite(t.at) || open === t.open || t.at < instant(p.createdAt)) valid = false;
      open = t.open;
      if (!open && t.at < first && !transitions.some(x => x.open && x.at >= t.at && x.at <= first)) valid = false;
    }
    if (!valid || open !== (p.state !== 'CLOSED') || (p.state === 'MERGED') !== !!p.mergedAt) {
      missingEnds.push(p.number); continue;
    }
    const periods: Span[] = [];
    let since: number | null = first;
    if (first >= start) flow.arrivals++;
    for (const t of transitions) {
      if (t.at < first || t.at >= Math.min(merged, end)) continue;
      if (t.open) { if (since !== null) continue; if (t.at >= start) flow.reopens++; since = t.at; }
      else {
        if (t.at >= start) flow.withdrawals++;
        if (since !== null) periods.push([since, t.at]);
        since = null;
      }
    }
    if (since !== null) periods.push([since, Math.min(merged, end)]);
    if (periods.some(([a, b]) => a < start && b >= start)) flow.opening++;
    if (merged < start || !periods.some(([, b]) => b >= start)) continue;
    measured++;
    if (merged < end) {
      flow.landed++;
      waits.push((merged - first) / 60000);
    } else if (since !== null) {
      flow.survivors++;
      survivors.push({ pr: p.number, url: p.url, minutes: (end - first) / 60000 });
    }
    const spans = delays([...local, ...measuredDelays(p, checks(p))], periods.map(([a, b]) => [Math.max(start, a), b]));
    overlap ||= spans.overlap;
    spans.values.forEach((value, i) => {
      if (value !== null) { sums[i].minutes = (sums[i].minutes ?? 0) + value; sums[i].n++; }
    });
    for (const e of local) {
      const at = instant(e.at);
      if (at >= end || at < Math.max(start, first)) continue;
      if (e.kind === 'discard' && e.invalidated === true && at <= merged) {
        const key = `${e.run}:${e.attempt}`, old = attempts.get(key);
        requireData(!old || (old.minutes === e.minutes && old.billedUSD === e.billedUSD && old.sha === e.sha));
        attempts.set(key, e);
      }
      if (e.kind === 'revert' && e.revertPR !== p.number && at >= merged && e.sha === p.mergeCommit?.oid) {
        const undo = pulls.find(x => x.number === e.revertPR);
        if (undo && undo.mergedAt && instant(undo.mergedAt) >= merged && instant(undo.mergedAt) < end && verified(undo)) reverted.add(p.number);
      }
    }
  }
  const cost = (k: 'minutes' | 'billedUSD') => {
    const known = [...attempts.values()].flatMap(e => e[k] === undefined ? [] : [e[k]]);
    return { subtotal: known.length ? known.reduce((a, b) => a + b, 0) : null, n: known.length };
  };
  const total = measured + missingStarts.length + missingEnds.length;
  const knownStarts = measured + missingEnds.length;
  const usablePct = total > 0 ? Math.round((measured / total) * 1000) / 10 : null;
  const timingCoverage = {
    total,
    knownStarts,
    measured,
    missingStarts: missingStarts.length,
    missingEnds: missingEnds.length,
    startCoverage: `${knownStarts}/${total}`,
    usableCoverage: `${measured}/${total}`,
    usablePct,
  };
  return { source: source ?? 'unknown', since: new Date(start).toISOString(), until: new Date(end).toISOString(),
    flow, reconciled: !missingEnds.length && flow.opening + flow.arrivals + flow.reopens - flow.landed - flow.withdrawals === flow.survivors,
    landedMinutes: stats(waits), openMinutes: stats(survivors.map(s => s.minutes)),
    survivors: survivors.sort((a, b) => b.minutes - a.minutes), missingStarts, missingEnds, timingCoverage,
    observedDelay: Object.fromEntries(categories.map((name, i) => [name, sums[i]])), nonAdditive: overlap, measured,
    discarded: { attempts: attempts.size || null, runnerMinutes: cost('minutes'), billedUSD: cost('billedUSD') },
    verifiedReverts: reverted.size || null };
}
