/**
 * Funnel, feature use, returns, errors and sample size from a product's own list of events
 * (/product-funnel, bin/gstack-funnel). Reads local files only: no network, no writes, no model calls.
 * "at" is a Unix time or ISO time, UTC unless it says otherwise. "person" is whoever the event is about: an invitation belongs to the person invited.
 */
import { readFileSync } from 'node:fs';

export interface RawEvent { id?: string | number; at?: number | string; person?: string | number; session?: string; name?: string; screen?: string; button?: string; version?: string; client?: string; test?: boolean | string | number }
export interface FunnelEvent extends RawEvent { at: number; person: string; name: string }
export interface Feature { name: string; seen: string; used: string }
export interface Steps {
  /** The funnel, in order, one event name each. */
  steps: string[];
  windowDays?: number; returnDays?: number; returnFrom?: string;
  /** Steps somebody else does for the person, such as sending the invitation. */
  madeByOthers?: string[];
  /** Further events that do not count as using the product. */
  notUse?: string[];
  side?: string[]; value?: string[]; features?: Feature[]; exclude?: string[];
}
export interface Options { now?: number; from?: number; to?: number; start?: string; by?: 'version' | 'client'; names?: boolean }
interface Member { person: string; first: FunnelEvent; times: number[]; over: boolean; further: boolean; early: boolean }
interface Row { step: string; soFar: number; unrecorded?: boolean; after?: string; done?: number; due?: number; rate?: number | null; range?: [number, number] | null; medianHours?: number | null; skipped?: string[]; early?: string[]; stopped?: string[]; open?: string[] }

const HOUR = 3600e3, DAY = 24 * HOUR;
const notUseOf = (cfg: Pick<Steps, 'madeByOthers' | 'notUse'> = {}) => new Set(['error', 'dead_tap', 'seen', ...(cfg.madeByOthers ?? []), ...(cfg.notUse ?? [])]);
// Event text comes from a product's users. Keep it on one line, so it can't pass for a line of the report.
const plain = (x: unknown) => String(x).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').slice(0, 120);
// Unix time in s, ms, µs or ns, told apart by size. Text without a zone is UTC, so the numbers are the same on every machine.
const time = (v: unknown): number => {
  const t = typeof v === 'string' ? v.trim() : v;
  if (typeof t === 'number') return !(t > 0) ? NaN : t < 1e11 ? t * 1e3 : t < 1e14 ? t : t < 1e17 ? t / 1e3 : t / 1e6;
  if (typeof t !== 'string') return NaN;
  if (/^\d{10,}(\.\d+)?$/.test(t)) return time(Number(t));
  const m = /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d:\d\d(?::\d\d(?:\.\d+)?)?) ?(Z|UTC|[+-]\d\d(?::?\d\d)?)?)?$/i.exec(t);
  return m ? Date.parse(m[2] ? m[1] + 'T' + m[2] + (/^[+-]/.test(m[3] ?? '') ? m[3].slice(0, 3) + ':' + (m[3].slice(3).replace(':', '') || '00') : 'Z') : m[1]) : NaN;
};
const word = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : '';
const isTest = (v: unknown) => /^(true|1)$/i.test(word(v) || String(v === true));
const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const people = (list: FunnelEvent[]) => new Set(list.map(e => e.person)).size;

// Test accounts and anyone in "exclude" go to "internal": out of every number, but their bugs still count as bugs.
export function clean(raw: readonly (RawEvent | null)[], { exclude = [], now = Infinity }: { exclude?: string[]; now?: number } = {}) {
  const seen = new Set<string>(), dropped = { internal: 0, broken: 0, twice: 0, later: 0 }, events: FunnelEvent[] = [], internal: FunnelEvent[] = [];
  const out = new Set([...exclude, ...raw.flatMap(e => e && isTest(e.test) ? [word(e.person)] : [])]);
  for (const e of raw) {
    const at = e ? time(e.at) : NaN, person = word(e?.person), name = word(e?.name);
    if (!e || !Number.isFinite(at) || !name || !person) { dropped.broken++; continue; }
    if (at > now) { dropped.later++; continue; }
    const key = JSON.stringify(word(e.id) ? [person, word(e.id)] : [person, at, e.session, name, e.screen, e.button]);
    if (seen.has(key)) { dropped.twice++; continue; }
    seen.add(key);
    const kept: FunnelEvent = { ...e, at, person, name };
    if (out.has(person)) { dropped.internal++; internal.push(kept); } else events.push(kept);
  }
  const order = (a: FunnelEvent, b: FunnelEvent) => a.at - b.at;
  return { events: events.sort(order), internal: internal.sort(order), dropped };
}

