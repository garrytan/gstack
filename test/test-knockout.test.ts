import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  DIFF_PATHSPECS,
  applyPythonKnockout,
  applyTsJsKnockout,
  extractPythonFunctions,
  extractTsJsFunctions,
  formatKnockoutSummary,
  parseUnifiedDiffHunks,
  resolveDiffHunks,
  runKnockout,
  type KnockoutReport,
} from '../lib/test-knockout';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-test-knockout');
const tempDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function snapshotTree(dir: string): Record<string, string> {
  const snap: Record<string, string> = {};
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur).sort()) {
      if (entry === '.git') continue;
      const full = path.join(cur, entry);
      const stat = fs.lstatSync(full);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (stat.isSymbolicLink()) snap[rel] = `symlink:${fs.readlinkSync(full)}`;
      else if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) snap[rel] = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return snap;
}

function runCli(args: string[], cwd: string) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function bunTestCmd(testRelPath: string): string {
  const bin = JSON.stringify(process.execPath);
  const iso = bunIsolationArgs().map((a) => JSON.stringify(a)).join(' ');
  return `${bin} ${iso} test ${JSON.stringify(testRelPath)}`;
}

function hasPython(): string | null {
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const res = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
    if (res.status === 0 && /Python 3\./i.test(`${res.stdout || ''}${res.stderr || ''}`)) return bin;
  }
  return null;
}

afterAll(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('extractTsJsFunctions', () => {
  test('extracts exported/top-level TS/JS functions including template arrows, trailing semicolons, and TSX while ignoring comments/strings/overloads', () => {
    const src = [
      '// function fakeInLineComment() { return 1; }',
      '/* export function fakeInBlockComment() {} */',
      'declare function ambientFn(x: number): void;',
      'export function overloaded(x: string): string;',
      'export function overloaded(x: number): number;',
      'export function overloaded(x: string | number): string | number {',
      '  const s = "export function fakeInString() {}";',
      '  const tpl = `prefix ${ { nested: 1 } } export function fakeInTpl() {}`;',
      '  const re = /function fakeInRegex\(\)/;',
      '  return typeof x === "string" ? s + tpl + re.source : x + 1;',
      '}',
      'export function trailingSemi(): string { return "x"; };',
      'export const concise = (a: number, b: number) => a + b',
      'export const greetTpl = (name: string) => `hello ${name}`;',
      'export const objReturn = (v: number): { value: number } => ({ value: v });',
      'export const typedArrow: (n: number) => number = (n) => n * 2;',
      'export async function asyncWork(x: string): Promise<{ ok: boolean }> {',
      '  return { ok: x.length > 0 };',
      '}',
      'function localHelper(x: number) { return x - 1; }',
      'export default function () { return 42; }',
    ].join('\n');

    const fns = extractTsJsFunctions(src, 'src/sample.ts', 'ts');
    expect(fns.map((f) => ({ name: f.name, exported: f.exported, bodyKind: f.bodyKind }))).toEqual([
      { name: 'overloaded', exported: true, bodyKind: 'block' },
      { name: 'trailingSemi', exported: true, bodyKind: 'block' },
      { name: 'concise', exported: true, bodyKind: 'expr' },
      { name: 'greetTpl', exported: true, bodyKind: 'expr' },
      { name: 'objReturn', exported: true, bodyKind: 'expr' },
      { name: 'typedArrow', exported: true, bodyKind: 'expr' },
      { name: 'asyncWork', exported: true, bodyKind: 'block' },
      { name: 'localHelper', exported: false, bodyKind: 'block' },
      { name: 'default', exported: true, bodyKind: 'block' },
    ]);

    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const fn of fns) {
      const out = applyTsJsKnockout(src, fn);
      expect(out).toContain('var __gstack_ko_ready = false;');
      expect(out).toContain(`__GSTACK_KNOCKOUT__:${fn.name}`);
      expect(() => transpiler.transformSync(out)).not.toThrow();
    }
  });

  test('handles TSX concise arrows and JSX apostrophes without dropping subsequent functions', () => {
    const tsx = [
      'export const Heading = () => <h1>Hello</h1>;',
      'export function Card() { return <p>Don\'t panic</p>; }',
      'export function afterApostrophe(x: number): number { return x + 1; }',
    ].join('\n');
    const fns = extractTsJsFunctions(tsx, 'src/ui.tsx', 'ts');
    expect(fns.map((f) => f.name)).toEqual(['Heading', 'Card', 'afterApostrophe']);
    const transpiler = new Bun.Transpiler({ loader: 'tsx' });
    for (const fn of fns) {
      const out = applyTsJsKnockout(tsx, fn);
      expect(() => transpiler.transformSync(out)).not.toThrow();
    }
  });

  test('computes exact endLine across template interpolations and multiline concise arrows', () => {
    const src = [
      'export function withTemplate(name: string): string {',
      '  const msg = `hello ${name}`;',
      '  const nested = `outer ${`inner ${name}`}`;',
      '  return msg + nested;',
      '}',
      '',
      'export const multilineTpl = (who: string) => `',
      '  line one ${who}',
      '  line two',
      '`;',
      '',
      'export const blockArrow = (x: number) => {',
      '  return x + 1;',
      '};',
    ].join('\n');

    const fns = extractTsJsFunctions(src, 'src/spans.ts', 'ts');
    expect(fns.map((f) => ({ name: f.name, line: f.line, endLine: f.endLine }))).toEqual([
      { name: 'withTemplate', line: 1, endLine: 5 },
      { name: 'multilineTpl', line: 7, endLine: 10 },
      { name: 'blockArrow', line: 12, endLine: 14 },
    ]);
  });
});

