/**
 * GST-2495: every blocking reader's reply carries `REVIEW_VERDICT: blocking=<n>[ at=<path>:<line>,...]`, and collect checks it
 * against the findings it parses instead of inferring "nothing blocks" from prose (docs/review-policy.md#verdict-line). The
 * controls are test/fixtures/review-ledger/verdict-controls.json: the GSTA-521 probe lines, FOUN-298's native reply
 * (founderstar#926), #3901's verdict line and CAPY-1's fix-check (qm #3567) and red-team (qm #3589) summaries.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseFindings, parseReply, rank, statesNoBlocks } from '../lib/review-ledger';
import { parseVerdict, withoutVerdictLines } from '../lib/review-verdict';

/** Every reader role a saved ledger can name; all but the red team and the outside voice are retired. */
const BRIEF_ROLES = ['specialist', 'specialist-batched', 'red-team', 'adversarial-native', 'outside-voice', 'fix-check', 'targeted'] as const;
const ROOT = path.resolve(import.meta.dir, '..');
const CONTROLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/review-ledger/verdict-controls.json'), 'utf8')) as { probes: string[]; outputs: Record<string, string> };
const TREE = `REVIEWED_TREE: ${'a'.repeat(40)} /workspace/app`;
const blocking = (fs: Array<{ label: string; raw: string }>) => fs.filter(f => (rank(f.label) ?? 0) >= 4 && !statesNoBlocks(f.raw)).length;
const reply = (body: string, line?: string) => [TREE, ...(line === undefined ? [] : [line]), '', body].join('\n');
const asked = (role: string, out: string, raises = true) => parseReply(role, out, raises, true);

describe('the REVIEW_VERDICT line', () => {
  test('grammar: count, optional locations, wrappers; fenced lines ignored; identical repeats count once, differing ones are malformed', () => {
    expect(parseVerdict('REVIEW_VERDICT: blocking=0')).toEqual({ state: 'valid', blocking: 0, at: [] });
    expect(parseVerdict('x\n**REVIEW_VERDICT: blocking=2 at=lib/a.ts:3,b.md:9**')).toEqual({ state: 'valid', blocking: 2, at: ['lib/a.ts:3', 'b.md:9'] });
    expect(parseVerdict('- `REVIEW_VERDICT: blocking=1`')).toEqual({ state: 'valid', blocking: 1, at: [] });
    expect(parseVerdict('REVIEW_VERDICT: blocking=1\nREVIEW_VERDICT: blocking=1')).toEqual({ state: 'valid', blocking: 1, at: [] });
    expect(parseVerdict('no line here').state).toBe('missing');
    expect(parseVerdict('```\nREVIEW_VERDICT: blocking=0\n```').state).toBe('missing');
    for (const bad of ['REVIEW_VERDICT: blocking=two', 'REVIEW_VERDICT: blocking=0 at=lib/a.ts:3', 'REVIEW_VERDICT: blocking=100', 'REVIEW_VERDICT: none',
      'REVIEW_VERDICT: blocking=1 at=somewhere', 'REVIEW_VERDICT: blocking=0\nREVIEW_VERDICT: blocking=1', 'review_verdict: blocking=0 trailing words']) expect(parseVerdict(bad).state, bad).toBe('malformed');
    expect(withoutVerdictLines('a\nREVIEW_VERDICT: blocking=0\n```\nREVIEW_VERDICT: blocking=9\n```')).toBe('a\n```\nREVIEW_VERDICT: blocking=9\n```');
  });
});

