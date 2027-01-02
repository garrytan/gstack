import { describe, expect, test } from 'bun:test';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { compareTimings, medianOf, rangeRank } from '../lib/ci-audit/compare-rule';
import { findWeakenedChecks, findWeakenedTests } from '../lib/ci-audit/compare-workflow';
import { parseRunList, renderCompareReport, runCompare, workingSeconds, type CompareOptions } from '../lib/ci-audit/compare';
import { readTestCounts } from '../lib/ci-audit/test-counts';
import { parseWorkflowYaml } from '../lib/ci-audit/yaml';
import { FetchGitHubTransport, normalizeJob, type HistoryTransport } from '../lib/github-actions-history';

/** A repeatable source of random numbers, so the made-up runs are the same every time. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Run times with a long tail to the slow side, as CI has. */
function madeUpRuns(random: () => number, n: number, middle: number, spread: number): number[] {
  return Array.from({ length: n }, () => {
    const normal = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    return middle * Math.exp(spread * normal) * (random() < 0.05 ? 1.5 : 1);
  });
}

function shareOf(verdict: string, p: { n: number; spread: number; gain: number; seed: number }): number {
  const random = seeded(p.seed);
  const rounds = 1500;
  let hits = 0;
  for (let i = 0; i < rounds; i++) {
    if (compareTimings(madeUpRuns(random, p.n, 600, p.spread), madeUpRuns(random, p.n, 600 * (1 - p.gain), p.spread)).verdict === verdict) hits++;
  }
  return hits / rounds;
}

describe('the rule: faster, no benefit or can\'t tell', () => {
  test('without a real gain, chance alone is called faster in at most 1 of 30 comparisons', () => {
    for (const n of [5, 8, 12]) {
      for (const spread of [0.03, 0.08, 0.15, 0.4]) expect(shareOf('faster', { n, spread, gain: 0, seed: n * 1000 + spread * 100 })).toBeLessThanOrEqual(1 / 30);
    }
  });

  test('a large real gain is usually found with 5 runs, almost always with 10, and hardly ever called no benefit on shaky ones', () => {
    expect(shareOf('faster', { n: 5, spread: 0.05, gain: 0.3, seed: 1 })).toBeGreaterThan(0.75);
    expect(shareOf('faster', { n: 10, spread: 0.05, gain: 0.3, seed: 1 })).toBeGreaterThan(0.95);
    expect(shareOf('no_benefit', { n: 5, spread: 0.3, gain: 0.3, seed: 2 })).toBeLessThan(0.03);
  });

  test('says what the runs allow', () => {
    expect(compareTimings([600, 610, 590, 605, 595], [400, 410, 390, 405, 395])).toMatchObject({ verdict: 'faster', gain_s: 200 });
    expect(compareTimings([600, 610, 590, 605, 595], [601, 611, 589, 606, 596]).verdict).toBe('no_benefit');
    expect(compareTimings([600, 610, 590, 605, 595], [800, 810, 790, 805, 795])).toMatchObject({ verdict: 'no_benefit', gain_s: -200 });
    expect(compareTimings([600, 300, 900, 450, 750], [500, 250, 800, 400, 700]).verdict).toBe('cant_tell');
  });

  test('a gain that is sure but tiny is no benefit, for short and for long jobs', () => {
    expect(compareTimings([20, 20, 20, 20, 20], [17, 17, 17, 17, 17]).verdict).toBe('no_benefit');
    expect(compareTimings([1000, 1000, 1000, 1000, 1000], [970, 970, 970, 970, 970]).verdict).toBe('no_benefit');
  });

  test('fewer than 5 runs on a side never give a verdict', () => {
    expect(compareTimings([600, 600, 600, 600, 600, 600], [100, 100, 100, 100])).toMatchObject({ verdict: 'cant_tell', gain_low_s: null, runs_needed: 5 });
  });

  test('asks for more runs only when that could settle it', () => {
    expect(compareTimings([600, 560, 640, 580, 620], [560, 520, 600, 540, 610]).runs_needed).toBeGreaterThan(5);
    expect(compareTimings([600, 100, 1500, 300, 1100], [590, 100, 1500, 300, 1100]).runs_needed).toBeNull();
  });

  test('uses the published 95% table values', () => {
    expect([rangeRank(5, 5), rangeRank(6, 6), rangeRank(8, 8), rangeRank(5, 10)]).toEqual([3, 6, 14, 9]);
    expect([medianOf([3, 1, 2]), medianOf([4, 1, 2, 3])]).toEqual([2, 2.5]);
  });
});