// 95% Wilson interval: honest about how little a small group proves.
export function range(k: number, n: number): [number, number] | null {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + z * z / n, mid = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

// Each person counts once per step, only after the step before it. The group is whoever did step one between from and to.
// Rates and medians use only people whose whole window is over, quick or slow alike. Everyone newer is a count so far.
// A step nobody ever recorded is passed over: the next one is measured from the step before the gap.
export function funnel(events: FunnelEvent[], steps: string[], { windowDays = 14, now = Date.now(), from = -Infinity, to = Infinity, known }: { windowDays?: number; now?: number; from?: number; to?: number; known?: Set<string> } = {}): { rows: Row[]; people: Member[] } {
  // known: every step name recorded by anyone, test accounts and other versions included. Only a name outside it is a tracking gap.
  const by = new Map<string, FunnelEvent[]>(), names = known ?? new Set(events.map(e => e.name)), live = steps.filter(s => names.has(s)), group: Member[] = [];
  for (const e of events) { if (!by.has(e.person)) by.set(e.person, []); by.get(e.person)!.push(e); }
  for (const [person, list] of by) {
    const first = list.find(e => e.name === live[0]);
    if (!first || first.at < from || first.at >= to) continue;
    const end = first.at + windowDays * DAY, times = [first.at];
    for (const s of live.slice(1)) { const hit = list.find(e => e.name === s && e.at >= times.at(-1)! && e.at <= end); if (!hit) break; times.push(hit.at); }
    const next = live[times.length], rest = live.slice(times.length + 1);
    group.push({ person, first, times, early: list.some(e => e.name === next && e.at < times.at(-1)!), over: now >= end, further: list.some(e => rest.includes(e.name) && e.at >= times.at(-1)! && e.at <= end) });
  }
  const rows = steps.map((step, n): Row => {
    const i = live.indexOf(step), got = group.filter(p => p.times.length > i);
    if (i < 0) return { step, soFar: 0, unrecorded: true };
    if (!i) return { step, soFar: got.length };
    const before = group.filter(p => p.times.length >= i), due = before.filter(p => p.over), k = due.filter(p => p.times.length > i).length, stuck = before.filter(p => p.times.length === i);
    return { step, soFar: got.length, after: live[i - 1] === steps[n - 1] ? undefined : live[i - 1], done: k, due: due.length, rate: due.length ? k / due.length : null, range: range(k, due.length), medianHours: median(got.filter(p => p.over).map(p => (p.times[i] - p.times[i - 1]) / HOUR)),
      skipped: stuck.filter(p => p.further).map(p => p.person), early: stuck.filter(p => p.early && !p.further).map(p => p.person), stopped: stuck.filter(p => p.over && !p.further && !p.early).map(p => p.person), open: stuck.filter(p => !p.over && !p.further && !p.early).map(p => p.person) };
  });
  return { rows, people: group };
}

export function errors(events: FunnelEvent[]) {
  const m = new Map<string, { key: string; times: number; who: Set<string> }>();
  for (const e of events) {
    if (!['error', 'dead_tap'].includes(e.name)) continue;
    const key = [e.name, e.screen ?? '?', e.button ?? '-', e.version ?? '?', e.client ?? '?'].map(plain).join(' / '), r = m.get(key) ?? { key, times: 0, who: new Set<string>() };
    r.times++; r.who.add(e.person); m.set(key, r);
  }
  return [...m.values()].map(r => ({ key: r.key, times: r.times, people: r.who.size })).sort((a, b) => b.people - a.people || b.times - a.times);
}

// Came back: used the app again on days 1 to N after first really using it. Being invited, errors and dead taps aren't use.
export function returned(events: FunnelEvent[], { days = 7, now = Date.now(), start, only, notUse = notUseOf() }: { days?: number; now?: number; start?: string; only?: Set<string>; notUse?: Set<string> } = {}) {
  const first = new Map<string, number>(), back = new Set<string>();
  for (const e of events) {
    if (notUse.has(e.name) || (only && !only.has(e.person))) continue;
    if (!first.has(e.person)) { if (!start || e.name === start) first.set(e.person, e.at); continue; }
    const d = e.at - first.get(e.person)!; if (d >= DAY && d <= days * DAY) back.add(e.person);
  }
  const due = [...first].filter(([, t]) => now - t >= days * DAY).map(([p]) => p);
  return { of: due.length, back: due.filter(p => back.has(p)).length };
}

// features: [{ name, seen: event name, used: event name }]. Someone who used it must have seen it.
export const features = (events: FunnelEvent[], list: Feature[], known = new Set(events.map(e => e.name))) => list.map(f => {
  const has = (n: string) => events.filter(e => e.name === n), used = has(f.used);
  return { name: f.name, used: people(used), seen: known.has(f.seen) ? people([...has(f.seen), ...used]) : null };
});

// Of the people who used the app in the last 7 days, how many got something out of it.
export function week(events: FunnelEvent[], value: string[], now = Date.now(), notUse = notUseOf()) {
  const l = events.filter(e => e.at > now - 7 * DAY && !notUse.has(e.name));
  return { of: people(l), got: people(l.filter(e => value.includes(e.name))) };
}

// People needed in EACH version to notice base becoming base + change: 80% power, 5% significance, two-sided. Never under 20: the sum is wrong for groups that small.
export const sample = (base: number, change: number) => { const to = base + change; return Math.max(20, Math.ceil((1.96 + 0.8416) ** 2 * (base * (1 - base) + to * (1 - to)) / (change * change) - 1e-9)); };

const iso = (t: number) => new Date(t).toISOString().slice(0, 16) + 'Z';
const pct = (x: number) => Math.round(x * 100) + '%';
export function report(raw: readonly (RawEvent | null)[], cfg: Steps, o: Options = {}): string {
  const notUse = notUseOf(cfg), others = new Set(cfg.madeByOthers ?? []);
  const now = o.now ?? Date.now(), { events, internal, dropped } = clean(raw, { exclude: cfg.exclude, now }), at = o.start ? cfg.steps.indexOf(o.start) : 0;
  if (at < 0) throw new Error('--start must be one of: ' + cfg.steps.join(', '));
  const steps = cfg.steps.slice(at), who = (l: string[]) => o.names === false ? l.length + (l.length === 1 ? ' person' : ' people') : l.slice(0, 20).map(plain).join(', ') + (l.length > 20 ? ' and ' + (l.length - 20) + ' more (' + l.length + ' people)' : ''), out: string[] = [];
  out.push('Events used: ' + events.length + '. Left out: ' + dropped.internal + ' internal, ' + dropped.twice + ' duplicate, ' + dropped.broken + ' unreadable, ' + dropped.later + ' after the cut-off.');
  const last = Math.max(0, ...[events.at(-1), internal.at(-1)].map(e => e?.at ?? 0));
  out.push('Cut-off: ' + iso(now) + '.' + (last ? ' Last event: ' + iso(last) + '.' : '') + (o.now === undefined && last && now - last > DAY ? ' If the export was made earlier than the cut-off, pass --now with that time, or people count as lost who only came after it was made.' : ''));
  const fo = { ...o, now, windowDays: cfg.windowDays, known: new Set([...events, ...internal].map(e => e.name)) }, all = funnel(events, steps, fo), live = steps.filter(s => fo.known.has(s));
  // The inviter's version or client says nothing about the person invited, so a split starts at the first step people do themselves.
  const mine = live.findIndex(s => !others.has(s)), skip = !!o.by && mine > 0, own = skip ? steps.slice(steps.indexOf(live[mine])) : steps, head = live[skip ? mine : 0], base = skip ? funnel(events, own, fo) : all;
  const groups: (string | null)[] = o.by ? [...new Set(events.map(e => e[o.by!] ?? '?'))] : [null];
  if (skip) out.push('Split by ' + o.by + ': starts at ' + head + ', because someone else does what comes before it.');
  if (o.by && !base.people.length) out.push('Nobody to split: ' + (head ? head + ' has no one in this period.' : 'none of the steps was EVER RECORDED. Check the tracking.'));
  for (const g of groups) {
    // Someone belongs to the version or client they started on.
    const inG = g === null ? null : new Set(base.people.filter(p => (p.first[o.by!] ?? '?') === g).map(p => p.person));
    const f = inG ? funnel(events.filter(e => inG.has(e.person)), own, fo) : all;
    if (!f.people.length && inG) continue;
    out.push('', 'FUNNEL' + (g === null ? '' : ' ' + o.by + ' ' + plain(g)) + ' (people, within ' + (cfg.windowDays ?? 14) + ' days of ' + (head ?? own[0]) + ')' + (g !== null && f.people.length < 20 ? ' SMALL GROUP (' + f.people.length + '): the percentages prove nothing.' : ''));
    for (const x of f.rows) out.push('- ' + x.step + ': ' + (x.unrecorded ? 'NEVER RECORDED. Check the tracking; this is not a drop-off.' : x.soFar + ' so far' + (x.after ? ', counted from ' + x.after : '') + (x.due ? '; of those whose time is up, ' + x.done + ' of ' + x.due + ' = ' + pct(x.rate!) + ' (likely ' + pct(x.range![0]) + ' to ' + pct(x.range![1]) + ')' : '') + (x.medianHours == null ? '' : '; median ' + x.medianHours.toFixed(1) + ' h') + (x.skipped?.length ? '; got further without this step (skipped it, or it was not recorded): ' + who(x.skipped) : '') + (x.early?.length ? '; did it only before the step above (check the order of the steps and the clocks): ' + who(x.early) : '') + (x.stopped?.length ? '; stopped before this: ' + who(x.stopped) : '') + (x.open?.length ? '; still has time: ' + who(x.open) : '')));
    // Side steps belong to the same people as the funnel above them.
    const who2 = new Set(f.people.map(p => p.person));
    for (const s of cfg.side ?? []) out.push('- on the side, ' + s + ': ' + (fo.known.has(s) ? people(events.filter(e => e.name === s && who2.has(e.person))) + ' so far' : 'never recorded'));
  }
  const rest = live.slice(live.indexOf(head)), began = new Set(events.filter(e => e.name === head).map(e => e.person)), lost = new Set(events.filter(e => rest.includes(e.name) && !began.has(e.person)).map(e => e.person));
  if (lost.size) out.push('', 'NOT IN THE FUNNEL: ' + lost.size + (lost.size === 1 ? ' person' : ' people') + ' did a later step but never ' + head + '. They may have begun before it was recorded, or one person has two ids (before and after signing in, or one per device).');
  const r = returned(events, { days: cfg.returnDays, now, start: cfg.returnFrom, notUse, only: new Set(base.people.map(p => p.person)) }), w = week(events, cfg.value ?? [], now, notUse), tracked = (l: string[]) => l.some(n => fo.known.has(n));
  out.push('', 'CAME BACK 1 to ' + (cfg.returnDays ?? 7) + ' days after ' + (cfg.returnFrom ? 'their first ' + cfg.returnFrom : 'first using it') + ': ' + r.back + ' of ' + r.of + ' whose time is up');
  if (cfg.value?.length) out.push('GOT SOMETHING OUT OF IT, last 7 days: ' + (tracked(cfg.value) ? w.got + ' of ' + w.of + ' people who used it' : 'NEVER RECORDED. Check the tracking.'));
  if (cfg.features?.length) out.push('', 'FEATURES, all dates (used / saw it)', ...features(events, cfg.features, fo.known).map((f, i) => '- ' + f.name + ': ' + (tracked([cfg.features![i].used]) ? f.used : 'use never recorded') + ' / ' + (f.seen ?? 'not recorded')));
  const list = (title: string, l: ReturnType<typeof errors>) => out.push('', title, ...(l.length ? l.slice(0, 20).map(e => '- ' + e.key + ': ' + e.people + (e.people === 1 ? ' person, ' : ' people, ') + e.times + (e.times === 1 ? ' time' : ' times')) : ['- none recorded']));
  list('ERRORS AND DEAD TAPS, all dates (kind / screen / button / version / client)', errors(events)); if (internal.length) list('THE SAME, from internal accounts', errors(internal));
  if (base.people.length < 20) out.push('', 'SMALL GROUP (' + base.people.length + '): read each session. The percentages prove nothing.');
  return out.join('\n');
}

export const session = (raw: readonly (RawEvent | null)[], person: string) => ((c) => [...c.events, ...c.internal])(clean(raw)).filter(e => e.person === person).sort((a, b) => a.at - b.at).map(e => [new Date(e.at).toISOString(), e.session, e.name, e.screen, e.button, e.version, e.client].map(x => plain(x ?? '-')).join('  ')).join('\n');

export const USAGE = [
  'gstack-funnel report --events events.json --steps steps.json [--from D] [--to D] [--now D] [--start step] [--by version|client] [--no-names]',
  'gstack-funnel session --events events.json --person ID',
  'gstack-funnel sample --base 0.4 --change 0.1',
  '',
  'events.json: a list, or { "events": [...] }, of { at, person, session, name, screen, button, version, client, test }.',
  '  Needed: at (Unix or ISO time), person, name. Errors are named "error", taps that did nothing "dead_tap".',
  'steps.json: { steps: [event names in order], windowDays, returnDays, returnFrom, madeByOthers, notUse, side, value, features: [{ name, seen, used }], exclude: [people] }.',
  '  Needed: steps.',
  'D is a date or time such as 2027-01-05 (its first moment) or 2027-01-05T14:30. --to is not included. Times without a zone are UTC.',
  '--now is when the export was made; left out, it is this moment.',
].join('\n');

class UsageError extends Error {}
const FLAGS: Record<string, string[]> = { report: ['events', 'steps', 'from', 'to', 'now', 'start', 'by', 'no-names'], session: ['events', 'person'], sample: ['base', 'change'] };

function parse(argv: string[]) {
  const [cmd = '', ...rest] = argv, allowed = FLAGS[cmd], got = new Map<string, string>();
  if (!allowed) throw new UsageError(cmd ? 'Unknown command: ' + cmd : 'Name a command.');
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i].startsWith('--') ? rest[i].slice(2) : '';
    if (!allowed.includes(key)) throw new UsageError('Unknown option for ' + cmd + ': ' + rest[i]);
    if (key === 'no-names') { got.set(key, 'yes'); continue; }
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError('--' + key + ' needs a value');
    got.set(key, value);
  }
  const need = (k: string) => got.get(k) ?? (() => { throw new UsageError(cmd + ' needs --' + k); })();
  const date = (k: string) => { const v = got.get(k); if (v === undefined) return undefined; const t = time(v); if (!Number.isFinite(t)) throw new UsageError('--' + k + ' needs a date like 2027-01-05'); return t; };
  return { cmd, got, need, date };
}