describe('parseUnifiedDiffHunks', () => {
  test('parses multi-hunk ranges, pure deletions, spaces, C-quoted UTF-8 paths, and ignores fake headers inside hunk payloads', () => {
    const diff = [
      'diff --git a/src/my file.ts b/src/my file.ts',
      '--- a/src/my file.ts\t',
      '+++ b/src/my file.ts\t',
      '@@ -3,0 +4,2 @@',
      '+// added line 4',
      '++++ b/fake-injected.ts',
      '@@ -12,2 +13,0 @@',
      '-const deadA = 1;',
      '-@@ -99,1 +99,1 @@',
      'diff --git a/src/top.ts b/src/top.ts',
      '--- a/src/top.ts',
      '+++ b/src/top.ts',
      '@@ -1,2 +0,0 @@',
      '-// removed header 1',
      '-// removed header 2',
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      '@@ -7 +7 @@',
      '-return 1;',
      '+return 2;',
      'diff --git a/src/gone.ts b/src/gone.ts',
      '--- a/src/gone.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-export function gone() {}',
      '-',
      '',
    ].join('\n');

    const parsed = parseUnifiedDiffHunks(diff);
    expect([...parsed.keys()]).toEqual(['src/my file.ts', 'src/top.ts', 'src/café.ts']);
    expect(parsed.get('src/my file.ts')).toEqual([
      { start: 4, end: 5 },
      { start: 13, end: 14 },
    ]);
    expect(parsed.get('src/top.ts')).toEqual([{ start: 1, end: 1 }]);
    expect(parsed.get('src/café.ts')).toEqual([{ start: 7, end: 7 }]);
  });
});

