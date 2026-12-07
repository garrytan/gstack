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
import { boundFailureLines, isFirstFailureLine, readFailureExcerpt } from '../lib/pregate/supervise';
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

    const positivesExtra = [
      'Error: read ECONNRESET',
      'socket hang up: ECONNRESET',
      'not ok 3 - handles ECONNRESET cleanly',
      '# Unhandled error',
    ];
    for (const line of positivesExtra) expect(isFirstFailureLine(line), line).toBe(true);

    const decoys = [
      '(pass) suite > exits 3 with error: 401 and ENOSPC [1.20ms]',
      '\x1b[32m(pass)\x1b[0m suite > FAIL case handled [0.30ms]',
      '✓ handles error TS2345 fixture cleanly',
      'PASS test/router.test.ts',
      'ok 1 - handles error path',
      ' 0 fail',
      '# fail 0',
      'ℹ tests 12',
      '# Subtest: handles ECONNRESET cleanly',
      '    # Subtest: retries on ENOSPC and ETIMEDOUT',
      '\x1b[2m# Subtest: catches error TS2345 and command not found\x1b[0m',
    ];
    for (const line of decoys) expect(isFirstFailureLine(line), line).toBe(false);
  });
});

describe('readFailureExcerpt and boundFailureLines', () => {
  // Value: protects=early failure, >4 MiB logs, multi-failure suites, huge single lines, CRLF/ANSI, unrecognized format,
  //   empty timeout logs, and byte subranges all stay bounded without losing the first error or ending;
  //   fails_when=tail slicing hides early errors, >4 MiB logs drop the head, huge lines blow output size, or skip counts disappear;
  //   why_new=bounded raw-log reader is new; seam=real files on disk read through readFailureExcerpt; no_claim=none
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

  test('reads >4 MiB logs from byte 0 without truncating the first error', () => {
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

  // Value: protects=a newline-free single-line log past the scan cap still jumps instead of scanning unbounded bytes or duplicating tail lines;
  //   fails_when=firstDone() blocks the jump on a single huge line, headWindow/firstWindow leaks post-jump tail lines, or empty post-jump tail crashes;
  //   why_new=scan cap previously waited on firstDone() before jumping; seam=real files on disk read through readFailureExcerpt; no_claim=none
  test('enforces scan cap on newline-free single lines before firstDone completes', () => {
    // 1. Pure newline-free error line past scanCapBytes: must jump, keep error prefix and bounded tail, never crash on tight caps
    const singleErr = makeTempLog('error: SyntaxError: bad payload ' + 'A'.repeat(2 * 1024 * 1024));
    const singleEx = readFailureExcerpt(singleErr.file, 0, singleErr.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(singleEx.length).toBeLessThanOrEqual(40);
    expect(singleEx[0]).toContain('error: SyntaxError: bad payload');
    expect(singleEx.some(l => l.includes('MiB skipped'))).toBe(true);
    expect(Math.max(...singleEx.map(l => l.length))).toBeLessThanOrEqual(430);
    expect(readFailureExcerpt(singleErr.file, 0, singleErr.size, 1, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 })[0]).toContain('error: SyntaxError: bad payload');
    expect(readFailureExcerpt(singleErr.file, 0, singleErr.size, 2, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 })).toHaveLength(2);

    // 2. Non-error huge single line followed by normal tail lines: post-jump tail lines must not leak into headWindow
    const singlePlain = makeTempLog('B'.repeat(2 * 1024 * 1024) + '\ntail line 1\ntail line 2\n');
    const plainEx = readFailureExcerpt(singlePlain.file, 0, singlePlain.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(plainEx.some(l => l.includes('MiB skipped'))).toBe(true);
    expect(plainEx.filter(l => l === 'tail line 1')).toHaveLength(1);
    expect(plainEx.filter(l => l === 'tail line 2')).toHaveLength(1);
    expect(plainEx.at(-1)).toBe('tail line 2');

    // 3. Early failure right before a huge single line: post-jump tail lines must not leak into firstWindow
    const errBeforeHuge = makeTempLog('error: early failure\n' + 'C'.repeat(2 * 1024 * 1024) + '\nafter jump 1\nafter jump 2\n');
    const errBeforeEx = readFailureExcerpt(errBeforeHuge.file, 0, errBeforeHuge.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(errBeforeEx[0]).toBe('error: early failure');
    expect(errBeforeEx.some(l => l.includes('MiB skipped'))).toBe(true);
    expect(errBeforeEx.filter(l => l === 'after jump 1')).toHaveLength(1);
    expect(errBeforeEx.at(-1)).toBe('after jump 2');

    // 4. Huge failure line starting after headWindow is already full still preserves the failure
    const fullHeadPlusHugeErr = makeTempLog([
      ...Array.from({ length: 30 }, (_, i) => `info boot line ${i}`),
      'error: huge mid failure ' + 'D'.repeat(2 * 1024 * 1024),
      'final summary',
    ].join('\n') + '\n');
    const midErrEx = readFailureExcerpt(fullHeadPlusHugeErr.file, 0, fullHeadPlusHugeErr.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(midErrEx.some(l => l.includes('error: huge mid failure'))).toBe(true);
    expect(midErrEx.some(l => l.includes('MiB skipped'))).toBe(true);
    expect(midErrEx.at(-1)).toBe('final summary');

    // 5. Empty/whitespace tail after jump never crashes for maxLines 1, 2, or 10
    const blankTail = makeTempLog('error: boom ' + 'E'.repeat(200 * 1024) + '\n'.repeat(64 * 1024));
    for (const cap of [1, 2, 10]) {
      const ex = readFailureExcerpt(blankTail.file, 0, blankTail.size, cap, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
      expect(ex.length).toBeGreaterThan(0);
      expect(ex.length).toBeLessThanOrEqual(cap);
      expect(ex[0]).toContain('error: boom');
    }

    // 6. Negative control: a single line under scanCapBytes does not jump
    const underCap = makeTempLog('error: short single line ' + 'F'.repeat(16 * 1024));
    const underEx = readFailureExcerpt(underCap.file, 0, underCap.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(underEx).toHaveLength(1);
    expect(underEx[0]).toContain('error: short single line');
    expect(underEx.some(l => l.includes('MiB skipped'))).toBe(false);

    // 7. Default 64 MiB scan cap on a 160 MiB sparse newline-free log (POSIX sparse hole: ~8 KiB disk, <100ms)
    if (process.platform !== 'win32') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sparse-'));
      dirs.push(dir);
      const sparseFile = path.join(dir, 'huge-single-line.log');
      const fd = fs.openSync(sparseFile, 'w', 0o600);
      try {
        const headBuf = Buffer.from('error: default cap single line ' + 'X'.repeat(4096));
        const tailBuf = Buffer.from('\nBuild aborted // SPARSE_TAIL\n');
        fs.writeSync(fd, headBuf, 0, headBuf.length, 0);
        fs.writeSync(fd, tailBuf, 0, tailBuf.length, 160 * 1024 * 1024);
      } finally { fs.closeSync(fd); }
      const sparseSize = fs.statSync(sparseFile).size;
      const sparseEx = readFailureExcerpt(sparseFile, 0, sparseSize, 40);
      expect(sparseEx).toHaveLength(3);
      expect(sparseEx[0]).toContain('error: default cap single line');
      expect(sparseEx[1]).toMatch(/middle truncated; ~95\.\d MiB skipped/);
      expect(sparseEx[2]).toBe('Build aborted // SPARSE_TAIL');
    }
  });

  // Value: protects=TAP # Subtest: headers naming keywords like ECONNRESET never hijack or precede the real not ok failure in 10-line quick excerpts;
  //   fails_when=unanchored keyword match treats a passing # Subtest: line as the first failure or drags # Subtest: ahead of not ok;
  //   why_new=TAP # Subtest: filtering added; seam=readFailureExcerpt and boundFailureLines on realistic node --test TAP output; no_claim=none
  test('filters TAP # Subtest: headers so passing ECONNRESET subtests do not precede not ok in 10-line quick excerpts', () => {
    const tapLines: string[] = [
      'TAP version 13',
      '# Subtest: handles ECONNRESET cleanly',
      'ok 1 - handles ECONNRESET cleanly',
      '  ---',
      '  duration_ms: 0.57',
      '  ...',
      '# Subtest: retries on ENOSPC and error TS2345',
      'ok 2 - retries on ENOSPC and error TS2345',
      '  ---',
      '  duration_ms: 0.42',
      '  ...',
    ];
    for (let i = 3; i <= 40; i++) {
      tapLines.push(`# Subtest: passing test ${i}`, `ok ${i} - passing test ${i}`);
    }
    tapLines.push(
      '# Subtest: computes checksum',
      'not ok 41 - computes checksum',
      '  ---',
      '  duration_ms: 1.25',
      "  failureType: 'testCodeFailure'",
      "  error: 'ACTUAL_TAP_FAILURE'",
      '  ...',
    );
    for (let i = 42; i <= 100; i++) {
      tapLines.push(`# Subtest: trailing passing test ${i}`, `ok ${i} - trailing passing test ${i}`);
    }
    tapLines.push('1..100', '# tests 100', '# pass 99', '# fail 1');

    const { file, size } = makeTempLog(tapLines.join('\n') + '\n');
    const quickEx = readFailureExcerpt(file, 0, size, 10);
    expect(quickEx.length).toBeLessThanOrEqual(10);
    expect(quickEx[0]).toBe('not ok 41 - computes checksum');
    expect(quickEx.some(l => l.includes('ECONNRESET'))).toBe(false);
    expect(quickEx.some(l => l.includes('# Subtest:'))).toBe(false);
    expect(quickEx.some(l => l.includes('ACTUAL_TAP_FAILURE'))).toBe(true);
    expect(quickEx.at(-1)).toBe('# fail 1');

    const bounded = boundFailureLines(tapLines, 10);
    expect(bounded[0]).toBe('not ok 41 - computes checksum');
    expect(bounded.some(l => l.includes('ECONNRESET'))).toBe(false);

    // Nested TAP subtest with indented # Subtest: header
    const nestedLines = [
      'TAP version 13',
      '# Subtest: network suite',
      '    # Subtest: recovers from ECONNRESET',
      '    ok 1 - recovers from ECONNRESET',
      '    # Subtest: rejects invalid token',
      '    not ok 2 - rejects invalid token',
      '      ---',
      "      error: 'NESTED_REAL_FAIL'",
      '      ...',
      '    1..2',
      'not ok 1 - network suite',
      ...Array.from({ length: 20 }, (_, i) => `ok ${i + 2} - later ok ${i}`),
      '# fail 1',
    ];
    const nestedEx = boundFailureLines(nestedLines, 10);
    expect(nestedEx[0]).toBe('    not ok 2 - rejects invalid token');
    expect(nestedEx.some(l => l.includes('ECONNRESET'))).toBe(false);
    expect(nestedEx.some(l => l.includes('NESTED_REAL_FAIL'))).toBe(true);
  });

  // Value: protects=seeking past the scan cap on CR-delimited progress logs resyncs on the first CR or LF without dropping tail errors or emitting mid-line fragments;
  //   fails_when=resync searches only for LF (skipping past CR-delimited tail errors or emitting chopped fragments) or mishandles CRLF;
  //   why_new=seek resync previously only checked indexOf('\n'); seam=readFailureExcerpt on synthetic CR and CRLF logs; no_claim=none
  test('resyncs on first CR or LF after seeking past scanCapBytes on CR-delimited and CRLF progress logs', () => {
    const pad = 'x'.repeat(180);

    // 1. Pure CR-delimited progress log (zero LF characters) with a late error in the tail seek window
    const crParts: string[] = [];
    for (let i = 0; i < 1600; i++) crParts.push(`progress ${String(i).padStart(4, '0')}: ${pad}`);
    crParts.push('error: CR_TAIL_FAILURE');
    for (let i = 1600; i < 1620; i++) crParts.push(`progress ${String(i).padStart(4, '0')}: after-fail`);
    crParts.push('progress 1620: done');
    const crLog = makeTempLog(crParts.join('\r') + '\r');
    const crEx = readFailureExcerpt(crLog.file, 0, crLog.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(crEx.length).toBeLessThanOrEqual(40);
    expect(crEx[0]).toContain('MiB skipped');
    expect(crEx).toContain('error: CR_TAIL_FAILURE');
    expect(crEx.at(-1)).toBe('progress 1620: done');
    // Every non-marker, non-error line must be a complete progress line (no mid-line seek fragment).
    for (const line of crEx.slice(1)) {
      if (line !== 'error: CR_TAIL_FAILURE') expect(line.startsWith('progress '), line).toBe(true);
    }

    // 2. CR-delimited progress log with a single trailing LF at the very end (indexOf('\n') would discard the entire tail chunk)
    const crThenLfParts: string[] = [];
    for (let i = 0; i < 1600; i++) crThenLfParts.push(`step ${String(i).padStart(4, '0')}: ${pad}`);
    crThenLfParts.push('error: CR_BEFORE_FINAL_LF');
    crThenLfParts.push('step 1601: wrapping up');
    const crThenLfLog = makeTempLog(crThenLfParts.join('\r') + '\rfinal summary line\n');
    const crThenLfEx = readFailureExcerpt(crThenLfLog.file, 0, crThenLfLog.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(crThenLfEx[0]).toContain('MiB skipped');
    expect(crThenLfEx).toContain('error: CR_BEFORE_FINAL_LF');
    expect(crThenLfEx.at(-1)).toBe('final summary line');

    // 3. CRLF log after seek, including a CRLF pair split across the 64 KiB read chunk boundary
    const crlfParts: string[] = [];
    for (let i = 0; i < 1600; i++) crlfParts.push(`item ${String(i).padStart(4, '0')}: ${pad}`);
    crlfParts.push('error: CRLF_TAIL_FAILURE');
    for (let i = 0; i < 15; i++) crlfParts.push(`detail ${i}: post-error`);
    crlfParts.push('final crlf summary');
    const crlfLog = makeTempLog(crlfParts.join('\r\n') + '\r\n');
    const crlfEx = readFailureExcerpt(crlfLog.file, 0, crlfLog.size, 40, 400, { scanCapBytes: 64 * 1024, tailSeekBytes: 32 * 1024 });
    expect(crlfEx[0]).toContain('MiB skipped');
    expect(crlfEx).toContain('error: CRLF_TAIL_FAILURE');
    expect(crlfEx.at(-1)).toBe('final crlf summary');
    expect(new Set(crlfEx).size).toBe(crlfEx.length);

    // 4. CRLF pair split exactly across the 64 KiB read chunk boundary on resync (byte 65535 is CR, byte 65536 is LF)
    const headPad = 'h'.repeat(70 * 1024) + '\r\n';
    const splitChunk1 = 'x'.repeat(65535) + '\r';
    const splitChunk2 = '\nerror: SPLIT_CRLF_BOUNDARY\r\nfinal split summary\r\n';
    const splitTailBytes = Buffer.byteLength(splitChunk1 + splitChunk2);
    const splitLog = makeTempLog(headPad + splitChunk1 + splitChunk2);
    const splitEx = readFailureExcerpt(splitLog.file, 0, splitLog.size, 40, 400, { scanCapBytes: 32 * 1024, tailSeekBytes: splitTailBytes });
    expect(splitEx[0]).toContain('MiB skipped');
    expect(splitEx).toContain('error: SPLIT_CRLF_BOUNDARY');
    expect(splitEx.at(-1)).toBe('final split summary');

    // 5. Exact seek-boundary alignment on CR-only and LF-only logs retains the record starting at end - tailSeekBytes
    const crPrefix = 'progress head ' + 'p'.repeat(80 * 1024) + '\r';
    const crAlignedTail = 'error: CR_AT_EXACT_BOUNDARY\rprogress tail end\r';
    const crAligned = makeTempLog(crPrefix + crAlignedTail);
    const crAlignedEx = readFailureExcerpt(crAligned.file, 0, crAligned.size, 40, 400, {
      scanCapBytes: 32 * 1024,
      tailSeekBytes: Buffer.byteLength(crAlignedTail),
    });
    expect(crAlignedEx[0]).toContain('MiB skipped');
    expect(crAlignedEx).toContain('error: CR_AT_EXACT_BOUNDARY');
    expect(crAlignedEx.at(-1)).toBe('progress tail end');

    const lfPrefix = 'info head ' + 'q'.repeat(80 * 1024) + '\n';
    const lfAlignedTail = 'error: LF_AT_EXACT_BOUNDARY\nfinal aligned summary\n';
    const lfAligned = makeTempLog(lfPrefix + lfAlignedTail);
    const lfAlignedEx = readFailureExcerpt(lfAligned.file, 0, lfAligned.size, 40, 400, {
      scanCapBytes: 32 * 1024,
      tailSeekBytes: Buffer.byteLength(lfAlignedTail),
    });
    expect(lfAlignedEx[0]).toContain('MiB skipped');
    expect(lfAlignedEx).toContain('error: LF_AT_EXACT_BOUNDARY');
    expect(lfAlignedEx.at(-1)).toBe('final aligned summary');

    // 6. Multi-chunk (>64 KiB) continuation at seek point is discarded across chunks without emitting a bogus record
    const contPrefix = 'boot line\n' + 'r'.repeat(160 * 1024) + '\nerror: AFTER_MULTI_CHUNK_DISCARD\nend marker\n';
    const contTailBytes = 100 * 1024;
    const contLog = makeTempLog(contPrefix);
    const contEx = readFailureExcerpt(contLog.file, 0, contLog.size, 40, 400, {
      scanCapBytes: 32 * 1024,
      tailSeekBytes: contTailBytes,
    });
    expect(contEx[0]).toContain('MiB skipped');
    expect(contEx).toContain('error: AFTER_MULTI_CHUNK_DISCARD');
    expect(contEx.at(-1)).toBe('end marker');
    expect(contEx.some(l => l.startsWith('rrrr'))).toBe(false);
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
