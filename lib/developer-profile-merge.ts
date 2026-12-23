/**
 * Three-way merge of developer-profile.json for gstack-brain-sync (#3763).
 *
 *   bun lib/developer-profile-merge.ts <base> <ours> <theirs>
 *
 * Prints the merged profile and exits 0, or names the reason on stderr and
 * exits 1 when it cannot merge without choosing for the person. A base that is
 * missing or does not parse counts as empty, so nothing reads as removed.
 * Only sessions can be removed: no command deletes a field or a declared
 * preference, so one that is missing from a side (a profile lost and recreated
 * as a stub) is unchanged there.
 *
 * - sessions[]: every row either side added, rows a side removed stay removed,
 *   the same row once, oldest first (readers take the last row as the latest).
 *   A side that holds none of the base's rows lost them, so they are kept.
 * - signals_accumulated, resources_shown, topics: rebuilt from those rows.
 * - declared: per dimension; when both sides changed one, the side with the
 *   newer declared_at.
 * - inferred, gap, derived_at: one machine's --derive output, so one side's
 *   whole block (the newer derived_at), with gap recomputed against the merged
 *   declared values.
 * - anything else: the side that changed it; both changing it differently is
 *   the case that is refused.
 */
import * as fs from 'node:fs';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

/** The evidence floor --derive uses (MIN_EVIDENCE in bin/gstack-developer-profile). */
export const MIN_EVIDENCE = 3;
const SCHEMA_VERSION = 1;
const HOUR = 60 * 60 * 1000;
const DERIVED = ['inferred', 'gap', 'derived_at'];
const REBUILT = ['sessions', 'signals_accumulated', 'resources_shown', 'topics'];

export class ProfileMergeError extends Error {}

const isObj = (v: Json | undefined): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: Json | undefined): Obj => (isObj(v) ? v : {});
const list = (v: Json | undefined): Json[] => (Array.isArray(v) ? v : []);
const time = (v: Json | undefined): number => Date.parse(typeof v === 'string' ? v : '');
const newer = (a: Json | undefined, b: Json | undefined): boolean => time(a) > (Number.isNaN(time(b)) ? -Infinity : time(b));

/** Key order carries no meaning: machines may write the same object in a different order. */
function canonical(v: Json | undefined): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'undefined';
}
const same = (a: Json | undefined, b: Json | undefined): boolean => canonical(a) === canonical(b);

/** A side with the fields it lacks taken from the base. */
function complete(base: Obj, side: Obj): Obj {
  const out: Obj = { ...base, ...side };
  for (const key of Object.keys(side)) if (isObj(base[key]) && isObj(side[key])) out[key] = complete(base[key], side[key]);
  return out;
}