test('reads run lists: ids, one attempt, a range of attempts', () => {
  expect(parseRunList('12, 13:2,14:1-3', '--before').map((r) => `${r.id}:${r.attempt}`)).toEqual(['12:1', '13:2', '14:1', '14:2', '14:3']);
  expect(parseRunList('12,12', '--before')).toHaveLength(1);
  for (const bad of ['', 'abc', '12:0', '12:3-1', '12;rm', 'https://github.com/a/b/actions/runs/12']) expect(() => parseRunList(bad, '--before')).toThrow();
});

test('time counts while any job works, and not while all of them wait', () => {
  const job = (id: number, from: number, to: number) => normalizeJob({
    id, name: `j${id}`, status: 'completed', conclusion: 'success', created_at: '2026-12-20T10:00:00Z', labels: [], steps: [],
    started_at: new Date(Date.parse('2026-12-20T10:00:00Z') + from * 1000).toISOString(),
    completed_at: new Date(Date.parse('2026-12-20T10:00:00Z') + to * 1000).toISOString(),
  }, 1, 1, '');
  expect(workingSeconds([job(1, 10, 60), job(2, 30, 90), job(3, 500, 520)])).toBe(100);
});

describe('test totals from a job log', () => {
  const stamp = (text: string) => text.split('\n').map((l) => `2026-12-20T10:00:00.1234567Z ${l}`).join('\n');
  const cases: Array<[string, string, { ran: number; failed: number; skipped: number }]> = [
    ['bun', ' 120 pass\n 3 skip\n 1 fail\n 400 expect() calls', { ran: 121, failed: 1, skipped: 3 }],
    ['jest', 'Test Suites: 4 passed, 4 total\nTests:       2 skipped, 40 passed, 42 total', { ran: 40, failed: 0, skipped: 2 }],
    ['vitest', ' Test Files  4 passed (4)\n      Tests  \u001b[1m40 passed\u001b[22m | 2 skipped (42)', { ran: 40, failed: 0, skipped: 2 }],
    ['pytest', '==== 210 passed, 5 skipped, 1 xfailed, 3 warnings in 33.10s ====', { ran: 211, failed: 0, skipped: 5 }],
    ['cargo', 'test result: ok. 31 passed; 0 failed; 2 ignored; 0 measured; 0 filtered out; finished in 1.2s', { ran: 31, failed: 0, skipped: 2 }],
    ['rspec', '50 examples, 1 failure, 4 pending', { ran: 46, failed: 1, skipped: 4 }],
    ['maven', '[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 2', { ran: 10, failed: 0, skipped: 2 }],
    ['go', '--- PASS: TestA (0.00s)\n--- SKIP: TestB (0.00s)\nok  \tacme/app\t0.2s', { ran: 1, failed: 0, skipped: 1 }],
    ['go (packages)', 'ok  \tacme/app\t0.2s\nok  \tacme/lib\t(cached)', { ran: 1, failed: 0, skipped: 1 }],
    ['playwright', '  2 skipped\n  18 passed (41.2s)', { ran: 18, failed: 0, skipped: 2 }],
    ['unittest', 'Ran 9 tests in 0.1s\n\nOK (skipped=2)', { ran: 7, failed: 0, skipped: 2 }],
  ];
  for (const [runner, log, want] of cases) {
    test(runner, () => expect(readTestCounts(stamp(log))).toEqual({ ...want, runners: [runner] }));
  }

  test('reads the total from bun\'s last line when a wrapper hides the rest', () => {
    expect(readTestCounts(stamp('Ran 1293 tests across 52 files. [136.50s]\nRan 1 test across 1 file. [7.54s]'))).toEqual({ ran: 1294, failed: 0, skipped: null, runners: ['bun'] });
    expect(readTestCounts(stamp(' 10 pass\n 2 skip\n 1 fail\nRan 13 tests across 2 files. [1.00s]'))).toEqual({ ran: 11, failed: 1, skipped: 2, runners: ['bun'] });
    expect(readTestCounts(stamp(' 10 pass\n 2 skip\n 0 fail\nRan 12 tests across 2 files. [1.00s]\nRan 5 tests across 1 file. [1.00s]'))).toMatchObject({ ran: 17, skipped: null });
  });

  test('adds up several commands, and says nothing when no test runner spoke', () => {
    expect(readTestCounts(stamp(' 10 pass\n 0 fail\nmore\n 5 pass\n 0 fail'))?.ran).toBe(15);
    expect(readTestCounts(stamp('Compiling...\n3 files changed\nDone in 4.1s'))).toBeNull();
  });
});

