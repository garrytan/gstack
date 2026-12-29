import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  analyzeDefectConcentrations,
  buildCleanGitEnv,
  classifyCommitIntent,
  classifyPath,
  classifyRunFailure,
  concentrateBugHistory,
  dedupeDefectIncidents,
  detectBugSignals,
  detectPbt,
  formatConcentrationTable,
  formatRetroConcentration,
  inferTestRunnerForFile,
  hasGeneratedFileHeader,
  isConcentrationProdFile,
  isValidSinceDate,
  mineBugHistory,
  parseCommandArgv,
  parseGitLogNameOnlyZ,
  parseGitLogNumstatZ,
  readShallowHistoryState,
  summarizeCommitIntents,
  verifyBugTest,
  type RawCommit,
} from '../lib/bug-mine';
import { buildWorktreePythonPath, realpathSyncSafe } from '../lib/bug-mine-worktree';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-bug-mine');
const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function runCli(args: string[], cwd: string = ROOT, binPath: string = BIN, envExtra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), binPath, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, ...envExtra },
  });
}

function gitIn(repo: string, args: string[], envExtra: Record<string, string> = {}): string {
  const r = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    env: { ...process.env, ...envExtra },
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr}`);
  }
  return r.stdout.trim();
}

function initFixtureRepo(prefix: string): string {
  const repo = makeTempDir(prefix);
  gitIn(repo, ['init', '-q', '-b', 'main']);
  gitIn(repo, ['config', 'user.name', 'Test Author']);
  gitIn(repo, ['config', 'user.email', 'test-author@example.invalid']);
  gitIn(repo, ['config', 'commit.gpgsign', 'false']);
  return repo;
}

function commitFiles(
  repo: string,
  files: Record<string, string>,
  message: string,
  isoDate?: string,
): string {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  gitIn(repo, ['add', '-A']);
  const envExtra: Record<string, string> = isoDate ? { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate } : {};
  gitIn(repo, ['commit', '-q', '-m', message], envExtra);
  return gitIn(repo, ['rev-parse', 'HEAD']);
}

function worktreeCount(repo: string): number {
  const out = gitIn(repo, ['worktree', 'list', '--porcelain']);
  return out.split('\n').filter((l) => l.startsWith('worktree ')).length;
}

afterAll(() => {
  for (const dir of createdDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
});

describe('bug-mine pure classification and parsing', () => {
  test('classifyPath separates production, test, and noise files', () => {
    expect(classifyPath('src/parser.ts')).toBe('production');
    expect(classifyPath('lib/core/calc.py')).toBe('production');
    expect(classifyPath('src/parser.test.ts')).toBe('test');
    expect(classifyPath('test/helpers/util.ts')).toBe('test');
    expect(classifyPath('pkg/calc_test.go')).toBe('test');
    expect(classifyPath('tests/test_parser.py')).toBe('test');
    expect(classifyPath('README.md')).toBe('noise');
    expect(classifyPath('docs/guide.md')).toBe('noise');
    expect(classifyPath('bun.lock')).toBe('noise');
    expect(classifyPath('package-lock.json')).toBe('noise');
    expect(classifyPath('.github/workflows/ci.yml')).toBe('noise');
  });

  test('detectBugSignals catches real bug fixes and filters non-bug conventional commits', () => {
    expect(detectBugSignals('fix(parser): handle empty input', '')).toContain('conventional-fix');
    expect(detectBugSignals('Revert "Add fast path"', 'This reverts commit abc1234')).toContain('revert');
    expect(detectBugSignals('Prevent off-by-one overflow in ring buffer', '')).toContain('bug-keyword');
    expect(detectBugSignals('Handle negative count', 'Fixes #128')).toContain('issue-fix-ref');
    expect(detectBugSignals('feat: add dark mode (closes #55)', '')).toEqual([]);
    expect(detectBugSignals('docs: clarify install steps', '')).toEqual([]);
    expect(detectBugSignals('chore: update dependencies', '')).toEqual([]);
    expect(detectBugSignals('v1.2.3', '')).toEqual([]);
    expect(detectBugSignals('refactor: prevent regression in token split', '')).toContain('bug-keyword');
  });

  test('parseCommandArgv handles quotes/escapes and rejects shell injection metacharacters', () => {
    expect(parseCommandArgv('bun test "test/my file.test.ts" --timeout 5000')).toEqual([
      'bun',
      'test',
      'test/my file.test.ts',
      '--timeout',
      '5000',
    ]);
    expect(parseCommandArgv("python3 -m pytest 'tests/a b.py'")).toEqual([
      'python3',
      '-m',
      'pytest',
      'tests/a b.py',
    ]);

    for (const bad of [
      'bun test; echo pwned',
      'bun test && rm -rf /',
      'bun test | cat',
      'bun test $(whoami)',
      'bun test "$(whoami)"',
      'bun test `id`',
      'bun test > out.txt',
      'bun test\necho hi',
      'bun test "unclosed',
      '',
    ]) {
      expect(() => parseCommandArgv(bad)).toThrow();
    }
  });

  test('classifyRunFailure distinguishes compile/import errors, signal kills, ENOBUFS, and genuine test failures', () => {
    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: '(fail) parser handles empty input\n 0 pass\n 1 fail\n',
        stderr: 'TypeError: null is not an object',
      }),
    ).toBe('assertion_or_runtime');

    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: "SyntaxError: Export named 'normalize' not found in module 'src/parser.ts'",
      }),
    ).toBe('compile_or_load_error');

    // Node TAP file-level `not ok 1` paired with SyntaxError is a load error, not a test catch.
    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: "TAP version 13\nnot ok 1 - test/foo.test.mjs\n  error: SyntaxError: The requested module does not provide an export named 'x'\n",
        stderr: '',
      }),
    ).toBe('compile_or_load_error');

    // Jest CJS missing export TypeError or Test suite failed to run -> compile_or_load_error.
    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: 'FAIL test/a.test.ts\n  Test suite failed to run\n  TypeError: (0, _parser.helper) is not a function',
      }),
    ).toBe('compile_or_load_error');

    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: 'ERROR collecting tests/test_mod.py\nImportError: cannot import name foo',
        stderr: '',
      }),
    ).toBe('compile_or_load_error');

    // External signal kill (exitCode null, e.g. OOM SIGKILL) -> runner_error, never VERIFIED.
    expect(
      classifyRunFailure({
        exitCode: null,
        signal: 'SIGKILL',
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: '',
      }),
    ).toBe('runner_error');

    // Buffer overflow spawnError takes precedence over timeout.
    expect(
      classifyRunFailure({
        exitCode: null,
        signal: 'SIGKILL',
        timedOut: false,
        spawnError: 'ENOBUFS: test output exceeded 16777216 bytes (SPAWN_OUTPUT_INCOMPLETE)',
        stdout: '',
        stderr: '',
      }),
    ).toBe('runner_error');

    expect(
      classifyRunFailure({
        exitCode: null,
        timedOut: true,
        spawnError: null,
        stdout: '',
        stderr: '',
      }),
    ).toBe('timeout');
  });

  test('parseGitLogNumstatZ accepts both 40-char SHA-1 and 64-char SHA-256 object IDs', () => {
    const sha256 = 'a'.repeat(64);
    const sample = `\x1e${sha256}\x1f2026-06-01T00:00:00Z\x1ffix: sha256 repo\x1fbody\x1d\0\n3\t1\tsrc/app.ts\0`;
    const parsed = parseGitLogNumstatZ(sample);
    expect(parsed.length).toBe(1);
    expect(parsed[0]?.sha).toBe(sha256);
    expect(parsed[0]?.files[0]?.path).toBe('src/app.ts');

    const sha1 = 'b'.repeat(40);
    const nameOnlySample =
      `\x1e${sha1}\x1f2026-06-01T00:00:00Z\x1f${sha1} ${sha256}\x1fMerge branch 'side'\x1f\x1d\0` +
      `\x1e${sha256}\x1f2026-06-02T00:00:00Z\x1f${sha1}\x1ffix: sha256 repo\x1fbody\x1d\0\nsrc/a b.ts\0src/route[id].ts\0`;
    const parsedNameOnly = parseGitLogNameOnlyZ(nameOnlySample);
    expect(parsedNameOnly).toHaveLength(2);
    expect(parsedNameOnly[0]?.isMerge).toBe(true);
    expect(parsedNameOnly[0]?.files).toEqual([]);
    expect(parsedNameOnly[1]?.sha).toBe(sha256);
    expect(parsedNameOnly[1]?.isMerge).toBe(false);
    expect(parsedNameOnly[1]?.files.map((f) => f.path)).toEqual(['src/a b.ts', 'src/route[id].ts']);

    expect(parseGitLogNameOnlyZ('')).toEqual([]);
    const malformed =
      `\x1e${sha1}\x1f2026-06-01T00:00:00Z\x1fno-group-sep` +
      `\x1e${sha1}\x1f2026-06-01T00:00:00Z\x1ftoo-few\x1d\0` +
      `\x1enot-a-sha\x1f2026-06-01T00:00:00Z\x1f\x1fsubj\x1fbody\x1d\0`;
    expect(parseGitLogNameOnlyZ(malformed)).toEqual([]);

    const noParentsCrlf = `\x1e${sha1}\x1f2026-06-03T00:00:00Z\x1ffix: crlf\x1fbody\x1fpart2\x1d\0\r\nsrc/crlf.ts\0`;
    const parsedNoParents = parseGitLogNameOnlyZ(noParentsCrlf, false);
    expect(parsedNoParents).toHaveLength(1);
    expect(parsedNoParents[0]?.isMerge).toBeUndefined();
    expect(parsedNoParents[0]?.body).toBe('body\x1fpart2');
    expect(parsedNoParents[0]?.files.map((f) => f.path)).toEqual(['src/crlf.ts']);
  });

  test('isValidSinceDate accepts valid dates and relative windows while rejecting bogus dates and ref typos', () => {
    expect(isValidSinceDate('2026-01-01')).toBe(true);
    expect(isValidSinceDate('90 days ago')).toBe(true);
    expect(isValidSinceDate('yesterday')).toBe(true);
    expect(isValidSinceDate('2 weeks ago')).toBe(true);
    expect(isValidSinceDate('2.weeks.ago')).toBe(true);
    expect(isValidSinceDate('Jan 1 2026')).toBe(true);
    expect(isValidSinceDate('2026-99-99')).toBe(false);
    expect(isValidSinceDate('2026-02-30')).toBe(false);
    expect(isValidSinceDate('release-1')).toBe(false);
    expect(isValidSinceDate('mian')).toBe(false);
    expect(isValidSinceDate('nonexistent-tag-xyz')).toBe(false);
  });

  test('classifyRunFailure treats standalone CJS runtime TypeError inside a test as assertion_or_runtime', () => {
    const kind = classifyRunFailure({
      exitCode: 1,
      timedOut: false,
      spawnError: null,
      stdout: '',
      stderr: 'TypeError: (0, _mod.fn) is not a function\n    at Object.<anonymous> (test/a.test.js:4:3)',
    });
    expect(kind).toBe('assertion_or_runtime');

    // Mid-output compile/load marker past 8000 chars is classified on full output
    const bigPad = 'x'.repeat(9000);
    const midKind = classifyRunFailure({
      exitCode: 1,
      timedOut: false,
      spawnError: null,
      stdout: `${bigPad}\n# Unhandled error between tests\n${bigPad}`,
      stderr: '',
    });
    expect(midKind).toBe('compile_or_load_error');

    // Node 24 ESM missing package and Vitest missing-module load errors classify as compile_or_load_error
    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout: '',
        stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'missing-pkg' imported from /tmp/wt/src/a.mjs",
      }),
    ).toBe('compile_or_load_error');

    expect(
      classifyRunFailure({
        exitCode: 1,
        timedOut: false,
        spawnError: null,
        stdout:
          ' FAIL  test/clamp.test.ts [ test/clamp.test.ts ]\nError: Failed to load url ../src/clamp (resolved id: ../src/clamp). Does the file exist?\n Test Files  1 failed (1)',
        stderr: '',
      }),
    ).toBe('compile_or_load_error');
  });
});

