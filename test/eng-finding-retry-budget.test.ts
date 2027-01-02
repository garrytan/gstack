import { expect, test } from 'bun:test';
import { resolvePaidShardBudget, retriesForFiles, planPaidShards, parseRunManifest, verifySliceResults, runPaidShard, buildRunManifest, paidShardWallUpperBoundMs, collectPaidTestFiles, selectPaidTestFiles, isOverlayTestFile, DEFAULT_SHARD_TIMEOUT_MS, DEFAULT_JOBS, parseCliOptions, expandCaseShards, expandTrialShards, shardFile, sliceExecutionOrder, sliceSupervisedWallMs, resolvePaidShardTimeoutMs } from '../scripts/test-paid-shards';
import { FILE_RETRY_BUDGETS, ALL_TIERS } from './helpers/eval-budgets';
import { PERIODIC_CI_EXCLUDE } from './helpers/periodic-exclude-data';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('ordinary tiers and registered allocations remain unchanged', () => {
  expect(ALL_TIERS).toEqual({ JUDGE_MS: 120000, CAPTURE_MS: 300000, CAPTURE_LONG_MS: 600000, PTY_MS: 900000, PTY_LONG_MS: 1200000 });
  expect(resolvePaidShardBudget(['test/other.test.ts'])).toEqual({ timeoutMs: 1800000, source: 'default', policyId: null });
  expect(resolvePaidShardBudget(['test/other.test.ts'], 12_000)).toEqual({ timeoutMs: 12_000, source: 'explicit', policyId: null });
  for (const value of [NaN, Infinity, -1, 0, 1.5, 2_147_483_648]) {
    expect(() => resolvePaidShardBudget(['test/other.test.ts'], value)).toThrow('timer-safe');
  }
});

