/**
 * /test-audit is listed where every skill is listed, templates look up saved
 * test plans through gstack-test-plan-find, and docs/test-value-bar.md keeps
 * its behavior-first rules. The paid case in test/skill-e2e-test-value.test.ts
 * carries what /test-audit does.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expectAbsent, expectMentions, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

describe('template contracts', () => {
  test('template ratchet rejects branch suffix globs (*-"$BRANCH"-*) and bare ls -t *-test-plan-*', () => {
    const BAD_SUFFIX_GLOB = /\*-"?\$\{?BRANCH\}?"?-/;
    const BAD_BARE_TEST_PLAN_LS = /\bls\s+-t\b[^\n]*test-plan-/;
    const scanText = (text: string) => text.split('\n').flatMap((line, i) => {
      const hits: string[] = [];
      if (BAD_SUFFIX_GLOB.test(line)) hits.push(`line ${i + 1}: suffix-glob`);
      if (BAD_BARE_TEST_PLAN_LS.test(line)) hits.push(`line ${i + 1}: bare-ls-test-plan`);
      return hits;
    });
    // Negative controls: the ratchet must reject each banned pattern.
    expect(scanText('ls -t "$GSTACK_STATE_ROOT"/projects/$SLUG/*-"$BRANCH"-eng-review-test-plan-*.md')).toEqual(['line 1: suffix-glob', 'line 1: bare-ls-test-plan']);
    expect(scanText('ls -t "$GSTACK_STATE_ROOT"/projects/$SLUG/*-test-plan-*.md 2>/dev/null | head -1')).toEqual(['line 1: bare-ls-test-plan']);
    expect(scanText('for f in "$DIR"/*-"${BRANCH}"-design-*.md; do')).toEqual(['line 1: suffix-glob']);
    expect(scanText('TEST_PLAN=$(~/.claude/skills/gstack/bin/gstack-test-plan-find "$SLUG" "$BRANCH")')).toEqual([]);

    const templates = spawnSync('git', ['ls-files', '*.tmpl'], { cwd: ROOT, encoding: 'utf8', timeout: 10_000 }).stdout.split('\n').filter(Boolean);
    expect(templates.length).toBeGreaterThan(50);
    const offenders: string[] = [];
    for (const file of templates) {
      for (const hit of scanText(read(file))) offenders.push(`${file}:${hit}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('docs and registration', () => {
  test('/test-audit appears in every registration list', () => {
    const lists: [string, string][] = [
      ['docs/skills.md', '`/write-skill`, `/test-audit`, `/deslop-shared-libs`'],
      ['docs/skills.md', '| [`/test-audit`](#test-audit) |'],
      ['docs/skills.md', '## `/test-audit`'],
      ['gstack/llms.txt', '[/test-audit](test-audit/SKILL.md)'],
      ['SKILL.md.tmpl', 'invoke `/test-audit`'],
      ['docs/PROJECT_STRUCTURE.md', 'test-audit/'],
      ['test/fixtures/context-budget.json', '"test-audit":'],
      ['test/helpers/touchfiles-data.ts', "'test-audit-report-only': ['test-audit/**'"],
    ];
    expect(lists.filter(([file, text]) => !read(file).includes(text)).map(([file, text]) => `${file}: ${text}`)).toEqual([]);
    expect(read('README.md').split('/deslop-shared-libs, /test-audit, /ship').length - 1).toBe(0);
  });
});

describe('headless E2E routing', () => {
  test('docs/test-value-bar.md aligns with behavior-first rules, fast invariant unit tests, and external-boundary guards', () => {
    const docs = read('docs/test-value-bar.md');
    expectTokens(docs, ['[→E2E] (headless)', '[→E2E] (browser)', '--add-include digital-twin'], 'docs/test-value-bar.md');
    expectAbsent(docs, ['./setup --help', './setup --add-include'], 'docs/test-value-bar.md');
    expectMentions(docs, [['stripe-mock', 'local'], ['stripe cli', 'remote sandbox']], 'docs/test-value-bar.md');
    expectMentions(docs, [
      ['mock choreography', 'private helper'],
      ['parsers', 'state machines', 'storage invariants'],
      ['at-most-once stripe debit', 'zero messages sent without consent'],
    ], 'docs/test-value-bar.md');
  });
});
