import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { createDismissalRecord } from '../lib/review-dismissal-memory';
import { parseHunks } from '../lib/review-hunks';
import {
  createGitPreImageReader,
  defaultRepoReader,
  evaluateBlockerGate,
  formatCanonicalFinding,
  isConfirmedP0Blocker,
  NON_P0_BLOCKING_CONFIDENCE_FLOOR,
  verifyAndDeduplicateFindings,
  type CandidateFindingInput,
} from '../lib/review-precision';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const CLI = path.join(ROOT, 'bin', 'gstack-review-precision');
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix = 'gstack-precision-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeReader(files: Record<string, string>): (rel: string) => string | null {
  return (rel) => (Object.prototype.hasOwnProperty.call(files, rel) ? files[rel]! : null);
}

function seedGitRepo(files: Record<string, string>): { repo: string; baseSha: string; git: (args: string[]) => string } {
  const repo = makeTempDir('gstack-precision-git-');
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Runner',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Runner',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (args: string[]): string => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000, env });
    expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0);
    return r.stdout.trim();
  };
  git(['init']);
  git(['add', '.']);
  git(['commit', '-m', 'seed']);
  return { repo, baseSha: git(['rev-parse', 'HEAD']), git };
}

function runCli(repo: string, args: string[], stdin: string) {
  return spawnSync('bun', [...bunIsolationArgs(), CLI, ...args], {
    cwd: repo,
    input: stdin,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function makeBlocker(overrides: Partial<CandidateFindingInput> & { path: string; line: number; quote: string }): CandidateFindingInput {
  return {
    severity: 'CRITICAL',
    summary: 'Returns wrong result when input list is empty',
    trigger: 'Caller invokes handler with empty list',
    executionTrace: 'handler indexes items[0] and returns undefined instead of empty array',
    caller_guard_checked: true,
    confidence: 9,
    ...overrides,
  };
}

describe('in-window deduplication', () => {
  test('preserves backticked code identifiers in mechanism tokens so matching findings merge', () => {
    const src = 'const a = 1;\nconst out = formatUser(userId);\nreturn out;\n';
    const res = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/users.ts',
          line: 2,
          quote: 'const out = formatUser(userId);',
          specialist: 'core',
          summary: '`formatUser` corrupts `userId` on empty',
        }),
        makeBlocker({
          path: 'src/users.ts',
          line: 3,
          quote: 'return out;',
          specialist: 'security',
          summary: '`formatUser` breaks `userId` when empty',
        }),
      ],
      { readFile: makeReader({ 'src/users.ts': src }) },
    );
    expect(res.acceptedBlockers).toHaveLength(1);
    expect(res.mergedDuplicates).toHaveLength(1);
    expect(res.acceptedBlockers[0]!.confirmedBy).toEqual(['core', 'security']);
  });

  test('ignores category conflict when same file has identical quote or line distance <= 2', () => {
    const src = [
      'export function run(req: any) {',
      '  const token = req.headers.authorization;',
      '  return decodeSession(token);',
      '}',
    ].join('\n');

    // Same quote, different categories
    const sameQuoteRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/auth.ts',
          line: 3,
          quote: 'return decodeSession(token);',
          category: 'security',
          specialist: 'security',
          summary: 'decodeSession accepts unsigned session tokens',
        }),
        makeBlocker({
          path: 'src/auth.ts',
          line: 3,
          quote: 'return decodeSession(token);',
          category: 'correctness',
          specialist: 'core',
          summary: 'decodeSession skips verification on session tokens',
        }),
      ],
      { readFile: makeReader({ 'src/auth.ts': src }) },
    );
    expect(sameQuoteRes.acceptedBlockers).toHaveLength(1);
    expect(sameQuoteRes.mergedDuplicates).toHaveLength(1);

    // Line distance <= 2, different quotes, overlapping mechanism, different categories
    const nearLineRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/auth.ts',
          line: 2,
          quote: 'const token = req.headers.authorization;',
          category: 'security',
          specialist: 'security',
          summary: 'decodeSession accepts unsigned authorization token without verification',
        }),
        makeBlocker({
          path: 'src/auth.ts',
          line: 3,
          quote: 'return decodeSession(token);',
          category: 'api-contract',
          specialist: 'api-contract',
          summary: 'decodeSession accepts unsigned authorization token directly',
        }),
      ],
      { readFile: makeReader({ 'src/auth.ts': src }) },
    );
    expect(nearLineRes.acceptedBlockers).toHaveLength(1);
    expect(nearLineRes.mergedDuplicates).toHaveLength(1);
  });

  test('negative control: keeps distant different-category findings and unrelated same-line bugs separate', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `const v${i + 1} = step(${i + 1});`);
    lines[1] = 'db.query(userId); log(userId);';
    const src = lines.join('\n');

    // Same line, different quotes, different categories, distinct causes -> stay separate
    const sameLineDistinct = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/handler.ts',
          line: 2,
          quote: 'db.query(userId);',
          category: 'security',
          summary: 'SQL injection via interpolated userId in query',
        }),
        makeBlocker({
          path: 'src/handler.ts',
          line: 2,
          quote: 'log(userId);',
          category: 'privacy',
          summary: 'PII secret exposure logging userId to stdout',
        }),
      ],
      { readFile: makeReader({ 'src/handler.ts': src }) },
    );
    expect(sameLineDistinct.acceptedBlockers).toHaveLength(2);
    expect(sameLineDistinct.mergedDuplicates).toHaveLength(0);

    // Distant (> 2 lines), different categories, different quotes -> category conflict still separates
    const distantCatConflict = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/handler.ts',
          line: 5,
          quote: 'const v5 = step(5);',
          category: 'security',
          summary: 'session token verification bypasses signature validation',
        }),
        makeBlocker({
          path: 'src/handler.ts',
          line: 15,
          quote: 'const v15 = step(15);',
          category: 'performance',
          summary: 'session token verification bypasses cache validation',
        }),
      ],
      { readFile: makeReader({ 'src/handler.ts': src }) },
    );
    expect(distantCatConflict.acceptedBlockers).toHaveLength(2);
    expect(distantCatConflict.mergedDuplicates).toHaveLength(0);
  });

  test('default dedupLineProximity is 25 and merges same-cause findings 20 lines apart while keeping 30 lines apart separate', () => {
    const lines = Array.from({ length: 45 }, (_, i) => `const row${i + 1} = parseRecord(input, ${i + 1});`);
    const src = lines.join('\n');

    const within25 = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parser.ts',
          line: 5,
          quote: 'const row5 = parseRecord(input, 5);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets during chunking',
        }),
        makeBlocker({
          path: 'src/parser.ts',
          line: 25,
          quote: 'const row25 = parseRecord(input, 25);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets in trailing chunk',
        }),
      ],
      { readFile: makeReader({ 'src/parser.ts': src }) },
    );
    expect(within25.acceptedBlockers).toHaveLength(1);
    expect(within25.mergedDuplicates).toHaveLength(1);

    const beyond25 = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parser.ts',
          line: 5,
          quote: 'const row5 = parseRecord(input, 5);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets during chunking',
        }),
        makeBlocker({
          path: 'src/parser.ts',
          line: 35,
          quote: 'const row35 = parseRecord(input, 35);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets in trailing chunk',
        }),
      ],
      { readFile: makeReader({ 'src/parser.ts': src }) },
    );
    expect(beyond25.acceptedBlockers).toHaveLength(2);
    expect(beyond25.mergedDuplicates).toHaveLength(0);

    // Explicit override dedupLineProximity: 5 is still honored
    const explicit5 = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parser.ts',
          line: 5,
          quote: 'const row5 = parseRecord(input, 5);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets during chunking',
        }),
        makeBlocker({
          path: 'src/parser.ts',
          line: 20,
          quote: 'const row20 = parseRecord(input, 20);',
          category: 'correctness',
          summary: 'parseRecord corrupts multi-byte utf8 offsets in trailing chunk',
        }),
      ],
      { readFile: makeReader({ 'src/parser.ts': src }), dedupLineProximity: 5 },
    );
    expect(explicit5.acceptedBlockers).toHaveLength(2);
  });
});

