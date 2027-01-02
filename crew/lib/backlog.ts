/**
 * gstack-crew backlog: which tickets of a board may start now, and a record of what was started and checked.
 * Three things lie in the board's folder: board.json, which the Captain writes, started.json and checked/, which only
 * this file writes. So a board can't claim that a ticket is running or proven.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../../lib/spawn-sync';
import { withFileLock } from '../../lib/spend-ledger';
import { CrewValidationError, isActiveStatus, MAX_SPEND_CAP_USD, validateLaneId, type LaneRecord } from './crew-local-types';
import { gitIn, plannedCovers, plannedPatternsOverlap } from './crew-local-worktree';

export interface Ticket { id: string; after: string[]; files: string[]; needs: string[]; usd: number; check: string }
export interface Board { usd: number; machines: Array<{ id: string; has: string[]; slots: number }>; tickets: Ticket[] }
export type Started = Record<string, { on: string; usd: number; at: string; done?: { usd: number; at: string } }>;
interface Checked { check: string; merged: string; base: string; passed: boolean; where: string; at: string }

function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new CrewValidationError('INVALID_MANIFEST', message);
}
function fields(value: unknown, where: string, allowed: string): Record<string, unknown> {
  ensure(value && typeof value === 'object' && !Array.isArray(value), `${where}: expected an object`);
  for (const key of Object.keys(value)) ensure(allowed.split(' ').includes(key), `${where}: unknown field "${key}"`);
  return value as Record<string, unknown>;
}
function list(value: unknown, where: string): unknown[] {
  ensure(Array.isArray(value), `${where}: expected a list`);
  return value;
}
function name(value: unknown, where: string): string {
  try { return validateLaneId(value as string); } catch { throw new CrewValidationError('INVALID_MANIFEST', `${where}: invalid name ${JSON.stringify(value)}`); }
}
function dollars(value: unknown, where: string): number {
  ensure(typeof value === 'number' && Number.isFinite(value) && value >= 0, `${where}: expected dollars`);
  return value;
}

/** The board as the Captain wrote it; a mistake anywhere stops everything, so no half wave starts. */
export function readBoard(raw: unknown): Board {
  const b = fields(raw, 'board', 'usd machines tickets');
  const machines = list(b.machines, 'machines').map((m) => {
    const f = fields(m, 'machine', 'id has slots'), id = name(f.id, 'machine');
    ensure(Number.isSafeInteger(f.slots) && (f.slots as number) >= 0, `${id}: slots must be a whole number`);
    return { id, has: list(f.has, `${id}.has`).map((h) => name(h, `${id}.has`)), slots: f.slots as number };
  });
  const tickets = list(b.tickets, 'tickets').map((t) => {
    const f = fields(t, 'ticket', 'id what after files needs usd check'), id = name(f.id, 'ticket');
    const files = list(f.files, `${id}.files`).map((p) => {
      ensure(typeof p === 'string' && p && !/^[/~-]|[\s,;:\\]/.test(p) && !p.split('/').includes('..'), `${id}: invalid path ${JSON.stringify(p)}`);
      return p;
    });
    ensure(files.length, `${id}: say which files it may change`);
    ensure(typeof f.check === 'string' && f.check.trim(), `${id}: say which command proves it on the base branch`);
    const usd = dollars(f.usd, `${id}.usd`);
    ensure(usd > 0 && usd <= MAX_SPEND_CAP_USD, `${id}: its cap must be above 0 and at most $${MAX_SPEND_CAP_USD}`);
    return { id, files, usd, check: f.check, after: list(f.after, `${id}.after`).map((a) => name(a, `${id}.after`)), needs: list(f.needs, `${id}.needs`).map((n) => name(n, `${id}.needs`)) };
  });
  for (const [what, all] of [['machine', machines], ['ticket', tickets]] as const) ensure(new Set(all.map((x) => x.id)).size === all.length, `two ${what}s have the same name`);
  const byId = new Map(tickets.map((t) => [t.id, t])), ok = new Set<string>();
  const visit = (id: string, above: string[]): void => {
    if (ok.has(id)) return;
    ensure(!above.includes(id), `these wait for each other: ${[...above, id].join(' -> ')}`);
    const t = byId.get(id);
    ensure(t, `${above.at(-1)} waits for ${id}, which isn't on the board`);
    for (const a of t.after) visit(a, [...above, id]);
    ok.add(id);
  };
  for (const t of tickets) visit(t.id, []);
  return { usd: dollars(b.usd, 'usd'), machines, tickets };
}

