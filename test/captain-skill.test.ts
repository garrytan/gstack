/**
 * /captain: one page of eight rules, and the program that starts a worker only while the day's money covers it.
 *
 * Runs the program exactly as the page prints it, against fake Capy tools, and checks that no other shipped page
 * still teaches the rules the page replaced.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const flat = (rel: string) => read(rel).replace(/\s+/g, ' ');
const skill = read('captain/SKILL.md');

const FILE = '<your Captain Drive>/daily-limit.json';
const DAY = Date.parse('2026-12-24T18:00:00Z');
const program = skill.match(/```js\n([^]*?)```/)![1]!;
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const HOUR = 3600e3;
type Item = { state: string; repo?: string; number?: number };
interface Thread { code: string; usd: number; stored: number; reread: number; written?: number; prs?: number[]; active?: string; status?: string; spent?: string }
interface Run {
  file?: string; total?: number; working?: number; waiting?: number; queued?: number; at?: number;
  prs?: Item[] | 'unreadable'; merged?: number | 'unreadable'; args?: string; check?: string; asleepThreadGone?: boolean; noHourly?: boolean; starts?: { text: string }; meter?: string; createFails?: boolean;
  threads?: Thread[]; tested?: string; heard?: Heard[] | 'unreadable'; drive?: string;
}
interface Heard { source: string; text: string; createdAt: string; sender?: { id: string }; tool?: string; input?: { text: string }; calls?: { tool: string; input: { text: string } }[] }
const CAPTAINS = [['jam_a', 'CAP-A', 'Planner'], ['jam_b', 'CAP-B', 'Office'], ['jam_c', 'CAP-C', 'Billing']].map(([id, code, name]) => ({ id, code, name }));

const ago = (hours: number) => new Date(DAY - hours * HOUR).toISOString();
const cost = (w: Thread) => ({ dollars: w.spent, token_kinds: { cache_write: w.stored, cache_read: w.reread, uncached_input: 0, output: w.written ?? 0 }, routes: [{ kind: 'llm', dollars: `$${w.usd.toFixed(2)}` }, { kind: 'vm', dollars: '$1,000.00' }] });

/** One run of the page's program with the real check. `file` is daily-limit.json's content, `total` the crew's spending so far. */
async function run(o: Run) {
  let file = o.file;
  let looks = 0;
  const starts = o.starts ?? { text: '' };
  const started: any[] = [], hourly: any[] = [], messages: any[] = [], archived: string[] = [], cancelled: string[] = [];
  const tools = {
    capy: {
      bash: async ({ command }: { command: string }) => {
        if (command.startsWith('cp ')) return { output: o.check ?? read('runaway-stopper/check.js') };
        if (command.startsWith('gh api graphql')) return { output: o.merged === 'unreadable' ? 'gh: down' : `${o.merged ?? 1}\n` };
        if (command.startsWith('for r in acme/app;')) return { output: `${o.tested ?? '3 2'}\n` };
        if (command.startsWith('d=')) return { output: Bun.spawnSync(['bash', '-c', command.replaceAll('<your Captain Drive>', o.drive!)], { timeout: 10_000 }).stdout.toString() };
        if (command.includes('/money-starts.txt')) { starts.text += command.match(/^echo '(.*?)' >>/)![1] + '\n'; return { output: starts.text }; }
        if (command === "cat '/org/meter.json'") { if (o.meter === undefined) throw new Error('no such file'); return { output: o.meter }; }
        expect(command).toContain(FILE);
        if (command.startsWith('cat ')) return { output: file ?? '{}\n' };
        file = Buffer.from(command.split(' ')[1]!, 'base64').toString();
        return { output: 'saved\n' };
      },
    },
    captain: { status: async () => ({ captain: { code: 'CAP-1', name: 'Acme' }, spend: { total_list_usd: o.total }, crew: { by_status: { working: o.working ?? 0, waiting: o.waiting ?? 0, queued_claude: 0, queued_worker: o.queued ?? 0 } } }),
      get: async (a: any) => { const c = CAPTAINS.find(x => x.id === a.captain); if (!c) throw new Error('Not a Captain'); return c; },
    },
    thread: {
      list: async () => { if (o.prs === 'unreadable') throw new Error('down'); return { items: [
        { code: 'CAP-3', open_pull_requests: (o.prs ?? []).map(p => ({ repo: 'acme/app', ...p })) },
        ...(o.threads ?? []).map(w => ({ code: w.code, status: w.status, last_activity_at: w.active, open_pull_requests: (w.prs ?? []).map(number => ({ repo: 'acme/app', number, state: 'pending' })), cost: cost(w) })),
      ], cursor: null }; },
      get: async (a: any) => a.transcript ? (() => {
        looks++;
        if (!Array.isArray(o.heard)) throw new Error('down');
        const from = a.transcript.after ? Number(a.transcript.after) : o.heard.findIndex(m => m.createdAt >= a.transcript.since);
        const items = from < 0 ? [] : o.heard.slice(from, from + 7);
        return { transcript: { items, cursor: items.length ? String(from + items.length) : null } };
      })() : ({ owner: { user_id: 'user_1' }, cost: cost({ code: 'CAP-1', usd: 0, stored: 0, reread: 0 }) }),
      create: async (a: any) => {
        const isCheck = a.threads[0].title === 'Hourly money check';
        if (isCheck && o.noHourly) throw new Error('no room');
        if (!isCheck && o.createFails) throw new Error('timed out');
        (isCheck ? hourly : started).push(a.threads[0]);
        return { threads: [{ code: isCheck ? 'CAP-9' : 'CAP-2' }] };
      },
      archive: async (a: any) => { archived.push(...a.threads); return {}; },
    },
    message: { agent: async (a: any) => { if (o.asleepThreadGone && a.to !== 'CAP-1') throw new Error('archived'); messages.push(a); return {}; } },
    operation: { list: async () => ({ operations: [{ id: 'op:old', kind: 'wait' }, { id: 'op:build', kind: 'background' }] }), cancel: async (a: any) => { cancelled.push(a.operation_id); return {}; } },
  };
  const code = o.args ? program.replace('{ dir: DIR, worker }', o.args) : program;
  let error = '', result: any;
  try { result = await new AsyncFunction('tools', 'now', code)(tools, async () => o.at ?? DAY); } catch (e) { error = (e as Error).message; }
  return { started: started.length, error, file, result, hourly, messages, archived, cancelled, looks, state: file?.startsWith('{') ? JSON.parse(file) : null };
}
const limit = (more: object = {}) => JSON.stringify({ limit_usd: 100, worker_usd: 10, ...more });

