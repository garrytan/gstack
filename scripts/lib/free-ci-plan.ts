/**
 * The free suite's CI plan: which shard runs which files, which shards start
 * only once the plan asks for them, and which files the change can't affect.
 */
import { createHash } from 'node:crypto';
import {
  ciShardJobTimeoutMinutes, FLAKY_RETRY_CAP, MAX_CI_JOB_TIMEOUT_MINUTES, TREE_MUTATING, wallTimeoutForShard, WINDOWS_FREE_TEST_DURATIONS_FILE,
} from '../test-free-shards';
import { appendStepSummary } from './free-ci-health';
import { planCoverageProblem, testFileOf } from './free-parts';
import type { PassedBefore } from './free-reads';
import { normalizeRelativePath } from './shard-engine';
import { packShardsByDurationStratified, plannedShardJobs, plannedShardJobsProblem, SLOW_UNDER_LOAD } from './shard-jobs';

export interface FreeCiPlan {
  version: 1;
  revision: string;
  id: string;
  /** `jobs` is the shard's k from --shard-jobs, present only when above 1. */
  shards: Array<{ shard: number; files: string[]; predictedMs: number; jobs?: number }>;
  /** Test files this run leaves out: they passed at `commit` and nothing they read has changed since (./free-reads.ts). */
  passedBefore?: PassedBefore;
}

/**
 * Recorded serial time a 4-processor shard gets through: one that starts with the run in about 50 seconds, one that
 * starts after the plan is known in about 25. Measured at 8 sub-shards: 4.2 seconds of tests a second.
 */
export const FIRST_SHARD_MS = 210_000;
export const LATER_SHARD_MS = 105_000;
const SPEED = FIRST_SHARD_MS / 50_000;

/** Files that run in the trailing serial sub-shard under k > 1, never beside another child. */
export const runsSerialUnderJobs = (name: string) => testFileOf(name) in TREE_MUTATING || testFileOf(name) in SLOW_UNDER_LOAD;

const planDigest = (plan: Omit<FreeCiPlan, 'id'>): string =>
  createHash('sha256').update(JSON.stringify(plan)).digest('hex');

/**
 * The largest packed prediction whose CI job still fits MAX_CI_JOB_TIMEOUT_MINUTES
 * (inverse of ciShardJobTimeoutMinutes's prediction term).
 */
export function maxPredictedMsUnderJobCap(setupSeconds: number): number {
  return Math.floor(((MAX_CI_JOB_TIMEOUT_MINUTES * 60 - setupSeconds) * 1000 - wallTimeoutForShard(FLAKY_RETRY_CAP)) / 3);
}

/**
 * One immutable plan is shared by isolated CI machines; never repack per job.
 * With setupSeconds (--ci-plan --job-setup-seconds), a shard whose 99th-percentile
 * estimates for unseeded files would push its job past the cap has its prediction
 * cut back to the cap (GST-2193): a stale seed lengthens the job up to the cap and
 * never fails the plan. Recorded durations are never cut, so a shard whose seeded
 * files alone pass the cap still fails it.
 *
 * `later.shards` is how many shards may be added when the first `count` can't hold
 * the files; they start once the plan is known, so they get less. `files` are the
 * ones to run, without those in `later.passedBefore`. A file that must run alone
 * goes last in an ordinary shard; only shards of one job keep it on its own machine.
 */
export function createFreeCiPlan(files: string[], count: number, durations: Record<string, number>, revision: string, shardJobs = 1, setupSeconds?: number, stratifyUnseeded = true, later: { shards?: number; passedBefore?: PassedBefore } = {}): FreeCiPlan {
  const alone = (file: string) => testFileOf(file) in TREE_MUTATING;
  const ownMachine = shardJobs > 1 ? [] : files.filter(alone).sort();
  const packing = shardJobs > 1 ? { ...durations, ...Object.fromEntries(files.filter(alone).map(file => [file, (durations[file] ?? 0) * SPEED])) } : durations;
  const readers = files.filter(file => !ownMachine.includes(file));
  const total = readers.reduce((ms, file) => ms + (packing[normalizeRelativePath(file)] ?? 0), 0);
  const added = Math.min(later.shards ?? 0, Math.max(0, Math.ceil((total - count * FIRST_SHARD_MS) / LATER_SHARD_MS)));
  const packed = packShardsByDurationStratified(readers, count + added, packing, undefined, stratifyUnseeded,
    Array.from({ length: count + added }, (_, index) => (index < count ? 0 : FIRST_SHARD_MS - LATER_SHARD_MS)));
  const planned = packed.shards.map((files, index) => ({ files, predictedMs: packed.predictedMs[index] }));
  if (ownMachine.length) planned.push({ files: ownMachine, predictedMs: ownMachine.reduce((ms, file) => ms + (durations[file] ?? 0), 0) });
  const limitMs = setupSeconds === undefined ? Infinity : maxPredictedMsUnderJobCap(setupSeconds);
  const seededMs = (shardFiles: string[]) => shardFiles.reduce((ms, file) => ms + (durations[normalizeRelativePath(file)] ?? 0), 0);
  const shards = planned.map(({ files, predictedMs }, index) => {
    const jobs = plannedShardJobs(files, shardJobs, runsSerialUnderJobs);
    const capped = predictedMs > limitMs && seededMs(files) <= limitMs ? limitMs : predictedMs;
    return { shard: index + 1, files, predictedMs: capped, ...(jobs ? { jobs } : {}) };
  });
  const body = { version: 1 as const, revision, shards, ...(later.passedBefore ? { passedBefore: later.passedBefore } : {}) };
  return { ...body, id: planDigest(body) };
}