const cents = (usd: number) => Math.round(usd * 100);

/** What may start now, in the board's order. `unproven` says why a ticket doesn't count as checked on the base branch, or null. */
export function planBacklog(board: Board, started: Started, unproven: (t: Ticket) => string | null, lanes: Record<string, LaneRecord> = {}) {
  for (const id of Object.keys(started)) ensure(board.tickets.some((t) => t.id === id), `${id} was started, so it must stay on the board`);
  const proof = new Map(board.tickets.map((t) => [t.id, unproven(t)]));
  const free = new Map(board.machines.map((m) => [m.id, m.slots]));
  const machines = [...board.machines].sort((a, b) => a.has.length - b.has.length);
  let left = cents(board.usd);
  const begun = new Map<string, { on: string; running: boolean; since: string }>();
  for (const t of board.tickets) {
    const s = started[t.id], lane = lanes[t.id];
    if (!s && !lane) continue;
    const done = lane && !isActiveStatus(lane.status) ? lane.spent_usd : lane ? undefined : s?.done?.usd;
    left -= cents(done ?? s?.usd ?? lane!.spend_cap_usd);
    const on = s?.on ?? machines[0]?.id;
    if (done === undefined && on) free.set(on, (free.get(on) ?? 0) - 1);
    begun.set(t.id, { on: s?.on ?? 'this machine', running: done === undefined, since: s?.at ?? lane!.created_at });
  }
  const leftNow = left / 100;
  const ready: Array<{ id: string; on: string; usd: number; files: string[] }> = [];
  const waiting: Array<{ id: string; why: string }> = [];
  const verified: string[] = [];
  const holds = board.tickets.filter((t) => begun.has(t.id) && proof.get(t.id) !== null);
  for (const t of board.tickets) {
    const why = proof.get(t.id), b = begun.get(t.id);
    const wait = (text: string) => waiting.push({ id: t.id, why: text });
    if (why === null) { verified.push(t.id); continue; }
    if (b) { wait(`${b.running ? 'started' : 'its worker is done'} on ${b.on} (${b.since}); ${why}`); continue; }
    const open = t.after.filter((a) => proof.get(a) !== null);
    if (open.length) { wait(`needs ${open.map((a) => `${a} (${proof.get(a)})`).join(', ')}`); continue; }
    if (cents(t.usd) > left) { wait(`its cap of $${t.usd} is more than the $${left / 100} left`); continue; }
    const holder = holds.find((h) => h.files.some((x) => t.files.some((y) => plannedPatternsOverlap(x, y))));
    if (holder) { wait(`${holder.id} has its files`); continue; }
    const on = machines.find((m) => free.get(m.id)! > 0 && t.needs.every((n) => m.has.includes(n)));
    if (!on) { wait(t.needs.length ? `no free machine with ${t.needs.join(', ')}` : 'no free machine'); continue; }
    free.set(on.id, free.get(on.id)! - 1);
    left -= cents(t.usd);
    holds.push(t);
    ready.push({ id: t.id, on: on.id, usd: t.usd, files: t.files });
  }
  return { ready, waiting, verified, left_usd: leftNow, done: verified.length === board.tickets.length };
}

const readJson = <T>(file: string, absent: T): T => {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return absent;
    throw err;
  }
  try { return JSON.parse(text) as T; } catch { throw new CrewValidationError('INVALID_MANIFEST', `${file} isn't valid JSON`); }
};
function loadBoard(file: string): Board {
  const raw = readJson<unknown>(file, null);
  ensure(raw !== null, `there is no board at ${file}`);
  return readBoard(raw);
}
function save(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(`${file}.new`, file);
}

export interface BacklogOptions { board: string; repoRoot: string; base: string; lanes?: () => Record<string, LaneRecord>; landed?: (id: string) => void }

