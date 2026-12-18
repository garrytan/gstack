/**
 * ship-clock — observational elapsed time and call counts for /ship runs.
 * Active time is wall time minus parked time: any stretch over PARKED_AFTER_MS
 * with no gstack call in the call log is the lane parked on CI or waiting, so
 * only its first PARKED_AFTER_MS counts. With no call log (off Capy) the clock
 * is wall time. Elapsed time is observational only and never stops a run.
 * Calls come from the call log (lib/ship-call-log.ts): the calls that ran a
 * gstack command plus its keep-alive estimate.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ledgerFileFor, readLedger, type Ledger } from './ship-budget';
import { callLogFile, countLoggedCalls, pendingRow, readCallLog } from './ship-call-log';

export const STOP_FILE = 'stop.json';

/** The call log's idle line (lib/ship-call-log.ts, a gap that outlives the prompt cache): a longer stretch with no gstack call is parked past it. */
export const PARKED_AFTER_MS = 300_000;

export const clockFrom = (l: Pick<Ledger, 'created_at' | 'clock_from'>) => l.clock_from ?? l.created_at;

/** The canonical git toplevel of `cwd` (the form a ledger's checkout records), or '' where git cannot resolve one (a deleted directory, no checkout). */
export function gitToplevel(cwd: string): string {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : '';
}

export interface ClockReading {
  active: number;
  wall: number;
  parked: number;
  source: 'log' | 'wall';
  valid: boolean;
}

/**
 * The run's observational clock in minutes since clockFrom: wall, parked (each stretch between call-log rows, or from the clock's start to the first
 * row and from the last row to now, past PARKED_AFTER_MS) and active (wall minus parked). A row counts when it ran in the run's checkout, lasting as
 * long as it ran, and so does this process's own pending row (a row from before rows carried a cwd counts too). Non-finite timestamps return valid=false
 * with zeroed finite minutes rather than NaN. With no row in the window (no call log: off Capy) the clock is wall time and source is wall.
 */
export function runClock(l: Pick<Ledger, 'created_at' | 'clock_from' | 'checkout'>, env: NodeJS.ProcessEnv, now = Date.now()): ClockReading {
  const from = Date.parse(clockFrom(l));
  if (!Number.isFinite(from) || !Number.isFinite(now)) {
    return { active: 0, wall: 0, parked: 0, source: 'wall', valid: false };
  }
  const wall = Math.max(0, now - from);
  const self = pendingRow();
  const tops = new Map<string, string>();
  const here = (cwd: string | undefined) => {
    if (!cwd || !l.checkout || cwd === l.checkout) return true;
    if (!tops.has(cwd)) tops.set(cwd, gitToplevel(cwd));
    const top = tops.get(cwd)!;
    return top ? top === l.checkout : cwd.startsWith(l.checkout + path.sep);
  };
  const spans = [...readCallLog(callLogFile(env)), ...(self ? [self] : [])]
    .map(r => {
      const s = Date.parse(r.start);
      const ms = Number.isFinite(r.ms) ? Math.max(0, r.ms) : 0;
      return { cwd: r.cwd, s, e: s + ms };
    })
    // diff-guard-ok: gitToplevel is memoized per unique cwd in tops Map
    .filter(r => Number.isFinite(r.s) && Number.isFinite(r.e) && r.e >= from && r.s <= now && here(r.cwd))
    .map(r => [Math.max(r.s, from), Math.min(r.e, now)] as const)
    .sort((a, b) => a[0] - b[0]);
  if (!spans.length) return { active: wall / 60_000, wall: wall / 60_000, parked: 0, source: 'wall', valid: true };
  let parked = 0, cursor = from;
  for (const [s, e] of [...spans, [now, now] as const]) {
    parked += Math.max(0, s - cursor - PARKED_AFTER_MS);
    cursor = Math.max(cursor, e);
  }
  parked = Math.min(wall, Math.max(0, parked));
  const active = Math.max(0, wall - parked);
  return { active: active / 60_000, wall: wall / 60_000, parked: parked / 60_000, source: 'log', valid: true };
}

/** Observational elapsed-time metric line for observe-mode notes; never stops a run. */
export function observeClock(l: Pick<Ledger, 'created_at' | 'clock_from' | 'checkout'>, env: NodeJS.ProcessEnv, now = Date.now()): string {
  const clock = runClock(l, env, now);
  if (!clock.valid) return 'CLOCK: active_min=unknown wall_min=unknown parked_min=unknown source=invalid';
  return `CLOCK: active_min=${Math.floor(clock.active)} wall_min=${Math.floor(clock.wall)} parked_min=${Math.floor(clock.parked)} source=${clock.source}`;
}

/**
 * Calls whose rows start after `since` (and at or before `until`): the log's calls plus its keep-alive estimate.
 * Counting rows by start keeps two back-to-back windows from sharing a row. At the run's start (`fromRunStart`) a row
 * still running at `since` counts too: the call that ran `gstack-ship-budget start` began before the ledger existed.
 * This process's own row, written only at its exit, counts as if written. Null when the window holds none or timestamps are invalid.
 */
export function callsSince(env: NodeJS.ProcessEnv, since: string, until?: string, fromRunStart = false): number | null {
  const from = Date.parse(since), to = until !== undefined ? Date.parse(until) : Infinity;
  if (!Number.isFinite(from) || (until !== undefined && !Number.isFinite(to))) return null;
  const self = pendingRow();
  const rows = [...readCallLog(callLogFile(env)), ...(self ? [self] : [])].filter(r => {
    const s = Date.parse(r.start);
    const ms = Number.isFinite(r.ms) ? Math.max(0, r.ms) : 0;
    return Number.isFinite(s) && s <= to && (s > from || (fromRunStart && s + ms >= from));
  });
  if (!rows.length) return null;
  const c = countLoggedCalls(rows);
  return c.calls + c.keepaliveEst;
}

/** A run's calls from its budget record, start to now (gstack-ship-receipt write --budget-record); null when the log holds none. */
export function runCalls(record: string, env: NodeJS.ProcessEnv): number | null {
  return callsSince(env, readLedger(ledgerFileFor({ record }, env)).created_at, undefined, true);
}

const HEADING = /^\s*(?:[-*]\s*)?(?:#+\s*)?(?:\*\*)?(Release|Decisions|Reviews|Checks|Documentation|Next steps)(?:\*\*)?:?(?:\*\*)?(?:\s|$)/;

/** The record's next act: the last line under its Next steps heading (one of the six lib/ship-handoff.ts names), else null. */
export function nextAct(record: string | undefined): string | null {
  if (!record) return null;
  let text: string;
  try { text = fs.readFileSync(record, 'utf8'); } catch { return null; }
  const lines = text.split('\n');
  const at = lines.findIndex(l => HEADING.exec(l)?.[1] === 'Next steps');
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && (HEADING.test(l) || l.startsWith('```')));
  const body = lines.slice(at + 1, end < 0 ? lines.length : end).map(l => l.replace(/^\s*[-*]\s*/, '').trim())
    .filter(l => l && !l.startsWith('<!--'));
  return body.at(-1) ?? null;
}

/**
 * Elapsed time is observational only and never stops a run.
 * Retained as a non-stopping compatibility shim for callers (e.g. lib/ship-phase.ts).
 */
export function timeStop(
  _l: Ledger,
  _cwd: string,
  _step: string,
  _env: NodeJS.ProcessEnv,
  _now = Date.now(),
  _fallbackNext?: string,
): string[] | null {
  return null;
}
