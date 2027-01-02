/**
 * Long test files run in parts on different CI machines (scripts/lib/free-parts.ts).
 * These run the real runner on real bun children: every test of a divided file
 * runs exactly once, and a lost, doubled or renamed test can't slip through.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { testFileOf, testFilesOf } from '../lib/free-test-part';
import { BUILDS_ON_EARLIER_TESTS, partsOf, planCoverageProblem, planNames, plannedNamesRunner, readFreeTestTimes, type FreeTestTimes } from '../scripts/lib/free-parts';
import { collectFreeTestFiles, createFreeCiPlan, loadFreeTestDurations, runFreeShard, validateFreeCiPlan, verifyFreeCiResults, type FreeCiPlan, type FreeCiResult, type FreeShardOutcome } from '../scripts/test-free-shards';

const ROOT = path.resolve(import.meta.dir, '..');
const LONG = 'test/long.test.ts';
const SHORT = 'test/short.test.ts';
const DURATIONS = { [LONG]: 60_000, [SHORT]: 10 };
const TIMES: FreeTestTimes = { [LONG]: { 'Group (a) one [x]': 300, 'Group (a) inner two': 290, 'chain first': 200, 'chain second': 190, 'top $1.00|': 280 } };
const BODY = `
  import { describe, expect, test } from 'bun:test';
  describe('Group (a)', () => {
    test('one [x]', () => { expect(1).toBe(1); });
    test.skip('skipped', () => {});
    test.todo('later');
    describe('inner', () => { test('two', () => { expect(1).toBe(1); }); });
  });
  test('top $1.00|', () => {});
  test('top $1.00', () => {});
  test.each([1, 2])('same name', () => {});
  describe('chain', () => {
    test('first', () => {});
    test('second', () => {});
  });
`;

let directory = '';
beforeAll(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'free-parts-')));
  fs.mkdirSync(path.join(directory, 'test'));
  fs.mkdirSync(path.join(directory, 'scripts'));
  fs.writeFileSync(path.join(directory, SHORT), `import { test } from 'bun:test'; test('quick', () => {});`);
  fs.writeFileSync(path.join(directory, 'scripts/free-test-times.json'), JSON.stringify({ tests: TIMES }));
});
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

/** Plan LONG and SHORT as CI does and run every planned shard. */
async function runPlan(body: string): Promise<{ plan: FreeCiPlan; results: FreeCiResult[] }> {
  fs.writeFileSync(path.join(directory, LONG), body);
  const { names, durations } = planNames([LONG, SHORT], DURATIONS, TIMES);
  const plan = createFreeCiPlan(names, 2, durations, 'rev');
  validateFreeCiPlan(plan, [LONG, SHORT], 'rev');
  const run = plannedNamesRunner((files, shard, total, options) => runFreeShard(files, shard, total, { ...options, rootDir: directory, quiet: true, log: () => {}, testCounts: true }), () => DURATIONS, directory);
  const outcomes = await Promise.all(plan.shards.map(shard => run(shard.files, shard.shard, plan.shards.length, { wallTimeoutMs: 60_000 })));
  return { plan, results: outcomes.map((outcome): FreeCiResult => ({ planId: plan.id, revision: 'rev', outcome, retry: null })) };
}
const testsRan = (results: FreeCiResult[]) => results.reduce((sum, { outcome }) => sum + outcome.summary!.testsRan!, 0);
const longCounts = (outcome: FreeShardOutcome) => Object.entries(outcome.counts!.files).filter(([name]) => testFileOf(name) === LONG);