describe('negative controls on every blocking role, both review classes', () => {
  // A valid line lowers nothing by itself (Captain ruling D1, 2026-11-14): no probe line, role or line state stops blocking.
  for (const role of BRIEF_ROLES) for (const raises of [true, false]) {
    test(`${role} ${raises ? 'gate' : 'relaxed'} class`, () => {
      const lowered: number[] = [];
      for (const [i, p] of CONTROLS.probes.entries()) {
        const main = parseFindings(role, reply(p), raises);
        for (const line of [undefined, 'REVIEW_VERDICT: blocking=none', 'REVIEW_VERDICT: blocking=0\nREVIEW_VERDICT: blocking=1']) {
          expect(asked(role, reply(p, line), raises).findings.map(f => [f.label, f.raw]), `${i} ${line}`).toEqual(main.map(f => [f.label, f.raw]));
        }
        // A declared blocker the parser missed always blocks; unlocated ones share one row, so blocking_found counts them once.
        for (const n of [1, 2]) expect(blocking(asked(role, reply(p, `REVIEW_VERDICT: blocking=${n}`), raises).findings), `${i} blocking=${n}`).toBeGreaterThanOrEqual(1);
        const zero = asked(role, reply(p, 'REVIEW_VERDICT: blocking=0'), raises).findings;
        if (blocking(main) && !blocking(zero)) lowered.push(i);
      }
      expect(lowered).toEqual([]);
    });
  }

  test('FOUN-298: blocking=0 keeps CRITICAL,Low,Low,Low and makes the summary row a candidate the lead may lower; with no line nothing is flagged', () => {
    const out = CONTROLS.outputs.foun298!;
    const at = out.replace(/^(REVIEWED_TREE: .*)$/m, '$1\nREVIEW_VERDICT: blocking=0');
    for (const raises of [true, false]) {
      const r = asked('adversarial-native', at, raises);
      expect(r.findings.map(f => [f.label, f.summary ?? false])).toEqual([['CRITICAL', true], ['Low', false], ['Low', false], ['Low', false]]);
      expect(r.verdict).toEqual({ state: 'valid', parsed: 1, declared: 0, agrees: false });
      expect(asked('adversarial-native', out, raises).findings.some(f => f.summary)).toBe(false);
      expect(asked('adversarial-native', out, raises).findings.map(f => f.label)).toEqual(['CRITICAL', 'Low', 'Low', 'Low']);
      expect(asked('adversarial-native', at.replace('blocking=0', 'blocking=1'), raises).verdict).toMatchObject({ declared: 1, parsed: 1, agrees: true });
    }
  });

  test('#3901: without a line every role parses as on main', () => {
    for (const role of BRIEF_ROLES) for (const raises of [true, false]) expect(asked(role, CONTROLS.outputs.pr3901!, raises).findings).toEqual(parseFindings(role, CONTROLS.outputs.pr3901!, raises));
  });

  test('CAPY-1 (qm #3567 fix-check, qm #3589 red-team): blocking=0 keeps the CRITICAL row but makes it a summary candidate; no line keeps it a plain CRITICAL', () => {
    for (const key of ['capy1_fix_check', 'capy1_red_team']) for (const role of BRIEF_ROLES) {
      const out = CONTROLS.outputs[key]!;
      const zero = asked(role, out.replace(/^(REVIEWED_TREE: .*)$/m, '$1\nREVIEW_VERDICT: blocking=0'));
      expect(zero.findings.map(f => [f.label, f.summary ?? false]), `${key} ${role}`).toEqual([['INFORMATIONAL', false], ['CRITICAL', true]]);
      expect(zero.verdict).toMatchObject({ declared: 0, parsed: 1, agrees: false });
      expect(asked(role, out).findings.map(f => [f.label, f.summary ?? false])).toEqual([['INFORMATIONAL', false], ['CRITICAL', false]]);
      expect(asked(role, out.replace(/^(REVIEWED_TREE: .*)$/m, '$1\nREVIEW_VERDICT: blocking=1')).findings.map(f => [f.label, f.summary ?? false])).toEqual([['INFORMATIONAL', false], ['CRITICAL', false]]);
    }
  });

  test('positive phrasings under blocking=0 still block, as summary candidates the lead may lower with a reason', () => {
    const one = (p: string) => asked('adversarial-native', reply(p, 'REVIEW_VERDICT: blocking=0')).findings.map(f => [f.label, f.summary ?? false]);
    expect(one('Nothing that blocks: one Medium and two Low findings, all FIXABLE.')).toEqual([['CRITICAL', true]]);
    expect(one('Nothing that blocks: three High findings, all FIXABLE.')).toEqual([['CRITICAL', true]]);
    expect(one('Nothing that blocks: two CRITICAL findings, all FIXABLE.')).toEqual([['CRITICAL', true]]);
  });

  test('a real unanchored FIXABLE blocker beside a denial line keeps blocking when the count agrees (Step 11 rerun at 1acb0d5)', () => {
    const out = CONTROLS.outputs.native_relabel_loss!;
    for (const raises of [true, false]) {
      const r = asked('adversarial-native', out, raises);
      expect(r.findings[0]!.label, `raises=${raises}`).toBe(raises ? 'CRITICAL' : parseFindings('adversarial-native', out, raises)[0]!.label);
      expect(r.findings.map(f => [f.label, f.raw])).toEqual(parseFindings('adversarial-native', out, raises).map(f => [f.label, f.raw]));
    }
    const gate = asked('adversarial-native', out);
    expect(blocking(gate.findings)).toBe(2);
    expect(gate.verdict).toMatchObject({ declared: 1, parsed: 2, agrees: false });
    expect(gate.findings.map(f => f.summary ?? false)).toEqual([true, true]);
  });
});