describe('/captain', () => {
  test('is one short page, needs no other file, and answers to /crew', () => {
    expect(Buffer.byteLength(skill)).toBeLessThanOrEqual(7000);
    expect(skill).toMatch(/^triggers:\n(?: {2}- .*\n)* {2}- crew\n/m);
    expect(fs.readdirSync(path.join(ROOT, 'captain')).sort()).toEqual(['SKILL.md', 'SKILL.md.tmpl']);
    expect([...skill.matchAll(/^(\d)\. \*\*/gm)].map(m => m[1])).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
    expect(skill).toMatch(/^1\. \*\*Whoever writes a change lands it\.\*\*/m);
  });

  test('its limits are placeholders, and it names no crew', () => {
    for (const f of ['captain/SKILL.md.tmpl', 'crew/docs/captain.md']) {
      expect(read(f), f).not.toMatch(/\b(?:GST|GSTA|GBRA|FOUN)-\d+\b|\bGarry\b|garrytan\/gstack/);
    }
    expect(skill).not.toMatch(/\$\d/);
  });

  test('the program starts a worker while the day covers it, and keeps the day\'s total', async () => {
    const first = await run({ file: limit({ total: 5000 }), total: 5000 });
    expect(first).toMatchObject({ started: 1, error: '' });
    expect(JSON.parse(first.file!)).toMatchObject({ day: '2026-12-24', spent: 0, total: 5000, limit_usd: 100 });
    const second = await run({ file: first.file, total: 5060, working: 2 });
    expect(second.started).toBe(1);
    expect(JSON.parse(second.file!)).toMatchObject({ spent: 60, total: 5060 });
  });

  test('the program refuses when the day is used up, or running workers already take what is left', async () => {
    const used = await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5095 });
    expect(used.started).toBe(0);
    expect(used.error).toBe('NOT STARTED: $95.00 of $100 spent today (UTC), and 0 unfinished plus this one need $10.');
    expect(JSON.parse(used.file!).spent).toBe(95);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3, queued: 1 })).started).toBe(0);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3, waiting: 1 })).started).toBe(0);
    expect((await run({ file: limit({ day: '2026-12-24', spent: 60, total: 5060 }), total: 5060, working: 3 })).started).toBe(1);
  });

  test('an unfinished worker holds back only what its usual cost still leaves, at least a fifth, and all of it when its cost can\'t be read', async () => {
    const file = limit({ limit_usd: 200, worker_usd: 35, day: '2026-12-24', spent: 90, total: 5000 });
    const w = (code: string, spent?: string): Thread => ({ code, spent, usd: 0, stored: 0, reread: 0, status: 'waiting' });
    const real = { file, total: 5000, waiting: 3 };
    expect((await run({ ...real, threads: [w('CAP-4', '$277.40'), w('CAP-5', '$12.90'), w('CAP-6', '$66.80')] })).started).toBe(1);
    const unread = await run({ ...real, threads: [w('CAP-4', '$277.40'), w('CAP-5'), w('CAP-6')] });
    expect(unread.error).toBe('NOT STARTED: $90.00 of $200 spent today (UTC), and 3 unfinished plus this one need $112.');
    expect((await run({ ...real, prs: 'unreadable' })).error).toContain('3 unfinished plus this one need $140.');
  });

  test('the day starts at the owner\'s hour, and changing the hour gives no money back', async () => {
    const at = Date.parse('2026-12-24T17:00:00Z');
    const five = await run({ file: limit({ day_starts: 5, day: '2026-12-23', spent: 90, total: 5000 }), total: 5001, at: Date.parse('2026-12-24T04:59:00Z') });
    expect(five.error).toBe('NOT STARTED: $91.00 of $100 spent since 05:00 UTC, and 0 unfinished plus this one need $10.');
    expect((await run({ file: five.file, total: 5052, at })).state).toMatchObject({ day: '2026-12-24', spent: 51 });
    const changed = limit({ day_starts: 5, day: '2026-12-24', spent: 95, total: 5000 });
    expect((await run({ file: changed, total: 5000, at: Date.parse('2026-12-24T03:00:00Z') })).state).toMatchObject({ day: '2026-12-24', spent: 95 });
    expect((await run({ file: changed, total: 5000, at })).started).toBe(0);
  });

  test('of two starts at once on money for one, only one starts', async () => {
    const o = { file: limit({ day: '2026-12-24', spent: 85, total: 5000 }), total: 5000, starts: { text: '' } };
    const both = await Promise.all([run(o), run(o)]);
    expect(both.map(r => r.started).sort()).toEqual([0, 1]);
    expect((await run({ ...o, at: DAY + 60e3 })).started).toBe(0);
    expect((await run({ ...o, at: DAY + HOUR })).started).toBe(1);
  });

  test('a start the list shows is not counted twice, a refused one not at all, and one that may have started says so', async () => {
    const o = { file: limit({ day: '2026-12-24', spent: 75, total: 5000 }), total: 5000, starts: { text: '' } };
    const lost = await run({ ...o, createFails: true });
    expect(lost.error).toBe('MAYBE STARTED: look for "<what changes>" in your crew before you try again. timed out');
    expect((await run(o)).started).toBe(1);
    expect((await run(o)).error).toContain('2 unfinished plus this one need $30.');
    const seen = { code: 'CAP-2', usd: 0, stored: 0, reread: 0, status: 'working', spent: '$0.00' };
    expect((await run({ ...o, starts: { text: `${DAY} a asks\n${DAY} a CAP-2\n${DAY} b asks\n${DAY} b none\n` }, working: 1, threads: [seen] })).started).toBe(1);
  });

  test('the first run counts what the crew already spent, so nothing slips past it', async () => {
    expect((await run({ file: limit(), total: 95 })).error).toContain('$95.00 of $100 spent today');
    expect((await run({ file: limit({ total: 90 }), total: 95 })).started).toBe(1);
  });

  test('a new day starts afresh, and counts what was spent since the last reading', async () => {
    const next = await run({ file: limit({ day: '2026-12-23', spent: 100, total: 5000 }), total: 5012 });
    expect(next.started).toBe(1);
    expect(JSON.parse(next.file!)).toMatchObject({ day: '2026-12-24', spent: 12 });
  });

  test('after days without a start, what a meter noted before the day began is not counted as today\'s, and anything unproven still is', async () => {
    const at = Date.parse('2026-12-28T17:02:00Z'), total = 16336.07;
    const old = { limit_usd: 200, worker_usd: 25, spent: 137.49, day: '2026-12-26', total: 16162.34, day_starts: 5, meter: '/org/meter.json' };
    const noted = (base: number, base_at = '2026-12-28T04:53:38.229Z') => JSON.stringify({ base_at, base: { 'CAP-1': base, 'CAP-2': 1 } });
    const start = (meter?: string, more: object = {}, now = total) => run({ file: JSON.stringify({ ...old, ...more }), total: now, waiting: 2, at, meter });
    const real = await start(noted(16319.38));
    expect(real).toMatchObject({ started: 1, state: { day: '2026-12-28', total } });
    expect(real.state.spent).toBeCloseTo(16.69, 2);
    expect((await run({ file: real.file, total: total + 5, at, meter: noted(total) })).state.spent).toBeCloseTo(21.69, 2);
    const refused = '$173.73 of $200 spent since 05:00 UTC, and 2 unfinished plus this one need $75.';
    for (const meter of [undefined, 'not json', '{}', noted(16319.38, '2026-12-28T05:00:01Z'), noted(16319.38, 'never'), noted(16162), noted(16400)]) {
      expect((await start(meter)).error, meter).toBe('NOT STARTED: ' + refused);
    }
    expect((await start(noted(16319.38), {}, 16319.38 + 190)).error).toContain('$190.00 of $200 spent');
    expect((await start(noted(16319.38), { day: '2026-12-28', spent: 150 }, 16162.34)).error).toContain('$150.00 of $200 spent');
  });

  test('the hourly check looks five minutes before the day starts, so a new day begins at zero', async () => {
    const look = (time: string, more: object = {}) => run({ file: limit({ day_starts: 5, day: '2026-12-23', spent: 60, total: 5000, watch: 'CAP-9', beat: ago(30), born: ago(30), looked: time, ...more }), total: 5040, at: Date.parse(time), args: '{ dir: DIR, hourly: true }', noHourly: true });
    expect((await look('2026-12-24T04:20:00Z')).result.wait).toBe(35 * 60);
    expect((await look('2026-12-24T03:00:00Z')).result.wait).toBe(6900);
    const eve = await look('2026-12-24T04:55:00Z');
    expect(eve).toMatchObject({ result: { wait: 86400 }, state: { day: '2026-12-23', spent: 100 } });
    expect((await run({ file: eve.file, total: 5041, at: Date.parse('2026-12-24T17:00:00Z') })).state).toMatchObject({ day: '2026-12-24', spent: 1 });
  });

  test('the program refuses without a limit, and leaves the file alone when spending can\'t be read', async () => {
    for (const file of [undefined, '{}', '{"limit_usd":0,"worker_usd":10}', '{"limit_usd":100}']) {
      expect(await run({ file, total: 1 })).toMatchObject({ started: 0, error: 'NOT STARTED: no daily limit. Ask the owner for one.' });
    }
    const before = limit({ day: '2026-12-24', spent: 95, total: 5000 });
    expect(await run({ file: before, total: undefined })).toMatchObject({ started: 0, error: "NOT STARTED: today's spending can't be read.", file: before });
    expect((await run({ file: 'not json', total: 1 })).started).toBe(0);
  });

  test('the page says what the program can\'t stop', () => {
    expect(skill).toContain('**What it doesn\'t stop:** workers already running');
    expect(skill).toContain('any thread started without this program');
  });
});