describe('bin/gstack-test-knockout end-to-end (TS/JS)', () => {
  function createTsFixture() {
    const dir = mkTmp('gstack-ko-ts-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'math.ts'), [
      'function initBase(): number {',
      '  return 10;',
      '}',
      'export const BASE = initBase();',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export const multiply = (a: number, b: number) => a * b;',
      'export const greetUnused = (who: string) => `hi ${who}`;',
      'export function tautological(x: number): number {',
      '  return x * 3;',
      '}',
      'export function uncovered(x: number): number {',
      '  return x - 1;',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'test', 'math.test.ts'), [
      "import { expect, test } from 'bun:test';",
      "import { BASE, add, multiply, greetUnused, tautological } from '../src/math';",
      "test('covered functions', () => {",
      '  expect(BASE).toBe(10);',
      '  expect(add(2, 3)).toBe(5);',
      '  expect(multiply(3, 4)).toBe(12);',
      '});',
      "test('tautological check does not execute functions', () => {",
      "  expect(typeof tautological).toBe('function');",
      "  expect(typeof greetUnused).toBe('function');",
      '});',
      '',
    ].join('\n'));
    return dir;
  }

  test('distinguishes KILLED vs SURVIVED, preserves import-time init, and never mutates the live tree', async () => {
    const dir = createTsFixture();
    const before = snapshotTree(dir);

    const report = await runKnockout({
      root: dir,
      files: ['src/math.ts'],
      cmd: bunTestCmd('test/math.test.ts'),
      timeoutMs: 30_000,
    });

    expect(report.ok).toBe(true);
    expect(report.baseline.passed).toBe(true);
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r.status]));
    expect(byName).toEqual({
      initBase: 'SURVIVED',
      add: 'KILLED',
      multiply: 'KILLED',
      greetUnused: 'SURVIVED',
      tautological: 'SURVIVED',
      uncovered: 'SURVIVED',
    });
    expect(report.summary).toEqual({ total: 6, killed: 2, survived: 4, timedOut: 0, errors: 0, truncated: 0 });
    expect(formatKnockoutSummary(report)).toContain('KNOCKOUT_SUMMARY: total=6 killed=2 survived=4 timeout=0 errors=0 truncated=0');
    expect(snapshotTree(dir)).toEqual(before);
  });

  test('remaps workspace package symlinks inside node_modules and isolates .cache writes from live tree', async () => {
    const dir = mkTmp('gstack-ko-ws-');
    fs.mkdirSync(path.join(dir, 'packages', 'core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', '@demo'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', '.cache'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@demo/core', main: './index.ts' }));
    fs.writeFileSync(path.join(dir, 'packages', 'core', 'index.ts'), 'export function triple(n: number) { return n * 3; }\n');
    fs.symlinkSync(path.join(dir, 'packages', 'core'), path.join(dir, 'node_modules', '@demo', 'core'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(dir, 'test', 'ws.test.ts'), [
      "import { expect, test } from 'bun:test';",
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      "import { triple } from '@demo/core';",
      "test('workspace import hits mutated copy and writes local cache only', () => {",
      "  fs.mkdirSync(path.join(process.cwd(), 'node_modules', '.cache'), { recursive: true });",
      "  fs.writeFileSync(path.join(process.cwd(), 'node_modules', '.cache', 'marker.txt'), 'ran');",
      '  expect(triple(4)).toBe(12);',
      '});',
      '',
    ].join('\n'));
    const before = snapshotTree(dir);

    const report = await runKnockout({
      root: dir,
      files: ['packages/core/index.ts'],
      cmd: bunTestCmd('test/ws.test.ts'),
      timeoutMs: 30_000,
    });
    expect(report.ok).toBe(true);
    expect(report.results.map((r) => [r.name, r.status])).toEqual([['triple', 'KILLED']]);
    expect(fs.existsSync(path.join(dir, 'node_modules', '.cache', 'marker.txt'))).toBe(false);
    expect(snapshotTree(dir)).toEqual(before);
  });

  test('CLI --json and --strict exit codes (1 when any survived, 0 when all killed)', () => {
    const dir = createTsFixture();
    const before = snapshotTree(dir);

    const strictFail = runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/math.test.ts'), '--json', '--strict'], dir);
    expect(strictFail.status).toBe(1);
    const parsed = JSON.parse(strictFail.stdout) as KnockoutReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.killed).toBe(2);
    expect(parsed.summary.survived).toBe(4);
    expect(snapshotTree(dir)).toEqual(before);

    fs.writeFileSync(path.join(dir, 'src', 'covered.ts'), 'export function double(n: number) { return n * 2; }\n');
    fs.writeFileSync(path.join(dir, 'test', 'covered.test.ts'), [
      "import { expect, test } from 'bun:test';",
      "import { double } from '../src/covered';",
      "test('double', () => { expect(double(4)).toBe(8); });",
      '',
    ].join('\n'));
    const strictPass = runCli(['--file', 'src/covered.ts', '--cmd', bunTestCmd('test/covered.test.ts'), '--strict'], dir);
    expect(strictPass.status).toBe(0);
    expect(strictPass.stdout).toContain('KILLED');
    expect(strictPass.stdout).toContain('survived=0');
  });

  test('fails fast on red baseline without mutating live tree or running per-function knockouts', () => {
    const dir = createTsFixture();
    fs.writeFileSync(path.join(dir, 'test', 'broken.test.ts'), [
      "import { expect, test } from 'bun:test';",
      "test('broken baseline', () => { expect(1).toBe(2); });",
      '',
    ].join('\n'));
    const before = snapshotTree(dir);

    const res = runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/broken.test.ts'), '--json'], dir);
    expect(res.status).toBe(1);
    const parsed = JSON.parse(res.stdout) as KnockoutReport;
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe('baseline_failed');
    expect(parsed.baseline.passed).toBe(false);
    expect(parsed.results).toEqual([]);
    expect(snapshotTree(dir)).toEqual(before);
  });

  test('handles CLI validation, dash-prefixed --diff rejection, TIMEOUT process cleanup, large stdout, and --max-functions truncation', async () => {
    const dir = createTsFixture();
    expect(runCli(['--help'], dir).status).toBe(0);
    expect(runCli(['--unknown-flag'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/math.ts'], dir).status).toBe(2);
    expect(runCli(['--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/missing.ts', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', '../outside.ts', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--diff', '--output=/tmp/should-not-write', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--diff-base', '--output=/tmp/should-not-write', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/math.test.ts'), '--timeout', '0'], dir).status).toBe(2);

    // Bounded timeout + process-group cleanup
    const hangDir = mkTmp('gstack-ko-hang-');
    fs.writeFileSync(path.join(hangDir, 'mod.ts'), 'export function work() { return 1; }\n');
    fs.writeFileSync(path.join(hangDir, 'check.ts'), [
      "import { work } from './mod';",
      'try { work(); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); }',
      '',
    ].join('\n'));
    const hangCmd = `${JSON.stringify(process.execPath)} ${bunIsolationArgs().map((a) => JSON.stringify(a)).join(' ')} run check.ts`;
    const hangReport = await runKnockout({ root: hangDir, files: ['mod.ts'], cmd: hangCmd, timeoutMs: 700 });
    expect(hangReport.ok).toBe(true);
    expect(hangReport.results[0]!.status).toBe('TIMEOUT');
    expect(hangReport.summary.timedOut).toBe(1);

    // Large stdout (>2 MiB) must not trigger ENOBUFS false KILLED
    const loudDir = mkTmp('gstack-ko-loud-');
    fs.writeFileSync(path.join(loudDir, 'mod.ts'), 'export function unused() { return 1; }\n');
    fs.writeFileSync(path.join(loudDir, 'loud.ts'), 'process.stdout.write("x".repeat(2_200_000));\n');
    const loudCmd = `${JSON.stringify(process.execPath)} ${bunIsolationArgs().map((a) => JSON.stringify(a)).join(' ')} run loud.ts`;
    const loudReport = await runKnockout({ root: loudDir, files: ['mod.ts'], cmd: loudCmd, timeoutMs: 15_000 });
    expect(loudReport.ok).toBe(true);
    expect(loudReport.results[0]!.status).toBe('SURVIVED');

    // --max-functions reports truncated count explicitly
    const capped = runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/math.test.ts'), '--max-functions', '2', '--json'], dir);
    expect(capped.status).toBe(0);
    const cappedReport = JSON.parse(capped.stdout) as KnockoutReport;
    expect(cappedReport.results.length).toBe(2);
    expect(cappedReport.summary.truncated).toBe(4);
  });

  test('--diff discovers changed non-test source files from both repo root and subdirectories', () => {
    const dir = createTsFixture();
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 15_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);

    const empty = runCli(['--diff', 'HEAD', '--cmd', bunTestCmd('test/math.test.ts'), '--json'], dir);
    expect(empty.status).toBe(0);
    expect((JSON.parse(empty.stdout) as KnockoutReport).files).toEqual([]);

    fs.appendFileSync(path.join(dir, 'src', 'math.ts'), 'export function extra(n: number) { return n + 5; }\n');
    fs.appendFileSync(path.join(dir, 'test', 'math.test.ts'), '// comment\n');
    const before = snapshotTree(dir);

    const diffRun = runCli(['--diff', 'HEAD', '--cmd', bunTestCmd('test/math.test.ts'), '--json'], dir);
    expect(diffRun.status).toBe(0);
    const parsed = JSON.parse(diffRun.stdout) as KnockoutReport;
    expect(parsed.files).toEqual(['src/math.ts']);
    expect(parsed.results.some((r) => r.name === 'extra' && r.status === 'SURVIVED')).toBe(true);

    // Subdirectory --root resolves paths relative to that subdirectory
    const subRun = runCli(['--root', path.join(dir, 'src'), '--diff', 'HEAD', '--cmd', 'true', '--json'], dir);
    expect(subRun.status).toBe(0);
    expect((JSON.parse(subRun.stdout) as KnockoutReport).files).toEqual(['math.ts']);
    expect(snapshotTree(dir)).toEqual(before);
  });

  test('--diff-base scopes mutations to functions intersecting diff hunks (5-fn tail edit, pure deletion, top-level-only edit, explicit files override)', async () => {
    const dir = mkTmp('gstack-ko-hunks-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 15_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };

    const baseSource = [
      '// module header',
      "import { helper } from './helper';",
      '',
      'export function fn1(x: number): number {',
      '  return x + 1;',
      '}',
      '',
      'export function fn2(x: number): number {',
      '  const unusedStep = x * 10;',
      '  return x + 2;',
      '}',
      '',
      'export function fn3(x: number): number {',
      '  return x + 3;',
      '}',
      '',
      'export function fn4(x: number): number {',
      '  return x + 4;',
      '}',
      '',
      'export function fn5(x: number): number {',
      '  const msg = `val=${x}`;',
      '  return helper(msg.length);',
      '}',
      '',
    ].join('\n');

    fs.writeFileSync(path.join(dir, 'src', 'helper.ts'), 'export function helper(n: number): number {\n  return n + 1;\n}\n');
    fs.writeFileSync(path.join(dir, 'src', 'five.ts'), baseSource);
    fs.writeFileSync(path.join(dir, 'test', 'five.test.ts'), [
      "import { expect, test } from 'bun:test';",
      "import { fn2, fn5 } from '../src/five';",
      "test('covers fn2 and fn5', () => {",
      '  expect(fn2(1)).toBe(3);',
      '  expect(fn5(5)).toBeGreaterThan(0);',
      '});',
      '',
    ].join('\n'));
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);

    // 1. Touch ONLY fn5 (at the bottom, after a template literal) — fn1..fn4 must NOT be mutated, even with maxFunctions: 2
    fs.writeFileSync(path.join(dir, 'src', 'five.ts'), baseSource.replace('return helper(msg.length);', 'return helper(msg.length) + 1;'));
    const tailReport = await runKnockout({
      root: dir,
      diffBase: 'HEAD',
      cmd: bunTestCmd('test/five.test.ts'),
      maxFunctions: 2,
      timeoutMs: 30_000,
    });
    expect(tailReport.ok).toBe(true);
    expect(tailReport.files).toEqual(['src/five.ts']);
    expect(tailReport.results.map((r) => [r.name, r.status])).toEqual([['fn5', 'KILLED']]);
    expect(tailReport.summary.truncated).toBe(0);

    // CLI --diff-base alias produces the same scoped result
    const cliAlias = runCli(['--diff-base', 'HEAD', '--cmd', bunTestCmd('test/five.test.ts'), '--json'], dir);
    expect(cliAlias.status).toBe(0);
    expect((JSON.parse(cliAlias.stdout) as KnockoutReport).results.map((r) => r.name)).toEqual(['fn5']);

    // 2. Explicit files: [...] without diffBase preserves full-file discovery (all 5 functions)
    const explicitOnly = await runKnockout({
      root: dir,
      files: ['src/five.ts'],
      cmd: bunTestCmd('test/five.test.ts'),
      timeoutMs: 30_000,
    });
    expect(explicitOnly.results.map((r) => r.name)).toEqual(['fn1', 'fn2', 'fn3', 'fn4', 'fn5']);

    // Explicit files: [...] combined with diffBase keeps full-file discovery for explicit files while filtering diff-only files
    fs.writeFileSync(path.join(dir, 'src', 'helper.ts'), '// top comment\nexport function helper(n: number): number {\n  return n + 1;\n}\n');
    const mixedReport = await runKnockout({
      root: dir,
      files: ['src/five.ts'],
      diffBase: 'HEAD',
      cmd: bunTestCmd('test/five.test.ts'),
      timeoutMs: 30_000,
    });
    expect(mixedReport.results.map((r) => r.name)).toEqual(['fn1', 'fn2', 'fn3', 'fn4', 'fn5']);
    git(['checkout', '--', 'src/helper.ts']);

    // 3. Pure-deletion hunk inside fn2 marks ONLY enclosing fn2 as touched
    fs.writeFileSync(path.join(dir, 'src', 'five.ts'), baseSource.replace('  const unusedStep = x * 10;\n', ''));
    const delHunks = resolveDiffHunks(dir, 'HEAD');
    expect(delHunks.get('src/five.ts')).toEqual([{ start: 8, end: 9 }]);
    const delReport = await runKnockout({
      root: dir,
      diffBase: 'HEAD',
      cmd: bunTestCmd('test/five.test.ts'),
      timeoutMs: 30_000,
    });
    expect(delReport.ok).toBe(true);
    expect(delReport.results.map((r) => [r.name, r.status])).toEqual([['fn2', 'KILLED']]);

    // 4. Edit ONLY top-level imports/comments -> 0 targets mutated
    fs.writeFileSync(path.join(dir, 'src', 'five.ts'), baseSource.replace('// module header', '// updated header\nconst TOP_CONST = 1;'));
    const topOnlyReport = await runKnockout({
      root: dir,
      diffBase: 'HEAD',
      cmd: bunTestCmd('test/five.test.ts'),
      timeoutMs: 30_000,
    });
    expect(topOnlyReport.ok).toBe(true);
    expect(topOnlyReport.files).toEqual(['src/five.ts']);
    expect(topOnlyReport.results).toEqual([]);
    expect(topOnlyReport.summary.total).toBe(0);

    // 5. Files marked -diff in .gitattributes and unrelated large non-source files do not drop targets or bloat diff output
    git(['checkout', '--', 'src/five.ts']);
    fs.writeFileSync(path.join(dir, '.gitattributes'), '*.js -diff\n');
    fs.writeFileSync(path.join(dir, 'src', 'attr.js'), 'export function untouched() { return 1; }\n\nexport function edited() { return 2; }\n');
    fs.writeFileSync(path.join(dir, 'data.csv'), 'header\n');
    git(['add', '.gitattributes', 'src/attr.js', 'data.csv']);
    git(['commit', '-q', '-m', 'add gitattributes and data']);
    fs.writeFileSync(path.join(dir, 'src', 'attr.js'), 'export function untouched() { return 1; }\n\nexport function edited() { return 3; }\n');
    fs.writeFileSync(path.join(dir, 'data.csv'), 'x'.repeat(200_000) + '\n');
    // Verify git itself excludes non-source CSV before language filtering
    const rawDiff = spawnSync(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '-U0', '--text', '--no-textconv', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '--diff-filter=ACMR', '--end-of-options', 'HEAD', '--', ...DIFF_PATHSPECS],
      { cwd: dir, encoding: 'utf8', timeout: 15_000 },
    );
    expect(rawDiff.status, rawDiff.stderr).toBe(0);
    expect(rawDiff.stdout).not.toContain('data.csv');
    expect(rawDiff.stdout).toContain('src/attr.js');

    const attrHunks = resolveDiffHunks(dir, 'HEAD');
    expect([...attrHunks.keys()]).toEqual(['src/attr.js']);
    expect(attrHunks.get('src/attr.js')).toEqual([{ start: 3, end: 3 }]);

    // Inherited Git pathspec env vars must not disable matching on nested files
    for (const envVar of ['GIT_LITERAL_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']) {
      const prev = process.env[envVar];
      process.env[envVar] = '1';
      try {
        const hunksWithEnv = resolveDiffHunks(dir, 'HEAD');
        expect([...hunksWithEnv.keys()], envVar).toEqual(['src/attr.js']);
        expect(hunksWithEnv.get('src/attr.js'), envVar).toEqual([{ start: 3, end: 3 }]);
      } finally {
        if (prev === undefined) delete process.env[envVar];
        else process.env[envVar] = prev;
      }
    }
  });
});

