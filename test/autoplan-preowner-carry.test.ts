/**
 * GST-4292: a pre-owner revise at gate_pending (the --full default since #4906) archives gate_rev 1 unanswered.
 * An open Round-1 Critical or High finding whose gate item nobody answered must reach gate_rev 2 and tasks.jsonl
 * even when Round 2 stays silent on it, in the shape Round 1 asked it: a confirmed pair once, a voices-disagree pair
 * as a disagree item, a 'changes' finding on a quote-less plan as a finding item. Only a Round-2 Critical or High
 * repeat (or an explicit 'resolves') supersedes it; a Low repeat at the same file:line does not. Answers the owner
 * already gave stay answered (#4904), and 'recommend' on a held gate prints no RELAY line. Simulated Capy host.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { carriedFindings } from '../lib/autoplan-confirm';
import { capyRunner, phaseVia, readJsonl, readRunJson, writePlan } from './helpers/autoplan-capy';

setDefaultTimeout(120_000);
const r = capyRunner();
afterAll(() => r.cleanup());
let n = 0;
const NONE = { native: [], outside: [] };
const PLAN = "# Retry backoff for the webhook worker\n\n## ELI5\n\nA failed webhook now waits longer before each retry, so the partner stops dropping them.\n\n## Before → after\n\nBefore: a failed webhook retries every second until it is dropped. After: retries back off from 500 ms to 30 s.\n\n## Why it matters\n\nBursty retries hit the partner's rate limit and drop about 2% of deliveries.\n\n## What caused this work\n\nIssue #41: \"webhooks vanish under load\".\n\n## Big decisions\n\n1. Exponential backoff with jitter rather than a fixed delay. Would flip if the partner publishes a retry-after header.\n\n## Implementation plan\n\nAdd exponential backoff to the webhook worker's retry loop in lib/worker.ts: base 500 ms, factor 2, cap 30 s, jitter 10%.\nPersist the attempt count on the job row so a restarted worker resumes the schedule. Tests cover the cap, the jitter bounds and the resume path.\n\n## Review record\n";
const V2 = PLAN.replace('jitter 10%.', 'jitter 10%. Log each retry with its delay.');
const gateOf = (out: string) => JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8'));
const naming = (out: string, id: string) => gateOf(out).items.filter((i: any) => (i.origin ?? '').split('|')[1]?.split('+').includes(id));
const rowsOf = (out: string, phase: string, voice: string) => { const run = readRunJson(out); return readJsonl(path.join(out, run.phases[phase + ''][voice].output + '.findings.jsonl')); };
const HIGH = { severity: 'High', title: 'Retry loop has no maximum attempt count', file: 'lib/worker.ts', line: 3, fix: 'stop after 8 attempts' };

/** Round 1 with these CEO findings, then a pre-owner revise at gate_pending, then Round 2 with round2's CEO findings. */
type Voices = { native?: unknown[]; outside?: unknown[] };
function preOwner(round1: Voices, round2: Voices | ((ceo1: { native: any[]; outside: any[] }) => Voices) = NONE, o: { answer1?: (out: string) => string; args?: string[] } = {}) {
  const dir = path.join(r.host.base, 'carry-' + (++n));
  const plan = writePlan(dir, PLAN);
  const out = path.join(dir, 'run');
  expect(r.ap(['next', '--out', out, '--plan', plan, '--no-ui', '--no-dx', ...(o.args ?? [])]).status).toBe(0);
  phaseVia(r, out, 'ceo', round1);
  const eng1 = phaseVia(r, out, 'eng', NONE);
  expect(readRunJson(out).status).toBe('gate_pending');
  const gate1 = gateOf(out);
  const ceo1 = { native: rowsOf(out, 'ceo', 'native'), outside: rowsOf(out, 'ceo', 'outside') };
  const v2 = path.join(dir, 'plan-v2.md');
  fs.writeFileSync(v2, V2);
  const incorporates = o.answer1 ? o.answer1(out) : undefined;
  const rev = r.ap(['revise', '--out', out, '--plan', v2, ...(incorporates ? ['--incorporates', incorporates] : [])]);
  expect(rev.status, rev.stderr + rev.stdout).toBe(0);
  for (const phase of readRunJson(out).phase_order as string[]) {
    if (readRunJson(out).status === 'gate_pending') break;
    phaseVia(r, out, phase, phase === 'ceo' ? (typeof round2 === 'function' ? round2(ceo1) : round2) : NONE);
  }
  expect(readRunJson(out).gate_rev).toBe(2);
  return { out, gate1, ceo1, eng1: eng1.outside.stdout + eng1.next.stdout, ceo2: { native: rowsOf(out, 'ceo', 'native'), outside: rowsOf(out, 'ceo', 'outside') } };
}
const answer = (out: string, rev: number, reply: string) => r.ap(['answer', '--out', out, '--gate-rev', String(rev), '--reply', reply, '--by', 'agent:GSTA-922', '--owner-reply', reply]);