function json(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new UsageError('Could not read ' + file + ' as JSON: ' + (e as Error).message); }
}
function loadEvents(file: string): RawEvent[] {
  const j = json(file), list = Array.isArray(j) ? j : (j as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) throw new UsageError(file + ' must hold a list of events, or { "events": [...] }');
  return list as RawEvent[];
}
function loadSteps(file: string): Steps {
  const j = json(file) as Steps | null;
  const words = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string');
  if (!j || !words(j.steps) || !j.steps.length) throw new UsageError(file + ' needs "steps": a list of event names, in order');
  if (new Set(j.steps).size < j.steps.length) throw new UsageError(file + ': each of "steps" must be a different event');
  for (const k of ['madeByOthers', 'notUse', 'side', 'value', 'exclude'] as const) if (j[k] !== undefined && !words(j[k])) throw new UsageError(file + ': "' + k + '" must be a list of names');
  for (const k of ['windowDays', 'returnDays'] as const) if (j[k] !== undefined && !(typeof j[k] === 'number' && j[k]! > 0)) throw new UsageError(file + ': "' + k + '" must be a number of days above 0');
  if (j.returnDays !== undefined && j.returnDays < 2) throw new UsageError(file + ': "returnDays" must be 2 or more: a return counts from 24 hours after the first use');
  if (j.features !== undefined && !(Array.isArray(j.features) && j.features.every(f => f && words([f.name, f.seen, f.used])))) throw new UsageError(file + ': each of "features" needs name, seen and used');
  return j;
}