describe('diff-locus enforcement', () => {
  test('downgrades purely pre-existing out-of-diff findings without --dismissals while keeping in-diff, cross-file, broken-test, and forced-CRITICAL blockers', () => {
    const { repo, baseSha } = seedGitRepo({
      'src/changed.ts': 'export function compute(n: number) {\n  return n + 1;\n}\n',
      'src/untouched.ts': [
        'export function legacyPreexisting(x: number) {',
        '  return x * 2;',
        '}',
        'export function legacyCaller(x: number) {',
        '  return x * 3;',
        '}',
        'export function legacyDeletedConsumer(x: number) {',
        '  return x * 4;',
        '}',
        'export function legacyDataLoss(x: number) {',
        '  return x * 5;',
        '}',
        'export function legacySpoofed(x: number) {',
        '  return x * 6;',
        '}',
      ].join('\n') + '\n',
      'src/removed.ts': 'export function oldExport() { return 1; }\n',
      'tests/existing.test.ts': 'import { compute } from "../src/changed";\nexpect(compute(1)).toBe(2);\n',
    });

    // Modify src/changed.ts, delete src/removed.ts, add untracked src/brand-new.ts
    fs.writeFileSync(path.join(repo, 'src/changed.ts'), 'export function compute(n: number) {\n  return n - 1;\n}\n', 'utf8');
    fs.unlinkSync(path.join(repo, 'src/removed.ts'));
    fs.writeFileSync(path.join(repo, 'src/brand-new.ts'), 'export function fresh(s: string) {\n  return s.slice(1);\n}\n', 'utf8');

    const res = verifyAndDeduplicateFindings(
      [
        // 1. In-diff finding -> keep_blocking
        makeBlocker({
          path: 'src/changed.ts',
          line: 2,
          quote: 'return n - 1;',
          summary: 'compute returns wrong decremented value instead of incrementing',
        }),
        // 2. Untracked new file -> keep_blocking
        makeBlocker({
          path: 'src/brand-new.ts',
          line: 2,
          quote: 'return s.slice(1);',
          summary: 'fresh returns wrong sliced output dropping first character',
        }),
        // 3. Purely pre-existing out-of-diff finding -> downgraded with outside_diff_preexisting
        makeBlocker({
          path: 'src/untouched.ts',
          line: 2,
          quote: 'return x * 2;',
          category: 'correctness',
          rootCauseKey: 'preexisting-untouched',
          summary: 'legacyPreexisting computes wrong product on negative input',
        }),
        // 4. Cross-file regression via secondaryPaths reaching diff hunk -> keep_blocking
        makeBlocker({
          path: 'src/untouched.ts',
          line: 5,
          quote: 'return x * 3;',
          category: 'correctness',
          rootCauseKey: 'cross-file-secondary',
          secondaryPaths: [{ path: 'src/changed.ts', line: 2 }],
          summary: 'legacyCaller breaks because compute now decrements',
        }),
        // 5. Cross-file regression via cause anchor on deleted file -> keep_blocking
        makeBlocker({
          path: 'src/untouched.ts',
          line: 8,
          quote: 'return x * 4;',
          category: 'correctness',
          rootCauseKey: 'cross-file-cause-deleted',
          cause: { path: 'src/removed.ts' },
          summary: 'legacyDeletedConsumer imports removed oldExport causing crash',
        }),
        // 6. Untouched broken test file (breaksTest) -> keep_blocking
        makeBlocker({
          path: 'tests/existing.test.ts',
          line: 2,
          quote: 'expect(compute(1)).toBe(2);',
          category: 'testing',
          summary: 'existing test fails because compute(1) now returns 0',
        }),
        // 7. Forced-CRITICAL (data_loss) outside diff -> keep_blocking
        makeBlocker({
          path: 'src/untouched.ts',
          line: 11,
          quote: 'return x * 5;',
          category: 'data_loss',
          rootCauseKey: 'forced-data-loss',
          summary: 'legacyDataLoss overwrites existing records causing data loss',
        }),
        // 8. Negative control: spoofed cause line past EOF does NOT bypass outside_diff_preexisting
        makeBlocker({
          path: 'src/untouched.ts',
          line: 14,
          quote: 'return x * 6;',
          category: 'correctness',
          rootCauseKey: 'spoofed-cause',
          cause: { path: 'src/changed.ts', line: 999 },
          summary: 'legacySpoofed has unrelated bug with bogus cause line',
        }),
      ],
      { repoRoot: repo, diffBase: baseSha },
    );

    const blockerSummaries = res.acceptedBlockers.map((f) => f.summary);
    expect(blockerSummaries).toContain('compute returns wrong decremented value instead of incrementing');
    expect(blockerSummaries).toContain('fresh returns wrong sliced output dropping first character');
    expect(blockerSummaries).toContain('legacyCaller breaks because compute now decrements');
    expect(blockerSummaries).toContain('legacyDeletedConsumer imports removed oldExport causing crash');
    expect(blockerSummaries).toContain('existing test fails because compute(1) now returns 0');
    expect(blockerSummaries).toContain('legacyDataLoss overwrites existing records causing data loss');
    expect(blockerSummaries).not.toContain('legacyPreexisting computes wrong product on negative input');
    expect(blockerSummaries).not.toContain('legacySpoofed has unrelated bug with bogus cause line');

    const preExisting = res.nonBlocking.find((f) => f.summary === 'legacyPreexisting computes wrong product on negative input');
    expect(preExisting).toBeDefined();
    expect(preExisting!.blocking).toBe(false);
    expect(preExisting!.downgradeReasons).toContain('outside_diff_preexisting');

    const spoofed = res.nonBlocking.find((f) => f.summary === 'legacySpoofed has unrelated bug with bogus cause line');
    expect(spoofed).toBeDefined();
    expect(spoofed!.downgradeReasons).toContain('outside_diff_preexisting');
  });

  test('CLI gate --diff-base enforces diff-locus without --dismissals and fails open on unresolvable diff-base', () => {
    const { repo, baseSha } = seedGitRepo({
      'src/changed.ts': 'export const rate = 1;\n',
      'src/untouched.ts': 'export const oldRate = 2;\n',
    });
    fs.writeFileSync(path.join(repo, 'src/changed.ts'), 'export const rate = 0;\n', 'utf8');

    const payload = [
      JSON.stringify(makeBlocker({ path: 'src/changed.ts', line: 1, quote: 'export const rate = 0;', summary: 'Zero rate triggers divide by zero crash' })),
      JSON.stringify(makeBlocker({ path: 'src/untouched.ts', line: 1, quote: 'export const oldRate = 2;', summary: 'oldRate returns wrong multiplier' })),
    ].join('\n') + '\n';

    const gated = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], payload);
    expect(gated.status, gated.stderr).toBe(0);
    const parsed = JSON.parse(gated.stdout);
    expect(parsed.acceptedBlockers).toHaveLength(1);
    expect(parsed.acceptedBlockers[0].path).toBe('src/changed.ts');
    expect(parsed.nonBlocking).toHaveLength(1);
    expect(parsed.nonBlocking[0].path).toBe('src/untouched.ts');
    expect(parsed.nonBlocking[0].downgradeReasons).toContain('outside_diff_preexisting');

    // Negative control: unresolvable --diff-base fails open
    const badBase = runCli(repo, ['gate', '--repo', repo, '--diff-base', 'no-such-ref-xyz', '--format', 'json'], payload);
    expect(badBase.status, badBase.stderr).toBe(0);
    const badParsed = JSON.parse(badBase.stdout);
    expect(badParsed.acceptedBlockers).toHaveLength(2);
  });

  test('review/SKILL.md wires --diff-base "$DIFF_BASE" into gstack-review-precision gate', () => {
    const skillDoc = fs.readFileSync(path.join(ROOT, 'review', 'SKILL.md'), 'utf8');
    expect(skillDoc).toContain('gstack-review-precision gate --repo . [--read-only] --format text --diff-base "$DIFF_BASE"');
  });
});

