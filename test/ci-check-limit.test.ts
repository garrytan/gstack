/** scripts/ci-check-limit.ts: what a pull request is told about slow checks and about tests it takes away. */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { lessTested, LIMIT_FILE, slowWarning, type TimedJob } from '../scripts/ci-check-limit';

const ROOT = path.resolve(import.meta.dir, '..');
const time = (seconds: number) => new Date(Date.UTC(2027, 0, 2, 9) + seconds * 1000).toISOString();
const job = (name: string, started: number | null, completed: number | null, conclusion: string | null = 'success'): TimedJob =>
  ({ name, created_at: time(0), started_at: started === null ? null : time(started), completed_at: completed === null ? null : time(completed), conclusion });
const jobs = [job('free-suite (1)', 14, 80), job('free-suite (2)', 46, 128), job('typecheck', 15, 60), job('free-tests', 15, null, null)];

describe('over the time limit', () => {
  test('names the job that ended last, its wait and its run; at the limit it says nothing', () => {
    expect(slowWarning(jobs, Date.parse(time(120)), 120)).toBeNull();
    expect(slowWarning(jobs, Date.parse(time(131)), 120)).toContain('131 s after the push; the limit is 120 s. Last: free-suite (2) ended after 128 s (waited 46 s for a machine, ran 82 s); free-suite (1)');
  });
});

describe('a pull request that tests less', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-limit-')));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => { const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000 }); if (run.status !== 0) throw new Error(run.stderr); };
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  const body = (name: string) => `import { test } from 'bun:test';\n${Array.from({ length: 8 }, (_, n) => `test('${name} ${n}', () => {});`).join('\n')}\n`;

  test('a raised limit, a deleted file and a newly skipped test are named; a moved file, a skip that was there and a lower limit are not', () => {
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 'a@example.com'); git('config', 'user.name', 'A');
    write(LIMIT_FILE, '{"seconds":120}');
    write('test/gone.test.ts', body('gone')); write('test/old-name.test.ts', body('moved'));
    write('test/skips.test.ts', `${body('skips')}test.skip('before', () => {});\n`); write('test/kept.test.ts', `${body('kept')}test.skip('always', () => {});\n`);
    git('add', '-A'); git('commit', '-qm', 'main');
    git('checkout', '-qb', 'change');
    write(LIMIT_FILE, '{"seconds":300}');
    fs.rmSync(path.join(root, 'test/gone.test.ts')); git('mv', 'test/old-name.test.ts', 'test/new-name.test.ts');
    write('test/skips.test.ts', `${body('skips').replace("test('skips 3'", "test.skip('skips 3'")}test.skip('before', () => {});\n`);
    write('test/kept.test.ts', `${body('kept')}\ntest.skip('always', () => { /* said differently */ });\n`);
    git('add', '-A'); git('commit', '-qm', 'change'); git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '-m', 'merge', 'change');

    const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncat <<'J'\n${JSON.stringify({ jobs: [{ ...jobs[0], created_at: new Date().toISOString() }] })}\nJ\n`, { mode: 0o755 });
    const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ci-check-limit.ts')], { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: root, GSTACK_STATE_ROOT: path.join(root, 'state'), GITHUB_STEP_SUMMARY: '', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1' } });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim().split('\n')).toEqual([
      `::warning title=Checks::This pull request raises the limit for its checks from 120 s to 300 s (${LIMIT_FILE}).`,
      '::warning title=Checks::This pull request deletes 1 test file(s): test/gone.test.ts.',
      '::warning title=Checks::This pull request skips 1 more test(s) or group(s) in test/skips.test.ts.',
    ]);
    expect(lessTested(120, 60, [])).toEqual([]);
    expect(lessTested(null, 120, [])).toEqual([]);
  }, 60_000);
});