function mergeKeys(base: Obj, ours: Obj, theirs: Obj, conflict: (key: string) => Json | undefined): Obj {
  const out: Obj = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
    const [b, o, t] = [base[key], ours[key], theirs[key]];
    const value = same(o, t) || same(o, b) ? t : same(t, b) ? o : conflict(key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function mergeOther(base: Obj, ours: Obj, theirs: Obj, at = ''): Obj {
  return mergeKeys(base, ours, theirs, (key) => {
    const [o, t] = [ours[key], theirs[key]];
    if (isObj(o) && isObj(t)) return mergeOther(obj(base[key]), o, t, `${at}${key}.`);
    if (at === '' && (key === 'declared_at' || key === 'migrated_at')) return newer(o, t) ? o : t;
    throw new ProfileMergeError(`both machines changed "${at}${key}"`);
  });
}

const rowTime = (row: Json): number => (isObj(row) ? time(row.ts || row.date) : NaN);

/** The rows of both sides, each carrying how many copies the merge keeps. */
function mergeSessions(base: Json[], ours: Json[], theirs: Json[]): Json[] {
  const count = (rows: Json[]) => {
    const n = new Map<string, number>();
    for (const row of rows) n.set(canonical(row), (n.get(canonical(row)) ?? 0) + 1);
    return n;
  };
  const [b, o, t] = [count(base), count(ours), count(theirs)];
  const rows = new Map([...theirs, ...ours].map((row) => [canonical(row), row]));
  const merged: Json[] = [];
  for (const [key, row] of rows) {
    const [nb, no, nt] = [b.get(key) ?? 0, o.get(key) ?? 0, t.get(key) ?? 0];
    const keep = no === nb ? nt : nt === nb ? no : Math.max(no, nt);
    for (let i = 0; i < keep; i++) merged.push(row);
  }
  // --reconcile backfills a run whose logged row is still on the other machine.
  // Once both are here the logged row counts the run, by --reconcile's own match.
  const covers = (logged: Json, filled: Obj): boolean => isObj(logged) && !logged.backfilled
    && logged.mode !== 'resources' && logged.mode !== 'commitment'
    && (!logged.project_slug || logged.project_slug === filled.project_slug)
    && Math.abs(rowTime(logged) - rowTime(filled)) <= HOUR
    && ![o, t].some((side) => side.has(canonical(logged)) && side.has(canonical(filled)));
  const at = (row: Json) => (Number.isNaN(rowTime(row)) ? Number.MAX_VALUE : rowTime(row));
  return merged
    .filter((row) => !(isObj(row) && row.backfilled && merged.some((other) => covers(other, row))))
    .sort((x, y) => at(x) - at(y));
}

function recomputeGap(profile: Obj): void {
  if (profile.derived_at === undefined) return;
  const inferred = obj(profile.inferred);
  const declared = obj(profile.declared);
  const evidence = inferred.contributing_events;
  const gap: Obj = {};
  for (const [dim, value] of Object.entries(obj(inferred.values))) {
    if (isObj(evidence) && Number(evidence[dim] ?? 0) < MIN_EVIDENCE) continue;
    if (typeof value === 'number' && typeof declared[dim] === 'number') gap[dim] = +Math.abs(declared[dim] - value).toFixed(3);
  }
  profile.gap = gap;
}

/**
 * Whether a side lost the base's sessions instead of removing some. A session is
 * known by its time, so correcting its text is an edit. Logged rows decide when
 * the base has any: --reconcile writes backfilled ones into a recreated profile.
 */
function lostSessions(base: Json[], side: Json[]): boolean {
  const ids = (rows: Json[], backfilled: boolean) => rows
    .filter((row) => (isObj(row) && !!row.backfilled) === backfilled)
    .map((row) => canonical((isObj(row) && (row.ts || row.date)) || row));
  const backfilled = ids(base, false).length === 0;
  const held = new Set(ids(side, backfilled));
  return !ids(base, backfilled).some((id) => held.has(id));
}

export function mergeDeveloperProfiles(base: Obj, ours: Obj, theirs: Obj): Obj {
  for (const side of [ours, theirs]) {
    if ((side.schema_version ?? SCHEMA_VERSION) !== SCHEMA_VERSION) throw new ProfileMergeError(`schema_version ${canonical(side.schema_version)} is newer than this gstack`);
    if (side.sessions !== undefined && !Array.isArray(side.sessions)) throw new ProfileMergeError('"sessions" is not a list');
  }
  const [local, remote] = [ours, theirs];
  [ours, theirs] = [complete(base, ours), complete(base, theirs)];
  const special = new Set([...DERIVED, ...REBUILT, 'declared']);
  const rest = (p: Obj): Obj => Object.fromEntries(Object.entries(p).filter(([key]) => !special.has(key)));
  const block = (p: Obj): Obj => Object.fromEntries(DERIVED.filter((key) => p[key] !== undefined).map((key) => [key, p[key]!]));

  const declaredLast = obj((newer(ours.declared_at, theirs.declared_at) ? ours : theirs).declared);
  const declared = mergeKeys(obj(base.declared), obj(ours.declared), obj(theirs.declared), (key) => declaredLast[key]);
  const [bd, od, td] = [base, local, remote].map((p) => block(p.derived_at === undefined && base.derived_at !== undefined ? base : p)) as [Obj, Obj, Obj];
  const derived = same(od, bd) ? td : same(td, bd) || newer(od.derived_at, td.derived_at) ? od : td;

  const [bs, os, ts] = [base, local, remote].map((p) => list(p.sessions)) as [Json[], Json[], Json[]];
  const sessions = mergeSessions(lostSessions(bs, os) || lostSessions(bs, ts) ? [] : bs, os, ts);
  const signals: { [key: string]: number } = {};
  const resources = new Set([...list(theirs.resources_shown), ...list(ours.resources_shown)]);
  const topics = new Set([...list(theirs.topics), ...list(ours.topics)]);
  for (const row of sessions) {
    if (!isObj(row)) continue;
    for (const s of list(row.signals)) signals[String(s)] = (signals[String(s)] ?? 0) + 1;
    for (const r of list(row.resources_shown)) resources.add(r);
    for (const topic of list(row.topics)) topics.add(topic);
  }

  const values: Obj = {
    ...mergeOther(rest(base), rest(ours), rest(theirs)), declared, ...derived,
    sessions, signals_accumulated: signals, resources_shown: [...resources], topics: [...topics],
  };
  recomputeGap(values);
  const order = new Set([...Object.keys(theirs), ...Object.keys(ours), ...Object.keys(values)]);
  return Object.fromEntries([...order].filter((key) => values[key] !== undefined).map((key) => [key, values[key]!]));
}

if (import.meta.main) {
  const parse = (file: string): Obj | undefined => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf-8')) as Json;
      return isObj(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const [base, ours, theirs] = process.argv.slice(2).map(parse);
  try {
    if (!ours || !theirs) throw new ProfileMergeError(`the ${ours ? 'remote' : 'local'} copy is not a JSON object`);
    process.stdout.write(JSON.stringify(mergeDeveloperProfiles(base ?? {}, ours, theirs), null, 2));
  } catch (error) {
    if (!(error instanceof ProfileMergeError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
