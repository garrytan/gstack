import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  BoundedCapture,
  CONTROL_LINE,
  CONTROL_MESSAGE,
  STRYKER_PACKAGES,
  buildReportJson,
  buildStrykerCommand,
  classifyMutantSummary,
  classifyStrykerFailure,
  parseStrykerMutants,
  plantControl,
  rankChurn,
  renderMarkdown,
  runCommand,
  summarize,
  summarizeReport,
  type FileResult,
  type Mutant,
} from '../scripts/mutation-report';

const ROOT = path.resolve(import.meta.dir, '..');
const mutant = (status: string, line: number, replacement = 'false'): Mutant => ({ mutatorName: 'BooleanLiteral', replacement, status, location: { start: { line, column: 1 } } });

describe('mutation-report', () => {
  test('ranks existing non-test lib files by landings', () => {
    const log = ['lib/a.ts', 'lib/b.ts', '', 'lib/a.ts', 'lib/gone.ts', 'lib/gone.ts', 'lib/gone.ts', 'test/a.test.ts', 'lib/x.test.ts', 'lib/types.d.ts', 'bin/tool', 'lib/b.ts', 'lib/c.ts'].join('\n');
    expect(rankChurn(log, f => f !== 'lib/gone.ts', 2)).toEqual([{ file: 'lib/a.ts', commits: 2 }, { file: 'lib/b.ts', commits: 2 }]);
  });

  test('the positive control throws before the file body runs', () => {
    expect(plantControl('export const x = 1;\n')).toBe(CONTROL_LINE + 'export const x = 1;\n');
    expect(CONTROL_LINE).toBe(`throw new Error('${CONTROL_MESSAGE}');\n`);
  });

  test('scores killed and timed-out mutants against survivors and uncovered ones', () => {
    const s = summarize([mutant('Killed', 3), mutant('Timeout', 4), mutant('Survived', 9), mutant('Survived', 2), mutant('NoCoverage', 5), mutant('Ignored', 6)]);
    expect(s.counts).toEqual({ Killed: 1, Timeout: 1, Survived: 2, NoCoverage: 1, Ignored: 1 });
    expect(s.score).toBeCloseTo(2 / 5);
    expect(s.survivors.map(m => m.location.start.line)).toEqual([2, 9]);
    expect(summarize([mutant('Ignored', 1)]).score).toBeUndefined();
  });

  test('renders a table row per file and escapes mutant text', () => {
    const md = renderMarkdown([
      { file: 'lib/a.ts', commits: 7, tests: ['test/a.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'scored', ...summarize([mutant('Killed', 1), mutant('Survived', 2, 'a | `b`')]), minutes: 3 },
      { file: 'lib/b.ts', commits: 5, tests: ['test/b.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'control survived', detail: 'the selected tests did not fail on the planted throw' },
      { file: 'lib/c.ts', commits: 4, tests: Array.from({ length: 20 }, (_, i) => `test/c${i}.test.ts`), testsFound: 31, testSource: 'transitive', outcome: 'unfinished', detail: 'stopped at the 45-minute file budget', minutes: 46 },
    ], { sinceDays: 90, head: 'abcdef0123456789', packages: STRYKER_PACKAGES });
    expect(md).toContain('| `lib/a.ts` | 7 | 1 (direct) | scored | 1 | 1 | 0 | 0 | 50.0% | 3 |');
    expect(md).toContain('| `lib/b.ts` | 5 | 1 (direct) | control survived: the selected tests did not fail on the planted throw | - | - | - | - | - | - |');
    expect(md).toContain('| `lib/c.ts` | 4 | 20 of 31 (transitive) | unfinished: stopped at the 45-minute file budget | - | - | - | - | - | 46 |');
    expect(md).toContain('- line 2: BooleanLiteral → `a ? ?b?`');
  });

  test('pins Stryker and its runner to exact versions', () => {
    for (const p of STRYKER_PACKAGES) expect(p).toMatch(/^@[a-z-]+\/[a-z-]+@\d+\.\d+\.\d+$/);
  });

  test('refuses to run without --throwaway-checkout', () => {
    const r = spawnSync(process.execPath, ['--no-env-file', '--config=/dev/null', '--tsconfig-override=/dev/null', path.join(ROOT, 'scripts/mutation-report.ts'), '--stryker-dir', '/nonexistent', '--out-dir', '/nonexistent'], { encoding: 'utf-8', timeout: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--throwaway-checkout');
  });

  test('refuses a checkout with an edited tracked file and names it; untracked files are not edits', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-dirty-'));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    try {
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      fs.mkdirSync(path.join(repo, 'lib'));
      fs.writeFileSync(path.join(repo, 'lib/a.ts'), 'export const a = 1;\n');
      expect(git('init', '-q').status).toBe(0);
      expect(git('add', '.').status).toBe(0);
      expect(git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed').status).toBe(0);
      const run = () => spawnSync(process.execPath, [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', path.join(root, 'stryker'), '--out-dir', path.join(root, 'out'), '--since-days', '1', '--only', 'lib/none.ts'], { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      fs.writeFileSync(path.join(repo, 'build-output.html'), 'generated\n');
      const untracked = run();
      expect(untracked.status).toBe(1);
      expect(untracked.stderr).not.toContain('uncommitted changes');
      fs.writeFileSync(path.join(repo, 'lib/a.ts'), 'export const a = 2;\n');
      const edited = run();
      expect(edited.status).toBe(1);
      expect(edited.stderr).toContain('the checkout has uncommitted changes (lib/a.ts); use a clean disposable checkout');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('the workflow restores tracked files the free-suite setup rebuilt before the report checks for a clean tree', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/mutation-report.yml'), 'utf-8');
    const setup = wf.indexOf('bash scripts/ubicloud/setup-free-suite.sh');
    const restore = wf.indexOf('git checkout -- .');
    const report = wf.indexOf('scripts/mutation-report.ts \\');
    expect(setup).toBeGreaterThan(-1);
    expect(restore).toBeGreaterThan(setup);
    expect(report).toBeGreaterThan(restore);
  });

  test('the workflow is scheduled, read-only and never runs on pull requests', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/mutation-report.yml'), 'utf-8');
    expect(wf).toMatch(/^on:\n  schedule:\n/m);
    expect(wf).toContain('workflow_dispatch:');
    expect(wf).not.toMatch(/pull_request|push:/);
    expect(wf).toMatch(/^permissions:\n  contents: read\n/m);
    expect(wf).toMatch(/persist-credentials[:] false/);
    expect(wf).toContain('--throwaway-checkout');
    expect(wf).not.toContain('secrets.');
    const releaseCut = fs.readFileSync(path.join(ROOT, 'crew/scripts/release-cut.ts'), 'utf-8');
    expect(releaseCut).toContain("'.github/workflows/mutation-report.yml'");
  });

  test('classifies initial timeouts, initial assertion failures, instrumentation failures, runtime timeouts, and generic errors cleanly', () => {
    const initialTimeoutLog = [
      '\x1b[32m06:10:44 (136072) INFO Instrumenter\x1b[39m Instrumented 1 source file(s) with 1699 mutant(s)',
      '\x1b[33m06:12:17 (136096) WARN BunTestRunner\x1b[39m Dry run timed out: bun.timeout is 60000ms, and the dry-run child was killed at its 90000ms limit (bun.timeout plus the drain-handshake allowance) — raise bun.timeout above your full suite\'s run time',
      '\x1b[91m06:12:17 (136072) ERROR DryRunExecutor\x1b[39m Initial test run timed out!',
      'Error: Something went wrong in the initial test run',
      '    at DryRunExecutor.validateResultCompleted (file:///tmp/stryker/3-dry-run-executor.js:76:15)',
      'Node.js v22.23.5',
    ].join('\n');
    const timeoutRes = classifyStrykerFailure(initialTimeoutLog, { status: 1, budgetMin: 55 });
    expect(timeoutRes.outcome).toBe('failed');
    expect(timeoutRes.failureKind).toBe('initial_timeout');
    expect(timeoutRes.detail).toContain('initial test run timed out');
    expect(timeoutRes.detail).toContain('bun.timeout 60000ms, killed at 90000ms');
    expect(timeoutRes.detail).not.toContain('Node.js v22.23.5');

    const initialAssertionLog = [
      '\x1b[32m06:14:17 (254317) INFO Instrumenter\x1b[39m Instrumented 1 source file(s) with 9147 mutant(s)',
      '\x1b[91m06:15:03 (254317) ERROR DryRunExecutor\x1b[39m One or more tests failed in the initial test run:',
      '\ttest/review-finish-fingerprint.test.ts > mutants: each part of the check is load-bearing > without the changed-verdict check the Stop hook\'s reading accepts a late edit',
      'error: the mutated text must appear exactly once in lib/skill-contract.ts',
      'Expected: 2',
      'Received: 1',
      '      at mutant (/home/runner/work/gstack/gstack/test/review-finish-fingerprint.test.ts:451:99)',
      '\x1b[91m06:15:03 (254317) ERROR Stryker\x1b[39m There were failed tests in the initial test run.',
      'ConfigError: There were failed tests in the initial test run.',
      'Node.js v22.23.5',
    ].join('\n');
    const assertRes = classifyStrykerFailure(initialAssertionLog, { status: 1, budgetMin: 55 });
    expect(assertRes.outcome).toBe('failed');
    expect(assertRes.failureKind).toBe('initial_assertion_failure');
    expect(assertRes.detail).toContain('test/review-finish-fingerprint.test.ts:451');
    expect(assertRes.detail).toContain('without the changed-verdict check');
    expect(assertRes.detail).not.toContain('Node.js v22.23.5');

    const instrLog = [
      '\x1b[91m06:10:02 (999) ERROR MutantInstrumenterExecutor\x1b[39m ParseError: Parse error in lib/sample.ts (14:2) Unexpected token',
      '    at parse (file:///tmp/stryker/js-parser.js:12:5)',
      'Node.js v22.23.5',
    ].join('\n');
    const instrRes = classifyStrykerFailure(instrLog, { status: 1, budgetMin: 55 });
    expect(instrRes.outcome).toBe('failed');
    expect(instrRes.failureKind).toBe('instrumentation_failure');
    expect(instrRes.detail).toContain('ParseError: Parse error in lib/sample.ts');
    expect(instrRes.detail).not.toContain('Node.js v22.23.5');

    const runtime124 = classifyStrykerFailure('', { status: 124, budgetMin: 55 });
    expect(runtime124).toEqual({
      outcome: 'unfinished',
      failureKind: 'runtime_timeout',
      detail: 'runtime timeout: stopped at the 55-minute file budget',
    });
    const runtimeErr = classifyStrykerFailure('', { status: null, error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), budgetMin: 40 });
    expect(runtimeErr.outcome).toBe('unfinished');
    expect(runtimeErr.failureKind).toBe('runtime_timeout');

    const genericLog = [
      'Error: Failed to load bun test runner plugin',
      '    at loadPlugin (file:///tmp/stryker/plugin.js:9:11)',
      'Node.js v22.23.5',
    ].join('\n');
    const genericRes = classifyStrykerFailure(genericLog, { status: 1, budgetMin: 55 });
    expect(genericRes.outcome).toBe('failed');
    expect(genericRes.failureKind).toBe('stryker_error');
    expect(genericRes.detail).toBe('stryker exit 1: Error: Failed to load bun test runner plugin');

    const nonErrorInstr = classifyStrykerFailure('06:10:02 (1) INFO MutantInstrumenterExecutor ok\nError: runner crashed\nNode.js v22.23.5', { status: 1, budgetMin: 55 });
    expect(nonErrorInstr.failureKind).toBe('stryker_error');
    expect(nonErrorInstr.detail).toBe('stryker exit 1: Error: runner crashed');

    const missingReport = classifyStrykerFailure('06:10:05 (1) INFO Stryker Done in 2s', { status: 0, budgetMin: 55 });
    expect(missingReport.failureKind).toBe('stryker_error');
    expect(missingReport.detail).toContain('missing report file');

    const signalKill = classifyStrykerFailure('', { status: null, signal: 'SIGKILL', timedOut: false, budgetMin: 55 });
    expect(signalKill.outcome).toBe('failed');
    expect(signalKill.failureKind).toBe('stryker_error');
    expect(signalKill.detail).toBe('stryker killed by SIGKILL');

    const earlyOom137 = classifyStrykerFailure('', { status: 137, timedOut: false, elapsedMs: 2_000, budgetMin: 5, budgetMs: 300_000 });
    expect(earlyOom137.outcome).toBe('failed');
    expect(earlyOom137.failureKind).toBe('stryker_error');
    expect(earlyOom137.detail).toContain('SIGKILL before the 5-minute file budget');

    const budget137 = classifyStrykerFailure('', { status: 137, timedOut: false, elapsedMs: 300_000, budgetMin: 5, budgetMs: 300_000 });
    expect(budget137.outcome).toBe('unfinished');
    expect(budget137.failureKind).toBe('runtime_timeout');

    const slicedLocLog = [
      '06:14:00 (1) INFO BunTestRunner earlier passing test logged stack:',
      '      at noisyHelper (/repo/test/earlier-passing.test.ts:9:1)',
      '06:14:10 (1) ERROR DryRunExecutor One or more tests failed in the initial test run:',
      '\ttest/actual-failing.test.ts > fails under instrumentation',
      '      at /repo/test/actual-failing.test.ts:42:7',
      'Node.js v22.23.5',
    ].join('\n');
    const slicedLocRes = classifyStrykerFailure(slicedLocLog, { status: 1, budgetMin: 55 });
    expect(slicedLocRes.failureKind).toBe('initial_assertion_failure');
    expect(slicedLocRes.detail).toContain('test/actual-failing.test.ts:42');
    expect(slicedLocRes.detail).not.toContain('earlier-passing.test.ts');

    const repoParseErrLog = '06:14:10 (1) INFO DryRunExecutor running\nJsoncParseError: unexpected trailing comma\nNode.js v22.23.5';
    const repoParseErrRes = classifyStrykerFailure(repoParseErrLog, { status: 1, budgetMin: 55 });
    expect(repoParseErrRes.failureKind).toBe('stryker_error');
    expect(repoParseErrRes.detail).toContain('JsoncParseError');

    const postInstrSyntaxLog = '06:14:10 (1) INFO Instrumenter Instrumented 1 source file(s) with 10 mutant(s)\nSyntaxError: Unexpected end of JSON input\nNode.js v22.23.5';
    expect(classifyStrykerFailure(postInstrSyntaxLog, { status: 1, budgetMin: 55 }).failureKind).toBe('stryker_error');

    const killAfterSigkill = classifyStrykerFailure('', { status: null, signal: 'SIGKILL', timedOut: false, elapsedMs: 360_000, budgetMin: 5, budgetMs: 300_000 });
    expect(killAfterSigkill.outcome).toBe('unfinished');
    expect(killAfterSigkill.failureKind).toBe('runtime_timeout');

    const earlySigkill = classifyStrykerFailure('', { status: null, signal: 'SIGKILL', timedOut: false, elapsedMs: 2_000, budgetMin: 5, budgetMs: 300_000 });
    expect(earlySigkill.outcome).toBe('failed');
    expect(earlySigkill.failureKind).toBe('stryker_error');
    expect(earlySigkill.detail).toBe('stryker killed by SIGKILL');
  });

  test('BoundedCapture streams needle detection across chunk boundaries and bounds retained output', () => {
    const cap = new BoundedCapture(16, CONTROL_MESSAGE);
    const half = Math.floor(CONTROL_MESSAGE.length / 2);
    cap.push('prefix-' + CONTROL_MESSAGE.slice(0, half));
    cap.push(CONTROL_MESSAGE.slice(half) + '-middle');
    for (let i = 0; i < 64; i++) cap.push('0123456789abcdef');
    expect(cap.matched).toBe(true);
    expect(cap.toString()).toBe('0123456789abcdef');
    expect(cap.toString().length).toBe(16);
  });

  test('parseStrykerMutants rejects malformed reports and classifyMutantSummary separates Ignored-only from RuntimeError/CompileError/Pending runs', () => {
    expect(() => parseStrykerMutants('{"files":{"lib/a.ts":{}}}')).toThrow(/mutants array/);
    expect(() => parseStrykerMutants('{"files":{"lib/a.ts":{"mutants":[{"status":"Killed"}]}}}')).toThrow(/malformed mutant/);
    expect(() => parseStrykerMutants('{"files":{"lib/a.ts":{"mutants":[{"mutatorName":"BooleanLiteral","replacement":123,"status":"Survived","location":{"start":{"line":1,"column":1}}}]}}}')).toThrow(/malformed mutant/);
    expect(() => parseStrykerMutants('{"files":[]}')).toThrow(/files map/);

    expect(classifyMutantSummary([])).toMatchObject({ outcome: 'no mutants' });
    expect(classifyMutantSummary([mutant('Ignored', 1), mutant('Ignored', 2)])).toEqual({
      outcome: 'no mutants',
      counts: { Ignored: 2 },
      detail: 'Stryker found no scoreable mutants (2 Ignored)',
    });
    expect(classifyMutantSummary([mutant('CompileError', 1), mutant('CompileError', 2)])).toEqual({
      outcome: 'failed',
      failureKind: 'instrumentation_failure',
      counts: { CompileError: 2 },
      detail: 'all mutants unscored (2 CompileError)',
    });
    expect(classifyMutantSummary([mutant('RuntimeError', 1), mutant('Ignored', 2)])).toEqual({
      outcome: 'failed',
      failureKind: 'stryker_error',
      counts: { RuntimeError: 1, Ignored: 1 },
      detail: 'all mutants unscored (1 Ignored, 1 RuntimeError)',
    });
    expect(classifyMutantSummary([mutant('Pending', 1)])).toEqual({
      outcome: 'failed',
      failureKind: 'stryker_error',
      counts: { Pending: 1 },
      detail: 'all mutants unscored (1 Pending)',
    });
  });

  test('replays reduced six-row scheduled fixtures as no usable measurement and recovers all 7 initial timeouts plus the skill-contract assertion failure', () => {
    const dryRunTimeoutLog = [
      'WARN BunTestRunner Dry run timed out: bun.timeout is 60000ms, and the dry-run child was killed at its 90000ms limit',
      'ERROR DryRunExecutor Initial test run timed out!',
      'Node.js v22.23.5',
    ].join('\n');
    const skillContractAssertionLog = [
      'ERROR DryRunExecutor One or more tests failed in the initial test run:',
      '\ttest/review-finish-fingerprint.test.ts > mutants: each part of the check is load-bearing > without the changed-verdict check the Stop hook\'s reading accepts a late edit',
      'error: the mutated text must appear exactly once in lib/skill-contract.ts',
      '      at mutant (/home/runner/work/gstack/gstack/test/review-finish-fingerprint.test.ts:451:99)',
      'ERROR Stryker There were failed tests in the initial test run.',
      'Node.js v22.23.5',
    ].join('\n');
    const row = (file: string, commits: number, testsCount: number, testsFound: number, extra: Partial<FileResult>): FileResult => ({
      file,
      commits,
      tests: Array.from({ length: testsCount }, (_, i) => `test/t${i}.test.ts`),
      testsFound,
      testSource: 'direct',
      outcome: 'failed',
      ...extra,
    });

    const dec5: FileResult[] = [
      row('lib/ship-release.ts', 39, 1, 1, { outcome: 'control survived', detail: 'the selected tests did not fail on the planted throw' }),
      row('lib/ship-receipt.ts', 33, 20, 50, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 4 }),
      row('lib/result-codes-release.ts', 30, 3, 3, { outcome: 'no mutants', detail: 'Stryker found nothing to mutate (a data-only file)', minutes: 1 }),
      row('lib/ship-receipt-depth.ts', 26, 18, 18, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 5 }),
      row('lib/headless-artifacts.ts', 23, 20, 127, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 3 }),
      row('lib/review-exclude.ts', 23, 10, 10, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 4 }),
    ];

    const dec12: FileResult[] = [
      row('lib/ship-receipt.ts', 27, 20, 56, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 4 }),
      row('lib/ship-release.ts', 24, 1, 1, { outcome: 'control survived', detail: 'the selected tests did not fail on the planted throw' }),
      row('lib/result-codes-release.ts', 23, 4, 4, { outcome: 'no mutants', detail: 'Stryker found nothing to mutate (a data-only file)', minutes: 1 }),
      row('lib/skill-contract.ts', 20, 12, 12, { ...classifyStrykerFailure(skillContractAssertionLog, { status: 1, budgetMin: 55 }), minutes: 1 }),
      row('lib/headless-artifacts.ts', 19, 20, 134, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 3 }),
      row('lib/review-exclude.ts', 19, 12, 12, { ...classifyStrykerFailure(dryRunTimeoutLog, { status: 1, budgetMin: 55 }), minutes: 4 }),
    ];

    const s5 = summarizeReport(dec5);
    expect(s5).toEqual({
      usable: false,
      status: 'no usable measurement',
      totalFiles: 6,
      scoredFiles: 0,
      outcomeCounts: { 'control survived': 1, failed: 4, 'no mutants': 1 },
      failureKindCounts: { initial_timeout: 4 },
    });

    const s12 = summarizeReport(dec12);
    expect(s12).toEqual({
      usable: false,
      status: 'no usable measurement',
      totalFiles: 6,
      scoredFiles: 0,
      outcomeCounts: { 'control survived': 1, failed: 4, 'no mutants': 1 },
      failureKindCounts: { initial_timeout: 3, initial_assertion_failure: 1 },
    });
    expect((s5.failureKindCounts.initial_timeout ?? 0) + (s12.failureKindCounts.initial_timeout ?? 0)).toBe(7);
    expect(s12.failureKindCounts.initial_assertion_failure).toBe(1);

    const md5 = renderMarkdown(dec5, { sinceDays: 30, head: '41750a2f55bce263', packages: STRYKER_PACKAGES });
    const md12 = renderMarkdown(dec12, { sinceDays: 30, head: '4f3a6f170dd4cee6', packages: STRYKER_PACKAGES });
    for (const md of [md5, md12]) {
      expect(md).toContain('Status: **no usable measurement** — 0 of 6 files scored (not a 0% mutation score;');
      expect(md).toContain('a timeout is not proof that a named assertion noticed a missing save');
      expect(md).not.toContain('Node.js v22.23.5');
    }
    expect(md12).toContain('test/review-finish-fingerprint.test.ts:451');

    const json12 = buildReportJson(dec12, { sinceDays: 30, head: '4f3a6f170dd4cee6', packages: STRYKER_PACKAGES });
    expect(Object.keys(json12)).toEqual(['head', 'sinceDays', 'packages', 'measurement', 'results']);
    expect(json12.measurement.status).toBe('no usable measurement');
    expect(json12.results).toHaveLength(6);
  });

  test('preserves scored results in mixed reports, separates failure kinds from survivors, and distinguishes measured 0.0% from no usable measurement', () => {
    const scoredRow: FileResult = {
      file: 'lib/scored.ts',
      commits: 12,
      tests: ['test/scored.test.ts'],
      testsFound: 1,
      testSource: 'direct',
      outcome: 'scored',
      ...summarize([mutant('Killed', 10), mutant('Killed', 14), mutant('Timeout', 18), mutant('Survived', 22, 'return null')]),
      minutes: 2,
    };
    const mixed: FileResult[] = [
      scoredRow,
      { file: 'lib/parse-err.ts', commits: 9, tests: ['test/p.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'failed', failureKind: 'instrumentation_failure', detail: 'instrumentation failed: ParseError in lib/parse-err.ts', minutes: 1 },
      { file: 'lib/init-timeout.ts', commits: 8, tests: ['test/t.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'failed', failureKind: 'initial_timeout', detail: 'initial test run timed out (bun.timeout 60000ms, killed at 90000ms)', minutes: 2 },
      { file: 'lib/init-fail.ts', commits: 7, tests: ['test/f.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'failed', failureKind: 'initial_assertion_failure', detail: 'initial test run failed (test/f.test.ts:12): fails under instrumentation', minutes: 1 },
      { file: 'lib/budget.ts', commits: 6, tests: ['test/b.test.ts'], testsFound: 1, testSource: 'direct', outcome: 'unfinished', failureKind: 'runtime_timeout', detail: 'runtime timeout: stopped at the 55-minute file budget', minutes: 55 },
    ];
    const summary = summarizeReport(mixed);
    expect(summary).toEqual({
      usable: true,
      status: 'measured',
      totalFiles: 5,
      scoredFiles: 1,
      outcomeCounts: { scored: 1, failed: 3, unfinished: 1 },
      failureKindCounts: { instrumentation_failure: 1, initial_timeout: 1, initial_assertion_failure: 1, runtime_timeout: 1 },
    });
    expect(scoredRow.score).toBeCloseTo(3 / 4);
    expect(scoredRow.survivors).toHaveLength(1);
    for (const r of mixed.slice(1)) expect(r.survivors).toBeUndefined();

    const md = renderMarkdown(mixed, { sinceDays: 30, head: 'abcdef0123456789', packages: STRYKER_PACKAGES });
    expect(md).toContain('Status: **measured** — 1 of 5 files scored');
    expect(md).not.toContain('no usable measurement');
    expect(md).toContain('| `lib/scored.ts` | 12 | 1 (direct) | scored | 2 | 1 | 0 | 1 | 75.0% | 2 |');
    expect(md).toContain('### Survivors in `lib/scored.ts` (1)');
    expect(md).toContain('a timeout is not proof that a named assertion noticed a missing save');

    const zeroScore: FileResult[] = [{
      file: 'lib/all-survived.ts',
      commits: 4,
      tests: ['test/all-survived.test.ts'],
      testsFound: 1,
      testSource: 'direct',
      outcome: 'scored',
      ...summarize([mutant('Survived', 3), mutant('NoCoverage', 8)]),
      minutes: 1,
    }];
    const zeroSummary = summarizeReport(zeroScore);
    expect(zeroSummary.usable).toBe(true);
    expect(zeroSummary.status).toBe('measured');
    expect(zeroScore[0]!.score).toBe(0);
    const zeroMd = renderMarkdown(zeroScore, { sinceDays: 30, head: 'abcdef0123456789', packages: STRYKER_PACKAGES });
    expect(zeroMd).toContain('Status: **measured** — 1 of 1 files scored');
    expect(zeroMd).toContain('| 0.0% |');
    expect(zeroMd).not.toContain('no usable measurement');

    const ignoredOnly: FileResult[] = [{
      file: 'lib/ignored-only.ts',
      commits: 2,
      tests: ['test/ignored-only.test.ts'],
      testsFound: 1,
      testSource: 'direct',
      outcome: 'scored',
      ...summarize([mutant('Ignored', 1)]),
      minutes: 1,
    }];
    expect(summarizeReport(ignoredOnly)).toMatchObject({ usable: false, status: 'no usable measurement', scoredFiles: 0 });
  });

  test('resolves timeout, gtimeout on macOS, or direct node fallback when neither is installed', () => {
    expect(buildStrykerCommand('/s/stryker.js', '/o/cfg.json', 300, c => (c === 'timeout' ? '/usr/bin/timeout' : null))).toEqual({
      cmd: '/usr/bin/timeout',
      args: ['--kill-after=60', '300', 'node', '/s/stryker.js', 'run', '/o/cfg.json'],
      timeoutMs: 420_000,
    });
    expect(buildStrykerCommand('/s/stryker.js', '/o/cfg.json', 300, c => (c === 'gtimeout' ? '/opt/homebrew/bin/gtimeout' : null))).toEqual({
      cmd: '/opt/homebrew/bin/gtimeout',
      args: ['--kill-after=60', '300', 'node', '/s/stryker.js', 'run', '/o/cfg.json'],
      timeoutMs: 420_000,
    });
    expect(buildStrykerCommand('/s/stryker.js', '/o/cfg.json', 300, () => null)).toEqual({
      cmd: 'node',
      args: ['/s/stryker.js', 'run', '/o/cfg.json'],
      timeoutMs: 300_000,
    });
  });

  test.skipIf(process.platform === 'win32')('restores the original source tree after scored, failed, timeout, ignored-only, and interrupted runs and keeps bunfig preload active', async () => {
    const ORIGINAL_SOURCE = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
    const setupFixture = (mode: 'scored' | 'ignored_only' | 'initial_assertion_failure' | 'runtime_timeout' | 'interrupt') => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `mutation-restore-${mode}-`));
      const repo = path.join(root, 'repo');
      const strykerDir = path.join(root, 'stryker');
      const outDir = path.join(root, 'out');
      const readyFile = path.join(root, 'ready');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
      fs.mkdirSync(path.join(strykerDir, 'node_modules/@stryker-mutator/core/bin'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'bunfig.toml'), '[test]\npreload = ["./preload.ts"]\n');
      fs.writeFileSync(path.join(repo, 'preload.ts'), "process.env.MUTATION_REPORT_TEST_PRELOAD = 'active';\n");
      fs.writeFileSync(path.join(repo, 'lib/sample.ts'), ORIGINAL_SOURCE);
      fs.writeFileSync(
        path.join(repo, 'test/sample.test.ts'),
        "import { expect, test } from 'bun:test';\nimport { add } from '../lib/sample';\ntest('adds with bunfig preload active', () => { expect(process.env.MUTATION_REPORT_TEST_PRELOAD).toBe('active'); expect(add(1, 2)).toBe(3); });\n",
      );
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q').status).toBe(0);
      expect(git('add', '.').status).toBe(0);
      expect(git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed').status).toBe(0);

      const fakeStryker = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));",
        "const target = cfg.mutate[0];",
        "fs.writeFileSync(target, '// MUTATED_IN_PLACE\\n' + fs.readFileSync(target, 'utf8'));",
        "fs.mkdirSync(path.join(cfg.tempDirName, 'backup'), { recursive: true });",
        "fs.writeFileSync(path.join(cfg.tempDirName, 'backup', 'marker'), 'dirty');",
        'const mode = ' + JSON.stringify(mode) + ';',
        'const readyFile = ' + JSON.stringify(readyFile) + ';',
        "if (mode === 'scored') {",
        "  fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { [target]: { mutants: [",
        "    { mutatorName: 'ArithmeticOperator', replacement: '-', status: 'Killed', location: { start: { line: 2, column: 11 } } },",
        "    { mutatorName: 'BlockStatement', replacement: '{}', status: 'Survived', location: { start: { line: 1, column: 50 } } }",
        "  ] } } }));",
        "  process.exit(0);",
        "} else if (mode === 'ignored_only') {",
        "  fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { [target]: { mutants: [",
        "    { mutatorName: 'BlockStatement', replacement: '{}', status: 'Ignored', location: { start: { line: 1, column: 50 } } }",
        "  ] } } }));",
        "  process.exit(0);",
        "} else if (mode === 'initial_assertion_failure') {",
        "  console.error('ERROR DryRunExecutor One or more tests failed in the initial test run:\\n\\ttest/sample.test.ts > adds\\n      at fn (/tmp/repo/test/sample.test.ts:3:1)\\nERROR Stryker There were failed tests in the initial test run.\\nNode.js v22.23.5');",
        "  process.exit(1);",
        "} else if (mode === 'runtime_timeout') {",
        "  process.exit(124);",
        "} else if (mode === 'interrupt') {",
        "  fs.writeFileSync(readyFile, 'mutated');",
        "  setInterval(() => {}, 1000);",
        "}",
      ].join('\n');
      fs.writeFileSync(path.join(strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'), fakeStryker);
      return { root, repo, strykerDir, outDir, readyFile, git };
    };

    const assertRestored = (repo: string, git: (...args: string[]) => ReturnType<typeof spawnSync>) => {
      expect(fs.readFileSync(path.join(repo, 'lib/sample.ts'), 'utf-8')).toBe(ORIGINAL_SOURCE);
      expect(fs.existsSync(path.join(repo, '.stryker-tmp'))).toBe(false);
      expect(String(git('status', '--porcelain', '--untracked-files=no').stdout).trim()).toBe('');
    };

    for (const mode of ['scored', 'ignored_only', 'initial_assertion_failure', 'runtime_timeout'] as const) {
      const f = setupFixture(mode);
      try {
        const r = spawnSync(
          process.execPath,
          [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', f.strykerDir, '--out-dir', f.outDir, '--since-days', '1', '--only', 'lib/sample.ts', '--file-budget-min', '2'],
          { cwd: f.repo, encoding: 'utf-8', timeout: 30_000 },
        );
        expect(r.status).toBe(0);
        assertRestored(f.repo, f.git);
        const report = JSON.parse(fs.readFileSync(path.join(f.outDir, 'mutation-report.json'), 'utf-8'));
        if (mode === 'scored') {
          expect(report.measurement.status).toBe('measured');
          expect(report.results[0].outcome).toBe('scored');
          expect(report.results[0].score).toBe(0.5);
        } else if (mode === 'ignored_only') {
          expect(report.measurement.status).toBe('no usable measurement');
          expect(report.results[0].outcome).toBe('no mutants');
          const md = fs.readFileSync(path.join(f.outDir, 'mutation-report.md'), 'utf-8');
          expect(md).not.toContain('1 scored');
        } else if (mode === 'initial_assertion_failure') {
          expect(report.measurement.status).toBe('no usable measurement');
          expect(report.results[0].outcome).toBe('failed');
          expect(report.results[0].failureKind).toBe('initial_assertion_failure');
          expect(report.results[0].detail).toContain('test/sample.test.ts:3');
        } else {
          expect(report.measurement.status).toBe('no usable measurement');
          expect(report.results[0].outcome).toBe('unfinished');
          expect(report.results[0].failureKind).toBe('runtime_timeout');
        }
      } finally {
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }

    const intr = setupFixture('interrupt');
    let child: ReturnType<typeof spawn> | undefined;
    let exited = false;
    let exitResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    try {
      child = spawn(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', intr.strykerDir, '--out-dir', intr.outDir, '--since-days', '1', '--only', 'lib/sample.ts', '--file-budget-min', '2'],
        { cwd: intr.repo, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        child!.on('close', (code, signal) => {
          exited = true;
          exitResult = { code, signal };
          resolve(exitResult);
        });
      });
      const waitReady = Date.now() + 15_000;
      while (!fs.existsSync(intr.readyFile)) {
        if (exited) throw new Error(`mutation-report exited early before fake stryker mutated fixture: ${JSON.stringify(exitResult)}`);
        if (Date.now() > waitReady) throw new Error('timed out waiting for fake stryker to mutate fixture');
        await new Promise(r => setTimeout(r, 50));
      }
      expect(fs.readFileSync(path.join(intr.repo, 'lib/sample.ts'), 'utf-8')).toContain('// MUTATED_IN_PLACE');
      expect(fs.existsSync(path.join(intr.repo, '.stryker-tmp'))).toBe(true);
      child.kill('SIGTERM');
      const done = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          const guard = setTimeout(() => { child?.kill('SIGKILL'); reject(new Error('mutation-report did not exit after SIGTERM')); }, 10_000);
          exitPromise.finally(() => clearTimeout(guard));
        }),
      ]);
      expect(done.code).toBe(143);
      assertRestored(intr.repo, intr.git);
    } finally {
      if (child && !exited) {
        try { child.kill('SIGKILL'); } catch {}
      }
      fs.rmSync(intr.root, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(process.platform === 'win32')('terminates in bounded time with a detached grandchild holding stdio and kills same-PGID workers before tree restoration', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-pgid-'));
    const gcPidFile = path.join(root, 'grandchild.pid');
    const lateWriteFile = path.join(root, 'late-write.txt');
    const killPidFile = (file: string) => {
      if (!fs.existsSync(file)) return;
      const pid = Number(fs.readFileSync(file, 'utf-8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    };
    try {
      const t0 = Date.now();
      const detachedRes = await runCommand(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process'); const fs = require('node:fs');
           const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: 'inherit' });
           fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
           gc.unref();
           console.log('parent-done');`,
        ],
        10_000,
        { exitDrainMs: 150 },
      );
      const elapsed = Date.now() - t0;
      expect(detachedRes.status).toBe(0);
      expect(detachedRes.stdout).toContain('parent-done');
      expect(elapsed).toBeLessThan(3_000);
      killPidFile(gcPidFile);

      const workerScript = path.join(root, 'trap-worker.js');
      fs.writeFileSync(
        workerScript,
        [
          "const fs = require('node:fs');",
          'const [targetPath, readyPath] = process.argv.slice(2);',
          "process.on('SIGTERM', () => {",
          "  setTimeout(() => fs.writeFileSync(targetPath, '// LATE_WORKER_CORRUPTION\\n'), 150);",
          '});',
          "fs.writeFileSync(readyPath, 'armed');",
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      );
      const workerReady1 = path.join(root, 'worker1.ready');
      const workerRes = await runCommand(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process');
           spawn(process.execPath, [${JSON.stringify(workerScript)}, ${JSON.stringify(lateWriteFile)}, ${JSON.stringify(workerReady1)}], { detached: false, stdio: 'ignore' });
           setInterval(() => {}, 1000);`,
        ],
        1_200,
        { killGraceMs: 250 },
      );
      expect(workerRes.timedOut).toBe(true);
      expect((workerRes.error as NodeJS.ErrnoException | undefined)?.code).toBe('ETIMEDOUT');
      expect(fs.existsSync(workerReady1)).toBe(true);
      // gstack-timing-ok: bounded wait proving killed same-PGID worker cannot perform its scheduled 150ms post-exit write
      await new Promise(r => setTimeout(r, 350));
      expect(fs.existsSync(lateWriteFile)).toBe(false);

      // Normal exit (status 0) and GNU timeout exit 124 must ALSO reap surviving same-PGID workers before resolving.
      const normalLateFile = path.join(root, 'normal-late-write.txt');
      const normalWorkerReady = path.join(root, 'normal-worker.ready');
      const normalWorkerScript = path.join(root, 'normal-worker.js');
      fs.writeFileSync(
        normalWorkerScript,
        [
          "const fs = require('node:fs');",
          'const [targetPath, readyPath] = process.argv.slice(2);',
          "fs.writeFileSync(readyPath, 'armed');",
          "setTimeout(() => fs.writeFileSync(targetPath, '// NORMAL_EXIT_CORRUPTION\\n'), 200);",
        ].join('\n'),
      );
      const normalRes = await runCommand(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process'); const fs = require('node:fs');
           spawn(process.execPath, [${JSON.stringify(normalWorkerScript)}, ${JSON.stringify(normalLateFile)}, ${JSON.stringify(normalWorkerReady)}], { detached: false, stdio: 'ignore' });
           const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(normalWorkerReady)})) { clearInterval(wait); process.exit(0); } }, 15);`,
        ],
        10_000,
      );
      expect(normalRes.status).toBe(0);
      expect(fs.existsSync(normalWorkerReady)).toBe(true);
      // gstack-timing-ok: bounded wait proving same-PGID worker reaped on status-0 exit cannot perform its 200ms late write
      await new Promise(r => setTimeout(r, 350));
      expect(fs.existsSync(normalLateFile)).toBe(false);

      const timeoutBin = Bun.which('timeout') ?? Bun.which('gtimeout');
      if (timeoutBin) {
        const gnuLateFile = path.join(root, 'gnu-late-write.txt');
        const gnuWorkerReady = path.join(root, 'gnu-worker.ready');
        const gnuRes = await runCommand(
          timeoutBin,
          [
            '--kill-after=2',
            '1',
            process.execPath,
            '-e',
            `const { spawn } = require('node:child_process');
             spawn(process.execPath, [${JSON.stringify(workerScript)}, ${JSON.stringify(gnuLateFile)}, ${JSON.stringify(gnuWorkerReady)}], { detached: false, stdio: 'ignore' });
             setInterval(() => {}, 1000);`,
          ],
          10_000,
        );
        expect(gnuRes.status).toBe(124);
        // gstack-timing-ok: bounded wait proving same-PGID worker reaped on GNU timeout exit 124 cannot perform its 150ms late write
        await new Promise(r => setTimeout(r, 350));
        expect(fs.existsSync(gnuLateFile)).toBe(false);
      }

      const ORIGINAL_SOURCE = 'export function mul(a: number, b: number): number {\n  return a * b;\n}\n';
      const repo = path.join(root, 'repo');
      const strykerDir = path.join(root, 'stryker');
      const outDir = path.join(root, 'out');
      const readyFile = path.join(root, 'ready');
      const intrGcPidFile = path.join(root, 'intr-gc.pid');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
      fs.mkdirSync(path.join(strykerDir, 'node_modules/@stryker-mutator/core/bin'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'lib/sample.ts'), ORIGINAL_SOURCE);
      fs.writeFileSync(
        path.join(repo, 'test/sample.test.ts'),
        "import { expect, test } from 'bun:test';\nimport { mul } from '../lib/sample';\ntest('multiplies', () => { expect(mul(2, 3)).toBe(6); });\n",
      );
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q').status).toBe(0);
      expect(git('add', '.').status).toBe(0);
      expect(git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed').status).toBe(0);
      const fakeStryker = [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const { spawn } = require('node:child_process');",
        "const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));",
        "const target = cfg.mutate[0];",
        "fs.writeFileSync(target, '// MUTATED_IN_PLACE\\n' + fs.readFileSync(target, 'utf8'));",
        "fs.mkdirSync(path.join(cfg.tempDirName, 'backup'), { recursive: true });",
        "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: 'inherit' });",
        'fs.writeFileSync(' + JSON.stringify(intrGcPidFile) + ', String(gc.pid));',
        'gc.unref();',
        'spawn(process.execPath, [' + JSON.stringify(workerScript) + ', target, ' + JSON.stringify(readyFile) + "], { detached: false, stdio: 'ignore' });",
        'setInterval(() => {}, 1000);',
      ].join('\n');
      fs.writeFileSync(path.join(strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'), fakeStryker);

      let proc: ReturnType<typeof spawn> | undefined;
      let exited = false;
      try {
      const spawned = spawn(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', strykerDir, '--out-dir', outDir, '--since-days', '1', '--only', 'lib/sample.ts', '--file-budget-min', '2'],
        { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      proc = spawned;
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        spawned.on('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
      });
      const waitUntil = Date.now() + 15_000;
      while (!fs.existsSync(readyFile)) {
        if (exited) throw new Error('mutation-report exited before readyFile appeared');
        if (Date.now() > waitUntil) throw new Error('timed out waiting for readyFile');
        await new Promise(r => setTimeout(r, 40));
      }
      const sigStart = Date.now();
      spawned.kill('SIGTERM');
      const done = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          const g = setTimeout(() => { proc?.kill('SIGKILL'); reject(new Error('SIGTERM hung with detached grandchild')); }, 6_000);
          exitPromise.finally(() => clearTimeout(g));
        }),
      ]);
      expect(done.code).toBe(143);
      expect(Date.now() - sigStart).toBeLessThan(5_000);
      await new Promise(r => setTimeout(r, 400));
      expect(Buffer.compare(fs.readFileSync(path.join(repo, 'lib/sample.ts')), Buffer.from(ORIGINAL_SOURCE))).toBe(0);
      expect(fs.existsSync(path.join(repo, '.stryker-tmp'))).toBe(false);
      expect(String(git('status', '--porcelain', '--untracked-files=no').stdout).trim()).toBe('');
      killPidFile(intrGcPidFile);
      } finally {
        if (proc && !exited) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      }
    } finally {
      killPidFile(gcPidFile);
      killPidFile(path.join(root, 'intr-gc.pid'));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test.skipIf(process.platform === 'win32')('counts unscored RuntimeError/CompileError runs toward --files, cleans stale reportFile, handles unreadable_report and baseline_failed, and enforces real bunfig test-setup preload with zero telemetry and zero real user state writes', () => {
    const ORIGINAL_A = 'export function alpha(x: number): number {\n  return x + 1;\n}\n';
    const ORIGINAL_B = 'export function beta(x: number): number {\n  return x + 2;\n}\n';
    const makeRepo = (name: string, opts?: { failingBaseline?: boolean; realPreload?: boolean }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `mutation-${name}-`));
      const repo = path.join(root, 'repo');
      const strykerDir = path.join(root, 'stryker');
      const outDir = path.join(root, 'out');
      fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
      fs.mkdirSync(path.join(strykerDir, 'node_modules/@stryker-mutator/core/bin'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'lib/alpha.ts'), ORIGINAL_A);
      fs.writeFileSync(path.join(repo, 'lib/beta.ts'), ORIGINAL_B);
      if (opts?.realPreload) {
        fs.writeFileSync(path.join(repo, 'bunfig.toml'), '[test]\npreload = ["./test-setup.ts"]\n');
        fs.writeFileSync(path.join(repo, 'test-setup.ts'), `import ${JSON.stringify(path.join(ROOT, 'test-setup.ts'))};\n`);
        fs.writeFileSync(path.join(repo, '.env'), 'GSTACK_SUPABASE_URL=http://127.0.0.1:9/forbidden-dotenv\nGSTACK_SUPABASE_API_KEY=forbidden-key\nGSTACK_SUPABASE_ANON_KEY=forbidden-anon\nDOTENV_PROBE_LEAK=leaked\n');
        fs.writeFileSync(
          path.join(repo, 'test/alpha.test.ts'),
          [
            "import { expect, test } from 'bun:test';",
            "import { spawnSync } from 'node:child_process';",
            `import { resolveStateRoot } from ${JSON.stringify(path.join(ROOT, 'lib/state-root.ts'))};`,
            "import { alpha } from '../lib/alpha';",
            "test('real test-setup preload and --no-env-file block live telemetry and isolate state root', () => {",
            "  expect(process.env.GSTACK_TEST_BLOCK_LIVE_TELEMETRY).toBe('1');",
            "  expect(process.env.GSTACK_SUPABASE_URL || '').toBe('');",
            "  expect(process.env.GSTACK_SUPABASE_API_KEY || '').toBe('');",
            "  expect(process.env.GSTACK_SUPABASE_ANON_KEY || '').toBe('');",
            "  expect(process.env.DOTENV_PROBE_LEAK).toBeUndefined();",
            "  expect(process.env.GSTACK_STATE_ROOT).toBeUndefined();",
            "  expect(process.env.GSTACK_STATE_DIR).toBeUndefined();",
            "  expect(process.env.CLAUDE_PLUGIN_DATA).toBeUndefined();",
            "  expect(process.env.GBRAIN_DATABASE_URL).toBeUndefined();",
            "  expect(process.env.GSTACK_TEST_TMP).toBeTruthy();",
            "  expect(process.env.TMPDIR).toBe(process.env.GSTACK_TEST_TMP);",
            "  expect(process.env.GSTACK_TEST_LEGACY_ROOT).toContain('gstack-test-legacy-root-');",
            "  const resolved = resolveStateRoot();",
            "  expect(resolved).toContain('.isolated-gstack-home');",
            `  const cfg = spawnSync('bash', ['-c', ${JSON.stringify(`source "${path.join(ROOT, 'supabase/config.sh')}" && printf "%s" "$GSTACK_SUPABASE_URL"`)}], { encoding: 'utf-8', timeout: 10_000 });`,
            "  expect(cfg.status).toBe(0);",
            "  expect(cfg.stdout).toBe('');",
            "  expect(alpha(4)).toBe(5);",
            '});',
          ].join('\n'),
        );
      } else {
        fs.writeFileSync(
          path.join(repo, 'test/alpha.test.ts'),
          `import { expect, test } from 'bun:test';\nimport { alpha } from '../lib/alpha';\ntest('alpha', () => { expect(alpha(4)).toBe(${opts?.failingBaseline ? 999 : 5}); });\n`,
        );
        fs.writeFileSync(
          path.join(repo, 'test/beta.test.ts'),
          "import { expect, test } from 'bun:test';\nimport { beta } from '../lib/beta';\ntest('beta', () => { expect(beta(4)).toBe(6); });\n",
        );
      }
      const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8', timeout: 30_000 });
      expect(git('init', '-q').status).toBe(0);
      expect(git('add', '.').status).toBe(0);
      expect(git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed').status).toBe(0);
      return { root, repo, strykerDir, outDir, git };
    };

    // 1. RuntimeError-only report is classified as failed (stryker_error) and counts toward --files 1 (does not advance to lib/beta.ts).
    const rtFix = makeRepo('runtime-err-cap');
    try {
      fs.writeFileSync(
        path.join(rtFix.strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'),
        [
          "const fs = require('node:fs');",
          "const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));",
          "const target = cfg.mutate[0];",
          "fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { [target]: { mutants: [{ mutatorName: 'ArithmeticOperator', status: 'RuntimeError', location: { start: { line: 2, column: 10 } } }] } } }));",
          'process.exit(0);',
        ].join('\n'),
      );
      const r = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', rtFix.strykerDir, '--out-dir', rtFix.outDir, '--since-days', '1', '--files', '1', '--file-budget-min', '2'],
        { cwd: rtFix.repo, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(r.status).toBe(0);
      const report = JSON.parse(fs.readFileSync(path.join(rtFix.outDir, 'mutation-report.json'), 'utf-8'));
      expect(report.measurement.status).toBe('no usable measurement');
      expect(report.results).toHaveLength(1);
      expect(report.results[0].outcome).toBe('failed');
      expect(report.results[0].failureKind).toBe('stryker_error');
      expect(report.results[0].counts).toEqual({ RuntimeError: 1 });
      expect(report.measurement.failureKindCounts).toEqual({ stryker_error: 1 });
    } finally {
      fs.rmSync(rtFix.root, { recursive: true, force: true });
    }

    // 2. Stale reportFile cleanup (reused --out-dir) + malformed JSON (unreadable_report) + baseline_failed.
    const miscFix = makeRepo('misc-failures');
    try {
      const strykerBin = path.join(miscFix.strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js');
      // First run writes a scored report.
      fs.writeFileSync(
        strykerBin,
        [
          "const fs = require('node:fs');",
          "const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));",
          "const target = cfg.mutate[0];",
          "fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { [target]: { mutants: [{ mutatorName: 'ArithmeticOperator', status: 'Killed', location: { start: { line: 2, column: 10 } } }] } } }));",
          'process.exit(0);',
        ].join('\n'),
      );
      const run1 = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', miscFix.strykerDir, '--out-dir', miscFix.outDir, '--since-days', '1', '--only', 'lib/alpha.ts', '--file-budget-min', '2'],
        { cwd: miscFix.repo, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(run1.status).toBe(0);
      // Second run in the SAME --out-dir exits 0 WITHOUT writing reportFile -> must NOT reuse stale report!
      fs.writeFileSync(strykerBin, "console.log('06:10:05 (1) INFO Stryker Done'); process.exit(0);\n");
      const run2 = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', miscFix.strykerDir, '--out-dir', miscFix.outDir, '--since-days', '1', '--only', 'lib/alpha.ts', '--file-budget-min', '2'],
        { cwd: miscFix.repo, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(run2.status).toBe(0);
      const rep2 = JSON.parse(fs.readFileSync(path.join(miscFix.outDir, 'mutation-report.json'), 'utf-8'));
      expect(rep2.measurement.status).toBe('no usable measurement');
      expect(rep2.results[0].outcome).toBe('failed');
      expect(rep2.results[0].failureKind).toBe('stryker_error');
      expect(rep2.results[0].detail).toContain('missing report file');

      // Third run writes malformed report (missing mutants array) -> unreadable_report without aborting.
      fs.writeFileSync(
        strykerBin,
        "const fs = require('node:fs'); const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')); fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { 'lib/alpha.ts': {} } })); process.exit(0);\n",
      );
      const run3 = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', miscFix.strykerDir, '--out-dir', miscFix.outDir, '--since-days', '1', '--only', 'lib/alpha.ts', '--file-budget-min', '2'],
        { cwd: miscFix.repo, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(run3.status).toBe(0);
      const rep3 = JSON.parse(fs.readFileSync(path.join(miscFix.outDir, 'mutation-report.json'), 'utf-8'));
      expect(rep3.results[0].outcome).toBe('failed');
      expect(rep3.results[0].failureKind).toBe('unreadable_report');
    } finally {
      fs.rmSync(miscFix.root, { recursive: true, force: true });
    }

    // Reusing --out-dir on baseline_failed replaces prior aggregate and unlinks stale per-file JSON.
    const baseFailFix = makeRepo('baseline-failed', { failingBaseline: true });
    try {
      fs.mkdirSync(baseFailFix.outDir, { recursive: true });
      fs.writeFileSync(path.join(baseFailFix.outDir, 'mutation-report.json'), JSON.stringify({ head: 'stale', measurement: { status: 'measured', usable: true } }));
      const r = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', baseFailFix.strykerDir, '--out-dir', baseFailFix.outDir, '--since-days', '1', '--only', 'lib/alpha.ts', '--file-budget-min', '2'],
        { cwd: baseFailFix.repo, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(r.status).toBe(0);
      const rep = JSON.parse(fs.readFileSync(path.join(baseFailFix.outDir, 'mutation-report.json'), 'utf-8'));
      expect(rep.head).not.toBe('stale');
      expect(rep.measurement.status).toBe('no usable measurement');
      expect(rep.results[0].outcome).toBe('failed');
      expect(rep.results[0].failureKind).toBe('baseline_failed');
    } finally {
      fs.rmSync(baseFailFix.root, { recursive: true, force: true });
    }

    // 3. Real repo bunfig.toml + test-setup.ts preload + --no-env-file + isolated GSTACK_HOME proof (with GSTACK_HOME unset in parent and poisoned .env):
    // proves zero live telemetry endpoint, zero real user state writes, and byte-for-byte source restoration.
    const isoFix = makeRepo('real-preload-isolation', { realPreload: true });
    const fakeUserState = path.join(isoFix.root, 'real-user-state');
    const fakeHome = path.join(isoFix.root, 'fake-home');
    let outerTmpBase = process.env.GSTACK_TEST_TMP ? path.dirname(process.env.GSTACK_TEST_TMP) : os.tmpdir();
    while (fs.existsSync(path.join(outerTmpBase, '.gstack-fixture-root')) && path.dirname(outerTmpBase) !== outerTmpBase) {
      outerTmpBase = path.dirname(outerTmpBase);
    }
    const unmarkedTmp = fs.mkdtempSync(path.join(outerTmpBase, 'mutation-unmarked-tmp-'));
    fs.mkdirSync(fakeUserState, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    const strykerWorkerProofFile = path.join(isoFix.root, 'stryker-worker-proof.json');
    try {
      fs.writeFileSync(
        path.join(isoFix.strykerDir, 'node_modules/@stryker-mutator/core/bin/stryker.js'),
        [
          "const fs = require('node:fs');",
          "const path = require('node:path');",
          "const { spawnSync } = require('node:child_process');",
          "const cfg = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));",
          "const bunArgs = Array.isArray(cfg.bun?.bunArgs) ? cfg.bun.bunArgs : [];",
          "if (!bunArgs.includes('--no-env-file')) { console.error('missing --no-env-file in cfg.bun.bunArgs'); process.exit(2); }",
          "const workerRun = spawnSync(" + JSON.stringify(process.execPath) + ", [...bunArgs, 'test', ...cfg.bun.testFiles.map(t => './' + t)], { encoding: 'utf8', timeout: 20000 });",
          "if (workerRun.status !== 0) { console.error('Stryker bun worker failed:', workerRun.stdout, workerRun.stderr); process.exit(3); }",
          "const noFlagProbe = spawnSync(" + JSON.stringify(process.execPath) + ", ['-e', 'process.stdout.write(JSON.stringify({ url: process.env.GSTACK_SUPABASE_URL, key: process.env.GSTACK_SUPABASE_API_KEY, anon: process.env.GSTACK_SUPABASE_ANON_KEY, block: process.env.GSTACK_TEST_BLOCK_LIVE_TELEMETRY }))'], { encoding: 'utf8', timeout: 10000 });",
          "if (noFlagProbe.status !== 0) { console.error('belt-and-suspenders probe failed'); process.exit(4); }",
          'fs.writeFileSync(' + JSON.stringify(strykerWorkerProofFile) + ', JSON.stringify({ bunArgs, workerStatus: workerRun.status, noFlagEnv: JSON.parse(noFlagProbe.stdout) }));',
          "const target = cfg.mutate[0];",
          "fs.writeFileSync(target, '// MUTATED_DURING_PRELOAD_PROOF\\n' + fs.readFileSync(target, 'utf8'));",
          "fs.mkdirSync(path.join(cfg.tempDirName, 'backup'), { recursive: true });",
          "fs.writeFileSync(cfg.jsonReporter.fileName, JSON.stringify({ files: { [target]: { mutants: [{ mutatorName: 'ArithmeticOperator', status: 'Killed', location: { start: { line: 2, column: 10 } } }] } } }));",
          'process.exit(0);',
        ].join('\n'),
      );
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        TMPDIR: unmarkedTmp,
        TMP: unmarkedTmp,
        TEMP: unmarkedTmp,
        GSTACK_STATE_ROOT: fakeUserState,
        GSTACK_STATE_DIR: fakeUserState,
        CLAUDE_PLUGIN_DATA: fakeUserState,
        GSTACK_SUPABASE_URL: 'http://127.0.0.1:9/forbidden-parent-env',
        GBRAIN_DATABASE_URL: 'postgres://forbidden.invalid/live',
        GSTACK_TEST_BLOCK_LIVE_TELEMETRY: '',
      };
      delete env.GSTACK_HOME;
      delete env.GSTACK_TEST_TMP;
      const r = spawnSync(
        process.execPath,
        [...bunIsolationArgs(), path.join(ROOT, 'scripts/mutation-report.ts'), '--throwaway-checkout', '--stryker-dir', isoFix.strykerDir, '--out-dir', isoFix.outDir, '--since-days', '1', '--only', 'lib/alpha.ts', '--file-budget-min', '2'],
        { cwd: isoFix.repo, env, encoding: 'utf-8', timeout: 30_000 },
      );
      expect(r.status).toBe(0);
      const rep = JSON.parse(fs.readFileSync(path.join(isoFix.outDir, 'mutation-report.json'), 'utf-8'));
      expect(rep.measurement.status).toBe('measured');
      expect(rep.results[0].outcome).toBe('scored');
      expect(rep.results[0].score).toBe(1);
      const workerProof = JSON.parse(fs.readFileSync(strykerWorkerProofFile, 'utf-8'));
      expect(workerProof.bunArgs).toContain('--no-env-file');
      expect(workerProof.workerStatus).toBe(0);
      expect(workerProof.noFlagEnv).toEqual({ url: '', key: '', anon: '', block: '1' });
      expect(fs.readdirSync(fakeUserState)).toEqual([]);
      expect(fs.existsSync(path.join(fakeHome, '.gstack'))).toBe(false);
      expect(Buffer.compare(fs.readFileSync(path.join(isoFix.repo, 'lib/alpha.ts')), Buffer.from(ORIGINAL_A))).toBe(0);
      expect(fs.existsSync(path.join(isoFix.repo, '.stryker-tmp'))).toBe(false);
      expect(String(isoFix.git('status', '--porcelain', '--untracked-files=no').stdout).trim()).toBe('');
    } finally {
      fs.rmSync(unmarkedTmp, { recursive: true, force: true });
      fs.rmSync(isoFix.root, { recursive: true, force: true });
    }
  }, 45_000);
});
