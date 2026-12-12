import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { createDismissalRecord } from '../lib/review-dismissal-memory';
import { parseHunks } from '../lib/review-hunks';
import {
  evaluateBlockerGate,
  formatCanonicalFinding,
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
