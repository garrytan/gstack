/**
 * The choice id of an autoplan gate (lib/owner-brief-choice.ts) end to end: the id every render prints,
 * `--choice-id` replacing it for one gate revision, letters (A2) resolving through the lettered ask's order,
 * `gstack-owner-brief render --html` writing the picker, and `gstack-autoplan answer` applying a line with
 * this gate's id while refusing one for another ask (CHOICE_ID_MISMATCH) and leaving decisions untouched.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseReply, recHash, type GateList } from '../lib/gate-list';
import { bindChoiceId, CHOICE_FILE, expectedChoiceId, gateChoiceId, letteredItems, resolveGateReply } from '../lib/owner-brief-choice';
import { capyRunner, phaseVia, writePlan } from './helpers/autoplan-capy';
import { SMALL_PLAN } from './helpers/autoplan-run-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'obc-')); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const brief = (args: string[]) => {
  const r = spawnSync('bun', [path.join(ROOT, 'bin', 'gstack-owner-brief'), ...args], { encoding: 'utf8', timeout: 60_000 });
  return { status: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
};

const PLAN = ['# Widget export fix', '', '## Before → after', '', 'Before: drops rows. After: keeps them.', '', '## Why it matters', '', 'Users.', '', '## What caused this work', '', 'Issue 12.', '', '## Big decisions', '', '1. Stream rows.', ''].join('\n');
const ITEMS = [
  { id: 'd1', title: 'Split the exporter [run-1-eng-native-3]', kind: 'auto', recommended: 'a', options: [{ key: 'a', text: 'keep your direction' }, { key: 'b', text: 'accept the change', changes_plan: true }] },
  { id: 'd2', title: 'Cap memory at 256 MB', kind: 'auto', recommended: 'b', options: [{ key: 'a', text: 'no cap' }, { key: 'b', text: 'cap at 256 MB', changes_plan: true }] },
  { id: 'p1', title: 'Plan approval', kind: 'approval', recommended: 'b', options: [{ key: 'a', text: 'approve as-is' }, { key: 'b', text: 'approve with the recommended changes: d2b' }, { key: 'e', text: 'reject' }] },
];
function gateDir(gateRev = 1): { dir: string; gate: GateList } {
  const dir = tmp();
  const gate = { schema_version: 1, run: 'widget-export-qwerty-20261130201502', gate_rev: gateRev, rec_rev: 0, items: ITEMS } as GateList;
  fs.writeFileSync(path.join(dir, 'gate.json'), JSON.stringify(gate));
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), ITEMS.map(i => JSON.stringify({ schema_version: 1, run: gate.run, id: `${gate.run}-${i.id}`, label: i.id.toUpperCase(), title: i.title, options: i.options.map(x => x.key), recommended: i.recommended, kind: i.kind, gate_rev: gateRev, status: 'pending' })).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'findings.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'plan-active.md'), PLAN);
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ run: gate.run, status: 'gate_pending', active_plan: path.join(dir, 'plan-active.md') }));
  return { dir, gate };
}

describe('gate choice ids', () => {
  test('the run name without its random tail, plus 4 hex bound to run, gate_rev and rec_hash', () => {
    const { gate } = gateDir();
    const id = gateChoiceId(gate);
    expect(id).toMatch(/^widget-export-[0-9a-f]{4}$/);
    expect(gateChoiceId({ ...gate, gate_rev: 2 })).not.toBe(id);
    const changed = { ...gate, items: gate.items.map(i => (i.id === 'd1' ? { ...i, title: 'Split it differently' } : i)) };
    expect(recHash(changed)).not.toBe(recHash(gate));
    expect(gateChoiceId(changed)).not.toBe(id);
    expect(gateChoiceId(gate, { d1: 'b' })).not.toBe(id);
  });

  test('--choice-id binds to this gate revision and recommendation set only', () => {
    const { dir, gate } = gateDir();
    expect(() => bindChoiceId(dir, gate, 'A1')).toThrow('must look like ui-craft-7f2a');
    bindChoiceId(dir, gate, 'gst4437-a3b1');
    expect(expectedChoiceId(dir, gate)).toBe('gst4437-a3b1');
    expect(expectedChoiceId(dir, { ...gate, gate_rev: 2 })).toBe(gateChoiceId({ ...gate, gate_rev: 2 }));
    expect(expectedChoiceId(dir, gate, { d1: 'b' })).toBe(gateChoiceId(gate, { d1: 'b' }));
  });

  test('an id already sent for one version of the gate is never rebound to another', () => {
    const { dir, gate } = gateDir();
    bindChoiceId(dir, gate, 'gst4437-a3b1');
    bindChoiceId(dir, gate, 'gst4437-a3b1');
    expect(() => bindChoiceId(dir, { ...gate, gate_rev: 2 }, 'gst4437-a3b1')).toThrow('was already sent for another version of this gate');
    expect(() => bindChoiceId(dir, gate, 'gst4437-a3b1', { d1: 'b' })).toThrow('was already sent for another version of this gate');
    expect(expectedChoiceId(dir, gate)).toBe('gst4437-a3b1');
    bindChoiceId(dir, { ...gate, gate_rev: 2 }, 'gst4437-c4d2');
    expect(expectedChoiceId(dir, { ...gate, gate_rev: 2 })).toBe('gst4437-c4d2');
    expect(() => bindChoiceId(dir, gate, 'gst4437-c4d2')).toThrow('was already sent for another version of this gate');
    expect(() => bindChoiceId(dir, { ...gate, gate_rev: 3 }, 'gst4437-a3b1')).toThrow('was already sent for another version of this gate');
  });
});

describe('resolveGateReply', () => {
  const { gate } = gateDir();
  const id = gateChoiceId(gate);
  const resolve = (text: string) => resolveGateReply(text, gate, {}, id);
  test('letters follow the lettered ask: items then p1, each recommendation first', () => {
    expect(letteredItems(gate).map(l => `${l.letter}:${l.options.map(o => l.item.id + o.key).join(',')}`)).toEqual(['A:d1a,d1b', 'B:d2b,d2a', 'C:p1b,p1a,p1e']);
  });
  test('the id is stripped; do it and gate tokens pass through; letters become rec except tokens', () => {
    expect(resolve(`${id}: do it`)).toEqual({ ok: true, reply: 'do it', bound: true });
    expect(resolve(`${id}: A2`)).toEqual({ ok: true, reply: 'rec except d1b', bound: true });
    expect(resolve(`${id}: A1 B2 C1`)).toEqual({ ok: true, reply: 'rec except d1a d2a p1b', bound: true });
    expect(resolve(`${id}: do it except B2`)).toEqual({ ok: true, reply: 'rec except d2a', bound: true });
    expect(resolve('A2')).toEqual({ ok: true, reply: 'A2', bound: false });
    expect(parseReply('A2', gate).valid).toBe(false);
    expect(resolve('d1 b p1b')).toEqual({ ok: true, reply: 'd1 b p1b', bound: false });
    expect(resolve('rec except d1b')).toEqual({ ok: true, reply: 'rec except d1b', bound: false });
    expect(resolve('A9 Z1')).toEqual({ ok: true, reply: 'A9 Z1', bound: false });
    for (const text of [`${id}: A2`, `${id}: do it except A2`]) {
      const parsed = parseReply((resolve(text) as { reply: string }).reply, gate, gate.gate_rev);
      expect(parsed.valid).toBe(true);
      expect(Object.fromEntries(parsed.choices.map(c => [c.id, c.chosen]))).toEqual({ d1: 'b', d2: 'b', p1: 'b' });
    }
    expect(parseReply((resolve('A9') as { reply: string }).reply, gate).valid).toBe(false);
  });
  test('a line for another ask fails closed; words beside this ask\'s line fail the parse', () => {
    expect(resolve('gst4409-a3b1: A1 B1')).toEqual({ ok: false, expected: id, received: ['gst4409-a3b1'] });
    expect(parseReply((resolve(`${id}: do it\nbut drop the docs`) as { reply: string }).reply, gate).valid).toBe(false);
  });
});

describe('an answer at the gate reorders the letters, so the old page\'s id stops matching', () => {
  test('A2 meant d1b on the first page; after d1b is recorded, that page\'s line is refused instead of taking d1a', () => {
    const { gate } = gateDir();
    const first = gateChoiceId(gate);
    const after = gateChoiceId(gate, { d1: 'b' });
    expect(letteredItems(gate, { d1: 'b' })[0]!.options.map(o => o.key)).toEqual(['b', 'a']);
    expect(resolveGateReply(`${first}: A2`, gate, { d1: 'b' }, after)).toEqual({ ok: false, expected: after, received: [first] });
  });
});

describe('gstack-owner-brief', () => {
  test('the briefs print the choice id; --choice-id replaces it and saves choice-id.json', () => {
    const { dir, gate } = gateDir();
    const id = gateChoiceId(gate);
    expect(brief(['render', '--out', dir]).out).toContain(`Choice id: \`${id}\`.`);
    const captain = brief(['render', '--captain', '--out', dir, '--json']);
    expect(JSON.parse(captain.out).choice_id).toBe(id);
    expect(JSON.parse(captain.out).brief).toContain(`Reply: **${id}: do it**, or name options such as **${id}: A2**`);
    expect(brief(['render', '--captain', '--out', dir, '--choice-id', 'gst4437-a3b1']).out).toContain('Reply: **gst4437-a3b1: do it**');
    const binding = { choice_id: 'gst4437-a3b1', gate_rev: 1, rec_hash: recHash(gate), letters: 'A=d1a,d1b B=d2b,d2a C=p1b,p1a,p1e' };
    expect(JSON.parse(fs.readFileSync(path.join(dir, CHOICE_FILE), 'utf8'))).toEqual({ ...binding, issued: [binding] });
    expect(brief(['render', '--out', dir, '--choice-id', 'Not An Id']).status).toBe(2);
  });

  test('render --html writes the lettered ask as a picker page; an incomplete plan writes none', () => {
    const { dir, gate } = gateDir();
    const id = gateChoiceId(gate);
    const html = path.join(dir, 'pick.html');
    const r = brief(['render', '--html', html, '--out', dir, '--captain-name', 'GStack Minder']);
    expect(r.status).toBe(0);
    expect(r.out).toBe(`CHOICE_PAGE: choice_id=${id} decisions=3 html=${html}\n`);
    const page = fs.readFileSync(html, 'utf8');
    expect(page).toContain(`<code id="cid">${id}</code>`);
    expect(page).toContain('<span class="tag">B1</span><span class="name">cap at 256 MB (changes the plan)</span><span class="rec">Recommended</span>');
    expect(page).toContain('Approve the plan &quot;Widget export fix&quot;');
    expect(page).toContain('<div class="captain">GStack Minder</div>');
    for (const s of ['Why it matters', 'What caused this work', 'Big decisions', 'Stream rows.']) expect(page).toContain(s);
    expect(page).toContain('<strong>Cost</strong>');
    fs.writeFileSync(path.join(dir, 'findings.jsonl'), JSON.stringify({ id: 'F9', severity: 'High', title: 'Token leaks in logs', urgent: true, suggested_owner: 'security' }) + '\n');
    expect(brief(['render', '--html', html, '--out', dir]).status).toBe(0);
    expect(fs.readFileSync(html, 'utf8')).toContain('Token leaks in logs');
    fs.writeFileSync(path.join(dir, 'plan-active.md'), PLAN.replace('## Big decisions', '## Notes'));
    const incomplete = brief(['render', '--html', path.join(dir, 'none.html'), '--out', dir]);
    expect(incomplete.status).toBe(1);
    expect(incomplete.err).toContain('(CAPTAIN_BRIEF_INCOMPLETE)');
    expect(fs.existsSync(path.join(dir, 'none.html'))).toBe(false);
  });
});

describe('gstack-autoplan answer with a choice id', () => {
  const r = capyRunner();
  afterAll(() => r.cleanup());
  function pendingGate(name: string): { out: string; gate: GateList } {
    const dir = path.join(r.host.base, name);
    const out = path.join(dir, 'run');
    expect(r.ap(['next', '--out', out, '--plan', writePlan(dir, SMALL_PLAN), '--no-ui', '--max-rounds', '1']).status).toBe(0);
    phaseVia(r, out, 'ceo', { native: [], outside: [] });
    phaseVia(r, out, 'eng', { native: [], outside: [] });
    return { out, gate: JSON.parse(fs.readFileSync(path.join(out, 'gate.json'), 'utf8')) as GateList };
  }
  const decisions = (out: string) => fs.readFileSync(path.join(out, 'decisions.jsonl'), 'utf8');

  test('another ask\'s id is refused and nothing is applied; this gate\'s id applies, owner words kept verbatim', () => {
    const { out, gate } = pendingGate('choice-id');
    const id = gateChoiceId(gate);
    const before = decisions(out);
    const wrong = r.ap(['answer', '--by', 'agent:GSTA-945', '--out', out, '--gate-rev', String(gate.gate_rev), '--reply', 'gst4409-a3b1: do it', '--owner-reply', 'gst4409-a3b1: do it']);
    expect(wrong.status).toBe(3);
    expect(wrong.stderr + wrong.stdout).toContain(`the reply is for gst4409-a3b1, but this ask's choice id is ${id}; nothing was applied`);
    expect(wrong.stderr + wrong.stdout).toContain('CHOICE_ID_MISMATCH');
    expect(decisions(out)).toBe(before);
    const words = `${id}: do it`;
    const ok = r.ap(['answer', '--by', 'agent:GSTA-945', '--out', out, '--gate-rev', String(gate.gate_rev), '--reply', words, '--owner-reply', words]);
    expect(ok.status).toBe(0);
    const p1 = decisions(out).trim().split('\n').map(l => JSON.parse(l)).find(d => d.label === 'P1');
    expect(p1.status).not.toBe('pending');
    expect(p1.owner_reply).toBe(words);
    expect(p1.owner_reply_parsed).toBe(true);
    expect(p1.owner_mode).toBe('rec');
  });
});