describe('severity tiers, explicit blocking:false, test-gap demotion, speculative/concrete-harm narrowing, and ranking', () => {
  test('accepts MEDIUM, SHOULD, LOW, P2, P3 as structured non-blocking findings and still drops invalid severities', () => {
    const src = 'export function work(n: number) {\n  return n + 1;\n}\n';
    const reader = makeReader({ 'src/work.ts': src });

    const res = verifyAndDeduplicateFindings(
      [
        { path: 'src/work.ts', line: 2, severity: 'MEDIUM', summary: 'Medium issue on fallback branch', quote: 'return n + 1;', confidence: 7 },
        { path: 'src/work.ts', line: 2, severity: 'SHOULD' as any, summary: 'Should guard negative bounds', quote: 'return n + 1;', confidence: 7 },
        { path: 'src/work.ts', line: 2, severity: 'P2' as any, summary: 'P2 warning on precision loss', quote: 'return n + 1;', confidence: 6 },
        { path: 'src/work.ts', line: 2, severity: 'LOW', summary: 'Low priority logging detail', quote: 'return n + 1;', confidence: 6 },
        { path: 'src/work.ts', line: 2, severity: 'p3' as any, summary: 'P3 formatting note', quote: 'return n + 1;', confidence: 5 },
        { path: 'src/work.ts', line: 2, severity: 'BOGUS' as any, summary: 'Invalid severity value', quote: 'return n + 1;', confidence: 9 },
      ],
      { readFile: reader },
    );

    expect(res.acceptedBlockers).toHaveLength(0);
    expect(res.nonBlocking).toHaveLength(5);
    expect(res.nonBlocking.map((f) => f.severity)).toEqual(['MEDIUM', 'MEDIUM', 'MEDIUM', 'LOW', 'LOW']);
    expect(res.nonBlocking.every((f) => f.blocking === false)).toBe(true);
    expect(res.dropped).toHaveLength(1);
    expect(res.dropped[0]!.reasons).toContain('malformed_candidate');

    const formattedMed = formatCanonicalFinding(res.nonBlocking[0]!);
    expect(formattedMed).toContain('[MEDIUM]');
    expect(formattedMed).toContain('blocking: no');
  });

  test('honors explicit blocking:false except for forced-CRITICAL classes (data_loss, trust_boundary_bypass, uncapped_spend)', () => {
    const src = 'export function handle(x: string) {\n  return run(x);\n}\n';
    const reader = makeReader({ 'src/handle.ts': src });

    const nonForced = evaluateBlockerGate(
      makeBlocker({
        path: 'src/handle.ts',
        line: 2,
        quote: 'return run(x);',
        severity: 'CRITICAL',
        blocking: false,
        category: 'broken_cli_contract',
        summary: 'CLI flag is ignored when passed twice',
      }),
      { readFile: reader },
    );
    expect(nonForced.action).toBe('downgrade_non_blocking');
    expect(nonForced.blocking).toBe(false);

    for (const forcedCategory of ['data_loss', 'trust_boundary_bypass', 'trust_boundary_violation', 'uncapped_spend']) {
      const forced = evaluateBlockerGate(
        makeBlocker({
          path: 'src/handle.ts',
          line: 2,
          quote: 'return run(x);',
          severity: 'INFORMATIONAL',
          blocking: false,
          category: forcedCategory,
          summary: `Verified ${forcedCategory} defect in production path`,
        }),
        { readFile: reader },
      );
      expect(forced.action, forcedCategory).toBe('keep_blocking');
      expect(forced.blocking, forcedCategory).toBe(true);
      expect(forced.severity, forcedCategory).toBe('CRITICAL');
    }
  });

  test('demotes TEST_GAP_CATEGORIES unless on an untouched broken test file', () => {
    const files = {
      'src/app.ts': 'export const ok = true;\n',
      'tests/new.test.ts': 'expect(true).toBe(true);\n',
      'tests/untouched.test.ts': 'expect(1 + 1).toBe(3);\n',
    };
    const reader = makeReader(files);
    const diffText = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,1 +1,1 @@',
      '-export const ok = false;',
      '+export const ok = true;',
      'diff --git a/tests/new.test.ts b/tests/new.test.ts',
      '--- /dev/null',
      '+++ b/tests/new.test.ts',
      '@@ -0,0 +1,1 @@',
      '+expect(true).toBe(true);',
      '',
    ].join('\n');

    for (const cat of ['testing', 'tests', 'test-gap', 'test_gap', 'coverage', 'missing-test', 'missing_test', 'untested']) {
      const prodGap = evaluateBlockerGate(
        makeBlocker({ path: 'src/app.ts', line: 1, quote: 'export const ok = true;', category: cat, summary: 'Denied path lacks unit coverage' }),
        { readFile: reader, diffText },
      );
      expect(prodGap.action, cat).toBe('downgrade_non_blocking');
      expect(prodGap.blocking, cat).toBe(false);
      expect(prodGap.reasons, cat).toContain('test_gap');
    }

    // Changed test file with category:testing is still demoted (not an untouched broken test)
    const changedTestGap = evaluateBlockerGate(
      makeBlocker({ path: 'tests/new.test.ts', line: 1, quote: 'expect(true).toBe(true);', category: 'testing', summary: 'New test uses weak assertion' }),
      { readFile: reader, diffText },
    );
    expect(changedTestGap.action).toBe('downgrade_non_blocking');
    expect(changedTestGap.reasons).toContain('test_gap');

    // Untouched test file with category:testing + CRITICAL stays blocking (breaksTest)
    const untouchedBrokenTest = evaluateBlockerGate(
      makeBlocker({ path: 'tests/untouched.test.ts', line: 1, quote: 'expect(1 + 1).toBe(3);', category: 'testing', summary: 'Untouched test fails under new app export' }),
      { readFile: reader, diffText },
    );
    expect(untouchedBrokenTest.action).toBe('keep_blocking');
    expect(untouchedBrokenTest.blocking).toBe(true);
  });

  test('narrowed CONCRETE_HARM_RE stops generic words from bypassing style/speculative filters while preserving specific harms', () => {
    const src = 'export function parse(v: string) {\n  return JSON.parse(v);\n}\n';
    const reader = makeReader({ 'src/parse.ts': src });

    const falseBypassCases = [
      'Style nit: rename mismatch variable to diffCount for clarity.',
      'Consider adding a comment explaining why parse throws an exception.',
      'Consider adding a unit test to prevent a regression.',
      'Naming nit: rename leak variable for readability.',
    ];
    for (const summary of falseBypassCases) {
      const dec = evaluateBlockerGate(
        makeBlocker({ path: 'src/parse.ts', line: 2, quote: 'return JSON.parse(v);', summary }),
        { readFile: reader },
      );
      expect(dec.action, summary).toBe('downgrade_non_blocking');
      expect(dec.blocking, summary).toBe(false);
    }

    // Negative controls: specific concrete harms stay keep_blocking
    const realHarmCases = [
      'Malformed input causes an unhandled exception crashing the worker.',
      'Worker leaves file descriptors open causing a resource leak.',
      'Silent bypass allows secret leak to public logs.',
    ];
    for (const summary of realHarmCases) {
      const dec = evaluateBlockerGate(
        makeBlocker({ path: 'src/parse.ts', line: 2, quote: 'return JSON.parse(v);', summary }),
        { readFile: reader },
      );
      expect(dec.action, summary).toBe('keep_blocking');
      expect(dec.blocking, summary).toBe(true);
    }
  });

  test('catches SPECULATIVE_RE in summary or trigger even when executionTrace is present, without false-triggering trace implementation prose', () => {
    const src = 'export function run(items: string[]) {\n  return items[0];\n}\n';
    const reader = makeReader({ 'src/run.ts': src });

    const speculativeSummaryWithTrace = evaluateBlockerGate(
      makeBlocker({
        path: 'src/run.ts',
        line: 2,
        quote: 'return items[0];',
        summary: 'This could potentially break in theory; would be safer to validate as a precaution.',
        trigger: 'Any caller calls run()',
        executionTrace: 'run() indexes items[0] directly without length check',
      }),
      { readFile: reader },
    );
    expect(speculativeSummaryWithTrace.action).toBe('downgrade_non_blocking');
    expect(speculativeSummaryWithTrace.reasons).toContain('speculative_what_if');

    const speculativeTriggerWithTrace = evaluateBlockerGate(
      makeBlocker({
        path: 'src/run.ts',
        line: 2,
        quote: 'return items[0];',
        summary: 'Missing guard on items array',
        trigger: 'What if someone calls run() with empty array just in case',
        executionTrace: 'run() reads items[0] and returns undefined',
      }),
      { readFile: reader },
    );
    expect(speculativeTriggerWithTrace.action).toBe('downgrade_non_blocking');
    expect(speculativeTriggerWithTrace.reasons).toContain('speculative_what_if');

    // Negative control: trace describing code behavior ("clears cache just in case") keeps blocking
    const concreteWithTraceProse = evaluateBlockerGate(
      makeBlocker({
        path: 'src/run.ts',
        line: 2,
        quote: 'return items[0];',
        summary: 'Handler returns wrong empty value after wiping populated cache.',
        trigger: 'Call run with populated cache.',
        executionTrace: 'Handler clears the cache just in case before reading it, returning an empty result.',
      }),
      { readFile: reader },
    );
    expect(concreteWithTraceProse.action).toBe('keep_blocking');
    expect(concreteWithTraceProse.blocking).toBe(true);
  });

  test('ranks acceptedBlockers deterministically by alwaysBlockingClass -> inDiffHunk -> confirmedBy -> confidence with no top-K truncation', () => {
    const files: Record<string, string> = {
      'src/changed.ts': Array.from({ length: 10 }, (_, i) => `export const c${i + 1} = ${i + 1};`).join('\n') + '\n',
      'src/other.ts': Array.from({ length: 10 }, (_, i) => `export const o${i + 1} = ${i + 1};`).join('\n') + '\n',
    };
    const diffText = [
      'diff --git a/src/changed.ts b/src/changed.ts',
      '--- a/src/changed.ts',
      '+++ b/src/changed.ts',
      '@@ -1,6 +1,6 @@',
      '-export const c1 = 0;',
      '+export const c1 = 1;',
      '+export const c2 = 2;',
      '+export const c3 = 3;',
      '+export const c4 = 4;',
      '+export const c5 = 5;',
      '+export const c6 = 6;',
      '',
    ].join('\n');

    const res = verifyAndDeduplicateFindings(
      [
        // Cross-file (not primary in-diff), 1 confirmation, confidence 10
        makeBlocker({
          path: 'src/other.ts', line: 1, quote: 'export const o1 = 1;', confidence: 10,
          category: 'correctness', rootCauseKey: 'rank-cross-file',
          secondaryPaths: [{ path: 'src/changed.ts', line: 1 }],
          summary: 'Cross-file caller returns wrong result (conf 10)',
        }),
        // Primary in-diff, 1 confirmation, confidence 9
        makeBlocker({
          path: 'src/changed.ts', line: 1, quote: 'export const c1 = 1;', confidence: 9,
          category: 'correctness', rootCauseKey: 'rank-indiff-lowconf',
          summary: 'In-diff single pass lower confidence (conf 9)',
        }),
        // Primary in-diff, 1 confirmation, confidence 10
        makeBlocker({
          path: 'src/changed.ts', line: 2, quote: 'export const c2 = 2;', confidence: 10,
          category: 'correctness', rootCauseKey: 'rank-indiff-highconf',
          summary: 'In-diff single pass high confidence (conf 10)',
        }),
        // Primary in-diff, 2 confirmations (merged), confidence 9 -> beats 1-conf conf 10
        makeBlocker({
          path: 'src/changed.ts', line: 3, quote: 'export const c3 = 3;', confidence: 9,
          category: 'correctness', specialist: 'core', rootCauseKey: 'rank-indiff-2conf',
          summary: 'In-diff multi-pass confirmed defect (conf 9)',
        }),
        makeBlocker({
          path: 'src/changed.ts', line: 3, quote: 'export const c3 = 3;', confidence: 9,
          category: 'correctness', specialist: 'security', rootCauseKey: 'rank-indiff-2conf',
          summary: 'In-diff multi-pass confirmed defect (conf 9)',
        }),
        // Confirmed P0 data_loss outside diff, confidence 7 -> exempt from conf>=9 floor and beats non-P0 in-diff
        makeBlocker({
          path: 'src/other.ts', line: 2, quote: 'export const o2 = 2;', confidence: 7,
          category: 'data_loss', rootCauseKey: 'rank-forced-outdiff',
          summary: 'Overwrites existing customer database records outside diff causing persistent data loss',
        }),
        // Confirmed P0 data_loss in diff, confidence 7 -> ranks #1 overall!
        makeBlocker({
          path: 'src/changed.ts', line: 4, quote: 'export const c4 = 4;', confidence: 7,
          category: 'data_loss', rootCauseKey: 'rank-forced-indiff',
          summary: 'Silently overwrites existing user records in diff causing persistent data loss',
        }),
        // Extra in-diff blockers to prove NO blind top-K truncation (total 8 accepted)
        makeBlocker({
          path: 'src/changed.ts', line: 5, quote: 'export const c5 = 5;', confidence: 9,
          category: 'correctness', rootCauseKey: 'rank-extra-1',
          summary: 'Extra in-diff blocker 5',
        }),
        makeBlocker({
          path: 'src/changed.ts', line: 6, quote: 'export const c6 = 6;', confidence: 9,
          category: 'correctness', rootCauseKey: 'rank-extra-2',
          summary: 'Extra in-diff blocker 6',
        }),
      ],
      { readFile: makeReader(files), diffText },
    );

    expect(res.acceptedBlockers.map((f) => f.rootCauseKey)).toEqual([
      'rank-forced-indiff',
      'rank-forced-outdiff',
      'rank-indiff-2conf',
      'rank-indiff-highconf',
      'rank-indiff-lowconf',
      'rank-extra-1',
      'rank-extra-2',
      'rank-cross-file',
    ]);
  });
});

