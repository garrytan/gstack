import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { changedFiles, failedFilesIn, filesNaming, fitInTime, parseArgs, testBeforePush, type Deps, type StepResult } from '../scripts/test-before-push';

const FREE = ['test/changed.test.ts', 'test/failed.test.ts', 'test/names-it.test.ts', 'test/other.test.ts', 'test/quick.test.ts', 'test/slow.test.ts'];
const DURATIONS = { 'test/changed.test.ts': 30_000, 'test/failed.test.ts': 9_000, 'test/names-it.test.ts': 20_000, 'test/other.test.ts': 20_000, 'test/quick.test.ts': 1_000, 'test/slow.test.ts': 900_000 };

function fixture(results: (step: string, files: string[]) => Partial<StepResult>, over: Partial<Deps> = {}) {
  const steps: { step: string; files: string[] }[] = [];
  const lines: string[] = [];
  let clock = 0;
  const deps: Deps = {
    run: async args => {
      const list = args.includes('--files-from') ? fs.readFileSync(args[args.indexOf('--files-from') + 1], 'utf8').trim().split('\n') : [];
      const step = args.some(arg => arg.endsWith('typecheck-test.ts')) ? 'types' : args.includes('--quick') ? 'quick' : 'files';
      steps.push({ step, files: list });
      clock += 1_000;
      return { ok: true, output: '', ...results(step, list) };
    },
    changed: () => ['lib/thing.ts', 'test/changed.test.ts', 'test/slow.test.ts'],
    free: FREE,
    durations: DURATIONS,
    read: file => file === 'test/names-it.test.ts' ? "import { a } from '../lib/thing';" : 'nothingelse',
    now: () => clock,
    jobs: 4,
    log: line => { lines.push(line); },
    ...over,
  };
  return { deps, steps, text: () => lines.join('\n') };
}

describe('test:before-push', () => {
  test('runs last time\'s failures, the type check, the quick tests, then changed tests before tests that name a changed file', async () => {
    const run = fixture(() => ({}));
    expect(await testBeforePush(['test/failed.test.ts'], run.deps)).toBe(0);
    expect(run.steps).toEqual([
      { step: 'files', files: ['test/failed.test.ts'] },
      { step: 'types', files: [] },
      { step: 'quick', files: [] },
      { step: 'files', files: ['test/changed.test.ts', 'test/names-it.test.ts'] },
    ]);
    expect(run.text()).toContain('left to CI, too slow for the time left: 1 file(s), including test/slow.test.ts');
  });

  test('stops at a failure from last time that still fails', async () => {
    const run = fixture(() => ({ ok: false, output: '[test:free] FAILED FILES: test/failed.test.ts\n' }));
    expect(await testBeforePush(['test/failed.test.ts'], run.deps)).toBe(1);
    expect(run.steps).toHaveLength(1);
    expect(run.text()).toContain('bun run test:before-push test/failed.test.ts');
  });

  test('keeps going after a failure so every one is reported together', async () => {
    const run = fixture((step, files) => step === 'types' ? { ok: false }
      : { ok: false, output: `[test:free] FAILED FILES: ${step === 'quick' ? 'test/quick.test.ts' : files.join(' ')}\n` });
    expect(await testBeforePush([], run.deps)).toBe(1);
    expect(run.steps.map(step => step.step)).toEqual(['types', 'quick', 'files']);
    expect(run.text()).toContain('test-code type check: failed');
    expect(run.text()).toContain('fix them all, then run: bun run test:before-push test/changed.test.ts test/names-it.test.ts test/quick.test.ts');
  });

  test('a failure that names no test file still fails the run', async () => {
    const run = fixture(step => step === 'quick' ? { ok: false, output: 'crashed' } : {});
    expect(await testBeforePush([], run.deps)).toBe(1);
    expect(run.text()).toContain('quick tests: failed without naming a test file');
  });

  test('says so when there is no base branch to compare with', async () => {
    const run = fixture(() => ({}), { changed: () => null });
    expect(await testBeforePush([], run.deps)).toBe(0);
    expect(run.steps.map(step => step.step)).toEqual(['types', 'quick']);
    expect(run.text()).toContain('no base branch found');
  });

  test('refuses a named file that is not a free test, before running anything', async () => {
    const run = fixture(() => ({}));
    await expect(testBeforePush(['test/missing.test.ts'], run.deps)).rejects.toThrow('not in the free planned set');
    expect(run.steps).toEqual([]);
  });

  test('fits the shortest files of the first group first, and never one file longer than the time left', () => {
    const durations = { a: 10_000, b: 5_000, c: 40_000, d: 1_000 };
    expect(fitInTime([['a', 'b', 'c'], ['d', 'new']], durations, 60_000, 0.5, 4)).toEqual({ run: ['b', 'a', 'd', 'new'], left: ['c'] });
    expect(fitInTime([['a', 'b'], ['d']], durations, 8_000, 0.5, 1)).toEqual({ run: ['b', 'a', 'd'], left: [] });
    expect(fitInTime([['a', 'd']], durations, -5, 0.5, 4)).toEqual({ run: [], left: ['d', 'a'] });
  });

  test('matches a whole file name, and a common name only by its path', () => {
    const text: Record<string, string> = {
      'test/a.test.ts': "from '../lib/thing'", 'test/b.test.ts': 'somethingelse', 'test/c.test.ts': 'ship/SKILL.md', 'test/d.test.ts': 'review/SKILL.md',
    };
    const find = (...changed: string[]) => filesNaming(changed, Object.keys(text), file => text[file]);
    expect(find('lib/thing.ts')).toEqual(['test/a.test.ts']);
    expect(find('ship/SKILL.md.tmpl')).toEqual(['test/c.test.ts']);
    expect(find('test/a.test.ts', 'changelog.d/thing.md')).toEqual([]);
  });

  test('reads the arguments and the failed files the test runner prints', () => {
    expect(parseArgs(['./test/a.test.ts', '--minutes', '3', 'test/a.test.ts'])).toEqual({ files: ['test/a.test.ts'], minutes: 3 });
    expect(() => parseArgs(['--minutes', '0'])).toThrow('--minutes needs a number above 0');
    expect(() => parseArgs(['--all'])).toThrow('unknown option --all');
    expect(failedFilesIn('x\n[test:free] FAILED FILES: test/a.test.ts test/b.test.ts\ny')).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });

  test('counts committed, edited and untracked files against the base branch', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'before-push-'));
    const git = (...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8', timeout: 30_000 });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    try {
      git('init', '-q', '-b', 'main');
      for (const file of ['same.ts', 'edited.ts', 'gone.ts']) write(file, 'one');
      git('add', '.');
      git('commit', '-qm', 'base');
      expect(changedFiles(root)).toBeNull();
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('checkout', '-qb', 'work');
      write('committed.ts', 'new');
      git('rm', '-q', 'gone.ts');
      git('add', '.');
      git('commit', '-qm', 'work');
      write('edited.ts', 'two');
      write('new file.ts', 'new');
      expect(changedFiles(root)?.sort()).toEqual(['committed.ts', 'edited.ts', 'new file.ts']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
