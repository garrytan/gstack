import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clean, errors, features, funnel, type FunnelEvent, funnelMain, range, type RawEvent, report, returned, sample, session, week } from '../lib/product-funnel';

const D = 864e5, T = Date.UTC(2026, 11, 1), S = ['invite_sent', 'account_created', 'project_opened'], C = { steps: S, windowDays: 14, returnDays: 7, madeByOthers: ['invite_sent'], notUse: ['invite_opened'] }, notUse = new Set(['error', 'dead_tap', 'seen', 'invite_sent', 'invite_opened']);
const e = (person: string, name: string, d: number, x: Partial<RawEvent> = {}): FunnelEvent => ({ person, name, at: T + d * D, session: person + d, ...x } as FunnelEvent), at = (d: number) => ({ now: T + d * D });
test('a person counts once per step, in order', () => {
  const r = funnel([e('a', S[0], 0), e('a', S[1], 1), e('a', S[1], 2), e('a', S[2], 3), e('b', S[0], 0), e('b', S[2], 1)], S, at(30)).rows;
  assert.deepEqual(r.map(x => x.soFar), [2, 1, 1]); assert.deepEqual([r[1].stopped, r[1].skipped], [[], ['b']]); assert.equal(r[2].medianHours, 48);
});
test('quick successes give no rate until the whole window is over', () => {
  const l = [...Array(10).keys()].map(i => e('p' + i, S[0], 0)).concat(e('p0', S[1], 0.1), e('p1', S[1], 0.1));
  const young = funnel(l, S, at(1)).rows[1], old = funnel(l, S, at(20)).rows[1];
  assert.deepEqual([young.soFar, young.rate, young.open!.length], [2, null, 8]); assert.deepEqual([old.done, old.due, old.rate], [2, 10, 0.2]);
});
test('a step after the window does not count', () => assert.equal(funnel([e('a', S[0], 0), e('a', S[1], 15), e('b', S[0], 0), e('b', S[1], 1)], S, at(30)).rows[1].done, 1));
test('a step that was never recorded is no drop-off', () => { const r = report([e('a', S[0], 0), e('a', S[1], 1)], C, at(30)); assert.match(r, /project_opened: NEVER RECORDED/); assert.doesNotMatch(r, /stopped before this/); });
test('excluded people leave the numbers but keep their bugs', () => {
  const l = [e('a', S[0], 0), e('owner', S[0], 0), e('owner', 'dead_tap', 1, { screen: 'board' }), e('m', S[0], 0, { test: true }), e('m', S[1], 1)], c = clean(l, { exclude: ['owner'] });
  assert.equal(c.events.length, 1); assert.equal(c.dropped.internal, 4); assert.match(report(l, { ...C, exclude: ['owner'] }, at(2)), /from internal accounts\n- dead_tap \/ board/);
});
test('duplicates and broken events stay out', () => assert.deepEqual(clean([e('a', 'x', 0), e('a', 'x', 0), { name: 'x' }, null]).dropped, { internal: 0, broken: 2, twice: 1, later: 0 }));
test('nothing after the cut-off leaks into an earlier date', () => { const r = report([e('a', S[0], 0), e('a', S[1], 4), e('a', 'error', 5, { screen: 'editor' })], C, at(2)); assert.match(r, /2 after the cut-off/); assert.doesNotMatch(r, /editor/); });
test('arriving for the first time is not coming back', () => {
  assert.deepEqual(returned([e('a', S[0], 0), e('a', 'invite_opened', 2), e('a', S[1], 2), e('a', 'error', 4)], { days: 7, notUse, ...at(12) }), { of: 1, back: 0 });
  assert.deepEqual(returned([e('a', S[1], 0), e('a', 'first_task', 3), e('z', S[1], 0)], { days: 7, only: new Set(['a']), ...at(12) }), { of: 1, back: 1 });
  assert.equal(returned([e('a', S[1], 9), e('a', 'first_task', 11)], { days: 7, notUse, ...at(12) }).of, 0);
});
test('features: used out of seen', () => {
  const l = [1, 2, 3, 4, 5].map(i => e('p' + i, 'board_seen', 0)).concat(e('p1', 'board_used', 1));
  assert.deepEqual(features(l, [{ name: 'Board', seen: 'board_seen', used: 'board_used' }, { name: 'Timeline', seen: 'timeline_seen', used: 'timeline_used' }]), [{ name: 'Board', used: 1, seen: 5 }, { name: 'Timeline', used: 0, seen: null }]);
});
test('the weekly number is a share of the people who used it', () => assert.deepEqual(week([e('a', 'project_opened', 1), e('a', 'task_added', 2), e('b', 'project_opened', 2), e('c', S[0], 2)], ['task_added'], T + 3 * D, notUse), { of: 2, got: 1 }));
test('someone who joined before tracking can start later', () => assert.match(report([e('early', S[2], 1)], C, { ...at(2), start: S[2] }), /project_opened: 1 so far/));
test('a split starts at the first step people do themselves, not at the invitation', () => {
  const r = report([e('a', S[0], 0, { client: 'web' }), e('a', S[1], 1, { client: 'ios' }), e('a', S[2], 2, { client: 'web' }), e('b', S[0], 0, { client: 'web' })], C, { ...at(20), by: 'client' as const });
  assert.match(r, /starts at account_created/); assert.match(r, /FUNNEL client ios[^]*?account_created: 1 so far[^]*?project_opened: 1 so far/); assert.doesNotMatch(r, /FUNNEL client web/);
});
test('a step one version never reached is a drop-off there, not a gap', () => {
  const r = report([e('a', S[1], 0, { version: 'v1' }), e('a', S[2], 1, { version: 'v1' }), e('b', S[1], 0, { version: 'v2' })], C, { ...at(20), by: 'version' as const });
  assert.match(r, /FUNNEL version v2[^]*?project_opened: 0 so far; of those whose time is up, 0 of 1 = 0%[^]*?stopped before this: b/);
});
test('a step only a test account reached is a drop-off, not a tracking gap', () => {
  const r = report([e('t', S[0], 0, { test: true }), e('t', S[1], 0.1, { test: true }), e('u', S[0], 0)], { ...C, steps: S.slice(0, 2) }, at(20));
  assert.match(r, /account_created: 0 so far; of those whose time is up, 0 of 1 = 0%/); assert.doesNotMatch(r, /NEVER RECORDED/);
});
test('no names when it goes to someone else', () => { const r = report([e('sam', S[0], 0), e('b', S[0], 0), e('b', S[1], 1)], C, { ...at(20), names: false }); assert.doesNotMatch(r, /sam/); assert.match(r, /stopped before this: 1 person/); });
test('one session in order', () => assert.match(session([e('a', 'two', 2), e('a', 'one', 1), e('b', 'x', 1)], 'a'), /one[^]*two/));
test('errors rank by people, not by how often', () => { const r = errors([1, 2, 3].map(i => e('a', 'error', i)).concat(e('a', 'dead_tap', 1), e('b', 'dead_tap', 1))); assert.deepEqual([r[0].people, r[1].times], [2, 3]); });
test('sample size, and how little one of one proves', () => { assert.equal(sample(0.5, 0.1), 385); assert.equal(sample(0.4, 0.1), 385); assert.equal(sample(0.05, 0.1), 138); assert.equal(sample(0.05, 0.95), 20); assert.ok(range(1, 1)![0] < 0.25); });
test('side steps stay with the group that did them', () => {
  const r = report([e('a', S[1], 0, { client: 'web' }), e('a', 'first_task', 1, { client: 'web' }), e('b', S[1], 0, { client: 'ios' })], { ...C, side: ['first_task'] }, { ...at(20), by: 'client' as const });
  assert.match(r, /FUNNEL client web[^]*?first_task: 1 so far[^]*FUNNEL client ios[^]*?first_task: 0 so far/);
});
test('a first step that was never recorded says so', () => assert.match(report([e('a', S[2], 0)], C, at(20)), /invite_sent: NEVER RECORDED/));
test('using it again in a later week still counts', () => assert.deepEqual(week([e('a', 'first_task_done', 0), e('a', 'project_opened', 10), e('a', 'task_done', 10)], ['task_done', 'report_shared'], T + 11 * D), { of: 1, got: 1 }));