describe('gstack-bug-mine mine', () => {
  test('ranks recurring buggy files highest and excludes merges, docs, lockfiles, and test-only commits', () => {
    const repo = initFixtureRepo('gstack-bm-mine-');

    const baseSha = commitFiles(
      repo,
      { 'src/parser.ts': 'export const parse = (s: string) => s;\n', 'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n' },
      'feat: initial implementation',
      '2026-01-01T10:00:00Z',
    );

    commitFiles(repo, { 'README.md': '# Fixed typo\n' }, 'fix: typo in README', '2026-01-02T10:00:00Z');
    commitFiles(repo, { 'bun.lock': '{}\n' }, 'fix: regenerate lockfile', '2026-01-03T10:00:00Z');
    commitFiles(repo, { 'test/only.test.ts': '// test\n' }, 'fix: flaky assertion in test', '2026-01-04T10:00:00Z');

    const mathFix = commitFiles(
      repo,
      { 'src/math.ts': 'export const add = (a: number, b: number) => Math.trunc(a + b);\n' },
      'fix(math): truncate floating precision drift',
      '2026-01-05T10:00:00Z',
    );

    const parserFix1 = commitFiles(
      repo,
      { 'src/parser.ts': 'export const parse = (s: string) => s.trim();\n', 'test/parser.test.ts': '// t1\n' },
      'fix(parser): trim leading whitespace',
      '2026-01-06T10:00:00Z',
    );
    const parserFix2 = commitFiles(
      repo,
      { 'src/parser.ts': 'export const parse = (s: string) => (s ?? "").trim();\n' },
      'Handle null crash regression in parser (fixes #42)',
      '2026-01-07T10:00:00Z',
    );
    const parserFix3 = commitFiles(
      repo,
      { 'src/parser.ts': 'export const parse = (s: string) => (s ?? "").trim().toLowerCase();\n', 'src/spaced file.ts': 'export const x = 1;\n' },
      'fix: normalize case bug in parser',
      '2026-01-08T10:00:00Z',
    );

    gitIn(repo, ['checkout', '-q', '-b', 'side', baseSha]);
    commitFiles(repo, { 'src/side.ts': 'export const side = 1;\n' }, 'feat: side branch', '2026-01-09T10:00:00Z');
    gitIn(repo, ['checkout', '-q', 'main']);
    gitIn(repo, ['merge', '-q', '--no-ff', 'side', '-m', 'fix: merge side branch']);

    const mined = mineBugHistory({ repo, limit: 10 });
    expect(mined.matchedBugCommits).toBe(4);
    expect(mined.candidates.map((c) => c.sha)).toContain(parserFix1);
    expect(mined.candidates.map((c) => c.sha)).toContain(parserFix2);
    expect(mined.candidates.map((c) => c.sha)).toContain(parserFix3);
    expect(mined.candidates.map((c) => c.sha)).toContain(mathFix);

    expect(mined.hotspots[0]?.file).toBe('src/parser.ts');
    expect(mined.hotspots[0]?.bugFixCount).toBe(3);
    expect(mined.candidates[0]?.productionFiles).toContain('src/parser.ts');
    expect(mined.candidates[mined.candidates.length - 1]?.sha).toBe(mathFix);

    const fix3 = mined.candidates.find((c) => c.sha === parserFix3);
    expect(fix3?.productionFiles).toContain('src/spaced file.ts');

    const mathOnly = mineBugHistory({ repo, paths: ['src/math.ts'] });
    expect(mathOnly.candidates.map((c) => c.sha)).toEqual([mathFix]);

    const sinceMath = mineBugHistory({ repo, since: mathFix });
    expect(sinceMath.window.sinceKind).toBe('ref');
    expect(sinceMath.candidates.map((c) => c.sha)).not.toContain(mathFix);
    expect(sinceMath.candidates.length).toBe(3);

    // Unrecognized --since typo fails loudly rather than silently evaluating to "now".
    expect(() => mineBugHistory({ repo, since: 'definitely-not-a-ref' })).toThrow();

    // GIT_DIR env override must not hijack --repo targeting.
    const otherRepo = initFixtureRepo('gstack-bm-other-');
    commitFiles(otherRepo, { 'src/other.ts': 'export const o = 1;\n' }, 'fix: other repo bug');
    const cli = runCli(['mine', '--repo', repo, '--limit', '2', '--json'], ROOT, BIN, {
      GIT_DIR: path.join(otherRepo, '.git'),
    });
    expect(cli.status).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.candidates.length).toBe(2);
    expect(parsed.hotspots[0].file).toBe('src/parser.ts');
  });

  test('handles empty git repositories with zero commits gracefully', () => {
    const repo = initFixtureRepo('gstack-bm-empty-');
    const cli = runCli(['mine', '--repo', repo, '--json']);
    expect(cli.status).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.scannedCommits).toBe(0);
    expect(parsed.candidates).toEqual([]);
  });
});