/** Exit codes: 0 fine, 2 a mistake in the command or its files. */
export function funnelMain(argv: string[], out: (s: string) => void = console.log, err: (s: string) => void = console.error): number {
  if (argv.includes('--help') || argv.includes('-h')) { out(USAGE); return 0; }
  try {
    const { cmd, got, need, date } = parse(argv);
    if (cmd === 'sample') {
      const b = Number(need('base')), c = Number(need('change'));
      if (!(b > 0 && b < 1 && c > 0 && c < 1)) throw new UsageError('--base and --change are shares between 0 and 1, such as 0.4 and 0.1');
      if (b + c > 1 + 1e-9) throw new UsageError('--base plus --change is more than 1');
      out(sample(b, c) + ' people in each version');
    } else if (cmd === 'session') {
      out(session(loadEvents(need('events')), need('person')) || 'No events for that person.');
    } else {
      const by = got.get('by');
      if (by !== undefined && by !== 'version' && by !== 'client') throw new UsageError('--by is version or client');
      const o: Options = { now: date('now'), from: date('from'), to: date('to'), start: got.get('start'), by, names: !got.has('no-names') };
      const cfg = loadSteps(need('steps'));
      if (o.start !== undefined && !cfg.steps.includes(o.start)) throw new UsageError('--start must be one of: ' + cfg.steps.join(', '));
      out(report(loadEvents(need('events')), cfg, o));
    }
    return 0;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(e.message + '\n\n' + USAGE); return 2;
  }
}