describe('changes that make a run green or short without making it faster', () => {
  const wf = (job: string) => parseWorkflowYaml('.github/workflows/ci.yml', `on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n${job}`);
  const plain = '    timeout-minutes: 10\n    steps:\n      - name: Test\n        run: npm test\n';

  test('names each one in the workflow', () => {
    const gained = (job: string) => findWeakenedChecks(wf(plain), wf(job)).join('; ');
    expect(gained(plain)).toBe('');
    expect(gained(`    continue-on-error: true\n${plain}`)).toContain('continue-on-error');
    expect(gained(plain.replace('10', '30'))).toContain('longer timeout');
    expect(gained(plain.replace('    timeout-minutes: 10\n', ''))).toContain('longer timeout');
    expect(gained(plain.replace('npm test', 'npm test || true'))).toContain('ignores more failed commands');
    expect(gained(plain.replace('npm test', 'npx playwright test --retries=2'))).toContain('retries');
    expect(findWeakenedChecks(parseWorkflowYaml('ci.yml', 'on: push\njobs:\n  lint: { runs-on: a, steps: [{ run: x }] }\n  test: { runs-on: a, steps: [{ run: x }] }\n'), parseWorkflowYaml('ci.yml', 'on: push\njobs:\n  test: { runs-on: a, steps: [{ run: x }] }\n'))).toEqual(['job "lint" is gone from the workflow']);
  });

  test('going the other way is fine', () => {
    expect(findWeakenedChecks(wf(`    continue-on-error: true\n${plain.replace('10', '30')}`), wf(plain))).toEqual([]);
  });

  test('sees skips and retries added to test files, and says when it could not look', () => {
    const files = (patch: string | undefined, filename = 'test/a.test.ts') => ({ files: [{ filename, patch, changes: 2 }] });
    expect(findWeakenedTests(files('+test.skip("a", () => {})\n-test("a", () => {})'))).toEqual(['test/a.test.ts skips more tests']);
    expect(findWeakenedTests(files('+  @pytest.mark.skip\n', 'test_a.py'))).toHaveLength(1);
    expect(findWeakenedTests(files('-test.skip("a")\n+test("a")'))).toEqual([]);
    expect(findWeakenedTests(files('+Use test.skip( sparingly', 'docs/a.md'))).toEqual([]);
    expect(findWeakenedTests({ files: [{ filename: 'test/new.test.ts', status: 'added', patch: '+test.skip("a")', changes: 1 }] })).toEqual([]);
    expect(findWeakenedTests(files(undefined))).toBeNull();
    expect(findWeakenedTests(null)).toBeNull();
  });
});

interface FakeRun {
  id: number;
  seconds: number;
  sha?: string;
  conclusion?: string;
  log?: string | null;
  labels?: string[];
  jobs?: string[];
  attempts?: number;
  /** Attempt 2 kept this many seconds of a job from attempt 1. */
  partialRerun?: boolean;
}

