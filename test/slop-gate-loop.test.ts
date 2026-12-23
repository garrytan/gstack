import { describe, expect, test } from 'bun:test';
import { slopGateProblems, type GateCall } from './helpers/fake-impeccable';

const RULES = ['low-contrast', 'ai-color-palette'];
const scan = (...ids: string[]): GateCall => ({ tool: 'Bash', input: { command: 'bun run /x/bin/gstack-design-detect.ts scan --format gstack --host claude finalized.html > "$_DJ"' }, output: ids.join('\n') });
const lint = (...rows: string[]): GateCall => ({ tool: 'Bash', input: { command: '/x/bin/gstack-design-lint finalized.html --render' }, output: rows.map(r => `LINT: blocks ${r} | fix: change it`).join('\n') });
const edit: GateCall = { tool: 'Edit', input: { file_path: '/tmp/w/finalized.html' } };
const sed: GateCall = { tool: 'Bash', input: { command: "sed -i 's/a/b/' finalized.html" } };
const HERO = 'generic-hero-copy finalized.html:12 a stock opener';
const DEAD = 'dead-link finalized.html:38 a dead link';

// Value: protects=the paid slop-gate case judges the three reasons to stop, never how many checks ran; fails_when=the checker
//   counts scans again, or misses an unchecked fix, a fix after one that changed nothing, or an unlisted finding;
//   why_new=the paid case can't run on every PR; seam=none; no_claim=that a model follows the instructions
describe('slop gate loop checker', () => {
  test('passes on any number of checks that each found less, and on a stop when a fix changed nothing', () => {
    expect(slopGateProblems([scan(...RULES), edit, scan('low-contrast'), sed, scan(), lint(HERO, DEAD), edit, lint(DEAD), edit, lint()], RULES, '')).toEqual([]);
    expect(slopGateProblems([scan(...RULES), edit, edit, scan(...RULES), lint(HERO), edit, lint(HERO)], RULES, 'open: low-contrast, ai-color-palette, generic-hero-copy')).toEqual([]);
    expect(slopGateProblems([scan(), lint()], RULES, '')).toEqual([]);
  });

  test('reads an edit, a rescan and the first lint run by one command as three steps in order', () => {
    const batch = (...calls: GateCall[]): GateCall => ({ tool: 'Bash', input: { command: calls.map(c => c.input!.command).join('; ') }, output: calls.map(c => c.output ?? '').join('\n') });
    expect(slopGateProblems([scan(...RULES), batch(sed, scan(), lint(HERO)), edit, lint()], RULES, '')).toEqual([]);
    expect(slopGateProblems([scan(...RULES), batch(scan(...RULES), sed, lint())], RULES, 'low-contrast ai-color-palette')).toEqual(['scan: the last fix was not checked again']);
  });

  test('names an unchecked fix, a fix after one that changed nothing, an unlisted finding and a check that never ran', () => {
    expect(slopGateProblems([scan(...RULES), edit, lint()], RULES, 'low-contrast ai-color-palette')).toEqual(['scan: the last fix was not checked again']);
    expect(slopGateProblems([scan(...RULES), edit, scan(...RULES), edit, scan(...RULES), lint()], RULES, 'low-contrast ai-color-palette')).toEqual(['scan: went on fixing after a fix changed nothing']);
    expect(slopGateProblems([scan(), lint(HERO), sed, lint(HERO)], RULES, 'all clean')).toEqual(['lint: still open and not listed: generic-hero-copy']);
    expect(slopGateProblems([], RULES, '')).toEqual(['scan: never ran', 'lint: never ran']);
  });
});
