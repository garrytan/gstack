/**
 * free-test-shadow (scripts/free-test-shadow.ts) RECORD-ONLY prediction of the
 * free test files a pull request needs.
 *
 * Pinned here:
 *   1. the selection rules — cheap or unknown duration, changed test, changed
 *      file in the transitive import/reference closure, a test that scans
 *      directories, and shared inputs that pick everything;
 *   2. the two historical misses (test/capy-skill-wrapper.test.ts, run
 *      51454604824, and test/setup-codex-scope-aliases.test.ts, run
 *      52182194551): naming a directory covers the files under it, and the
 *      closure reaches paths and bin names written in imported helpers;
 *   3. what could not be checked is named: a missing shard, a failure without
 *      a file name or a missing plan never reads as "nothing missed";
 *   4. never-affects-the-verdict: a predictor error is recorded as an error
 *      and the process still exits 0, and the workflow runs it in a job of its
 *      own that nothing needs and whose steps can all fail or time out.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CHEAP_UNDER_MS, SHARED_INPUTS, findMisses, main, predictFreeTests, readSuiteOutcome, summaryLine, type ShadowPrediction } from '../scripts/free-test-shadow';

const ROOT = path.resolve(import.meta.dir, '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'free-tests.yml');

function fixture(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'free-shadow-'));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  for (const args of [['init', '-q'], ['add', '-A']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000 });
    if (result.status !== 0) throw new Error('git ' + args[0] + ' failed: ' + result.stderr);
  }
  return root;
}

/** A checkout with a duration seed so cheap/slow is controllable in tests. */
const durations = (table: Record<string, number>) => JSON.stringify({ version: 1, recordedAt: '2026-01-01T00:00:00.000Z', durations: table });

describe('free test prediction rules', () => {
  const root = fixture({
    'test/cheap.test.ts': 'export {};\n',
    'test/slow-untouched.test.ts': "// reads nothing\nexport {};\n",
    'test/slow-imports.test.ts': "import { x } from '../lib/target';\nexport const t = x;\n",
    'test/slow-helpers.test.ts': "import { helper } from './helpers/helper';\nexport const t = helper;\n",
    'test/slow-names-dir.test.ts': "const DIR = 'lib/folder';\nexport const d = DIR;\n",
    'test/slow-scanner.test.ts': "const files = fs.readdirSync('lib');\nexport const f = files;\n",
    'test/helpers/helper.ts': "export const helper = 'lib/from-helper.ts';\n",
    'lib/target.ts': 'export const x = 1;\n',
    'lib/folder/one.ts': 'export const one = 1;\n',
    'lib/from-helper.ts': 'export const named = 1;\n',
    'scripts/free-test-durations.json': durations({
      'test/cheap.test.ts': 100, 'test/slow-untouched.test.ts': 60_000, 'test/slow-imports.test.ts': 60_000,
      'test/slow-helpers.test.ts': 60_000, 'test/slow-names-dir.test.ts': 60_000, 'test/slow-scanner.test.ts': 60_000,
    }),
  });
  const predict = (changed: string[]) => predictFreeTests({ root, changed });

  test('a cheap or unseeded test is always picked; a slow untouched one is not', () => {
    const prediction = predict([]);
    expect(prediction.pickedFiles).toContain('test/cheap.test.ts');
    expect(prediction.notPickedFiles).toContain('test/slow-untouched.test.ts');
  });

  test('an unseeded test has an unknown duration, so it is picked', () => {
    const prediction = predict([]);
    expect(prediction.notPickedFiles).not.toContain('test/nonexistent.test.ts');
    expect(prediction.pickedFiles.length + prediction.notPickedFiles.length).toBe(prediction.freeTestFiles);
  });

  test('a changed test picks itself, and a changed file picks the tests that import it', () => {
    expect(predict(['test/slow-untouched.test.ts']).pickedFiles).toContain('test/slow-untouched.test.ts');
    const byImport = predict(['lib/target.ts']);
    expect(byImport.pickedFiles).toContain('test/slow-imports.test.ts');
    expect(byImport.notPickedFiles).toContain('test/slow-untouched.test.ts');
  });

  test('a repository path written in an imported helper picks the test that imports it', () => {
    const prediction = predict(['lib/from-helper.ts']);
    expect(prediction.pickedFiles).toContain('test/slow-helpers.test.ts');
    expect(prediction.notPickedFiles).toContain('test/slow-names-dir.test.ts');
  });

  test('naming a directory covers every file under it (run 51454604824)', () => {
    const prediction = predict(['lib/folder/one.ts']);
    expect(prediction.pickedFiles).toContain('test/slow-names-dir.test.ts');
  });

  test('a test that lists directories is always picked', () => {
    expect(predict([]).pickedFiles).toContain('test/slow-scanner.test.ts');
  });

  test('a shared input picks every free test', () => {
    for (const shared of SHARED_INPUTS) {
      const prediction = predict([shared]);
      expect([shared, prediction.notPickedFiles]).toEqual([shared, []]);
    }
  });

  test('the predicted time share is the picked files\' share of recorded time', () => {
    const prediction = predict([]);
    const seed = JSON.parse(fs.readFileSync(path.join(root, 'scripts/free-test-durations.json'), 'utf8')).durations as Record<string, number>;
    const all = [...prediction.pickedFiles, ...prediction.notPickedFiles];
    const known = all.map(file => seed[file]).filter((ms): ms is number => typeof ms === 'number').sort((a, b) => a - b);
    const median = known[Math.floor(known.length / 2)]!;
    const time = all.map(file => seed[file] ?? median);
    const total = time.reduce((sum, ms) => sum + ms, 0);
    const picked = all.reduce((sum, file, index) => sum + (prediction.pickedFiles.includes(file) ? time[index]! : 0), 0);
    expect(prediction.predictedTimeShare).toBe(Number((picked / total).toFixed(3)));
    expect(prediction.predictedTimeShare).toBeGreaterThan(0);
    expect(prediction.predictedTimeShare).toBeLessThan(1);
  });

  test('the cheap cutoff is under two seconds', () => {
    expect(CHEAP_UNDER_MS).toBe(2000);
  });
});

