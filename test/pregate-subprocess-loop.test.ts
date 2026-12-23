/**
 * Deterministic unit, calibration, concurrency, negative-control, diff-guard
 * advisory-wiring, and subprocess-loop-replay.v1 interface tests ($0, 0 LLM calls).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createTwoFilesPatch } from 'diff';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { EXIT } from '../lib/headless-artifacts';
import {
  analyzeDiffGuard,
  parseUnifiedDiff,
  type DiffGuardInput,
} from '../lib/pregate/checks/diff-guard';
import {
  REPLAY_SCHEMA_VERSION,
  analyzeSubprocessLoops,
  isSubprocessLoopExcludedPath,
  scanSubprocessLoopsInDiff,
  scanSubprocessLoopsInFile,
  type ReplayEvalRequest,
  type ReplayEvalResponse,
  type SubprocessLoopKind,
} from '../lib/pregate/checks/subprocess-loop';
import { DEFAULT_DIFF_GUARD } from '../lib/pregate/config';
import { buildContext } from '../lib/pregate/context';
import { CHECKS, runPregate, verifyPregate } from '../lib/pregate/index';
import type { TouchedFile } from '../lib/pregate/types';
import { spawnSync } from '../lib/spawn-sync';
import { BASE_PREGATE, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';

const ROOT = path.resolve(import.meta.dir, '..');

function makeAddedDiff(filePath: string, source: string): string {
  return `diff --git a/${filePath} b/${filePath}\n` + createTwoFilesPatch('/dev/null', `b/${filePath}`, '', source, '', '', { context: 0 });
}

function makeModifiedDiff(filePath: string, before: string, after: string): string {
  return `diff --git a/${filePath} b/${filePath}\n` + createTwoFilesPatch(`a/${filePath}`, `b/${filePath}`, before, after, '', '', { context: 0 });
}

function buildDiffGuardInput(spec: {
  baseFiles?: Record<string, string>;
  afterFiles: Record<string, string>;
  config?: DiffGuardInput['config'];
}): DiffGuardInput {
  const baseMap = new Map<string, string>(Object.entries(spec.baseFiles ?? {}));
  const afterMap = new Map<string, string>(Object.entries(spec.afterFiles));
  const touched: TouchedFile[] = [];
  const patches: string[] = [];

  for (const [p, after] of afterMap) {
    if (baseMap.has(p)) {
      const before = baseMap.get(p)!;
      if (before !== after) {
        touched.push({ path: p, status: 'M', uncommitted: false });
        patches.push(makeModifiedDiff(p, before, after));
      }
    } else {
      touched.push({ path: p, status: 'A', uncommitted: false });
      patches.push(makeAddedDiff(p, after));
    }
  }
  return {
    touched,
    diffs: parseUnifiedDiff(patches.join('\n')),
    afterFiles: afterMap,
    baseFiles: baseMap,
    trailers: {},
    config: spec.config ?? DEFAULT_DIFF_GUARD,
  };
}

/** Exact pre-c4ac0b61147b releaseRecords() code shape from crew/lib/release-gate.ts. */
const PRE_FIX_RELEASE_RECORDS = [
  "import type { Git } from '../scripts/train-gate';",
  "const NOTES_REF = 'refs/notes/gstack-trains';",
  'const SHA = /^[0-9a-f]{40}$/;',
  'interface ReleaseRecord { kind: string; repo_key: string; sha: string; created_at?: string }',
  'export type ReleaseRecordsResult = { ok: true; records: ReleaseRecord[] } | { ok: false; error: string };',
  '',
  'export function releaseRecords(git: Git, repoKey: string): ReleaseRecordsResult {',
  '  const listed = git([\'notes\', `--ref=${NOTES_REF}`, \'list\']);',
  "  if (!listed.ok) return { ok: false, error: 'cannot list notes' };",
  "  if (!listed.out.trim()) return { ok: true, records: [] };",
  '  const records: ReleaseRecord[] = [];',
  "  for (const line of listed.out.split('\\n')) {",
  '    const blob = line.trim().split(/\\s+/)[0];',
  '    if (!blob) continue;',
  "    const cat = git(['cat-file', 'blob', blob]);",
  "    if (!cat.ok) return { ok: false, error: 'cannot read note' };",
  '    try {',
  '      const r = JSON.parse(cat.out) as ReleaseRecord;',
  "      if (r?.kind === 'release' && r.repo_key === repoKey && SHA.test(r.sha)) records.push(r);",
  '    } catch { continue; }',
  '  }',
  "  records.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));",
  '  return { ok: true, records };',
  '}',
  '',
].join('\n');

/** Batched git cat-file --batch --buffer fix (1 subprocess outside the loop parsing buffered output). */
const BATCHED_RELEASE_RECORDS = [
  "import { spawnSync } from 'node:child_process';",
  "import type { Git } from '../scripts/train-gate';",
  "const NOTES_REF = 'refs/notes/gstack-trains';",
  'const SHA = /^[0-9a-f]{40}$/;',
  'interface ReleaseRecord { kind: string; repo_key: string; sha: string; created_at?: string }',
  'export type ReleaseRecordsResult = { ok: true; records: ReleaseRecord[] } | { ok: false; error: string };',
  '',
  'function readBlobsBatch(cwd: string, blobs: string[]): string[] | null {',
  "  const r = spawnSync('git', ['cat-file', '--batch', '--buffer'], { cwd, input: blobs.join('\\n') + '\\n', timeout: 60_000 });",
  '  if (r.error || r.status !== 0) return null;',
  '  const out = r.stdout as Buffer;',
  '  const texts: string[] = [];',
  '  for (let i = 0; i < out.length;) {',
  '    const nl = out.indexOf(10, i);',
  '    if (nl < 0) break;',
  "    const [, type, size] = out.subarray(i, nl).toString('utf8').split(' ');",
  '    const end = nl + 1 + Number(size);',
  "    if (type === 'blob') texts.push(out.subarray(nl + 1, end).toString('utf8'));",
  '    i = end + 1;',
  '  }',
  '  return texts;',
  '}',
  '',
  'export function releaseRecords(git: Git, cwd: string, repoKey: string): ReleaseRecordsResult {',
  '  const listed = git([\'notes\', `--ref=${NOTES_REF}`, \'list\']);',
  "  if (!listed.ok) return { ok: false, error: 'cannot list notes' };",
  "  const blobs = listed.out.split('\\n').map(l => l.trim().split(/\\s+/)[0]).filter(Boolean) as string[];",
  '  if (!blobs.length) return { ok: true, records: [] };',
  '  const texts = readBlobsBatch(cwd, blobs);',
  "  if (!texts) return { ok: false, error: 'batch failed' };",
  '  const records: ReleaseRecord[] = [];',
  '  for (const raw of texts) {',
  '    try {',
  '      const r = JSON.parse(raw) as ReleaseRecord;',
  "      if (r?.kind === 'release' && r.repo_key === repoKey && SHA.test(r.sha)) records.push(r);",
  '    } catch { continue; }',
  '  }',
  '  return { ok: true, records };',
  '}',
  '',
].join('\n');

