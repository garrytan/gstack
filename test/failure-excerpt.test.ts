/**
 * First-failure log excerpting across supervise, pregate lanes, lib/checks, and
 * bin/gstack-checks: preserves early errors even past 4 MiB, notes skipped lines,
 * keeps the ending, bounds huge single lines, handles CRLF/ANSI/Windows paths,
 * keeps raw environment classification intact, and works from a copied installed
 * runtime root with zero node_modules (Windows copy-install layout).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { classifyCommandEnvironment } from '../lib/pregate/environment';
import { boundFailureLines, isFirstFailureLine, readFailureExcerpt, readRawWindow } from '../lib/pregate/supervise';
import { runScriptSync } from '../lib/script-invocation';
import { BASE_PREGATE, ROOT, cleanup, commit, makeFixtureRepo, write, type FixtureRepo } from './helpers/pregate-fixture';

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeTempLog(content: string, name = 'run.log'): { file: string; size: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-excerpt-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return { file, size: fs.statSync(file).size };
}

describe('isFirstFailureLine', () => {
  // Value: protects=first-failure matching covers common compilers/runners and never triggers on passing or zero-fail lines;
  //   fails_when=a (pass) test mentioning exit/error/ENOSPC triggers early or a real compiler/runner error is missed;
  //   why_new=first-failure reader is new; seam=none; no_claim=custom proprietary log formats (handled by head+tail fallback)
  test('matches real failure lines across toolchains and ignores pass/zero-fail decoys', () => {
    const positives = [
      '(fail) auth > rejects expired token [2.10ms]',
      'error: expect(received).toBe(expected)',
      'src/core.ts(50,12): error TS2345: Argument of type string',
      'C:\\Users\\dev\\repo\\src\\app.ts(14,3): error TS2322: Type number',
      '\x1b[31mFAIL\x1b[0m test/win-path.test.ts',
      'not ok 1 - adds numbers',
      '--- FAIL: TestRouter (0.01s)',
      'test parser::tests::handles_eof ... FAILED',
      'E       assert 1 == 2',
      'Traceback (most recent call last):',
      './cmd/server/main.go:10:2: unreachable code',
      'src/app.py:12:5: F401 os imported but unused',
      '  12:5  error  foo is defined but never used  no-unused-vars',
      '00:01 +0 -1: loading test/foo_test.dart [E]',
      'write failed: ENOSPC: no space left on device',
      '/usr/bin/bash: line 1: tsc: command not found',
    ];
    for (const line of positives) expect(isFirstFailureLine(line), line).toBe(true);

    const decoys = [
      '(pass) suite > exits 3 with error: 401 and ENOSPC [1.20ms]',
      '\x1b[32m(pass)\x1b[0m suite > FAIL case handled [0.30ms]',
      '✓ handles error TS2345 fixture cleanly',
      'PASS test/router.test.ts',
      'ok 1 - handles error path',
      ' 0 fail',
      '# fail 0',
      'ℹ tests 12',
    ];
    for (const line of decoys) expect(isFirstFailureLine(line), line).toBe(false);
  });
});

describe('readFailureExcerpt and boundFailureLines', () => {
  // Value: protects=early failure, >4 MiB logs, multi-failure suites, huge single lines, CRLF/ANSI, unrecognized format,
  //   empty timeout logs, byte subranges, and raw environment classification all stay bounded without losing the first error or ending;
  //   fails_when=tail slicing hides early errors, >4 MiB logs drop the head, huge lines blow output size, or skip counts disappear;
  //   why_new=bounded raw-log reader is new; seam=real files on disk read through readFailureExcerpt/readRawWindow; no_claim=none
  test('recovers early failure at line 50 of 2,000 across 40, 25, and 10 line budgets', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 49; i++) lines.push(`(pass) suite > test ${i} [0.50ms]`);
    lines.push('error: expect(received).toBe(expected) // FIRST_FAILURE_LINE_50');
    lines.push('Expected: 42');
    lines.push('Received: 0');
    lines.push('(fail) suite > early failure [1.10ms]');
    for (let i = 54; i <= 1998; i++) lines.push(`(pass) suite > later test ${i} [0.20ms]`);
    lines.push(' 1994 pass');
    lines.push(' 1 fail');
    lines.push('Ran 1995 tests across 1 file. [1.20s]');
    const { file, size } = makeTempLog(lines.join('\n') + '\n');

    for (const cap of [40, 25, 10]) {
      const ex = readFailureExcerpt(file, 0, size, cap);
      expect(ex.length).toBeLessThanOrEqual(cap);
      expect(ex.some(l => l.includes('FIRST_FAILURE_LINE_50'))).toBe(true);
      expect(ex.at(-1)).toBe('Ran 1995 tests across 1 file. [1.20s]');
      expect(ex.some(l => /\.\.\. \d+ lines skipped \.\.\./.test(l))).toBe(true);
      // Passing tests immediately before the first failure are not dragged into pre-context.
      expect(ex.some(l => l.includes('test 49'))).toBe(false);
    }
  });

  test('reads >4 MiB logs from byte 0 without truncating the first error or raw env classification', () => {
    const lines: string[] = [];
    lines.push('starting compiler...');
    lines.push('write failed: ENOSPC: no space left on device // OVER_4MIB_FIRST_ERROR');
    const filler = 'x'.repeat(200);
    for (let i = 3; i <= 25_000; i++) lines.push(`progress line ${i}: ${filler}`);
    lines.push('build aborted with exit 1 // OVER_4MIB_TAIL');
    const { file, size } = makeTempLog(lines.join('\n') + '\n');
    expect(size).toBeGreaterThan(5 * 1024 * 1024);

    const ex40 = readFailureExcerpt(file, 0, size, 40);
    const ex10 = readFailureExcerpt(file, 0, size, 10);
    expect(ex40.some(l => l.includes('OVER_4MIB_FIRST_ERROR'))).toBe(true);
    expect(ex40.at(-1)).toContain('OVER_4MIB_TAIL');
    expect(ex10.some(l => l.includes('OVER_4MIB_FIRST_ERROR'))).toBe(true);
    expect(ex10.at(-1)).toContain('OVER_4MIB_TAIL');

    const raw = readRawWindow(file, 0, size);
    const env = classifyCommandEnvironment('bun run build', raw, 1, process.env);
    expect(env?.kind).toBe('disk');
  });

  test('handles multi-failure, huge 2 MiB single line, CRLF/ANSI/Windows paths, unrecognized format, empty log, and byte subranges', () => {
    // 1. Huge 2 MiB single line
    const huge = makeTempLog(['boot', 'error: SyntaxError: bad token ' + 'A'.repeat(2 * 1024 * 1024), ...Array.from({ length: 80 }, (_, i) => `line ${i}`), 'Build failed'].join('\n') + '\n');
    const hugeEx = readFailureExcerpt(huge.file, 0, huge.size, 40);
    expect(hugeEx.length).toBeLessThanOrEqual(40);
    expect(hugeEx.some(l => l.includes('error: SyntaxError: bad token'))).toBe(true);
    expect(hugeEx.at(-1)).toBe('Build failed');
    expect(Math.max(...hugeEx.map(l => l.length))).toBeLessThanOrEqual(430);

    // 2. CRLF + ANSI + CR progress + Windows path
    const winLines = [
      ...Array.from({ length: 15 }, (_, i) => `\x1b[32m(pass)\x1b[0m win > test ${i}`),
      '\x1b[31mC:\\Users\\dev\\repo\\src\\util.ts(18,4): error TS2345: bad arg\x1b[0m',
      ...Array.from({ length: 120 }, (_, i) => `step ${i}\r\x1b[32m(pass)\x1b[0m win > later ${i}`),
      '\x1b[1mFound 1 error.\x1b[0m',
    ];
    const crlf = makeTempLog(winLines.join('\r\n') + '\r\n');
    const crlfEx = readFailureExcerpt(crlf.file, 0, crlf.size, 10);
    expect(crlfEx.length).toBeLessThanOrEqual(10);
    expect(crlfEx.some(l => l.includes('C:\\Users\\dev\\repo\\src\\util.ts(18,4): error TS2345'))).toBe(true);
    expect(crlfEx.at(-1)).toBe('Found 1 error.');

    // 3. Unrecognized custom format falls back to head + skipped + tail
    const custom = makeTempLog(['custom-tool v1', 'problem on alpha: expected blue', ...Array.from({ length: 150 }, (_, i) => `checked item ${i}`), 'summary: 1 mismatch'].join('\n') + '\n');
    const customEx = readFailureExcerpt(custom.file, 0, custom.size, 10);
    expect(customEx.length).toBeLessThanOrEqual(10);
    expect(customEx.some(l => l.includes('problem on alpha: expected blue'))).toBe(true);
    expect(customEx.at(-1)).toBe('summary: 1 mismatch');
    expect(customEx.some(l => /\.\.\. \d+ lines skipped \.\.\./.test(l))).toBe(true);

    // 4. Empty / no-output timeout log
    const empty = makeTempLog('');
    expect(readFailureExcerpt(empty.file, 0, empty.size, 40)).toEqual([]);

    // 5. Subrange [start, end) inside a multi-run appended log ignores earlier runs
    const run1 = 'error: stale earlier run\n';
    const run2 = [...Array.from({ length: 30 }, (_, i) => `(pass) run2 > ok ${i}`), 'error: second run failure', ...Array.from({ length: 60 }, (_, i) => `(pass) run2 > tail ${i}`), 'run2 done'].join('\n') + '\n';
    const multi = makeTempLog(run1 + run2);
    const start = Buffer.byteLength(run1);
    const subEx = readFailureExcerpt(multi.file, start, multi.size, 10);
    expect(subEx.some(l => l.includes('stale earlier run'))).toBe(false);
    expect(subEx.some(l => l.includes('second run failure'))).toBe(true);
    expect(subEx.at(-1)).toBe('run2 done');

    // 6. Tight caps (maxLines 1, 2, 3) and boundFailureLines never drop first failure or ending
    for (const cap of [1, 2, 3, 10]) {
      const bounded = boundFailureLines(
        ['intro', 'error: first problem', ...Array.from({ length: 50 }, (_, i) => `noise ${i}`), 'final summary'],
        cap,
      );
      expect(bounded.length).toBeLessThanOrEqual(cap);
      expect(bounded.some(l => l.includes('error: first problem'))).toBe(true);
      if (cap >= 2) expect(bounded.at(-1)).toBe('final summary');
    }

    // 7. boundFailureLines is idempotent on already-truncated long lines (preserves exact char drop count)
    const longErr = makeTempLog('error: boom ' + 'A'.repeat(5000) + '\n');
    const exLong = readFailureExcerpt(longErr.file, 0, longErr.size, 40);
    expect(exLong[0]).toContain('(+4612 chars)');
    expect(boundFailureLines(exLong, 40)).toEqual(exLong);

    // 8. Jump past scanCapBytes with a late failure in the tail window never duplicates lines
    const filler = 'info line ' + 'x'.repeat(180);
    const bigLines: string[] = [];
    for (let i = 0; i < 1600; i++) bigLines.push(`${i}: ${filler}`);
    bigLines.push('error: late failure after scan cap // LATE_FAIL_AFTER_JUMP');
    for (let i = 0; i < 20; i++) bigLines.push(`post-fail detail ${i}`);
    bigLines.push('final late summary');
    const big = makeTempLog(bigLines.join('\n') + '\n');
    const jumpEx = readFailureExcerpt(big.file, 0, big.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(jumpEx.length).toBeLessThanOrEqual(40);
    expect(new Set(jumpEx).size).toBe(jumpEx.length);
    expect(jumpEx.some(l => l.includes('LATE_FAIL_AFTER_JUMP'))).toBe(true);
    expect(jumpEx.at(-1)).toBe('final late summary');
    expect(jumpEx[0]).toContain('MiB skipped');
  });
});

describe('installed-path gstack-checks (zero node_modules, cross-platform)', () => {
  // Value: protects=a copied installed runtime root (Windows copy-install layout with spaces and no node_modules) runs
  //   gstack-checks run and quick end to end, showing first failure + skipped count + ending + structured log path for BOTH
  //   runCommand and runTests; fails_when=a third-party import breaks zero-dep install, quick/run tail-slices away the first
  //   error, or tests omits the structured log path; why_new=4-layer truncation fix; seam=copied bin+lib invoked via runScriptSync; no_claim=none
  test('copied installed root shows first failure, skipped count, ending, and structured log path in run and quick', () => {
    const installParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-installed-'));
    dirs.push(installParent);
    const installed = path.join(installParent, 'installed gstack');
    fs.cpSync(path.join(ROOT, 'bin'), path.join(installed, 'bin'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'lib'), path.join(installed, 'lib'), { recursive: true });
    expect(fs.existsSync(path.join(installed, 'node_modules'))).toBe(false);

    const noisyTypecheck = [
      'for (let i = 1; i <= 25; i++) console.log("checking file " + i);',
      'console.error("src/core.ts(50,12): error TS2345: FIRST_CMD_ERROR_LINE_26");',
      'for (let i = 27; i <= 260; i++) console.log("cascading warning " + i);',
      'console.error("Found 1 error in typecheck // CMD_TAIL_END");',
      'process.exit(2);',
    ].join('\n') + '\n';

    const noisyTest = [
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "require('../lib/util.js');",
      "test('first failure early', () => { assert.strictEqual(1, 2, 'FIRST_TEST_ERROR_EARLY'); });",
      'for (let i = 1; i <= 120; i++) {',
      '  test("passing follow-up test " + i, () => { assert.strictEqual(i, i); });',
      '}',
    ].join('\n') + '\n';

    const repo = makeFixtureRepo({
      prefix: 'gstack-installed-fx-',
      baseFiles: {
        'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test test/*.test.js', typecheck: 'node scripts/typecheck.js' } }, null, 2) + '\n',
        'scripts/typecheck.js': noisyTypecheck,
        'test/util.test.js': noisyTest,
        '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, local: ['free-tests.yml/unit'], dependencies: { ...BASE_PREGATE.dependencies, 'scripts/**': [], 'package.json': [] } }, null, 2) + '\n',
      },
    });
    repos.push(repo);
    commit(repo, { 'lib/util.js': 'exports.add = (a, b) => a + b + 0;\n' });

    const installedChecks = path.join(installed, 'bin', 'gstack-checks');
    const call = (args: string[]) => runScriptSync(installedChecks, [...args, '--base', 'main'], {
      cwd: repo.work,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...repo.env },
    });

    expect(call(['trust']).status).toBe(0);

    // 1. Full run: both typecheck (runCommand) and tests (runTests) show first error, skipped count, ending, and structured log path.
    const full = call(['run']);
    expect(full.status).toBe(1);
    const fullOut = full.stdout ?? '';
    expect(fullOut).toContain('CHECK typecheck FAIL');
    expect(fullOut).toContain('FIRST_CMD_ERROR_LINE_26');
    expect(fullOut).toContain('CMD_TAIL_END');
    expect(fullOut).toContain('CHECK tests FAIL');
    expect(fullOut).toContain('FIRST_TEST_ERROR_EARLY');
    expect(fullOut).toMatch(/\| \.\.\. \d+ lines skipped \.\.\./);

    // Both typecheck and tests emit structured `  log: <path>` lines pointing to existing logs on disk.
    const logPaths = [...fullOut.matchAll(/^  log: (.+)$/gm)].map(m => m[1]!.trim());
    expect(logPaths).toHaveLength(2);
    for (const p of logPaths) {
      expect(fs.existsSync(p), p).toBe(true);
      expect(fs.statSync(p).size).toBeGreaterThan(0);
    }

    // 2. Quick (10-line cap) on typecheck + tests: keeps first failure + skipped count + ending for command check.
    const qBoth = call(['quick']);
    expect(qBoth.status).toBe(1);
    const qBothOut = qBoth.stdout ?? '';
    expect(qBothOut).toContain('FIRST_CMD_ERROR_LINE_26');
    expect(qBothOut).toContain('CMD_TAIL_END');
    expect(qBothOut).toContain('first failure early');
    expect(qBothOut).not.toContain('passing follow-up test');

    // 3. Quick (10-line cap) when tests alone fails: keeps first failure + skipped count + ending AND includes `; log <path>`.
    write(repo.work, 'scripts/typecheck.js', 'process.exit(0);\n');
    const q = call(['quick']);
    expect(q.status).toBe(1);
    const qOut = q.stdout ?? '';
    const qPipeLines = qOut.split(/\r?\n/).filter(l => l.startsWith('  | '));
    expect(qPipeLines.length).toBeGreaterThan(0);
    expect(qPipeLines.length).toBeLessThanOrEqual(10);
    expect(qOut).toContain('first failure early');
    expect(qOut).not.toContain('passing follow-up test');
    expect(qOut).toMatch(/\| \.\.\. \d+ lines skipped \.\.\./);
    const verifyLine = qOut.trim().split(/\r?\n/).at(-1) ?? '';
    expect(verifyLine).toMatch(/^VERIFY FAIL: tests .*; log .+$/);
    const quickLogPath = /; log (.+)$/.exec(verifyLine)![1]!.trim();
    expect(fs.existsSync(quickLogPath)).toBe(true);
    const rawLastLine = fs.readFileSync(quickLogPath, 'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim().length > 0).at(-1);
    expect(qPipeLines.at(-1)).toBe(`  | ${rawLastLine}`);
  }, 120_000);
});