describe('declared more blockers than parsed', () => {
  test('one row per unmatched location and one for the rest, appended after the parsed rows', () => {
    const out = reply('1. **Cache key (key.ts:3).** FIXABLE: key on the tree. Severity: Low. Blocks: no.', 'REVIEW_VERDICT: blocking=3 at=key.ts:3,lib/auth.ts:10');
    const r = asked('adversarial-native', out);
    expect(r.findings.map(f => [f.label, !!f.synthetic])).toEqual([['Low', false], ['CRITICAL', true], ['CRITICAL', true], ['CRITICAL', true]]);
    expect(r.findings[1]!.raw.startsWith('key.ts:3: REVIEW_VERDICT declared blocking=3, but collect parsed 0')).toBe(true);
    expect(r.findings[2]!.raw.startsWith('lib/auth.ts:10: ')).toBe(true);
    expect(r.findings[3]!.raw).toContain('1 declared blocker with no location named');
    expect(asked('adversarial-native', out.replace('blocking=3 at=key.ts:3,lib/auth.ts:10', 'blocking=1 at=key.ts:3')).findings.map(f => f.raw.split(':')[0])).toEqual(['1. **Cache key (key.ts', 'key.ts']);
  });
});

describe('the line never colours its neighbour', () => {
  test('in an asked render it is skipped; main\'s parser (no ask) still raises the shapes it always did', () => {
    const next = 'I found no Critical findings and two Low findings.';
    const out = `${TREE}\nREVIEW_VERDICT: blocking=0\n${next}`;
    expect(asked('fix-check', out).findings).toEqual(parseFindings('fix-check', `${TREE}\n${next}`));
    expect(parseFindings('fix-check', `${TREE}\n${next}`).map(f => f.label)).toEqual(['Low']);
    const pinned = parseFindings('fix-check', out).map(f => f.label);
    expect(pinned).toEqual(parseFindings('fix-check', out).map(f => f.label));
    for (const role of BRIEF_ROLES) for (const p of CONTROLS.probes) {
      const without = parseFindings(role, reply(p));
      const withLine = parseFindings(role, reply(p, 'REVIEW_VERDICT: blocking=0'));
      expect(blocking(withLine), `${role} ${p}`).toBeGreaterThanOrEqual(blocking(without));
    }
  });
});

describe('a finding line that names REVIEW_VERDICT is never stripped', () => {
  test('prose about the token is no attempt, and a malformed attempt keeps its line for the parser', () => {
    const finding = '1. REVIEW_VERDICT parsing in lib/a.ts:3 drops findings. CRITICAL. Blocks: yes';
    const r = asked('specialist/testing', reply(finding, 'REVIEW_VERDICT: blocking=1 at=lib/a.ts:3'));
    expect(r.findings.filter(f => f.label === 'CRITICAL').length).toBeGreaterThanOrEqual(1);
    expect(r.verdict?.state).toBe('valid');
    expect(r.verdict?.agrees).toBe(true);
    const malformed = '- REVIEW_VERDICT: lines in lib/a.ts:3 are dropped. CRITICAL. Blocks: yes';
    const m = asked('specialist/testing', reply(malformed));
    expect(m.verdict?.state).toBe('malformed');
    expect(blocking(m.findings)).toBe(blocking(parseFindings('specialist/testing', reply(malformed))));
    expect(blocking(m.findings)).toBeGreaterThanOrEqual(1);
  });
});