describe('the money check notices waste', () => {
  const ready = (n: number): Item[] => Array.from({ length: n }, () => ({ state: 'ready' }));
  const log = (e: object) => ({ at: new Date(DAY - 6.1 * HOUR).toISOString(), total: 5000, running: 3, ready: 5, ...e });
  const OLD = new Date(DAY - HOUR).toISOString(), BEAT = new Date(DAY - 0.5 * HOUR).toISOString();
  const wasteful = (more: object = {}) => limit({ day: '2026-12-24', spent: 0, total: 5000, repos: ['acme/app'], watch: 'CAP-9', beat: BEAT, born: BEAT, log: [log({})], ...more });
  const HOURLY = '{ dir: DIR, hourly: true }';

  test('a growing pile is told first, with its dollars and the fix, and the worker still starts', async () => {
    const r = await run({ file: wasteful(), total: 5030, prs: ready(12) });
    expect(r).toMatchObject({ started: 1, error: '' });
    expect(r.result.money_check).toEqual([
      '$30.00 went out in 6.1 hours while the finished changes that wait grew from 5 to 12 (CAP-3). Way out: start nothing new, test the waiting changes together in one run, and land each on the run it has when nothing new touches its files.',
      "Still so in an hour: no new workers until it's better.",
    ]);
  });

  test('still there an hour later, no worker starts, and it starts again once the pile is down', async () => {
    const file = wasteful({ found: { pile: OLD } });
    const r = await run({ file, total: 5030, prs: ready(12) });
    expect(r.started).toBe(0);
    expect(r.error).toStartWith('NOT STARTED: $30.00 went out');
    const better = await run({ file: r.file, total: 5030, prs: ready(4) });
    expect(better.started).toBe(1);
    expect(better.state.found).toEqual({});
  });

  test('an exception starts it anyway', async () => {
    const r = await run({ file: wasteful({ found: { pile: OLD } }), total: 5030, prs: ready(12), args: "{ dir: DIR, worker, exception: 'the release is stuck' }" });
    expect(r).toMatchObject({ started: 1, error: '' });
  });

  test('an exception doesn\'t get past the daily limit', async () => {
    expect((await run({ file: wasteful(), total: 5095, prs: [], args: "{ dir: DIR, worker, exception: 'x' }" })).started).toBe(0);
  });

  test('a pile that shrinks, or one that cost little, is no signal', async () => {
    expect((await run({ file: wasteful({ log: [log({ ready: 20 })], found: { pile: OLD } }), total: 5030, prs: ready(12) })).result.money_check).toBeUndefined();
    expect((await run({ file: wasteful({ found: { pile: OLD } }), total: 5010, prs: ready(12) })).started).toBe(1);
  });

  const snapshot = (hours: number, threads: object = { 'CAP-4': [0, 0, 0, 0] }) => ({ seen: { at: ago(hours), threads } });

  test('storing long conversations again is told, then stops new workers while it goes on', async () => {
    const cold = { code: 'CAP-4', usd: 30, stored: 4_000_000, reread: 1_000_000 };
    const told = await run({ file: wasteful(snapshot(5)), total: 5010, threads: [cold] });
    expect(told.started).toBe(1);
    expect(told.result.money_check[0]).toStartWith('$29.41 in 5.0 hours went into storing long conversations again (CAP-4). Way out: ');
    expect(told.state.seen.at).toBe(new Date(DAY).toISOString());
    const goesOn = await run({ file: told.file, total: 5015, at: DAY + HOUR, threads: [{ ...cold, usd: 36, stored: 4_800_000 }] });
    expect(goesOn.started).toBe(0);
    expect(goesOn.error).toStartWith('NOT STARTED: $6.00 in 1.0 hours went into storing');
    const fixed = await run({ file: told.file, total: 5015, at: DAY + HOUR, threads: [{ ...cold, usd: 36, stored: 4_100_000, reread: 30_000_000 }] });
    expect(fixed.started).toBe(1);
    expect(fixed.state.found).toEqual({});
  });

  test('a thread that works through a long conversation, a new one, or an old snapshot is no signal', async () => {
    const warm = { code: 'CAP-4', usd: 60, stored: 1_000_000, reread: 30_000_000, written: 200_000 };
    expect((await run({ file: wasteful(snapshot(5)), total: 5010, threads: [warm] })).result.money_check).toBeUndefined();
    const cold = { code: 'CAP-4', usd: 60, stored: 4_000_000, reread: 0 };
    expect((await run({ file: wasteful(snapshot(5, {})), total: 5010, threads: [cold] })).result.money_check).toBeUndefined();
    const stale = await run({ file: wasteful(snapshot(20)), total: 5010, threads: [cold] });
    expect(stale.result.money_check).toBeUndefined();
    expect(stale.state.seen.at).toBe(new Date(DAY).toISOString());
  });

  test('changes tested again and again are told with the money and the threads; the first runs and small numbers are work', async () => {
    const threads = [{ code: 'CAP-4', usd: 1, stored: 0, reread: 1, prs: [7] }];
    const at = (tested: string, merged = 2) => run({ file: wasteful(), total: 5030, threads, merged, tested });
    const r = await at('50 15 acme/app#7 acme/app#8');
    expect(r.started).toBe(1);
    expect(r.result.money_check[0]).toStartWith('$30.00 went out in 6.1 hours and 2 landed, while changes were tested again 35 times (most: CAP-4, acme/app#8). Way out: ');
    expect(r.state.found).toHaveProperty('churn');
    for (const [tested, merged] of [['50 21 acme/app#7', 0], ['50 15 acme/app#7', 4], ['', 2]] as const) expect((await at(tested, merged)).state.found, tested).toEqual({});
  });

  test('nothing landed is one line at the next worker start, and wakes nobody', async () => {
    const start = await run({ file: wasteful(), total: 5030, merged: 0 });
    expect(start.started).toBe(1);
    expect(start.result.money_check).toEqual(['$30.00 went out in 6.1 hours and nothing landed.']);
    expect((await run({ file: wasteful(), total: 5030, merged: 0, working: 1, waiting: 1, args: HOURLY })).messages).toEqual([]);
  });

  test('while all is well a start returns the new thread and nothing else, and the hourly run is silent', async () => {
    expect((await run({ file: wasteful(), total: 5001 })).result).toEqual({ threads: [{ code: 'CAP-2' }] });
    const hour = await run({ file: wasteful(), total: 5001, working: 1, waiting: 1, args: HOURLY });
    expect(hour).toMatchObject({ messages: [], hourly: [], archived: [] });
    expect(hour.result).toEqual({ wait: 3600 });
  });

  test('what it can\'t read never stops a start', async () => {
    const r = await run({ file: wasteful({ found: { pile: OLD, nothing: OLD } }), total: 5030, prs: 'unreadable', merged: 'unreadable' });
    expect(r).toMatchObject({ started: 1, error: '' });
    expect(r.result.money_check).toBeUndefined();
  });

  test('the first start creates one hourly check on a small machine; the next ones leave it alone', async () => {
    const first = await run({ file: limit({ total: 5000 }), total: 5000 });
    expect(first.hourly).toHaveLength(1);
    expect(first.hourly[0]).toMatchObject({ machine_size: 'small', model: { reasoning_mode: 'low' } });
    expect(first.state).toMatchObject({ watch: 'CAP-9', asleep: false });
    const second = await run({ file: first.file, total: 5001, waiting: 1, at: DAY + HOUR });
    expect(second.hourly).toHaveLength(0);
    expect(second.state.log.at(-1).running).toBe(0);
  });

  test('a check that has gone silent still isn\'t counted as a worker', async () => {
    // $200 a day, $35 a worker, five unfinished threads, one of them the check, silent for four hours.
    const start = (total: number, status?: string) => run({
      file: limit({ limit_usd: 200, worker_usd: 35, day: '2026-12-24', spent: 0, total: 5000, watch: 'CAP-9', beat: ago(4.3), born: ago(19) }),
      total, working: 1, waiting: 4, threads: status ? [{ code: 'CAP-9', usd: 0.1, stored: 1000, reread: 0, status }] : [],
    });
    expect((await start(5025, 'waiting')).started).toBe(1);
    expect((await start(5040, 'waiting')).error).toContain('$40.00 of $200 spent today (UTC), and 4 unfinished plus this one need $175.');
    for (const gone of ['idle', undefined]) expect((await start(5025, gone)).error).toContain('5 unfinished plus this one need $210.');
  });

  test('a sleeping check is woken, a silent or missing one replaced, a switched off one left off', async () => {
    const asleep = await run({ file: wasteful({ asleep: true, beat: '2026-12-20T00:00:00Z' }), total: 5000 });
    expect(asleep.hourly).toHaveLength(0);
    expect(asleep.messages).toMatchObject([{ to: 'CAP-9', no_reply: true }]);
    expect(asleep.state.asleep).toBe(false);
    expect((await run({ file: wasteful({ asleep: true }), total: 5000, asleepThreadGone: true })).hourly).toHaveLength(1);
    const silent = await run({ file: wasteful({ beat: new Date(DAY - 4 * HOUR).toISOString() }), total: 5000 });
    expect(silent.hourly).toHaveLength(1);
    expect(silent.archived).toEqual(['CAP-9']);
    expect((await run({ file: wasteful({ born: undefined }), total: 5000 })).archived).toEqual(['CAP-9']);
    const off = await run({ file: wasteful({ watch: 'off' }), total: 5000 });
    expect(off).toMatchObject({ started: 1, hourly: [], messages: [] });
    expect(off.result.money_check).toBeUndefined();
  });

  test('a check that can\'t be created is said out loud, and the worker still starts', async () => {
    const r = await run({ file: limit({ total: 5000 }), total: 5000, noHourly: true });
    expect(r).toMatchObject({ started: 1, error: '' });
    expect(r.result.money_check.join()).toContain('The hourly money check is OFF');
  });

  test('the hourly run tells the Captain when a signal begins, never again while it lasts, keeps one alarm, and sleeps when nothing runs', async () => {
    const r = await run({ file: wasteful(), total: 5030, working: 1, waiting: 2, prs: ready(12), args: HOURLY });
    expect(r.started).toBe(0);
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({ to: 'CAP-1' });
    expect(r.messages[0].text).toContain('$30.00 went out');
    expect(r.messages[0].text.split('\n')).toHaveLength(2);
    expect(r.cancelled).toEqual(['op:old']);
    expect(r.result).toEqual({ wait: 3600 });
    const again = await run({ file: r.file, total: 5031, working: 1, waiting: 2, prs: ready(12), args: HOURLY, at: DAY + HOUR });
    expect(again.messages).toHaveLength(0);
    const idle = await run({ file: r.file, total: 5031, working: 1, args: HOURLY });
    expect(idle.result.wait).toBe(5 * 3600 + 55 * 60);
    expect(idle.state.asleep).toBe(true);
    expect((await run({ file: r.file, total: undefined, args: HOURLY })).result.wait).toBe(3600);
  });

  const calm = limit({ day: '2026-12-24', spent: 0, total: 5000, watch: 'CAP-9', beat: BEAT, born: BEAT, log: [] });

  test('a worker that rested is woken by a message: the check is still awake and sees it', async () => {
    const at = (hours: number, more: Partial<Run>, active: string, file = calm) => run({ file, total: 5000, args: HOURLY, at: DAY + hours * HOUR, threads: [
      { code: 'CAP-9', usd: 0.1, stored: 1000, reread: 0, active: new Date(DAY + hours * HOUR).toISOString() },
      { code: 'CAP-4', usd: 5, stored: 1000, reread: 0, active },
    ], ...more });
    const rests = await at(0, { waiting: 1 }, ago(0.1));
    expect(rests).toMatchObject({ result: { wait: 3600 }, state: { asleep: false } });
    const works = await at(1, { waiting: 1, working: 1, total: 5120 }, ago(-0.9), rests.file);
    expect(works.result).toMatchObject({ wait: 3600, tell: expect.stringContaining('used up today\'s limit') });
    const day = await at(26, {}, ago(-1.5), works.file);
    expect(day).toMatchObject({ result: { wait: 3 * 3600 + 55 * 60 }, state: { asleep: true } });
    expect((await at(0, { prs: 'unreadable' }, ago(0.1))).result.wait).toBe(3600);
  });

  test('the owner hears it once when starts stop, in plain words with the dollars and what to do', async () => {
    const begins = await run({ file: wasteful(), total: 5030, working: 2, prs: ready(12), args: HOURLY });
    expect(begins.result.tell).toBeUndefined();
    const stops = await run({ file: begins.file, total: 5031, working: 2, prs: ready(12), args: HOURLY, at: DAY + HOUR });
    expect(stops.result.tell).toBe(`<@user_1> Your crew "Acme" may be wasting money. It spent $31 in the last 7 hours ($4 an hour) and landed 1 change, while finished changes that wait grew from 5 to 12.

I've stopped new workers until that's better. Running work goes on.

My advice: leave it stopped. If you want it to go on anyway, tell the Captain.`);
    const lasts = await run({ file: stops.file, total: 5032, working: 2, prs: ready(12), args: HOURLY, at: DAY + 2 * HOUR });
    expect(lasts.result.tell).toBeUndefined();
    const back = JSON.stringify({ ...stops.state, stopped: false });
    expect((await run({ file: back, total: 5032, working: 2, prs: ready(12), args: HOURLY, at: DAY + 3 * HOUR })).result.tell).toBeUndefined();
  });

  test('the owner hears once a day that the limit is used up while workers run', async () => {
    const file = wasteful({ log: [] });
    const r = await run({ file, total: 5101, working: 3, args: HOURLY });
    expect(r.result.tell).toStartWith('<@user_1> Your crew "Acme" has used up today\'s limit: $101 of $100, with 2 workers still running.');
    expect((await run({ file: r.file, total: 5102, working: 3, args: HOURLY, at: DAY + HOUR })).result.tell).toBeUndefined();
    expect((await run({ file, total: 5101, working: 1, args: HOURLY })).result.tell).toBeUndefined();
  });

  test('the hourly thread hands over to a fresh one after a day, or once a run costs half as much again as its first', async () => {
    const hour = (more: object, stored = 100_000) => run({ file: wasteful(more), total: 5001, working: 1, waiting: 1, args: HOURLY, threads: [{ code: 'CAP-9', usd: 0.1, stored, reread: 0 }] });
    const old = await hour({ watch: 'CAP-8', born: ago(24) });
    expect(old).toMatchObject({ archived: ['CAP-8'], state: { watch: 'CAP-9', born: ago(0), runs: null } });
    expect(old.hourly).toHaveLength(1);
    expect((await hour({})).state.runs).toEqual({ sofar: 125_000, first: 0 });
    expect((await hour({ runs: { sofar: 25_000, first: 0 } })).state.runs).toEqual({ sofar: 125_000, first: 100_000 });
    expect((await hour({ runs: { sofar: 25_000, first: 80_000 } })).hourly).toHaveLength(0);
    expect((await hour({ runs: { sofar: 25_000, first: 60_000 } })).archived).toEqual(['CAP-9']);
  });

  test('the hourly thread\'s own program runs the check, and sets an alarm even when the check breaks', async () => {
    const { hourly } = await run({ file: limit({ total: 5000 }), total: 5000 });
    const own = hourly[0].prompt.match(/```js\n([^]*?)\n```/)![1];
    for (const [output, seconds] of [['return { wait: args.hourly && args.dir ? 77 : 0 };', 77], ['throw new Error("broken")', 3600]] as const) {
      const waits: any[] = [];
      await new AsyncFunction('tools', 'now', 'waitFor', 'console', own)({ capy: { bash: async () => ({ output }) } }, async () => DAY, async (a: any) => waits.push(a), { log() {} });
      expect(waits).toEqual([{ timeout_seconds: seconds }]);
    }
    const waits: any[] = [], printed: string[] = [];
    await new AsyncFunction('tools', 'now', 'waitFor', 'console', own)({ capy: { bash: async () => ({ output: 'return { wait: 60, tell: "hello" };' }) } }, async () => DAY, async (a: any) => waits.push(a), { log: (x: string) => printed.push(x) });
    expect(waits).toEqual([]);
    expect(printed).toEqual(['{"wait":60,"tell":"hello"}']);
    expect(hourly[0].prompt).toContain('word for word and with nothing added');
  });

  const roots: string[] = [];
  afterAll(() => roots.forEach(r => fs.rmSync(r, { recursive: true, force: true })));
  const drives = (...crews: string[]) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'two-bosses-'));
    roots.push(root);
    for (const d of crews) fs.mkdirSync(path.join(root, d));
    return (crew: string) => path.join(root, crew);
  };
  const heard = (n: number, id: string | null, text: string, hours = 20) => Array.from({ length: n }, (_, i): Heard => ({ source: 'user', text, createdAt: new Date(DAY - (hours - i / 2) * HOUR).toISOString(), ...(id ? { sender: { id } } : {}) }));
  const said = (n: number, to: string, text: string): Heard[] => heard(n, null, '').map((m, i) => {
    const input = { text: JSON.stringify({ to, text }) };
    return i % 2 ? { ...m, source: 'tool', tool: 'message_agent', input } : { ...m, source: 'tool', tool: 'execute', calls: [{ tool: 'message_agent', input }] };
  });
  const by = (...m: Heard[][]) => m.flat().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ask = 'Two changes for tonight.\n\n- **Move the release** to 20:00.', report = 'The release is out since 20:00, and all tests passed.';

  test('two Captains that both give orders are told to the owner once, in plain words, and nothing stops', async () => {
    const at = drives('captain-acme', 'captain-other', 'user-owner');
    const o = { file: calm, total: 5000, working: 2, args: HOURLY, drive: at('captain-acme'), heard: by(heard(25, 'jam_b', 'Please check the invoice page.'), heard(30, 'jam_a', ask)) };
    const r = await run(o);
    expect(r.result.tell).toBe(`<@user_1> Your crew "Acme" takes orders from two agents: "Planner" (CAP-A, 30 requests in the last 24 hours) and "Office" (CAP-B, 25 requests in the last 24 hours). When those two want different things, it can't know which one to follow, and work gets done twice or thrown away.

I've stopped nothing.

My advice: choose one of the two to give the orders, and tell the other to go through it. If more of your crews hear from both, one choice settles it for all of them. I won't bring these two up again.`);
    expect(r).toMatchObject({ messages: [], archived: [] });
    expect((await run({ file: r.file, total: 5000, working: 1 })).started).toBe(1);
    const nextHour = await run({ ...o, file: r.file, at: DAY + HOUR });
    expect(nextHour).toMatchObject({ looks: 0, result: { wait: 3600 } });
    const nextDay = await run({ ...o, file: JSON.stringify({ ...r.state, looked: ago(24) }) });
    expect(nextDay.looks).toBeGreaterThan(8);
    expect(nextDay.result.tell).toBeUndefined();
    expect((await run({ ...o, drive: at('captain-other') })).result.tell).toBeUndefined();
    expect(fs.readFileSync(path.join(at('user-owner'), 'two-bosses.txt'), 'utf8')).toBe('CAP-A+CAP-B\n');
    expect((await run({ ...o, drive: at('captain-other'), heard: by(heard(30, 'jam_a', ask), heard(25, 'jam_c', ask)) })).result.tell).toContain('"Billing"');
  });

  test('without a Drive of the owner, the crew remembers the two itself', async () => {
    const o = { file: calm, total: 5000, working: 2, args: HOURLY, drive: drives('captain-acme')('captain-acme'), heard: by(heard(25, 'jam_b', ask), heard(30, 'jam_a', ask)) };
    expect((await run(o)).result.tell).toBeDefined();
    expect((await run(o)).result.tell).toBeUndefined();
  });

  test('reports, answers, own workers, the person, scheduled wakes and old orders are no second boss', async () => {
    const quiet = async (...second: Heard[][]) => {
      const r = await run({ file: calm, total: 5000, working: 2, args: HOURLY, drive: drives('captain-acme')('captain-acme'), heard: by(heard(30, 'jam_a', ask), ...second) });
      expect(r.looks).toBeGreaterThan(8);
      expect(r.result).toEqual({ wait: 3600 });
    };
    await quiet();
    await quiet(heard(35, 'jam_b', report));
    await quiet(heard(19, 'jam_b', ask));
    await quiet(heard(30, 'jam_worker', ask));
    await quiet(heard(30, null, ask));
    await quiet(heard(12, 'jam_b', ask), heard(20, 'jam_b', ask, 40));
    await quiet(heard(25, 'jam_b', ask), said(13, 'CAP-B', ask), said(12, 'office', ask));
  });

  test('a Captain that answers its boss still has two, and a day that can\'t be read stays silent', async () => {
    const o = { file: calm, total: 5000, working: 2, args: HOURLY, drive: drives('captain-acme')('captain-acme') };
    expect((await run({ ...o, heard: 'unreadable' })).result).toEqual({ wait: 3600 });
    expect((await run({ ...o, heard: by(heard(30, 'jam_a', ask), heard(25, 'jam_b', ask), said(30, 'CAP-B', report), said(24, 'CAP-B', ask)) })).result.tell).toContain('"Office"');
  });

  test('the hourly thread waits for a Drive that is still loading, and gives up after a while', async () => {
    const { hourly } = await run({ file: limit({ total: 5000 }), total: 5000 });
    const own = hourly[0].prompt.match(/```js\n([^]*?)\n```/)![1];
    const wake = async (refusals: number, sleepRefused = false) => {
      const waits: any[] = [], printed: string[] = [], slept: unknown[] = [];
      const bash = async ({ command }: { command: string }) => {
        if (command.startsWith('sleep') && !sleepRefused) { slept.push(command); return { output: '' }; }
        if (command.startsWith('sleep') || refusals-- > 0) throw new Error('Not run: still syncing');
        return { output: 'return { wait: 77 };' };
      };
      await new AsyncFunction('tools', 'now', 'waitFor', 'console', 'sleep', own)({ capy: { bash } }, async () => DAY, async (a: any) => waits.push(a), { log: (x: string) => printed.push(x) }, async (ms: number) => { slept.push(ms); });
      return { waits, slept, printed: printed.join() };
    };
    expect(await wake(2)).toEqual({ waits: [{ timeout_seconds: 77 }], slept: ['sleep 20', 'sleep 20'], printed: '{"wait":77}' });
    expect(await wake(1, true)).toMatchObject({ waits: [{ timeout_seconds: 77 }], slept: [3000] });
    const never = await wake(99);
    expect(never).toMatchObject({ waits: [{ timeout_seconds: 3600 }], slept: Array(5).fill('sleep 20') });
    expect(never.printed).toContain('still syncing');
  });

  test('looking changes nothing, and a missing check starts nothing', async () => {
    const file = wasteful();
    const look = await run({ file, total: 5030, prs: ready(12), args: '{ dir: DIR }' });
    expect(look).toMatchObject({ started: 0, error: '', file, messages: [], hourly: [] });
    expect(Object.keys(look.result.signals)).toContain('pile');
    expect(await run({ file, total: 5000, check: '' })).toMatchObject({ started: 0, error: 'NOT STARTED: the money check is missing.' });
  });
});