const WORKFLOW = 'on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    steps: [{ run: bun test }]\n';

function fakeGitHub(runs: FakeRun[], opts: { workflows?: Record<string, string>; compare?: unknown } = {}): HistoryTransport {
  const start = Date.parse('2026-12-20T10:00:00Z');
  const iso = (s: number) => new Date(start + s * 1000).toISOString();
  return {
    getRateLimitSnapshot: () => ({ remaining: 4000, resetAtMs: null }),
    async getText(route) {
      const run = runs.find((r) => route === `repos/acme/app/actions/jobs/${r.id * 10}/logs`);
      return run ? (run.log === undefined ? ' 100 pass\n 0 fail\n' : run.log) : '';
    },
    async getJson(route) {
      const ok = (data: unknown) => ({ status: 200, headers: {}, data });
      const m = /^repos\/acme\/app\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(\/jobs)?/.exec(route);
      const run = m && runs.find((r) => r.id === Number(m[1]));
      if (run && m[3]) {
        return ok({ jobs: (run.jobs ?? ['test']).map((name, i) => ({
          id: run.id * 10 + i, name, status: 'completed', conclusion: run.conclusion ?? 'success', labels: run.labels ?? ['ubuntu-latest'], steps: [],
          created_at: iso(0), started_at: iso(run.partialRerun && m[2] === '2' ? -5000 : 20), completed_at: iso(20 + run.seconds),
        })) });
      }
      if (run) {
        return ok({
          id: run.id, name: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: run.sha ?? 'aaa', head_branch: 'x', workflow_id: 1, status: 'completed',
          conclusion: run.conclusion ?? 'success', run_attempt: Number(m![2] ?? run.attempts ?? 1), created_at: iso(0), run_started_at: iso(0), updated_at: iso(run.seconds + 20),
        });
      }
      const file = /contents\/\.github\/workflows\/ci\.yml\?ref=(\w+)/.exec(route);
      if (file) return ok({ content: Buffer.from(opts.workflows?.[file[1]!] ?? WORKFLOW).toString('base64') });
      if (route.startsWith('repos/acme/app/compare/')) return ok(opts.compare ?? { files: [] });
      throw new Error(`unexpected call: ${route}`);
    },
  };
}

const BEFORE = [600, 610, 590, 605, 595];
const AFTER = [400, 410, 390, 405, 395];
const side = (first: number, times: number[], more: Partial<FakeRun> = {}): FakeRun[] => times.map((seconds, i) => ({ id: first + i, seconds, ...more }));
const ids = (runs: FakeRun[]) => runs.map((r) => r.id).join(',');

function compare(before: FakeRun[], after: FakeRun[], gh: Parameters<typeof fakeGitHub>[1] = {}, opts: Partial<CompareOptions> = {}) {
  return runCompare({ repoRoot: '/tmp', repo: 'acme/app', before: ids(before), after: ids(after), transport: fakeGitHub([...before, ...after], gh), ...opts });
}

