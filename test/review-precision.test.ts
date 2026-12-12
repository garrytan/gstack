import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { createDismissalRecord } from '../lib/review-dismissal-memory';
import { parseHunks } from '../lib/review-hunks';
import {
  DEFAULT_LARGE_DIFF_CRITICAL_CAP,
  evaluateBlockerGate,
  formatCanonicalFinding,
  LARGE_DIFF_OVERFLOW_LINE_THRESHOLD,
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
        // Primary in-diff, 1 confirmation, confidence 7
        makeBlocker({
          path: 'src/changed.ts', line: 1, quote: 'export const c1 = 1;', confidence: 7,
          category: 'correctness', rootCauseKey: 'rank-indiff-lowconf',
          summary: 'In-diff single pass low confidence (conf 7)',
        }),
        // Primary in-diff, 1 confirmation, confidence 9
        makeBlocker({
          path: 'src/changed.ts', line: 2, quote: 'export const c2 = 2;', confidence: 9,
          category: 'correctness', rootCauseKey: 'rank-indiff-highconf',
          summary: 'In-diff single pass high confidence (conf 9)',
        }),
        // Primary in-diff, 2 confirmations (merged), confidence 8 -> beats 1-conf conf 9
        makeBlocker({
          path: 'src/changed.ts', line: 3, quote: 'export const c3 = 3;', confidence: 8,
          category: 'correctness', specialist: 'core', rootCauseKey: 'rank-indiff-2conf',
          summary: 'In-diff multi-pass confirmed defect (conf 8)',
        }),
        makeBlocker({
          path: 'src/changed.ts', line: 3, quote: 'export const c3 = 3;', confidence: 8,
          category: 'correctness', specialist: 'security', rootCauseKey: 'rank-indiff-2conf',
          summary: 'In-diff multi-pass confirmed defect (conf 8)',
        }),
        // alwaysBlockingClass outside diff, confidence 7 -> still beats non-always-blocking in-diff
        makeBlocker({
          path: 'src/other.ts', line: 2, quote: 'export const o2 = 2;', confidence: 7,
          category: 'data_loss', rootCauseKey: 'rank-forced-outdiff',
          summary: 'Forced data_loss outside diff (conf 7)',
        }),
        // alwaysBlockingClass in diff, confidence 7 -> ranks #1 overall!
        makeBlocker({
          path: 'src/changed.ts', line: 4, quote: 'export const c4 = 4;', confidence: 7,
          category: 'data_loss', rootCauseKey: 'rank-forced-indiff',
          summary: 'Forced data_loss in diff (conf 7)',
        }),
        // Extra in-diff blockers to prove NO blind top-K truncation (total 7 accepted)
        makeBlocker({
          path: 'src/changed.ts', line: 5, quote: 'export const c5 = 5;', confidence: 7,
          category: 'correctness', rootCauseKey: 'rank-extra-1',
          summary: 'Extra in-diff blocker 5',
        }),
        makeBlocker({
          path: 'src/changed.ts', line: 6, quote: 'export const c6 = 6;', confidence: 7,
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

describe('3-tier checklist alignment, tight proximity clustering, and large-diff overflow cap', () => {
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
    const sameLineRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parse.ts',
          line: 2,
          quote: 'if (!raw) return fallback;',
          summary: 'Blank string silently coerces to fallback string',
        }),
        makeBlocker({
          path: 'src/parse.ts',
          line: 2,
          quote: 'if (!raw) return fallback;',
          summary: 'Numeric zero triggers wrong default branch',
        }),
      ],
      { readFile: makeReader({ 'src/parse.ts': src }), diffText },
    );
    expect(sameLineRes.acceptedBlockers).toHaveLength(1);
    expect(sameLineRes.mergedDuplicates).toHaveLength(1);
    expect(sameLineRes.acceptedBlockers[0]!.mergedSummaries).toEqual([
      'Numeric zero triggers wrong default branch',
    ]);
    expect(formatCanonicalFinding(sameLineRes.acceptedBlockers[0]!)).toContain(
      'Merged related: Numeric zero triggers wrong default branch',
    );

    // Positive 2: 1-line-apart rephrasings within the same changed hunk (sharing root symbol / lower lexical threshold)
    // Also verifies stronger category ('correctness') wins over weaker ('edge_case').
    const adjacentHunkRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/parse.ts',
          line: 3,
          quote: 'const normalized = normalizeInput(raw);',
          category: 'edge_case',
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

  test('large diffs (>300 changed lines) rank non-forced CRITICALs and overflow excess to MEDIUM without dropping them', () => {
    const fileLines = Array.from({ length: 320 }, (_, i) => `export function fn${i + 1}(v: number) { return v + ${i + 1}; }`);
    const src = fileLines.join('\n') + '\n';
    const diffText = [
      'diff --git a/src/large.ts b/src/large.ts',
      '--- /dev/null',
      '+++ b/src/large.ts',
      '@@ -0,0 +1,320 @@',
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
        rootCauseKey: 'f-correct-9', summary: 'fn130 returns wrong currency code for regional locale',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 170, quote: fileLines[169]!, category: 'broken_cli_contract', confidence: 9,
        rootCauseKey: 'f-cli-9', summary: 'fn170 ignores --quiet flag when combined with --json',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 210, quote: fileLines[209]!, category: 'correctness', confidence: 7,
        rootCauseKey: 'f-correct-7', summary: 'fn210 strips custom header prefix during normalization',
      }),
      makeBlocker({
        path: 'src/large.ts', line: 250, quote: fileLines[249]!, category: 'edge_case', confidence: 7,
        rootCauseKey: 'f-edge-7', summary: 'fn250 skips optional metadata field on empty map',
      }),
    ];

    const res = verifyAndDeduplicateFindings(candidates, { readFile: makeReader({ 'src/large.ts': src }), diffText });
    expect(res.dropped).toHaveLength(0);
    expect(res.acceptedBlockers).toHaveLength(DEFAULT_LARGE_DIFF_CRITICAL_CAP);
    expect(res.acceptedBlockers.map((f) => f.rootCauseKey)).toEqual([
      'f-cli-9',
      'f-correct-9',
      'f-correct-8',
    ]);
    expect(res.nonBlocking).toHaveLength(4);
    for (const overflowed of res.nonBlocking) {
      expect(overflowed.severity).toBe('MEDIUM');
      expect(overflowed.blocking).toBe(false);
      expect(overflowed.downgradeReasons).toEqual(['large_diff_overflow_to_medium']);
    }
    expect(res.nonBlocking.map((f) => f.rootCauseKey).sort()).toEqual([
      'f-correct-7',
      'f-edge-7',
      'f-edge-8',
      'f-hardening-7',
    ]);
  });

  test('negative control: forced-CRITICAL security/data-loss/secret/crash/broken-test/explicit findings are NEVER overflowed even when >K', () => {
    const fileLines = Array.from({ length: 340 }, (_, i) => `export function op${i + 1}(x: string) { return x; }`);
    const src = fileLines.join('\n') + '\n';
    const untouchedTest = 'expect(op1("a")).toBe("b");\n';
    const diffText = [
      'diff --git a/src/svc.ts b/src/svc.ts',
      '--- /dev/null',
      '+++ b/src/svc.ts',
      '@@ -0,0 +1,340 @@',
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    const exemptFindings: CandidateFindingInput[] = [
      makeBlocker({
        path: 'src/svc.ts', line: 10, quote: fileLines[9]!, category: 'security',
        rootCauseKey: 'ex-sec', summary: 'SQL injection via interpolated parameter in op10',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 50, quote: fileLines[49]!, category: 'data_loss',
        rootCauseKey: 'ex-data', summary: 'op50 overwrites existing customer records causing data loss',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 90, quote: fileLines[89]!, category: 'secret_leak',
        rootCauseKey: 'ex-secret', summary: 'op90 leaks API key secret to plaintext stdout log',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 130, quote: fileLines[129]!, category: 'correctness',
        rootCauseKey: 'ex-crash', summary: 'op130 throws an unhandled TypeError crashing the worker process',
      }),
      makeBlocker({
        path: 'tests/existing.test.ts', line: 1, quote: 'expect(op1("a")).toBe("b");', category: 'testing',
        rootCauseKey: 'ex-test', summary: 'Existing unit test fails under updated op1 return value',
      }),
      makeBlocker({
        path: 'src/svc.ts', line: 170, quote: fileLines[169]!, category: 'correctness', forced_critical: true,
        rootCauseKey: 'ex-flag', summary: 'op170 returns wrong billing ledger settlement',
      }),
    ];

    // 6 exempt findings alone (> cap 3): ALL 6 stay CRITICAL, 0 overflowed
    const onlyExempt = verifyAndDeduplicateFindings(exemptFindings, {
      readFile: makeReader({ 'src/svc.ts': src, 'tests/existing.test.ts': untouchedTest }),
      diffText,
    });
    expect(onlyExempt.acceptedBlockers).toHaveLength(6);
    expect(onlyExempt.nonBlocking).toHaveLength(0);

    // 6 exempt + 5 non-forced findings: total budget is 3 so nonForcedSlots = max(0, 3 - 6) = 0;
    // all 6 genuine P0 exempt stay CRITICAL and all 5 non-forced overflow cleanly to MEDIUM
    const nonForced: CandidateFindingInput[] = [1, 2, 3, 4, 5].map((n) =>
      makeBlocker({
        path: 'src/svc.ts',
        line: 200 + n * 20,
        quote: fileLines[199 + n * 20]!,
        category: 'correctness',
        confidence: 7 + (n % 3),
        rootCauseKey: `nf-${n}`,
        summary: `op${200 + n * 20} returns wrong formatted label for variant ${n}`,
      }),
    );
    const mixed = verifyAndDeduplicateFindings([...exemptFindings, ...nonForced], {
      readFile: makeReader({ 'src/svc.ts': src, 'tests/existing.test.ts': untouchedTest }),
      diffText,
    });
    expect(mixed.acceptedBlockers).toHaveLength(6);
    for (const key of ['ex-sec', 'ex-data', 'ex-secret', 'ex-crash', 'ex-test', 'ex-flag']) {
      expect(mixed.acceptedBlockers.some((f) => f.rootCauseKey === key), key).toBe(true);
    }
    expect(mixed.nonBlocking).toHaveLength(5);
    expect(mixed.nonBlocking.every((f) => f.severity === 'MEDIUM' && f.downgradeReasons?.includes('large_diff_overflow_to_medium'))).toBe(true);
  });

  test('small-diff control (<=300 changed lines, including exact 300-line boundary) never triggers large-diff overflow', () => {
    const fileLines = Array.from({ length: LARGE_DIFF_OVERFLOW_LINE_THRESHOLD }, (_, i) => `export const v${i + 1} = ${i + 1};`);
    const src = fileLines.join('\n') + '\n';
    const exact300Diff = [
      'diff --git a/src/small.ts b/src/small.ts',
      '--- /dev/null',
      '+++ b/src/small.ts',
      `@@ -0,0 +1,${LARGE_DIFF_OVERFLOW_LINE_THRESHOLD} @@`,
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    const candidates: CandidateFindingInput[] = [1, 2, 3, 4, 5, 6, 7].map((n) =>
      makeBlocker({
        path: 'src/small.ts',
        line: n * 35,
        quote: fileLines[n * 35 - 1]!, 
        category: 'correctness',
        rootCauseKey: `sm-${n}`,
        summary: `v${n * 35} returns wrong constant value for case ${n}`,
      }),
    );

    const res = verifyAndDeduplicateFindings(candidates, {
      readFile: makeReader({ 'src/small.ts': src }),
      diffText: exact300Diff,
    });
    expect(res.acceptedBlockers).toHaveLength(7);
    expect(res.nonBlocking).toHaveLength(0);
  });

  test('CLI gate --diff-base applies large-diff overflow on >300L git diffs and formats overflowed MEDIUM findings cleanly', () => {
    const initialLines = Array.from({ length: 10 }, (_, i) => `export const base${i + 1} = ${i + 1};`);
    const { repo, baseSha } = seedGitRepo({ 'src/big.ts': initialLines.join('\n') + '\n' });

    const newLines = Array.from({ length: 320 }, (_, i) => `export function item${i + 1}(n: number) { return n + ${i + 1}; }`);
    fs.writeFileSync(path.join(repo, 'src/big.ts'), newLines.join('\n') + '\n', 'utf8');

    const payload = [1, 2, 3, 4, 5, 6, 7]
      .map((n) =>
        JSON.stringify(
          makeBlocker({
            path: 'src/big.ts',
            line: n * 40,
            quote: newLines[n * 40 - 1]!, 
            category: n <= 3 ? 'correctness' : 'edge_case',
            confidence: n <= 3 ? 9 : 7,
            rootCauseKey: `cli-big-${n}`,
            summary: `item${n * 40} returns wrong offset for bucket ${n}`,
          }),
        ),
      )
      .join('\n') + '\n';

    const textRun = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'text'], payload);
    expect(textRun.status, textRun.stderr).toBe(0);
    expect(textRun.stdout).toContain('Pre-Landing Review: 7 issues (3 critical, 4 medium, 0 informational)');
    expect(textRun.stdout).toContain('[MEDIUM]');
    expect(textRun.stdout).toContain('downgraded: large_diff_overflow_to_medium');

    const jsonRun = runCli(repo, ['gate', '--repo', repo, '--diff-base', baseSha, '--format', 'json'], payload);
    expect(jsonRun.status, jsonRun.stderr).toBe(0);
    const parsed = JSON.parse(jsonRun.stdout);
    expect(parsed.acceptedBlockers).toHaveLength(3);
    expect(parsed.nonBlocking).toHaveLength(4);
    expect(parsed.dropped).toHaveLength(0);
    expect(parsed.nonBlocking.every((f: any) => f.severity === 'MEDIUM' && f.blocking === false)).toBe(true);
  });

  test('large-diff overflow runs after dismissal suppression so dismissed blockers do not consume top-K slots', () => {
    const fixedNow = '2026-12-12T12:00:00.000Z';
    const fileLines = Array.from({ length: 320 }, (_, i) => `export function step${i + 1}(v: number) { return v + ${i + 1}; }`);
    const src = fileLines.join('\n') + '\n';
    const reader = makeReader({ 'src/flow.ts': src });
    const dismissal = createDismissalRecord({
      filePath: 'src/flow.ts',
      line: 10,
      readFile: reader,
      now: fixedNow,
    });
    const diffText = [
      'diff --git a/src/flow.ts b/src/flow.ts',
      '--- /dev/null',
      '+++ b/src/flow.ts',
      '@@ -0,0 +1,320 @@',
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    const candidates: CandidateFindingInput[] = [10, 60, 110, 160].map((line, idx) =>
      makeBlocker({
        path: 'src/flow.ts',
        line,
        quote: fileLines[line - 1]!, 
        category: 'correctness',
        confidence: 10 - idx,
        rootCauseKey: `dism-${line}`,
        summary: `step${line} returns wrong transformed value on input`,
      }),
    );

    const res = verifyAndDeduplicateFindings(candidates, {
      readFile: reader,
      diffText,
      dismissals: [dismissal],
      now: fixedNow,
    });
    expect(res.suppressed).toHaveLength(1);
    expect(res.acceptedBlockers).toHaveLength(3);
    expect(res.nonBlocking).toHaveLength(0);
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

  test('large-diff overflow enforces TOTAL CRITICAL budget of 3 (nonForcedSlots = max(0, 3 - exempt)) and blocks over-broad exemptions', () => {
    const fileLines = Array.from({ length: 340 }, (_, i) => `export function step${i + 1}(arg: string) { return arg + '${i + 1}'; }`);
    const src = fileLines.join('\n') + '\n';
    const diffText = [
      'diff --git a/src/big-budget.ts b/src/big-budget.ts',
      '--- /dev/null',
      '+++ b/src/big-budget.ts',
      '@@ -0,0 +1,340 @@',
      ...fileLines.map((l) => '+' + l),
      '',
    ].join('\n');

    // (a) 2 genuine P0 exempt + 4 non-forced -> keeps exactly 2 + 1 = 3 CRITICALs (NOT 2 + 3 = 5)
    const twoExemptFourNonForced = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/big-budget.ts', line: 10, quote: fileLines[9]!, category: 'security',
          rootCauseKey: 'p0-sqli', summary: 'SQL injection via interpolated parameter in step10',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 40, quote: fileLines[39]!, category: 'secret_leak',
          rootCauseKey: 'p0-secret', summary: 'step40 leaks API key secret to plaintext stdout log',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 80, quote: fileLines[79]!, category: 'correctness', confidence: 10,
          rootCauseKey: 'nf-top', summary: 'step80 returns wrong currency total on multi-item cart',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 120, quote: fileLines[119]!, category: 'correctness', confidence: 9,
          rootCauseKey: 'nf-2', summary: 'step120 drops secondary sort field when page > 1',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 160, quote: fileLines[159]!, category: 'correctness', confidence: 8,
          rootCauseKey: 'nf-3', summary: 'step160 trims trailing slash in route label',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 200, quote: fileLines[199]!, category: 'edge_case', confidence: 8,
          rootCauseKey: 'nf-4', summary: 'step200 ignores duplicate query flag',
        }),
      ],
      { readFile: makeReader({ 'src/big-budget.ts': src }), diffText },
    );
    expect(twoExemptFourNonForced.dropped).toHaveLength(0);
    expect(twoExemptFourNonForced.acceptedBlockers).toHaveLength(3);
    expect(twoExemptFourNonForced.acceptedBlockers.map((f) => f.rootCauseKey)).toEqual([
      'p0-sqli',
      'p0-secret',
      'nf-top',
    ]);
    expect(twoExemptFourNonForced.nonBlocking).toHaveLength(3);
    expect(twoExemptFourNonForced.nonBlocking.every((f) => f.severity === 'MEDIUM' && f.blocking === false && f.downgradeReasons?.includes('large_diff_overflow_to_medium'))).toBe(true);

    // (b) Routine CLI/config/arg-validation items tagged trust_boundary_violation, minor response field drops
    // tagged data_loss/data_corruption, and loose 'crashes when...' / 'unhandled KeyError' findings do NOT self-exempt past cap
    const overTaggedRes = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/big-budget.ts', line: 10, quote: fileLines[9]!, category: 'trust_boundary_violation', confidence: 8,
          rootCauseKey: 'tbv-cli-1', summary: 'CLI accepts unrecognized --mode config flag and falls back to default',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 40, quote: fileLines[39]!, category: 'trust_boundary_violation', confidence: 8,
          rootCauseKey: 'tbv-cli-2', summary: 'Trust boundary violation: arg parser skips validation on custom display label',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 80, quote: fileLines[79]!, category: 'trust_boundary_violation', confidence: 8,
          rootCauseKey: 'tbv-cli-3', summary: 'Config fallback uses default timeout when env flag is empty',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 120, quote: fileLines[119]!, category: 'data_corruption', confidence: 8,
          rootCauseKey: 'dc-mem', summary: 'In-memory cache state corruption when toggle flips during hot reload',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 160, quote: fileLines[159]!, category: 'data_loss', confidence: 8,
          rootCauseKey: 'dl-resp', summary: 'Response payload omits optional metadata tag when alias is set',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 200, quote: fileLines[199]!, category: 'correctness', confidence: 8,
          rootCauseKey: 'loose-crash', summary: 'Endpoint raises unhandled KeyError when optional query param is empty',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 240, quote: fileLines[239]!, category: 'correctness', confidence: 10,
          rootCauseKey: 'real-core-bug', summary: 'step240 returns wrong invoice calculation on standard checkout',
        }),
      ],
      { readFile: makeReader({ 'src/big-budget.ts': src }), diffText },
    );
    expect(overTaggedRes.dropped).toHaveLength(0);
    expect(overTaggedRes.acceptedBlockers).toHaveLength(3);
    expect(overTaggedRes.nonBlocking).toHaveLength(4);
    // Higher-confidence correctness bug is NOT crowded out by unproven trust_boundary_violation tags
    expect(overTaggedRes.acceptedBlockers.some((f) => f.rootCauseKey === 'real-core-bug')).toBe(true);
    expect(overTaggedRes.nonBlocking.every((f) => f.severity === 'MEDIUM' && f.downgradeReasons?.includes('large_diff_overflow_to_medium'))).toBe(true);

    // (c) Genuine P0 security/auth-bypass/secret-leak/destructive-data-loss/OOM/deadlock findings NEVER overflow even when >3
    const fourGenuineP0 = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/big-budget.ts', line: 10, quote: fileLines[9]!, category: 'trust_boundary_violation',
          rootCauseKey: 'real-auth-bypass', summary: 'Cached response bypasses tenant authorization check allowing cross-tenant read',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 50, quote: fileLines[49]!, category: 'privacy',
          rootCauseKey: 'real-secret-leak', summary: 'Logger prints user password and auth token to stdout',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 90, quote: fileLines[89]!, category: 'data_loss',
          rootCauseKey: 'real-data-loss', summary: 'Retry path silently overwrites existing user files on disk without lock',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 130, quote: fileLines[129]!, category: 'concurrency',
          rootCauseKey: 'real-deadlock', summary: 'Nested mutex acquisition triggers deadlock across worker pool',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 170, quote: fileLines[169]!, category: 'correctness',
          rootCauseKey: 'overflowed-nf', summary: 'step170 formats date with wrong timezone suffix',
        }),
      ],
      { readFile: makeReader({ 'src/big-budget.ts': src }), diffText },
    );
    expect(fourGenuineP0.acceptedBlockers).toHaveLength(4);
    expect(fourGenuineP0.acceptedBlockers.map((f) => f.rootCauseKey)).toEqual([
      'real-auth-bypass',
      'real-data-loss',
      'real-secret-leak',
      'real-deadlock',
    ]);

    // Boundary check: 1 genuine P0 exempt + 4 non-forced -> keeps 1 + 2 = 3 CRITICALs, overflows 2 to MEDIUM
    const oneExemptFourNonForced = verifyAndDeduplicateFindings(
      [
        makeBlocker({
          path: 'src/big-budget.ts', line: 10, quote: fileLines[9]!, category: 'security',
          rootCauseKey: 'p0-rce', summary: 'Remote code execution via unescaped shell command in step10',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 50, quote: fileLines[49]!, category: 'correctness', confidence: 10,
          rootCauseKey: 'nf-a', summary: 'step50 returns wrong tax rate for regional invoice',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 90, quote: fileLines[89]!, category: 'correctness', confidence: 9,
          rootCauseKey: 'nf-b', summary: 'step90 drops trailing page token in cursor response',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 130, quote: fileLines[129]!, category: 'correctness', confidence: 8,
          rootCauseKey: 'nf-c', summary: 'step130 reverses sort order for mixed case keys',
        }),
        makeBlocker({
          path: 'src/big-budget.ts', line: 170, quote: fileLines[169]!, category: 'edge_case', confidence: 8,
          rootCauseKey: 'nf-d', summary: 'step170 omits optional footer on empty report',
        }),
      ],
      { readFile: makeReader({ 'src/big-budget.ts': src }), diffText },
    );
    expect(oneExemptFourNonForced.acceptedBlockers.map((f) => f.rootCauseKey)).toEqual(['p0-rce', 'nf-a', 'nf-b']);
    expect(oneExemptFourNonForced.nonBlocking).toHaveLength(2);
    expect(oneExemptFourNonForced.nonBlocking.every((f) => f.severity === 'MEDIUM' && f.downgradeReasons?.includes('large_diff_overflow_to_medium'))).toBe(true);
    expect(fourGenuineP0.nonBlocking).toHaveLength(1);
    expect(fourGenuineP0.nonBlocking[0]!.rootCauseKey).toBe('overflowed-nf');
    expect(fourGenuineP0.nonBlocking[0]!.severity).toBe('MEDIUM');
  });

  test('review/checklist.md and blocker-gate.md keep runtime output corruption and wrong results on normal inputs in CRITICAL', () => {
    const checklist = fs.readFileSync(path.join(ROOT, 'review', 'checklist.md'), 'utf8');
    const blockerGate = fs.readFileSync(path.join(ROOT, 'review', 'references', 'blocker-gate.md'), 'utf8');
    expect(checklist).toContain('concrete runtime output corruption');
    expect(checklist).toContain('wrong returned results');
    expect(checklist).toContain('never downgrade them to `MEDIUM`');
    expect(checklist).toContain('rare edge cases, defensive hardening, secondary maintainability');
    expect(blockerGate).toContain('concrete runtime output corruption');
    expect(blockerGate).toContain('wrong returned results');
    expect(blockerGate).toContain('total budget of 3');
  });
});
