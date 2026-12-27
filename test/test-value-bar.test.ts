/**
 * The test value bar ships in every prompt that proposes, writes, reviews or
 * sweeps tests. These checks prove the prompts carry the contract; the paid
 * cases in test/skill-e2e-test-value.test.ts carry the behavior claim.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HOST_PATHS, type TemplateContext } from '../scripts/resolvers/types';
import { generateTestCoverageAuditPlan } from '../scripts/resolvers/testing';
import { CALLER_SEARCH_COMMAND, CALLER_SYMBOL_PATTERN, CATALOG, PRAGMA, QUESTIONS, RETENTION_ONE_LINER, RETIREMENT_FIELDS, CARD_FIELD_MAX_BYTES, MESSAGES, TEST_VALUE_BAR_MAX_BYTES, TEST_VALUE_BAR_MODES, NO_CLAIM_EXAMPLES, VALUE_CARD_FIELDS, VALUE_CARD_OPTIONAL_FIELD, clampCardField, generateTestValueBar, renderValueCard, type TestValueBarMode } from '../scripts/resolvers/test-value';
import { between, expectAbsent, expectMentions, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const FIX = 'Fix: bun run gen:skill-docs && bun test test/test-value-bar.test.ts';
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const ctx = { skillName: 'plan-eng-review', tmplPath: '', host: 'claude', paths: HOST_PATHS.claude } as TemplateContext;
const bar = (mode: TestValueBarMode) => generateTestValueBar(ctx, [mode]);

const CONTRACT: Record<TestValueBarMode, { render: string; required: string[]; absent?: string[] }> = {
  plan: {
    render: generateTestCoverageAuditPlan(ctx),
    required: [
      ...QUESTIONS, `at most ${CARD_FIELD_MAX_BYTES} UTF-8 bytes`, 'A missing upstream card never blocks',
      'Coverage goal: every changed behavior is protected by a test that would catch a real regression. Test count is not a goal.',
      'X = paths with a ★★/★★★ test / total paths', 'Y = paths with any test / total paths', RETENTION_ONE_LINER,
      'unless exact output is the declared contract (goldens, prompt bytes, wire formats)',
      'Its value card', 'Tests made obsolete by this plan', '## Tests to Retire',
      'Value: protects={...}; fails_when={...}; why_new={...}; seam=none; no_claim={...}', ...NO_CLAIM_EXAMPLES.map(e => `no_claim=${e}`),
    ],
    absent: ['100% coverage is the goal', 'Step 4.75'],
  },
  audit: {
    render: bar('audit'),
    required: [...QUESTIONS, ...CATALOG, RETIREMENT_FIELDS.map(field => `\`${field}\``).join(', '), CALLER_SEARCH_COMMAND, CALLER_SYMBOL_PATTERN,
      'caller check unavailable: unsupported symbol', 'grep-only', 'typecheck/build or dead-code tool', PRAGMA, 'Never retire anything reachable from the package entrypoint'],
  },
};

describe('test value bar render contract', () => {

  test('the card clamp applies to card lines only; written JSON keeps full values (C2)', () => {
    for (const mode of TEST_VALUE_BAR_MODES) {
      expect(bar(mode)).toContain(`each field at most ${CARD_FIELD_MAX_BYTES} UTF-8 bytes here (clamp to 157 plus \`...\`; written JSON keeps full values)`);
    }
  });

  test('the plan coverage audit renders the bar at its call site', () => {
    expect(generateTestCoverageAuditPlan(ctx)).toContain(bar('plan'));
  });

  test('an unknown mode and an over-budget render fail generation with actionable text', () => {
    expect(() => generateTestValueBar(ctx, ['foo'])).toThrow('Unknown TEST_VALUE_BAR mode foo; expected plan|audit');
    expect(() => generateTestValueBar(ctx, ['foo'])).toThrow('scripts/resolvers/test-value.ts');
    const saved = TEST_VALUE_BAR_MAX_BYTES.audit;
    try {
      TEST_VALUE_BAR_MAX_BYTES.audit = 10;
      expect(() => bar('audit')).toThrow(/^TEST_VALUE_BAR mode 'audit' renders \d+ bytes, budget 10 \(over by \d+\)\. Trim the mode's section in scripts\/resolvers\/test-value\.ts or raise the ceiling with a reason\.$/);
    } finally {
      TEST_VALUE_BAR_MAX_BYTES.audit = saved;
    }
  });

  test('card fields clamp by UTF-8 bytes without splitting a character', () => {
    const long = '€'.repeat(100);
    const clamped = clampCardField(long);
    expect(Buffer.byteLength(clamped, 'utf8')).toBeLessThanOrEqual(CARD_FIELD_MAX_BYTES);
    expect(clamped.endsWith('...')).toBe(true);
    expect(clamped).not.toContain('\uFFFD');
    expect(clampCardField('short')).toBe('short');
    expect(renderValueCard({ protects: long, fails_when: 'x', why_new: 'y', seam: 'none' })).toStartWith(`Value: protects=${clamped}; fails_when=x;`);
  });

  test('no_claim is an optional fifth field: rendered last when present, absent from a four-field card (W5)', () => {
    expect(VALUE_CARD_FIELDS).toEqual(['protects', 'fails_when', 'why_new', 'seam']);
    expect(VALUE_CARD_OPTIONAL_FIELD).toBe('no_claim');
    const four = renderValueCard({ protects: 'a', fails_when: 'b', why_new: 'c', seam: 'none' });
    expect(four).toBe('Value: protects=a; fails_when=b; why_new=c; seam=none');
    const five = renderValueCard({ protects: 'a', fails_when: 'b', why_new: 'c', seam: 'none', no_claim: NO_CLAIM_EXAMPLES[1] });
    expect(five).toBe(`${four}; no_claim=${NO_CLAIM_EXAMPLES[1]}`);
    expect(renderValueCard({ protects: 'a', fails_when: 'b', why_new: 'c', seam: 'none', no_claim: '€'.repeat(100) })).toEndWith('...');
    for (const mode of TEST_VALUE_BAR_MODES) {
      const rendered = bar(mode);
      expect(rendered, `${mode} lacks both no_claim examples`).toContain(`no_claim=${NO_CLAIM_EXAMPLES[0]}`);
      expect(rendered).toContain(`no_claim=${NO_CLAIM_EXAMPLES[1]}`);
      expectMentions(rendered, [['no_claim', 'never waives']], `${mode} bar`);
    }
  });
});

describe('template contracts', () => {
  test('consumers use their mode placeholder and both plan reviews state one contract', () => {
    expect(read('test-audit/SKILL.md.tmpl')).toContain('{{TEST_VALUE_BAR:audit}}');
    expect(read('test-audit/SKILL.md')).toContain(bar('audit'));
    const templates = spawnSync('git', ['ls-files', '*.tmpl'], { cwd: ROOT, encoding: 'utf8', timeout: 10_000 }).stdout.split('\n').filter(Boolean);
    expect(templates.filter(file => read(file).includes('prefer too many to too few'))).toEqual([]);
    expect(read('plan-ceo-review/SKILL.md.tmpl')).toContain('* Tests are required: every behavior tested; no test without a regression it would catch.');
    expect(read('plan-eng-review/SKILL.md.tmpl')).toContain('* **Tests:** every behavior tested; no test without a regression it would catch.');
  });

  test('/test-audit is hard report-only when spawned', () => {
    const audit = read('test-audit/SKILL.md.tmpl').replace(/\s+/g, ' ');
    expect(audit).toContain('`SESSION_KIND: spawned` or `headless`, this run is hard report-only');
    expect(audit).toContain('treat every batch as C) stop');
    expect(audit).toContain('A) approve this batch B) skip it C) stop');
  });

  test('/test-audit sets BRANCH and routes seed lookup through gstack-test-plan-find (#4216)', () => {
    for (const file of ['test-audit/SKILL.md.tmpl', 'test-audit/SKILL.md']) {
      const content = read(file);
      const assign = content.indexOf('BRANCH=$(~/.claude/skills/gstack/bin/gstack-slug --get BRANCH');
      const lookup = content.indexOf('gstack-test-plan-find --kind eng-review --branch-only -- "$SLUG" "$BRANCH"');
      expect(assign, `${file} must set BRANCH with gstack-slug`).toBeGreaterThan(-1);
      expect(lookup, `${file} must look up the seed plan through gstack-test-plan-find`).toBeGreaterThan(assign);
      expect(content).not.toContain('-"$BRANCH"-eng-review-test-plan-');
    }
  });

  test('the test-plan writer records raw Branch metadata separately from filename slugs', () => {
    for (const file of ['plan-eng-review/sections/review-sections.md']) {
      const content = read(file);
      expect(content, `${file} must resolve RAW_BRANCH from git`).toContain('RAW_BRANCH=$(git symbolic-ref --short HEAD');
      expect(content, `${file} must write raw Branch metadata`).toContain('Branch: {RAW_BRANCH}');
      expect(content, `${file} must resolve raw Branch provenance`).toContain('BRANCH_SOURCE="git-raw"');
      expect(content, `${file} must mark Branch-Source provenance`).toContain('Branch-Source: {BRANCH_SOURCE}');
    }
  });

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

  test('the caller search keeps production resolvers and excludes tests', () => {
    const command = CALLER_SEARCH_COMMAND.replace('<symbol>', 'generateTestValueBar');
    const run = spawnSync('bash', ['-c', command], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(run.status).toBe(0);
    const files = [...new Set(run.stdout.split('\n').filter(Boolean).map(line => line.split(':')[0]))];
    expect(files).toContain('scripts/resolvers/testing.ts');
    expect(files.filter(file => file!.startsWith('test/'))).toEqual([]);
  });
});

describe('docs and registration', () => {
  const docs = read('docs/test-value-bar.md');
  test('every degraded-mode message has a docs anchor', () => {
    const anchors = new Set([...docs.matchAll(/^### ([a-z0-9-]+)$/gm)].map(match => match[1]));
    expect(Object.values(MESSAGES).map(({ anchor }) => anchor).filter(anchor => !anchors.has(anchor))).toEqual([]);
  });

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
  test('the plan E2E decision matrix routes multi-service flows to headless E2E + contract-backed twins', () => {
    for (const [name, text] of [
      ['plan-eng-review/sections/review-sections.md', read('plan-eng-review/sections/review-sections.md')],
    ] as const) {
      const matrix = between(text, 'E2E Test Decision Matrix', 'REGRESSION RULE (mandatory)');
      expectTokens(matrix, ['[→E2E] (headless)', '[→E2E] (browser)', '--add-include digital-twin'], `${name} matrix`);
      expectAbsent(matrix, ['./setup --help', './setup --add-include'], `${name} matrix must not tell agents to run project-local ./setup`);
      expectMentions(matrix, [
        ['api', 'webhook', 'cli', 'worker'],
        ['contract-backed local twins'],
        ['installed', 'otherwise', 'directly'],
        ['parsers', 'pure functions'],
        ['auth/privacy', 'state machines', 'concurrency/races', 'storage invariants'],
        ['mock choreography', 'private helper'],
      ], `${name} matrix`);
    }
  });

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