describe('gstack-bug-mine detect-pbt and runner inference', () => {
  test('detects JS/TS fast-check + vitest and recommends install when missing', () => {
    const jsWithPbt = makeTempDir('gstack-bm-pbt-js-');
    fs.writeFileSync(
      path.join(jsWithPbt, 'package.json'),
      JSON.stringify({ devDependencies: { 'fast-check': '^3.22.0', vitest: '^2.0.0' } }),
    );
    fs.writeFileSync(path.join(jsWithPbt, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const r1 = detectPbt(jsWithPbt);
    expect(r1.ecosystems).toEqual(['javascript']);
    expect(r1.installed.map((l) => l.name)).toContain('fast-check');
    expect(r1.suggestedRunner).toBe('pnpm vitest run');
    expect(r1.recommendations).toEqual([]);

    // Refuses to auto-fetch vitest via npx/pnpm when node_modules/.bin/vitest is absent.
    expect(() => inferTestRunnerForFile(jsWithPbt, 'test/a.test.ts')).toThrow(/not installed locally/);

    const jsNoPbt = makeTempDir('gstack-bm-pbt-bun-');
    fs.writeFileSync(path.join(jsNoPbt, 'package.json'), JSON.stringify({ name: 'demo' }));
    fs.writeFileSync(path.join(jsNoPbt, 'bun.lock'), '{}\n');
    const r2 = detectPbt(jsNoPbt);
    expect(r2.installed).toEqual([]);
    expect(r2.suggestedRunner).toBe('bun test');
    expect(r2.recommendations[0]?.installCommand).toBe('bun add -d fast-check');
    const bunCmd = inferTestRunnerForFile(jsNoPbt, 'test/a.test.ts');
    expect(bunCmd).toContain('--no-env-file');
    expect(bunCmd[bunCmd.length - 1]).toBe('./test/a.test.ts');

    const jestDir = makeTempDir('gstack-bm-pbt-jest-');
    fs.writeFileSync(path.join(jestDir, 'package.json'), JSON.stringify({ devDependencies: { jest: '^29.0.0' } }));
    const jestBin = path.join(jestDir, 'node_modules', '.bin', process.platform === 'win32' ? 'jest.cmd' : 'jest');
    fs.mkdirSync(path.dirname(jestBin), { recursive: true });
    fs.writeFileSync(jestBin, '#!/bin/sh\nexit 0\n');
    const jestCmd = inferTestRunnerForFile(jestDir, 'test/a.test.js');
    expect(jestCmd[1]).toBe('--runTestsByPath');
    expect(jestCmd[2]).toBe('./test/a.test.js');
  });

  test('detects Python (incl. compound specs/markers), Rust, Go, Elixir, Ruby, JVM manifests', () => {
    const pyCommentDir = makeTempDir('gstack-bm-pbt-py-comment-');
    fs.writeFileSync(
      path.join(pyCommentDir, 'requirements.txt'),
      '# TODO: add hypothesis and pytest later\nrequests==2.32.0\n',
    );
    const pyComment = detectPbt(pyCommentDir);
    expect(pyComment.installed).toEqual([]);
    expect(pyComment.suggestedRunner).toBe('python3 -m unittest');

    const pyDir = makeTempDir('gstack-bm-pbt-py-');
    fs.writeFileSync(
      path.join(pyDir, 'pyproject.toml'),
      '[project.optional-dependencies]\ntest = ["pytest>=8,<9; python_version >= \'3.10\'", "hypothesis[numpy]>=6.100,<7"]\n',
    );
    const py = detectPbt(pyDir);
    expect(py.installed.map((l) => l.name)).toContain('hypothesis');
    expect(py.suggestedRunner).toBe('pytest');

    const pyReqDir = makeTempDir('gstack-bm-pbt-py-req-');
    fs.writeFileSync(path.join(pyReqDir, 'requirements-dev.txt'), 'pytest>=8,<9; python_version >= "3.10"\nhypothesis>=6.0,<7\n');
    const pyReq = detectPbt(pyReqDir);
    expect(pyReq.installed.map((l) => l.name)).toContain('hypothesis');
    expect(pyReq.suggestedRunner).toBe('pytest');

    const exDir = makeTempDir('gstack-bm-pbt-ex-');
    fs.writeFileSync(path.join(exDir, 'mix.exs'), 'defmodule Demo.MixProject do\n  def deps, do: [{:stream_data, "~> 1.1"}]\nend\n');
    expect(inferTestRunnerForFile(exDir, 'test/parser_test.exs')).toEqual(['mix', 'test', 'test/parser_test.exs']);

    const rbDir = makeTempDir('gstack-bm-pbt-rb-');
    fs.writeFileSync(path.join(rbDir, 'Gemfile'), 'gem "rspec"\ngem "rantly"\n');
    expect(inferTestRunnerForFile(rbDir, 'spec/parser_spec.rb')).toEqual(['bundle', 'exec', 'rspec', 'spec/parser_spec.rb']);

    const rsDir = makeTempDir('gstack-bm-pbt-rs-');
    fs.writeFileSync(
      path.join(rsDir, 'Cargo.toml'),
      '[package]\nname = "demo"\n[dev-dependencies]\nproptest = "1.5"\nquickcheck = { version = "1.0" }\n',
    );
    const rs = detectPbt(rsDir);
    expect(rs.installed.map((l) => l.name)).toEqual(['proptest', 'quickcheck']);
    expect(rs.suggestedRunner).toBe('cargo test');
    expect(inferTestRunnerForFile(rsDir, 'tests/prop_parser.rs')).toEqual(['cargo', 'test', '--test', 'prop_parser']);
    expect(() => inferTestRunnerForFile(rsDir, 'src/parser.rs')).toThrow(/Cannot narrow Rust tests/);

    const goDir = makeTempDir('gstack-bm-pbt-go-');
    fs.writeFileSync(
      path.join(goDir, 'go.mod'),
      'module example.com/demo\n\ngo 1.23\n\nrequire pgregory.net/rapid v1.1.0\n',
    );
    fs.mkdirSync(path.join(goDir, 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(goDir, 'pkg', 'prop_test.go'),
      'package pkg\nimport "testing"\nfunc TestPropA(t *testing.T) {}\nfunc TestPropB(t *testing.T) {}\n',
    );
    const go = detectPbt(goDir);
    expect(go.installed.map((l) => l.name)).toEqual(['rapid', 'testing/quick']);
    expect(inferTestRunnerForFile(goDir, 'pkg/prop_test.go')).toEqual([
      'go',
      'test',
      './pkg',
      '-run',
      '^(TestPropA|TestPropB)$',
    ]);

    const jvmDir = makeTempDir('gstack-bm-pbt-jvm-');
    fs.writeFileSync(
      path.join(jvmDir, 'build.gradle.kts'),
      'dependencies { testImplementation("net.jqwik:jqwik:1.9.0") }\n',
    );
    const jvm = detectPbt(jvmDir);
    expect(jvm.installed.map((l) => l.name)).toContain('jqwik');
    expect(() => inferTestRunnerForFile(jvmDir, 'src/test/java/AppTest.java')).toThrow(/Cannot infer/);
  });
});

describe('gstack-bug-mine verify', () => {
  test('VERIFIED when property test passes on HEAD and fails on reverted prod hunks (skipping test hunks)', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-ok-');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture' }));
    fs.writeFileSync(path.join(repo, 'bun.lock'), '{}\n');
    const nmSentinel = path.join(repo, 'node_modules', 'dummy-pkg', 'sentinel.txt');
    fs.mkdirSync(path.dirname(nmSentinel), { recursive: true });
    fs.writeFileSync(nmSentinel, 'keep-me\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');

    commitFiles(
      repo,
      {
        'src/clamp.ts': 'export function clamp(n: number, min: number, max: number): number {\n  if (n < min) return min;\n  if (n > max) return min; // BUG: returns min instead of max\n  return n;\n}\n',
        'test/clamp.test.ts':
          'import { expect, test } from "bun:test";\nimport { clamp } from "../src/clamp";\ntest("in range", () => { expect(clamp(5, 0, 10)).toBe(5); });\n',
      },
      'feat: initial clamp implementation',
    );

    const bugFixSha = commitFiles(
      repo,
      {
        'src/clamp.ts': 'export function clamp(n: number, min: number, max: number): number {\n  if (n < min) return min;\n  if (n > max) return max;\n  return n;\n}\n',
        'test/clamp.test.ts':
          'import { expect, test } from "bun:test";\nimport { clamp } from "../src/clamp";\ntest("clamp property bounds", () => {\n  for (let i = -20; i <= 40; i++) {\n    const r = clamp(i, 0, 10);\n    expect(r).toBeGreaterThanOrEqual(0);\n    expect(r).toBeLessThanOrEqual(10);\n    if (i > 10) expect(r).toBe(10);\n  }\n});\n',
      },
      'fix(clamp): return max when input exceeds upper bound',
    );

    // Enable hostile git config options (diff.noprefix + color.diff=always) to prove patch generation is immune.
    gitIn(repo, ['config', 'diff.noprefix', 'true']);
    gitIn(repo, ['config', 'color.diff', 'always']);

    const res = await verifyBugTest({
      repo,
      commit: bugFixSha,
      testFile: 'test/clamp.test.ts',
    });

    expect(res.verdict).toBe('VERIFIED');
    expect(res.verified).toBe(true);
    expect(res.productionFiles).toEqual(['src/clamp.ts']);
    expect(res.skippedTestFiles).toEqual(['test/clamp.test.ts']);
    expect(res.headRun?.passed).toBe(true);
    expect(res.applyResult?.applied).toBe(true);
    expect(res.revertedRun?.passed).toBe(false);
    expect(res.revertedRun?.failureKind).toBe('assertion_or_runtime');
    expect(res.worktreeCleaned).toBe(true);
    expect(worktreeCount(repo)).toBe(1);
    expect(fs.readFileSync(nmSentinel, 'utf8')).toBe('keep-me\n');

    // Absolute repo-local path in --test-cmd is rebased to the scratch worktree copy.
    const absRes = await verifyBugTest({
      repo,
      commit: bugFixSha,
      testArgv: ['bun', ...bunIsolationArgs(), 'test', path.join(repo, 'test', 'clamp.test.ts')],
    });
    expect(absRes.verdict).toBe('VERIFIED');
    expect(absRes.command[absRes.command.length - 1]).toBe('./test/clamp.test.ts');

    // Untracked brand-new test file in working tree via CLI --json.
    const untrackedTest = path.join(repo, 'test', 'clamp-prop.test.ts');
    fs.writeFileSync(
      untrackedTest,
      'import { expect, test } from "bun:test";\nimport { clamp } from "../src/clamp";\ntest("upper bound holds", () => { expect(clamp(99, 0, 10)).toBe(10); });\n',
    );
    const cli = runCli(['verify', '--repo', repo, '--commit', bugFixSha, '--test-file', 'test/clamp-prop.test.ts', '--json']);
    expect(cli.status).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.verdict).toBe('VERIFIED');
    expect(parsed.syncedTestFiles).toEqual(['test/clamp-prop.test.ts']);
    expect(worktreeCount(repo)).toBe(1);
    expect(fs.existsSync(untrackedTest)).toBe(true);
  });

  test('WEAK_TEST when vacuous test still passes after reverting the bug fix', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-weak-');
    commitFiles(
      repo,
      {
        'src/discount.ts': 'export function applyDiscount(price: number, pct: number): number {\n  return price - pct; // BUG: subtracts pct instead of percentage\n}\n',
      },
      'feat: add discount',
    );
    const fixSha = commitFiles(
      repo,
      {
        'src/discount.ts': 'export function applyDiscount(price: number, pct: number): number {\n  return price * (1 - pct / 100);\n}\n',
        'test/weak.test.ts':
          'import { expect, test } from "bun:test";\nimport { applyDiscount } from "../src/discount";\ntest("returns a number", () => {\n  expect(typeof applyDiscount(100, 10)).toBe("number");\n});\n',
      },
      'fix: compute percentage discount properly',
    );

    const cli = runCli([
      'verify',
      '--repo',
      repo,
      '--commit',
      fixSha,
      '--test-cmd',
      'bun test test/weak.test.ts',
      '--json',
    ]);
    expect(cli.status).toBe(1);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.verdict).toBe('WEAK_TEST');
    expect(parsed.verified).toBe(false);
    expect(parsed.headRun.passed).toBe(true);
    expect(parsed.revertedRun.passed).toBe(true);
    expect(parsed.worktreeCleaned).toBe(true);
    expect(worktreeCount(repo)).toBe(1);
  });

  test('APPLY_CONFLICT when later refactors drift past the historical fix hunk', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-conflict-');
    commitFiles(repo, { 'src/calc.ts': 'export function calc(x: number): number {\n  return x - 1;\n}\n' }, 'feat: calc');
    const oldFixSha = commitFiles(
      repo,
      { 'src/calc.ts': 'export function calc(x: number): number {\n  return x + 1;\n}\n' },
      'fix: add instead of subtract',
    );
    commitFiles(
      repo,
      {
        'src/calc.ts': 'export const calc = (input: number): number => {\n  const normalized = Number(input);\n  return normalized + 1;\n};\n',
        'test/calc.test.ts': 'import { expect, test } from "bun:test";\nimport { calc } from "../src/calc";\ntest("calc", () => { expect(calc(2)).toBe(3); });\n',
      },
      'refactor: rewrite calc',
    );

    const res = await verifyBugTest({
      repo,
      commit: oldFixSha,
      testArgv: ['bun', ...bunIsolationArgs(), 'test', 'test/calc.test.ts'],
    });
    expect(res.verdict).toBe('APPLY_CONFLICT');
    expect(res.applyResult?.conflict).toBe(true);
    expect(res.revertedRun).toBeNull();
    expect(res.worktreeCleaned).toBe(true);
    expect(worktreeCount(repo)).toBe(1);
  });

  test('HEAD_FAILED (with bunfig hint), REVERT_BUILD_ERROR, and runtime null-deref VERIFIED are cleanly distinguished', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-modes-');
    commitFiles(
      repo,
      {
        'bunfig.toml': '[test]\n',
        'src/nullbug.ts': 'export function firstChar(s: string | null): string {\n  return s!.slice(0, 1);\n}\n',
      },
      'feat: initial modules',
    );

    const nullFix = commitFiles(
      repo,
      {
        'src/nullbug.ts': 'export function firstChar(s: string | null): string {\n  return (s ?? "").slice(0, 1);\n}\n',
        'test/nullbug.test.ts': 'import { expect, test } from "bun:test";\nimport { firstChar } from "../src/nullbug";\ntest("null input", () => { expect(firstChar(null)).toBe(""); });\n',
        'test/broken-head.test.ts': 'import { expect, test } from "bun:test";\ntest("always fails", () => { expect(1).toBe(2); });\n',
      },
      'fix: guard null input in firstChar',
    );

    const runtimeCatch = await verifyBugTest({ repo, commit: nullFix, testFile: 'test/nullbug.test.ts' });
    expect(runtimeCatch.verdict).toBe('VERIFIED');
    expect(runtimeCatch.revertedRun?.failureKind).toBe('assertion_or_runtime');

    const headFail = await verifyBugTest({ repo, commit: nullFix, testFile: 'test/broken-head.test.ts' });
    expect(headFail.verdict).toBe('HEAD_FAILED');
    expect(headFail.reason).toContain('bunfig.toml');
    expect(headFail.revertedRun).toBeNull();
    expect(worktreeCount(repo)).toBe(1);

    const newExportFix = commitFiles(
      repo,
      {
        'src/nullbug.ts': 'export function firstChar(s: string | null): string {\n  return (s ?? "").slice(0, 1);\n}\nexport function safeLen(s: string | null): number { return (s ?? "").length; }\n',
        'test/new-export.test.ts': 'import { expect, test } from "bun:test";\nimport { safeLen } from "../src/nullbug";\ntest("safeLen", () => { expect(safeLen(null)).toBe(0); });\n',
      },
      'fix: add safeLen helper',
    );
    const buildErr = await verifyBugTest({ repo, commit: newExportFix, testFile: 'test/new-export.test.ts' });
    expect(buildErr.verdict).toBe('REVERT_BUILD_ERROR');
    expect(buildErr.verified).toBe(false);
    expect(buildErr.revertedRun?.failureKind).toBe('compile_or_load_error');
    expect(worktreeCount(repo)).toBe(1);
  }, 15_000);

  test('TIMEOUT defaults to TIMEOUT verdict and upgrades to VERIFIED with --timeout-is-failure', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-timeout-');
    commitFiles(
      repo,
      {
        'src/loop.ts': 'export function step(n: number): number {\n  let x = n;\n  while (x > 0) { /* infinite loop bug */ }\n  return x;\n}\n',
      },
      'feat: initial loop',
    );
    const loopFix = commitFiles(
      repo,
      {
        'src/loop.ts': 'export function step(n: number): number {\n  let x = n;\n  while (x > 0) { x -= 1; }\n  return x;\n}\n',
        'test/loop.test.ts': 'import { expect, test } from "bun:test";\nimport { step } from "../src/loop";\ntest("terminates", () => { expect(step(3)).toBe(0); });\n',
      },
      'fix: decrement counter to prevent infinite loop',
    );
    const timeoutRes = await verifyBugTest({ repo, commit: loopFix, testFile: 'test/loop.test.ts', timeoutSeconds: 1.5 });
    expect(timeoutRes.verdict).toBe('TIMEOUT');
    expect(worktreeCount(repo)).toBe(1);

    const timeoutVerified = await verifyBugTest({
      repo,
      commit: loopFix,
      testFile: 'test/loop.test.ts',
      timeoutSeconds: 1.5,
      timeoutIsFailure: true,
    });
    expect(timeoutVerified.verdict).toBe('VERIFIED');
    expect(worktreeCount(repo)).toBe(1);
  }, 30_000);

  test('preserves unrelated missing worktrees, isolates literal bracket paths, and blocks symlink destination overwrites', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-hardening-');
    commitFiles(
      repo,
      {
        'app/[id].ts': 'export const fmt = (id: string) => id;\n',
        'app/i.ts': 'export const iVal = 1;\n',
      },
      'feat: initial app routes',
    );

    const fixSha = commitFiles(
      repo,
      {
        'app/[id].ts': 'export const fmt = (id: string) => id.trim();\n',
        'app/i.ts': 'export const iVal = 2;\n',
        'test/bracket.test.ts':
          'import { expect, test } from "bun:test";\nimport { fmt } from "../app/[id]";\nimport { iVal } from "../app/i";\ntest("literal bracket path only", () => { expect(fmt(" x ")).toBe("x"); expect(iVal).toBe(2); });\n',
      },
      'fix: trim id route param',
    );

    // Create an unrelated second worktree whose folder is temporarily moved away.
    const sideDir = path.join(makeTempDir('gstack-bm-side-parent-'), 'side-wt');
    const movedDir = `${sideDir}-moved`;
    gitIn(repo, ['worktree', 'add', '-q', '-b', 'side-branch', sideDir]);
    fs.renameSync(sideDir, movedDir);

    const res = await verifyBugTest({ repo, commit: fixSha, testFile: 'test/bracket.test.ts' });
    expect(res.verdict).toBe('VERIFIED');
    expect(res.worktreeCleaned).toBe(true);

    // Unrelated worktree registration MUST still exist (never pruned by verify!).
    const wtList = gitIn(repo, ['worktree', 'list', '--porcelain']);
    expect(wtList).toContain('side-branch');
    fs.renameSync(movedDir, sideDir);
    gitIn(repo, ['worktree', 'remove', '--force', sideDir]);

    // Caller GIT_LITERAL_PATHSPECS=1 must not break literal bracketed diff generation.
    const litCli = runCli(
      ['verify', '--repo', repo, '--commit', fixSha, '--test-file', 'test/bracket.test.ts', '--json'],
      ROOT,
      BIN,
      { GIT_LITERAL_PATHSPECS: '1' },
    );
    expect(litCli.status).toBe(0);
    expect(JSON.parse(litCli.stdout).verdict).toBe('VERIFIED');

    // Tracked live and dangling symlinks replaced by regular test files must NOT write to external targets.
    if (process.platform !== 'win32') {
      const outsideDir = makeTempDir('gstack-bm-outside-');
      const outsideTarget = path.join(outsideDir, 'secret.txt');
      const danglingTarget = path.join(outsideDir, 'does-not-exist-yet.txt');
      fs.writeFileSync(outsideTarget, 'ORIGINAL_EXTERNAL_DATA\n');
      const linkPath = path.join(repo, 'test', 'linked.test.ts');
      const danglingPath = path.join(repo, 'test', 'dangling.test.ts');
      fs.symlinkSync(outsideTarget, linkPath);
      fs.symlinkSync(danglingTarget, danglingPath);
      gitIn(repo, ['add', 'test/linked.test.ts', 'test/dangling.test.ts']);
      gitIn(repo, ['commit', '-q', '-m', 'chore: add tracked symlinks']);

      // Replace both symlinks in working tree with real candidate test files.
      fs.unlinkSync(linkPath);
      fs.unlinkSync(danglingPath);
      const testBody =
        'import { expect, test } from "bun:test";\nimport { fmt } from "../app/[id]";\ntest("fmt", () => { expect(fmt(" a ")).toBe("a"); });\n';
      fs.writeFileSync(linkPath, testBody);
      fs.writeFileSync(danglingPath, testBody);

      const symRes = await verifyBugTest({ repo, commit: fixSha, testFile: 'test/linked.test.ts' });
      expect(symRes.verdict).toBe('VERIFIED');
      expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('ORIGINAL_EXTERNAL_DATA\n');

      const dangRes = await verifyBugTest({ repo, commit: fixSha, testFile: 'test/dangling.test.ts' });
      expect(dangRes.verdict).toBe('VERIFIED');
      expect(fs.existsSync(danglingTarget)).toBe(false);
    }
  });

  test('remaps workspace node_modules symlinks into scratch worktree and keeps cache writes out of repoRoot', async () => {
    if (process.platform === 'win32') return;
    const repo = initFixtureRepo('gstack-bm-verify-ws-');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    commitFiles(
      repo,
      {
        'packages/core/index.ts': 'export const twice = (n: number) => n + 1; // BUG\n',
      },
      'feat: core package',
    );
    const fixSha = commitFiles(
      repo,
      {
        'packages/core/index.ts': 'export const twice = (n: number) => n * 2;\n',
        'test/ws.test.ts':
          'import { expect, test } from "bun:test";\nimport * as fs from "node:fs";\nimport * as path from "node:path";\nimport { twice } from "@demo/core";\ntest("workspace package uses reverted worktree", () => {\n  fs.mkdirSync(path.join(process.cwd(), "node_modules", ".cache"), { recursive: true });\n  fs.writeFileSync(path.join(process.cwd(), "node_modules", ".cache", "probe.txt"), "cache");\n  expect(twice(5)).toBe(10);\n});\n',
      },
      'fix: double input in @demo/core',
    );

    // Simulate a workspace symlink node_modules/@demo/core -> ../../packages/core.
    const scopeDir = path.join(repo, 'node_modules', '@demo');
    fs.mkdirSync(scopeDir, { recursive: true });
    fs.symlinkSync(path.join(repo, 'packages', 'core'), path.join(scopeDir, 'core'), 'dir');

    const res = await verifyBugTest({ repo, commit: fixSha, testFile: 'test/ws.test.ts' });
    expect(res.verdict).toBe('VERIFIED');
    // Cache write must NOT leak into repoRoot/node_modules/.cache!
    expect(fs.existsSync(path.join(repo, 'node_modules', '.cache', 'probe.txt'))).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });

  test('rejects shell injection in --test-cmd and flag injection in --commit', () => {
    const repo = initFixtureRepo('gstack-bm-verify-inject-');
    const marker = path.join(repo, 'pwned.txt');
    const sha = commitFiles(repo, { 'src/a.ts': 'export const a = 1;\n' }, 'feat: a');

    const badCmd = runCli([
      'verify',
      '--repo',
      repo,
      '--commit',
      sha,
      '--test-cmd',
      `bun test; touch ${marker}`,
    ]);
    expect(badCmd.status).toBe(2);
    expect(badCmd.stderr).toContain('Shell metacharacter');
    expect(fs.existsSync(marker)).toBe(false);

    const badRef = runCli(['verify', '--repo', repo, '--commit', '--all', '--test-cmd', 'bun test']);
    expect(badRef.status).toBe(2);
    expect(badRef.stderr).toContain('must not start with "-"');
  });

  test('resets worktree state between HEAD and reverted runs so side-effecting tests report WEAK_TEST', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-reset-');
    commitFiles(repo, { 'src/val.ts': 'export const val = () => 1;\n' }, 'feat: val');
    const fixSha = commitFiles(
      repo,
      {
        'src/val.ts': 'export const val = () => 2;\n',
        'test/side-effect.test.ts':
          'import { expect, test } from "bun:test";\nimport * as fs from "node:fs";\ntest("creates local dir once", () => { fs.mkdirSync("out"); expect(fs.existsSync("out")).toBe(true); });\n',
      },
      'fix: return 2 from val',
    );

    // Test creates local "out" dir and never imports src/val.ts; must NOT earn false VERIFIED.
    const res = await verifyBugTest({ repo, commit: fixSha, testFile: 'test/side-effect.test.ts' });
    expect(res.verdict).toBe('WEAK_TEST');
    expect(res.verified).toBe(false);
    expect(res.headRun?.passed).toBe(true);
    expect(res.revertedRun?.passed).toBe(true);
    expect(res.worktreeCleaned).toBe(true);
  });

  test('preserves POSIX literal backslash filenames without unlinking outside scratch worktree', async () => {
    if (process.platform === 'win32') return;
    const repo = initFixtureRepo('gstack-bm-verify-bslash-');
    // Plant a symlink sentinel under a per-test temp dir (never touching shared os.tmpdir() names).
    const guardDir = makeTempDir('gstack-bm-bslash-guard-');
    const tmpTarget = path.join(guardDir, 'victim.txt');
    const tmpLink = path.join(guardDir, 'link.test.sh');
    fs.writeFileSync(tmpTarget, 'DO_NOT_UNLINK\n');
    fs.symlinkSync(tmpTarget, tmpLink);

    commitFiles(repo, { 'src/calc.ts': 'export const STATUS = "BUGGY";\n' }, 'feat: calc');
    const fixSha = commitFiles(
      repo,
      { 'src/calc.ts': 'export const STATUS = "FIXED";\n' },
      'fix: mark calc as FIXED',
    );

    const weirdName = `test/a\\..\\..\\..\\..\\${path.basename(guardDir)}\\link.test.sh`;
    const weirdPath = path.join(repo, weirdName);
    fs.mkdirSync(path.dirname(weirdPath), { recursive: true });
    fs.writeFileSync(weirdPath, '#!/bin/sh\ngrep -q FIXED src/calc.ts\n');

    const res = await verifyBugTest({
      repo,
      commit: fixSha,
      testArgv: ['sh', `./${weirdName}`],
    });
    expect(res.verdict).toBe('VERIFIED');
    expect(res.syncedTestFiles).toEqual([weirdName]);
    expect(fs.lstatSync(tmpLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(tmpTarget, 'utf8')).toBe('DO_NOT_UNLINK\n');

    // Traversal-depth collision: 3 "..\" segments would reach guardDir/link.test.sh if backslashes were normalized.
    const collisionName = `test/a\\..\\..\\..\\${path.basename(guardDir)}\\link.test.sh`;
    const collisionPath = path.join(repo, collisionName);
    fs.writeFileSync(collisionPath, '#!/bin/sh\ngrep -q FIXED src/calc.ts\n');
    expect(realpathSyncSafe(collisionPath)).toBe(path.join(realpathSyncSafe(repo), collisionName));
    const resCollision = await verifyBugTest({
      repo,
      commit: fixSha,
      testFile: collisionName,
      testArgv: ['sh', collisionPath],
    });
    expect(resCollision.verdict).toBe('VERIFIED');
    expect(resCollision.syncedTestFiles).toEqual([collisionName]);
    expect(fs.lstatSync(tmpLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(tmpTarget, 'utf8')).toBe('DO_NOT_UNLINK\n');

    // Direct realpathSyncSafe checks for POSIX backslash symlinks, loops, and ENOTDIR.
    const symToBslash = path.join(repo, 'test', 'sym\\bslash.sh');
    fs.symlinkSync(path.basename(collisionPath), symToBslash);
    expect(realpathSyncSafe(symToBslash)).toBe(path.join(realpathSyncSafe(repo), collisionName));
    const loopA = path.join(guardDir, 'loop\\a');
    const loopB = path.join(guardDir, 'loop\\b');
    fs.symlinkSync('loop\\b', loopA);
    fs.symlinkSync('loop\\a', loopB);
    expect(() => realpathSyncSafe(loopA)).toThrow(/ELOOP/);
    expect(() => realpathSyncSafe(`${collisionPath}/..`)).toThrow(/ENOTDIR/);
    expect(() => realpathSyncSafe(`${collisionPath}/`)).toThrow(/ENOTDIR/);

    const rootDotDotName = '..\\..\\root-keep.test.sh';
    fs.writeFileSync(path.join(repo, rootDotDotName), '#!/bin/sh\ngrep -q FIXED src/calc.ts\n');
    const res2 = await verifyBugTest({
      repo,
      commit: fixSha,
      testArgv: ['sh', `./${rootDotDotName}`],
    });
    expect(res2.verdict).toBe('VERIFIED');
    expect(res2.syncedTestFiles).toEqual([rootDotDotName]);
    expect(worktreeCount(repo)).toBe(1);
  });

  test('reaps detached worker children on normal exit and prepends worktree src/ to PYTHONPATH', async () => {
    const wtFake = makeTempDir('gstack-bm-pypath-');
    fs.mkdirSync(path.join(wtFake, 'src'), { recursive: true });
    const pyPath = buildWorktreePythonPath(wtFake, '/existing/site-packages');
    expect(pyPath.split(path.delimiter)).toEqual([path.join(wtFake, 'src'), wtFake, '/existing/site-packages']);

    if (process.platform === 'win32') return;
    const repo = initFixtureRepo('gstack-bm-verify-reap-');
    const pidFile = path.join(makeTempDir('gstack-bm-pid-'), 'bg.pid');
    commitFiles(repo, { 'src/x.ts': 'export const x = 1;\n' }, 'feat: x');
    const fixSha = commitFiles(repo, { 'src/x.ts': 'export const x = 2;\n' }, 'fix: x=2');

    // Command spawns a detached-stdio background sleep, records its PID, and exits 0 immediately.
    const res = await verifyBugTest({
      repo,
      commit: fixSha,
      testArgv: ['sh', '-c', `(sleep 30 >/dev/null 2>&1 & echo $! >> "${pidFile}"); exit 0`],
      timeoutSeconds: 2,
    });
    expect(res.verdict).toBe('WEAK_TEST');
    expect(res.headRun?.timedOut).toBe(false);
    const bgPids = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
    expect(bgPids.length).toBeGreaterThanOrEqual(2);
    for (const bgPid of bgPids) {
      expect(Number.isInteger(bgPid) && bgPid > 0).toBe(true);
    }
    const deadline = Date.now() + 2_000;
    try {
      for (const bgPid of bgPids) {
        let alive = true;
        while (Date.now() < deadline) {
          try {
            process.kill(bgPid, 0);
          } catch {
            alive = false;
            break;
          }
          await Bun.sleep(25);
        }
        expect(alive).toBe(false);
      }
    } finally {
      for (const bgPid of bgPids) {
        try { process.kill(bgPid, 'SIGKILL'); } catch {}
      }
    }
  }, 15_000);

  test('covers early-exit verdicts (NO_PARENT_COMMIT, MERGE_COMMIT, NO_PROD_CHANGES, RUNNER_ERROR) and large JSON stdout drain', async () => {
    const repo = initFixtureRepo('gstack-bm-verify-early-');
    const rootSha = commitFiles(repo, { 'src/a.ts': 'export const a = 1;\n' }, 'feat: root');

    const noParent = await verifyBugTest({ repo, commit: rootSha, testArgv: ['bun', 'test'] });
    expect(noParent.verdict).toBe('NO_PARENT_COMMIT');
    expect(noParent.worktreeCleaned).toBe(true);

    const docOnlySha = commitFiles(repo, { 'README.md': '# updated\n' }, 'docs: update readme');
    const noProd = await verifyBugTest({ repo, commit: docOnlySha, testArgv: ['bun', 'test'] });
    expect(noProd.verdict).toBe('NO_PROD_CHANGES');
    expect(noProd.worktreeCleaned).toBe(true);

    gitIn(repo, ['checkout', '-q', '-b', 'branch-a', rootSha]);
    commitFiles(repo, { 'src/b.ts': 'export const b = 1;\n' }, 'feat: b');
    gitIn(repo, ['checkout', '-q', 'main']);
    gitIn(repo, ['merge', '-q', '--no-ff', 'branch-a', '-m', 'merge branch-a']);
    const mergeSha = gitIn(repo, ['rev-parse', 'HEAD']);
    const mergeRes = await verifyBugTest({ repo, commit: mergeSha, testArgv: ['bun', 'test'] });
    expect(mergeRes.verdict).toBe('MERGE_COMMIT');
    expect(mergeRes.worktreeCleaned).toBe(true);

    const prodFixSha = commitFiles(repo, { 'src/a.ts': 'export const a = 2;\n' }, 'fix: set a to 2');
    const runnerErr = await verifyBugTest({
      repo,
      commit: prodFixSha,
      testArgv: ['definitely-nonexistent-binary-gstack-bm-xyz'],
    });
    expect(runnerErr.verdict).toBe('RUNNER_ERROR');
    expect(runnerErr.worktreeCleaned).toBe(true);

    // Large mine --json output (>100 KiB) must drain completely without truncation via process.exitCode.
    const bigRepo = initFixtureRepo('gstack-bm-big-stdout-');
    const longMsg = 'fix: handle edge case ' + 'detail-'.repeat(400);
    for (let i = 0; i < 40; i++) {
      commitFiles(bigRepo, { [`src/f${i}.ts`]: `export const v${i} = ${i};\n` }, `${longMsg} #${i}`);
    }
    const bigRun = runCli(['mine', '--repo', bigRepo, '--limit', '40', '--json']);
    expect(bigRun.status).toBe(0);
    expect(bigRun.stdout.length).toBeGreaterThan(100_000);
    const parsed = JSON.parse(bigRun.stdout);
    expect(parsed.candidates.length).toBe(40);
  }, 30_000);
});