describe('review hardening regressions', () => {
  test('same-quote conflicting-category dedup keeps unrelated bugs separate when they only share a quoted symbol', () => {
    const src = 'export function process(items: any[]) {\n  return saveOrder(items);\n}\n';
    const res = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/orders.ts',
          line: 2,
          quote: 'return saveOrder(items);',
          category: 'performance',
          summary: '`saveOrder` exhausts connection pool per row for `items`',
        }),
        makeBlocker({
          path: 'src/orders.ts',
          line: 2,
          quote: 'return saveOrder(items);',
          category: 'data_loss',
          summary: '`saveOrder` overwrites existing `items` on retry causing data loss',
        }),
      ],
      { readFile: makeReader({ 'src/orders.ts': src }) },
    );
    expect(res.acceptedBlockers).toHaveLength(2);
    expect(res.mergedDuplicates).toHaveLength(0);
    // Forced-CRITICAL data_loss still ranks first
    expect(res.acceptedBlockers[0]!.category).toBe('data_loss');
  });

  test('validated cause anchor is preserved through dismissal memory so changed config invalidates suppression', () => {
    const fixedNow = '2026-12-12T12:00:00.000Z';
    const files = {
      'src/config.ts': 'export const RATE = 0;\n',
      'src/calc.ts': 'export function calc(x: number) {\n  return x / RATE;\n}\n',
    };
    const reader = makeReader(files);
    const dismissal = createDismissalRecord({
      filePath: 'src/calc.ts',
      line: 2,
      readFile: reader,
      now: fixedNow,
    });
    const diffText = [
      'diff --git a/src/config.ts b/src/config.ts',
      '--- a/src/config.ts',
      '+++ b/src/config.ts',
      '@@ -1,1 +1,1 @@',
      '-export const RATE = 1;',
      '+export const RATE = 0;',
      '',
    ].join('\n');

    // Cause with explicit line
    const withLine = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/calc.ts',
          line: 2,
          quote: 'return x / RATE;',
          cause: { path: 'src/config.ts', line: 1 },
          summary: 'calc hits divide by zero because RATE changed to 0',
        }),
      ],
      { readFile: reader, diffText, dismissals: [dismissal], now: fixedNow },
    );
    expect(withLine.suppressed).toHaveLength(0);
    expect(withLine.acceptedBlockers).toHaveLength(1);

    // File-only cause (no line, e.g. deleted or modified config)
    const fileOnly = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/calc.ts',
          line: 2,
          quote: 'return x / RATE;',
          cause: { path: 'src/config.ts' },
          summary: 'calc hits divide by zero because config changed',
        }),
      ],
      { readFile: reader, diffText, dismissals: [dismissal], now: fixedNow },
    );
    expect(fileOnly.suppressed).toHaveLength(0);
    expect(fileOnly.acceptedBlockers).toHaveLength(1);

    // Negative control: unchanged line-anchored cause (either outside diff or with no diff) must NOT defeat dismissal
    const unrelatedDiff = [
      'diff --git a/src/other.ts b/src/other.ts',
      '--- a/src/other.ts',
      '+++ b/src/other.ts',
      '@@ -1,1 +1,1 @@',
      '-export const X = 1;',
      '+export const X = 2;',
      '',
    ].join('\n');
    const unchangedCauseWithDiff = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/calc.ts',
          line: 2,
          quote: 'return x / RATE;',
          cause: { path: 'src/config.ts', line: 1 },
          summary: 'calc divides by RATE',
        }),
      ],
      { readFile: reader, diffText: unrelatedDiff, dismissals: [dismissal], now: fixedNow },
    );
    expect(unchangedCauseWithDiff.suppressed).toHaveLength(1);
    expect(unchangedCauseWithDiff.acceptedBlockers).toHaveLength(0);

    const unchangedCauseNoDiff = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/calc.ts',
          line: 2,
          quote: 'return x / RATE;',
          cause: { path: 'src/config.ts', line: 1 },
          summary: 'calc divides by RATE',
        }),
      ],
      { readFile: reader, dismissals: [dismissal], now: fixedNow },
    );
    expect(unchangedCauseNoDiff.suppressed).toHaveLength(1);
    expect(unchangedCauseNoDiff.acceptedBlockers).toHaveLength(0);
  });

  test('parseHunks ignores +++ / --- lines inside active hunks and handles Object.prototype filenames like constructor', () => {
    const diff = [
      'diff --git a/src/parser.cpp b/src/parser.cpp',
      '--- a/src/parser.cpp',
      '+++ b/src/parser.cpp',
      '@@ -1,0 +1,2 @@',
      '+++ i;',
      '+return i;',
      '@@ -40,1 +42,1 @@',
      '--- old comment',
      '+return next();',
      'diff --git a/constructor b/constructor',
      '--- a/constructor',
      '+++ b/constructor',
      '@@ -1,1 +1,1 @@',
      '-a',
      '+b',
      '',
    ].join('\n');

    const hunks = parseHunks(diff);
    expect(hunks['src/parser.cpp']).toEqual([[1, 2], [42, 42]]);
    expect(Object.hasOwn(hunks, 'i;')).toBe(false);
    expect(hunks['constructor']).toEqual([[1, 1]]);
  });

  test('caller_modified invalidation does not promote candidates with codeTracedProof: false', () => {
    const fixedNow = '2026-12-12T12:00:00.000Z';
    const files = {
      'src/callee.ts': 'export function fetchInternal(url: string) {\n  return fetch(url);\n}\n',
      'src/caller.ts': 'import { fetchInternal } from "./callee";\nexport function run(u: string) { return fetchInternal(u); }\n',
    };
    const reader = makeReader(files);
    const dismissal = createDismissalRecord({
      filePath: 'src/callee.ts',
      line: 2,
      readFile: reader,
      now: fixedNow,
    });
    const diffText = [
      'diff --git a/src/caller.ts b/src/caller.ts',
      '--- a/src/caller.ts',
      '+++ b/src/caller.ts',
      '@@ -2,1 +2,1 @@',
      '-export function run(u: string) { return fetchInternal("https://safe"); }',
      '+export function run(u: string) { return fetchInternal(u); }',
      '',
    ].join('\n');

    const res = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/callee.ts',
          line: 2,
          quote: 'return fetch(url);',
          codeTracedProof: false,
          summary: 'SSRF in fetchInternal when caller passes untrusted url',
        }),
      ],
      { readFile: reader, diffText, dismissals: [dismissal], now: fixedNow },
    );
    expect(res.acceptedBlockers).toHaveLength(0);
    expect(res.nonBlocking).toHaveLength(1);
    expect(res.nonBlocking[0]!.downgradeReasons).toContain('low_confidence_unverified');
  });

  test('CLI gate treats empty --diff-base value as absent with stderr warning instead of exit 2', () => {
    const { repo } = seedGitRepo({ 'src/a.ts': 'export const x = 1;\n' });
    const emptyArg = runCli(repo, ['gate', '--repo', repo, '--format', 'text', '--diff-base', ''], 'NO FINDINGS\n');
    expect(emptyArg.status, emptyArg.stderr).toBe(0);
    expect(emptyArg.stderr).toContain('--diff-base is empty');
    expect(emptyArg.stdout).toContain('No issues found.');

    const emptyEq = runCli(repo, ['gate', '--repo', repo, '--format', 'text', '--diff-base='], 'NO FINDINGS\n');
    expect(emptyEq.status, emptyEq.stderr).toBe(0);
    expect(emptyEq.stderr).toContain('--diff-base is empty');

    // Negative control: dangling --diff-base with no value or flag-like value still exits 2
    const dangling = runCli(repo, ['gate', '--repo', repo, '--diff-base'], 'NO FINDINGS\n');
    expect(dangling.status).toBe(2);
    const flagLike = runCli(repo, ['gate', '--repo', repo, '--diff-base', '--format', 'json'], 'NO FINDINGS\n');
    expect(flagLike.status).toBe(2);
  });

  test('file-only in-diff cause preserves dismissal invalidation regardless of duplicate arrival order', () => {
    const fixedNow = '2026-12-12T12:00:00.000Z';
    const files = {
      'src/config.ts': 'export const RATE = 0;\n',
      'src/calc.ts': 'import { RATE } from "./config";\nexport function calc(x: number) {\n  return x / RATE;\n}\n',
    };
    const reader = makeReader(files);
    const dismissal = createDismissalRecord({
      filePath: 'src/calc.ts',
      line: 3,
      readFile: reader,
      now: fixedNow,
    });
    const diffText = [
      'diff --git a/src/config.ts b/src/config.ts',
      '--- a/src/config.ts',
      '+++ b/src/config.ts',
      '@@ -1,1 +1,1 @@',
      '-export const RATE = 10;',
      '+export const RATE = 0;',
      '',
    ].join('\n');
    const withoutCause = makeBlocker({
      path: 'src/calc.ts',
      line: 3,
      quote: 'return x / RATE;',
      summary: 'calc divides by zero when RATE is zero',
      specialist: 'core',
    });
    const withFileOnlyCause = makeBlocker({
      path: 'src/calc.ts',
      line: 3,
      quote: 'return x / RATE;',
      cause: { path: 'src/config.ts' },
      summary: 'calc divides by zero because RATE changed to zero',
      specialist: 'correctness',
    });

    const noCauseFirst = verifyAndDeduplicateFindings([withoutCause, withFileOnlyCause], {
      readFile: reader,
      diffText,
      dismissals: [dismissal],
      now: fixedNow,
    });
    expect(noCauseFirst.suppressed).toHaveLength(0);
    expect(noCauseFirst.acceptedBlockers).toHaveLength(1);
    expect(noCauseFirst.mergedDuplicates).toHaveLength(1);

    const causeFirst = verifyAndDeduplicateFindings([withFileOnlyCause, withoutCause], {
      readFile: reader,
      diffText,
      dismissals: [dismissal],
      now: fixedNow,
    });
    expect(causeFirst.suppressed).toHaveLength(0);
    expect(causeFirst.acceptedBlockers).toHaveLength(1);
    expect(causeFirst.mergedDuplicates).toHaveLength(1);
  });

  test('same-category and omitted-category findings sharing only a quoted backticked identifier stay separate', () => {
    const src = 'export function process(items: any[]) {\n  return saveOrder(items);\n}\n';
    const reader = makeReader({ 'src/orders.ts': src });

    for (const category of ['correctness', undefined] as const) {
      const res = verifyAndDeduplicateFindings(
        [
          makeBlocker({
            path: 'src/orders.ts',
            line: 2,
            quote: 'return saveOrder(items);',
            category,
            summary: '`saveOrder` deadlocks on retry',
            specialist: 'core',
          }),
          makeBlocker({
            path: 'src/orders.ts',
            line: 2,
            quote: 'return saveOrder(items);',
            category,
            summary: '`saveOrder` overwrites existing records',
            specialist: 'correctness',
          }),
        ],
        { readFile: reader },
      );
      expect(res.acceptedBlockers, String(category)).toHaveLength(2);
      expect(res.mergedDuplicates, String(category)).toHaveLength(0);
    }
  });

  test('bare gate without diff hunks keeps CRITICAL testing findings on test files blocking while demoting production test gaps', () => {
    const reader = makeReader({
      'test/parse.test.ts': 'test("parses", () => {\n  expect(parse("a")).toBe(1);\n});\n',
      'src/parse.ts': 'export function parse(s: string) {\n  return s.length;\n}\n',
    });
    const brokenTest = evaluateBlockerGate(
      makeBlocker({
        path: 'test/parse.test.ts',
        line: 2,
        quote: 'expect(parse("a")).toBe(1);',
        category: 'testing',
        summary: 'Existing parse test fails under updated return value',
      }),
      { readFile: reader },
    );
    expect(brokenTest.action).toBe('keep_blocking');
    expect(brokenTest.reasons).not.toContain('test_gap');

    const prodGap = evaluateBlockerGate(
      makeBlocker({
        path: 'src/parse.ts',
        line: 2,
        quote: 'return s.length;',
        category: 'testing',
        summary: 'Missing unit test for empty input',
      }),
      { readFile: reader },
    );
    expect(prodGap.action).toBe('downgrade_non_blocking');
    expect(prodGap.reasons).toContain('test_gap');
  });

  test('CLI gate help and outside_diff_preexisting output hint cross-file cause/secondaryPaths anchoring', () => {
    const { repo, baseSha, git } = seedGitRepo({
      'src/changed.ts': 'export const A = 1;\n',
      'src/caller.ts': 'export function useA() {\n  return 10 / 0;\n}\n',
    });
    fs.writeFileSync(path.join(repo, 'src/changed.ts'), 'export const A = 0;\n');
    git(['add', 'src/changed.ts']);
    git(['commit', '-m', 'change A']);

    const helpRun = runCli(repo, ['gate', '--help'], '');
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain('"cause"');
    expect(helpRun.stdout).toContain('"secondaryPaths"');

    const payload =
      JSON.stringify({
        path: 'src/caller.ts',
        line: 2,
        severity: 'CRITICAL',
        summary: 'caller divides by zero when A changes',
        quote: 'return 10 / 0;',
        trigger: 'call useA()',
        executionTrace: 'useA -> division by zero',
        caller_guard_checked: true,
        confidence: 9,
      }) + '\n';

    const textRun = runCli(repo, ['gate', '--repo', repo, '--format', 'text', '--diff-base', baseSha], payload);
    expect(textRun.status).toBe(0);
    expect(textRun.stdout).toContain('outside_diff_preexisting');
    expect(textRun.stdout).toContain('"cause"');
    expect(textRun.stdout).toContain('"secondaryPaths"');

    const jsonRun = runCli(repo, ['gate', '--repo', repo, '--format', 'json', '--diff-base', baseSha], payload);
    expect(jsonRun.status).toBe(0);
    expect(jsonRun.stderr).toContain('outside_diff_preexisting');
    expect(jsonRun.stderr).toContain('cause');
  });

  test('CLI gate text summary separates MEDIUM counts when present and preserves existing header otherwise', () => {
    const { repo } = seedGitRepo({
      'src/app.ts': 'export function run(x: number) {\n  if (x < 0) return -1;\n  return x * 2;\n}\n',
    });

    const withMedium = runCli(
      repo,
      ['gate', '--repo', repo, '--format', 'text'],
      [
        JSON.stringify({
          path: 'src/app.ts',
          line: 2,
          severity: 'MEDIUM',
          summary: 'Negative input returns sentinel -1 instead of NaN',
          quote: 'if (x < 0) return -1;',
          confidence: 8,
        }),
        JSON.stringify({
          path: 'src/app.ts',
          line: 3,
          severity: 'INFORMATIONAL',
          summary: 'Consider naming the multiplier constant',
          quote: 'return x * 2;',
          confidence: 6,
        }),
      ].join('\n') + '\n',
    );
    expect(withMedium.status).toBe(0);
    expect(withMedium.stdout).toContain('Pre-Landing Review: 2 issues (0 critical, 1 medium, 1 informational)');
    expect(withMedium.stdout).toContain('[MEDIUM]');
    expect(withMedium.stdout).toContain('[INFORMATIONAL]');

    const withoutMedium = runCli(
      repo,
      ['gate', '--repo', repo, '--format', 'text'],
      JSON.stringify({
        path: 'src/app.ts',
        line: 3,
        severity: 'INFORMATIONAL',
        summary: 'Consider naming the multiplier constant',
        quote: 'return x * 2;',
        confidence: 6,
      }) + '\n',
    );
    expect(withoutMedium.status).toBe(0);
    expect(withoutMedium.stdout).toContain('Pre-Landing Review: 1 issues (0 critical, 1 informational)');
    expect(withoutMedium.stdout).not.toContain('medium');
  });

  test('caller_modified dismissal recheck promotes a verified outside_diff_preexisting duplicate even when an unverified duplicate arrives first', () => {
    const fixedNow = '2026-12-12T12:00:00.000Z';
    const files = {
      'src/callee.ts': 'export function fetchInternal(url: string) {\n  return fetch(url);\n}\n',
      'src/caller.ts': 'import { fetchInternal } from "./callee";\nexport function run(u: string) { return fetchInternal(u); }\n',
    };
    const reader = makeReader(files);
    const dismissal = createDismissalRecord({
      filePath: 'src/callee.ts',
      line: 2,
      readFile: reader,
      now: fixedNow,
    });
    const diffText = [
      'diff --git a/src/caller.ts b/src/caller.ts',
      '--- a/src/caller.ts',
      '+++ b/src/caller.ts',
      '@@ -2,1 +2,1 @@',
      '-export function run(u: string) { return fetchInternal("https://safe"); }',
      '+export function run(u: string) { return fetchInternal(u); }',
      '',
    ].join('\n');

    const unverifiedFirst = makeBlocker({
      path: 'src/callee.ts',
      line: 2,
      quote: 'return fetch(url);',
      caller_guard_checked: false,
      callerGuardChecked: false,
      summary: 'SSRF in fetchInternal when caller passes untrusted url',
      specialist: 'core',
    });
    const verifiedSecond = makeBlocker({
      path: 'src/callee.ts',
      line: 2,
      quote: 'return fetch(url);',
      caller_guard_checked: true,
      summary: 'SSRF in fetchInternal allows arbitrary URL fetch from untrusted caller',
      specialist: 'security',
    });

    const unverifiedThenVerified = verifyAndDeduplicateFindings([unverifiedFirst, verifiedSecond], {
      readFile: reader,
      diffText,
      dismissals: [dismissal],
      now: fixedNow,
    });
    expect(unverifiedThenVerified.mergedDuplicates).toHaveLength(1);
    expect(unverifiedThenVerified.acceptedBlockers).toHaveLength(1);
    expect(unverifiedThenVerified.nonBlocking).toHaveLength(0);

    const verifiedThenUnverified = verifyAndDeduplicateFindings([verifiedSecond, unverifiedFirst], {
      readFile: reader,
      diffText,
      dismissals: [dismissal],
      now: fixedNow,
    });
    expect(verifiedThenUnverified.mergedDuplicates).toHaveLength(1);
    expect(verifiedThenUnverified.acceptedBlockers).toHaveLength(1);
    expect(verifiedThenUnverified.nonBlocking).toHaveLength(0);

    // Negative control: two unverified duplicates must NOT promote under caller_modified
    const bothUnverified = verifyAndDeduplicateFindings(
      [unverifiedFirst, { ...unverifiedFirst, specialist: 'security', codeTracedProof: false }],
      { readFile: reader, diffText, dismissals: [dismissal], now: fixedNow },
    );
    expect(bothUnverified.acceptedBlockers).toHaveLength(0);
    expect(bothUnverified.nonBlocking).toHaveLength(1);
  });
});

