#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * free-tests-watch — the required `free-tests` job's view of its own run.
 *
 *   bun run scripts/free-tests-watch.ts --plan <plan.json>
 *
 * A job that `needs` the test jobs gets its machine only after the last of them, 15 to 25 seconds later. So `free-tests`
 * starts with them and reads GitHub's list of the run's jobs and steps every few seconds. A job counts as passed once its
 * last test step has (GitHub reports the job itself about 5 seconds later). The first failure ends the wait red. A planned
 * shard or a required job that GitHub never lists is never a pass.
 *
 * It writes `route=tested` and `macos=success|skipped`, or `route=docs-only`, to GITHUB_OUTPUT.
 */
import * as fs from 'node:fs';
import { ghApiJson } from '../lib/run-evidence';

export interface WatchStep { name: string; status?: string; conclusion: string | null }
export interface WatchJob { name: string; status: string; conclusion: string | null; steps?: WatchStep[] }
export type WatchVerdict =
  | { state: 'waiting'; on: string[] }
  | { state: 'failed'; why: string[] }
  | { state: 'docs-only' }
  | { state: 'tested'; macos: 'success' | 'skipped' };

/** The steps after which a required job has nothing left that can fail it. */
export const LAST_STEPS = {
  'free-plan': ['Seed growth ratchet (60 s ceiling, shrink-only allowlist)', 'Upload the plan'],
  'later-shards': ['List the shards that start later'],
  'free-suite': ['Run free suite', 'Upload strict shard result'],
  typecheck: ['Typecheck product code (zero errors)', 'Test-code type-debt ratchet'],
  'minimum-bun': ['Run the launch and hook tests on the minimum Bun'],
  'macos-named-regressions (1)': ['Run the named macOS regressions, part 1'],
  'macos-named-regressions (2)': ['Run the named macOS regressions, part 2'],
  'docs-lane': ['Links on the lines this pull request added resolve', 'Run the tests that read docs by directory'],
} as const;
const MACOS_JOBS = ['macos-named-regressions (1)', 'macos-named-regressions (2)'] as const;
export const DOCS_ONLY_STEP = 'Only human docs changed';
export const NO_MACOS_STEP = 'No changed path reaches the macOS regressions';
/** Jobs whose end says nothing about whether a missing job can still appear. */
const BESIDE = ['free-tests'];

type JobState = 'passed' | 'waiting' | 'missing' | 'skipped' | { failed: string };

function jobState(jobs: WatchJob[], name: string, steps: readonly string[]): JobState {
  const hits = jobs.filter(job => job.name === name);
  if (!hits.length) return 'missing';
  if (hits.length > 1) return { failed: `${name} is listed ${hits.length} times` };
  const job = hits[0]!;
  if (job.status === 'completed' && job.conclusion === 'skipped') return 'skipped';
  if (job.status === 'completed' && job.conclusion !== 'success') return { failed: `${name} concluded ${job.conclusion}` };
  const passed = (step: string) => (job.steps ?? []).some(s => s.name === step && s.conclusion === 'success');
  if (steps.every(passed)) return 'passed';
  if (job.status === 'completed') return { failed: `${name} succeeded without "${steps.find(step => !passed(step))}"` };
  return 'waiting';
}