test('actual shard launcher honors the explicit saved planner limit without a provider', async () => {
  const budget = FILE_RETRY_BUDGETS[0]!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finding-retry-wall-'));
  try {
    const outcome = await runPaidShard([budget.file], 1, 1, { rootDir: dir, logDir: dir, jobs: 2,
      registeredBudgets: { [budget.file]: resolvePaidShardBudget([budget.file], 50) },
      commandFor: () => ({ command: process.execPath, args: ['-e', 'setTimeout(()=>{},10000)'] }),
      log: () => {}, env: { ...process.env, EVALS: '' } });
    expect(outcome.status).toBe('timed-out');
    expect(outcome.budget).toEqual({ timeoutMs: 50, source: 'explicit', policyId: budget.id });
    expect(outcome.elapsedMs).toBeLessThan(5000);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 10000);

function periodicLane() {
  const workflow = Bun.YAML.parse(fs.readFileSync(path.join(import.meta.dir, '../.github/workflows/evals-periodic.yml'), 'utf8')) as any;
  const job = workflow.jobs['eval-slices'];
  const planStep = workflow.jobs['plan-slices'].steps.find((step: any) => step.run?.includes('--tier periodic --emit-plan'));
  const planned = parseCliOptions(planStep.run.slice(planStep.run.indexOf('scripts/test-paid-shards.ts') + 'scripts/test-paid-shards.ts'.length).trim().split(/\s+/), {});
  const runStep = job.steps.find((step: any) => step.run?.includes('--plan /tmp/paid-plan/manifest.json'));
  return { job, planStep, planned, workers: Number(runStep.env.EVALS_JOBS) };
}
function livePlan(discovered?: string[]) {
  const { planned } = periodicLane();
  return buildRunManifest({ tier: 'periodic', sliceBudgetMs: planned.sliceBudgetMs!, jobs: planned.jobs,
    evalsAll: true, env: { EVALS_ALL: '1' }, discovered });
}

test('live periodic census fits the declared CI wall including setup', () => {
  const { job, planStep, planned, workers } = periodicLane();
  const m = livePlan();
  expect(planStep.run).not.toContain('--autoplan-slice');
  expect(job.strategy.matrix.slice).toBe('${{ fromJSON(needs.plan-slices.outputs.periodic_slices) }}');
  expect(job['timeout-minutes']).toBe('${{ fromJSON(needs.plan-slices.outputs.periodic_slice_timeouts)[matrix.slice] }}');
  expect(workers).toBe(2);
  expect(planned.jobs).toBe(workers);
  // W2c/ENG-2: every slice's own ceiling covers its longest shard wall plus setup.
  const sliceFiles = Array.from({ length: m.sliceCount }, (_, index) => sliceExecutionOrder(
    m.entries.filter(e => e.status === 'planned' && e.slice === index + 1)).map(e => e.file));
  sliceFiles.forEach((files, index) => expect(Math.max(...files.map(file => resolvePaidShardTimeoutMs([file]))) + 20 * 60_000)
    .toBeLessThanOrEqual(m.plan!.sliceCiTimeoutMinutes![index]! * 60_000));
  expect(m.plan!.ciTimeoutMinutes).toBeLessThanOrEqual(360);
  expect(m.sliceCount).toBeLessThanOrEqual(job.strategy['max-parallel']);
  const plannedFiles = new Set(m.entries.filter(e => e.status === 'planned').map(e => shardFile(e.file)));
  expect(plannedFiles).toEqual(new Set(selectPaidTestFiles(collectPaidTestFiles(), 'periodic').selected));
  const overlays = m.entries.filter(e => e.status === 'planned' && e.slice === m.sliceCount);
  expect(overlays).toHaveLength(5);
  expect(overlays.every(e => isOverlayTestFile(e.file))).toBe(true);
});

test('registered allocation is deterministic and preserves every discovered file', () => {
  const files = collectPaidTestFiles();
  expect(files).toHaveLength(61); // - skill-e2e-plan-design-finding-floor, -plan-design-plan-mode, -plan-design-with-ui and -plan-mode-no-op (/plan-design-review is one short page that asks once and ends with its plan); + skill-e2e-real-use (/review and /plan-ceo-review as a person uses them); - skill-e2e-office-hours, -office-hours-phase4, -design-draft and -section-loading (/office-hours is one page); - skill-e2e-review-army (the red team is gone); - skill-e2e-outside-plan-disabled (no page runs the shared outside plan challenge any more); - the nine /plan-ceo-review workflow files (the skill is one page); - skill-e2e-plan-devex-finding-floor, -peer-comparison-classification and -plan-mode (/plan-devex-review is one short page); - skill-e2e-coverage-audit, -plan-eng-artifact and -plan-eng-multi-finding-batching (/plan-eng-review is one page); - skill-e2e-ship-docsync, -docsync-spawned, -ship-measure-loop, -triage, -ship-hook-consent, -ship-hook-refresh and -ship-section-loading (/gstack-ship is one page); - skill-e2e-safety-design-risk (/design-review removed, GSTA-1745); - skill-e2e-qa-bugs, -qa-functional, -qa-functional-fix and -qa-workflow (/qa and /qa-only removed, GSTA-1738); - skill-e2e-qa-callers and skill-e2e-shared-libs-paths (/review has one reader and no longer explores the app or checks shared code); - skill-e2e-autoplan-ceo-only, -dual-voice, -guard-pty, -long-session and -schema-canary (/autoplan starts no plan reviewer); - skill-e2e-cso (/cso removed, GST-3920); - skill-e2e-failure-routing (router bug-fix route removed, GST-2873); - skill-e2e-investigate-owned-completion, -owned-termination and codex-e2e-sol-scope (/investigate retired, GST-1717); - skill-e2e-plan-eng-plan-mode, -plan-eng-finding-floor and -plan-eng-artifact-full (standalone /plan-eng-review retired, GST-1698); - skill-llm-eval (last standalone judges removed, GST-1403); + skill-e2e-autoplan-ceo-only (GST-537); + skill-e2e-planning-wave (GSTA-228); + skill-e2e-model-panel (GSTA-173); + skill-e2e-write-skill (GSTA-133); + skill-e2e-ship-frozen-scope (frozen review scope, GSTA-113 PR 2); + skill-e2e-failure-routing (#3157/#3158); + skill-e2e-dx-error-contract (#3226); + skill-e2e-gate-integrity (HONEST_WORK_GATE_INTEGRITY W8); + skill-e2e-autoplan-schema-canary, -guard-pty and -long-session (Oct 7 wave, CEO-13, ENG-18, CEO-15); + skill-e2e-ship-measure-seeded-flake (v1.91.32.0); W5a: 15 carve wrappers became one case-sharded file; + codex-e2e-multiblock-live and skill-e2e-design-model-smoke (v1.91.30.0);
    const m = livePlan(files);
  expect(livePlan([...files].reverse())).toEqual(m);
  expect([...new Set(m.entries.map(e => shardFile(e.file)))].sort()).toEqual([...files].sort());
  expect(new Set(m.entries.map(e => e.file)).size).toBe(m.entries.length);
});

test('ordinary-only manifests retain round-robin allocation', () => {
  const files = ['test/skill-e2e-a.test.ts', 'test/skill-e2e-b.test.ts', 'test/skill-e2e-c.test.ts'];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ordinary-shard-plan-'));
  try {
    fs.mkdirSync(path.join(root, 'test'));
    for (const file of files) fs.writeFileSync(path.join(root, file), '// no whole-file tier exclusion');
    const m = buildRunManifest({ tier: 'periodic', sliceCount: 2, evalsAll: true,
      rootDir: root, discovered: files, env: { EVALS_ALL: '1' } });
    expect(m.entries.map(e => e.slice)).toEqual([1, 2, 1]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('explicit allocation keeps its timer across load scheduling', () => {
  const m = buildRunManifest({ tier: 'periodic', sliceCount: 7, evalsAll: true,
    timeoutMs: 2_000_000, env: { EVALS_ALL: '1' } });
  for (const entry of m.entries.filter(e => e.budget)) {
    expect(entry.budget).toEqual(resolvePaidShardBudget([entry.file], 2_000_000));
  }
});

test('single-slice manifest retains all registered files with one allocation', () => {
  // A registered file runs in exactly one lane.
  const manifests = (['gate', 'periodic', 'marathon'] as const).map(tier => buildRunManifest({ tier, sliceCount: 1, evalsAll: true, env: { EVALS_ALL: '1' } }));
  for (const m of manifests) expect(m.entries.filter(e => e.status === 'planned').every(e => e.slice === 1)).toBe(true);
  for (const budget of FILE_RETRY_BUDGETS) {
    const entries = manifests.flatMap(m => m.entries.filter(e => shardFile(e.file) === budget.file && e.status === 'planned'));
    if (PERIODIC_CI_EXCLUDE[budget.file]) { expect(entries, budget.file).toHaveLength(0); continue; }
    expect(entries.length, budget.file).toBeGreaterThan(0);
    expect(new Set(entries.map(e => e.file)).size, budget.file).toBe(entries.length);
    for (const entry of entries) expect(entry.budget).toEqual(resolvePaidShardBudget([entry.file]));
  }
});

// The local detach cap is ceil(1.5 x planned serial / jobs) + 20 min, at most 4 h
// (scripts/eval-bg.ts); test/eval-detach-timeout-floor.test.ts pins it against the
// live census. The worst-case-floor contract this file used to pin is withdrawn (W5d).

for (const jobs of [1, 2, 3]) test(`FIFO bound covers partial durations with ${jobs} workers`, () => {
  const [long, matrix] = ['auq-matrix', 'prosons'].map(name => FILE_RETRY_BUDGETS.find(b => b.file.includes(name))!.file);
  for (const files of [[], ['test/a.test.ts'], [long, 'test/a.test.ts', 'test/b.test.ts'],
    ['test/a.test.ts', 'test/b.test.ts', long, 'test/c.test.ts', 'test/d.test.ts'],
    [long, matrix, 'test/a.test.ts', 'test/b.test.ts']]) {
    const ceilings = files.map(file => resolvePaidShardBudget([file]).timeoutMs);
    const bound = paidShardWallUpperBoundMs(files, jobs);
    const durationOptions = ceilings.map(ms => [0, Math.floor(ms / 2), ms]);
    const visit = (durations: number[]) => {
      if (durations.length < files.length) {
        for (const duration of durationOptions[durations.length]!) visit([...durations, duration]);
        return;
      }
      const workers = Array<number>(jobs).fill(0);
      for (const duration of durations) {
        const worker = workers.indexOf(Math.min(...workers));
        workers[worker] += duration;
      }
      expect(Math.max(...workers)).toBeLessThanOrEqual(bound);
    };
    visit([]);
  }
});

test('FIFO bound retains exact uniform waves and explicit limits', () => {
  const files = Array.from({ length: 19 }, (_, i) => `test/ordinary-${i}.test.ts`);
  expect(paidShardWallUpperBoundMs(files, 2)).toBe(10 * DEFAULT_SHARD_TIMEOUT_MS);
  expect(paidShardWallUpperBoundMs(files, 2, 100)).toBe(1000);
  expect(() => paidShardWallUpperBoundMs(files, 0)).toThrow('Worker count');
  expect(() => paidShardWallUpperBoundMs(files, 1.5)).toThrow('Worker count');
});
