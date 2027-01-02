/**
 * scripts/free-tests-watch.ts: when the required `free-tests` job may count the run as passed. The jobs are GitHub's own list
 * (repos/<repo>/actions/runs/<id>/attempts/<n>/jobs), faked here; the workflow's real step names are compared with the script's.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { allFinished, LAST_STEPS, NO_MACOS_STEP, watchVerdict, type WatchJob } from '../scripts/free-tests-watch';

const workflow = Bun.YAML.parse(fs.readFileSync(path.resolve(import.meta.dir, '../.github/workflows/free-tests.yml'), 'utf8')) as any;
const lastSteps = (name: string) => LAST_STEPS[name.replace(/^free-suite \(\d+\)$/, 'free-suite') as keyof typeof LAST_STEPS];
const passed = (name: string, status = 'completed'): WatchJob =>
  ({ name, status, conclusion: status === 'completed' ? 'success' : null, steps: lastSteps(name).map(step => ({ name: step, conclusion: 'success' })) });
const names = ['free-plan', 'free-suite (1)', 'free-suite (2)', 'typecheck', 'quick-bun-default', 'macos-named-regressions (1)', 'macos-named-regressions (2)'];
const run = (over: Record<string, WatchJob | null> = {}) => [...names.map(name => (name in over ? over[name]! : passed(name))).filter(Boolean), { name: 'free-tests', status: 'in_progress', conclusion: null }];
const verdict = (jobs: WatchJob[], settled = false, pullRequest = true) => watchVerdict(jobs, { shards: [1, 2], pullRequest, settled });

describe('the required job passes only on every planned shard and every required job', () => {
  test('all passed, and a job whose last test step passed counts before GitHub closes the job', () => {
    expect(verdict(run())).toEqual({ state: 'tested', macos: 'success' });
    expect(verdict(run({ 'free-suite (2)': passed('free-suite (2)', 'in_progress'), 'macos-named-regressions (1)': passed('macos-named-regressions (1)', 'in_progress') }))).toEqual({ state: 'tested', macos: 'success' });
  });

  test.each(names)('%s: still running waits, any other end than success fails, and a missing one never passes', name => {
    const half = { name, status: 'in_progress', conclusion: null, steps: lastSteps(name).slice(0, -1).map(step => ({ name: step, conclusion: 'success' })) };
    expect(verdict(run({ [name]: half }))).toEqual({ state: 'waiting', on: [name] });
    expect(verdict(run({ [name]: { name, status: 'queued', conclusion: null, steps: [] } }))).toEqual({ state: 'waiting', on: [name] });
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'action_required', 'neutral']) {
      expect([conclusion, verdict(run({ [name]: { ...passed(name), conclusion } })).state]).toEqual([conclusion, 'failed']);
    }
    expect(verdict(run({ [name]: { ...half, status: 'completed', conclusion: 'success' } })).state).toBe('failed');
    expect(verdict(run({ [name]: null }))).toEqual({ state: 'waiting', on: [name] });
    expect(verdict(run({ [name]: null }), true)).toEqual({ state: 'failed', why: [`${name} never started`] });
    expect(verdict([...run(), passed(name)]).state).toBe('failed');
  });

  test('the first failure ends the wait while other jobs still run', () => {
    expect(verdict(run({ 'free-suite (1)': { name: 'free-suite (1)', status: 'completed', conclusion: 'failure' }, typecheck: null }))).toEqual({ state: 'failed', why: ['free-suite (1) concluded failure'] });
  });

  test('only docs-scope, once it succeeded on a pull request, lets the check pass without the macOS regressions', () => {
    const scope = (status: string, steps: string[], conclusion = 'success'): WatchJob => ({ name: 'docs-scope', status, conclusion: status === 'completed' ? conclusion : null, steps: steps.map(name => ({ name, conclusion: 'success' })) });
    const queued = { 'macos-named-regressions (1)': { name: 'macos-named-regressions (1)', status: 'queued', conclusion: null }, 'macos-named-regressions (2)': { name: 'macos-named-regressions (2)', status: 'queued', conclusion: null } };
    const on = Object.keys(queued);
    expect(verdict([...run(queued), scope('in_progress', [NO_MACOS_STEP])])).toEqual({ state: 'waiting', on });
    expect(verdict([...run(queued), scope('completed', [NO_MACOS_STEP])])).toEqual({ state: 'tested', macos: 'skipped' });
    expect(verdict([...run(queued), scope('completed', [])])).toEqual({ state: 'waiting', on });
    expect(verdict([...run(queued), scope('completed', [NO_MACOS_STEP], 'failure')])).toEqual({ state: 'waiting', on });
    expect(verdict([...run(queued), scope('completed', [NO_MACOS_STEP])], false, false)).toEqual({ state: 'waiting', on });
  });

  test('a job skipped while docs-scope is still ending waits for its answer', () => {
    const skipped = run({ typecheck: { name: 'typecheck', status: 'completed', conclusion: 'skipped' } });
    expect(verdict([...skipped, { name: 'docs-scope', status: 'in_progress', conclusion: null }])).toEqual({ state: 'waiting', on: ['typecheck'] });
    expect(verdict([...skipped, { name: 'docs-scope', status: 'completed', conclusion: 'success' }]).state).toBe('failed');
  });

  test('the run is finished once every job but this one and the record-only one has ended', () => {
    expect(allFinished(run())).toBe(true);
    expect(allFinished([...run(), { name: 'free-test-shadow', status: 'queued', conclusion: null }])).toBe(true);
    expect(allFinished(run({ typecheck: { name: 'typecheck', status: 'queued', conclusion: null } }))).toBe(false);
    expect(allFinished([{ name: 'free-tests', status: 'in_progress', conclusion: null }])).toBe(false);
  });
});

// Value: protects=a test step added after the ones the script waits for would fail without turning the required check red;
//   fails_when=a required job gets a later step that can fail, or one of the named steps is renamed or may fail quietly;
//   why_new=`needs` read the whole job, the script reads steps; seam=LAST_STEPS against the workflow
test.each(Object.keys(LAST_STEPS))('%s: nothing that can fail comes after the steps the required job waits for', name => {
  const part = / \((\d+)\)$/.exec(name);
  const steps = (workflow.jobs[name.replace(/ \(\d+\)$/, '')].steps as any[]).filter(s => !part || !/^matrix\.part == \d+$/.test(s.if ?? '') || s.if === `matrix.part == ${part[1]}`);
  const named = LAST_STEPS[name as keyof typeof LAST_STEPS].map(step => steps.findIndex(s => s.name === step));
  expect(named.every((at, n) => at >= 0 && (n === 0 || at > named[n - 1]!))).toBe(true);
  for (const at of named) expect([steps[at].name, steps[at]['continue-on-error']]).toEqual([steps[at].name, undefined]);
  const reports = ['Detect recovered failures for log retention', 'Upload shard logs on failure or recovered retry'];
  expect(steps.slice(named.at(-1)! + 1).map(step => step.name)).toEqual(name === 'free-suite' ? reports : []);
});