describe('comparing real runs', () => {
  test('faster, with the numbers that show it', async () => {
    const r = await compare(side(1, BEFORE), side(11, AFTER, { sha: 'bbb' }));
    expect(r).toMatchObject({ verdict: 'faster', blockers: [], before: { median_s: 600, slowest_s: 610, green: 5, median_queue_s: 20, tests: { ran: 100 } }, after: { median_s: 400 } });
    expect(renderCompareReport(r)).toContain('**Faster: 10m00s before, 6m40s after');
  });

  test('does not call it faster when the after-runs do less', async () => {
    const before = side(1, BEFORE);
    const blocked = async (more: Partial<FakeRun>, gh: Parameters<typeof fakeGitHub>[1] = {}, opts: Partial<CompareOptions> = {}) => {
      const r = await compare(before, side(11, AFTER, { sha: 'bbb', ...more }), gh, opts);
      expect(r.verdict).toBe('cant_tell');
      return r.blockers.join('; ');
    };
    expect(await blocked({ log: ' 90 pass\n 0 fail\n' })).toContain('fewer tests ran: 90 instead of 100');
    expect(await blocked({ log: ' 100 pass\n 7 skip\n 0 fail\n' })).toContain('more tests were skipped');
    expect(await blocked({ log: null })).toContain('could not be read');
    expect(await blocked({ labels: ['ubuntu-latest-16-cores'] })).toContain('job "test" ran on other runners: ubuntu-latest before, ubuntu-latest-16-cores after');
    expect(await blocked({}, { workflows: { bbb: WORKFLOW.replace('minutes: 10', 'minutes: 60') } })).toContain('longer timeout');
    expect(await blocked({}, { compare: { files: [{ filename: 'a.test.ts', changes: 1, patch: '+it.skip("x")' }] } })).toContain('a.test.ts skips more tests');
  });

  test('a job that disappears counts, one split into shards does not as long as the tests are all there', async () => {
    const before = side(1, BEFORE, { jobs: ['test', 'lint'] });
    expect((await compare(before, side(11, AFTER, { jobs: ['test'] }))).blockers).toEqual(['job "lint" ran before but not after']);
    const sharded = side(11, AFTER, { jobs: ['test (1/2)', 'test (2/2)', 'lint'] });
    expect((await compare(before, sharded)).verdict).toBe('faster');
    expect((await compare(before, sharded, {}, { noTests: true })).verdict).toBe('cant_tell');
  });

  test('failed runs are not timed, and failing more often is not faster', async () => {
    const after = [...side(11, AFTER), { id: 21, seconds: 5, conclusion: 'failure' }];
    const r = await compare(side(1, BEFORE), after);
    expect(r).toMatchObject({ verdict: 'cant_tell', after: { green: 5, failed: 1, median_s: 400 } });
    expect(r.blockers[0]).toContain('1 of 6 after-runs failed');
  });

  test('cancelled runs and partial re-runs are left out, with the reason', async () => {
    const after: FakeRun[] = [...side(11, AFTER), { id: 21, seconds: 5, conclusion: 'cancelled' }];
    expect((await compare(side(1, BEFORE), after)).after.left_out).toEqual([{ ref: '21', reason: 'ended as cancelled' }]);
    const rerun: FakeRun[] = [{ id: 31, seconds: 400, attempts: 2, partialRerun: true }];
    const r = await compare(side(1, BEFORE), rerun, {}, { after: '31:1-2' });
    expect(r.after.left_out).toEqual([{ ref: '31:2', reason: 'this attempt re-ran only some jobs' }]);
    expect(r.summary).toContain('it takes at least 5 on each side');
  });

  test('one job alone, and a mistake in the request', async () => {
    const r = await compare(side(1, BEFORE, { jobs: ['test', 'lint'] }), side(11, AFTER, { jobs: ['test', 'lint'] }), {}, { job: 'test' });
    expect(r).toMatchObject({ job: 'test', verdict: 'faster', jobs: [] });
    await expect(compare(side(1, BEFORE), side(1, BEFORE))).rejects.toThrow('on both sides');
  });

  test('a log with only a total counts when the change itself shows no new skip', async () => {
    const before = side(1, BEFORE, { log: 'Ran 100 tests across 9 files. [9.00s]' });
    const after = (total: number) => side(11, AFTER, { sha: 'bbb', log: `Ran ${total} tests across 9 files. [9.00s]` });
    const r = await compare(before, after(100), { compare: { files: [{ filename: 'scripts/times.json', changes: 9000 }] } });
    expect(r).toMatchObject({ verdict: 'faster', after: { tests: { ran: 100, skipped: null } } });
    expect((await compare(before, after(90))).blockers).toEqual(['fewer tests in all: 90 instead of 100']);
    expect((await compare(before, after(100), { compare: { files: [{ filename: 'a.test.ts', changes: 9000 }] } })).blockers.join()).toContain('do not say how many tests were skipped');
    expect((await compare(before, side(11, AFTER, { sha: 'bbb', log: ' 90 pass\n 10 skip\n 0 fail\n' }))).blockers).toEqual([]);
  });

  test('a job that only one side ran does not make the runners differ', async () => {
    const before = side(1, BEFORE, { jobs: ['test', 'plan'] });
    const after = side(11, AFTER, { jobs: ['test'] });
    const gh = fakeGitHub([...before, ...after]);
    const transport: HistoryTransport = { ...gh, async getJson(route) {
      const res = await gh.getJson(route);
      for (const j of (res.data as { jobs?: Array<{ name: string; labels: string[] }> }).jobs ?? []) if (j.name === 'plan') j.labels = ['small'];
      return res;
    } };
    expect((await compare(before, after, {}, { transport })).blockers).toEqual(['job "plan" ran before but not after']);
  });

  test('with --job, only that job\'s part of the workflow file counts', async () => {
    const two = (test: string, lint: string) => `on: pull_request\njobs:\n  lint:\n    runs-on: a\n    timeout-minutes: 5\n    steps: [{ run: ${lint} }]\n  test:\n    runs-on: a\n    timeout-minutes: 5\n    steps: [{ run: ${test} }]\n`;
    const jobs = { jobs: ['test', 'lint'] };
    const against = async (after: string, opts: Partial<CompareOptions>) => (await compare(side(1, BEFORE, { ...jobs, sha: 'aaa' }), side(11, AFTER, { ...jobs, sha: 'bbb' }), { workflows: { aaa: two('bun test', 'lint'), bbb: after } }, opts)).blockers;
    const looseLint = two('bun test', 'lint || true').replace('timeout-minutes: 5', 'timeout-minutes: 50');
    expect(await against(looseLint, {})).toHaveLength(2);
    expect(await against(looseLint, { job: 'test' })).toEqual([]);
    expect(await against(two('bun test || true', 'lint'), { job: 'test' })).toEqual(['the workflow ignores more failed commands than before']);
  });

  test('one job covers its numbered parts, and only those', async () => {
    const parts = ['E2E (slow) 1', 'E2E (slow) 2', 'lint'];
    const r = await compare(side(1, BEFORE, { jobs: parts }), side(11, AFTER, { jobs: parts }), {}, { job: 'E2E (slow)' });
    expect(r).toMatchObject({ verdict: 'faster', before: { median_s: 600, median_runner_min: 20 } });
  });

  test('without a gain it names the job that sets the time', async () => {
    const r = await compare(side(1, BEFORE, { jobs: ['test', 'lint'] }), side(11, BEFORE, { jobs: ['test', 'lint'] }));
    expect(r.notes.join(' ')).toContain('"test" in 10 ');
    expect((await compare(side(1, BEFORE), side(11, BEFORE))).notes.join(' ')).not.toContain('longest job');
  });

  test('every verdict exits 0, and JSON carries it', async () => {
    const before = side(1, BEFORE);
    const after = side(11, BEFORE);
    let out = '';
    const code = await ciAuditMain(['compare', '--repo', 'acme/app', '--before', ids(before), '--after', ids(after), '--json'], {
      stdout: (s) => { out += s; }, stderr: () => {}, transport: fakeGitHub([...before, ...after]),
    });
    expect([code, JSON.parse(out).verdict]).toEqual([0, 'no_benefit']);
    expect(await ciAuditMain(['compare', '--repo', 'acme/app', '--before', '1'], { stdout: () => {}, stderr: () => {} })).toBe(2);
  });
});

test('a job log is fetched from its storage host without the GitHub token', async () => {
  const calls: Array<{ url: string; token: boolean }> = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), token: new Headers(init?.headers).has('authorization') });
    return calls.length === 1
      ? new Response(null, { status: 302, headers: { location: 'https://storage.example.com/log?sig=x' } })
      : new Response(' 3 pass\n');
  }) as typeof fetch;
  const transport = new FetchGitHubTransport({ token: 'test-token', fetchFn, deadlineMs: Date.now() + 60_000 });
  expect(await transport.getText('repos/acme/app/actions/jobs/1/logs')).toBe(' 3 pass\n');
  expect(calls.map((c) => c.token)).toEqual([true, false]);
});