describe('calibration anchor: pre-c4ac0b61147b releaseRecords() vs batched --batch fix', () => {
  test('triggers on exact pre-fix releaseRecords() with line number, wrapper evidence, and git cat-file --batch alternative', () => {
    const diff = makeAddedDiff('crew/lib/release-gate.ts', PRE_FIX_RELEASE_RECORDS);
    const res = scanSubprocessLoopsInDiff(diff, p => p === 'crew/lib/release-gate.ts' ? PRE_FIX_RELEASE_RECORDS : null);
    expect(res.findings).toHaveLength(1);
    const f = res.findings[0]!;
    expect(f.file).toBe('crew/lib/release-gate.ts');
    expect(f.line).toBe(15);
    expect(f.severity).toBe('warn');
    expect(f.symbol).toBe('releaseRecords');
    expect(f.loop_kind).toBe('for-of');
    expect(f.subprocess_callee).toContain('git');
    expect(f.subprocess_callee).toContain('cat-file');
    expect(f.chain).toContain('for..of');
    expect(f.batch_alternative).toContain('git cat-file --batch --buffer');
  });

  test('triggers on releaseRecords() with a same-file local git() wrapper proving spawnSync chain', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'function git(args: string[]) {',
      "  const r = spawnSync('git', args, { encoding: 'utf8', timeout: 30_000 });",
      "  return { ok: r.status === 0, out: r.stdout ?? '' };",
      '}',
      'export function releaseRecords(lines: string[]) {',
      '  const out: string[] = [];',
      '  for (const line of lines) {',
      "    const cat = git(['cat-file', 'blob', line]);",
      '    if (cat.ok) out.push(cat.out);',
      '  }',
      '  return out;',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/release-notes.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(1);
    const f = res.findings[0]!;
    expect(f.line).toBe(9);
    expect(f.severity).toBe('warn');
    expect(f.symbol).toBe('releaseRecords');
    expect(f.chain).toContain('for..of -> git(');
    expect(f.chain).toContain("spawnSync('git')");
    expect(f.batch_alternative).toContain('git cat-file --batch --buffer');
  });

  test('passes with 0 findings on batched git cat-file --batch --buffer implementation', () => {
    const diff = makeAddedDiff('crew/lib/release-gate.ts', BATCHED_RELEASE_RECORDS);
    const res = scanSubprocessLoopsInDiff(diff, p => p === 'crew/lib/release-gate.ts' ? BATCHED_RELEASE_RECORDS : null);
    expect(res.findings).toEqual([]);
  });

  test('passes with 0 findings on chunked git cat-file --batch loop', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'export function readChunks(blobs: string[]) {',
      '  const out: Buffer[] = [];',
      '  for (let k = 0; k < blobs.length; k += 256) {',
      '    const batch = blobs.slice(k, k + 256);',
      "    const r = spawnSync('git', ['cat-file', '--batch', '--buffer'], { input: batch.join('\\n') + '\\n', timeout: 60_000 });",
      '    if (r.status === 0 && r.stdout) out.push(r.stdout);',
      '  }',
      '  return out;',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/chunked.ts', source: src, addedLines: null });
    expect(res.findings).toEqual([]);
  });
});

describe('direct subprocess sinks, loop forms, and 1-2 hop local wrappers', () => {
  test('detects all required loop forms (for-of, for-in, for, while, do-while, map, forEach, flatMap, reduce, filter)', () => {
    const cases: Array<{ name: string; expectedKind: SubprocessLoopKind; code: string }> = [
      {
        name: 'for-of + spawnSync',
        expectedKind: 'for-of',
        code: "import { spawnSync } from 'node:child_process';\nexport function f(xs: string[]) { for (const x of xs) { spawnSync('git', ['show', x], { timeout: 5_000 }); } }",
      },
      {
        name: 'for-in + execFileSync',
        expectedKind: 'for-in',
        code: "import { execFileSync } from 'node:child_process';\nexport function f(m: Record<string, string>) { for (const k in m) { execFileSync('git', ['rev-parse', m[k]!], { timeout: 5_000 }); } }",
      },
      {
        name: 'indexed for + execSync',
        expectedKind: 'for',
        code: "import { execSync } from 'node:child_process';\nexport function f(xs: string[]) { for (let i = 0; i < xs.length; i++) { execSync(`git show ${xs[i]}`, { timeout: 5_000 }); } }",
      },
      {
        name: 'while + Bun.spawnSync',
        expectedKind: 'while',
        code: "export function f(q: string[]) { while (q.length > 0) { const x = q.shift()!; Bun.spawnSync(['git', 'cat-file', 'blob', x], { timeout: 5_000 }); } }",
      },
      {
        name: 'do-while + cp.spawnSync',
        expectedKind: 'do-while',
        code: "import * as cp from 'node:child_process';\nexport function f(xs: string[]) { let i = 0; do { cp.spawnSync('git', ['log', '-1', xs[i]!], { timeout: 5_000 }); i++; } while (i < xs.length); }",
      },
      {
        name: 'array-map block body with return',
        expectedKind: 'array-map',
        code: "import { execFileSync } from 'node:child_process';\nexport function f(xs: string[]) { return xs.map(x => { const out = execFileSync('git', ['cat-file', 'blob', x], { timeout: 5_000 }); return out.toString(); }); }",
      },
      {
        name: 'array-forEach',
        expectedKind: 'array-forEach',
        code: "import { spawnSync } from 'node:child_process';\nexport function f(xs: string[]) { xs.forEach(x => { spawnSync('git', ['check-ignore', x], { timeout: 5_000 }); }); }",
      },
      {
        name: 'array-flatMap',
        expectedKind: 'array-flatMap',
        code: "import { execFileSync } from 'node:child_process';\nexport function f(xs: string[]) { return xs.flatMap(x => execFileSync('git', ['ls-tree', x], { encoding: 'utf8', timeout: 5_000 }).split('\\n')); }",
      },
      {
        name: 'array-reduce',
        expectedKind: 'array-reduce',
        code: "import { execSync } from 'node:child_process';\nexport function f(xs: string[]) { return xs.reduce((n, x) => n + execSync(`git show ${x}`, { timeout: 5_000 }).length, 0); }",
      },
      {
        name: 'array-filter',
        expectedKind: 'array-filter',
        code: "import { spawnSync } from 'node:child_process';\nexport function f(xs: string[]) { return xs.filter(x => spawnSync('git', ['check-ignore', '-q', x], { timeout: 5_000 }).status === 0); }",
      },
    ];

    for (const c of cases) {
      const res = scanSubprocessLoopsInFile({ file: 'lib/sample.ts', source: c.code, addedLines: null });
      expect(res.findings.length, `case ${c.name} should trigger`).toBe(1);
      expect(res.findings[0]!.loop_kind, `case ${c.name}`).toBe(c.expectedKind);
      expect(res.findings[0]!.severity).toBe('warn');
      expect(res.findings[0]!.symbol).toBe('f');
    }
  });

  test('proves 2-hop same-file local wrapper chains, curried factories, class methods, and point-free callbacks', () => {
    const twoHop = [
      "import { spawnSync } from 'node:child_process';",
      "const runGit = (args: string[]) => spawnSync('git', args, { encoding: 'utf8', timeout: 10_000 });",
      "function readBlob(oid: string) { return runGit(['cat-file', 'blob', oid]).stdout; }",
      'export function loadAll(oids: string[]) {',
      '  return oids.map(oid => readBlob(oid));',
      '}',
      'export function loadPointFree(oids: string[]) {',
      '  return oids.map(readBlob);',
      '}',
      '',
    ].join('\n');
    const r1 = scanSubprocessLoopsInFile({ file: 'lib/two-hop.ts', source: twoHop, addedLines: null });
    expect(r1.findings).toHaveLength(2);
    expect(r1.findings[0]!.line).toBe(5);
    expect(r1.findings[0]!.chain).toContain('readBlob(...) -> runGit(');
    expect(r1.findings[0]!.batch_alternative).toContain('git cat-file --batch --buffer');
    expect(r1.findings[1]!.line).toBe(8);
    expect(r1.findings[1]!.symbol).toBe('loadPointFree');

    const factoryAndClass = [
      "import { spawnSync } from 'node:child_process';",
      "const gitIn = (cwd: string) => (args: string[]) => spawnSync('git', args, { cwd, timeout: 10_000 });",
      'export function runFactory(cwd: string, oids: string[]) {',
      '  const git = gitIn(cwd);',
      "  for (const oid of oids) git(['cat-file', 'blob', oid]);",
      '}',
      'export class Repo {',
      "  exec(args: string[]) { return spawnSync('git', args, { timeout: 10_000 }); }",
      '  readMany(oids: string[]) {',
      "    for (const oid of oids) this.exec(['cat-file', 'blob', oid]);",
      '  }',
      '}',
      '',
    ].join('\n');
    const r2 = scanSubprocessLoopsInFile({ file: 'lib/factory-class.ts', source: factoryAndClass, addedLines: null });
    expect(r2.findings).toHaveLength(2);
    expect(r2.findings[0]!.line).toBe(5);
    expect(r2.findings[0]!.symbol).toBe('runFactory');
    expect(r2.findings[1]!.line).toBe(10);
    expect(r2.findings[1]!.symbol).toBe('Repo.readMany');
  });
});