describe('a long test file in parts', () => {
  test('every test runs exactly once across the parts, skipped, todo and same-named ones included', async () => {
    const { plan, results } = await runPlan(BODY);
    expect(plan.shards.flatMap(shard => shard.files).sort()).toEqual([`${LONG} [1/3]`, `${LONG} [2/3]`, `${LONG} [3/3]`, SHORT]);
    expect(results.map(({ outcome }) => outcome.status)).toEqual(['passed', 'passed']);
    expect(testsRan(results)).toBe(11);
    expect(results.flatMap(({ outcome }) => longCounts(outcome)).map(([, counts]) => counts.listed)).toEqual([10, 10, 10]);
    expect(() => verifyFreeCiResults(plan, results)).not.toThrow();
  }, 60_000);

  test('a new test runs in the last part, and a part whose tests were all renamed passes only because the last part runs them', async () => {
    const { plan, results } = await runPlan(BODY.replace("test('one [x]'", "test('renamed'").replace("test('top $1.00|'", "test('renamed too'") + `test('brand new', () => {});`);
    expect(results.map(({ outcome }) => outcome.status)).toEqual(['passed', 'passed']);
    expect(testsRan(results)).toBe(12);
    expect(() => verifyFreeCiResults(plan, results)).not.toThrow();
  }, 60_000);

  test('a failing test turns its part red under the planned name', async () => {
    const { plan, results } = await runPlan(BODY.replace("describe('inner', () => { test('two', () => { expect(1).toBe(1)", "describe('inner', () => { test('two', () => { expect(1).toBe(2)"));
    const failed = results.filter(({ outcome }) => outcome.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].outcome.failures!.map(({ testName }) => testName)).toEqual(['Group (a) > inner > two']);
    expect(testFilesOf(failed[0].outcome.failingFiles)).toEqual([LONG]);
    expect(plan.shards[failed[0].outcome.shard - 1].files).toContain(failed[0].outcome.failingFiles[0]);
    expect(() => verifyFreeCiResults(plan, results)).toThrow('Failed or incomplete CI shard');
  }, 60_000);

  test('a test no part ran, a test two parts ran and a part without a count each fail the collecting job', async () => {
    const { plan, results } = await runPlan(BODY);
    const edit = (change: (counts: { tests: number; listed?: number }) => void) => {
      const copy = structuredClone(results);
      change(longCounts(copy.find(({ outcome }) => longCounts(outcome).length)!.outcome)[0][1]);
      return () => verifyFreeCiResults(plan, copy);
    };
    expect(edit(counts => { counts.tests -= 1; })).toThrow(`ran 9 of its 10 tests`);
    expect(edit(counts => { counts.tests += 1; })).toThrow(`ran 11 of its 10 tests`);
    expect(edit(counts => { counts.listed! += 1; })).toThrow('list different tests');
    expect(edit(counts => { delete counts.listed; })).toThrow('reported no test count');
  }, 60_000);
});

describe('how a file is divided', () => {
  const selected = (keep: Record<string, 'file' | string[]>, name: string) =>
    partsOf(LONG, 60_000, TIMES, keep).filter(part => new RegExp(part.pattern).test(name)).map(part => part.name);

  test('tests that build on each other stay in one part, also ones added later', () => {
    const keep = { [LONG]: ['chain '] };
    expect(selected(keep, 'chain first')).toHaveLength(1);
    for (const name of ['chain second', 'chain added later']) expect(selected(keep, name)).toEqual(selected(keep, 'chain first'));
    expect(partsOf(LONG, 60_000, TIMES, { [LONG]: 'file' })).toEqual([]);
  });

  test('a short, unrecorded or unmeasured file stays whole', () => {
    for (const [ms, times] of [[30_000, TIMES], [60_000, {}], [undefined, TIMES], [60_000, { [LONG]: { only: 500 } }]] as const) expect(partsOf(LONG, ms, times)).toEqual([]);
  });

  test('a plan with a part missing, doubled or beside its whole file is refused', () => {
    const [one, two, three] = partsOf(LONG, 60_000, TIMES).map(part => part.name);
    expect(planCoverageProblem([one, two, three, SHORT], [LONG, SHORT])).toBeNull();
    for (const planned of [[one, two, SHORT], [one, two, two, SHORT], [LONG, one, two, three, SHORT], [one, two, three]]) expect(planCoverageProblem(planned, [LONG, SHORT])).not.toBeNull();
  });

  test('the committed times divide the real suite so that each recorded test matches exactly one part', () => {
    const times = readFreeTestTimes(ROOT);
    const durations = loadFreeTestDurations(ROOT)!;
    const divided = Object.keys(times).map(file => ({ file, parts: partsOf(file, durations[file], times).map(part => new RegExp(part.pattern)) })).filter(({ parts }) => parts.length);
    expect(divided.length).toBeGreaterThan(20);
    for (const { file, parts } of divided) for (const name of [...Object.keys(times[file]), 'a test added tomorrow']) expect([name, parts.filter(part => part.test(name)).length]).toEqual([name, 1]);
    const census = new Set(collectFreeTestFiles(ROOT));
    expect(Object.keys(BUILDS_ON_EARLIER_TESTS).filter(file => !census.has(file))).toEqual([]);
  });
});