describe('gstack-bug-mine --no-install isolated zero-dependency smoke test', () => {
  test('runs mine, detect-pbt, and verify with zero node_modules and zero third-party packages', () => {
    const isolated = makeTempDir('gstack-bm-noinstall-');
    const isoBinDir = path.join(isolated, 'bin');
    const isoLibDir = path.join(isolated, 'lib');
    fs.mkdirSync(isoBinDir, { recursive: true });
    fs.mkdirSync(isoLibDir, { recursive: true });

    fs.copyFileSync(BIN, path.join(isoBinDir, 'gstack-bug-mine'));
    for (const file of [
      'bug-mine.ts',
      'bug-mine-classify.ts',
      'bug-mine-concentrate.ts',
      'bug-mine-git.ts',
      'bug-mine-pbt.ts',
      'bug-mine-verify.ts',
      'bug-mine-worktree.ts',
      'bun-isolation.ts',
      'spawn-sync.ts',
    ]) {
      fs.copyFileSync(path.join(ROOT, 'lib', file), path.join(isoLibDir, file));
    }

    expect(fs.existsSync(path.join(isolated, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(isolated, 'package.json'))).toBe(false);

    const isoBin = path.join(isoBinDir, 'gstack-bug-mine');

    const helpRun = runCli(['--help'], isolated, isoBin);
    expect(helpRun.status).toBe(0);
    expect(helpRun.stdout).toContain('gstack-bug-mine');

    const fixtureRepo = initFixtureRepo('gstack-bm-noinstall-repo-');
    fs.writeFileSync(path.join(fixtureRepo, 'package.json'), JSON.stringify({ devDependencies: { 'fast-check': '^3.0.0' } }));
    fs.writeFileSync(path.join(fixtureRepo, 'bun.lock'), '{}\n');
    commitFiles(fixtureRepo, { 'src/sum.ts': 'export const sum = (a: number, b: number) => a - b;\n' }, 'feat: sum');
    const fixSha = commitFiles(
      fixtureRepo,
      {
        'src/sum.ts': 'export const sum = (a: number, b: number) => a + b;\n',
        'test/sum.test.ts': 'import { expect, test } from "bun:test";\nimport { sum } from "../src/sum";\ntest("commutative sum", () => { expect(sum(2, 3)).toBe(5); expect(sum(3, 2)).toBe(5); });\n',
      },
      'fix: add instead of subtract in sum',
    );

    const mineRun = runCli(['mine', '--repo', fixtureRepo, '--json'], isolated, isoBin);
    expect(mineRun.status).toBe(0);
    expect(JSON.parse(mineRun.stdout).candidates[0].sha).toBe(fixSha);

    const concRun = runCli(['concentrate', '--repo', fixtureRepo, '--json'], isolated, isoBin);
    expect(concRun.status).toBe(0);
    expect(JSON.parse(concRun.stdout).analysis.abstainReason).toBe('low_commit_sample');

    const pbtRun = runCli(['detect-pbt', '--repo', fixtureRepo, '--json'], isolated, isoBin);
    expect(pbtRun.status).toBe(0);
    expect(JSON.parse(pbtRun.stdout).installed[0].name).toBe('fast-check');

    const verifyRun = runCli(
      ['verify', '--repo', fixtureRepo, '--commit', fixSha, '--test-file', 'test/sum.test.ts', '--json'],
      isolated,
      isoBin,
    );
    expect(verifyRun.status).toBe(0);
    expect(JSON.parse(verifyRun.stdout).verdict).toBe('VERIFIED');
  });
});

describe('gstack-bug-mine concentrate: dedup, normalization, generated-file exclusion, FIX_RATIO, and ABSTAIN', () => {
  const mkCommit = (
    idx: number,
    subject: string,
    files: string[],
    opts: { date?: string; body?: string; isMerge?: boolean } = {},
  ): RawCommit => ({
    sha: idx.toString(16).padStart(40, '0'),
    date: opts.date ?? new Date(Date.UTC(2026, 11, 1 + Math.floor(idx / 4), (idx % 4) * 4)).toISOString(),
    subject,
    body: opts.body ?? '',
    files: files.map((p) => ({ path: p, insertions: 10, deletions: 2, binary: false })),
    isMerge: opts.isMerge,
  });

  test('excludes generated docs, generated code, lockfiles, and version manifests from concentration prod files', () => {
    for (const noise of [
      'docs/context-bill.md',
      'docs/skills.md',
      'review/SKILL.md',
      'CHANGELOG.md',
      'src/core/behavior-changes.generated.ts',
      'gen/api.gen.ts',
      'proto/service.pb.go',
      'dist/index.js',
      'bun.lock',
      'VERSION',
      'package.json',
      'test/foo.test.ts',
    ]) {
      expect(isConcentrationProdFile(noise), noise).toBe(false);
    }
    for (const derivedSnapshot of [
      'scripts/query-audit-baseline.tsv',
      'scripts/warnings-baseline.tsv',
      'scripts/typecheck-test-baseline.json',
      'metrics-ratchet.json',
      'audit.snapshot.csv',
      'baselines.txt',
    ]) {
      expect(isConcentrationProdFile(derivedSnapshot), derivedSnapshot).toBe(false);
    }
    for (const legitimateSourceOrData of [
      'lib/branch-review-starts.ts',
      'bin/gstack-review-plan',
      'plugins/context-engine/lifecycle.js',
      'src/baseline.ts',
      'data/rates.tsv',
      'data/countries.csv',
      'config/routes.json',
      'db/schema.sql',
    ]) {
      expect(isConcentrationProdFile(legitimateSourceOrData), legitimateSourceOrData).toBe(true);
    }

    // Leading generated-header inspection catches machine-generated banners while preserving hand-written source.
    expect(hasGeneratedFileHeader('// Generated by build-plugin. Do not edit.\nexport const x = 1;\n')).toBe(true);
    expect(hasGeneratedFileHeader('// Generated\nexport const x = 1;\n')).toBe(true);
    expect(hasGeneratedFileHeader('#!/usr/bin/env node\n/* @generated */\nexport const x = 1;\n')).toBe(true);
    expect(hasGeneratedFileHeader('# Auto-generated file — do not modify\nKEY=1\n')).toBe(true);
    expect(hasGeneratedFileHeader('/* Generated from schema.sql */var a=1;\n')).toBe(true);

    expect(
      hasGeneratedFileHeader(
        '/**\n * Manages plugin lifecycle and handles generated payload previews.\n */\nexport function formatGenerated() { return "// Generated by build"; }\n',
      ),
    ).toBe(false);
    expect(
      hasGeneratedFileHeader('export const banner = "// Generated by build-plugin. Do not edit.";\n'),
    ).toBe(false);
  });

  test('distinguishes plain-English fixes, genuine zero defects, and unclassifiable commits', () => {
    expect(classifyCommitIntent('Fix clean-Linux Chromium readiness (#5649)', '').kind).toBe('fix');
    expect(classifyCommitIntent('Stop setup --status from failing on non-gstack skills (#5627)', '').kind).toBe('fix');
    expect(classifyCommitIntent('Keep scoped follow-up reviews from dropping exports (#5695)', '').kind).toBe('fix');
    expect(classifyCommitIntent('v1.2.3.0 fix: handle null token', '').kind).toBe('fix');
    expect(classifyCommitIntent('test(qa): add regression test', '')).toMatchObject({ kind: 'test', isDefectFix: false });
    expect(classifyCommitIntent('Add voice preview CLI (#5662)', '')).toMatchObject({ kind: 'feat', isDefectFix: false });
    expect(classifyCommitIntent('wip', '')).toMatchObject({ kind: 'unclassifiable', isClassified: false });
    expect(classifyCommitIntent('misc changes', '')).toMatchObject({ kind: 'unclassifiable', isClassified: false });

    const genuineZero = summarizeCommitIntents([
      mkCommit(1, 'feat: add parser', ['src/a.ts']),
      mkCommit(2, 'Add CLI output format', ['src/b.ts']),
      mkCommit(3, 'docs: update guide', ['docs/a.md']),
      mkCommit(4, 'Refactor helper module', ['src/a.ts']),
    ]);
    expect(genuineZero.fixRatioStatus).toBe('zero');
    expect(genuineZero.fixRatioDisplay).toBe('0% (0/4 all commits; classified=4, unclassifiable=0, merges=0)');
    expect(genuineZero.fixRatioClassifiedDisplay).toBe('0% (0/4 classified non-merge; coverage=100%, 4/4 non-merge)');

    const opaque = summarizeCommitIntents([
      mkCommit(1, 'wip', ['src/a.ts']),
      mkCommit(2, 'misc', ['src/a.ts']),
      mkCommit(3, 'stuff', ['src/b.ts']),
      mkCommit(4, 'changes', ['src/b.ts']),
    ]);
    expect(opaque.fixRatioStatus).toBe('unknown');
    expect(opaque.fixRatioDisplay).toBe('unknown (0 detected fixes of 4 all commits; classified=0, unclassifiable=4, merges=0)');
    expect(opaque.fixRatioClassifiedDisplay).toBe('unknown (0/0 classified non-merge; coverage=0%, 0/4 non-merge)');
    expect(opaque.fixRatioDisplay).not.toMatch(/^0%/);

    // Reconciliation invariant: classified + unclassifiable + merges === total; ratios are shares of the non-merge commits, with dual all-commits + classified denominators.
    const mixed = summarizeCommitIntents([
      mkCommit(1, 'Fix cache eviction crash', ['src/a.ts']),
      mkCommit(2, 'Add export flag', ['src/b.ts']),
      mkCommit(3, 'wip scratch note', ['src/b.ts']),
      mkCommit(4, 'Merge pull request #99 from org/topic', ['src/a.ts'], { isMerge: true }),
      mkCommit(5, 'Integrate release branch', ['src/a.ts'], { isMerge: true }),
    ]);
    expect(mixed.classifiedCommits + mixed.unclassifiableCommits + mixed.mergeCommits).toBe(mixed.totalCommits);
    expect(mixed.totalCommits).toBe(5);
    expect(mixed.mergeCommits).toBe(2);
    expect(mixed.classifiedCommits).toBe(2);
    expect(mixed.unclassifiableCommits).toBe(1);
    expect(mixed.classificationCoveragePercent).toBe(67);
    expect(mixed.fixRatioPercent).toBe(33);
    expect(mixed.fixRatioClassifiedPercent).toBe(50);
    expect(mixed.fixRatioDisplay).toBe('33% (1/3 all commits; classified=2, unclassifiable=1, merges=2)');
    expect(mixed.fixRatioClassifiedDisplay).toBe('50% (1/2 classified non-merge; coverage=67%, 2/3 non-merge)');

    const mergesOnly = summarizeCommitIntents([
      mkCommit(1, 'Merge branch release into main', ['src/a.ts'], { isMerge: true }),
    ]);
    expect(mergesOnly.fixRatioStatus).toBe('zero');
    expect(mergesOnly.fixRatioDisplay).toBe('0% (0/0 all commits; classified=0, unclassifiable=0, merges=1)');
    expect(mergesOnly.fixRatioClassifiedDisplay).toBe('n/a (0 non-merge commits; merges=1)');
  });

  test('dedupes shared issue refs, revert links, and 72h file-stem retry chains without collapsing prose #1/#2', () => {
    const sha1 = '1'.repeat(40);
    const commits: RawCommit[] = [
      mkCommit(1, 'fix(sync): handle rename collision (fixes #6729)', ['src/sync.ts'], { date: '2026-12-01T10:00:00Z' }),
      mkCommit(2, 'fix(sync): carry attachments on rename', ['src/sync.ts'], { date: '2026-12-05T10:00:00Z', body: 'Refs #6729' }),
      mkCommit(3, 'fix(sync): preserve tombstone on rename', ['src/sync.ts'], { date: '2026-12-10T10:00:00Z', body: 'Fixes #6729' }),
      { sha: sha1, date: '2026-12-12T10:00:00Z', subject: 'fix(auth): token cache bug', body: '', files: [{ path: 'src/auth.ts', insertions: 5, deletions: 2, binary: false }] },
      { sha: '2'.repeat(40), date: '2026-12-12T14:00:00Z', subject: 'Revert "fix(auth): token cache bug"', body: `This reverts commit ${sha1}`, files: [{ path: 'src/auth.ts', insertions: 2, deletions: 5, binary: false }] },
      mkCommit(10, 'Fix review round cap false lockout on ruled passes', ['lib/rounds.ts'], { date: '2026-12-14T02:00:00Z' }),
      mkCommit(11, 'Fix review round cap lockout on stale aborts', ['lib/rounds.ts'], { date: '2026-12-14T08:00:00Z' }),
      mkCommit(20, 'Fix UTF-8 BOM parsing crash in yaml loader', ['src/yaml.ts'], { date: '2026-12-16T10:00:00Z', body: 'Step #1: reproduce locally' }),
      mkCommit(21, 'Fix socket timeout leak in http client', ['src/http.ts'], { date: '2026-12-17T10:00:00Z', body: 'Step #1: reproduce locally' }),
    ];

    const ded = dedupeDefectIncidents(commits);
    expect(ded.rawDefectCommits).toBe(9);
    expect(ded.distinctIncidents).toBe(5);
    expect(ded.collapsedChains).toBe(3);
  });

  test('normalizes by exposure: flags true bug farm, rejects high-velocity non-bug registry and generated noise', () => {
    const commits: RawCommit[] = [];
    let id = 1;
    for (let i = 0; i < 16; i++) {
      commits.push(mkCommit(id++, `Add registry entry ${i}`, ['src/registry.ts', 'docs/context-bill.md'], {
        date: new Date(Date.UTC(2026, 11, 1 + i)).toISOString(),
      }));
    }
    commits.push(mkCommit(id++, 'Fix sorting typo in registry alpha', ['src/registry.ts'], { date: '2026-12-18T10:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix duplicate key crash in registry beta', ['src/registry.ts'], { date: '2026-12-25T10:00:00Z' }));

    commits.push(mkCommit(id++, 'Add state machine core', ['src/state-machine.ts'], { date: '2026-12-01T08:00:00Z' }));
    commits.push(mkCommit(id++, 'Refactor state machine helpers', ['src/state-machine.ts'], { date: '2026-12-02T08:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix deadlock on stale start token', ['src/state-machine.ts'], { date: '2026-12-03T10:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix memory leak in idle transition', ['src/state-machine.ts'], { date: '2026-12-08T10:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix crash when queue overflows', ['src/state-machine.ts'], { date: '2026-12-13T10:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix race condition in concurrent abort', ['src/state-machine.ts'], { date: '2026-12-18T10:00:00Z' }));
    commits.push(mkCommit(id++, 'Fix corrupted snapshot recovery', ['src/state-machine.ts'], { date: '2026-12-24T10:00:00Z' }));

    const locMap = new Map<string, number>([
      ['src/registry.ts', 400],
      ['src/state-machine.ts', 400],
    ]);
    const analysis = analyzeDefectConcentrations(commits, { fileLocMap: locMap });
    expect(analysis.status).toBe('ok');
    expect(analysis.excludedNoiseTouches).toBe(16);
    expect(analysis.files.map((f) => f.file)).toEqual(['src/state-machine.ts']);
    expect(analysis.files[0]!.distinctIncidents).toBe(5);
    expect(analysis.files[0]!.defectShare).toBeGreaterThan(0.7);
  });

  test('emits explicit ABSTAIN for shallow_history, low_commit_sample, unclassified_history, low_incident_count, and unseparated_churn', () => {
    const baseCommits = Array.from({ length: 24 }, (_, i) =>
      mkCommit(i + 1, `Add feature ${i}`, ['src/app.ts'], { date: new Date(Date.UTC(2026, 11, 1 + i)).toISOString() }),
    );

    const shallow = analyzeDefectConcentrations(baseCommits, {
      shallow: { isShallow: true, cutsIntoWindow: true, reason: 'shallow history cuts into window' },
    });
    expect(shallow.status).toBe('abstain');
    expect(shallow.abstainReason).toBe('shallow_history');

    const lowN = analyzeDefectConcentrations(baseCommits.slice(0, 10));
    expect(lowN.status).toBe('abstain');
    expect(lowN.abstainReason).toBe('low_commit_sample');

    const opaque = Array.from({ length: 22 }, (_, i) =>
      mkCommit(i + 1, `wip ${i}`, ['src/app.ts'], { date: new Date(Date.UTC(2026, 11, 1 + i)).toISOString() }),
    );
    const unclassified = analyzeDefectConcentrations(opaque);
    expect(unclassified.status).toBe('abstain');
    expect(unclassified.abstainReason).toBe('unclassified_history');
    expect(unclassified.intentSummary.fixRatioStatus).toBe('unknown');

    const lowInc = analyzeDefectConcentrations([
      ...baseCommits.slice(0, 20),
      mkCommit(30, 'Fix alpha crash', ['src/a.ts']),
      mkCommit(31, 'Fix beta crash', ['src/b.ts']),
    ]);
    expect(lowInc.status).toBe('abstain');
    expect(lowInc.abstainReason).toBe('low_incident_count');

    const churnOnly = analyzeDefectConcentrations([
      ...baseCommits.slice(0, 20),
      mkCommit(40, 'Fix null pointer in parser', ['src/app.ts'], { date: '2026-12-22T10:00:00Z' }),
      mkCommit(41, 'Fix overflow in serializer', ['src/app.ts'], { date: '2026-12-26T10:00:00Z' }),
      mkCommit(42, 'Fix deadlock in shutdown', ['src/app.ts'], { date: '2026-12-30T10:00:00Z' }),
    ]);
    expect(churnOnly.status).toBe('abstain');
    expect(churnOnly.abstainReason).toBe('unseparated_churn');
  });

  test('real git shallow clone triggers ABSTAIN (shallow_history) in concentrateBugHistory', () => {
    const originRepo = initFixtureRepo('gstack-bm-shallow-origin-');
    for (let i = 0; i < 6; i++) {
      commitFiles(
        originRepo,
        { 'src/core.ts': `export const v = ${i};\n` },
        `fix: issue ${i}`,
        `2026-12-0${i + 1}T10:00:00Z`,
      );
    }
    const shallowDir = makeTempDir('gstack-bm-shallow-clone-');
    gitIn(shallowDir, ['clone', '-q', '--depth', '2', `file://${originRepo}`, 'checkout']);
    const checkout = path.join(shallowDir, 'checkout');
    const res = concentrateBugHistory({ repo: checkout, since: '2026-12-01T00:00:00Z' });
    expect(res.shallow.isShallow).toBe(true);
    expect(res.shallow.cutsIntoWindow).toBe(true);
    expect(res.analysis.status).toBe('abstain');
    expect(res.analysis.abstainReason).toBe('shallow_history');
  });

  test('reads file LOC from git blobs at --ref rather than the checked-out working tree, and supports uncapped maxCommits: null', () => {
    const repo = initFixtureRepo('gstack-bm-ref-loc-');
    for (let i = 0; i < 16; i++) {
      commitFiles(
        repo,
        { 'src/reg.ts': `export const r = ${i};\n` },
        `Add registry entry ${i}`,
        `2026-12-${String(1 + Math.floor(i / 2)).padStart(2, '0')}T${String(9 + (i % 2) * 3).padStart(2, '0')}:00:00Z`,
      );
    }
    commitFiles(repo, { 'src/hot.ts': 'export const h = 0;\nexport const x = 1;\n' }, 'Add hot module', '2026-12-01T08:00:00Z');
    commitFiles(repo, { 'src/hot.ts': 'export const h = 1;\nexport const x = 1;\n' }, 'Fix hot module crash', '2026-12-04T08:00:00Z');
    commitFiles(repo, { 'src/hot.ts': 'export const h = 2;\nexport const x = 1;\n' }, 'Fix hot module timeout leak', '2026-12-09T08:00:00Z');
    commitFiles(repo, { 'src/hot.ts': 'export const h = 3;\nexport const x = 1;\n' }, 'Fix hot module deadlock', '2026-12-14T08:00:00Z');
    commitFiles(repo, { 'src/hot.ts': 'export const h = 4;\nexport const x = 1;\n' }, 'Fix hot module corruption', '2026-12-19T08:00:00Z');

    const baseline = concentrateBugHistory({ repo, ref: 'main', since: '2026-12-01T00:00:00Z', maxCommits: null });
    expect(baseline.window.maxCommits).toBeNull();
    expect(baseline.scannedCommits).toBe(21);
    expect(baseline.analysis.status).toBe('ok');
    expect(baseline.analysis.files[0]!.file).toBe('src/hot.ts');
    const baselineKloc = baseline.analysis.files[0]!.incidentsPerKloc;
    const baselineScore = baseline.analysis.files[0]!.score;
    expect(baselineKloc).not.toBeNull();

    // Switch to a feature branch with massive committed + uncommitted working-tree bloat and deleted files.
    gitIn(repo, ['checkout', '-q', '-b', 'feature-work']);
    const bloated = Array.from({ length: 4000 }, (_, i) => `export const pad${i} = ${i};`).join('\n') + '\n';
    commitFiles(repo, { 'src/hot.ts': bloated }, 'feat: unrelated branch expansion', '2026-12-20T08:00:00Z');
    fs.writeFileSync(path.join(repo, 'src/hot.ts'), bloated + bloated);
    fs.unlinkSync(path.join(repo, 'src/reg.ts'));

    const fromFeature = concentrateBugHistory({ repo, ref: 'main', since: '2026-12-01T00:00:00Z', maxCommits: null });
    expect(fromFeature.scannedCommits).toBe(21);
    expect(fromFeature.analysis.files[0]!.file).toBe('src/hot.ts');
    expect(fromFeature.analysis.files[0]!.incidentsPerKloc).toBe(baselineKloc);
    expect(fromFeature.analysis.files[0]!.score).toBe(baselineScore);

    // --retro CLI emits SCANNED_COMMITS and scans uncapped by default.
    const retroCli = runCli(['concentrate', '--retro', '--repo', repo, '--ref', 'main', '--since', '2026-12-01T00:00:00Z']);
    expect(retroCli.status).toBe(0);
    expect(retroCli.stdout).toMatch(/^SCANNED_COMMITS: 21$/m);
  });

  test('excludes generated-header JS bundles and accounting baseline TSVs at --ref while keeping hand-written JS and data sources', () => {
    const repo = initFixtureRepo('gstack-bm-derived-crossrepo-');
    const genHeader = '// Generated by bundle-plugin. Do not edit.\n';
    const handHeader = '/**\n * Source lifecycle manager (handles generated payload caching).\n */\n';

    // 16 feature commits touching legitimate data + hand-written JS + generated bundle + accounting baseline TSVs.
    for (let i = 0; i < 16; i++) {
      const day = String(1 + Math.floor(i / 2)).padStart(2, '0');
      const hr = String(9 + (i % 2) * 3).padStart(2, '0');
      commitFiles(
        repo,
        {
          'plugins/context-engine/index.js': `${genHeader}export const bundleRev = ${i};\n`,
          'scripts/query-audit-baseline.tsv': `file\tcount\nsrc/a.js\t${i}\n`,
          'scripts/warnings-baseline.tsv': `file\tcount\nsrc/b.js\t${i}\n`,
          'data/rates.tsv': `code\trate\nUSD\t1.${i}\n`,
        },
        `Add catalog item ${i}`,
        `2026-12-${day}T${hr}:00:00Z`,
      );
    }

    // 6 distinct bug fixes touching generated bundle + baseline TSVs alongside real hand-written JS lifecycle source.
    commitFiles(
      repo,
      {
        'plugins/context-engine/lifecycle.js': `${handHeader}export const v = 0;\n`,
        'plugins/context-engine/maintenance.js': 'export const m = 0;\n',
      },
      'Add lifecycle and maintenance modules',
      '2026-12-01T08:00:00Z',
    );
    const fixes: Array<[string, string]> = [
      ['2026-12-02T14:00:00Z', 'Fix lifecycle teardown deadlock on closed handles'],
      ['2026-12-06T14:00:00Z', 'Fix lifecycle crash when cache eviction races init'],
      ['2026-12-10T14:00:00Z', 'Fix lifecycle memory leak on repeated reconnect'],
      ['2026-12-14T14:00:00Z', 'Fix lifecycle timeout corruption in shutdown queue'],
      ['2026-12-18T14:00:00Z', 'Fix lifecycle stale lock after unexpected abort'],
    ];
    fixes.forEach(([date, msg], idx) => {
      commitFiles(
        repo,
        {
          'plugins/context-engine/index.js': `${genHeader}export const bundleRev = ${100 + idx};\n`,
          'scripts/query-audit-baseline.tsv': `file\tcount\nsrc/a.js\t${100 + idx}\n`,
          'scripts/warnings-baseline.tsv': `file\tcount\nsrc/b.js\t${100 + idx}\n`,
          'plugins/context-engine/lifecycle.js': `${handHeader}export const v = ${idx + 1};\n`,
          'plugins/context-engine/maintenance.js': `export const m = ${idx + 1};\n`,
        },
        msg,
        date,
      );
    });

    // Even if the working tree strips the generated banner locally, --ref main still reads the committed generated blob.
    fs.writeFileSync(path.join(repo, 'plugins/context-engine/index.js'), 'export const localUncommittedEdit = 1;\n');

    const res = concentrateBugHistory({ repo, ref: 'main', since: '2026-12-01T00:00:00Z', maxCommits: null });
    expect(res.analysis.status).toBe('ok');
    const rankedFiles = res.analysis.files.map((f) => f.file);
    expect(rankedFiles).toContain('plugins/context-engine/lifecycle.js');
    expect(rankedFiles).toContain('plugins/context-engine/maintenance.js');
    expect(rankedFiles).not.toContain('plugins/context-engine/index.js');
    expect(rankedFiles).not.toContain('scripts/query-audit-baseline.tsv');
    expect(rankedFiles).not.toContain('scripts/warnings-baseline.tsv');
  });

  test('avoids false-positive defect classification on non-fix noun phrases, regression suites, and squash bullets', () => {
    const nonFixes: Array<[string, string, 'feat' | 'refactor']> = [
      ['Surface recurring defect concentrations and transparent fix ratios in /retro', '', 'feat'],
      ['Remove forced-dissent rhetoric and fixed issue quota from review skill (#5711)', '', 'refactor'],
      ['Add opt-in fast targeted behavioral regression suite and runner (#5693)', '', 'feat'],
      ['Add advisory review convergence guidance', '* fix: handle stale lock during branch work\nReview-Finding: p1/r#1', 'feat'],
      ['Consolidate finding classification into one source of truth', '* fix(parser): clean up edge case\nFixes #1234', 'refactor'],
      ['Harden cross-branch continuity guards', 'Includes regression tests for renamed branches.', 'feat'],
      ['Report non-scoring runs and failure causes in weekly report', 'Tracks failure rates and regression suite timing.', 'feat'],
    ];
    for (const [subj, body, expectedKind] of nonFixes) {
      const intent = classifyCommitIntent(subj, body);
      expect(intent.isDefectFix).toBe(false);
      expect(intent.kind).toBe(expectedKind);
    }

    expect(classifyCommitIntent('Fix Windows argument list too long in hook (#5631)', '')).toMatchObject({
      kind: 'fix',
      isDefectFix: true,
    });
    expect(classifyCommitIntent('Fix checks failing on stale cache', '')).toMatchObject({
      kind: 'fix',
      isDefectFix: true,
    });
    expect(classifyCommitIntent('Fixed timeouts in worker pool', '')).toMatchObject({
      kind: 'fix',
      isDefectFix: true,
    });
    expect(classifyCommitIntent('Fixed issues with login flow', '')).toMatchObject({
      kind: 'fix',
      isDefectFix: true,
    });
    expect(classifyCommitIntent('Fixed 500 errors on login', '')).toMatchObject({
      kind: 'fix',
      isDefectFix: true,
    });
    expect(isConcentrationProdFile('deps.lock.json')).toBe(false);
  });

  test('dedupe uses exact paired-quote revert matching and caps 72h follow-up chains at 14 days', () => {
    const revertCommits: RawCommit[] = [
      mkCommit(1, "fix: don't crash on empty auth token (#401)", ['src/auth.ts'], { date: '2026-12-01T10:00:00Z' }),
      mkCommit(2, 'Revert "fix: don\'t crash on empty auth token (#401)"', ['src/auth.ts'], { date: '2026-12-01T12:00:00Z' }),
      mkCommit(3, 'fix: handle socket timeout in http client', ['src/http.ts'], { date: '2026-12-05T10:00:00Z' }),
      mkCommit(4, 'fix: prevent null dereference in parser', ['src/parser.ts'], { date: '2026-12-09T10:00:00Z' }),
    ];
    const revertDed = dedupeDefectIncidents(revertCommits);
    expect(revertDed.rawDefectCommits).toBe(4);
    expect(revertDed.distinctIncidents).toBe(3);
    expect(revertDed.collapsedChains).toBe(1);

    const snowball: RawCommit[] = Array.from({ length: 8 }, (_, idx) => {
      const ts = Date.UTC(2026, 11, 1, 0, 0, 0) + idx * 60 * 3600 * 1000;
      return mkCommit(10 + idx, `Fix cache eviction stall in worker pool variant ${idx}`, ['src/pool.ts'], {
        date: new Date(ts).toISOString(),
      });
    });
    const chainDed = dedupeDefectIncidents(snowball);
    expect(chainDed.rawDefectCommits).toBe(8);
    expect(chainDed.distinctIncidents).toBeGreaterThanOrEqual(2);
  });

  test('omits GIT_NO_LAZY_FETCH from buildCleanGitEnv, fails closed on unreadable/empty shallow state, and handles bracket paths', () => {
    expect(buildCleanGitEnv({}).GIT_NO_LAZY_FETCH).toBeUndefined();

    const nonGit = makeTempDir('gstack-bm-nongit-');
    const badShallow = readShallowHistoryState(nonGit, 'HEAD', 0);
    expect(badShallow.isShallow).toBe(true);
    expect(badShallow.cutsIntoWindow).toBe(true);

    const originRepo = initFixtureRepo('gstack-bm-empty-shallow-src-');
    commitFiles(originRepo, { 'src/a.ts': 'export const a = 1;\n' }, 'fix: init', '2026-12-01T10:00:00Z');
    commitFiles(originRepo, { 'src/a.ts': 'export const a = 2;\n' }, 'fix: two', '2026-12-02T10:00:00Z');
    const shallowParent = makeTempDir('gstack-bm-empty-shallow-dst-');
    gitIn(shallowParent, ['clone', '-q', '--depth', '1', `file://${originRepo}`, 'checkout']);
    const checkout = path.join(shallowParent, 'checkout');
    fs.writeFileSync(path.join(checkout, '.git', 'shallow'), '');
    const emptyShallow = readShallowHistoryState(checkout, 'HEAD', 0);
    expect(emptyShallow.isShallow).toBe(true);
    expect(emptyShallow.cutsIntoWindow).toBe(true);

    const bracketRepo = initFixtureRepo('gstack-bm-bracket-path-');
    for (let i = 0; i < 16; i++) {
      commitFiles(
        bracketRepo,
        { 'src/other.ts': `export const o = ${i};\n` },
        `Add feature ${i}`,
        `2026-12-${String(1 + Math.floor(i / 2)).padStart(2, '0')}T${String(9 + (i % 2) * 3).padStart(2, '0')}:00:00Z`,
      );
    }
    commitFiles(bracketRepo, { 'src/route[id].ts': 'export const r = 0;\n' }, 'Add bracket route', '2026-12-01T08:00:00Z');
    commitFiles(bracketRepo, { 'src/route[id].ts': 'export const r = 1;\n' }, 'Fix route crash', '2026-12-05T08:00:00Z');
    commitFiles(bracketRepo, { 'src/route[id].ts': 'export const r = 2;\n' }, 'Fix route deadlock', '2026-12-10T08:00:00Z');
    commitFiles(bracketRepo, { 'src/route[id].ts': 'export const r = 3;\n' }, 'Fix route leak', '2026-12-15T08:00:00Z');
    commitFiles(bracketRepo, { 'src/route[id].ts': 'export const r = 4;\n' }, 'Fix route corruption', '2026-12-20T08:00:00Z');
    const brRes = concentrateBugHistory({ repo: bracketRepo, ref: 'main', since: '2026-12-01T00:00:00Z', maxCommits: null });
    expect(brRes.analysis.status).toBe('ok');
    expect(brRes.analysis.files[0]!.file).toBe('src/route[id].ts');
    expect(brRes.analysis.files[0]!.loc).toBe(1);
  });

  test('formatConcentrationTable, formatRetroConcentration sanitization, and --since-epoch/--until-epoch validation', () => {
    const commits: RawCommit[] = [
      ...Array.from({ length: 16 }, (_, i) =>
        mkCommit(i + 1, `Add entry ${i}`, ['src/reg.ts'], { date: new Date(Date.UTC(2026, 11, 1 + i)).toISOString() }),
      ),
      mkCommit(20, 'Fix crash in pipe path', ['src/a|b\nc.ts'], { date: '2026-12-02T10:00:00Z' }),
      mkCommit(21, 'Fix deadlock in pipe path', ['src/a|b\nc.ts'], { date: '2026-12-07T10:00:00Z' }),
      mkCommit(22, 'Fix memory leak in pipe path', ['src/a|b\nc.ts'], { date: '2026-12-12T10:00:00Z' }),
      mkCommit(23, 'Fix timeout corruption in pipe path', ['src/a|b\nc.ts'], { date: '2026-12-17T10:00:00Z' }),
    ];
    const okAnalysis = analyzeDefectConcentrations(commits, { fileLocMap: new Map([['src/a|b\nc.ts', 200]]) });
    const fakeOk = {
      repoRoot: '/tmp/fake',
      ref: 'main',
      window: { since: '2026-12-01', until: null, limit: 10, maxCommits: null, paths: [] },
      scannedCommits: commits.length,
      shallow: { isShallow: false, shallowBoundaryEpoch: null, cutsIntoWindow: false, reason: null },
      analysis: okAnalysis,
    };

    const tableOk = formatConcentrationTable(fakeOk);
    expect(tableOk).toContain('BUG_MINE_CONCENTRATE: status=ok');
    expect(tableOk).toContain('SCORE');
    expect(tableOk).toContain('INC/KLOC');
    expect(tableOk).toContain('src/a|b\nc.ts');

    const retroOk = formatRetroConcentration(fakeOk);
    const concLine = retroOk.split('\n').find((l) => l.startsWith('DEFECT_CONCENTRATION: '))!;
    expect(concLine).toBeDefined();
    expect(concLine.slice('DEFECT_CONCENTRATION: '.length).split('|')).toHaveLength(5);
    expect(concLine).toContain('src/a/b c.ts');

    const abstainAnalysis = analyzeDefectConcentrations(commits.slice(0, 5), {
      shallow: { isShallow: true, cutsIntoWindow: true, reason: 'bad|reason\nwith\rnewline' },
    });
    const fakeAbstain = { ...fakeOk, analysis: abstainAnalysis };
    const tableAbstain = formatConcentrationTable(fakeAbstain);
    expect(tableAbstain).toContain('BUG_MINE_CONCENTRATE: status=abstain');
    expect(tableAbstain).toContain('ABSTAIN (shallow_history): bad/reason with newline');
    const retroAbstain = formatRetroConcentration(fakeAbstain);
    expect(retroAbstain).toContain('DEFECT_CONCENTRATIONS: ABSTAIN (shallow_history: bad/reason with newline)');

    const missingSince = runCli(['concentrate', '--since-epoch']);
    expect(missingSince.status).not.toBe(0);
    expect(missingSince.stderr).toContain('--since-epoch requires a value');

    const missingUntil = runCli(['concentrate', '--until-epoch']);
    expect(missingUntil.status).not.toBe(0);
    expect(missingUntil.stderr).toContain('--until-epoch requires a value');
  });

  test('supports --filter=blob:none partial clones across concentrate, verify, and mine without leaking GIT_NO_LAZY_FETCH', async () => {
    const prevLazy = process.env.GIT_NO_LAZY_FETCH;
    delete process.env.GIT_NO_LAZY_FETCH;
    try {
      const remoteBare = makeTempDir('gstack-bm-partial-remote-');
      gitIn(remoteBare, ['init', '-q', '--bare', '-b', 'main']);
      gitIn(remoteBare, ['config', 'uploadpack.allowFilter', 'true']);
      gitIn(remoteBare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

      const seed = initFixtureRepo('gstack-bm-partial-seed-');
      fs.writeFileSync(path.join(seed, 'package.json'), JSON.stringify({ name: 'partial-fixture' }));
      fs.writeFileSync(path.join(seed, 'bun.lock'), '{}\n');

      for (let i = 0; i < 16; i++) {
        const day = String(1 + Math.floor(i / 2)).padStart(2, '0');
        const hr = String(9 + (i % 2) * 3).padStart(2, '0');
        commitFiles(
          seed,
          { 'src/reg.ts': `export const r = ${i};\n` },
          `Add registry entry ${i}`,
          `2026-12-${day}T${hr}:00:00Z`,
        );
      }

      const oldHelperSha = commitFiles(
        seed,
        { 'src/old-helper.ts': 'export const helper = () => 1;\n' },
        'Add legacy helper module',
        '2026-12-02T08:00:00Z',
      );
      fs.unlinkSync(path.join(seed, 'src/old-helper.ts'));
      commitFiles(
        seed,
        { 'src/new-helper.ts': 'export const helper = () => 2;\n' },
        'Refactor helper module location',
        '2026-12-03T08:00:00Z',
      );

      const clampHead = [
        'export function clamp(n: number, min: number, max: number): number {',
        '  if (n < min) return min;',
        '  if (n > max) return min; // BUG: returns min instead of max',
        '  return n;',
        '}',
        '',
      ].join('\n');
      const clampFixed = [
        'export function clamp(n: number, min: number, max: number): number {',
        '  if (n < min) return min;',
        '  if (n > max) return max;',
        '  return n;',
        '}',
        '',
      ].join('\n');

      commitFiles(
        seed,
        {
          'src/clamp.ts': `${clampHead}export const rev = 0;\n`,
          'test/clamp.test.ts':
            'import { expect, test } from "bun:test";\nimport { clamp } from "../src/clamp";\ntest("in range", () => { expect(clamp(5, 0, 10)).toBe(5); });\n',
        },
        'Add clamp utility',
        '2026-12-01T08:00:00Z',
      );
      commitFiles(seed, { 'src/clamp.ts': `${clampHead}export const rev = 1;\n` }, 'Fix clamp crash on NaN bounds', '2026-12-04T08:00:00Z');
      commitFiles(seed, { 'src/clamp.ts': `${clampHead}export const rev = 2;\n` }, 'Fix clamp overflow on negative range', '2026-12-09T08:00:00Z');
      commitFiles(seed, { 'src/clamp.ts': `${clampHead}export const rev = 3;\n` }, 'Fix clamp deadlock in batch guard', '2026-12-14T08:00:00Z');
      const bugFixSha = commitFiles(
        seed,
        {
          'src/clamp.ts': `${clampFixed}export const rev = 3;\n`,
          'test/clamp.test.ts': [
            'import { expect, test } from "bun:test";',
            'import { clamp } from "../src/clamp";',
            'test("clamp upper bound and clean env", () => {',
            '  expect(process.env.GIT_NO_LAZY_FETCH).toBeUndefined();',
            '  expect(clamp(99, 0, 10)).toBe(10);',
            '});',
            '',
          ].join('\n'),
        },
        'fix(clamp): return max when input exceeds upper bound',
        '2026-12-19T08:00:00Z',
      );

      gitIn(seed, ['checkout', '-q', '-b', 'other']);
      commitFiles(seed, { 'src/other-only.ts': 'export const onlyOther = true;\n' }, 'Add other branch helper', '2026-12-20T08:00:00Z');
      gitIn(seed, ['checkout', '-q', 'main']);

      const remoteUrl = pathToFileURL(remoteBare).href;
      gitIn(seed, ['remote', 'add', 'origin', remoteUrl]);
      gitIn(seed, ['push', '-q', 'origin', 'main', 'other']);

      const hasLocalBlob = (repoDir: string, spec: string): boolean =>
        spawnSync('git', ['cat-file', '-e', spec], {
          cwd: repoDir,
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
          env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
        }).status === 0;

      const cloneParent = makeTempDir('gstack-bm-partial-clones-');
      gitIn(cloneParent, ['clone', '-q', '--filter=blob:none', '--no-local', remoteUrl, 'partial1']);
      const partial1 = path.join(cloneParent, 'partial1');
      expect(gitIn(partial1, ['config', 'remote.origin.promisor'])).toBe('true');
      expect(hasLocalBlob(partial1, `${bugFixSha}^:src/clamp.ts`)).toBe(false);
      expect(hasLocalBlob(partial1, `${oldHelperSha}:src/old-helper.ts`)).toBe(false);
      expect(hasLocalBlob(partial1, 'origin/other:src/other-only.ts')).toBe(false);

      // 1. concentrate + --retro succeed with zero lazy blob fetches (including across renames and un-checked-out refs).
      const conc = concentrateBugHistory({ repo: partial1, ref: 'main', since: '2026-12-01T00:00:00Z', maxCommits: null });
      expect(conc.analysis.status).toBe('ok');
      expect(conc.analysis.files[0]!.file).toBe('src/clamp.ts');
      expect(conc.analysis.files[0]!.loc).not.toBeNull();

      const retroCli = runCli(['concentrate', '--retro', '--repo', partial1, '--ref', 'main', '--since', '2026-12-01T00:00:00Z']);
      expect(retroCli.status).toBe(0);
      expect(retroCli.stdout).toContain('DEFECT_CONCENTRATIONS: ok');
      expect(retroCli.stdout).toContain('DEFECT_CONCENTRATION: src/clamp.ts|');
      expect(hasLocalBlob(partial1, `${bugFixSha}^:src/clamp.ts`)).toBe(false);
      expect(hasLocalBlob(partial1, `${oldHelperSha}:src/old-helper.ts`)).toBe(false);

      // Even with log.follow=true and a single --path on a renamed file, concentrate must not lazy-fetch blobs.
      gitIn(partial1, ['config', 'log.follow', 'true']);
      const singlePathConc = concentrateBugHistory({
        repo: partial1,
        ref: 'main',
        since: '2026-12-01T00:00:00Z',
        maxCommits: null,
        paths: ['src/new-helper.ts'],
      });
      expect(singlePathConc.scannedCommits).toBe(1);
      expect(hasLocalBlob(partial1, `${oldHelperSha}:src/old-helper.ts`)).toBe(false);
      gitIn(partial1, ['config', '--unset', 'log.follow']);

      const otherConc = concentrateBugHistory({ repo: partial1, ref: 'origin/other', since: '2026-12-01T00:00:00Z', maxCommits: null });
      expect(otherConc.analysis.status).toBe('ok');
      expect(hasLocalBlob(partial1, 'origin/other:src/other-only.ts')).toBe(false);

      // 2. verify succeeds on a blobless partial clone and does not leak GIT_NO_LAZY_FETCH to user test commands.
      expect(hasLocalBlob(partial1, `${bugFixSha}^:src/clamp.ts`)).toBe(false);
      const verifyRes = await verifyBugTest({
        repo: partial1,
        commit: bugFixSha,
        testFile: 'test/clamp.test.ts',
      });
      expect(verifyRes.verdict).toBe('VERIFIED');
      expect(verifyRes.verified).toBe(true);
      expect(verifyRes.headRun?.passed).toBe(true);
      expect(verifyRes.revertedRun?.passed).toBe(false);
      expect(verifyRes.worktreeCleaned).toBe(true);
      expect(worktreeCount(partial1)).toBe(1);

      // 3. mine + CLI mine succeed on a fresh blobless partial clone.
      gitIn(cloneParent, ['clone', '-q', '--filter=blob:none', '--no-local', remoteUrl, 'partial2']);
      const partial2 = path.join(cloneParent, 'partial2');
      expect(hasLocalBlob(partial2, `${bugFixSha}^:src/clamp.ts`)).toBe(false);
      const mineRes = mineBugHistory({ repo: partial2, since: '2026-12-01T00:00:00Z' });
      expect(mineRes.matchedBugCommits).toBeGreaterThanOrEqual(4);
      expect(mineRes.candidates.some((c) => c.sha === bugFixSha)).toBe(true);
      expect(mineRes.hotspots[0]!.file).toBe('src/clamp.ts');

      const mineCli = runCli(['mine', '--repo', partial2, '--since', '2026-12-01T00:00:00Z', '--json']);
      expect(mineCli.status).toBe(0);
      expect(JSON.parse(mineCli.stdout).matchedBugCommits).toBeGreaterThanOrEqual(4);
    } finally {
      if (prevLazy === undefined) delete process.env.GIT_NO_LAZY_FETCH;
      else process.env.GIT_NO_LAZY_FETCH = prevLazy;
    }
  });
});