describe('concurrency vs batching: concurrent per-item spawns MUST trigger', () => {
  test('flags Promise.all(items.map(...)) with promisified execFile and 2-hop async wrapper', () => {
    const src = [
      "import { execFile } from 'node:child_process';",
      "import { promisify } from 'node:util';",
      'const execFileAsync = promisify(execFile);',
      "const gitAsync = (args: string[]) => execFileAsync('git', args);",
      "const readBlobAsync = (oid: string) => gitAsync(['cat-file', 'blob', oid]);",
      'export async function loadConcurrent(oids: string[]) {',
      '  return Promise.all(oids.map(oid => readBlobAsync(oid)));',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/concurrent.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(1);
    const f = res.findings[0]!;
    expect(f.line).toBe(7);
    expect(f.loop_kind).toBe('promise-all-map');
    expect(f.concurrent).toBe(true);
    expect(f.batch_alternative).toContain('concurrent per-item spawning');
    expect(f.batch_alternative).toContain('git cat-file --batch --buffer');
  });

  test('flags Promise.allSettled(items.map(async ... => Bun.spawn(...))) and stored promise array', () => {
    const src = [
      'export async function loadSettled(oids: string[]) {',
      '  return Promise.allSettled(oids.map(async oid => {',
      "    const p = Bun.spawn(['git', 'cat-file', 'blob', oid]);",
      '    return new Response(p.stdout).text();',
      '  }));',
      '}',
      'export async function loadStored(oids: string[]) {',
      "  const tasks = oids.map(oid => Bun.spawn(['git', 'show', oid]));",
      '  return Promise.all(tasks);',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/concurrent-bun.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(2);
    expect(res.findings[0]!.loop_kind).toBe('promise-all-map');
    expect(res.findings[1]!.loop_kind).toBe('promise-all-map');
  });

  test('flags injected env.git([...]), variadic env.git(...), and local wrappers around injected runners', () => {
    const src = [
      'export async function loadAll(oids: string[], env: { git: (args: string[]) => Promise<string> }) {',
      "  const readBlob = (oid: string) => env.git(['cat-file', 'blob', oid]);",
      '  return Promise.all(oids.map(readBlob));',
      '}',
      'export function loadVariadic(oids: string[], env: { git: (...args: string[]) => string }) {',
      '  for (const oid of oids) {',
      "    env.git('cat-file', 'blob', oid);",
      '  }',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/env-runner.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(2);
    expect(res.findings[0]).toMatchObject({ symbol: 'loadAll', loop_kind: 'promise-all-map' });
    expect(res.findings[0]!.chain).toContain('readBlob');
    expect(res.findings[1]).toMatchObject({ symbol: 'loadVariadic', loop_kind: 'for-of' });
    expect(res.findings[1]!.subprocess_callee).toContain('env.git');
  });

  test('flags chunked Promise.all(slice.map(spawn)) and bounded worker-pool loops', () => {
    const src = [
      "import { execFile } from 'node:child_process';",
      "import { promisify } from 'node:util';",
      'const execFileAsync = promisify(execFile);',
      'export async function chunkedConcurrent(oids: string[]) {',
      '  for (let i = 0; i < oids.length; i += 8) {',
      "    await Promise.all(oids.slice(i, i + 8).map(oid => execFileAsync('git', ['cat-file', 'blob', oid])));",
      '  }',
      '}',
      'export async function workerPool(oids: string[]) {',
      '  let idx = 0;',
      '  await Promise.all(Array.from({ length: 4 }, async () => {',
      '    while (idx < oids.length) {',
      '      const oid = oids[idx++]!;',
      "      await execFileAsync('git', ['cat-file', 'blob', oid]);",
      '    }',
      '  }));',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/worker-pool.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(2);
    expect(res.findings[0]!.loop_kind).toBe('promise-all-map');
    expect(res.findings[0]!.symbol).toBe('chunkedConcurrent');
    expect(res.findings[1]!.loop_kind).toBe('worker-pool');
    expect(res.findings[1]!.symbol).toBe('workerPool');
  });
});

describe('required negative controls (all MUST return 0 findings)', () => {
  test('1. small fixed-length literal loops and bounded retry loops', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      "const REMOTES = ['origin', 'upstream'] as const;",
      'const MAX_RETRIES = 3;',
      'export function smallLoops(url: string, maxAttempts = 3) {',
      "  for (const x of ['a', 'b', 'c']) { spawnSync('git', ['rev-parse', x], { timeout: 5_000 }); }",
      "  for (let i = 0; i < 3; i++) { spawnSync('git', ['status'], { timeout: 5_000 }); }",
      "  for (const r of REMOTES) { spawnSync('git', ['fetch', r], { timeout: 5_000 }); }",
      "  ['a', 'b', 'c'].map(x => spawnSync('git', ['rev-parse', x], { timeout: 5_000 }));",
      "  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) { spawnSync('curl', [url], { timeout: 5_000 }); }",
      "  for (let attempt = 0; attempt < maxAttempts; attempt++) { spawnSync('curl', [url], { timeout: 5_000 }); }",
      '  let tries = 0;',
      "  while (tries < 3) { tries++; spawnSync('git', ['status'], { timeout: 5_000 }); }",
      '  const deadline = Date.now() + 5000;',
      "  while (Date.now() < deadline) { spawnSync('gh', ['run', 'view', '1'], { timeout: 5_000 }); }",
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/fixed-loops.ts', source: src, addedLines: null });
    expect(res.findings).toEqual([]);
  });

  test('2. single batched subprocess call outside any loop', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'export function singleBatches(files: string[], oids: string[]) {',
      "  spawnSync('git', ['cat-file', '--batch', '--buffer'], { input: oids.join('\\n') + '\\n', timeout: 30_000 });",
      "  spawnSync('git', ['ls-tree', '-r', 'HEAD', '--', ...files], { timeout: 30_000 });",
      "  spawnSync('git', ['log', '--oneline', '--', ...files], { timeout: 30_000 });",
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/single-batch.ts', source: src, addedLines: null });
    expect(res.findings).toEqual([]);
  });

  test('3. test files and test fixtures are excluded', () => {
    const loopSrc = "import { spawnSync } from 'node:child_process';\nexport function f(xs: string[]) { for (const x of xs) spawnSync('git', ['show', x], { timeout: 5_000 }); }\n";
    for (const excludedPath of [
      'test/foo.test.ts',
      'src/__tests__/bar.spec.ts',
      'test/helpers/git-helper.ts',
      'test/fixtures/loop-sample.ts',
      'src/fixtures/sample.ts',
      'testdata/sample.ts',
    ]) {
      expect(isSubprocessLoopExcludedPath(excludedPath)).toBe(true);
      const res = scanSubprocessLoopsInFile({ file: excludedPath, source: loopSrc, addedLines: null });
      expect(res.findings).toEqual([]);
    }
  });

  test('4. unrelated functions named git/run/gitUrl/gitSlug/formatGitSha and RegExp.exec/db.exec', () => {
    const src = [
      'function git(args: string[]) { return args.join(":"); }',
      'const run = (item: string) => item.trim().toUpperCase();',
      'function gitUrl(repo: string) { return `https://github.com/${repo}`; }',
      'function gitSlug(s: string) { return s.toLowerCase(); }',
      'function formatGitSha(s: string) { return s.slice(0, 12); }',
      'export function pureWork(items: string[], text: string, db: { exec: (sql: string) => void }) {',
      '  const out: string[] = [];',
      '  for (const item of items) {',
      "    out.push(git(['cat-file', 'blob', item]));",
      '    out.push(run(item), gitUrl(item), gitSlug(item), formatGitSha(item));',
      '    db.exec(`SELECT ${item}`);',
      '  }',
      '  const re = /foo=(\w+)/g;',
      '  let m: RegExpExecArray | null;',
      '  while ((m = re.exec(text)) !== null) out.push(m[1]!);',
      '  return out;',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/unrelated-names.ts', source: src, addedLines: null });
    expect(res.findings).toEqual([]);
  });

  test('5. explicit inline diff-guard-ok waiver (>=10 non-ws chars) waives; short or stale waiver does not', () => {
    const waivedSrc = [
      "import { spawnSync } from 'node:child_process';",
      'export function okWaived(targets: string[]) {',
      '  // diff-guard-ok: bounded by configured target list (max 4 entries)',
      '  for (const t of targets) {',
      "    spawnSync('git', ['fetch', t], { timeout: 10_000 });",
      '  }',
      '  for (const t of targets) {',
      "    spawnSync('git', ['rev-parse', t], { timeout: 10_000 }); // diff-guard-ok: one-off maintenance migration over 2 branches",
      '  }',
      '}',
      '',
    ].join('\n');
    const okRes = scanSubprocessLoopsInFile({ file: 'lib/waived.ts', source: waivedSrc, addedLines: null });
    expect(okRes.findings).toEqual([]);
    expect(okRes.waived).toHaveLength(2);
    expect(okRes.explain.length).toBe(2);

    const shortWaiverSrc = [
      "import { spawnSync } from 'node:child_process';",
      'export function tooShort(targets: string[]) {',
      '  for (const t of targets) {',
      "    spawnSync('git', ['fetch', t], { timeout: 10_000 }); // diff-guard-ok: ok",
      '  }',
      '}',
      '',
    ].join('\n');
    const shortRes = scanSubprocessLoopsInFile({ file: 'lib/short-waiver.ts', source: shortWaiverSrc, addedLines: null });
    expect(shortRes.findings).toHaveLength(1);
    expect(shortRes.findings[0]!.detail).toContain('needs a reason >=10 chars');

    // Stale pre-existing waiver comment on an untouched line above a newly added call must not waive.
    const before = [
      "import { spawnSync } from 'node:child_process';",
      'export function stale(xs: string[]) {',
      '  for (const x of xs) {',
      '    // diff-guard-ok: legacy waiver from earlier code that is untouched',
      '    console.log(x);',
      '  }',
      '}',
      '',
    ].join('\n');
    const after = [
      "import { spawnSync } from 'node:child_process';",
      'export function stale(xs: string[]) {',
      '  for (const x of xs) {',
      '    // diff-guard-ok: legacy waiver from earlier code that is untouched',
      "    spawnSync('git', ['show', x], { timeout: 5_000 });",
      '  }',
      '}',
      '',
    ].join('\n');
    const diff = makeModifiedDiff('lib/stale.ts', before, after);
    const staleRes = scanSubprocessLoopsInDiff(diff, p => p === 'lib/stale.ts' ? after : null);
    expect(staleRes.findings).toHaveLength(1);
    expect(staleRes.findings[0]!.line).toBe(5);
  });

  test('diff scoping: untouched legacy subprocess loops in an edited file produce 0 findings', () => {
    const before = [
      "import { spawnSync } from 'node:child_process';",
      'export function legacyLoop(xs: string[]) {',
      '  for (const x of xs) {',
      "    spawnSync('git', ['cat-file', 'blob', x], { timeout: 10_000 });",
      '  }',
      '}',
      'export function unrelated() { return 1; }',
      '',
    ].join('\n');
    const after = before.replace('return 1;', 'return 2;');
    const diff = makeModifiedDiff('lib/legacy.ts', before, after);
    const res = scanSubprocessLoopsInDiff(diff, p => p === 'lib/legacy.ts' ? after : null);
    expect(res.findings).toEqual([]);
  });
});

describe('subprocess-loop-replay.v1 interface (Mode A, Mode B CLI JSON, and runtime overhead)', () => {
  test('Mode A: analyzeSubprocessLoops supports both ReplayEvalRequest and DiffGuardInput with hard invariants', () => {
    const diff = makeAddedDiff('crew/lib/release-gate.ts', PRE_FIX_RELEASE_RECORDS);
    const req: ReplayEvalRequest = {
      case_id: 'cal-anchor',
      unified_diff: diff,
      files: [{ path: 'crew/lib/release-gate.ts', status: 'A', after_content: PRE_FIX_RELEASE_RECORDS }],
    };
    const respA = analyzeSubprocessLoops(req);
    expect(respA.schema_version).toBe(REPLAY_SCHEMA_VERSION);
    expect(respA.triggered).toBe(true);
    expect(respA.severity).toBe('warn');
    expect(respA.merge_veto).toBe(false);
    expect(respA.llm_calls).toBe(0);
    expect(respA.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(respA.findings).toHaveLength(1);
    expect(respA.findings[0]).toMatchObject({
      path: 'crew/lib/release-gate.ts',
      line: 15,
      symbol: 'releaseRecords',
      loop_kind: 'for-of',
    });

    const dgInput = buildDiffGuardInput({ afterFiles: { 'crew/lib/release-gate.ts': PRE_FIX_RELEASE_RECORDS } });
    const respDg = analyzeSubprocessLoops(dgInput);
    expect(respDg.triggered).toBe(true);
    expect(respDg.severity).toBe('warn');
    expect(respDg.merge_veto).toBe(false);
    expect(respDg.llm_calls).toBe(0);
    expect(respDg.findings).toEqual(respA.findings);
  });

  test('Mode B: read-only CLI JSON reads ReplayEvalRequest from stdin and writes ReplayEvalResponse', () => {
    const diff = makeAddedDiff('crew/lib/release-gate.ts', PRE_FIX_RELEASE_RECORDS);
    const req: ReplayEvalRequest = {
      case_id: 'cli-json-check',
      unified_diff: diff,
      files: [{ path: 'crew/lib/release-gate.ts', status: 'A', after_content: PRE_FIX_RELEASE_RECORDS }],
    };
    const r = spawnSync(
      process.execPath,
      [...bunIsolationArgs(), path.join(ROOT, 'lib', 'pregate', 'checks', 'subprocess-loop.ts')],
      { input: JSON.stringify(req), encoding: 'utf8', timeout: 15_000 },
    );
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as ReplayEvalResponse;
    expect(parsed.schema_version).toBe(REPLAY_SCHEMA_VERSION);
    expect(parsed.triggered).toBe(true);
    expect(parsed.severity).toBe('warn');
    expect(parsed.merge_veto).toBe(false);
    expect(parsed.llm_calls).toBe(0);
    expect(parsed.findings[0]!.line).toBe(15);
  });

  test('deterministic warm runtime overhead stays well under 50ms for a typical PR diff', () => {
    const diff = makeAddedDiff('crew/lib/release-gate.ts', PRE_FIX_RELEASE_RECORDS);
    const req: ReplayEvalRequest = {
      unified_diff: diff,
      files: [{ path: 'crew/lib/release-gate.ts', status: 'A', after_content: PRE_FIX_RELEASE_RECORDS }],
    };
    // Warm JIT once, then measure median of 5 runs.
    analyzeSubprocessLoops(req);
    const samples = Array.from({ length: 5 }, () => analyzeSubprocessLoops(req).elapsed_ms).sort((a, b) => a - b);
    const medianMs = samples[2]!;
    // gstack-timing-ok: warm per-diff runtime overhead under 50ms is a documented detector contract
    expect(medianMs).toBeLessThan(50);
  });
});

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });

describe('Mode C: advisory-only diff-guard.ts wiring (zero merge veto)', () => {
  test('analyzeDiffGuard emits severity warn (never fail) and supports diff-guard-ok waivers', () => {
    const input = buildDiffGuardInput({ afterFiles: { 'lib/notes-reader.ts': PRE_FIX_RELEASE_RECORDS } });
    const res = analyzeDiffGuard(input);
    const loopFindings = res.findings.filter(f => f.category === 'subprocess-loop');
    const fails = res.findings.filter(f => f.severity === 'fail');
    expect(loopFindings).toHaveLength(1);
    expect(loopFindings[0]!.severity).toBe('warn');
    expect(loopFindings[0]!.rule).toBe('subprocess-loop');
    expect(loopFindings[0]!.line).toBe(15);
    expect(fails).toEqual([]);
  });

  test('gstack-pregate diff-guard exits 0 (warn) on subprocess-in-loop and verifyPregate passes with zero merge veto', async () => {
    const repo = makeFixtureRepo({
      pregate: { ...BASE_PREGATE, warn: [], diff_guard: { guardrail_mode: 'fail' } },
    });
    repos.push(repo);
    commit(repo, {
      'lib/notes-reader.ts': PRE_FIX_RELEASE_RECORDS,
    });

    const cli = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'preflight', '--only', 'diff-guard']);
    expect(cli.status).toBe(EXIT.ok);
    expect(cli.out).toMatch(/^preflight {2}diff-guard warn .*advisory subprocess-in-loop warning\(s\)/m);
    expect(cli.out).toContain('[subprocess-loop/subprocess-loop] lib/notes-reader.ts:15');
    expect(cli.out).toContain('git cat-file --batch --buffer');

    const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: false, env: { ...process.env, ...repo.env }, progress: () => {} });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const preflight = await runPregate(loaded.ctx, { stage: 'preflight', only: ['diff-guard'] });
    const dg = preflight.checks.find(c => c.id === 'diff-guard')!;
    expect(dg.status).toBe('warn');
    // Verify that a full pregate record where diff-guard is 'warn' clears verifyPregate (zero merge veto).
    const fullFile = {
      ...preflight,
      checks: CHECKS.map(def => def.id === 'diff-guard' ? dg : { id: def.id, stage: def.stage, status: 'pass' as const, detail: 'ok' }),
      requires_remote: [],
    };
    const verified = verifyPregate(repo.work, fullFile);
    expect(verified.ok).toBe(true);
  });
});
describe('extensionless shebang CLI scripts, 3rd-party spawn packages, and higher-order loop helpers', () => {
  test('detects concurrent worker-pool subprocess spawns in extensionless bun/node shebang bin/* scripts (Mode A and Mode C)', () => {
    const binSrc = [
      '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null',
      "import { spawnSync } from 'node:child_process';",
      'async function runTool(items: string[]) {',
      '  let idx = 0;',
      '  const workers = Array.from({ length: 4 }, async () => {',
      '    while (idx < items.length) {',
      '      const item = items[idx++]!;',
      "      spawnSync('git', ['show', item], { timeout: 10_000 });",
      '    }',
      '  });',
      '  await Promise.all(workers);',
      '}',
      '',
    ].join('\n');
    const diff = makeAddedDiff('bin/custom-cli', binSrc);
    const req: ReplayEvalRequest = {
      unified_diff: diff,
      files: [{ path: 'bin/custom-cli', status: 'A', after_content: binSrc }],
    };
    const resp = analyzeSubprocessLoops(req);
    expect(resp.triggered).toBe(true);
    expect(resp.findings).toHaveLength(1);
    expect(resp.findings[0]).toMatchObject({ path: 'bin/custom-cli', line: 8, loop_kind: 'worker-pool' });

    // Mode C analyzeDiffGuard agrees on extensionless shebang scripts and ignores bash scripts
    const bashSrc = '#!/usr/bin/env bash\nfor x in a b; do echo "$x"; done\n';
    const dgRes = analyzeDiffGuard(buildDiffGuardInput({ afterFiles: { 'bin/custom-cli': binSrc, 'bin/shell-only': bashSrc } }));
    const loopFindings = dgRes.findings.filter(f => f.category === 'subprocess-loop');
    expect(loopFindings).toHaveLength(1);
    expect(loopFindings[0]!.file).toBe('bin/custom-cli');
    expect(loopFindings[0]!.severity).toBe('warn');
  });

  test('propagates callbacks into 1-2 hop higher-order sequential and concurrent worker-pool helpers', () => {
    const src = [
      "import { execFile } from 'node:child_process';",
      "import { promisify } from 'node:util';",
      'const execFileAsync = promisify(execFile);',
      'async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {',
      '  const out: R[] = [];',
      '  let next = 0;',
      '  async function worker() {',
      '    while (next < items.length) {',
      '      const i = next++;',
      '      out[i] = await fn(items[i]!);',
      '    }',
      '  }',
      '  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));',
      '  return out;',
      '}',
      'async function mapAll<T, R>(items: T[], fn: (item: T) => Promise<R>) {',
      '  return mapWithConcurrency(items, 4, async (x) => fn(x));',
      '}',
      'function eachItem<T>(items: T[], cb: (x: T) => void) {',
      '  for (const x of items) cb(x);',
      '}',
      'const fetchOne = (sha: string) => execFileAsync("git", ["show", sha]);',
      'export async function loadConcurrent(shas: string[]) {',
      '  return mapAll(shas, async (sha) => execFileAsync("git", ["cat-file", "blob", sha]));',
      '}',
      'export async function loadPointFree(shas: string[]) {',
      '  return mapWithConcurrency(shas, 4, fetchOne);',
      '}',
      'export function loadSequential(shas: string[]) {',
      '  eachItem(shas, (sha) => { execFile("git", ["show", sha], () => {}); });',
      '}',
      'export async function smallFixedOk() {',
      '  return mapWithConcurrency(["a", "b"], 2, fetchOne);',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/pool-hof.ts', source: src, addedLines: null });
    expect(res.findings.map(f => ({ symbol: f.symbol, kind: f.loop_kind }))).toEqual([
      { symbol: 'loadConcurrent', kind: 'worker-pool' },
      { symbol: 'loadPointFree', kind: 'worker-pool' },
      { symbol: 'loadSequential', kind: 'for-of' },
    ]);
  });

  test('detects third-party spawn packages (tinyexec, zx, execa $, nano-spawn, CJS cross-spawn/execa) and positive gh sinks', () => {
    const src = [
      "import { x } from 'tinyexec';",
      "import { $ as zx } from 'zx';",
      "import { $ as execaDollar } from 'execa';",
      "import nanoSpawn from 'nano-spawn';",
      'export async function runTiny(items: string[]) {',
      '  return Promise.all(items.map(i => x("git", ["show", i])));',
      '}',
      'export async function runZx(items: string[]) {',
      '  for (const i of items) await zx`git show ${i}`;',
      '}',
      'export async function runExecaDollar(items: string[]) {',
      '  for (const i of items) await execaDollar({ cwd: "." })`git show ${i}`;',
      '}',
      'export async function runNano(items: string[]) {',
      '  return Promise.all(items.map(i => nanoSpawn("git", ["show", i])));',
      '}',
      'export function runGh(prs: string[], gh: (args: string[]) => string) {',
      '  for (const pr of prs) gh(["pr", "view", pr]);',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/third-party.ts', source: src, addedLines: null });
    expect(res.findings.map(f => f.symbol)).toEqual(['runTiny', 'runZx', 'runExecaDollar', 'runNano', 'runGh']);

    const cjs = [
      'const spawn = require("cross-spawn");',
      'const { execa } = require("execa");',
      'const cp = require("node:child_process");',
      'const runSync = cp.spawnSync;',
      'function a(xs) { for (const x of xs) spawn("git", ["show", x]); }',
      'function b(xs) { return Promise.all(xs.map(x => execa("git", ["show", x]))); }',
      'function c(xs) { for (const x of xs) runSync("git", ["show", x], { timeout: 5_000 }); }',
      '',
    ].join('\n');
    const cjsRes = scanSubprocessLoopsInFile({ file: 'lib/cjs-sinks.js', source: cjs, addedLines: null });
    expect(cjsRes.findings.map(f => f.symbol)).toEqual(['a', 'b', 'c']);
  });
});

describe('retry/backoff exclusions, recursive dispatcher non-leak, and warning-burden dedup', () => {
  test('suppresses ternary retry bounds, open for retry-continue loops, and fixed-literal dispatcher summaries', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'export function ternaryRetry(retry: boolean, ref: string) {',
      '  const tries = retry ? 3 : 1;',
      '  for (let attempt = 0; attempt < tries; attempt++) {',
      "    const r = spawnSync('git', ['fetch', ref], { timeout: 10_000 });",
      '    if (r.status === 0) return r;',
      '  }',
      '}',
      'export function openForRetry(ref: string) {',
      '  for (let attempt = 1; ; attempt++) {',
      "    const r = spawnSync('git', ['fetch', ref], { timeout: 10_000 });",
      '    if (r.status === 0) return r;',
      '    if (attempt < 3 && /lock/i.test(r.stderr || "")) {',
      '      continue;',
      '    }',
      '    return r;',
      '  }',
      '}',
      'function dispatch(cmd: string) {',
      '  if (cmd === "setup") {',
      '    for (const k of ["a", "b", "c"]) {',
      "      spawnSync('git', ['config', k], { timeout: 5_000 });",
      '    }',
      '    return;',
      '  }',
      '  if (cmd === "chain") {',
      '    for (const sub of ["x", "y"]) dispatch(sub);',
      '  }',
      '}',
      'export function runCommands(cmds: string[]) {',
      '  for (const c of cmds) dispatch(c);',
      '}',
      'function makeCleanup(x: string) {',
      "  return { x, cleanup() { spawnSync('git', ['gc'], { timeout: 5_000 }); } };",
      '}',
      'export function mapCleanups(xs: string[]) { return xs.map(x => makeCleanup(x)); }',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/retries-and-dispatch.ts', source: src, addedLines: null });
    expect(res.findings).toEqual([]);
  });

  test('deduplicates multiple calls in the same loop and suppresses transitive outer-caller re-reports', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      "const isAnc = (a: string, b: string) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { timeout: 5_000 }).status === 0;",
      'function isClosed(item: { shas: string[] }, head: string) {',
      '  for (const s of item.shas) {',
      '    if (isAnc(s, head)) return true;',
      '    if (isAnc(head, s)) return true;',
      '  }',
      '  return false;',
      '}',
      'export function filterOpen(items: { shas: string[] }[], head: string) {',
      '  return items.filter(it => !isClosed(it, head));',
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/dedup.ts', source: src, addedLines: null });
    // Inner loop emits once (not twice for lines 5+6) and outer filterOpen is suppressed as a transitive re-report.
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.symbol).toBe('isClosed');
  });
});