/** `settled`: GitHub has listed the same finished jobs for a while, so a job that is still missing will not come. */
export function watchVerdict(jobs: WatchJob[], o: { shards: number[]; pullRequest: boolean; settled?: boolean }): WatchVerdict {
  // Only docs-scope may excuse a job, only on a pull request, and only after it succeeded as a whole.
  const scope = jobs.filter(job => job.name === 'docs-scope');
  const scopeSaid = (step: string) => o.pullRequest && scope.length === 1 && scope[0]!.conclusion === 'success'
    && (scope[0]!.steps ?? []).some(s => s.name === step && s.conclusion === 'success');
  const docsOnly = scopeSaid(DOCS_ONLY_STEP);
  const macos = scopeSaid(NO_MACOS_STEP) ? 'skipped' : 'success';
  const wanted: Array<[name: string, steps: readonly string[]]> = docsOnly
    ? [['docs-lane', LAST_STEPS['docs-lane']]]
    : [
      ['free-plan', LAST_STEPS['free-plan']],
      ['later-shards', LAST_STEPS['later-shards']],
      ...o.shards.map(n => [`free-suite (${n})`, LAST_STEPS['free-suite']] as [string, readonly string[]]),
      ['typecheck', LAST_STEPS.typecheck],
      ['minimum-bun', LAST_STEPS['minimum-bun']],
      ...(macos === 'skipped' ? [] : MACOS_JOBS.map(name => [name, LAST_STEPS[name]] as [string, readonly string[]])),
    ];
  const waiting: string[] = [];
  const why: string[] = [];
  for (const [name, steps] of wanted) {
    const state = jobState(jobs, name, steps);
    if (state === 'passed') continue;
    if (state === 'skipped') {
      // docs-scope can still be finishing when the job it excused is already marked skipped.
      if (o.pullRequest && scope.some(job => job.status !== 'completed')) waiting.push(name);
      else why.push(`${name} was skipped`);
    } else if (typeof state === 'object') why.push(state.failed);
    else if (state === 'missing' && o.settled) why.push(`${name} never started`);
    else waiting.push(name);
  }
  if (why.length) return { state: 'failed', why };
  if (waiting.length) return { state: 'waiting', on: waiting };
  return docsOnly ? { state: 'docs-only' } : { state: 'tested', macos };
}

/** Everything GitHub lists has finished, so nothing it lists can still create a job. */
export const allFinished = (jobs: WatchJob[]) => {
  const others = jobs.filter(job => !BESIDE.includes(job.name));
  return others.length > 0 && others.every(job => job.status === 'completed');
};

const SETTLED_POLLS = 10;

async function main(args: string[]): Promise<number> {
  const env = process.env;
  const planFile = args[args.indexOf('--plan') + 1];
  if (!args.includes('--plan') || !planFile) throw new Error('usage: free-tests-watch.ts --plan <plan.json>');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8')) as { shards: Array<{ shard: number }> };
  const shards = plan.shards.map(shard => shard.shard);
  if (!shards.length) throw new Error('the plan has no shards');
  const list = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  let finishedPolls = 0;
  let said = '';
  for (;;) {
    let jobs: WatchJob[] | null = null;
    try { jobs = ghApiJson<{ jobs: WatchJob[] }>(list).jobs; }
    catch (e: any) { console.log(`${seconds()} s: GitHub's job list could not be read, trying again: ${String(e?.message ?? e).slice(0, 200)}`); }
    if (jobs) {
      finishedPolls = allFinished(jobs) ? finishedPolls + 1 : 0;
      const verdict = watchVerdict(jobs, { shards, pullRequest: env.GITHUB_EVENT_NAME === 'pull_request', settled: finishedPolls >= SETTLED_POLLS });
      if (verdict.state === 'failed') {
        for (const line of verdict.why) console.log(`::error::${line}`);
        return 1;
      }
      if (verdict.state !== 'waiting') {
        const notes = verdict.state === 'docs-only'
          ? 'Docs-only pull request: the docs lane passed, so this check does not wait for the suites; this run records no tested tree (docs/pregate.md#docs-only).'
          : verdict.macos === 'skipped'
            ? 'Did not wait for macos-named-regressions: no changed path reaches its tests or inputs (docs-scope run_macos=false; docs/pregate.md#macos-scope). The tested tree records no macOS.'
            : '';
        if (notes && env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${notes}\n`);
        if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `route=${verdict.state}\n${verdict.state === 'tested' ? `macos=${verdict.macos}\n` : ''}`);
        console.log(`${seconds()} s: ${verdict.state === 'docs-only' ? 'docs-only, docs-lane passed' : 'every required job has passed'}`);
        return 0;
      }
      const line = `waiting for ${verdict.on.length}: ${verdict.on.slice(0, 6).join(', ')}${verdict.on.length > 6 ? ', ...' : ''}`;
      if (line !== said) { console.log(`${seconds()} s: ${line}`); said = line; }
    }
    // GitHub allows this repository 1,000 calls an hour, so a long wait for a Mac asks less often.
    await Bun.sleep(!jobs ? 15_000 : seconds() > 600 ? 20_000 : 3_000);
  }
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (e: any) {
    console.error(`::error::free-tests-watch: ${e?.message ?? e}`);
    process.exitCode = 1;
  }
}
