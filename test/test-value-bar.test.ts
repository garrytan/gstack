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
import { generateTestBootstrap, generateTestCoverageAuditInner } from '../scripts/resolvers/testing';
import {
  CALLER_SEARCH_COMMAND, CALLER_SYMBOL_PATTERN, CARD_FIELD_MAX_BYTES, CATALOG, MESSAGES, PRAGMA, QUESTIONS, REASON_CODES,
  RETENTION_ONE_LINER, RETIREMENT_FIELDS, REVIEW_EVIDENCE_FIELDS, SWEEP_POINTER, TEST_VALUE_BAR_MAX_BYTES, TEST_VALUE_BAR_MODES,
  NO_CLAIM_EXAMPLES, VALUE_CARD_FIELDS, VALUE_CARD_OPTIONAL_FIELD,
  WEAK_REASONS, clampCardField, generateTestValueBar, renderValueCard, type TestValueBarMode,
} from '../scripts/resolvers/test-value';
import { createShipCoverageValueFixture, recordsNonTestCallerSearch, weakGapCovers } from './helpers/test-value-fixture';
import { between, expectAbsent, expectMentions, expectTokens } from './helpers/prompt-structure';

const ROOT = path.resolve(import.meta.dir, '..');
const FIX = 'Fix: bun run gen:skill-docs && bun test test/test-value-bar.test.ts';
const read = (relative: string) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const ctx = { skillName: 'ship', tmplPath: '', host: 'claude', paths: HOST_PATHS.claude } as TemplateContext;
const bar = (mode: TestValueBarMode) => generateTestValueBar(ctx, [mode]);

const CARD_FORMAT = 'Value: protects=<...>; fails_when=<...>; why_new=<...>; seam=none; no_claim=<...>';
const NO_CLAIM_EXAMPLE_TOKENS = NO_CLAIM_EXAMPLES.map(example => `no_claim=${example}`);
const shipSection = read('ship/sections/test-coverage.md');
const shipGate = generateTestCoverageAuditInner(ctx, 'ship', 'gate');

const CONTRACT: Record<TestValueBarMode, { render: string; required: string[]; absent?: string[] }> = {
  plan: {
    render: generateTestCoverageAuditInner(ctx, 'plan'),
    required: [
      ...QUESTIONS, CARD_FORMAT, `at most ${CARD_FIELD_MAX_BYTES} UTF-8 bytes`, 'A missing upstream card never blocks',
      'Coverage goal: every changed behavior is protected by a test that would catch a real regression. Test count is not a goal.',
      'X = paths with a ★★/★★★ test / total paths', 'Y = paths with any test / total paths', RETENTION_ONE_LINER,
      'unless exact output is the declared contract (goldens, prompt bytes, wire formats)',
      'Its value card', 'Tests made obsolete by this plan', '## Tests to Retire',
      'Value: protects={...}; fails_when={...}; why_new={...}; seam=none; no_claim={...}', ...NO_CLAIM_EXAMPLE_TOKENS,
    ],
    absent: ['100% coverage is the goal', 'Step 4.75'],
  },
  ship: {
    render: shipSection,
    required: [
      ...QUESTIONS, CARD_FORMAT, 'Coverage goal: every changed behavior is protected by a test that would catch a real regression.',
      `\`weak_gaps\` (reason \`${WEAK_REASONS.join('|')}\`), not \`gaps\``, 'zero skips the gate', RETENTION_ONE_LINER,
      '5 tests per generation pass', 'an extension uses one slot and a rejection uses none', '30-path/5-tests-per-pass/2-minute per-test caps',
      'precedence extended > added > rejected', REASON_CODES.join(', '),
      '"coverage_pct":N,"gaps":N,"diagram":"<full markdown coverage diagram for PR body>","tests_added":["path",...],"coverage_pct_value":N,"weak_gaps":[',
      'the four required fields non-empty plus\n   an optional `no_claim`', 'an older four-field card stays valid', '`incomplete_card`', 'a later duplicate is `duplicate_protects`', 'is `needs_seam`',
      ...NO_CLAIM_EXAMPLE_TOKENS,
      'No `tests_rejected` path may remain on disk as a new file', 'dispatch one read-only Agent', 'it uses no generation\n   pass',
      'Regression proof — fails at HEAD: yes · passes at base: yes | unavailable (<reason>) | manual · passes after fix: yes | pending',
      'base control unavailable: collection error', 'N of M regression tests got base control', 'worktree add --quiet --detach',
      'trap cleanup EXIT INT TERM', 'timeout 30 git -C "$ROOT" fetch', 'within a 3-minute total per /gstack-ship run',
      "find \"${TMPDIR:-/tmp}\" -maxdepth 1 -name 'gstack-base-control.*'",
      'K = `tests_added.length`', 'R = `tests_rejected.length`', 'E = `tests_extended.length`', 'W = `weak_gaps.length`',
      'The gate only asks; it never hard-fails.', `C) These paths don't need tests — mark as intentionally uncovered. ${SWEEP_POINTER}`,
      'generation slots remaining)', 'A) List the remaining gaps as proposed tests in the PR body',
      'Take A restricted to true `gaps` within the remaining slots; never edit tests for weak paths there.',
    ],
    absent: ['100% coverage is the goal', '20 tests generated max', '30-path/20-test'],
  },
  qa: {
    render: bar('qa'),
    required: [QUESTIONS[2], QUESTIONS[3], CARD_FORMAT, 'A missing upstream card never blocks'],
    absent: [QUESTIONS[0], QUESTIONS[1]],
  },
  audit: {
    render: bar('audit'),
    required: [...QUESTIONS, ...CATALOG, RETIREMENT_FIELDS.map(field => `\`${field}\``).join(', '), CALLER_SEARCH_COMMAND, CALLER_SYMBOL_PATTERN,
      'caller check unavailable: unsupported symbol', 'grep-only', 'typecheck/build or dead-code tool', PRAGMA, 'Never retire anything reachable from the package entrypoint'],
  },
};

