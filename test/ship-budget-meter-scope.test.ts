/**
 * GST-467: a subagent running /ship cannot read its own jam id, so its Capy reading is the root
 * thread's counter, which also holds every sibling lane. Such a run is tree-scoped and every cost
 * line it prints carries METER: tree (root counter, upper bound); a subagent that asks for a self
 * scope while metering from "this" is refused (METER_SCOPE_PARENT).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RESULT_CODES } from '../lib/result-codes';
import { labelScope, type Ledger } from '../lib/ship-budget';
import { budgetHarness, type Harness } from './helpers/ship-budget-harness';

const ROOT = path.resolve(import.meta.dir, '..');
const TREE = 'METER: tree (root counter, upper bound)';
const COST = /^(BUDGET|BUDGET_FINAL|BUDGET_TIMELINE|BUDGET_DRIFT|NOTE|RECONCILED):/;
const harnesses: Harness[] = [];
const fresh = () => { const h = budgetHarness(); harnesses.push(h); return h; };
afterEach(() => { while (harnesses.length) harnesses.pop()!.cleanup(); });

function costLinesLabeled(out: string): boolean[] {
  const lines = out.split('\n');
  return lines.flatMap((l, i) => COST.test(l) ? [lines[i + 1] === TREE] : []);
}

function observedRun(h: Harness, start: string[], env: NodeJS.ProcessEnv = {}) {
  const s = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--reading', '1000000', '--credits', '100', ...start], env);
  if (s.code !== 0) return { start: s, note: s, close: s };
  const run = h.field(s.out, 'BUDGET_RUN', 'id');
  const note = h.sb(['note', '--run', run, '--step', '6', '--reading', '1500000', '--credits', '150']);
  const close = h.sb(['close', '--run', run, '--reading', '2000000', '--credits', '200']);
  return { start: s, note, close };
}

describe('meter scope (GST-467)', () => {
  // Value: protects=a run metered off the root counter never prints a cost without saying it is the root counter, an upper bound; fails_when=a tree-scoped run prints a BUDGET, NOTE, BUDGET_FINAL or BUDGET_TIMELINE line with no METER: tree line under it, or a self run is labeled tree;
  //   why_new=#3686's ledger baseline 5,769,355,282 was the root thread's counter, sibling lanes included (GST-467); seam=none; no_claim=the exact per-run cost, which only a root replay thread measures
  test('every cost line of a tree-scoped run is labeled, whether asked for or implied by a subagent reading "this"; a self run is not', () => {
    for (const [start, env] of [[['--meter-scope', 'tree'], {}], [['--subagent', '--reading-from', 'this'], {}], [['--reading-from', 'this'], { GSTACK_SHIP_SUBAGENT: '1' }]] as const) {
      const r = observedRun(fresh(), [...start], env);
      for (const out of [r.start, r.note, r.close]) {
        expect(out.code, out.err).toBe(0);
        const labels = costLinesLabeled(out.out);
        expect(labels.length, out.out).toBeGreaterThan(0);
        expect(labels.every(Boolean), out.out).toBe(true);
      }
      expect(r.close.out).toMatch(/^BUDGET_FINAL: [^\n]*\nMETER: tree \(root counter, upper bound\)$/m);
      expect(r.close.out).toMatch(/^BUDGET_TIMELINE: [^\n]*\nMETER: tree \(root counter, upper bound\)$/m);
    }
    for (const start of [['--meter-scope', 'self'], ['--reading-from', 'this', '--meter-scope', 'self'], []]) {
      const r = observedRun(fresh(), start);
      for (const out of [r.start, r.note, r.close]) {
        expect(out.code, out.err).toBe(0);
        expect(out.out).not.toContain('METER: tree');
      }
    }
  });

  // Value: protects=resume and a handoff child of a tree-scoped run keep the label; fails_when=resume or verify-handoff prints a BUDGET line with no METER: tree line under it;
  //   why_new=the test above drives start, note and close only; seam=none; no_claim=a child's exact cost
  test('resume and a handoff child of a tree-scoped run label their cost lines too', () => {
    const h = fresh();
    const s = h.sb(['start', '--record', h.record(), '--token-cap', '200M', '--reading', '1000000', '--meter-scope', 'tree']);
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    const resumed = h.sb(['resume', '--run', run, '--reading', '1200000']);
    const ho = h.sb(['handoff', '--run', run, '--from', '9', '--to', '11.5', '--base', 'origin/main', '--reading', '1300000']);
    expect(ho.code, ho.out + ho.err).toBe(0);
    const child = h.sb(['verify-handoff', '--in', ho.out.match(/^HANDOFF: (\S+) /m)![1]!]);
    for (const out of [resumed, ho, child]) {
      expect(out.code, out.out + out.err).toBe(0);
      const labels = costLinesLabeled(out.out);
      expect(labels.length, out.out).toBeGreaterThan(0);
      expect(labels.every(Boolean), out.out).toBe(true);
    }
  });

  // Value: protects=a tree run rebuilt from its record after a lost ledger keeps the label; fails_when=the record block drops meter_scope or rebuildLedger does not restore it (red-team, ship gst467-p1);
  //   why_new=the cases above never lose the ledger; seam=none; no_claim=checkpoint restore, which copies the whole ledger
  test('a tree run rebuilt from its record still labels its cost lines', () => {
    const h = fresh();
    const record = h.record();
    const s = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '1000000', '--meter-scope', 'tree']);
    const ledger = h.field(s.out, 'BUDGET_RUN', 'ledger');
    fs.writeFileSync(ledger, '{"kind": "gstack-ship-budget", oops');
    const rebuilt = h.sb(['resume', '--record', record, '--rebuild-from-record', '--reading', '1500000']);
    expect(rebuilt.out, rebuilt.out + rebuilt.err).toContain('REBUILT:');
    const close = h.sb(['close', '--record', record, '--reading', '2000000']);
    for (const out of [rebuilt, close]) {
      const labels = costLinesLabeled(out.out);
      expect(labels.length, out.out).toBeGreaterThan(0);
      expect(labels.every(Boolean), out.out).toBe(true);
    }
  });

  // Value: protects=re-running start with tree flags on an open self run upgrades it, and a tree child's saved return file keeps the label the parent reads; fails_when=the re-start returns before applying the scope, or the return file is written before labelScope (outside voice, ship gst467-p1);
  //   why_new=start's resume branch and the return file were never driven with tree scope; seam=none; no_claim=a downgrade, which tree never allows
  test('a re-start asking for tree upgrades an open run, and a tree child return file carries the label once', () => {
    const h = fresh();
    const record = h.record();
    const s = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '1000000']);
    expect(s.out).not.toContain(TREE);
    const again = h.sb(['start', '--record', record, '--mode', 'observe', '--reading', '1100000', '--subagent', '--reading-from', 'this', '--meter-scope', 'tree']);
    const close = h.sb(['close', '--record', record, '--reading', '2000000']);
    for (const out of [again, close]) {
      expect(out.code, out.out + out.err).toBe(0);
      const labels = costLinesLabeled(out.out);
      expect(labels.length, out.out).toBeGreaterThan(0);
      expect(labels.every(Boolean), out.out).toBe(true);
    }
    const p = h.sb(['start', '--record', h.record(), '--token-cap', '200M', '--reading', '1000000', '--meter-scope', 'tree']);
    const run = h.field(p.out, 'BUDGET_RUN', 'id');
    const ho = h.sb(['handoff', '--run', run, '--from', '9', '--to', '11.5', '--base', 'origin/main', '--reading', '1300000']);
    const returnFile = ho.out.match(/^RETURN_FILE: (\S+)$/m)![1]!;
    const child = h.sb(['verify-handoff', '--in', ho.out.match(/^HANDOFF: (\S+) /m)![1]!]);
    const ret = h.sb(['return', '--run', h.field(child.out, 'BUDGET_RUN', 'id'), '--to', '11.5']);
    expect(ret.code, ret.out + ret.err).toBe(0);
    for (const text of [ret.out, fs.readFileSync(returnFile, 'utf8')]) {
      const labels = costLinesLabeled(text);
      expect(labels.length, text).toBeGreaterThan(0);
      expect(labels.every(Boolean), text).toBe(true);
      expect(text.split(TREE).length - 1, text).toBe(labels.length);
    }
  });

  // Value: protects=default /ship runs impose no automatic token cap (exit 0 past 50M/150M), while explicit caller-supplied --token-cap or GSTACK_SHIP_TOKEN_CAP is still enforced cleanly (exit 3 when exceeded);
  test('default observe/admit runs have no token cap and never exit 3, while explicit caller-supplied caps still enforce exit 3', () => {
    const sub = ['--mode', 'observe', '--reading', '10000000', '--credits', '100', '--reading-from', 'task'];
    const h = fresh();
    const s = h.sb(['start', '--record', h.record(), ...sub]);
    expect(s.code, s.err).toBe(0);
    expect(s.out).not.toContain('BUDGET_DEFAULT_CAP');
    expect(s.out).not.toContain(TREE);
    expect(h.field(s.out, 'BUDGET', 'admission_cap')).toBe('none');
    const run = h.field(s.out, 'BUDGET_RUN', 'id');
    expect(h.sb(['note', '--run', run, '--step', '6', '--reading', '65000000', '--credits', '150']).code).toBe(0);
    const over150m = h.sb(['note', '--run', run, '--step', '9', '--reading', '165000000', '--credits', '260']);
    expect(over150m.code).toBe(0);
    expect(h.field(over150m.out, 'BUDGET', 'verdict')).toBe('continue');

    // Default observe runs with GSTACK_SHIP_TASK_TITLE or --reading-from own also stay uncapped
    for (const [args, env] of [
      [['--mode', 'observe', '--reading', '10M'], { GSTACK_SHIP_TASK_TITLE: 'ship #1 at abc1234 q7x2' }],
      [['--mode', 'observe', '--reading', '1000M'], {}],
      [['--mode', 'observe', '--reading', '1000M', '--reading-from', 'own'], {}],
      [[...sub, '--token-cap', 'none'], {}],
      [sub, { GSTACK_SHIP_TOKEN_CAP: 'none' }],
      [['--mode', 'observe', '--reading', '1000M', '--meter-scope', 'tree'], {}],
      [['--reading', '1000M', '--reading-from', 'task'], {}],
      [['--mode', 'observe', '--reading', '1000M', '--reading-from', 'this'], {}],
      [['--mode', 'observe', '--reading', '1000M', '--subagent', '--reading-from', 'this'], {}],
    ] as const) {
      const o = fresh();
      const out = o.sb(['start', '--record', o.record(), ...args], env);
      expect(out.code, out.err).toBe(0);
      expect(out.out).not.toContain('BUDGET_DEFAULT_CAP');
      expect(o.field(out.out, 'BUDGET', 'admission_cap')).toBe('none');
    }

    // Uncapped admit mode with --delegate never does not stop on context_threshold
    const uncappedAdmit = fresh();
    const uaStart = uncappedAdmit.sb(['start', '--record', uncappedAdmit.record(), '--reading', '0', '--delegate', 'never']);
    expect(uaStart.code, uaStart.err).toBe(0);
    const uaCheck = uncappedAdmit.sb(['check', '--run', uncappedAdmit.field(uaStart.out, 'BUDGET_RUN', 'id'), '--step', '8', '--next', '9', '--reading', '500000']);
    expect(uaCheck.code, uaCheck.out + uaCheck.err).toBe(0);
    expect(uncappedAdmit.field(uaCheck.out, 'BUDGET', 'verdict')).toBe('continue');

    // Explicit caller-supplied --token-cap and GSTACK_SHIP_TOKEN_CAP are strictly honored
    for (const [args, env] of [
      [[...sub, '--token-cap', '50M'], {}],
      [sub, { GSTACK_SHIP_TOKEN_CAP: '50M' }],
    ] as const) {
      const capped = fresh();
      const cs = capped.sb(['start', '--record', capped.record(), ...args], env);
      expect(cs.code, cs.err).toBe(0);
      expect(capped.field(cs.out, 'BUDGET', 'admission_cap')).toBe('50000000');
      const crun = capped.field(cs.out, 'BUDGET_RUN', 'id');
      expect(capped.sb(['note', '--run', crun, '--step', '6', '--reading', '50000000', '--credits', '150']).code).toBe(0);
      const stop = capped.sb(['note', '--run', crun, '--step', '9', '--reading', '62500000', '--credits', '160']);
      expect(stop.code).toBe(3);
      expect(stop.out).toContain('STOP: reason=budget_exhausted');
    }
  });

  // Value: protects=every root-counter line a tree run prints is labeled once, drift and reconcile lines included; fails_when=labelScope misses BUDGET_DRIFT or RECONCILED, or labels an already-labeled line twice (adversarial, ship gst467-p1);
  //   why_new=no CLI case above prints drift or reconcile lines; seam=labelScope; no_claim=which commands print them
  test('labelScope labels drift and reconcile lines too, and never twice', () => {
    const tree = { meter_scope: 'tree' } as Ledger;
    const lines = ['RECONCILED: handoff=x child=complete child_used=5', 'BUDGET: used=1', TREE, 'BUDGET_DRIFT: steps=1 step_actual=2', 'GSTACK_RESULT: skill=ship'];
    expect(labelScope(tree, [...lines])).toEqual(['RECONCILED: handoff=x child=complete child_used=5', TREE, 'BUDGET: used=1', TREE, 'BUDGET_DRIFT: steps=1 step_actual=2', TREE, 'GSTACK_RESULT: skill=ship']);
    expect(labelScope({} as Ledger, [...lines])).toEqual(lines);
  });

  // Value: protects=a subagent cannot claim its own cost while reading the root counter; fails_when=start accepts --meter-scope self from a subagent metering "this", or the refusal lacks its code and fix;
  //   why_new=GST-467; seam=none; no_claim=whether the brief sets the subagent flag
  test('a subagent metering "this" that asks for a self scope is refused with METER_SCOPE_PARENT and a fix', () => {
    const h = fresh();
    for (const [args, env] of [[['--subagent'], {}], [[], { GSTACK_SHIP_SUBAGENT: '1' }]] as const) {
      const r = h.sb(['start', '--record', h.record(), '--mode', 'observe', '--reading', '1000000', '--reading-from', 'this', '--meter-scope', 'self', ...args], env);
      expect(r.code).toBe(2);
      expect(r.err).toContain('(METER_SCOPE_PARENT)');
      expect(r.err).toContain('--meter-scope tree');
    }
    const bad = h.sb(['start', '--record', h.record(), '--reading', '1', '--meter-scope', 'mine']);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('--meter-scope');
    expect(RESULT_CODES.METER_SCOPE_PARENT.fix).toContain('--meter-scope tree');
    expect(fs.readFileSync(path.join(ROOT, 'crew/docs/troubleshooting.md'), 'utf8')).toContain(`<a id="${RESULT_CODES.METER_SCOPE_PARENT.anchor}"></a>`);
  });

  // Value: protects=the Capy skill has the thread that owns the PR run /ship and read its own counter, and the docs say how a subagent's reading is scoped and where exact cost comes from; fails_when=the skill drops the own-thread reading, sends /ship back to a subagent, or docs/ship-budget.md drops --meter-scope tree or the root-replay pointer;
  //   why_new=GST-467, GST-3466 (the G1 trial: /ship runs in the calling thread); seam=none; no_claim=agent compliance
  test('the Capy skill has the thread running /ship read its own counter and start no /ship subagent; docs/ship-budget.md keeps the tree scope and root replay pointer', () => {
    const skill = fs.readFileSync(path.join(ROOT, 'capy/skill/gstack/SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(skill).toContain('tools.thread.get({ thread_id: "<your own jam id>" })` (the thread running /gstack-ship, its subagents included)');
    expect(skill).toContain('never start a subagent to run /gstack-ship');
    expect(skill).not.toContain('--reading-from this --meter-scope tree');
    const doc = fs.readFileSync(path.join(ROOT, 'docs/ship-budget.md'), 'utf8').replace(/\s+/g, ' ');
    expect(doc).toContain('--meter-scope tree');
    expect(doc).toContain(TREE);
    expect(doc).toContain('root replay thread');
  });
});