describe('the two historical misses are fixed generally', () => {
  test('capy-skill-wrapper: a test that names a folder covers the files under it', () => {
    const root = fixture({
      'test/capy-skill-wrapper.test.ts': "const SKILL = path.join(REPO, 'capy/skill/gstack');\nconst BOOT = path.join(SKILL, 'scripts/install.sh');\nexport const b = BOOT;\n",
      'capy/skill/gstack/SKILL.md': '# skill\n',
      'capy/skill/gstack/scripts/install.sh': '#!/bin/sh\n',
      'scripts/free-test-durations.json': durations({ 'test/capy-skill-wrapper.test.ts': 28_714 }),
    });
    const prediction = predictFreeTests({ root, changed: ['capy/skill/gstack/SKILL.md'] });
    expect(prediction.pickedFiles).toContain('test/capy-skill-wrapper.test.ts');
  });

  test('setup-codex-scope-aliases: paths and bin names in an imported helper count', () => {
    const root = fixture({
      'test/setup-codex-scope-aliases.test.ts': "import { install } from './helpers/install-fixture';\nexport const i = install;\n",
      'test/helpers/install-fixture.ts': "export const install = () => 'lib/install-step.ts';\nexport const BIN = 'bin/gstack-doctor';\n",
      'lib/install-step.ts': 'export const step = 1;\n',
      'bin/gstack-doctor': '#!/bin/sh\n',
      'scripts/free-test-durations.json': durations({ 'test/setup-codex-scope-aliases.test.ts': 41_202 }),
    });
    const byPath = predictFreeTests({ root, changed: ['lib/install-step.ts'] });
    expect(byPath.pickedFiles).toContain('test/setup-codex-scope-aliases.test.ts');
    const byBin = predictFreeTests({ root, changed: ['bin/gstack-doctor'] });
    expect(byBin.pickedFiles).toContain('test/setup-codex-scope-aliases.test.ts');
  });
});

const predictionOf = (over: Partial<ShadowPrediction>): ShadowPrediction => ({
  version: 1, cheapUnderMs: 2000, base: null, head: null, changedFiles: [], pickedFiles: ['test/picked.test.ts'],
  notPickedFiles: ['test/unpicked.test.ts'], predictedTimeShare: 0.5, freeTestFiles: 2, failedFiles: [], flakyFiles: [], misses: [],
  shardsPlanned: null, shardsRead: 0, uncheckedShards: [], ...over,
});

