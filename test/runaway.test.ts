/**
 * gstack-runaway (/runaway-stopper, org rule R70): find runaway threads and subagents from host data,
 * read-only. Fixtures are shaped like tools.thread.get / tools.subagent.list / transcript items.
 * FOUN4 is a 7-row subset of FOUN-4's 325 subagents, with its real 2026-11-03 totals (6.89B, Subagent 40 at 485M).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-runaway');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runaway-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const NOW = '2026-11-03T22:00:00Z';
const run = (...args: string[]) => {
  const r = spawnSync(BIN, args, { encoding: 'utf8', timeout: 30_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const write = (name: string, value: unknown) => { const f = path.join(tmp, name); fs.writeFileSync(f, JSON.stringify(value)); return f; };
const task = (n: number, title: string, tokens: number, status = 'done') => ({ label: 'Subagent ' + n, title, status, cost: { credits: tokens / 3000, tokens } });

const FOUN4 = {
  code: 'FOUN-4', status: 'waiting', created_at: '2026-10-21T19:00:59.514Z', updated_at: '2026-11-03T21:27:09.192Z',
  cost: { credits: 2298258.99, tokens: 6889624959 }, tasks_total: 325,
  tasks: [
    task(40, 'Run /ship on PR #442 (careless margin)', 484697736),
    task(55, 'Fix #13 gates on sys/bite', 344437575),
    task(126, 'Targeted money reader on PR #501 HEAD 15438a14', 363426),
    task(127, 'Targeted money reader on PR #501 at df8c3fcb (rules 55)', 559678),
    task(129, 'Targeted money reader on PR #501 at af8b235a', 540450),
    task(130, 'Targeted money reader at 21ef9cf2 (#501 rules 57)', 531872),
    task(132, 'Targeted money reader on #501 at 7ed85c37', 374220),
  ],
};
const FOUN4_STANDING = { ...FOUN4, standing: true, pull_requests: [], pull_requests_total: 0 };

describe('gstack-runaway scan', () => {
  test('FOUN-4: own tokens and age rotate, the reused /ship subagent is flagged, review rounds counted per PR', () => {
    const crew = run('scan', '--thread', write('foun4-crew.json', FOUN4), '--now', NOW).out;
    expect(crew).not.toContain('ROTATE');
    expect(crew).toContain('FLAG: CHECK_IN own_tokens 6.06B > 500M (upper bound)');
    const r = run('scan', '--thread', write('foun4.json', FOUN4_STANDING), '--now', NOW);
    expect(r.code).toBe(0);
    expect(r.out).toContain('RUNAWAY: thread=FOUN-4 verdict=ROTATE');
    expect(r.out).toMatch(/own=6\.06B\(upper\)/);
    expect(r.out).toContain('FLAG: ROTATE own_tokens 6.06B > 250M (upper bound)');
    expect(r.out).toMatch(/FLAG: ROTATE age 13\.1d > 3d and active/);
    expect(r.out).toContain('FLAG: LOOK subagent 40 "Run /ship on PR #442 (careless margin)" 485M > 50M (done)');
    expect(r.out).toContain('FLAG: WARN review_rounds 5 on #501 > 2');
    expect(r.out).toContain('review_subagents=5(unattributed 0)');
  });

  test('review titles without a PR number are counted but never attributed; @<sha> names a head', () => {
    const doc = { code: 'FOUN-71', status: 'idle', created_at: '2026-11-03T02:00:00Z', cost: { tokens: 50e6 }, tasks: [
      task(33, 'Cold read A @dc982c25 (poach_fail_1) #526', 1e5), task(65, 'Cold reader A at e2efb180 #526', 1e5),
      task(90, 'cold read A m6 w3m6c', 1e5), task(91, 'cold read B m6 w3m6c', 1e5), task(89, 'ship docs audit w3', 1e5)] };
    const r = run('scan', '--thread', write('unattr.json', doc), '--now', NOW);
    expect(r.out).toContain('max_rounds=2(#526) review_subagents=4(unattributed 2)');
    expect(r.out).not.toContain('review_rounds');
  });

  test('DEFER holds a rotation and a stop of the mid-/ship subagent itself; stopping another subagent goes ahead', () => {
    const doc = { code: 'GSTA-9', status: 'working', created_at: '2026-11-03T10:00:00Z', cost: { tokens: 300e6 }, standing: true, pull_requests: [],
      tasks: [task(3, 'gate fix lane', 150e6, 'idle'), task(4, 'ship 1 outside-voice (#535)', 2e6, 'working')] };
    const other = run('scan', '--thread', write('defer.json', doc), '--now', NOW);
    expect(other.out).toContain('verdict=STOP');
    expect(other.out).toContain('FLAG: STOP subagent 3 "gate fix lane" 150M > 50M (idle)');
    expect(other.out).not.toContain('DEFER:');
    const self = { ...doc, tasks: [task(5, 'ship #4001 at abc1234 q7x2', 140e6, 'working')] };
    const s = run('scan', '--thread', write('defer-self.json', self), '--now', NOW);
    expect(s.out).toContain('verdict=DEFER');
    expect(s.out).toContain('DEFER: mid-ship or mid-merge: 5 "ship #4001 at abc1234 q7x2" working');
    const rot = { ...doc, created_at: '2026-10-25T00:00:00Z', tasks: [task(4, 'ship 1 outside-voice (#535)', 2e6, 'working')] };
    expect(run('scan', '--thread', write('defer-rot.json', rot), '--now', NOW).out).toContain('verdict=DEFER');
    const watcher = { ...rot, tasks: [task(6, 'pregate watcher', 1e6, 'waiting')] };
    expect(run('scan', '--thread', write('defer-wait.json', watcher), '--now', NOW).out).toContain('verdict=ROTATE');
    const waitingShip = { ...doc, tasks: [task(7, 'ship #4001 at abc1234 q7x2', 150e6, 'waiting')] };
    expect(run('scan', '--thread', write('defer-wship.json', waitingShip), '--now', NOW).out).toContain('verdict=DEFER');
    const parent = { ...doc, tasks: [{ path: '1', title: 'Implement feature', status: 'working', cost: { tokens: 150e6 } }, { path: '1.1', title: 'ship #4001', status: 'working', cost: { tokens: 10e6 } }] };
    expect(run('scan', '--thread', write('defer-parent.json', parent), '--now', NOW).out).toContain('verdict=DEFER');
  });

  test('active means working, waiting, or a turn in the last 24 hours; an old quiet thread is not rotated', () => {
    const base = { code: 'HARN-11', created_at: '2026-10-25T00:00:00Z', cost: { tokens: 10e6 }, tasks: [], standing: true, pull_requests: [] };
    const idleRecent = run('scan', '--thread', write('idle-recent.json', { ...base, status: 'idle', updated_at: '2026-11-03T21:50:00Z' }), '--now', NOW);
    expect(idleRecent.out).toContain('active=yes');
    expect(idleRecent.out).toContain('FLAG: ROTATE age 9.9d > 3d and active');
    const quiet = run('scan', '--thread', write('quiet.json', { ...base, status: 'idle', updated_at: '2026-10-30T00:00:00Z' }), '--now', NOW);
    expect(quiet.out).toContain('verdict=OK');
    expect(quiet.out).toContain('active=no');
  });

  test('a Captain is measured with the same numbers and reported, never rotated', () => {
    const cap = { code: 'GSTA-36', status: 'waiting', created_at: '2026-10-16T00:00:00Z', cost: { tokens: 3.9e9 }, tasks: [], captain_thread: {} };
    const r = run('scan', '--thread', write('captain.json', cap), '--now', NOW);
    expect(r.out).toContain('verdict=REPORT captain=yes');
    expect(r.out).not.toContain('FLAG: ROTATE');
    expect(r.out).toContain('FLAG: REPORT own_tokens 3.90B > 250M');
  });

  test('empty-wake rate: turns whose only calls are status reads, waits and end_turn', () => {
    const at = (m: number) => new Date(Date.parse('2026-11-03T12:00:00Z') + m * 60_000).toISOString();
    const items: unknown[] = [];
    for (let k = 0; k < 30; k++) {
      const t = k * 10;
      if (k % 3 === 0) items.push({ source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }, { tool: 'edit' }], createdAt: at(t) });
      else items.push({ source: 'tool', tool: 'execute', calls: [{ tool: 'subagent_list' }], createdAt: at(t) });
      items.push({ source: 'tool', tool: k % 2 ? 'end_turn' : 'wait', createdAt: at(t + 1) });
    }
    items.push({ source: 'tool', tool: 'message_agent', input: { text: '{"state":"working","text":"x"}' }, createdAt: at(400) });
    items.push({ source: 'tool', tool: 'message_agent', input: { text: '{"state":"final","text":"done"}' }, createdAt: at(401) });
    const doc = { code: 'FOUN-71', status: 'idle', created_at: '2026-11-03T02:00:00Z', updated_at: at(401), cost: { tokens: 50e6 }, tasks: [] };
    const r = run('scan', '--thread', write('ew.json', doc), '--events', write('ew.events.json', { items, cursor: null }), '--now', NOW);
    expect(r.out).toContain('empty_wake=65%/31');
    expect(r.out).toContain('FLAG: WARN empty_wake 65% of 31 turns > 25%');
  });

  // Value: protects=each wake carries its price and cache state, so the report says what cold starts and empty wakes cost (GST-2770);
  //   fails_when=a wake after more than 300 s of quiet is priced warm, a send counts as empty, or silence inside a turn hides a cold
  //   start; seam=wakes() through gstack-runaway scan --wakes
  test('wakes are priced in warm calls: a start after 300 s of quiet pays a cold first call, and so does a call after silence mid-turn', () => {
    const t = (s: number) => new Date(Date.parse('2026-11-06T12:00:00Z') + s * 1000).toISOString();
    const items = [
      { source: 'user', createdAt: t(0) }, { source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }, { tool: 'edit' }], createdAt: t(5) }, { source: 'tool', tool: 'end_turn', createdAt: t(10) },
      { source: 'user', createdAt: t(610) }, { source: 'tool', tool: 'message_agent', state: 'working', to: true, createdAt: t(615) }, { source: 'tool', tool: 'end_turn', createdAt: t(620) },
      { source: 'user', createdAt: t(680) }, { source: 'tool', tool: 'message_agent', state: 'working', createdAt: t(685) }, { source: 'tool', tool: 'end_turn', createdAt: t(690) },
      { source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }], createdAt: t(1100) }, { source: 'tool', tool: 'end_turn', createdAt: t(1105) },
      { source: 'user', createdAt: t(1200) }, { source: 'tool', tool: 'execute', calls: [{ tool: 'edit' }], createdAt: t(1205) }, { source: 'tool', tool: 'end_turn', createdAt: t(1600) },
    ];
    const doc = { code: 'GSTA-996', status: 'idle', created_at: '2026-11-06T02:00:00Z', cost: { tokens: 1e6 }, tasks: [], events: items };
    const f = write('priced.thread.json', doc);
    const out = run('scan', '--thread', f, '--now', NOW, '--wakes').out;
    expect(out).toContain('wakes=6 cold_wakes=50% empty_wakes=33% cold_extra_spend=85% empty_spend=33%');
    expect(out).toContain('WAKE: thread=GSTA-996 start=' + t(0) + ' idle_s=unknown cache=warm calls=2 cold_calls=0 empty=no cost=2.0');
    expect(out).toContain('WAKE: thread=GSTA-996 start=' + t(610) + ' idle_s=600 cache=cold calls=2 cold_calls=1 empty=no cost=20.4');
    expect(out).toContain('WAKE: thread=GSTA-996 start=' + t(680) + ' idle_s=60 cache=warm calls=2 cold_calls=0 empty=yes cost=2.0');
    expect(out).toContain('WAKE: thread=GSTA-996 start=' + t(1100) + ' idle_s=410 cache=cold calls=2 cold_calls=1 empty=no cost=20.4');
    expect(out).toContain('WAKE: thread=GSTA-996 start=' + t(1600) + ' idle_s=395 cache=cold calls=1 cold_calls=1 empty=yes cost=19.4');
    expect(run('scan', '--thread', f, '--now', NOW).out).not.toContain('WAKE:');
    const long = [{ source: 'user', createdAt: t(0) }, { source: 'tool', tool: 'execute', calls: [{ tool: 'bash', durationMs: 5000 }], createdAt: t(10) },
      { source: 'tool', tool: 'execute', calls: [{ tool: 'subagent_list', durationMs: 590_000 }], createdAt: t(610) }, { source: 'tool', tool: 'end_turn', createdAt: t(620) }];
    const ran = run('scan', '--thread', write('long.thread.json', { ...doc, events: [] }), '--events', write('long.events.json', { transcript: { items: long } }), '--now', NOW, '--wakes').out;
    expect(ran).toContain('wakes=1 cold_wakes=0% empty_wakes=0% cold_extra_spend=86% empty_spend=0%');
    expect(ran).toContain('idle_s=unknown cache=warm calls=3 cold_calls=1 empty=no cost=21.4');
    const queued = [{ source: 'tool', tool: 'end_turn', createdAt: t(0) },
      { source: 'user', createdAt: t(600) }, { source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }], createdAt: t(1200) }, { source: 'tool', tool: 'end_turn', createdAt: t(1206) },
      { source: 'user', createdAt: t(1300) }, { source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }], createdAt: t(1900) }, { source: 'tool', tool: 'end_turn', createdAt: t(1905) },
      { source: 'tool', tool: 'execute', calls: [{ tool: 'bash', durationMs: 600_000 }], createdAt: t(2505) }, { source: 'tool', tool: 'end_turn', createdAt: t(2506) }];
    const q = run('scan', '--thread', write('queued.thread.json', { ...doc, events: [] }), '--events', write('queued.events.json', { transcript: { items: queued } }), '--now', NOW, '--wakes').out;
    expect(q).toContain('start=' + t(600) + ' idle_s=600 cache=cold calls=2 cold_calls=1 empty=no cost=20.4');
    expect(q).toContain('start=' + t(1300) + ' idle_s=94 cache=warm calls=2 cold_calls=1 empty=no cost=20.4');
    expect(q).toContain('start=' + t(2505) + ' idle_s=0 cache=warm calls=2 cold_calls=1 empty=no cost=20.4');
  });

  const at = (s: number) => new Date(Date.parse('2026-11-06T12:00:00Z') + s * 1000).toISOString();
  const wait = (s: number, input: Record<string, unknown>) => ({ source: 'tool', tool: 'wait', input: { text: JSON.stringify({ description: 'w', ...input }) }, createdAt: at(s) });
  const work = (s: number) => ({ source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }, { tool: 'edit' }], createdAt: at(s) });
  const scan = (items: unknown[], name: string) => {
    const doc = { code: 'GSTA-999', status: 'idle', created_at: '2026-11-06T02:00:00Z', cost: { tokens: 1e6 }, tasks: [] };
    return run('scan', '--thread', write(name + '.json', doc), '--events', write(name + '.events.json', { items, cursor: null }), '--now', NOW).out;
  };

  // Value: protects=warm-wait check-ins (crew/docs/captain.md Warm waits, #4060) are not empty wakes: a turn whose only call re-issues the
  //   wait on the same operation, or a 240 s timer, inside 30 minutes of the wait that began the run is left out; a re-wait past 30
  //   minutes, a different wait, or a turn that also reads status still counts; fails_when=/runaway-stopper flags a lane that follows the
  //   rule (GST-1597); seam=wakes; no_claim=whether the lane should have warm-waited at all
  test('warm-wait check-ins inside 30 minutes are not empty wakes; past the window they count again', () => {
    const lane: unknown[] = [];
    for (let k = 0; k < 20; k++) { lane.push(work(k * 2000)); lane.push(wait(k * 2000 + 1, { operation_ids: ['op' + k], duration_seconds: 240 })); for (let c = 1; c <= 7; c++) lane.push(wait(k * 2000 + 1 + c * 240, c % 2 ? { duration_seconds: 240 } : { operation_ids: ['op' + k] })); }
    expect(scan(lane, 'warm')).toContain('empty_wake=0%/20');
    const late: unknown[] = [];
    for (let k = 0; k < 20; k++) { late.push(work(k * 4000)); late.push(wait(k * 4000 + 1, { operation_ids: ['op' + k] })); late.push(wait(k * 4000 + 1 + 1900, { operation_ids: ['op' + k] })); }
    expect(scan(late, 'late')).toContain('empty_wake=50%/40');
    const other: unknown[] = [];
    for (let k = 0; k < 20; k++) { other.push(work(k * 2000)); other.push(wait(k * 2000 + 1, { operation_ids: ['op' + k] })); other.push(wait(k * 2000 + 241, { operation_ids: ['other' + k], duration_seconds: 600 })); }
    expect(scan(other, 'other')).toContain('empty_wake=50%/40');
    const reads: unknown[] = [];
    for (let k = 0; k < 20; k++) { reads.push(work(k * 2000)); reads.push(wait(k * 2000 + 1, { operation_ids: ['op' + k] })); reads.push({ source: 'tool', tool: 'execute', calls: [{ tool: 'subagent_list' }], createdAt: at(k * 2000 + 241) }); reads.push(wait(k * 2000 + 242, { operation_ids: ['op' + k] })); }
    expect(scan(reads, 'reads')).toContain('empty_wake=50%/40');
    const chain: unknown[] = [work(0), wait(1, { operation_ids: ['op'], duration_seconds: 240 })];
    for (let c = 1; c <= 60; c++) chain.push(wait(1 + c * 240, { operation_ids: ['op'], duration_seconds: 240 }));
    expect(scan(chain, 'chain')).toContain('FLAG: WARN empty_wake 100% of 40 turns > 25%');
  });

  // Value: protects=a 240 s timer chains only on the run's operations or none, and a counted turn that re-waits on the run's operation
  //   keeps the run's start, so polling one operation for hours with a status read every 28 minutes still counts; fails_when=a timer
  //   naming other operations is left out, or a status-read turn restarts the 30-minute window (GST-1597 /ship findings 2 and 3);
  //   seam=wakes; no_claim=how often a lane should read status
  test('a 240 s timer on other operations counts; a status-read turn does not restart the warm window', () => {
    const timer = (ops: (k: number) => Record<string, unknown>) => {
      const items: unknown[] = [];
      for (let k = 0; k < 20; k++) { items.push(work(k * 2000)); items.push(wait(k * 2000 + 1, { operation_ids: ['op' + k] })); items.push(wait(k * 2000 + 241, { ...ops(k), duration_seconds: 240 })); }
      return items;
    };
    expect(scan(timer(k => ({ operation_ids: ['other' + k] })), 'timer-other')).toContain('empty_wake=50%/40');
    expect(scan(timer(k => ({ operation_ids: ['op' + k] })), 'timer-same')).toContain('empty_wake=0%/20');
    expect(scan(timer(() => ({})), 'timer-none')).toContain('empty_wake=0%/20');
    const polled: unknown[] = [work(0), wait(1, { operation_ids: ['op'], duration_seconds: 240 })];
    for (let c = 1; c <= 60; c++) {
      if (c % 7 === 0) polled.push({ source: 'tool', tool: 'execute', calls: [{ tool: 'subagent_list' }], createdAt: at(c * 240) });
      polled.push(wait(1 + c * 240, { operation_ids: ['op'], duration_seconds: 240 }));
    }
    expect(scan(polled, 'polled')).toContain('FLAG: WARN empty_wake 100% of 40 turns > 25%');
  });

  test('a subagent.list file replaces thread.get tasks: own sums top-level paths only, truncation makes it an upper bound', () => {
    const doc = { code: 'GSTA-266', status: 'working', created_at: '2026-11-03T20:00:00Z', cost: { tokens: 350e6 }, tasks: [], standing: true, pull_requests: [] };
    const subs = { total: 3, tasks: [
      { path: '1', title: 'build', status: 'done', cost: { tokens: 75e6, credits: 1 } },
      { path: '1.1', title: 'reader', status: 'done', cost: { tokens: 25e6, credits: 1 } },
      { path: '2', title: 'docs', status: 'done', cost: { tokens: 60e6, credits: 1 } },
    ] };
    const r = run('scan', '--thread', write('sl.json', doc), '--subagents', write('sl.subagents.json', subs), '--now', NOW);
    expect(r.out).toContain('own=215M(exact)');
    expect(r.out).toContain('FLAG: WARN own_tokens 215M > 200M warn line');
    expect(r.out).toContain('FLAG: LOOK subagent 1 "build" 75M > 50M (done)');
    const t = run('scan', '--thread', write('sl2.json', doc), '--subagents', write('sl2.subagents.json', { ...subs, truncated: true }), '--now', NOW);
    expect(t.out).toContain('own=215M(upper)');
  });

  test('--dir sweeps every thread file, largest own tokens first, with a SWEEP total', () => {
    const d = path.join(tmp, 'crew');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'FOUN-4.thread.json'), JSON.stringify(FOUN4_STANDING));
    fs.writeFileSync(path.join(d, 'GSTA-1.thread.json'), JSON.stringify({ code: 'GSTA-1', status: 'idle', created_at: '2026-11-03T20:00:00Z', cost: { tokens: 1e6 }, tasks: [] }));
    const r = run('scan', '--dir', d, '--now', NOW);
    expect(r.out.indexOf('thread=FOUN-4')).toBeLessThan(r.out.indexOf('thread=GSTA-1'));
    expect(r.out).toContain('SWEEP: threads=2 rotate=1 stop=0 defer=0 report=0 warn=0 check_in=0 look=0 ok=1 unreadable=0');
    expect(r.code).toBe(0);
  });

  // Value: protects=a sweep from a thread outside every crew (the fresh automation thread the skill recommends) never reports a clean SWEEP over its own thread alone; fails_when=an empty crew list scans only "this" and exits 0; why_new=#3975 open note 3 (red-team, cross-family trail read)
  test('an empty crew list in crew.json is RUNAWAY_INPUT and fails the sweep; a listed crew scans clean', () => {
    const d = path.join(tmp, 'empty-crew');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'AUTO-1.thread.json'), JSON.stringify({ code: 'AUTO-1', status: 'working', created_at: '2026-11-03T21:00:00Z', cost: { tokens: 1e6 }, tasks: [] }));
    fs.writeFileSync(path.join(d, 'crew.json'), JSON.stringify({ items: [] }));
    const r = run('scan', '--dir', d, '--now', NOW);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/RUNAWAY_INPUT: file=\S*crew\.json the crew list is empty/);
    expect(r.out).toContain('unreadable=1');
    fs.writeFileSync(path.join(d, 'crew.json'), JSON.stringify({ items: ['AUTO-1'] }));
    const ok = run('scan', '--dir', d, '--now', NOW);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('ok=1 unreadable=0');
    fs.writeFileSync(path.join(d, 'crew.json'), JSON.stringify({ codes: [] }));
    expect(run('scan', '--dir', d, '--now', NOW).out).toMatch(/crew\.json field=items expected=array/);
  });

  test('an unreadable or incomplete thread file is named, skipped and fails the sweep; the rest still scan', () => {
    const d = path.join(tmp, 'bad');
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'FOUN-4.thread.json'), JSON.stringify(FOUN4_STANDING));
    fs.writeFileSync(path.join(d, 'BAD-1.thread.json'), '{"code": "BAD-1", "cost": ');
    fs.writeFileSync(path.join(d, 'BAD-2.thread.json'), JSON.stringify({ code: 'BAD-2', status: 'working', tasks: [] }));
    fs.writeFileSync(path.join(d, 'BAD-3.thread.json'), JSON.stringify({ code: 'BAD-3', cost: { tokens: 1 }, tasks: [] }));
    fs.writeFileSync(path.join(d, 'BAD-4.thread.json'), JSON.stringify({ code: 'BAD-4', cost: { tokens: 1 }, created_at: NOW, tasks: [{ title: 'x' }] }));
    fs.writeFileSync(path.join(d, 'BAD-5.thread.json'), '[]');
    const r = run('scan', '--dir', d, '--now', NOW);
    expect(r.code).toBe(1);
    expect(r.out).toContain('thread=FOUN-4 verdict=ROTATE');
    expect(r.out).toMatch(/RUNAWAY_INPUT: file=\S*BAD-1\.thread\.json /);
    expect(r.out).toMatch(/RUNAWAY_INPUT: file=\S*BAD-2\.thread\.json field=cost\.tokens expected=number/);
    expect(r.out).toMatch(/BAD-3\.thread\.json field=created_at expected=ISO time/);
    expect(r.out).toMatch(/BAD-4\.thread\.json field=tasks\[\]\.cost\.tokens expected=number/);
    expect(r.out).toMatch(/BAD-5\.thread\.json expected a tools\.thread\.get object/);
    expect(r.out).not.toContain('thread=BAD-2');
    expect(r.out).toContain('rotate=1 stop=0 defer=0 report=0 warn=0 check_in=0 look=0 ok=0 unreadable=5');
  });

  test('a malformed --subagents file is named as RUNAWAY_INPUT, not scanned as exact', () => {
    const doc = { code: 'X-1', status: 'working', created_at: '2026-11-03T20:00:00Z', cost: { tokens: 300e6 }, tasks: [] };
    const r = run('scan', '--thread', write('m.json', doc), '--subagents', write('m.subagents.json', [{ path: '1', title: 'big', status: 'working' }]), '--now', NOW);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/RUNAWAY_INPUT: file=\S*m\.subagents\.json expected a tools\.subagent\.list object/);
    expect(r.out).not.toContain('own=300M(exact)');
  });

  test('--events accepts a bare array and a thread.get result with transcript.items', () => {
    const at = (m: number) => new Date(Date.parse('2026-11-03T12:00:00Z') + m * 60_000).toISOString();
    const items = Array.from({ length: 20 }, (_, k) => ({ source: 'tool', tool: 'end_turn', createdAt: at(k) }));
    const doc = { code: 'E-1', status: 'idle', created_at: '2026-11-03T02:00:00Z', cost: { tokens: 1e6 }, tasks: [] };
    for (const shape of [items, { transcript: { items } }])
      expect(run('scan', '--thread', write('e.json', doc), '--events', write('e.events.json', shape), '--now', NOW).out).toContain('empty_wake=100%/20');
  });

  test('a finished subagent past 50M makes the verdict LOOK, not OK', () => {
    const doc = { code: 'GSTA-245', status: 'idle', created_at: '2026-11-03T10:00:00Z', cost: { tokens: 200e6 }, tasks: [task(1, '/ship #3749', 150e6)] };
    expect(run('scan', '--thread', write('look.json', doc), '--now', NOW).out).toContain('verdict=LOOK');
  });

  test('events embedded in the thread file: an inbound message starts a turn, and a "working" report is not action', () => {
    const at = (m: number) => new Date(Date.parse('2026-11-03T12:00:00Z') + m * 60_000).toISOString();
    const events: unknown[] = [];
    for (let k = 0; k < 24; k++) {
      events.push({ source: 'user', createdAt: at(k * 10) });
      if (k % 4 === 0) events.push({ source: 'tool', tool: 'execute', calls: [{ tool: 'bash' }], createdAt: at(k * 10 + 1) });
      else events.push({ source: 'tool', tool: 'message_agent', state: 'working', createdAt: at(k * 10 + 1) });
    }
    const doc = { code: 'GSTA-258', status: 'idle', created_at: '2026-11-03T02:00:00Z', cost: { tokens: 50e6 }, tasks: [], events };
    const r = run('scan', '--thread', write('emb.json', doc), '--now', NOW);
    expect(r.out).toContain('empty_wake=75%/24');
  });

  test('usage errors exit 2 with a named code', () => {
    expect(run('scan').code).toBe(2);
    expect(run('scan', '--thread', path.join(tmp, 'missing.json')).err).toContain('RUNAWAY_USAGE: no file');
    expect(run('frob').err).toContain('RUNAWAY_USAGE: unknown command');
    expect(run('--help').code).toBe(0);
    expect(run('scan', '--thread', write('ok.json', FOUN4), '--now').err).toContain('RUNAWAY_USAGE: --now needs a value');
    expect(run('scan', '--thread', write('ok2.json', FOUN4), '--now', 'yesterday').err).toContain('RUNAWAY_USAGE: --now is not an ISO time');
    expect(run('scan', '--thread', write('ok3.json', FOUN4), '--dir', tmp).err).toContain('RUNAWAY_USAGE: pass exactly one of');
    expect(run('scan', '--dir', path.join(tmp, 'nope')).err).toContain('RUNAWAY_USAGE: no directory');
    expect(run('scan', '--thread', write('ok4.json', FOUN4), '--event', 'x.json').err).toContain('RUNAWAY_USAGE: unknown argument "--event"');
  });
  // Value: protects=R70 as amended 2026-11-09 (token lines halved 2026-11-15) and R91: a crew thread keeps its PR to the end and checks in once at 500M own tokens; only a
  //   standing thread with no open PR rotates; unknown PR data counts as holding one; fails_when=scan tells a Captain to rotate a crew
  //   thread that holds an open PR (GST-2226); seam=assess via gstack-runaway scan; no_claim=whether a thread is standing (the Captain says so)
  test('a crew thread holding a PR never rotates, checks in at 500M, and only a standing thread with no open PR rotates', () => {
    const pr = (state: string) => ({ repo: 'garrytan/gstack', number: 4300, title: 'x', state, relation: 'owner' });
    const base = { code: 'GSTA-500', status: 'working', created_at: '2026-11-03T10:00:00Z', tasks: [] };
    const crew = run('scan', '--thread', write('crew-pr.json', { ...base, cost: { tokens: 300e6 }, pull_requests: [pr('open')], pull_requests_total: 1 }), '--now', NOW).out;
    expect(crew).not.toContain('ROTATE');
    expect(crew).not.toContain('FLAG: WARN');
    expect(crew).toContain('verdict=OK');
    const big = run('scan', '--thread', write('crew-big.json', { ...base, cost: { tokens: 550e6 }, pull_requests: [pr('open')], pull_requests_total: 1 }), '--now', NOW).out;
    expect(big).toContain('verdict=CHECK_IN');
    expect(big.match(/^FLAG: /gm)).toEqual(['FLAG: ']);
    expect(big).toContain('FLAG: CHECK_IN own_tokens 550M > 500M');
    const old = run('scan', '--thread', write('crew-old.json', { ...base, created_at: '2026-10-25T00:00:00Z', cost: { tokens: 10e6 }, pull_requests: [] }), '--now', NOW).out;
    expect(old).toContain('verdict=OK');
    const standing = { ...base, cost: { tokens: 300e6 }, standing: true, pull_requests: [pr('merged'), pr('closed')], pull_requests_total: 2 };
    const s = run('scan', '--thread', write('standing.json', standing), '--now', NOW).out;
    expect(s).toContain('verdict=ROTATE');
    expect(s).toContain('FLAG: ROTATE own_tokens 300M > 250M');
    const aged = run('scan', '--thread', write('standing-aged.json', { ...standing, cost: { tokens: 10e6 }, created_at: '2026-10-25T00:00:00Z' }), '--now', NOW).out;
    expect(aged).toContain('FLAG: ROTATE age 9.9d > 3d and active');
    expect(run('scan', '--thread', write('standing-warn.json', { ...standing, cost: { tokens: 225e6 } }), '--now', NOW).out).toContain('FLAG: WARN own_tokens 225M > 200M warn line');
    for (const [name, prs] of [['open', { pull_requests: [pr('open')], pull_requests_total: 1 }], ['draft', { pull_requests: [pr('draft')] }],
      ['unlisted', { pull_requests: [pr('merged')], pull_requests_total: 2 }], ['unknown', { pull_requests: undefined }]] as const) {
      const held = run('scan', '--thread', write('standing-' + name + '.json', { ...standing, ...prs }), '--now', NOW).out;
      expect(held).not.toContain('ROTATE');
      expect(held).not.toContain('FLAG: WARN own_tokens');
      expect(held).toContain('verdict=DEFER');
      expect(held).toMatch(/DEFER: holds (an open PR|PRs it can't see); rotate after every PR merges or closes \(R91\)/);
    }
    const unknownCrew = run('scan', '--thread', write('crew-unknown.json', { ...base, cost: { tokens: 300e6 } }), '--now', NOW).out;
    expect(unknownCrew).not.toContain('ROTATE');
  });

  test('parses cost.dollars when cost.credits is absent, keeps $0.00 and credits=0 as 0, and prints credits=unknown when absent or unparseable', () => {
    const base = { status: 'idle', created_at: '2026-11-03T10:00:00Z', tasks: [] };

    // Failing inputs: dollars-only (current host format), absent credits/dollars, and unparseable dollars
    const dollarsOnly = run('scan', '--thread', write('syn-dollars.json', { ...base, code: 'SYN-101', cost: { tokens: 10e6, dollars: '$12.34' } }), '--now', NOW);
    expect(dollarsOnly.code).toBe(0);
    expect(dollarsOnly.out).toContain('thread=SYN-101 verdict=OK own=10M(exact) total=10M credits=12340 ');

    const commas = run('scan', '--thread', write('syn-commas.json', { ...base, code: 'SYN-102', cost: { tokens: 10e6, dollars: '$1,234.56' } }), '--now', NOW);
    expect(commas.out).toContain('credits=1234560 ');

    for (const [tag, cost] of [
      ['absent', { tokens: 10e6 }],
      ['na', { tokens: 10e6, dollars: 'N/A' }],
      ['empty', { tokens: 10e6, dollars: '' }],
      ['neg', { tokens: 10e6, dollars: '-$5.00' }],
    ] as const) {
      const r = run('scan', '--thread', write(`syn-${tag}.json`, { ...base, code: `SYN-${tag}`, cost }), '--now', NOW);
      expect(r.code).toBe(0);
      expect(r.out).toContain('credits=unknown ');
    }

    // Valid controls: explicit $0.00, numeric credits=0, and explicit credits taking precedence over dollars
    const zeroDollars = run('scan', '--thread', write('syn-zero-d.json', { ...base, code: 'SYN-103', cost: { tokens: 10e6, dollars: '$0.00' } }), '--now', NOW);
    expect(zeroDollars.out).toContain('credits=0 ');

    const zeroCredits = run('scan', '--thread', write('syn-zero-c.json', { ...base, code: 'SYN-104', cost: { tokens: 10e6, credits: 0 } }), '--now', NOW);
    expect(zeroCredits.out).toContain('credits=0 ');

    const both = run('scan', '--thread', write('syn-both.json', { ...base, code: 'SYN-105', cost: { tokens: 10e6, credits: 42, dollars: '$99.00' } }), '--now', NOW);
    expect(both.out).toContain('credits=42 ');
  });
});

describe('/runaway-stopper skill', () => {
  const skill = fs.readFileSync(path.resolve(import.meta.dir, '..', 'runaway-stopper', 'SKILL.md.tmpl'), 'utf8');
  test('the fetch program stays under the 256-call limit at every documented page count, pages the list, and cleans up', () => {
    expect(skill).toContain('const max = Math.floor(240 / (pages + 1));');
    expect(skill).toContain('limit: Math.min(100, max)');
    expect(skill).toContain('Promise.allSettled');
    for (const pages of [1, 3]) expect(Math.floor(240 / (pages + 1)) * (pages + 1) + 2).toBeLessThan(256);
    expect(skill).toContain('NEXT_CURSOR');
    expect(skill).toContain('rm -rf');
    expect(skill).toContain('calls: i.calls?.map(c => ({ tool: c.tool }))');
  });
  // Value: protects=the skill's fetch program keeps each wait's input, so the warm-wait exclusion runs through /runaway-stopper and not
  //   only on hand-built files; fails_when=the projection drops input and every warm check-in counts as an empty wake (GST-1597 /ship
  //   finding 1); seam=the template's projection run over items shaped like a tools.thread.get page (tools: true, read 2026-11-06),
  //   then gstack-runaway scan on the file it writes
  test('the fetch program keeps wait input, so warm check-ins on a thread.get page are left out through the skill', () => {
    const src = skill.match(/transcript\.items\.map\((i => \(\{[\s\S]*?\}\))\)\);/)?.[1];
    expect(src).toBeDefined();
    const project = new Function('return ' + src)() as (i: unknown) => unknown;
    const at = (s: number) => new Date(Date.parse('2026-11-06T12:00:00Z') + s * 1000).toISOString();
    const text = (v: unknown) => ({ text: JSON.stringify(v), chars: JSON.stringify(v).length });
    const waitItem = (s: number, input: Record<string, unknown>) => ({ id: 'toolu_w' + s, source: 'tool', tool: 'wait', text: 'Waiting for CI', createdAt: at(s),
      input: text({ description: 'Waiting for CI', ...input }), result: { text: 'Waiting on 1 operation, resuming when any completes.', chars: 52, is_error: false } });
    const page: unknown[] = [];
    for (let k = 0; k < 20; k++) {
      page.push({ id: 'toolu_x' + k, source: 'tool', tool: 'execute', text: 'Fix and push', createdAt: at(k * 2000),
        calls: [{ tool: 'bash', durationMs: 700, input: text({ command: 'git push' }) }, { tool: 'edit', durationMs: 20, input: text({ path: 'a.ts' }) }], input: text({ code: '...' }) });
      page.push(waitItem(k * 2000 + 1, { operation_ids: ['op' + k], duration_seconds: 240 }));
      for (let c = 1; c <= 7; c++) page.push(waitItem(k * 2000 + 1 + c * 240, { operation_ids: ['op' + k], duration_seconds: 240 }));
    }
    const doc = { code: 'GSTA-998', status: 'idle', created_at: '2026-11-06T02:00:00Z', cost: { tokens: 1e6 }, tasks: [], events: page.map(project) };
    const out = run('scan', '--thread', write('skill-warm.thread.json', doc), '--now', NOW).out;
    expect(out).toContain('empty_wake=0%/20');
    expect(out).not.toContain('FLAG: WARN empty_wake');
  });
  // Value: protects=a Captain's sends to its crew are action, so its empty-wake share is not inflated (four Captains measured 46%, 46%,
  //   53% and 35% empty with sends counted as reports, against a hand count of 34%, 36%, 43% and 31%); fails_when=the projection drops
  //   `to`, loses it when thread.get cuts a long input short, or the scan treats an addressed "working" send as a report;
  //   seam=the template's projection, then gstack-runaway scan
  test('the fetch program keeps whether a message_agent names a target: a send is action, a working report to the parent is not', () => {
    const src = skill.match(/transcript\.items\.map\((i => \(\{[\s\S]*?\}\))\)\);/)?.[1];
    const project = new Function('return ' + src)() as (i: unknown) => unknown;
    const at = (s: number) => new Date(Date.parse('2026-11-06T12:00:00Z') + s * 1000).toISOString();
    const page = (input: Record<string, unknown>) => Array.from({ length: 20 }, (_, k) => [
      { id: 'u' + k, source: 'user', text: 'report', createdAt: at(k * 100) },
      { id: 'm' + k, source: 'tool', tool: 'message_agent', text: 'X', createdAt: at(k * 100 + 5), input: { text: JSON.stringify(input), chars: JSON.stringify(input).length } },
      { id: 'e' + k, source: 'tool', tool: 'end_turn', text: 'done', createdAt: at(k * 100 + 9) }]).flat().map(project);
    const doc = { code: 'GSTA-997', status: 'idle', created_at: '2026-11-06T02:00:00Z', cost: { tokens: 1e6 }, tasks: [] };
    expect(run('scan', '--thread', write('sends.thread.json', { ...doc, events: page({ to: 'GSTA-12', state: 'working', text: 'go' }) }), '--now', NOW).out).toContain('empty_wake=0%/20');
    expect(run('scan', '--thread', write('notes.thread.json', { ...doc, events: page({ state: 'working', text: 'note' }) }), '--now', NOW).out).toContain('empty_wake=100%/20');
    expect(run('scan', '--thread', write('nulls.thread.json', { ...doc, events: page({ state: 'working', text: 'note', to: null }) }), '--now', NOW).out).toContain('empty_wake=100%/20');
    const cut = (project({ id: 'm', source: 'tool', tool: 'message_agent', text: 'GSTA-12', createdAt: at(0), input: { text: '{"state":"working","text":"a long brief', chars: 9000 } }) as { to?: boolean }).to;
    expect(cut).toBe(true);
  });
  test('the fetch program marks standing threads, and only a standing thread with no open PR is rotated', () => {
    expect(skill).toContain('content: JSON.stringify({ ...doc, events, standing: standing.includes(doc.code) })');
    expect(skill).toContain('| `FLAG: ROTATE` | A standing thread: Step 3. |');
    expect(skill).toContain('| `FLAG: CHECK_IN` |');
    expect(skill).toContain('Open or unknown PRs block rotation\n(R91)');
  });
  test('rotation stops or lists live subagents, the successor subscribes to open PRs, and archiving waits for it', () => {
    expect(skill).toContain('stop your working and waiting subagents, or list each with its run');
    expect(skill).toContain('subscribes to each open PR in the handoff');
    expect(skill).toContain('Leave the old thread unarchived while it holds an open PR (R91)');
    expect(fs.readFileSync(path.resolve(import.meta.dir, '..', 'runaway-stopper', 'templates', 'successor-brief.md'), 'utf8')).toContain('subscribe to every open PR');
  });
});