describe('3-tier checklist alignment, tight proximity clustering, non-P0 confidence floor, and pre-image/path/hazard guardrails', () => {
  test('review/checklist.md aligns with blocker-gate.md on 3-tier severity and structured gate fields', () => {
    const checklist = fs.readFileSync(path.join(ROOT, 'review', 'checklist.md'), 'utf8');
    expect(checklist).toContain('CRITICAL` / `MEDIUM` / `INFORMATIONAL`');
    expect(checklist).toContain('Pass 2 (MEDIUM / INFORMATIONAL)');
    expect(checklist).toContain('### Pass 2 — MEDIUM & INFORMATIONAL');
    expect(checklist).toContain('Pre-Landing Review: N issues (X critical, Y medium, Z informational)');
    expect(checklist).toContain('Structured gate fields (`gstack-review-precision gate`)');
    expect(checklist).toContain('`category`');
    expect(checklist).toContain('`confidence`');
    expect(checklist).toContain('Never downgrade a verified blocker.');
    expect(checklist).toContain('Forced-CRITICAL (Sideways sweep)');
  });

  test('tight proximity clustering merges same-line and adjacent same-hunk rephrasings while preserving stronger category and merged summaries', () => {
    const lines = [
      'export function parseInput(raw: unknown, fallback: string) {',
      '  if (!raw) return fallback;',
      '  const normalized = normalizeInput(raw);',
      '  return validateSchema(normalized);',
      '}',
    ];
    const src = lines.join('\n') + '\n';
    const diffText = [
      'diff --git a/src/parse.ts b/src/parse.ts',
      '--- a/src/parse.ts',
      '+++ b/src/parse.ts',
      '@@ -1,4 +1,5 @@',
      ' export function parseInput(raw: unknown, fallback: string) {',
      '+  if (!raw) return fallback;',
      '+  const normalized = normalizeInput(raw);',
      '+  return validateSchema(normalized);',
      ' }',
      '',
    ].join('\n');

    // Positive 1: exact same line (dist === 0) & same quote with differently-worded failure scenarios (low lexical overlap)
    // Also verifies stronger category ('correctness') wins over weaker ('edge_case') on same-line collapse.
    const sameLineRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parse.ts',
          line: 2,
          quote: 'if (!raw) return fallback;',
          category: 'edge_case',
          specialist: 'edge-case-audit',
          summary: 'Blank string silently coerces to fallback string',
        }),
        makeBlocker({
          path: 'src/parse.ts',
          line: 2,
          quote: 'if (!raw) return fallback;',
          category: 'correctness',
          specialist: 'core',
          summary: 'Numeric zero triggers wrong default branch',
        }),
      ],
      { readFile: makeReader({ 'src/parse.ts': src }), diffText },
    );
    expect(sameLineRes.acceptedBlockers).toHaveLength(1);
    expect(sameLineRes.mergedDuplicates).toHaveLength(1);
    expect(sameLineRes.acceptedBlockers[0]!.category).toBe('correctness');
    expect(sameLineRes.acceptedBlockers[0]!.confirmedBy).toEqual(['edge-case-audit', 'core']);
    expect(sameLineRes.acceptedBlockers[0]!.mergedSummaries).toEqual([
      'Numeric zero triggers wrong default branch',
    ]);
    expect(formatCanonicalFinding(sameLineRes.acceptedBlockers[0]!)).toContain(
      'Merged related: Numeric zero triggers wrong default branch',
    );

    // Positive 2: 1-line-apart same-category rephrasings within the same changed hunk (sharing root symbol / lower lexical threshold)
    const adjacentHunkRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parse.ts',
          line: 3,
          quote: 'const normalized = normalizeInput(raw);',
          category: 'correctness',
          specialist: 'edge-case-audit',
          summary: 'normalizeInput strips unicode whitespace before schema check',
        }),
        makeBlocker({
          path: 'src/parse.ts',
          line: 4,
          quote: 'return validateSchema(normalized);',
          category: 'correctness',
          specialist: 'core',
          summary: 'normalizeInput returns wrong trimmed schema value on tabs',
        }),
      ],
      { readFile: makeReader({ 'src/parse.ts': src }), diffText },
    );
    expect(adjacentHunkRes.acceptedBlockers).toHaveLength(1);
    expect(adjacentHunkRes.mergedDuplicates).toHaveLength(1);
    expect(adjacentHunkRes.acceptedBlockers[0]!.category).toBe('correctness');
    expect(adjacentHunkRes.acceptedBlockers[0]!.confirmedBy).toEqual(['edge-case-audit', 'core']);
    expect(adjacentHunkRes.acceptedBlockers[0]!.mergedSummaries).toEqual([
      'normalizeInput returns wrong trimmed schema value on tabs',
    ]);
  });

  test('negative controls: keeps distinct bugs in separate hunks and security/data-loss vs logic bugs on nearby lines separate', () => {
    const srcLines = Array.from({ length: 20 }, (_, i) => `export const line${i + 1} = step${i + 1}(arg);`);
    srcLines[9] = 'const q = buildQuery(rawFilter);';
    srcLines[10] = 'const paged = applyPagination(rawFilter);';
    srcLines[12] = 'const header = formatHeader(rawFilter);';
    const src = srcLines.join('\n') + '\n';

    // Two separate hunks: hunk 1 at line 10, hunk 2 at line 13 (unchanged lines 11-12 between them, dist === 3)
    const separateHunksDiff = [
      'diff --git a/src/query.ts b/src/query.ts',
      '--- a/src/query.ts',
      '+++ b/src/query.ts',
      '@@ -10,1 +10,1 @@',
      '-const q = oldQuery(rawFilter);',
      '+const q = buildQuery(rawFilter);',
      '@@ -13,1 +13,1 @@',
      '-const header = oldHeader(rawFilter);',
      '+const header = formatHeader(rawFilter);',
      '',
    ].join('\n');

    const diffHunkSeparate = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/query.ts',
          line: 10,
          quote: 'const q = buildQuery(rawFilter);',
          category: 'correctness',
          summary: 'buildQuery ignores sort direction when rawFilter is array',
        }),
        makeBlocker({
          path: 'src/query.ts',
          line: 13,
          quote: 'const header = formatHeader(rawFilter);',
          category: 'correctness',
          summary: 'formatHeader truncates custom label when rawFilter has commas',
        }),
      ],
      { readFile: makeReader({ 'src/query.ts': src }), diffText: separateHunksDiff },
    );
    expect(diffHunkSeparate.acceptedBlockers).toHaveLength(2);
    expect(diffHunkSeparate.mergedDuplicates).toHaveLength(0);

    // Same hunk, adjacent lines (dist === 1): security bug vs unrelated logic bug must NEVER merge
    const singleHunkDiff = [
      'diff --git a/src/query.ts b/src/query.ts',
      '--- a/src/query.ts',
      '+++ b/src/query.ts',
      '@@ -10,2 +10,2 @@',
      '-const q = oldQuery(rawFilter);',
      '-const paged = oldPagination(rawFilter);',
      '+const q = buildQuery(rawFilter);',
      '+const paged = applyPagination(rawFilter);',
      '',
    ].join('\n');

    const securityVsLogic = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/query.ts',
          line: 10,
          quote: 'const q = buildQuery(rawFilter);',
          category: 'security',
          summary: 'SQL injection in buildQuery via unescaped rawFilter',
        }),
        makeBlocker({
          path: 'src/query.ts',
          line: 11,
          quote: 'const paged = applyPagination(rawFilter);',
          category: 'correctness',
          summary: 'applyPagination skips last page item for rawFilter',
        }),
      ],
      { readFile: makeReader({ 'src/query.ts': src }), diffText: singleHunkDiff },
    );
    expect(securityVsLogic.acceptedBlockers).toHaveLength(2);
    expect(securityVsLogic.mergedDuplicates).toHaveLength(0);

    // Exact same line: forced-CRITICAL data_loss bug vs unrelated logic bug must NEVER merge
    const forcedVsLogicSameLine = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/query.ts',
          line: 10,
          quote: 'const q = buildQuery(rawFilter);',
          category: 'data_loss',
          summary: 'buildQuery overwrites existing tenant rows causing data loss',
        }),
        makeBlocker({
          path: 'src/query.ts',
          line: 10,
          quote: 'const q = buildQuery(rawFilter);',
          category: 'correctness',
          summary: 'buildQuery returns unsorted key order on empty map',
        }),
      ],
      { readFile: makeReader({ 'src/query.ts': src }), diffText: singleHunkDiff },
    );
    expect(forcedVsLogicSameLine.acceptedBlockers).toHaveLength(2);
    expect(forcedVsLogicSameLine.mergedDuplicates).toHaveLength(0);
  });

  test('large diffs (>300 changed lines) never truncate verified confidence >= 9 blockers and downgrade non-P0 confidence < 9 to MEDIUM', () => {
    expect(NON_P0_BLOCKING_CONFIDENCE_FLOOR).toBe(9);
    const fileLines = Array.from({ length: 340 }, (_, i) => `export function fn${i + 1}(v: number) { return v + ${i + 1}; }`);
    const src = fileLines.join('\n') + '\n';
    const diffText = [
      'diff --git a/src/large.ts b/src/large.ts',
      '--- /dev/null',
      '+++ b/src/large.ts',
      '@@ -0,0 +1,340 @@',
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    const candidates: CandidateFindingInput[] = [
      makeBlocker({
        path: 'src/large.ts', line: 10, quote: fileLines[9]!, category: 'hardening', confidence: 7,
        rootCauseKey: 'f-hardening-7', summary: 'fn10 returns wrong fallback on negative offset',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 50, quote: fileLines[49]!, category: 'edge_case', confidence: 8,
        rootCauseKey: 'f-edge-8', summary: 'fn50 drops trailing element on boundary page',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 90, quote: fileLines[89]!, category: 'correctness', confidence: 8,
        rootCauseKey: 'f-correct-8', summary: 'fn90 computes wrong discount subtotal for bundle',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 130, quote: fileLines[129]!, category: 'correctness', confidence: 9,
        rootCauseKey: 'f-correct-9a', summary: 'fn130 returns wrong currency code for regional locale',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 170, quote: fileLines[169]!, category: 'broken_cli_contract', confidence: 9,
        rootCauseKey: 'f-cli-9', summary: 'fn170 ignores --quiet flag when combined with --json',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 210, quote: fileLines[209]!, category: 'correctness', confidence: 9,
        rootCauseKey: 'f-correct-9b', summary: 'fn210 strips custom header prefix during normalization',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 250, quote: fileLines[249]!, category: 'correctness', confidence: 10,
        rootCauseKey: 'f-correct-10', summary: 'fn250 returns inverted boolean on standard status check',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 290, quote: fileLines[289]!, category: 'correctness', confidence: undefined,
        rootCauseKey: 'f-omitted-conf', summary: 'fn290 returns wrong page slice on standard query',
      }),
    ];

    const res = verifyAndDeduplicateFindings(candidates, { readFile: makeReader({ 'src/large.ts': src }), diffText });
    expect(res.dropped).toHaveLength(0);
    // All 5 high-confidence (9, 10, omitted) blockers survive as CRITICAL with NO top-3 overflow cap
    expect(res.acceptedBlockers).toHaveLength(5);
    expect(res.acceptedBlockers.map((f) => f.rootCauseKey).sort()).toEqual([
      'f-cli-9',
      'f-correct-10',
      'f-correct-9a',
      'f-correct-9b',
      'f-omitted-conf',
    ]);
    // All 3 non-P0 confidence < 9 findings downgrade cleanly to MEDIUM (never dropped)
    expect(res.nonBlocking).toHaveLength(3);
    for (const downgraded of res.nonBlocking) {
      expect(downgraded.severity).toBe('MEDIUM');
      expect(downgraded.blocking).toBe(false);
      expect(downgraded.downgradeReasons).toEqual(['below_blocking_confidence_floor']);
    }
    expect(res.nonBlocking.map((f) => f.rootCauseKey).sort()).toEqual([
      'f-correct-8',
      'f-edge-8',
      'f-hardening-7',
    ]);
  });

  test('non-P0 confidence floor keeps confirmed P0 blockers at confidence 7-8, ignores model-supplied forced_critical, and leaves omitted confidence unchanged', () => {
    const fileLines = Array.from({ length: 80 }, (_, i) => `export function op${i + 1}(x: string) { return x; }`);
    const src = fileLines.join('\n') + '\n';
    const untouchedTest = 'expect(op1("a")).toBe("b");\n';
    const diffText = [
      'diff --git a/src/svc.ts b/src/svc.ts',
      '--- /dev/null',
      '+++ b/src/svc.ts',
      '@@ -0,0 +1,80 @@',
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    const p0AtConf7: CandidateFindingInput[] = [
      makeBlocker({
        path: 'src/svc.ts', line: 5, quote: fileLines[4]!, category: 'security', confidence: 7,
        rootCauseKey: 'p0-sqli', summary: 'SQL injection via interpolated parameter in op5',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 10, quote: fileLines[9]!, category: 'trust_boundary_violation', confidence: 7,
        rootCauseKey: 'p0-auth', summary: 'Cached response bypasses tenant authorization check allowing cross-tenant read',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 15, quote: fileLines[14]!, category: 'data_loss', confidence: 7,
        rootCauseKey: 'p0-data', summary: 'op15 silently overwrites existing customer records causing persistent data loss',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 20, quote: fileLines[19]!, category: 'secret_leak', confidence: 7,
        rootCauseKey: 'p0-secret', summary: 'op20 leaks API key secret to plaintext stdout log',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 25, quote: fileLines[24]!, category: 'correctness', confidence: 7,
        rootCauseKey: 'p0-crash', summary: 'op25 throws an unhandled TypeError crashing the worker process',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 30, quote: fileLines[29]!, category: 'uncapped_spend', confidence: 7,
        rootCauseKey: 'p0-spend', summary: 'op30 runs unbounded retries with uncapped spend',
      }),
      makeBlocker({
        path: 'tests/existing.test.ts', line: 1, quote: 'expect(op1("a")).toBe("b");', category: 'testing', confidence: 7,
        rootCauseKey: 'p0-test', summary: 'Existing unit test fails under updated op1 return value',
      }),
    ];

    const gamedAndOverTagged: CandidateFindingInput[] = [
      makeBlocker({
        path: 'src/svc.ts', line: 40, quote: fileLines[39]!, category: 'correctness', confidence: 8,
        forced_critical: true,
        rootCauseKey: 'gamed-snake', summary: 'op40 returns wrong formatted label for variant',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 45, quote: fileLines[44]!, category: 'correctness', confidence: 8,
        forcedCritical: true,
        rootCauseKey: 'gamed-camel', summary: 'op45 drops secondary sort suffix',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 50, quote: fileLines[49]!, category: 'forced_critical', confidence: 8,
        rootCauseKey: 'gamed-cat', summary: 'op50 omits display footer in summary',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 55, quote: fileLines[54]!, category: 'trust_boundary_violation', confidence: 8,
        rootCauseKey: 'overtag-tbv', summary: 'CLI accepts unrecognized --mode config flag and falls back to default',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 60, quote: fileLines[59]!, category: 'data_loss', confidence: 8,
        rootCauseKey: 'overtag-dl', summary: 'Response payload omits optional metadata tag when alias is set',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 65, quote: fileLines[64]!, category: 'correctness', confidence: 8,
        rootCauseKey: 'loose-keyerr', summary: 'Endpoint raises unhandled KeyError when optional query param is empty',
      }),
    ];

    const nonP0Kept: CandidateFindingInput[] = [
      makeBlocker({
        path: 'src/svc.ts', line: 70, quote: fileLines[69]!, category: 'correctness', confidence: 9,
        rootCauseKey: 'nonp0-conf9', summary: 'op70 returns wrong invoice total on standard cart',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 75, quote: fileLines[74]!, category: 'correctness', confidence: undefined,
        rootCauseKey: 'nonp0-omitted', summary: 'op75 returns wrong currency symbol for standard checkout',
      }),
    ];

    const res = verifyAndDeduplicateFindings([...p0AtConf7, ...gamedAndOverTagged, ...nonP0Kept], {
      readFile: makeReader({ 'src/svc.ts': src, 'tests/existing.test.ts': untouchedTest }),
      diffText,
    });

    expect(res.dropped).toHaveLength(0);
    expect(res.acceptedBlockers.map((f) => f.rootCauseKey).sort()).toEqual([
      'nonp0-conf9',
      'nonp0-omitted',
      'p0-auth',
      'p0-crash',
      'p0-data',
      'p0-secret',
      'p0-spend',
      'p0-sqli',
      'p0-test',
    ]);
    expect(res.nonBlocking.map((f) => f.rootCauseKey).sort()).toEqual([
      'gamed-camel',
      'gamed-cat',
      'gamed-snake',
      'loose-keyerr',
      'overtag-dl',
      'overtag-tbv',
    ]);
    for (const f of res.nonBlocking) {
      expect(f.severity).toBe('MEDIUM');
      expect(f.blocking).toBe(false);
      expect(f.downgradeReasons).toEqual(['below_blocking_confidence_floor']);
    }

    // Direct isConfirmedP0Blocker check
    expect(isConfirmedP0Blocker({ category: 'correctness', summary: 'op40 returns wrong label' })).toBe(false);
    expect(isConfirmedP0Blocker({ category: 'security', summary: 'SQL injection via interpolated parameter' })).toBe(true);
    expect(isConfirmedP0Blocker({ category: 'data_loss', summary: 'Deletes persisted user files on retry' })).toBe(true);
    expect(isConfirmedP0Blocker({ category: 'correctness', summary: 'Normal bug' }, true)).toBe(true);

    // Duplicate merge across confidence 8 and confidence 9 promotes cleanly into one CRITICAL finding
    const mergedConf = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/svc.ts', line: 70, quote: fileLines[69]!, category: 'correctness', confidence: 8,
          specialist: 'core', summary: 'op70 returns wrong invoice total on standard cart',
        }),
        makeBlocker({
          path: 'src/svc.ts', line: 70, quote: fileLines[69]!, category: 'correctness', confidence: 9,
          specialist: 'edge-case-audit', summary: 'op70 computes wrong invoice sum for standard cart',
        }),
      ],
      { readFile: makeReader({ 'src/svc.ts': src }), diffText },
    );
    expect(mergedConf.acceptedBlockers).toHaveLength(1);
    expect(mergedConf.nonBlocking).toHaveLength(0);
    expect(mergedConf.mergedDuplicates).toHaveLength(1);
    expect(mergedConf.acceptedBlockers[0]!.confidence).toBe(9);
    expect(mergedConf.acceptedBlockers[0]!.downgradeReasons).toBeUndefined();
    expect(mergedConf.acceptedBlockers[0]!.confirmedBy).toEqual(['core', 'edge-case-audit']);

    // Model-supplied forced_critical: true cannot bypass outside_diff_preexisting or blocking: false either
    const outOfDiffGamed = evaluateBlockerGate(
      makeBlocker({
        path: 'src/svc.ts', line: 70, quote: fileLines[69]!, category: 'correctness', confidence: 9,
        forced_critical: true,
      }),
      {
        readFile: makeReader({ 'src/svc.ts': src }),
        diffText: 'diff --git a/src/other.ts b/src/other.ts\n--- /dev/null\n+++ b/src/other.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;\n',
      },
    );
    expect(outOfDiffGamed.action).toBe('downgrade_non_blocking');
    expect(outOfDiffGamed.reasons).toContain('outside_diff_preexisting');
  });

  test('CLI gate --diff-base keeps all >300L confidence >= 9 blockers, downgrades non-P0 confidence < 9 to MEDIUM, and rejects removed --diff-lines flag', () => {
    const initialLines = Array.from({ length: 10 }, (_, i) => `export const base${i + 1} = ${i + 1};`);
    const { repo, baseSha } = seedGitRepo({ 'src/big.ts': initialLines.join('\n') + '\n' });

    const newLines = Array.from({ length: 320 }, (_, i) => `export function item${i + 1}(n: number) { return n + ${i + 1}; }`);
    fs.writeFileSync(path.join(repo, 'src/big.ts'), newLines.join('\n') + '\n', 'utf8');

    const payload = [1, 2, 3, 4, 5, 6]
      .map((n) =>
        JSON.stringify(
          makeBlocker({
            path: 'src/big.ts',
            line: n * 40,
            quote: newLines[n * 40 - 1]!,
            category: n <= 4 ? 'correctness' : 'edge_case',
            confidence: n <= 4 ? 9 : 8,
            forced_critical: n === 5 ? true : undefined,
            rootCauseKey: `cli-big-${n}`,
            summary: `item${n * 40} returns wrong offset for bucket ${n}`,
          }),
        ),
      )
      .join('\n') + '\n';

    const textRun = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'text'], payload);
    expect(textRun.status, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain('Pre-Landing Review: 6 issues (4 critical, 2 medium, 0 informational)');
    expect(textRun.stdout).toContain('[MEDIUM]');
    expect(textRun.stdout).toContain('downgraded: below_blocking_confidence_floor');
    expect(textRun.stdout).not.toContain('large_diff_overflow_to_medium');

    const jsonRun = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], payload);
    expect(jsonRun.status, jsonRun.stderr).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed.acceptedBlockers).toHaveLength(4);
    expect(parsed.nonBlocking).toHaveLength(2);
    expect(parsed.dropped).toHaveLength(0);
    expect(parsed.nonBlocking.every((f: any) => f.severity === 'MEDIUM' && f.blocking === false && f.downgradeReasons?.includes('below_blocking_confidence_floor'))).toBe(true);

    // Removed --diff-lines flag on gate exits 2
    const badFlag = runCli(repo, ['gate', '--repo', repo, '--diff-lines', '400'], payload);
    expect(badFlag.status).toBe(2);
  });

  test('same-line collapse overrides conflicting model-invented rootCauseKey strings while keeping distinct hazard classes separate', () => {
    const src = [
      'export function resolveUnion(raw: unknown, schema: Schema) {',
      '  const matched = matchBranch(raw, schema);',
      '  return matched ?? fallbackValue;',
      '}',
    ].join('\n') + '\n';
    const diffText = [
      'diff --git a/src/union.ts b/src/union.ts',
      '--- a/src/union.ts',
      '+++ b/src/union.ts',
      '@@ -1,3 +1,4 @@',
      ' export function resolveUnion(raw: unknown, schema: Schema) {',
      '+  const matched = matchBranch(raw, schema);',
      '+  return matched ?? fallbackValue;',
      ' }',
      '',
    ].join('\n');

    // (a) Adversarial real-transcript pattern: two CRITICALs at dist === 0 with byte-identical quote
    // and different model-invented rootCauseKey strings MUST collapse into 1
    const collapsed = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/union.ts',
          line: 2,
          quote: 'const matched = matchBranch(raw, schema);',
          category: 'correctness',
          rootCauseKey: 'union-empty-variant-skipped',
          summary: 'Empty discriminant branch falls through without selecting valid variant',
        }),
        makeBlocker({
          path: 'src/union.ts',
          line: 2,
          quote: 'const matched = matchBranch(raw, schema);',
          category: 'edge_case',
          rootCauseKey: 'union-nullish-coalescing-mismatch',
          summary: 'Falsy parsed output gets replaced by fallbackValue on valid input',
        }),
      ],
      { readFile: makeReader({ 'src/union.ts': src }), diffText },
    );
    expect(collapsed.acceptedBlockers).toHaveLength(1);
    expect(collapsed.mergedDuplicates).toHaveLength(1);
    expect(collapsed.acceptedBlockers[0]!.category).toBe('correctness');
    expect(collapsed.acceptedBlockers[0]!.mergedSummaries).toEqual([
      'Falsy parsed output gets replaced by fallbackValue on valid input',
    ]);

    // (c) Negative control: security bug vs unrelated logic bug on the exact same line with identical quote
    // and different rootCauseKey strings MUST NOT collapse
    const distinctHazards = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/union.ts',
          line: 2,
          quote: 'const matched = matchBranch(raw, schema);',
          category: 'security',
          rootCauseKey: 'sec-bypass-branch',
          summary: 'matchBranch bypasses auth signature check for spoofed token header',
        }),
        makeBlocker({
          path: 'src/union.ts',
          line: 2,
          quote: 'const matched = matchBranch(raw, schema);',
          category: 'correctness',
          rootCauseKey: 'logic-ordering-bug',
          summary: 'matchBranch returns unsorted keys when schema map is empty',
        }),
      ],
      { readFile: makeReader({ 'src/union.ts': src }), diffText },
    );
    expect(distinctHazards.acceptedBlockers).toHaveLength(2);
    expect(distinctHazards.mergedDuplicates).toHaveLength(0);
  });

  test('same-hunk proximity clustering collapses dist <= 5 rephrasings with low prose Jaccard while keeping unrelated bugs and separate hunks apart', () => {
    const lines = [
      'export function decodeHeaders(rawHeader: string, opts: DecodeOpts) {',
      '  const cleaned = rawHeader.trim();',
      '  const parts = splitHeaderParts(cleaned);',
      '  const filtered = parts.filter(Boolean);',
      '  const normalized = normalizeParts(filtered);',
      '  if (!normalized.length) return defaultHeaders(rawHeader);',
      '  return buildHeaderMap(normalized, opts);',
      '}',
      'export function extraHelper(x: string) {',
      '  const tax = computeTax(x);',
      '  const label = formatShipping(x);',
      '  return { tax, label };',
      '}',
    ];
    const src = lines.join('\n') + '\n';
    const singleHunkDiff = [
      'diff --git a/src/headers.ts b/src/headers.ts',
      '--- /dev/null',
      '+++ b/src/headers.ts',
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => '+' + l),
      '',
    ].join('\n');

    // (b1) dist === 4 in same hunk sharing anchor token (rawHeader) + non-anchor defect token (empty)
    const dist4Anchor = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/headers.ts',
          line: 2,
          quote: 'const cleaned = rawHeader.trim();',
          category: 'correctness',
          summary: 'Whitespace-only rawHeader skips empty guard before parsing',
        }),
        makeBlocker({
          path: 'src/headers.ts',
          line: 6,
          quote: 'if (!normalized.length) return defaultHeaders(rawHeader);',
          category: 'correctness',
          summary: 'Empty rawHeader falls through to wrong default map',
        }),
      ],
      { readFile: makeReader({ 'src/headers.ts': src }), diffText: singleHunkDiff },
    );
    expect(dist4Anchor.acceptedBlockers).toHaveLength(1);
    expect(dist4Anchor.mergedDuplicates).toHaveLength(1);

    // (b2) dist === 5 in same hunk with relaxed Jaccard (>= 0.15, < 0.45)
    const dist5Relaxed = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/headers.ts',
          line: 2,
          quote: 'const cleaned = rawHeader.trim();',
          category: 'correctness',
          summary: 'Header parser ignores quoted semicolon delimiter during split step',
        }),
        makeBlocker({
          path: 'src/headers.ts',
          line: 7,
          quote: 'return buildHeaderMap(normalized, opts);',
          category: 'correctness',
          summary: 'Malformed map returned because semicolon delimiter broke entries',
        }),
      ],
      { readFile: makeReader({ 'src/headers.ts': src }), diffText: singleHunkDiff },
    );
    expect(dist5Relaxed.acceptedBlockers).toHaveLength(1);
    expect(dist5Relaxed.mergedDuplicates).toHaveLength(1);

    // (c1) Negative control: two unrelated correctness bugs at dist === 1 in the same hunk must NOT collapse
    const unrelatedAdjacent = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/headers.ts',
          line: 10,
          quote: 'const tax = computeTax(x);',
          category: 'correctness',
          summary: 'computeTax applies wrong rate on digital goods',
        }),
        makeBlocker({
          path: 'src/headers.ts',
          line: 11,
          quote: 'const label = formatShipping(x);',
          category: 'correctness',
          summary: 'formatShipping truncates international postal codes',
        }),
      ],
      { readFile: makeReader({ 'src/headers.ts': src }), diffText: singleHunkDiff },
    );
    expect(unrelatedAdjacent.acceptedBlockers).toHaveLength(2);
    expect(unrelatedAdjacent.mergedDuplicates).toHaveLength(0);

    // (c2) Negative control: two separate hunks at dist === 4 must NOT collapse
    const separateHunksDiff = [
      'diff --git a/src/headers.ts b/src/headers.ts',
      '--- a/src/headers.ts',
      '+++ b/src/headers.ts',
      '@@ -2,1 +2,1 @@',
      '-  const cleaned = rawHeader;',
      '+  const cleaned = rawHeader.trim();',
      '@@ -6,1 +6,1 @@',
      '-  if (!normalized.length) return {};',
      '+  if (!normalized.length) return defaultHeaders(rawHeader);',
      '',
    ].join('\n');
    const separateHunks = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/headers.ts',
          line: 2,
          quote: 'const cleaned = rawHeader.trim();',
          category: 'correctness',
          summary: 'Whitespace-only rawHeader skips empty guard before parsing',
        }),
        makeBlocker({
          path: 'src/headers.ts',
          line: 6,
          quote: 'if (!normalized.length) return defaultHeaders(rawHeader);',
          category: 'correctness',
          summary: 'Empty rawHeader falls through to wrong default map',
        }),
      ],
      { readFile: makeReader({ 'src/headers.ts': src }), diffText: separateHunksDiff },
    );
    expect(separateHunks.acceptedBlockers).toHaveLength(2);
    expect(separateHunks.mergedDuplicates).toHaveLength(0);
  });

  test('CLI gate --diff-base wires preImageReadFile so deleted/renamed files verify against base commit without blindly marking absent', () => {
    const { repo, baseSha } = seedGitRepo({
      'src/removed-guard.ts': [
        'export function requireAdmin(role: string) {',
        '  if (role !== "admin") throw new Error("forbidden");',
        '}',
      ].join('\n') + '\n',
      'src/app.ts': 'export const active = true;\n',
    });

    // Delete src/removed-guard.ts in working tree
    fs.unlinkSync(path.join(repo, 'src/removed-guard.ts'));

    // Direct createGitPreImageReader reads deleted file at baseSha and returns null for directories or missing paths
    const preReader = createGitPreImageReader(repo, baseSha);
    expect(preReader).toBeDefined();
    expect(preReader!('src/removed-guard.ts')).toContain('if (role !== "admin")');
    expect(preReader!('a/src/removed-guard.ts')).toContain('if (role !== "admin")');
    expect(preReader!('src')).toBeNull();
    expect(preReader!('src/never-existed.ts')).toBeNull();

    // 1. Valid quote on deleted file passes via CLI gate --diff-base (NOT file_absent_at_head)
    const validDeleted = JSON.stringify(
      makeBlocker({
        path: 'src/removed-guard.ts',
        line: 2,
        quote: 'if (role !== "admin") throw new Error("forbidden");',
        category: 'auth_bypass',
        summary: 'Deleting requireAdmin guard allows unauthenticated access to admin route',
      }),
    ) + '\n';
    const cliOk = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], validDeleted);
    expect(cliOk.status, cliOk.stderr).toBe(0);
    const parsedOk = JSON.parse(cliOk.stdout);
    expect(parsedOk.acceptedBlockers).toHaveLength(1);
    expect(parsedOk.needsEvidence).toHaveLength(0);
    expect(parsedOk.dropped).toHaveLength(0);
    expect(parsedOk.acceptedBlockers[0].path).toBe('src/removed-guard.ts');

    // 2. Fabricated quote on deleted file drops as source_quote_mismatch
    const badQuoteDeleted = JSON.stringify(
      makeBlocker({
        path: 'src/removed-guard.ts',
        line: 2,
        quote: 'return totallyFabricatedLine();',
        category: 'correctness',
        summary: 'Fabricated quote on deleted guard file',
      }),
    ) + '\n';
    const cliBadQuote = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], badQuoteDeleted);
    expect(cliBadQuote.status, cliBadQuote.stderr).toBe(0);
    const parsedBadQuote = JSON.parse(cliBadQuote.stdout);
    expect(parsedBadQuote.acceptedBlockers).toHaveLength(0);
    expect(parsedBadQuote.dropped).toHaveLength(1);
    expect(parsedBadQuote.dropped[0].reasons).toContain('source_quote_mismatch');

    // 3. Out-of-range line on deleted file drops as invalid_primary_line_anchor
    const badLineDeleted = JSON.stringify(
      makeBlocker({
        path: 'src/removed-guard.ts',
        line: 99,
        quote: 'if (role !== "admin") throw new Error("forbidden");',
        category: 'correctness',
        summary: 'Out of range line on deleted file',
      }),
    ) + '\n';
    const cliBadLine = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], badLineDeleted);
    expect(cliBadLine.status, cliBadLine.stderr).toBe(0);
    expect(JSON.parse(cliBadLine.stdout).dropped[0].reasons).toContain('invalid_primary_line_anchor');

    // 4. Missing companion file absent at BOTH HEAD and diffBase still routes to needsEvidence (file_absent_at_head), NEVER silently dropped as source_quote_mismatch
    const missingCompanion = JSON.stringify(
      makeBlocker({
        path: 'db/migrations/002_rollback.sql',
        line: 1,
        quote: 'DROP TABLE sessions;',
        category: 'data_loss',
        summary: 'Missing rollback migration causes irreversible destructive migration on failure',
      }),
    ) + '\n';
    const cliMissing = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], missingCompanion);
    expect(cliMissing.status, cliMissing.stderr).toBe(0);
    const parsedMissing = JSON.parse(cliMissing.stdout);
    expect(parsedMissing.dropped).toHaveLength(0);
    expect(parsedMissing.needsEvidence).toHaveLength(1);
    expect(parsedMissing.needsEvidence[0].downgradeReasons).toContain('file_absent_at_head');
  });

  test('strips stray leading a/ and b/ git-diff path prefixes only on fallback when exact path is absent', () => {
    const { repo, baseSha } = seedGitRepo({
      'src/handler.ts': 'export function run(x: string) {\n  return x;\n}\n',
      'src/deleted.ts': 'export function oldGuard(ok: boolean) {\n  if (!ok) throw new Error("nope");\n}\n',
      'a/real.ts': 'export const fromRealDir = "exact-a";\n',
      'real.ts': 'export const fromRoot = "root-file";\n',
    });

    fs.writeFileSync(path.join(repo, 'src/handler.ts'), 'export function run(x: string) {\n  return x.trim();\n}\n', 'utf8');
    fs.unlinkSync(path.join(repo, 'src/deleted.ts'));

    // defaultRepoReader: falls back b/src/handler.ts -> src/handler.ts, preserves exact a/real.ts, blocks traversal
    const reader = defaultRepoReader(repo);
    expect(reader('b/src/handler.ts')).toContain('return x.trim();');
    expect(reader('a/real.ts')).toContain('exact-a');
    expect(reader('real.ts')).toContain('root-file');
    expect(reader('a/../src/handler.ts')).toBeNull();

    // CLI gate --diff-base resolves b/src/handler.ts -> src/handler.ts (in-diff, NOT outside_diff_preexisting)
    // and a/src/deleted.ts -> src/deleted.ts (verified via pre-image)
    const payload = [
      JSON.stringify(
        makeBlocker({
          path: 'b/src/handler.ts',
          line: 2,
          quote: 'return x.trim();',
          category: 'correctness',
          summary: 'run trims significant trailing whitespace from payload',
        }),
      ),
      JSON.stringify(
        makeBlocker({
          path: 'a/src/deleted.ts',
          line: 2,
          quote: 'if (!ok) throw new Error("nope");',
          category: 'auth_bypass',
          summary: 'Deleting oldGuard skips authorization check for callers',
        }),
      ),
    ].join('\n') + '\n';

    const cliRes = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], payload);
    expect(cliRes.status, cliRes.stderr).toBe(0);
    const parsed = JSON.parse(cliRes.stdout);
    expect(parsed.dropped).toHaveLength(0);
    expect(parsed.nonBlocking).toHaveLength(0);
    expect(parsed.acceptedBlockers).toHaveLength(2);
    expect(parsed.acceptedBlockers.map((f: any) => f.path).sort()).toEqual([
      'src/deleted.ts',
      'src/handler.ts',
    ]);

    // Real a/real.ts directory is NEVER stripped when exact path exists
    const exactDirDecision = evaluateBlockerGate(
      makeBlocker({
        path: 'a/real.ts',
        line: 1,
        quote: 'export const fromRealDir = "exact-a";',
        category: 'correctness',
        summary: 'fromRealDir returns wrong sentinel string',
      }),
      { repoRoot: repo },
    );
    expect(exactDirDecision.action).toBe('keep_blocking');
    expect(exactDirDecision.anchors[0]!.path).toBe('a/real.ts');
  });

  test('splits auth vs injection hazard classes and enforces !catConflict for dist > 0 when haz === null', () => {
    const lines = [
      'export function executeRequest(req: Request, query: string) {',
      '  const session = loadSession(req);',
      '  const rows = db.query("SELECT * FROM items WHERE q = " + query);',
      '  const out = formatCliOutput(rows, req);',
      '  const owner = resolveWorktreeOwner(rows, req);',
      '  return { session, out, owner };',
      '}',
    ];
    const src = lines.join('\n') + '\n';
    const diffText = [
      'diff --git a/src/req.ts b/src/req.ts',
      '--- /dev/null',
      '+++ b/src/req.ts',
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => '+' + l),
      '',
    ].join('\n');

    // (a) Coarse category: 'security' auth bypass vs SQL injection at dist = 1 sharing symbol must NEVER merge
    const coarseSecAuthVsSqli = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/req.ts',
          line: 2,
          quote: 'const session = loadSession(req);',
          category: 'security',
          summary: 'executeRequest skips tenant authorization check for unauthenticated req',
        }),
        makeBlocker({
          path: 'src/req.ts',
          line: 3,
          quote: 'const rows = db.query("SELECT * FROM items WHERE q = " + query);',
          category: 'security',
          summary: 'executeRequest allows SQL injection via interpolated query from req',
        }),
      ],
      { readFile: makeReader({ 'src/req.ts': src }), diffText },
    );
    expect(coarseSecAuthVsSqli.acceptedBlockers).toHaveLength(2);
    expect(coarseSecAuthVsSqli.mergedDuplicates).toHaveLength(0);

    // (b) Omitted category auth bypass vs SQL injection at dist = 0 with identical quote must NEVER merge
    const omittedCatAuthVsSqli = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/req.ts',
          line: 3,
          quote: 'const rows = db.query("SELECT * FROM items WHERE q = " + query);',
          category: undefined,
          summary: 'Missing tenant authorization check lets any user query rows',
        }),
        makeBlocker({
          path: 'src/req.ts',
          line: 3,
          quote: 'const rows = db.query("SELECT * FROM items WHERE q = " + query);',
          category: undefined,
          summary: 'SQL injection via interpolated query string executes arbitrary SQL',
        }),
      ],
      { readFile: makeReader({ 'src/req.ts': src }), diffText },
    );
    expect(omittedCatAuthVsSqli.acceptedBlockers).toHaveLength(2);
    expect(omittedCatAuthVsSqli.mergedDuplicates).toHaveLength(0);

    // (c) Distinct non-hazard categories (haz === null) at dist = 1 in same hunk sharing a symbol must NOT merge
    const dist1CatConflict = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/req.ts',
          line: 4,
          quote: 'const out = formatCliOutput(rows, req);',
          category: 'broken_cli_contract',
          summary: 'formatCliOutput ignores --json flag when rows array is non-empty',
        }),
        makeBlocker({
          path: 'src/req.ts',
          line: 5,
          quote: 'const owner = resolveWorktreeOwner(rows, req);',
          category: 'correctness',
          summary: 'resolveWorktreeOwner reports empty owner when rows contain held lock',
        }),
      ],
      { readFile: makeReader({ 'src/req.ts': src }), diffText },
    );
    expect(dist1CatConflict.acceptedBlockers).toHaveLength(2);
    expect(dist1CatConflict.mergedDuplicates).toHaveLength(0);
  });

  test('review/checklist.md and blocker-gate.md keep core runtime/contract bugs in CRITICAL and document the non-P0 confidence >= 9 floor', () => {
    const checklist = fs.readFileSync(path.join(ROOT, 'review', 'checklist.md'), 'utf8');
    const blockerGate = fs.readFileSync(path.join(ROOT, 'review', 'references', 'blocker-gate.md'), 'utf8');
    expect(checklist).toContain('concrete broken runtime behavior');
    expect(checklist).toContain('silent wrong behavior');
    expect(checklist).toContain('concrete runtime output corruption');
    expect(checklist).toContain('wrong returned results');
    expect(checklist).toContain('never downgrade them to `MEDIUM`');
    expect(checklist).toContain('rare edge cases, defensive hardening, secondary maintainability');
    expect(checklist).toContain('confidence <= 8');
    expect(blockerGate).toContain('concrete broken runtime behavior');
    expect(blockerGate).toContain('silent wrong behavior');
    expect(blockerGate).toContain('concrete runtime output corruption');
    expect(blockerGate).toContain('wrong returned results');
    expect(blockerGate).toContain('below_blocking_confidence_floor');
    expect(blockerGate).toContain('confidence >= 9');
    expect(blockerGate).not.toContain('large_diff_overflow_to_medium');
    expect(blockerGate).not.toContain('total budget of 3');
  });
});