describe('the pages around it', () => {
  const PAGES = ['captain/SKILL.md', 'crew/docs/captain.md', 'crew/docs/recommended-harness.md', 'crew/README.md', 'capy/README.md', 'capy/skill/gstack/SKILL.md', 'capy/skill/gstack/captain.md', 'capy/skill/gstack/lane-card.md', 'capy/skill/gstack/factory.md', 'docs/skills.md', 'docs/unattended.md', 'docs/ship-policy.md', 'README.md'];

  test('the token and age flags the money check replaces are gone', () => {
    for (const f of ['bin/gstack-runaway', 'lib/runaway.ts']) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(false);
  });

  test('none still says a worker never merges, or asks for a READY form', () => {
    for (const f of PAGES) {
      expect(flat(f), f).not.toMatch(/lanes? never merges?\b(?! main)|lanes own their PRs and never merge|the controller merges|threads never merge on their own|merging is the controller's act|wake captains for `?READY|READY contract/i);
      expect(flat(f), f).not.toContain('captain/templates');
    }
  });

  test('crew/docs/captain.md keeps the sections tools point at, and its links resolve', () => {
    const doc = read('crew/docs/captain.md');
    for (const h of ['Direct land', 'Drain the queue', 'Merge trains', 'No orphaned work', 'Plan before build', 'Contributions from outside the crew', 'The daily flaky pass']) expect(doc).toContain(`\n## ${h}\n`);
    const links = [...doc.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map(m => m[1]!).filter(l => !/^https?:/.test(l));
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect(fs.existsSync(path.resolve(ROOT, 'crew', 'docs', l)), l).toBe(true);
    for (const f of ['README.md', 'docs/skills.md', 'SKILL.md.tmpl', 'docs/PROJECT_STRUCTURE.md']) expect(read(f), f).toMatch(/\/captain\b/);
  });

  test('the lane start card cites real SKILL.md sections and keeps the tool parameters', () => {
    const card = read('capy/skill/gstack/lane-card.md');
    const headings = new Set([...read('capy/skill/gstack/SKILL.md').matchAll(/^## (.+)$/gm)].map(m => m[1]));
    const cited = [...card.matchAll(/§ "([^"]+)"/g)].map(m => m[1]);
    expect(cited).toContain('Unattended runs for a parent agent');
    expect(cited.filter(h => !headings.has(h!))).toEqual([]);
    expect(Buffer.byteLength(card)).toBeLessThanOrEqual(6200);
    for (const entry of ['tools.issue.read({ issue })', 'tools.issue.update({ link })', 'tools.subagent.create({ tasks })', 'tools.drive.history({ location })']) expect(card, entry).toContain(entry);
  });

  test('a pull request still names what was not verified, and triage still runs under a bot identity', () => {
    expect(flat('capy/skill/gstack/captain.md')).toContain('`Unverified:` (each claim you did not check yourself and why, or `none`)');
    expect(flat('docs/triage.md')).toContain('gh api user --jq .type');
  });

  test('no page lets an outside pull request merge directly', () => {
    for (const rel of ['CONTRIBUTING.md', 'crew/docs/captain.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/review-policy.md']) {
      expect(flat(rel), rel).not.toMatch(/docs-only PR for people merges as it is|unless it changes only docs people read|Narrow exceptions apply only to explicitly trusted maintainers|direct merges happen only for explicitly trusted maintainers|other than docs-only PRs for people|git fetch origin \+pull\/<n>\/head:refs\/contrib\/<n>/i);
      expect(flat(rel), rel).toMatch(/human maintainer/i);
    }
  });
});