/**
 * The Windows plan with the fewest shards, from `minimum` up to twice it, whose
 * every shard predicts at most `budgetMs` (--shard-budget-seconds). Needing more
 * than that means a stale Windows seed, so the plan fails instead of growing further.
 */
export function createWindowsCiPlan(files: string[], minimum: number, budgetMs: number, durations: Record<string, number>, revision: string, shardJobs = 1): FreeCiPlan {
  for (let count = minimum; count <= minimum * 2; count += 1) {
    // Joint LPT lets unseeded p99 estimates displace seeded work under hard budget caps.
    const plan = createFreeCiPlan(files, count, durations, revision, shardJobs, undefined, false);
    if (plan.shards.every(shard => shard.predictedMs <= budgetMs)) return plan;
  }
  throw new Error(`No Windows plan of ${minimum} to ${minimum * 2} shards keeps every shard within ${budgetMs / 1000} s.`
    + ` Refresh ${WINDOWS_FREE_TEST_DURATIONS_FILE} with a record_durations dispatch of windows-free-tests.yml.`);
}

/**
 * --ci-plan's stdout, the GitHub matrix. With --job-setup-seconds each entry
 * carries the shard's job timeout (ciShardJobTimeoutMinutes); without it, the
 * bare shard list the Windows lane reads.
 */
export function ciPlanMatrix(plan: FreeCiPlan, setupSeconds?: number): { shard: number[] } | { include: Array<{ shard: number; timeout_minutes: number }> } {
  if (setupSeconds === undefined) return { shard: plan.shards.map(shard => shard.shard) };
  return { include: plan.shards.map(shard => ({ shard: shard.shard, timeout_minutes: ciShardJobTimeoutMinutes(shard, setupSeconds) })) };
}

/** Says which files were left out, and for the others which change made them run. */
export function sayPassedBefore(selected: { passed: PassedBefore; runs: Record<string, string> }, durations: Record<string, number>): void {
  const minutes = (files: string[]) => `${(files.reduce((ms, file) => ms + (durations[file] ?? 0), 0) / 60_000).toFixed(0)} min`;
  const { commit, files } = selected.passed;
  const running = Object.keys(selected.runs);
  const head = `${files.length} of ${files.length + running.length} test files (${minutes(files)}) are not run again: they passed at ${commit.slice(0, 12)} and nothing they read has changed since (docs/TESTING_INTERNALS.md#free-reads)`;
  console.error(`[test:free] ${head}`);
  const because = new Map<string, string[]>();
  for (const file of running) because.set(selected.runs[file]!, [...because.get(selected.runs[file]!) ?? [], file]);
  const rows = [...because].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
    .map(([why, named]) => `| ${why} | ${named.length} | ${minutes(named)} | ${named.slice(0, 5).join(', ')}${named.length > 5 ? ', …' : ''} |`);
  appendStepSummary([`${head}.`, '', '| Why it runs | Files | Recorded | Which |', '| --- | --- | --- | --- |', ...rows, '', '<details><summary>Not run again</summary>', '', ...files.map(file => `- ${file}`), '', '</details>'].join('\n'));
}

export function validateFreeCiPlan(plan: FreeCiPlan, files: string[], revision: string): void {
  const { id, ...body } = plan;
  const { version, shards, passedBefore } = body;
  if (version !== 1 || plan.revision !== revision || !Array.isArray(shards) || !shards.length
    || id !== planDigest(body)) throw new Error('CI plan identity or revision mismatch');
  if (shards.some((shard, index) => shard.shard !== index + 1 || !Array.isArray(shard.files)
    || !Number.isFinite(shard.predictedMs) || shard.predictedMs < 0)) throw new Error('Invalid CI shard plan');
  const jobsProblems = shards.map(shard => plannedShardJobsProblem(shard, runsSerialUnderJobs)).filter(Boolean);
  if (jobsProblems.length) throw new Error(`Invalid CI shard plan: ${jobsProblems.join('; ')}`);
  const planned = shards.flatMap(shard => shard.files).sort();
  const coverage = planCoverageProblem([...planned, ...passedBefore?.files ?? []], files);
  if (coverage) throw new Error(`CI plan must cover every free file exactly once: ${coverage}`);
  if (passedBefore && (!/^[0-9a-f]{40}$/.test(passedBefore.commit) || passedBefore.files.some(file => testFileOf(file) !== file))) throw new Error('CI plan leaves files out without the commit they passed at');
}