/** The base branch as the others see it: the remote's, when there is one. */
function baseTip(o: BacklogOptions, must: boolean): { ref: string; tip: string } {
  const bare = o.base.replace(/^origin\//, '');
  if (gitIn(o.repoRoot, ['remote', 'get-url', 'origin']).ok) {
    const got = gitIn(o.repoRoot, ['fetch', '--quiet', 'origin', `+refs/heads/${bare}:refs/remotes/origin/${bare}`], 120_000);
    if (!got.ok && must) throw new CrewValidationError('BASE_UNKNOWN', `can't fetch ${bare} from origin: ${got.stderr}`);
  }
  for (const ref of [`origin/${bare}`, bare]) {
    const at = gitIn(o.repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (at.ok) return { ref, tip: at.stdout };
  }
  throw new CrewValidationError('BASE_UNKNOWN', `there is no branch ${bare} here`);
}

const files = (board: string) => ({ started: path.join(path.dirname(board), 'started.json'), checked: (id: string) => path.join(path.dirname(board), 'checked', `${id}.json`) });
const contains = (repo: string, tip: string, commit: string) => gitIn(repo, ['merge-base', '--is-ancestor', commit, tip]).ok;

function look(o: BacklogOptions) {
  const board = loadBoard(o.board);
  const { ref, tip } = baseTip(o, false);
  const unproven = (t: Ticket): string | null => {
    const c = readJson<Checked | null>(files(o.board).checked(t.id), null);
    if (!c) return `not checked on ${ref}`;
    if (!c.passed) return `its check failed on ${ref}`;
    if (c.check !== t.check) return 'its check has changed: check it again';
    if (!contains(o.repoRoot, tip, c.base) || !contains(o.repoRoot, tip, c.merged)) return `its change isn't on ${ref}`;
    const since = gitIn(o.repoRoot, ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--name-only', c.base, tip]);
    if (!since.ok || since.stdout.split('\n').some((f) => f && t.files.some((p) => plannedCovers(p, f)))) return `its files changed on ${ref} since: check it again`;
    return null;
  };
  const started = readJson<Started>(files(o.board).started, {});
  const lanes = o.lanes?.() ?? {};
  return { board, started, lanes, plan: planBacklog(board, started, unproven, lanes) };
}
export const readBacklog = (o: BacklogOptions) => look(o).plan;

function ticket(board: Board, id: string): Ticket {
  const t = board.tickets.find((x) => x.id === id);
  ensure(t, `${id} isn't on the board`);
  return t;
}
const locked = <T>(o: BacklogOptions, fn: () => T): T => withFileLock(files(o.board).started, fn, { timeoutMs: 150_000, staleMs: 300_000 });

/** Write down that a ticket starts, before anything does. A second call is refused, whatever became of the first. */
export function takeTicket(o: BacklogOptions, id: string) {
  return locked(o, () => {
    const { board, started, plan } = look(o);
    ticket(board, id);
    const go = plan.ready.find((r) => r.id === id);
    if (!go) {
      const why = plan.verified.includes(id) ? 'it is done and checked' : plan.waiting.find((w) => w.id === id)!.why;
      throw new CrewValidationError('NOT_READY', `${id} can't start: ${why}.${started[id] ? ` Look for the worker named ${id}. Only if there is none, run backlog --give-back ${id}.` : ''}`);
    }
    save(files(o.board).started, { ...started, [id]: { on: go.on, usd: go.usd, at: new Date().toISOString() } });
    return go;
  });
}

/** Its worker has stopped for good: the slot is free, the real cost counts instead of the cap, its files stay taken. */
export function ticketDone(o: BacklogOptions, id: string, usd: number): void {
  locked(o, () => {
    const started = readJson<Started>(files(o.board).started, {});
    ensure(started[id], `${id} was never started`);
    save(files(o.board).started, { ...started, [id]: { ...started[id], done: { usd: dollars(usd, '--cost'), at: new Date().toISOString() } } });
  });
}

/** Undo takeTicket, when no worker was ever there. */
export function giveBack(o: BacklogOptions, id: string): void {
  locked(o, () => {
    const started = readJson<Started>(files(o.board).started, {});
    ensure(started[id], `${id} was never started`);
    if (started[id].done || o.lanes?.()[id]) throw new CrewValidationError('NOT_READY', `${id} had a worker, so it can't be given back: go on with that one`);
    const { [id]: _gone, ...rest } = started;
    save(files(o.board).started, rest);
  });
}

/** Run a ticket's check in a fresh copy of the base branch, and write down what came out. */
export function checkTicket(o: BacklogOptions, id: string, merged: string, timeoutMs = 1_800_000) {
  const t = ticket(loadBoard(o.board), id);
  const { ref, tip } = baseTip(o, true);
  const commit = gitIn(o.repoRoot, ['rev-parse', '--verify', '--quiet', `${merged}^{commit}`]);
  if (!commit.ok || !contains(o.repoRoot, tip, commit.stdout)) throw new CrewValidationError('NOT_MERGED', `${merged} isn't on ${ref}: ${id} has to be merged first`);
  const changed = gitIn(o.repoRoot, ['-c', 'core.quotePath=false', 'show', '--first-parent', '-m', '--no-renames', '--name-only', '--format=', commit.stdout]).stdout.split('\n').filter(Boolean);
  if (!changed.some((f) => t.files.some((p) => plannedCovers(p, f)))) throw new CrewValidationError('NOT_MERGED', `${merged} changes none of ${id}'s files, so it isn't its merge`);
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-crew-check-')), copy = path.join(top, 'base');
  try {
    const made = gitIn(o.repoRoot, ['worktree', 'add', '--quiet', '--detach', copy, tip], 300_000);
    if (!made.ok) throw new Error(`can't make a fresh copy of ${ref}: ${made.stderr}`);
    const r = spawnSync(t.check, { cwd: copy, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 28 });
    const passed = r.status === 0;
    save(files(o.board).checked(id), { check: t.check, merged: commit.stdout, base: tip, passed, where: os.hostname(), at: new Date().toISOString() } satisfies Checked);
    return { id, passed, ref, commit: tip, said: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.trim().slice(-2000) };
  } finally {
    gitIn(o.repoRoot, ['worktree', 'remove', '--force', copy]);
    fs.rmSync(top, { recursive: true, force: true });
  }
}

/** One `gstack-crew backlog --board` call: at most one change, then what it says. */
export function backlogCommand(o: BacklogOptions, flags: Record<string, string>): { data: unknown; said: string; code: number } {
  const acts = ['--take', '--done', '--give-back', '--check'].filter((f) => flags[f] !== undefined);
  const needs = (flag: string, value: string) => {
    if ((flags[flag] !== undefined) !== (flags[value] !== undefined)) throw new CrewValidationError('USAGE', `${flag} and ${value} go together`);
  };
  needs('--done', '--cost');
  needs('--check', '--merged');
  if (acts.length > 1) throw new CrewValidationError('USAGE', `one at a time: ${acts.join(', ')}`);
  if (flags['--take'] !== undefined) {
    const t = takeTicket(o, flags['--take']);
    return { data: t, code: 0, said: `TAKEN ${t.id} on ${t.on}, cap $${t.usd}. Now start one worker named ${t.id} for: ${t.files.join(', ')}` };
  }
  if (flags['--check'] !== undefined) {
    const c = checkTicket(o, flags['--check'], flags['--merged']!);
    if (c.passed) o.landed?.(c.id);
    return { data: c, code: c.passed ? 0 : 1, said: `${c.passed ? 'CHECKED' : 'CHECK FAILED'} ${c.id} on ${c.ref} at ${c.commit}${c.passed || !c.said ? '' : `\n${c.said}`}` };
  }
  if (flags['--done'] !== undefined) ticketDone(o, flags['--done'], Number(flags['--cost']));
  if (flags['--give-back'] !== undefined) giveBack(o, flags['--give-back']);
  const plan = readBacklog(o);
  const lines = [
    ...plan.ready.map((r) => `start now: ${r.id} on ${r.on}, cap $${r.usd}`),
    ...plan.waiting.map((w) => `waits: ${w.id}: ${w.why}`),
    ...plan.verified.map((id) => `done and checked: ${id}`),
    `$${plan.left_usd} left, before what starts now.${plan.done ? ' Every ticket is done and checked.' : ''}`,
  ];
  return { data: plan, code: 0, said: lines.join('\n') };
}