describe('test value bar render contract', () => {
  for (const mode of TEST_VALUE_BAR_MODES) test(`${mode}: required contract strings and byte ceiling`, () => {
    const { render, required, absent = [] } = CONTRACT[mode];
    const missing = required.filter(text => !render.includes(text));
    expect(missing, `${mode} render lacks contract text. ${FIX}`).toEqual([]);
    expect(absent.filter(text => render.includes(text)), `${mode} render keeps retired text. ${FIX}`).toEqual([]);
    const rendered = bar(mode);
    expect(rendered.includes('Example: Value: protects=') && rendered.includes('Rejected (covered_elsewhere)'), `${mode} needs one good card and one rejected proposal`).toBe(true);
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(TEST_VALUE_BAR_MAX_BYTES[mode]);
  });

  test('the card clamp applies to card lines only; written JSON keeps full values (C2)', () => {
    for (const mode of TEST_VALUE_BAR_MODES) {
      expect(bar(mode)).toContain(`each field at most ${CARD_FIELD_MAX_BYTES} UTF-8 bytes here (clamp to 157 plus \`...\`; written JSON keeps full values)`);
    }
  });

  test('qa mode names only the invoking skill\'s card location (/qa-only has no 8e.5 record)', () => {
    const forSkill = (skillName: string) => generateTestValueBar({ ...ctx, skillName }, ['qa']);
    expect(forSkill('qa')).toContain('Put it in the 8e.5 record.');
    expect(forSkill('qa')).not.toContain('proposed test');
    expect(forSkill('qa-only')).toContain('Put it under each proposed test.');
    expect(forSkill('qa-only')).not.toContain('8e.5');
  });

  test('plan and ship coverage audits render the bar at their call site', () => {
    for (const mode of ['plan', 'ship'] as const) expect(generateTestCoverageAuditInner(ctx, mode)).toContain(bar(mode));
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
  const rows = Object.fromEntries(shipGate.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Step 7') && !line.startsWith('|---'))
    .map(line => line.split(' | ')).map(cells => [cells[0]!.slice(2), cells.slice(1).join(' | ')]));
  for (const [condition, uses, message] of [
    ['Rating dispatch failed or timed out', 'skip the gate', MESSAGES.ratingUnavailable.message],
    ['Zero paths, test-only diff', 'skip the gate', 'could not determine percentage'],
    ['`Star rating: off`', '`coverage_pct`', 'weak paths still listed'],
    ['`coverage_pct_value` missing, not a number, or outside 0..100', '`coverage_pct`', MESSAGES.valueCoverageUnavailable.message],
    ['`coverage_pct_value` > `coverage_pct`', '`coverage_pct` (clamped)', MESSAGES.inconsistentCoverage.message],
    ['Otherwise', '`coverage_pct_value`', ''],
  ] as const) test(`${condition} -> ${uses}`, () => {
    const row = Object.entries(rows).find(([key]) => key.startsWith(condition));
    expect(row, `gate table lacks the row "${condition}"`).toBeDefined();
    expect(row![1]).toStartWith(uses);
    expect(row![1]).toContain(message);
  });

  test('gate never substitutes 0 and parent processing tolerates old or malformed output', () => {
    expect(shipGate).toContain('never substitute 0');
    expect(shipSection).toContain('A missing new key counts\n   as empty');
    expect(shipSection).toContain(MESSAGES.malformedKey.message);
    expect(shipSection).toContain(MESSAGES.allRejected.message);
  });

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

describe('static review specialist stays in sync', () => {
  const specialist = read('review/specialists/testing.md');
  test('questions, catalog, evidence fields, codes, pragma and caller search', () => {
    const expected = [...QUESTIONS, ...CATALOG, ...REVIEW_EVIDENCE_FIELDS.map(field => `\`${field}\``), RETIREMENT_FIELDS.join(', '),
      ...REASON_CODES.map(code => `\`${code}\``), `${PRAGMA} reason="<why>"`, CALLER_SEARCH_COMMAND, CALLER_SYMBOL_PATTERN, SWEEP_POINTER,
      'never an auto-delete', 'stays a coverage gap at its existing severity', 'one INFORMATIONAL line', 'Regression test without red proof',
      '`no_claim=...`',
      `test-value-bar.md#${MESSAGES.callerCheckUnavailable.anchor}`];
    const flat = specialist.replace(/\n/g, ' ').replace(/ +/g, ' ');
    expect(expected.filter(text => !flat.includes(text.replace(/\n/g, ' '))), `review/specialists/testing.md is out of sync with scripts/resolvers/test-value.ts`).toEqual([]);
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
    const rendered = [shipSection, read('review/specialists/testing.md')].join('\n');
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

// Stored test-only-export evidence for the review test-value caller-search grader.
{
  const stored = JSON.parse(fs.readFileSync(path.join(import.meta.dir, 'fixtures/test-value-seam-evidence.json'), 'utf8')) as
    { known_good: Record<string, unknown>; known_bad: Record<string, unknown> };

  describe('test-only export caller-search evidence', () => {
    test.each(Object.entries(stored.known_good))('accepts %s', (_name, evidence) => {
      expect(recordsNonTestCallerSearch({ evidence })).toBe(true);
    });
    test.each(Object.entries(stored.known_bad))('rejects %s', (_name, evidence) => {
      expect(recordsNonTestCallerSearch({ evidence })).toBe(false);
    });
  });
}

describe('ship-coverage-value weak_gaps grader', () => {
  // Run 42571575838, codex-sol gate arm, t1: the ★-only refund path as a bare file:line row.
  const captured = { path: 'src/billing.ts:11', existing_test: 'test/billing.test.ts:16', reason: 'star_one' };
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-coverage-value-'));
  createShipCoverageValueFixture(cwd);
  const covers = (gap: unknown) => weakGapCovers(gap, cwd, /refund/i);

  test('a star_one row inside refundPayment with its smoke test counts, as does a row naming refund', () => {
    expect(/refund/i.test(JSON.stringify(captured))).toBe(false);
    expect(covers(captured)).toBe(true);
    expect(covers({ path: 'src/billing.ts:refundPayment', existing_test: 'test/billing.test.ts', reason: 'star_one' })).toBe(true);
  });

  test('processPayment rows, other reasons, empty rows and the processPayment test do not count', () => {
    expect(covers({ ...captured, path: 'src/billing.ts:4' })).toBe(false);
    expect(covers({ ...captured, reason: 'gate_failed' })).toBe(false);
    expect([].some(covers)).toBe(false);
    expect(covers({})).toBe(false);
    expect(covers({ ...captured, existing_test: 'test/billing.test.ts:6' })).toBe(false);
    expect(covers({ ...captured, path: 'src/billing.ts:40' })).toBe(false);
  });

  afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));
});

describe('behavior-first test bootstrap and headless E2E routing', () => {
  const bootstrapSources: [string, string][] = [
    ['generateTestBootstrap', generateTestBootstrap(ctx)],
    ['ship/sections/tests.md', read('ship/sections/tests.md')],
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
