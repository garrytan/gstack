/**
 * lib/skill-triggers.ts: the trigger-first wording rule for harness listings
 * (Hermes description leads, router lines), on its branches the full-catalog
 * render tests in test/harness-register.test.ts never reach because every
 * current skill has a trigger sentence and a triggers list.
 *
 * Value: protects=Hermes descriptions keep every non-trigger sentence and the (gstack) tag; router/lead fallbacks stay trigger-first and within max;
 *   fails_when=withTriggerLead drops the wrong sentence or the tag, or a fallback branch (no trigger sentence, no triggers, overlong entry) exceeds max or loses its lead;
 *   why_new=the render tests check only the lead's prefix and length over skills that all take the triggers-list branch; seam=none;
 *   no_claim=how any harness ranks or shows the text (pure string functions; synthetic descriptions)
 */
import { describe, expect, test } from 'bun:test';
import { boundarySentence, frontmatterList, hasBoundaryClause, routerLine, triggerList, withTriggerLead } from '../lib/skill-triggers';

const DESC = 'Pre-landing PR review. Analyzes the diff for structural issues. Use when asked to "review this PR" or "check my diff". Proactively suggest before a merge. (gstack)';
const TRIGGERS = ['review this pr', 'code review', 'check my diff', 'pre-landing review'];

describe('withTriggerLead (Hermes descriptions)', () => {
  test('a triggers-list lead replaces the trigger sentence; every other sentence and the (gstack) tag stay, once', () => {
    const [lead, rest, ...more] = withTriggerLead(DESC, TRIGGERS, 57).split('\n');
    expect(more).toEqual([]);
    expect(lead).toStartWith('Use for: review this pr');
    expect(lead.length).toBeLessThanOrEqual(57);
    expect(rest).toBe('Pre-landing PR review. Analyzes the diff for structural issues. Proactively suggest before a merge. (gstack)');
  });

  test('without triggers the lead is the trigger sentence cut at a word, and the whole description follows unchanged', () => {
    const [lead, ...rest] = withTriggerLead(DESC, [], 40).split('\n');
    expect(lead).toStartWith('Use when asked to');
    expect(lead).toEndWith('...');
    expect(lead.length).toBeLessThanOrEqual(40);
    expect(rest.join('\n')).toBe(DESC);
  });
});

describe('routerLine (router-mode targets)', () => {
  const cases: Array<[string, string, string[], number, (line: string) => void]> = [
    ['trigger sentence and first sentence both fit', 'Debug a crash. Use to find the root cause.', [], 160,
      l => expect(l).toBe('Use to find the root cause. Debug a crash.')],
    ['trigger sentence alone when both do not fit', DESC, [], 60,
      l => { expect(l).toStartWith('Use when asked to'); expect(l).not.toContain('Pre-landing'); }],
    ['no trigger sentence: the triggers list leads', 'Pre-landing PR review. Analyzes the diff.', TRIGGERS, 160,
      l => expect(l).toStartWith('Use for: review this pr, code review')],
    ['the catalog-trimmed "Use for:" clause gives way to the full triggers list', 'Pre-landing PR review. Use for: review this pr, code review. (gstack)', TRIGGERS, 160,
      l => expect(l).toBe('Use for: review this pr, code review, check my diff, pre-landing review. Pre-landing PR review.')],
    ['neither: the first sentence, cut at a word', 'A very long first sentence about a workflow that goes on and on and on.', [], 40,
      l => { expect(l).toStartWith('A very long first sentence'); expect(l).toEndWith('...'); }],
  ];
  for (const [name, desc, triggers, max, check] of cases) {
    test(name, () => {
      const line = routerLine(desc, triggers, max);
      expect(line.length).toBeLessThanOrEqual(max);
      check(line);
    });
  }
});

test('triggerList: an entry longer than max is cut to fit instead of overflowing', () => {
  const lead = triggerList(['find out why the nightly deploy pipeline keeps failing on the staging cluster'], 57);
  expect(lead).toStartWith('Use for: find out why');
  expect(lead).toEndWith('...');
  expect(lead.length).toBeLessThanOrEqual(57);
});

test('frontmatterList reads one block list, unquoting values and stopping at the next field', () => {
  const md = '---\nname: x\ntriggers:\n  - "quoted one"\n  - \'single\'\n  - plain\nallowed-tools:\n  - Bash\n---\nbody\n  - not frontmatter\n';
  expect(frontmatterList(md, 'triggers')).toEqual(['quoted one', 'single', 'plain']);
  expect(frontmatterList(md, 'voice-triggers')).toEqual([]);
  expect(frontmatterList('no frontmatter\ntriggers:\n  - x\n', 'triggers')).toEqual([]);
});

describe('boundarySentence and hasBoundaryClause', () => {
  test('extracts short scope and negative-trigger boundary sentences', () => {
    expect(boundarySentence('Finds bugs. For report-only mode, use /qa-only. Use when testing.')).toBe('For report-only mode, use /qa-only.');
    expect(boundarySentence('Code dashboard. Not for single-file lint questions.')).toBe('Not for single-file lint questions.');
    expect(boundarySentence('Finds extractions. Recommendations only.')).toBe('Recommendations only.');
    expect(boundarySentence('Finds duplicate tests. Report-only unless you approve a batch.')).toBe('Report-only unless you approve a batch.');
    expect(boundarySentence('Runs checks. No negative boundary here.')).toBe('');
  });

  test('detects inline boundary clauses in leads without false positives on positive tool mentions', () => {
    expect(hasBoundaryClause('Test apps (for report-only, use /qa-only).')).toBe(true);
    expect(hasBoundaryClause('Report bugs (to fix bugs, use /qa).')).toBe(true);
    expect(hasBoundaryClause('Guardrails (not for general coding cautions).')).toBe(true);
    expect(hasBoundaryClause('Find duplicated utilities (report-only).')).toBe(true);
    expect(hasBoundaryClause('Use /browse to inspect web pages.')).toBe(false);
    expect(hasBoundaryClause('Plain one-line summary.')).toBe(false);
  });

  test('Hermes withTriggerLead on qa/SKILL.md.tmpl preserves worker/webhook scope and /qa-only handoff', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const tmpl = fs.readFileSync(path.join(import.meta.dir, '..', 'qa', 'SKILL.md.tmpl'), 'utf8');
    const fm = tmpl.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const parsed = Bun.YAML.parse(fm) as { description: string; triggers: string[] };
    const hermes = withTriggerLead(parsed.description, parsed.triggers, 57);
    expect(hermes).toContain('worker');
    expect(hermes).toContain('webhook');
    expect(hermes).toContain('/qa-only');
  });
});