/** A plan of `shards` shards beside the given per-shard results, in the runner's own shape. */
function suiteOf(shards: number, results: Array<Record<string, unknown>>): { plan: string; results: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free-shadow-results-'));
  const plan = path.join(directory, 'free-plan.json');
  fs.writeFileSync(plan, JSON.stringify({ shards: Array.from({ length: shards }, (_, index) => ({ shard: index + 1 })) }));
  const out = path.join(directory, 'free-results');
  fs.mkdirSync(out);
  results.forEach((result, index) => fs.writeFileSync(path.join(out, `shard-${index + 1}.json`), JSON.stringify(result)));
  return { plan, results: out };
}
const shardOutcome = (shard: number, status: string, failingFiles: string[] = [], over: Record<string, unknown> = {}) => ({ shard, status, failingFiles, unattributedFailures: 0, ...over });

describe('a miss is visible after the run, and so is what could not be checked', () => {
  test('a failing file the prediction left out is a miss', () => {
    expect(findMisses(predictionOf({}), ['test/unpicked.test.ts', 'test/picked.test.ts'])).toEqual(['test/unpicked.test.ts']);
    expect(findMisses(predictionOf({}), ['test/picked.test.ts'])).toEqual([]);
  });

  test('a file that passed on the retry is flaky, not failed; one that failed twice is failed', () => {
    const suite = suiteOf(3, [
      { outcome: shardOutcome(1, 'failed', ['test/a.test.ts', 'test/b.test.ts']), retry: shardOutcome(1, 'failed', ['test/a.test.ts']) },
      { outcome: shardOutcome(2, 'failed', ['test/c.test.ts']), retry: shardOutcome(2, 'passed') },
      { outcome: shardOutcome(3, 'passed'), retry: null },
    ]);
    expect(readSuiteOutcome(suite.plan, suite.results)).toEqual({
      failedFiles: ['test/a.test.ts'], flakyFiles: ['test/b.test.ts', 'test/c.test.ts'], shardsPlanned: 3, shardsRead: 3, uncheckedShards: [],
    });
  });

  test('a part of a divided file is recorded under its file, so the prediction, which knows only files, can be compared', () => {
    const suite = suiteOf(2, [
      { outcome: shardOutcome(1, 'failed', ['test/a.test.ts [1/2]', 'test/b.test.ts [2/3]']), retry: shardOutcome(1, 'failed', ['test/a.test.ts [1/2]']) },
      { outcome: shardOutcome(2, 'timed-out', [], { inFlight: ['test/c.test.ts [2/2]'] }), retry: null },
    ]);
    expect(readSuiteOutcome(suite.plan, suite.results)).toMatchObject({ failedFiles: ['test/a.test.ts', 'test/c.test.ts'], flakyFiles: ['test/b.test.ts'], uncheckedShards: [] });
  });

  test('a shard without a result, a failure that names no file and an unreadable result are unchecked; a hung file is named', () => {
    const suite = suiteOf(5, [
      { outcome: shardOutcome(1, 'passed'), retry: null },
      { outcome: shardOutcome(2, 'failed', [], { unattributedFailures: 1 }), retry: null },
      { outcome: shardOutcome(3, 'timed-out', [], { unattributedFailures: 1, inFlight: ['test/hung.test.ts'] }), retry: null },
    ]);
    fs.writeFileSync(path.join(suite.results, 'shard-4.json'), 'not json');
    expect(readSuiteOutcome(suite.plan, suite.results)).toEqual({
      failedFiles: ['test/hung.test.ts'], flakyFiles: [], shardsPlanned: 5, shardsRead: 3, uncheckedShards: [2, 3, 4, 5],
    });
    expect(readSuiteOutcome(null, path.join(suite.results, 'missing'))).toEqual({ failedFiles: [], flakyFiles: [], shardsPlanned: null, shardsRead: 0, uncheckedShards: [] });
  });

  test('the summary names the miss or the failed files, and says NOT CHECKED instead of "no miss" when it could not look', () => {
    const line = (over: Partial<ShadowPrediction>) => summaryLine(predictionOf(over));
    const all = { shardsPlanned: 2, shardsRead: 2 };
    expect(line(all)).toEndWith('no named test file failed (2 of 2 shards read)');
    expect(line({ ...all, failedFiles: ['test/picked.test.ts'] })).toContain('no miss: every failed file was picked: test/picked.test.ts');
    expect(line({ ...all, failedFiles: ['test/unpicked.test.ts'], misses: ['test/unpicked.test.ts'] })).toContain('MISS: 1 of 1 failed file(s) not picked: test/unpicked.test.ts');
    expect(line({ shardsPlanned: 2, shardsRead: 1, uncheckedShards: [2] })).toContain('NOT CHECKED: shard(s) 2 of 2');
    expect(line({ shardsRead: 1 })).toContain('NOT CHECKED');
    for (const unread of [line({}), line({ shardsPlanned: 2, uncheckedShards: [1, 2] })]) {
      expect(unread).toContain('misses NOT CHECKED: no shard results');
      expect(unread).not.toContain('no miss');
    }
    expect(line({ error: 'boom' })).toContain('ERROR, nothing was predicted: boom');
  });
});

