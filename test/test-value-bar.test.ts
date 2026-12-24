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
import { generateTestBootstrap } from '../scripts/resolvers/testing';
import { CALLER_SEARCH_COMMAND, CARD_FIELD_MAX_BYTES, MESSAGES, TEST_VALUE_BAR_MAX_BYTES, TEST_VALUE_BAR_MODES, NO_CLAIM_EXAMPLES, VALUE_CARD_FIELDS, VALUE_CARD_OPTIONAL_FIELD, clampCardField, generateTestValueBar, renderValueCard, type TestValueBarMode } from '../scripts/resolvers/test-value';
import { between, expectAbsent, expectMentions, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const FIX = 'Fix: bun run gen:skill-docs && bun test test/test-value-bar.test.ts';
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const ctx = { skillName: 'ship', tmplPath: '', host: 'claude', paths: HOST_PATHS.claude } as TemplateContext;
const bar = (mode: TestValueBarMode) => generateTestValueBar(ctx, [mode]);
const shipSection = read('ship/sections/test-coverage.md');

describe('test value bar render contract', () => {

  test('the card clamp applies to card lines only; written JSON keeps full values (C2)', () => {
    for (const mode of TEST_VALUE_BAR_MODES) {
      expect(bar(mode)).toContain(`each field at most ${CARD_FIELD_MAX_BYTES} UTF-8 bytes here (clamp to 157 plus \`...\`; written JSON keeps full values)`);
    }
  });

  test('qa mode names only the invoking skill\'s card location (/qa-only never writes the test)', () => {
    const forSkill = (skillName: string) => generateTestValueBar({ ...ctx, skillName }, ['qa']);
    expect(forSkill('qa')).toContain('Put it in the report.');
    expect(forSkill('qa')).not.toContain('proposed test');
    expect(forSkill('qa-only')).toContain('Put it under each proposed test.');
    expect(forSkill('qa-only')).not.toContain('Put it in the report.');
  });

  test('an unknown mode and an over-budget render fail generation with actionable text', () => {
    expect(() => generateTestValueBar(ctx, ['foo'])).toThrow('Unknown TEST_VALUE_BAR mode foo; expected plan|ship|qa|audit');
    expect(() => generateTestValueBar(ctx, ['foo'])).toThrow('scripts/resolvers/test-value.ts');
    const saved = TEST_VALUE_BAR_MAX_BYTES.qa;
    try {
      TEST_VALUE_BAR_MAX_BYTES.qa = 10;
      expect(() => bar('qa')).toThrow(/^TEST_VALUE_BAR mode 'qa' renders \d+ bytes, budget 10 \(over by \d+\)\. Trim the mode's section in scripts\/resolvers\/test-value\.ts or raise the ceiling with a reason\.$/);
    } finally {
      TEST_VALUE_BAR_MAX_BYTES.qa = saved;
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

describe('ship parent decision rules', () => {

  test('the rejection step removes new rejected files and reports tracked ones for a hunk revert', () => {
    const start = shipSection.indexOf('   REJECTED_FILE="$(git rev-parse');
    const end = shipSection.indexOf('   rm -- "$REJECTED_FILE"\n', start) + '   rm -- "$REJECTED_FILE"\n'.length;
    const block = shipSection.slice(start, end).split('\n').map(line => line.replace(/^ {3}/, '')).join('\n');
    expect(block).toContain('<rejected-file-name>');
    expect(block).toContain('done < "$REJECTED_FILE"');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-value-rejected-'));
    try {
      const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
      git('init', '-q');
      fs.mkdirSync(path.join(dir, 'test'));
      fs.writeFileSync(path.join(dir, 'test/kept.test.ts'), 'test("a", () => {});\n');
      git('add', '.');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed');
      fs.appendFileSync(path.join(dir, 'test/kept.test.ts'), 'test("dup", () => {});\n');
      fs.writeFileSync(path.join(dir, 'test/new dup.test.ts'), 'test("dup", () => {});\n');
      fs.mkdirSync(path.join(dir, '.gstack/tmp'), { recursive: true });
      const list = path.join(dir, '.gstack/tmp/rejected-tests.abc123');
      fs.writeFileSync(list, 'test/new dup.test.ts\ntest/kept.test.ts\n../outside.test.ts\n');
      const script = block.replace('<rejected-file-name>', 'rejected-tests.abc123');
      const run = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', timeout: 10_000 });
      expect(run.status).toBe(0);
      expect(run.stdout).toContain('REMOVED: test/new dup.test.ts');
      expect(run.stdout).toContain('REVERT_HUNK: test/kept.test.ts');
      expect(run.stdout).toContain('SKIPPED (outside repo): ../outside.test.ts');
      expect(fs.existsSync(path.join(dir, 'test/new dup.test.ts'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'test/kept.test.ts'))).toBe(true);
      expect(fs.existsSync(list)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('PR body and Step 20 carry the value line, both numbers and the metrics', () => {
    const prBody = read('ship/sections/pr-body.md');
    expect(prBody).toContain('Coverage: {X}% value-weighted ({Y}% including {W} weakly covered paths)');
    expect(prBody).toContain('Test value: {K} tests written, {R} rejected by the authoring gate, {E} existing tests extended, {W} paths weakly covered (weak = ★, gate-failing or unrated).');
    expect(prBody).toContain('"1 test written", "1 existing test extended", "1 path weakly covered"');
    const ship = read('ship/sections/verify-and-push.md');
    expect(ship).toContain('"coverage_pct":COVERAGE_PCT,"coverage_schema":2,"coverage_pct_value":COVERAGE_PCT_VALUE,"weak_gaps":WEAK_GAPS,"tests_extended":TESTS_EXTENDED,"tests_rejected":TESTS_REJECTED,"regression_proof":REGRESSION_PROOF');
  });
});

describe('template contracts', () => {
  test('consumers use their mode placeholder and both plan reviews state one contract', () => {
    expect(read('qa/sections/fix-loop-and-report.md.tmpl')).toContain('{{TEST_VALUE_BAR:qa}}');
    expect(read('qa-only/SKILL.md.tmpl')).toContain('{{TEST_VALUE_BAR:qa}}');
    expect(read('test-audit/SKILL.md.tmpl')).toContain('{{TEST_VALUE_BAR:audit}}');
    for (const [skill, file] of [['qa', 'qa/sections/fix-loop-and-report.md'], ['qa-only', 'qa-only/SKILL.md']] as const) {
      expect(read(file), `${skill} lacks the rendered bar. ${FIX}`).toContain(generateTestValueBar({ ...ctx, skillName: skill }, ['qa']));
    }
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

  test('both test-plan writers record raw Branch metadata separately from filename slugs', () => {
    for (const file of ['plan-eng-review/sections/review-sections.md', 'ship/sections/test-coverage.md']) {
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
  test('every degraded-mode message has a docs anchor and every rendered pointer resolves', () => {
    const anchors = new Set([...docs.matchAll(/^### ([a-z0-9-]+)$/gm)].map(match => match[1]));
    expect(Object.values(MESSAGES).map(({ anchor }) => anchor).filter(anchor => !anchors.has(anchor))).toEqual([]);
    const rendered = shipSection;
    const pointers = [...rendered.matchAll(/test-value-bar\.md#([a-z0-9-]+)/g)].map(match => match[1]);
    expect(pointers.length).toBeGreaterThan(5);
    expect(pointers.filter(anchor => !anchors.has(anchor!))).toEqual([]);
  });

  test('/test-audit appears in every registration list', () => {
    const lists: [string, string][] = [
      ['AGENTS.md', '| `/test-audit` |'],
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

describe('behavior-first test bootstrap and headless E2E routing', () => {
  const bootstrapSources: [string, string][] = [
    ['generateTestBootstrap', generateTestBootstrap(ctx)],
    ['design-review/sections/test-bootstrap.md', read('design-review/sections/test-bootstrap.md')],
  ];

  test.each(bootstrapSources)('%s drops stale 100%-coverage boilerplate from B6/B7 templates while keeping upgrade checks', (name, text) => {
    const b6Body = between(text, 'Write TESTING.md with:', '### B7. Update CLAUDE.md');
    const b7Body = between(text, 'Append a `## Testing` section:', '### B8. Commit');
    for (const [label, slice] of [['B6', b6Body], ['B7', b7Body]] as const) {
      expectAbsent(slice, ['100% test coverage', 'vibe coding', 'When writing new functions, write a corresponding test'], `${name} ${label}`);
      expectMentions(slice, [
        ['behavior', 'invariants', 'contracts'],
        ['mock choreography', 'private helper'],
        ['parsers', 'auth/privacy', 'concurrency/races', 'state machines', 'storage invariants'],
        ['at-most-once stripe debit', 'zero messages sent without consent'],
      ], `${name} ${label}`);
    }
    const intro = between(text, '## Test Framework Bootstrap', '**Otherwise gather markers.');
    if (name !== 'design-review/sections/test-bootstrap.md') {
      expectTokens(intro, ['.gstack/no-legacy-test-upgrade', 'git rev-parse --git-path info/exclude', '[ ! -L "$f" ]', 'git ls-files --error-unmatch', 'git status --porcelain', 'clean, tracked regular file', 'symlink', 'untracked/ignored', 'suggestion only', '100% test coverage is the key to great vibe coding', 'When writing new functions, write a corresponding test'], `${name} intro upgrade check`);
    } else {
      expectAbsent(intro, ['.gstack/no-legacy-test-upgrade'], `${name} intro should not duplicate ship-only early-skip check`);
    }
    const b6Check = between(text, '### B6. Create TESTING.md', 'Write TESTING.md with:');
    const b7Check = between(text, '### B7. Update CLAUDE.md', 'Append a `## Testing` section:');
    expectTokens(b6Check, ['100% test coverage is the key to great vibe coding', '.gstack/no-legacy-test-upgrade', 'git rev-parse --git-path info/exclude', '[ ! -L TESTING.md ]', 'git ls-files --error-unmatch -- TESTING.md', 'clean, tracked regular file', 'symlink', 'untracked/ignored', 'suggestion only'], `${name} B6 upgrade check`);
    expectTokens(b7Check, ['100% test coverage is the goal', 'When writing new functions, write a corresponding test', '.gstack/no-legacy-test-upgrade', 'git rev-parse --git-path info/exclude', '[ ! -L CLAUDE.md ]', 'git ls-files --error-unmatch -- CLAUDE.md', 'clean, tracked regular file', 'symlink', 'untracked/ignored', 'suggestion only'], `${name} B7 upgrade check`);
  });

  test('plan and ship E2E decision matrices route multi-service flows to headless E2E + contract-backed twins', () => {
    for (const [name, text] of [
      ['plan-eng-review/sections/review-sections.md', read('plan-eng-review/sections/review-sections.md')],
      ['ship/sections/test-coverage.md', shipSection],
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
    const shipGen = between(shipSection, '**5. Generate tests for uncovered paths:**', '**6. After-count');
    expectTokens(shipGen, ['[→E2E] (headless)', '[→E2E] (browser)', '--add-include digital-twin'], 'ship Step 5 generation');
    expectAbsent(shipGen, ['./setup --help', './setup --add-include'], 'ship Step 5 generation must not tell agents to run project-local ./setup');
    expectMentions(shipGen, [
      ['headless programmatic e2e', 'contract-backed local twins'],
      ['installed', 'otherwise', 'directly'],
      ['browser frameworks', 'ui'],
    ], 'ship Step 5 generation');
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