describe('pre-owner revise keeps unanswered Round-1 Critical and High findings (GST-4292)', () => {
  test('a plain High finding Round 2 never mentions reaches gate_rev 2, and option b writes its blocking task', () => {
    const { out, ceo1 } = preOwner({ native: [HIGH], outside: [] });
    const id = ceo1.native[0].id;
    const items = naming(out, id);
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ item_class: 'finding', finding: [id] });
    expect(items[0].title).toContain('Retry loop has no maximum attempt count');
    expect(items[0].why).toContain('earlier round');
    expect(readJsonl(path.join(out, 'findings.jsonl')).map(f => f.id)).toContain(id);
    const ans = answer(out, 2, items[0].id + 'b p1a');
    expect(ans.status, ans.stderr + ans.stdout).toBe(0);
    const tasks = readJsonl(path.join(out, 'tasks.jsonl')).filter(t => t.findings.includes(id));
    expect(tasks.length).toBe(1);
    expect(tasks[0]).toMatchObject({ priority: 'High', title: HIGH.title });
    const v = r.validate(out);
    expect(v.status, v.stdout + v.stderr).toBe(0);
  });

  test('a Round-2 Low or Medium finding at the same file:line does not hide it; a Round-2 High repeat dedupes to one item', () => {
    const low = preOwner({ native: [HIGH], outside: [] }, { native: [{ severity: 'Low', title: 'Name the retry constant', file: 'lib/worker.ts', line: 3, fix: 'rename it' }], outside: [] });
    const id = low.ceo1.native[0].id;
    expect(low.ceo2.native[0].correlates).toContain(id);
    expect(naming(low.out, id).length).toBe(1);
    const medium = preOwner({ native: [HIGH], outside: [] }, { native: [{ ...HIGH, severity: 'Medium' }], outside: [] });
    expect(medium.ceo2.native[0].correlates).toContain(medium.ceo1.native[0].id);
    expect(naming(medium.out, medium.ceo1.native[0].id).length).toBe(1);
    const high = preOwner({ native: [HIGH], outside: [] }, { native: [{ ...HIGH, title: 'Retries never stop for a dead receiver' }], outside: [] });
    const r1 = high.ceo1.native[0].id, r2 = high.ceo2.native[0].id;
    expect(high.ceo2.native[0].correlates).toContain(r1);
    expect(naming(high.out, r1).length).toBe(0);
    expect(naming(high.out, r2).length).toBe(1);
    expect(gateOf(high.out).items.filter((i: any) => i.item_class === 'finding').length).toBe(1);
    const resolved = preOwner({ native: [HIGH], outside: [] }, ceo1 => ({ native: [{ severity: 'Informational', title: 'Resolved: attempts now stop at 8', resolves: ceo1.native[0].id }], outside: [] }));
    expect(naming(resolved.out, resolved.ceo1.native[0].id).length).toBe(0);
    expect(readJsonl(path.join(resolved.out, 'tasks.jsonl')).filter(t => t.findings.includes(resolved.ceo1.native[0].id)).length).toBe(0);
  });

  test('a confirmed Round-1 pair (native + outside) is one gate_rev 2 item, and one task', () => {
    const { out, ceo1, ceo2 } = preOwner({ native: [HIGH], outside: [HIGH] });
    const nid = ceo1.native[0].id, oid = ceo1.outside[0].id;
    const groups = carriedFindings(readRunJson(out), 'ceo', [...ceo2.native, ...ceo2.outside]);
    expect(groups.map(g => ({ ids: g.rows.map(r => r.id).sort(), item_class: g.item_class, answered: g.answered }))).toEqual([{ ids: [nid, oid].sort(), item_class: 'finding', answered: undefined }]);
    const items = gateOf(out).items.filter((i: any) => i.item_class === 'finding');
    expect(items.length).toBe(1);
    expect([...items[0].finding].sort()).toEqual([nid, oid].sort());
    expect(readJsonl(path.join(out, 'tasks.jsonl')).filter(t => t.findings.includes(nid) || t.findings.includes(oid)).length).toBe(1);
  });

  test('a voices-disagree Round-1 pair stays a disagree item, never an "apply the fix" item', () => {
    const { out, gate1, ceo1 } = preOwner({ native: [HIGH], outside: [{ ...HIGH, severity: 'Low' }] });
    const nid = ceo1.native[0].id, oid = ceo1.outside[0].id;
    expect(gate1.items.find((i: any) => i.item_class === 'disagree')).toBeTruthy();
    const items = gateOf(out).items.filter((i: any) => [nid, oid].some(id => (i.origin ?? '').split('|')[1]?.split('+').includes(id)));
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({ item_class: 'disagree', kind: 'auto', recommended: 'a' });
    expect(items[0].options[0].text).toContain('native position (High)');
    expect(items[0].options[1].text).toContain('outside position (Low)');
    expect(JSON.stringify(items[0])).not.toContain('apply the fix');
  });

  test('a disagree pair whose native row is a one-voice challenge is asked once, as the challenge it already was', () => {
    const { out, ceo1 } = preOwner({ native: [{ ...HIGH, user_challenge: true }], outside: [{ ...HIGH, severity: 'Low' }] });
    expect(naming(out, ceo1.native[0].id).length).toBe(1);
    expect(gateOf(out).items.filter((i: any) => i.item_class === 'disagree').length).toBe(0);
  });

  for (const pick of ['a', 'b']) test(`a disagree item the owner answered ${pick} is not asked again after the revise`, () => {
    const other = { severity: 'High', title: 'Job row migration has no rollback', file: 'lib/jobs.ts', line: 9, fix: 'add a down migration' };
    const { out, ceo1 } = preOwner({ native: [HIGH, other], outside: [{ ...HIGH, severity: 'Low' }] }, NONE, { answer1: run => {
      const g = gateOf(run);
      const d = g.items.find((i: any) => i.item_class === 'disagree'), fix = g.items.find((i: any) => i.item_class === 'finding');
      const ans = answer(run, 1, fix.id + 'a ' + d.id + pick + ' p1b');
      expect(ans.status, ans.stderr + ans.stdout).toBe(0);
      return pick === 'b' ? fix.id + ',' + d.id : fix.id;
    } });
    expect(naming(out, ceo1.native[0].id).length).toBe(0);
    expect(naming(out, ceo1.outside[0].id).length).toBe(0);
  });

  test("a Round-1 High with 'changes' and no user_challenge on a plan with no owner quotes is not dropped", () => {
    const { out, gate1, ceo1 } = preOwner({ native: [{ ...HIGH, changes: 'scope' }], outside: [] });
    const id = ceo1.native[0].id;
    expect(gate1.items.filter((i: any) => (i.origin ?? '').split('|')[1]?.split('+').includes(id)).length).toBe(1);
    const items = naming(out, id);
    expect(items.length).toBe(1);
    expect(items[0].item_class).toBe('finding');
  });
});