describe('the recorder never fails the check it records', () => {
  /** A pull request merge commit whose main has moved on since the branch began. */
  function mergedPullRequest() {
    const root = fixture({
      'test/only.test.ts': "import { x } from '../lib/x';\nexport const t = x;\n", 'test/other.test.ts': 'export {};\n',
      'lib/x.ts': 'export const x = 1;\n', 'lib/y.ts': 'export const y = 1;\n',
      'scripts/free-test-durations.json': durations({ 'test/only.test.ts': 5000, 'test/other.test.ts': 5000 }),
    });
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
      if (result.status !== 0) throw new Error('git ' + args[0] + ' failed: ' + result.stderr);
      return result.stdout.trim();
    };
    git('checkout', '-q', '-b', 'trunk'); git('commit', '-qm', 'first');
    git('checkout', '-q', '-b', 'change');
    fs.writeFileSync(path.join(root, 'lib/x.ts'), 'export const x = 2;\n');
    fs.writeFileSync(path.join(root, 'lib/größe.ts'), 'export const z = 1;\n');
    git('add', '-A'); git('commit', '-qm', 'the change');
    const head = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'trunk');
    fs.writeFileSync(path.join(root, 'lib/y.ts'), 'export const y = 2;\n'); git('commit', '-qam', 'someone else');
    const base = git('rev-parse', 'HEAD');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'change');
    return { root, base, head, merge: git('rev-parse', 'HEAD') };
  }

  test('an error is written as the record and the process still exits 0', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'free-shadow-cli-'));
    const out = path.join(directory, 'prediction.json');
    expect(main(['--out', out, '--merge', 'nope', '--root', directory])).toBe(0);
    const record = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(record.error).toBeString();
    expect(record.pickedFiles).toEqual([]);
    expect(main([])).toBe(0);
  });

  test('a merge commit is compared with the main it was tested on, so main\'s newer changes stay out, and the record names its two ends', () => {
    const { root, base, head, merge } = mergedPullRequest();
    const suite = suiteOf(1, [{ outcome: shardOutcome(1, 'failed', ['test/only.test.ts', 'test/other.test.ts']), retry: null }]);
    const out = path.join(root, 'prediction.json');
    expect(main(['--out', out, '--merge', merge, '--plan', suite.plan, '--results', suite.results, '--root', root])).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual({
      version: 1, cheapUnderMs: 2000, base, head, changedFiles: ['lib/größe.ts', 'lib/x.ts'],
      pickedFiles: ['test/only.test.ts'], notPickedFiles: ['test/other.test.ts'], predictedTimeShare: 0.5, freeTestFiles: 2,
      failedFiles: ['test/only.test.ts', 'test/other.test.ts'], flakyFiles: [], misses: ['test/other.test.ts'],
      shardsPlanned: 1, shardsRead: 1, uncheckedShards: [],
    });
  });

  test('a checkout without the merge commit\'s parents records an error instead of comparing the wrong thing', () => {
    const { root, merge } = mergedPullRequest();
    const shallow = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'free-shadow-shallow-')), 'checkout');
    expect(spawnSync('git', ['clone', '-q', '--depth=1', `file://${root}`, shallow], { encoding: 'utf8', timeout: 10_000 }).status).toBe(0);
    const out = path.join(shallow, 'prediction.json');
    expect(main(['--out', out, '--merge', merge, '--root', shallow])).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).error).toContain('git rev-parse failed');
  });

  // Value: protects=the required free-tests check and land from the recorder after a green suite; fails_when=a recording step can turn the check red,
  //   a later step reads what it wrote, or it compares a checkout without the merge commit's parents; seam=free-tests.yml
  test('after a green suite the free-tests job records it in steps that may fail, after everything the check depends on', () => {
    const { steps } = (Bun.YAML.parse(fs.readFileSync(WORKFLOW, 'utf8')) as any).jobs['free-tests'];
    const named = (name: string) => steps.findIndex((step: any) => step.name === name);
    const record = named('Record which free test files this pull request needed');
    const keep = named('Keep the prediction');
    expect(steps[record].run).toContain('scripts/free-test-shadow.ts');
    expect(steps[record].if).toBe("steps.watch.outputs.route == 'tested' && github.event_name == 'pull_request'");
    for (const at of [record, keep]) expect([steps[at].name, steps[at]['continue-on-error'], steps[at]['timeout-minutes']]).toEqual([steps[at].name, true, 1]);
    expect(record).toBeGreaterThan(named('Require exact coverage and complete strict results'));
    expect(record).toBeGreaterThan(named('Record the tested tree'));
    const others = steps.filter((_: any, at: number) => at !== record && at !== keep);
    expect(JSON.stringify(others)).not.toMatch(/free-test-(?:shadow|prediction)|steps\.prediction/);
    expect(steps.find((step: any) => step.uses?.startsWith('actions/checkout@')).with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
  });

  // Value: protects=the required free-tests check, the plan and land from the recorder; fails_when=a job needs it, its artifact is read, a step can
  //   turn it red, or its steps can outlast the job (a job over its limit is cancelled, and land refuses a cancelled check); seam=free-tests.yml
  test('after a red suite it runs in a job nothing needs, whose steps may all fail or time out within the job\'s own limit', () => {
    const { jobs } = Bun.YAML.parse(fs.readFileSync(WORKFLOW, 'utf8')) as any;
    const { 'free-test-shadow': job, 'free-tests': _required, ...others } = jobs;
    expect(job.steps.some((step: any) => step.run?.includes('scripts/free-test-shadow.ts'))).toBe(true);
    expect(JSON.stringify(others)).not.toMatch(/free-test-(?:shadow|prediction)/);
    expect(Object.values(jobs).flatMap((other: any) => other.needs ?? [])).not.toContain('free-test-shadow');
    expect(job['continue-on-error']).toBe(true);
    for (const step of job.steps) expect([step.name ?? step.uses, step['continue-on-error'], step['timeout-minutes'] > 0]).toEqual([step.name ?? step.uses, true, true]);
    expect(job.steps.reduce((sum: number, step: any) => sum + step['timeout-minutes'], 0)).toBeLessThan(job['timeout-minutes']);
    const downloads = Object.values(others).flatMap((other: any) => other.steps).map((step: any) => step.with?.pattern).filter(Boolean) as string[];
    expect(downloads.filter(pattern => new Bun.Glob(pattern).match('free-test-prediction'))).toEqual([]);
    expect(job.steps[0].with).toEqual({ 'persist-credentials': false, 'fetch-depth': 2 });
  });

  test('that job runs on a pull request only when the suite was red, and never on a cancelled run, a push, a reuse or a docs-only change', () => {
    const condition = (Bun.YAML.parse(fs.readFileSync(WORKFLOW, 'utf8')) as any).jobs['free-test-shadow'].if as string;
    const runs = (cancelled: boolean, event: string, suite: string) => new Function('cancelled', 'github', 'needs',
      `return ${condition.replace(/^\$\{\{|\}\}$/g, '').replaceAll('needs.free-suite', "needs['free-suite']")}`)(() => cancelled, { event_name: event }, { 'free-suite': { result: suite } });
    expect(['success', 'failure', 'cancelled'].map(suite => runs(false, 'pull_request', suite))).toEqual([false, true, true]);
    expect([runs(false, 'pull_request', 'skipped'), runs(true, 'pull_request', 'cancelled'), runs(false, 'push', 'success'), runs(false, 'workflow_dispatch', 'success')]).toEqual([false, false, false, false]);
  });
});