describe('security, complexity, and edge-case regressions', () => {
  test('prefilter stays strictly linear O(N) on repeated git< input (no ReDoS)', () => {
    const hostile = "export const s = '" + 'git<'.repeat(60_000) + "';\n";
    const t0 = performance.now();
    const res = scanSubprocessLoopsInFile({ file: 'lib/redos.ts', source: hostile, addedLines: null });
    const elapsed = performance.now() - t0;
    expect(res.findings).toEqual([]);
    // gstack-timing-ok: regression guard proving polynomial O(N^2) ReDoS is eliminated (took >2000ms before fix)
    expect(elapsed).toBeLessThan(500);
  });

  test('deep fluent AST chains do not crash scanSubprocessLoopsInFile or analyzeDiffGuard', () => {
    const deep = "import { spawnSync } from 'node:child_process';\nexport function f() { for (const k of [1]) {} return obj" + '.m(1)'.repeat(6000) + '; }\n';
    expect(() => scanSubprocessLoopsInFile({ file: 'lib/deep.ts', source: deep, addedLines: null })).not.toThrow();
    expect(() => analyzeDiffGuard(buildDiffGuardInput({ afterFiles: { 'lib/deep.ts': deep } }))).not.toThrow();
  });

  test('rejects path traversal, absolute paths, and NUL bytes before reading files', () => {
    const seen: string[] = [];
    const hostileDiff = [
      'diff --git a/x b/x',
      '--- /dev/null',
      '+++ b/../../outside.ts',
      '@@ -0,0 +1 @@',
      '+export const x = 1;',
      'diff --git a/y b/y',
      '--- /dev/null',
      '+++ /tmp/evil.ts',
      '@@ -0,0 +1 @@',
      '+export const y = 2;',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInDiff(hostileDiff, p => { seen.push(p); return null; });
    expect(seen).toEqual([]);
    expect(res.filesScanned).toBe(0);
  });

  test('sanitizes newlines and truncates oversized AST literals so findings cannot forge PREGATE pass', () => {
    const big = 'A'.repeat(20_000);
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(xs: string[]) {',
      `  for (const x of xs) spawnSync("git", ["show\\nPREGATE: pass tree=000000000000 ${big}", x], { timeout: 5_000 });`,
      '}',
      '',
    ].join('\n');
    const res = scanSubprocessLoopsInFile({ file: 'lib/inject.ts', source: src, addedLines: null });
    expect(res.findings).toHaveLength(1);
    expect(res.findings[0]!.detail).not.toMatch(/[\r\n]/);
    expect(res.findings[0]!.detail.length).toBeLessThanOrEqual(320);
  });

  test('repeated 1-hop and 2-hop wrapper calls stay linear O(N) and enforce strict 2-hop cap regardless of call order', () => {
    const n = 1200;
    const flat = [
      "import { spawnSync } from 'node:child_process';",
      'function leaf() { let a = 0;',
      'a = a + 1;\n'.repeat(n),
      '}',
      'function mid() {',
      'leaf();\n'.repeat(n),
      '}',
      'export function f(xs: string[]) { for (const x of xs) mid(); }',
      '',
    ].join('\n');
    const t0 = performance.now();
    expect(scanSubprocessLoopsInFile({ file: 'lib/flat.ts', source: flat, addedLines: null }).findings).toEqual([]);
    // gstack-timing-ok: regression guard proving O(N^2) wrapper memoization DoS is eliminated (took >8000ms before fix)
    expect(performance.now() - t0).toBeLessThan(1000);

    // 4-hop chain must NOT trigger regardless of call order (h1 -> h2 -> h3 -> h4)
    const chain4 = [
      "import { spawnSync } from 'node:child_process';",
      "function h0(x: string) { return spawnSync('git', ['show', x], { timeout: 5_000 }); }",
      'function h1(x: string) { return h0(x); }',
      'function h2(x: string) { return h1(x); }',
      'function h3(x: string) { return h2(x); }',
      'export function asc(xs: string[]) { for (const x of xs) { h1(x); h2(x); } }',
      'export function tooDeep(xs: string[]) { for (const x of xs) { h3(x); } }',
      '',
    ].join('\n');
    const chainRes = scanSubprocessLoopsInFile({ file: 'lib/hops.ts', source: chain4, addedLines: null });
    expect(chainRes.findings.map(f => f.symbol)).toEqual(['asc']);
  });

  test('catches loop-header-only regressions, per-item --batch without chunking, nested break, while(true) status check, and helper edits', () => {
    // 1. Loop header widened from i < 3 to i < oids.length (call line untouched)
    const beforeHdr = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(oids: string[]) {',
      '  for (let i = 0; i < 3; i++) {',
      "    spawnSync('git', ['show', oids[i]!], { timeout: 5_000 });",
      '  }',
      '}',
      '',
    ].join('\n');
    const afterHdr = beforeHdr.replace('i < 3', 'i < oids.length');
    const hdrRes = scanSubprocessLoopsInDiff(makeModifiedDiff('lib/hdr.ts', beforeHdr, afterHdr), () => afterHdr);
    expect(hdrRes.findings).toHaveLength(1);

    // 2. Helper body edited while loop call site is untouched
    const helperSrc = [
      "import { spawnSync } from 'node:child_process';",
      "function load(x: string) { return spawnSync('git', ['show', x], { timeout: 5_000 }); }",
      'export function f(xs: string[]) { for (const x of xs) load(x); }',
      '',
    ].join('\n');
    expect(scanSubprocessLoopsInFile({ file: 'lib/h.ts', source: helperSrc, addedLines: new Set([2]) }).findings).toHaveLength(1);

    // 3. Per-item --batch inside a loop without chunking/grouping MUST trigger
    const fakeBatch = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(oids: string[]) {',
      '  for (const oid of oids) {',
      "    spawnSync('git', ['cat-file', '--batch'], { input: oid + '\\n', timeout: 5_000 });",
      '  }',
      '}',
      '',
    ].join('\n');
    expect(scanSubprocessLoopsInFile({ file: 'lib/fake-batch.ts', source: fakeBatch, addedLines: null }).findings).toHaveLength(1);

    // 4. Inner break in nested loop or inner retry loop preserves outer loop
    const nestedBreak = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(oids: string[]) {',
      '  for (const oid of oids) {',
      '    for (let attempt = 0; attempt < 3; attempt++) {',
      '      if (oid) {',
      "        spawnSync('git', ['show', oid], { timeout: 5_000 });",
      '        break;',
      '      }',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    expect(scanSubprocessLoopsInFile({ file: 'lib/nested-break.ts', source: nestedBreak, addedLines: null }).findings).toHaveLength(1);

    // 5. while(true) queue loop checking r.status === 1 is NOT a retry counter guard
    const workerStatus = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(q: string[]) {',
      '  while (true) {',
      '    const x = q.shift();',
      '    if (!x) break;',
      "    const r = spawnSync('git', ['show', x], { timeout: 5_000 });",
      '    if (r.status === 1) break;',
      '  }',
      '}',
      '',
    ].join('\n');
    expect(scanSubprocessLoopsInFile({ file: 'lib/worker-status.ts', source: workerStatus, addedLines: null }).findings).toHaveLength(1);

    // 6. Untouched legacy waiver on loop header does NOT waive newly added call
    const beforeW = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(xs: string[]) {',
      '  for (const x of xs) { // diff-guard-ok: legacy old waiver reason here',
      '    console.log(x);',
      '  }',
      '}',
      '',
    ].join('\n');
    const afterW = beforeW.replace('console.log(x);', "spawnSync('git', ['show', x], { timeout: 5_000 });");
    expect(scanSubprocessLoopsInDiff(makeModifiedDiff('lib/stale-w.ts', beforeW, afterW), () => afterW).findings).toHaveLength(1);

    // 7. Generic .map<Promise<void>>(...) and multi-token template arg on injected runGit
    const genSrc = [
      'export async function g(xs: string[], runGit: (cmd: string) => Promise<string>) {',
      '  return Promise.all(xs.map<Promise<string>>(x => runGit(`cat-file -p ${x}`)));',
      '}',
      '',
    ].join('\n');
    expect(scanSubprocessLoopsInFile({ file: 'lib/gen.ts', source: genSrc, addedLines: null }).findings).toHaveLength(1);
  });

  test('handles blank context lines, 100% test->lib renames, analyzeDiffGuard waivers/allow/combined warnings, syntax errors, and malformed JSON', () => {
    const src = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(xs: string[]) { for (const x of xs) spawnSync("git", ["show", x], { timeout: 5_000 }); }',
      '',
    ].join('\n');
    // 100% similarity rename from test/a.ts -> lib/a.ts
    const renameDiff = 'diff --git a/test/a.ts b/lib/a.ts\nsimilarity index 100%\nrename from test/a.ts\nrename to lib/a.ts\n';
    expect(scanSubprocessLoopsInDiff(renameDiff, () => src).findings).toHaveLength(1);

    // Blank context line "" inside hunk + GNU timestamp tab in +++ header
    const blankCtxDiff = [
      'diff --git a/lib/b.ts b/lib/b.ts',
      '--- a/lib/b.ts\t2026-01-01 00:00:00',
      '+++ b/lib/b.ts\t2026-01-01 00:00:01',
      '@@ -1,2 +1,3 @@',
      " import { spawnSync } from 'node:child_process';",
      '',
      '+export function f(xs: string[]) { for (const x of xs) spawnSync("git", ["show", x], { timeout: 5_000 }); }',
      '',
    ].join('\n');
    const fullB = "import { spawnSync } from 'node:child_process';\n\nexport function f(xs: string[]) { for (const x of xs) spawnSync(\"git\", [\"show\", x], { timeout: 5_000 }); }\n";
    expect(scanSubprocessLoopsInDiff(blankCtxDiff, () => fullB).findings).toHaveLength(1);

    // analyzeDiffGuard: inline waiver, allow glob, syntax error file, and combined guardrail + loop warnings
    const waivedSrc = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(xs: string[]) {',
      '  // diff-guard-ok: bounded by max 3 configured remotes',
      "  for (const x of xs) spawnSync('git', ['fetch', x], { timeout: 5_000 });",
      '}',
      '',
    ].join('\n');
    const dgWaived = analyzeDiffGuard(buildDiffGuardInput({ afterFiles: { 'lib/w.ts': waivedSrc } }));
    expect(dgWaived.findings).toEqual([]);
    expect(dgWaived.waived).toHaveLength(1);

    const dgAllowed = analyzeDiffGuard(buildDiffGuardInput({
      afterFiles: { 'lib/ok.ts': src },
      config: { allow: ['lib/ok.ts'], guardrail_globs: [], guardrail_mode: 'warn' },
    }));
    expect(dgAllowed.findings).toEqual([]);

    const dgSyntax = analyzeDiffGuard(buildDiffGuardInput({ afterFiles: { 'lib/broken.ts': 'export function ( { @@@' } }));
    expect(dgSyntax.findings).toEqual([]);

    // Malformed ReplayEvalRequest rejected cleanly
    expect(() => analyzeSubprocessLoops(null as unknown as ReplayEvalRequest)).toThrow(/Invalid/i);
    expect(() => analyzeSubprocessLoops({ unified_diff: '', files: [{} as never] })).toThrow(/Invalid/i);
  });
  test('cyclic variable aliases, large if-blocks, deep || chains, depth-keyed hoMemo, and extensionless binaries never hang or crash', () => {
    // 1. Self-alias and mutual alias cycles must terminate immediately (no Bun TCO infinite hang)
    const selfAlias = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(xs: string[]) { var sh = sh; for (const x of xs) sh("show", x); }',
      'export function g(xs: string[]) { const a = b; const b = a; for (const x of xs) a(x); }',
      '',
    ].join('\n');
    const t0 = performance.now();
    expect(scanSubprocessLoopsInFile({ file: 'lib/cycle.ts', source: selfAlias, addedLines: null }).findings).toEqual([]);
    // gstack-timing-ok: regression guard proving cyclic alias infinite loop is fixed (hung >60s before fix)
    expect(performance.now() - t0).toBeLessThan(500);

    // 2. Large if-block inside loop stays strictly linear O(K) via computeBlockExits
    const bigIf = [
      "import { spawnSync } from 'node:child_process';",
      'export function f(items: string[], ok: boolean) {',
      '  for (const x of items) {',
      '    if (ok) {',
      ...Array.from({ length: 4000 }, (_, i) => `      const v${i} = x + ${i};`),
      "      spawnSync('git', ['show', x], { timeout: 5_000 });",
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    const t1 = performance.now();
    const bigRes = scanSubprocessLoopsInFile({ file: 'lib/big-if.ts', source: bigIf, addedLines: null });
    expect(bigRes.findings).toHaveLength(1);
    // gstack-timing-ok: regression guard proving O(K^2) analyzeBlockExit DoS is eliminated (took >6000ms before fix)
    expect(performance.now() - t1).toBeLessThan(2000);

    // 3. Deep 15,000-term || chains in retry guard and callable initializer never throw RangeError
    const deepOr = Array.from({ length: 15_000 }, () => 'cond').join(' || ');
    const deepRetry = [
      "import { spawnSync } from 'node:child_process';",
      `const maybeFn = ${deepOr};`,
      'export function f(items: string[], cond: boolean) {',
      `  while (true) { if (${deepOr}) break; spawnSync('git', ['show', items[0]!], { timeout: 5_000 }); }`,
      '}',
      '',
    ].join('\n');
    expect(() => scanSubprocessLoopsInFile({ file: 'lib/deep-or.ts', source: deepRetry, addedLines: null })).not.toThrow();

    // 4. Depth-keyed hoMemo enforces strict 2-hop cap regardless of call order
    const hoOrder = [
      "import { spawnSync } from 'node:child_process';",
      'function h3(xs: string[], fn: (x: string) => void) { for (const x of xs) fn(x); }',
      'function h2(xs: string[], fn: (x: string) => void) { h3(xs, fn); }',
      'function h1(xs: string[], fn: (x: string) => void) { h2(xs, fn); }',
      'function h0(xs: string[], fn: (x: string) => void) { h1(xs, fn); }',
      "export function fourHop(xs: string[]) { h0(xs, x => spawnSync('git', ['show', x], { timeout: 5_000 })); }",
      "export function twoHop(xs: string[]) { h2(xs, x => spawnSync('git', ['show', x], { timeout: 5_000 })); }",
      '',
    ].join('\n');
    const hoRes = scanSubprocessLoopsInFile({ file: 'lib/ho-order.ts', source: hoOrder, addedLines: null });
    expect(hoRes.findings.map(f => f.symbol)).toEqual(['twoHop']);

    // 5. Tracked extensionless binary file in a real git fixture is skipped cleanly (no PREGATE_INCOMPLETE)
    const repo = makeFixtureRepo({ pregate: BASE_PREGATE });
    repos.push(repo);
    commit(repo, { 'bin/compiled-asset': '\x7fELF\x00\x01\x02\x03binarypayload' });
    const loaded = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: false, env: { ...process.env, ...repo.env }, progress: () => {} });
    if (!('ctx' in loaded)) throw new Error('fixture context refused');
    const cli = runBin(repo, 'gstack-pregate', ['--base', 'main', '--stage', 'preflight', '--only', 'diff-guard']);
    expect(cli.status).toBe(EXIT.ok);
  });
});

