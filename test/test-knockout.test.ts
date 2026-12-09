import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  applyPythonKnockout,
  applyTsJsKnockout,
  extractTsJsFunctions,
  formatKnockoutSummary,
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
      if (stat.isDirectory()) walk(full);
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
  test('extracts exported and top-level TS/JS functions while ignoring comments, strings, regexes, overloads, and declarations', () => {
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
      'export const concise = (a: number, b: number) => a + b',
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
      { name: 'concise', exported: true, bodyKind: 'expr' },
      { name: 'objReturn', exported: true, bodyKind: 'expr' },
      { name: 'typedArrow', exported: true, bodyKind: 'expr' },
      { name: 'asyncWork', exported: true, bodyKind: 'block' },
      { name: 'localHelper', exported: false, bodyKind: 'block' },
      { name: 'default', exported: true, bodyKind: 'block' },
    ]);

    // Every knocked-out variant stays syntactically valid JS/TS
    for (const fn of fns) {
      const out = applyTsJsKnockout(src, fn);
      expect(out).toContain('var __gstack_ko_ready = false;');
      expect(out).toContain(`__GSTACK_KNOCKOUT__:${fn.name}`);
      expect(out).toContain('__gstack_ko_ready = true;');
    }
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
      "import { BASE, add, multiply, tautological } from '../src/math';",
      "test('covered functions', () => {",
      '  expect(BASE).toBe(10);',
      '  expect(add(2, 3)).toBe(5);',
      '  expect(multiply(3, 4)).toBe(12);',
      '});',
      "test('tautological check does not execute function', () => {",
      "  expect(typeof tautological).toBe('function');",
      '});',
      '',
    ].join('\n'));
    return dir;
  }

  test('distinguishes KILLED vs SURVIVED, preserves import-time init, and never mutates the live tree', () => {
    const dir = createTsFixture();
    const before = snapshotTree(dir);

    const report = runKnockout({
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
      tautological: 'SURVIVED',
      uncovered: 'SURVIVED',
    });
    expect(report.summary).toEqual({ total: 5, killed: 2, survived: 3, timedOut: 0 });
    expect(formatKnockoutSummary(report)).toContain('KNOCKOUT_SUMMARY: total=5 killed=2 survived=3 timeout=0');

    // Live tree must be byte-for-byte untouched with zero stray files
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
    expect(parsed.summary.survived).toBe(3);
    expect(snapshotTree(dir)).toEqual(before);

    // Fully covered module should exit 0 under --strict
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

  test('handles CLI validation errors, path escape rejection, --max-functions, and --help', () => {
    const dir = createTsFixture();
    expect(runCli(['--help'], dir).status).toBe(0);
    expect(runCli(['--unknown-flag'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/math.ts'], dir).status).toBe(2);
    expect(runCli(['--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/missing.ts', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', '../outside.ts', '--cmd', 'true'], dir).status).toBe(2);
    expect(runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/math.test.ts'), '--timeout', '0'], dir).status).toBe(2);

    // Verify TIMEOUT classification when a knocked-out run exceeds --timeout
    const hangDir = mkTmp('gstack-ko-hang-');
    fs.writeFileSync(path.join(hangDir, 'mod.ts'), 'export function work() { return 1; }\n');
    const hangScript = path.join(hangDir, 'check.ts');
    fs.writeFileSync(hangScript, [
      "import { work } from './mod';",
      "try { work(); } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); }",
      "",
    ].join('\n'));
    const hangCmd = `${JSON.stringify(process.execPath)} ${bunIsolationArgs().map((a) => JSON.stringify(a)).join(' ')} run check.ts`;
    const hangReport = runKnockout({ root: hangDir, files: ['mod.ts'], cmd: hangCmd, timeoutMs: 800 });
    expect(hangReport.ok).toBe(true);
    expect(hangReport.results).toHaveLength(1);
    expect(hangReport.results[0]!.status).toBe('TIMEOUT');
    expect(hangReport.summary.timedOut).toBe(1);

    const capped = runCli(['--file', 'src/math.ts', '--cmd', bunTestCmd('test/math.test.ts'), '--max-functions', '2', '--json'], dir);
    expect(capped.status).toBe(0);
    expect((JSON.parse(capped.stdout) as KnockoutReport).results.length).toBe(2);
  });

  test('--diff discovers changed non-test source files and returns empty report when none changed', () => {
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

    // Clean working tree vs HEAD -> 0 files, clean exit 0
    const empty = runCli(['--diff', 'HEAD', '--cmd', bunTestCmd('test/math.test.ts'), '--json'], dir);
    expect(empty.status).toBe(0);
    expect((JSON.parse(empty.stdout) as KnockoutReport).files).toEqual([]);

    // Modify src/math.ts and test/math.test.ts -> only src/math.ts is selected
    fs.appendFileSync(path.join(dir, 'src', 'math.ts'), 'export function extra(n: number) { return n + 5; }\n');
    fs.appendFileSync(path.join(dir, 'test', 'math.test.ts'), '// comment\n');
    const before = snapshotTree(dir);

    const diffRun = runCli(['--diff', 'HEAD', '--cmd', bunTestCmd('test/math.test.ts'), '--json'], dir);
    expect(diffRun.status).toBe(0);
    const parsed = JSON.parse(diffRun.stdout) as KnockoutReport;
    expect(parsed.files).toEqual(['src/math.ts']);
    expect(parsed.results.some((r) => r.name === 'extra' && r.status === 'SURVIVED')).toBe(true);
    expect(snapshotTree(dir)).toEqual(before);
  });
});

const PY_BIN = hasPython();

describe.skipIf(!PY_BIN)('bin/gstack-test-knockout end-to-end (Python)', () => {
  test('handles from __future__, docstrings, inline defs, and distinguishes KILLED vs SURVIVED without mutating live tree', () => {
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
      'def add(a: int, b: int) -> int:',
      '    """Add two integers."""',
      '    return a + b',
      '',
      'def square(x: int) -> int: return x * x',
      '',
      'def unused(x: int) -> int:',
      '    return x - 1',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'test_calc.py'), [
      'import unittest',
      'import calc',
      '',
      'class TestCalc(unittest.TestCase):',
      '    def test_covered(self):',
      '        self.assertEqual(calc.SCALE, 2)',
      '        self.assertEqual(calc.add(2, 3), 5)',
      '        self.assertIn("Add two", calc.add.__doc__ or "")',
      '        self.assertEqual(calc.square(4), 16)',
      '',
      'if __name__ == "__main__":',
      '    unittest.main()',
      '',
    ].join('\n'));
    const before = snapshotTree(dir);

    const report = runKnockout({
      root: dir,
      files: ['calc.py'],
      cmd: `${PY_BIN} test_calc.py`,
      timeoutMs: 30_000,
    });

    expect(report.ok).toBe(true);
    expect(report.baseline.passed).toBe(true);
    const byName = Object.fromEntries(report.results.map((r) => [r.name, r.status]));
    expect(byName).toEqual({
      _init_scale: 'SURVIVED',
      add: 'KILLED',
      square: 'KILLED',
      unused: 'SURVIVED',
    });
    expect(snapshotTree(dir)).toEqual(before);

    // Sanity check inline knockout helper directly
    const inlineMut = applyPythonKnockout('def f(x): return x\n', {
      file: 'f.py', name: 'f', line: 1, exported: true, language: 'py',
      insertLine: 1, insertCol: 10, isInline: true, futureLine: 0,
    });
    expect(inlineMut).toContain('__gstack_ko_ready = False');
    expect(inlineMut).toContain('raise RuntimeError("__GSTACK_KNOCKOUT__:f")');
  });
});