test('event text cannot pass for a line of the report', () => {
  const r = report([e('a\nFUNNEL fake', S[0], 0), e('a\nFUNNEL fake', 'error', 1, { screen: 'x\u2028- fake: 9 people' })], C, at(20));
  expect(r.split(/[\n\u2028]/).some(l => /^(FUNNEL|-) fake/.test(l))).toBe(false);
  expect(session([e('a', 'x\ny', 0)], 'a').split('\n')).toHaveLength(1);
});
test('the command: help, results and mistakes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gstack-funnel-')), E = join(dir, 'e.json'), P = join(dir, 's.json'), bad = join(dir, 'bad.json'), day = join(dir, 'day.json');
  try {
    writeFileSync(E, JSON.stringify({ events: [e('a', S[0], 0), e('a', S[1], 1)] })); writeFileSync(P, JSON.stringify(C)); writeFileSync(bad, '{"steps":"one"}'); writeFileSync(day, '{"steps":["one"],"returnDays":1}');
    const run = (...a: string[]) => { const o: string[] = [], x: string[] = []; return { code: funnelMain(a, s => o.push(s), s => x.push(s)), out: o.join(), err: x.join() }; };
    expect(run('--help')).toMatchObject({ code: 0, err: '' });
    expect(run('report', '--events', E, '--steps', P).out).toContain('account_created: 1 so far');
    expect(run('sample', '--base', '0.4', '--change', '0.1').out).toBe('385 people in each version');
    for (const [args, says] of [
      [['report', '--events', E, '--steps', P, '--from', 'nope'], '--from needs a date'], [['report', '--events', E, '--steps', bad], 'needs "steps"'], [['report', '--events', join(dir, 'none'), '--steps', P], 'Could not read'],
      [['report', '--events', E, '--steps', P, '--start', 'nope'], '--start must be one of'], [['report', '--events', E, '--steps', P, '--no-name'], 'Unknown option'], [['report', '--events', E], 'needs --steps'],
      [['sample', '--base', '40', '--change', '10'], 'between 0 and 1'], [['report', '--events', E, '--steps', day], '2 or more'], [['sample', '--base', '0.95', '--change', '0.1'], 'more than 1'], [['funnel'], 'Unknown command'], [[], 'Name a command'],
    ] as [string[], string][]) { const r = run(...args); expect([r.code, r.out]).toEqual([2, '']); expect(r.err).toContain(says); }
    expect(spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-funnel'), ['sample', '--base', '0.5', '--change', '0.1'], { encoding: 'utf8', timeout: 20_000 }).stdout).toBe('385 people in each version\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('time: Unix in any unit and ISO in any zone are one moment, and no zone means UTC', () => {
  const t = Date.UTC(2027, 0, 5, 10), same = [t, t / 1e3, t * 1e3, String(t), String(t / 1e3), '2027-01-05T10:00:00Z', '2027-01-05T02:00:00-08:00', '2027-01-05T10:00:00', '2027-01-05 10:00', '2027-01-05 10:00:00.000+00', '2027-01-05T10:00:00+00', '2027-01-05t10:00:00', '2027-01-05 10:00:00 UTC', '2027-01-05T15:30:00+0530'];
  assert.deepEqual(clean(same.map((at, i) => ({ at, person: 'p' + i, name: 'x' }))).events.map(x => x.at), same.map(() => t));
  assert.equal(clean(['', '5', 'soon', '01/05/2027', 0, -1, null, true].map(at => ({ at, person: 'a', name: 'x' } as RawEvent))).dropped.broken, 8);
});
test('exports that are not quite tidy: number ids, "false" as text, an empty id column', () => {
  const l = [1, 2, 3].map(i => ({ id: '', at: T + i, person: i, name: S[0], test: i === 3 ? 'true' : 'false' })), c = clean(l, { exclude: ['2'] });
  assert.deepEqual([c.events.map(x => x.person), c.dropped.internal, c.dropped.twice], [['1'], 2, 0]); assert.match(session(l, '1'), /invite_sent/);
});
test('a step with broken tracking does not hide the steps after it', () => {
  const r = report([e('a', S[0], 0), e('a', S[2], 1), e('b', S[0], 0)], C, at(20));
  assert.match(r, /account_created: NEVER RECORDED/); assert.match(r, /project_opened: 1 so far, counted from invite_sent; of those whose time is up, 1 of 2/);
});
test('someone who did the step out of order is not called lost', () => {
  const r = report([e('a', S[0], 0), e('a', S[2], 1), e('a', S[1], 2)], C, at(20)); assert.match(r, /project_opened: 0 so far.*only before the step above[^;]*: a/); assert.doesNotMatch(r, /stopped before/);
});
test('people who never did the first step are named as missing from the funnel', () => assert.match(report([e('a', S[0], 0), e('b', S[1], 1)], C, at(20)), /NOT IN THE FUNNEL: 1 person/));
test('nothing is called zero that was never asked for or never recorded', () => {
  const l = [e('a', S[2], 0)]; assert.doesNotMatch(report(l, C, at(1)), /GOT SOMETHING/);
  assert.match(report(l, { ...C, value: ['x'], features: [{ name: 'Board', seen: S[2], used: 'y' }] }, at(1)), /GOT SOMETHING[^\n]*NEVER RECORDED[^]*Board: use never recorded \/ 1/);
});
test('a split that starts after the invitation measures the same people everywhere', () => {
  const l = [e('t', S[0], 0, { test: true }), e('a', S[1], 0, { client: 'ios' }), e('a', S[2], 2, { client: 'ios' }), e('b', S[2], 0, { client: 'web' })], r = report(l, C, { ...at(20), by: 'client' as const });
  assert.match(r, /FUNNEL client ios[^]*account_created: 1 so far/); assert.match(r, /1 person did a later step but never account_created/); assert.match(r, /CAME BACK[^\n]*: 1 of 1/); assert.match(r, /SMALL GROUP \(1\): read/);
});
test('a feature only a test account saw was seen by nobody', () => assert.match(report([e('t', 'board_seen', 0, { test: true }), e('a', S[0], 0)], { ...C, features: [{ name: 'Board', seen: 'board_seen', used: 'board_seen' }] }, at(2)), /Board: 0 \/ 0/));
test('side steps count only people in the funnel above them', () => assert.match(report([e('a', S[0], 0), e('b', S[2], 0), e('a', 'help', 1), e('b', 'help', 1)], { ...C, side: ['help'] }, at(20)), /on the side, help: 1 so far/));
test('an old export says how to count it', () => { const l = [e('a', S[0], 0)]; assert.match(report(l, C), /pass --now/); assert.doesNotMatch(report(l, C, at(9)), /pass --now/); });
test('a long list of people is cut, with the full count', () => assert.match(report([...Array(50).keys()].map(i => e('p' + i, S[0], 0)).concat(e('z', S[0], 0), e('z', S[1], 0)), C, at(20)), /and 30 more \(50 people\)/));

// A second, slow calculation straight from the definitions: try every way to pick one event per step.
test('random exports give the same numbers as a plain second calculation', () => {
  let seed = Number(process.env.FUNNEL_SEED ?? 1); const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
  const H = 36e5, steps = ['s1', 's2', 's3', 's4'], names = [...steps, 'seen_x', 'use_x', 'error', 'sent'], off = new Set(['error', 'dead_tap', 'seen', 'sent']);
  for (let run = 0; run < Number(process.env.FUNNEL_RUNS ?? 400); run++) {
    const windowDays = 1 + rnd(3), days = 1 + rnd(3), now = T + (4 + rnd(5)) * D, from = rnd(2) ? T + rnd(4) * D : undefined, to = rnd(2) ? T + (2 + rnd(5)) * D : undefined;
    const pool = names.filter(() => rnd(6)), truth: { p: string; n: string; t: number; test: boolean }[] = [], raw: RawEvent[] = [];
    for (let i = rnd(45); i > 0; i--) {
      const t = T + rnd(20) * 12 * H, p = String(1 + rnd(6)), n = pool[rnd(pool.length)] ?? 's1', isTest = p === '6' && rnd(2) === 0, device = ['phone', 'web'][rnd(2)];
      const local = new Date(t - 5 * H).toISOString().slice(0, 19) + '-05:00', x: RawEvent = { at: [t, t / 1e3, new Date(t).toISOString(), local, new Date(t).toISOString().slice(0, 19)][rnd(5)], person: rnd(2) ? p : Number(p), name: n, session: device, ...(isTest ? { test: true } : {}) };
      truth.push({ p, n, t, test: isTest }); raw.splice(rnd(raw.length + 1), 0, x); if (!rnd(4)) raw.splice(rnd(raw.length + 1), 0, { ...x });
    }
    if (!rnd(3)) raw.push(null as never, { at: 'x', person: 'a', name: 's1' });
    const inside = new Set(['5', ...truth.filter(x => x.test).map(x => x.p)]), all = truth.filter(x => x.t <= now), ok = all.filter(x => !inside.has(x.p)), known = new Set(all.map(x => x.n)), live = steps.filter(s => known.has(s));
    const ids = [...new Set(ok.map(x => x.p))], of = (p: string, n: string) => ok.filter(x => x.p === p && x.n === n).map(x => x.t);
    const cohort = ids.filter(p => of(p, live[0]).length && Math.min(...of(p, live[0])) >= (from ?? 0) && Math.min(...of(p, live[0])) < (to ?? Infinity)), start = (p: string) => Math.min(...of(p, live[0]));
    const reach = (p: string, k: number, since: number): number => k === live.length ? k : Math.max(k, ...of(p, live[k]).filter(t => t >= since && t <= start(p) + windowDays * D).map(t => reach(p, k + 1, t)));
    const far = new Map(cohort.map(p => [p, reach(p, 1, start(p))])), due = cohort.filter(p => start(p) + windowDays * D <= now);
    const c = clean(raw, { exclude: ['5'], now }), f = funnel(c.events, steps, { windowDays, now, from, to, known: new Set([...c.events, ...c.internal].map(x => x.name)) }), where = 'run ' + run;
    assert.equal(c.dropped.later, raw.filter(x => x?.person !== 'a' && x).length - c.events.length - c.internal.length - c.dropped.twice, where);
    steps.forEach((s, n) => {
      const k = live.indexOf(s), row = f.rows[n]; if (k < 0) { assert.equal(row.unrecorded, true, where); return; }
      assert.equal(row.soFar, cohort.filter(p => far.get(p)! > k).length, where + s);
      if (k) assert.deepEqual([row.done, row.due, row.skipped!.length + row.early!.length + row.stopped!.length + row.open!.length], [due.filter(p => far.get(p)! > k).length, due.filter(p => far.get(p)! >= k).length, cohort.filter(p => far.get(p) === k).length], where + s);
    });
    const use = ok.filter(x => !off.has(x.n)), users = [...new Set(use.map(x => x.p))], began = (p: string) => Math.min(...use.filter(x => x.p === p).map(x => x.t)), old = users.filter(p => began(p) + days * D <= now);
    assert.deepEqual(returned(c.events, { days, now, notUse: off }), { of: old.length, back: old.filter(p => use.some(x => x.p === p && x.t - began(p) >= D && x.t - began(p) <= days * D)).length }, where);
    const recent = use.filter(x => x.t > now - 7 * D); assert.deepEqual(week(c.events, ['use_x'], now, off), { of: new Set(recent.map(x => x.p)).size, got: new Set(recent.filter(x => x.n === 'use_x').map(x => x.p)).size }, where);
    const used = ids.filter(p => of(p, 'use_x').length), saw = ids.filter(p => of(p, 'seen_x').length); assert.deepEqual(features(c.events, [{ name: 'X', seen: 'seen_x', used: 'use_x' }])[0], { name: 'X', used: used.length, seen: saw.length ? new Set([...used, ...saw]).size : null }, where);
  }
});
