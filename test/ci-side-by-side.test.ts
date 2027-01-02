// Value: protects=the macOS job's tests, which run several at once; fails_when=a failing command, or a test file that is gone,
//   passes, or one command's output is lost or mixed into another's; why_new=the steps it replaces stopped at the first
//   failure by themselves; seam=scripts/ci-side-by-side.sh run with real commands; no_claim=which files the job names
import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';

const SCRIPT = path.join(import.meta.dir, '..', 'scripts', 'ci-side-by-side.sh');

function run(...entries: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'side-by-side-'));
  try {
    const r = spawnSync('bash', [SCRIPT, ...entries], { cwd: dir, encoding: 'utf8', timeout: 30_000, env: { ...process.env, RUNNER_TEMP: dir } });
    return { code: r.status, out: r.stdout, err: r.stderr, left: fs.readdirSync(dir) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the commands run at once, and each one prints its whole output in the order given', () => {
  // Each waits for the file the other writes, so neither ends unless both run.
  const meet = (mine: string, other: string) => `echo ${mine} starts; touch ${mine}; for _ in $(seq 100); do [ -e ${other} ] && break; sleep 0.1; done; [ -e ${other} ]; echo ${mine} ends >&2`;
  const r = run(`first: ${meet('a', 'b')}`, `second: ${meet('b', 'a')}`);
  expect(r.code).toBe(0);
  expect(r.out.replace(/after \d+ s/g, 'after N s')).toBe('== first: exit 0 after N s\na starts\na ends\n== second: exit 0 after N s\nb starts\nb ends\n');
});

test.each([0, 1, 2])('one failing command fails the step, the others still finish (number %i)', bad => {
  const r = run(...[0, 1, 2].map(n => `job ${n}: touch ran-${n}; echo out-${n}${n === bad ? '; false; echo not reached' : ''}`));
  expect(r.code).toBe(1);
  for (const n of [0, 1, 2]) expect(r.out).toContain(`== job ${n}: exit ${n === bad ? 1 : 0} after`);
  expect(r.out).toContain(`::error::job ${bad} exited 1`);
  expect(r.out).not.toContain('not reached');
  expect(r.left).toEqual(expect.arrayContaining(['ran-0', 'ran-1', 'ran-2']));
});

test('a test file that does not exist, an entry without a name and an empty call run nothing', () => {
  const gone = run('ok: touch ran', 'tests: bun test test/gone.test.ts');
  expect([gone.code, gone.left]).toEqual([2, []]);
  expect(gone.err).toContain('test/gone.test.ts does not exist');
  expect([run('touch ran').code, run('touch ran').left]).toEqual([2, []]);
  expect(run().code).toBe(2);
});
