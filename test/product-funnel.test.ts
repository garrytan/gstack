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
test('sample size, and how little one of one proves', () => { assert.equal(sample(0.5, 0.1), 400); assert.equal(sample(0.4, 0.1), 384); assert.ok(range(1, 1)![0] < 0.25); });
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
  const dir = mkdtempSync(join(tmpdir(), 'gstack-funnel-')), E = join(dir, 'e.json'), P = join(dir, 's.json'), bad = join(dir, 'bad.json');
  try {
    writeFileSync(E, JSON.stringify({ events: [e('a', S[0], 0), e('a', S[1], 1)] })); writeFileSync(P, JSON.stringify(C)); writeFileSync(bad, '{"steps":"one"}');
    const run = (...a: string[]) => { const o: string[] = [], x: string[] = []; return { code: funnelMain(a, s => o.push(s), s => x.push(s)), out: o.join(), err: x.join() }; };
    expect(run('--help')).toMatchObject({ code: 0, err: '' });
    expect(run('report', '--events', E, '--steps', P).out).toContain('account_created: 1 so far');
    expect(run('sample', '--base', '0.4', '--change', '0.1').out).toBe('384 people in each version');
    for (const [args, says] of [
      [['report', '--events', E, '--steps', P, '--from', 'nope'], '--from needs a date'], [['report', '--events', E, '--steps', bad], 'needs "steps"'], [['report', '--events', join(dir, 'none'), '--steps', P], 'Could not read'],
      [['report', '--events', E, '--steps', P, '--start', 'nope'], '--start must be one of'], [['report', '--events', E, '--steps', P, '--no-name'], 'Unknown option'], [['report', '--events', E], 'needs --steps'],
      [['sample', '--base', '40', '--change', '10'], 'between 0 and 1'], [['funnel'], 'Unknown command'], [[], 'Name a command'],
    ] as [string[], string][]) { const r = run(...args); expect([r.code, r.out]).toEqual([2, '']); expect(r.err).toContain(says); }
    expect(spawnSync(join(import.meta.dir, '..', 'bin', 'gstack-funnel'), ['sample', '--base', '0.5', '--change', '0.1'], { encoding: 'utf8' }).stdout).toBe('400 people in each version\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