const PY_BIN = hasPython();

describe.skipIf(!PY_BIN)('bin/gstack-test-knockout end-to-end (Python)', () => {
  test('handles equal-length names without stale .pyc reuse, non-ASCII inline defs, decorated inner defs, and leaves live tree untouched', async () => {
    const dir = mkTmp('gstack-ko-py-');
    fs.writeFileSync(path.join(dir, 'calc.py'), [
      '"""Calculator module."""',
      'from __future__ import annotations',
      '',
      'def _init_scale() -> int:',
      '    return 2',
      '',
      'SCALE = _init_scale()',
      '',
      'def used(a: int, b: int) -> int:',
      '    """Add two integers."""',
      '    return a + b',
      '',
      'def idle(a: int, b: int) -> int:',
      '    """Same-length name as used (regression for stale .pyc reuse)."""',
      '    return a - b',
      '',
      'def greet(n: str = "éé") -> str: return n',
      '',
      'def outer() -> int:',
      '    @staticmethod',
      '    def inner() -> int:',
      '        return 7',
      '    return inner()',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'test_calc.py'), [
      'import unittest',
      'import calc',
      '',
      'class TestCalc(unittest.TestCase):',
      '    def test_covered(self):',
      '        self.assertEqual(calc.SCALE, 2)',
      '        self.assertEqual(calc.used(2, 3), 5)',
      '        self.assertIn("Add two", calc.used.__doc__ or "")',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'));
    const before = snapshotTree(dir);

    const report = await runKnockout({
      root: dir,
      files: ['calc.py'],
      cmd: `${PY_BIN} test_calc.py`,
      timeoutMs: 30_000,
    });

    expect(report.ok).toBe(true);
    expect(report.baseline.passed).toBe(true);
    expect(report.summary.errors).toBe(0);
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r.status]));
    expect(byName).toEqual({
      _init_scale: 'SURVIVED',
      used: 'KILLED',
      idle: 'SURVIVED',
      greet: 'SURVIVED',
      outer: 'SURVIVED',
    });
    expect(snapshotTree(dir)).toEqual(before);

    // Direct AST check for UTF-8 inline def and decorated nested def
    const extracted = extractPythonFunctions(path.join(dir, 'calc.py'), 'calc.py');
    const greetFn = extracted.find((f) => f.name === 'greet')!;
    expect(greetFn.isInline).toBe(true);
    const greetMut = applyPythonKnockout(fs.readFileSync(path.join(dir, 'calc.py'), 'utf8'), greetFn);
    expect(greetMut).toContain('return n');
    expect(greetMut).not.toContain('reif');
  });

  test('--diff-base mutates only the Python function intersecting a diff hunk', async () => {
    const dir = mkTmp('gstack-ko-py-hunks-');
    const git = (args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 15_000 });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const basePy = [
      '"""Multi-function module."""',
      '',
      'def first(x: int) -> int:',
      '    return x + 1',
      '',
      'def middle(x: int) -> int:',
      '    step = x * 2',
      '    return step + 1',
      '',
      'def last(x: int) -> int:',
      '    return x + 9',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'ops.py'), basePy);
    fs.writeFileSync(path.join(dir, 'test_ops.py'), [
      'import unittest',
      'import ops',
      '',
      'class TestOps(unittest.TestCase):',
      '    def test_middle(self):',
      '        self.assertGreater(ops.middle(3), 0)',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'));
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);

    // Edit only the middle function
    fs.writeFileSync(path.join(dir, 'ops.py'), basePy.replace('return step + 1', 'return step + 2'));
    const report = await runKnockout({
      root: dir,
      diffBase: 'HEAD',
      cmd: `${PY_BIN} test_ops.py`,
      timeoutMs: 30_000,
    });
    expect(report.ok).toBe(true);
    expect(report.files).toEqual(['ops.py']);
    expect(report.results.map((r) => [r.name, r.status])).toEqual([['middle', 'KILLED']]);

    // Pure deletion inside middle still targets only middle
    const withExtraLine = basePy.replace('    return step + 1', '    _extra = step\n    return step + 1');
    fs.writeFileSync(path.join(dir, 'ops.py'), withExtraLine);
    git(['add', 'ops.py']);
    git(['commit', '-q', '-m', 'add extra line']);
    fs.writeFileSync(path.join(dir, 'ops.py'), basePy);
    const pyDelReport = await runKnockout({
      root: dir,
      diffBase: 'HEAD',
      cmd: `${PY_BIN} test_ops.py`,
      timeoutMs: 30_000,
    });
    expect(pyDelReport.ok).toBe(true);
    expect(pyDelReport.results.map((r) => [r.name, r.status])).toEqual([['middle', 'KILLED']]);
  });
});