describe('what the owner already answered stays answered (#4904), and a held gate relays nothing', () => {
  test('Round-1 findings the owner applied or carried into the build are not asked again on gate_rev 2; the carried one keeps its task', () => {
    const A = HIGH, B = { severity: 'High', title: 'Job row migration has no rollback', file: 'lib/jobs.ts', line: 9, fix: 'add a down migration' };
    let applied = '', carried = '', aId = '', bId = '';
    const { out } = preOwner({ native: [A, B], outside: [] }, NONE, { answer1: run => {
      const g = gateOf(run);
      const rows = rowsOf(run, 'ceo', 'native');
      aId = rows[0].id; bId = rows[1].id;
      applied = g.items.find((i: any) => i.finding?.includes(aId)).id;
      carried = g.items.find((i: any) => i.finding?.includes(bId)).id;
      const ans = answer(run, 1, applied + 'a ' + carried + 'b p1b');
      expect(ans.status, ans.stderr + ans.stdout).toBe(0);
      return applied;
    } });
    expect(naming(out, aId).length).toBe(0);
    expect(naming(out, bId).length).toBe(0);
    expect(gateOf(out).items.filter((i: any) => i.item_class === 'finding').length).toBe(0);
    const tasks = readJsonl(path.join(out, 'tasks.jsonl'));
    expect(tasks.filter(t => t.findings.includes(bId)).length).toBe(1);
    expect(tasks.filter(t => t.findings.includes(aId)).length).toBe(0);
  });

  test('recommend on a held gate (GATE_WILL_REOPEN_REVIEW: yes) prints no RELAY line; at the cap it does', () => {
    const dir = path.join(r.host.base, 'recommend');
    const out = path.join(dir, 'run');
    expect(r.ap(['next', '--out', out, '--plan', writePlan(dir, PLAN), '--no-ui', '--no-dx', '--max-rounds', '2']).status).toBe(0);
    phaseVia(r, out, 'ceo', { native: [HIGH, { ...HIGH, title: 'Jitter bounds are untested', line: 4 }], outside: [] });
    const eng = phaseVia(r, out, 'eng', NONE);
    expect(eng.outside.stdout + eng.next.stdout).toMatch(/^GATE_WILL_REOPEN_REVIEW: yes/m);
    const item = gateOf(out).items.find((i: any) => i.item_class === 'finding');
    const held = r.ap(['recommend', '--out', out, '--gate-rev', '1', '--item', item.id, '--option', 'b', '--basis', 'carry it; the build owns it']);
    expect(held.status, held.stderr).toBe(0);
    expect(held.stdout).toContain('RECOMMENDED: ' + item.id + 'b');
    expect(held.stdout).toMatch(/^GATE_WILL_REOPEN_REVIEW: yes/m);
    expect(held.stdout).not.toContain('RELAY:');

    const { out: capped } = preOwner({ native: [HIGH], outside: [] }, NONE, { args: ['--max-rounds', '2'] });
    const carried = gateOf(capped).items.find((i: any) => i.item_class === 'finding');
    const relay = r.ap(['recommend', '--out', capped, '--gate-rev', '2', '--item', carried.id, '--option', 'b', '--basis', 'carry it; the build owns it']);
    expect(relay.status, relay.stderr).toBe(0);
    expect(relay.stdout).not.toContain('GATE_WILL_REOPEN_REVIEW: yes');
    expect(relay.stdout).toContain('RELAY: gstack-gate render ');
  });
});
