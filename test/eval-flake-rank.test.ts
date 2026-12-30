/**
 * Unit tests for the flake-rank aggregator (WS1's dial). The CLI ranks tests
 * by retried passes (the flake signature) across finalized eval-store runs —
 * these pin the accounting: N attempt records = 1 run of that test, the
 * FINAL attempt decides pass/fail, retried passes count separately, partials
 * and runner artifacts are excluded, shard dirs recurse, and the recency
 * bound drops stale files.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { aggregate, collectEvalFiles } from '../scripts/eval-flake-rank';
import { manualReviewFixture } from './helpers/manual-judge-review-fixture';
import {
  analyzePassRates, attributeLegacyRecord, backfillEvalFiles, downloadRunArtifacts, fisherOneSidedLower,
  formatPassRates, holmRejections, listWeeklyRuns, quarantinePolicyProblems, quarantineRunsSince, readTrialOutcomeDir,
  wilsonInterval, type HistoryFetcher, type PassRatePolicy, type QuarantineEntry, type Registry, type TrialRecord,
} from '../scripts/eval-flake-rank';
import { EVAL_POLICY } from './helpers/periodic-exclude-data';
import { TRIAL_OUTCOME_SCHEMA, formatTrialOutcomes } from './helpers/eval-store';
import { storedZip } from './helpers/stored-zip';
import { isPooledTrialRun, isWeeklyHistoryRun } from '../scripts/lib/ci-history';

/** Names the free-suite ledger outright: looking up the default one writes in ~/.gstack. */
const CLI_ENV = { ...process.env, GSTACK_FLAKE_LEDGER: path.join(os.tmpdir(), 'eval-flake-rank-no-such-ledger.jsonl') };

const entry = (name: string, passed: boolean, attempt: number) => ({
  name, suite: 's', tier: 'e2e', passed, attempt, duration_ms: 1000, cost_usd: 0.1,
});

const run = (tests: object[], extra: object = {}) => JSON.stringify({
  schema_version: 2, version: '1.0.0', branch: 'b', git_sha: 'x', hostname: 'h',
  timestamp: '2026-08-31T00:00:00Z', tier: 'e2e',
  total_tests: tests.length, passed: 0, failed: 0, total_cost_usd: 0, total_duration_ms: 0,
  tests, ...extra,
});

describe('eval-flake-rank aggregate', () => {
  test('manual acceptance is visible but not a scored failure or retried pass', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flakerank-manual-'));
    const manual = manualReviewFixture();
    const { manual_review: _receipt, ...ordinary } = manual;
    fs.writeFileSync(path.join(dir, 'prior.json'), run([{ ...ordinary, passed: true, exit_reason: 'success',
      judge_scores: { clarity: 4, completeness: 3, actionability: 4 } }]));
    fs.writeFileSync(path.join(dir, 'accepted.json'), run([manual]));
    const series = aggregate(collectEvalFiles(dir)).get(manual.name);
    expect(series).toMatchObject({ runs: 1, passes: 1, fails: 0, manualAccepted: 1,
      retriedPasses: 0, totalAttempts: 2 });
    const display = spawnSync(process.execPath, [path.resolve(import.meta.dir, '../scripts/eval-flake-rank.ts'), '--dir', dir],
      { encoding: 'utf8', timeout: 10_000, env: CLI_ENV });
    expect(display.status, display.stderr).toBe(0);
    // pass-rates view: the retired cookie judge is no longer a registered case,
    // so its historical records are listed as unattributed, never guessed into a series.
    expect(display.stdout).toContain('pre-policy          manual  case');
    expect(display.stdout).toContain(`unattributed records (1, never guessed): ${manual.name}`);
    fs.writeFileSync(path.join(dir, 'invalid-retry.json'), run([
      { ...ordinary, attempt: 1 }, { ...manual, attempt: 2 },
    ]));
    expect(aggregate(collectEvalFiles(dir)).get(manual.name)).toMatchObject({ runs: 2, passes: 1,
      fails: 1, manualAccepted: 1, retriedPasses: 0 });
    fs.writeFileSync(path.join(dir, 'invalid-pass.json'), run([{ ...manual, passed: true }]));
    expect(aggregate(collectEvalFiles(dir)).get(manual.name)).toMatchObject({ runs: 3, passes: 1,
      fails: 2, manualAccepted: 1, retriedPasses: 0 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('final attempt decides; retried pass counts as retriedPass, not a fail', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flakerank-'));
    fs.writeFileSync(path.join(dir, 'run1.json'), run([
      entry('flaky', false, 1), entry('flaky', true, 2),   // pass on retry
      entry('steady', true, 1),
      entry('broken', false, 1), entry('broken', false, 2), // fails even retried
    ]));
    fs.writeFileSync(path.join(dir, 'run2.json'), run([
      entry('flaky', true, 1), entry('steady', true, 1),
    ]));
    const series = aggregate(collectEvalFiles(dir));
    expect(series.get('flaky')).toMatchObject({ runs: 2, passes: 2, fails: 0, retriedPasses: 1, totalAttempts: 3 });
    expect(series.get('steady')).toMatchObject({ runs: 2, passes: 2, fails: 0, retriedPasses: 0 });
    expect(series.get('broken')).toMatchObject({ runs: 1, passes: 0, fails: 1, retriedPasses: 0, totalAttempts: 2 });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('partials and runner artifacts are excluded; shard dirs recurse', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flakerank-'));
    fs.mkdirSync(path.join(dir, 'shards', 'slug-a'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'shards', 'slug-a', 'run.json'), run([entry('sharded', true, 1)]));
    fs.writeFileSync(path.join(dir, '_partial-e2e.json'), run([entry('inflight', false, 1)], { _partial: true }));
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"version":1}');
    fs.writeFileSync(path.join(dir, 'slice-3.json'), '{"version":1}');
    const files = collectEvalFiles(dir);
    expect(files).toHaveLength(1);
    const series = aggregate(files);
    expect(series.has('sharded')).toBe(true);
    expect(series.has('inflight')).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('recency bound drops files older than sinceDays', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flakerank-'));
    const stale = path.join(dir, 'old.json');
    fs.writeFileSync(stale, run([entry('ancient', true, 1)]));
    const old = new Date(Date.now() - 90 * 86_400_000);
    fs.utimesSync(stale, old, old);
    fs.writeFileSync(path.join(dir, 'new.json'), run([entry('recent', true, 1)]));
    const files = collectEvalFiles(dir, 60);
    expect(files.map((f) => path.basename(f))).toEqual(['new.json']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// --- pass-rates ---

const registry: Registry = {
  kinds: { 'rule-a': 'rule', 'beh-b': 'behavior', 'gate-c': 'rule', 'mar-d': 'rule', 'judge one': 'judge',
    ...Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`filler-${i}`, 'rule'])) },
  tiers: { 'rule-a': 'periodic', 'beh-b': 'periodic', 'gate-c': 'gate', 'mar-d': 'marathon',
    ...Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`filler-${i}`, i < 9 ? 'gate' : 'periodic'])) },
  touchfiles: { 'rule-a': ['test/skill-e2e-a.test.ts', 'a/**'], 'beh-b': ['test/skill-e2e-b.test.ts', 'b/**'],
    'gate-c': ['test/skill-e2e-shared.test.ts'], 'mar-d': ['test/skill-e2e-shared.test.ts'] },
  judgeTouchfiles: { 'judge one': ['j/SKILL.md'] },
  globals: ['harness/**'],
  testNames: { 'gate-c': '/gate c labeled' },
};

let clock = 0;
function trial(id: string, outcome: 'passed' | 'failed' | 'skipped', extra: Partial<TrialRecord> = {}): TrialRecord {
  clock += 1;
  return {
    schema: TRIAL_OUTCOME_SCHEMA, case: id, file: 'test/x.test.ts', tier: registry.tiers[id] ?? 'judge',
    kind: registry.kinds[id]!, trial: 1, panel: { n: 1, k: 1 }, attempt: 1, outcome,
    ...(outcome === 'failed' ? { failure_class: 'assertion' as const } : {}),
    duration_ms: 1, cost_usd: 0, model: 'model-x', cli_version: '2.1.284', policy_version: EVAL_POLICY.version, quarantined: false,
    execution: 'executed', source: 'shard', run_id: `run-${clock}`, recorded_at: new Date(Date.UTC(2026, 9, 1) + clock * 60_000).toISOString(),
    series_identity: 'id-1', ...extra,
  };
}
const many = (id: string, passes: number, fails: number, extra: Partial<TrialRecord> = {}) =>
  [...Array.from({ length: passes }, () => trial(id, 'passed', extra)), ...Array.from({ length: fails }, () => trial(id, 'failed', extra))];
const analyze = (records: TrialRecord[], quarantine: Record<string, QuarantineEntry> = {}, extra = {}) =>
  analyzePassRates(records, { registry, quarantine, now: Date.UTC(2026, 9, 2), ...extra });
const qEntry = (overrides: Partial<QuarantineEntry> = {}): QuarantineEntry => ({
  reason: 'Detector graded the posture wording; 7 of 10 fresh trials failed only the regex, transcripts attached.',
  failureClass: 'detector', tracking: 'TODOS.md "x"', owner: 'garrytan', enteredAt: '2026-09-29',
  exit: '>= 97% over >= 10 trials on the current identity', ...overrides,
});

describe('pass-rates statistics', () => {
  test('Wilson bounds match the documented policy arithmetic', () => {
    expect(wilsonInterval(10, 10).lo).toBeCloseTo(0.7225, 4);
    expect(wilsonInterval(6, 6).lo).toBeCloseTo(0.6097, 4);
    expect(wilsonInterval(125, 125).lo).toBeCloseTo(0.9702, 4);
    expect(wilsonInterval(10, 10).hi).toBe(1);
    expect(wilsonInterval(0, 0)).toEqual({ lo: 0, hi: 1 });
    const mid = wilsonInterval(7, 10);
    expect(mid.lo).toBeGreaterThan(0.39); expect(mid.hi).toBeLessThan(0.9);
  });

  test('one-sided Fisher exact matches a known table and is one-sided', () => {
    expect(fisherOneSidedLower(4, 6, 6, 6)).toBeCloseTo(0.227272727, 8);
    expect(fisherOneSidedLower(6, 6, 4, 6)).toBe(1);
    expect(fisherOneSidedLower(0, 10, 10, 10)).toBeLessThan(1e-4);
  });

  test('Holm rejects step-down and stops at the first non-rejection', () => {
    expect([...holmRejections([0.001, 0.02, 0.04], 0.05)].sort()).toEqual([0, 1, 2]);
    expect([...holmRejections([0.001, 0.03, 0.04], 0.05)]).toEqual([0]);
    expect([...holmRejections([0.03, 0.04], 0.05)]).toEqual([]);
    expect([...holmRejections([], 0.05)]).toEqual([]);
  });
});

describe('pass-rates labels', () => {
  test('thin history is INCONCLUSIVE, and after this PR every series starts there', () => {
    const report = analyze(many('rule-a', 9, 0));
    expect(report.cases[0]).toMatchObject({ case: 'rule-a', label: 'INCONCLUSIVE' });
    expect(formatPassRates(analyze([]))).toContain('every series starts INCONCLUSIVE');
  });

  test('PASSING, FLAKY and FAILING come from the interval against the entry rate', () => {
    expect(analyze(many('rule-a', 12, 0)).cases[0]!.label).toBe('PASSING');
    expect(analyze(many('beh-b', 10, 1)).cases[0]!.label).toBe('FLAKY');
    expect(analyze(many('beh-b', 2, 10)).cases[0]!.label).toBe('FAILING');
  });

  test('BROKEN: the latest run is 0/n after a prior interval at or above the entry rate', () => {
    const prior = many('beh-b', 80, 0, { run_id: 'old' });
    const latest = [1, 2, 3].map(n => trial('beh-b', 'failed', { run_id: 'new', trial: n, panel: { n: 3, k: 2 } }));
    expect(analyze([...prior, ...latest]).cases[0]!.label).toBe('BROKEN');
  });

  test('skipped trials carry no verdict; infra failures count as failed trials', () => {
    const stats = analyze([...many('rule-a', 10, 0), trial('rule-a', 'skipped'),
      trial('rule-a', 'failed', { failure_class: 'infra' })]).cases[0]!.current!;
    expect(stats).toMatchObject({ passes: 10, trials: 11, infra: 1 });
  });

  test('a new identity, model or CLI starts a new series; earlier series stay visible', () => {
    const report = analyze([...many('rule-a', 10, 0), ...many('rule-a', 3, 0, { series_identity: 'id-2' }),
      ...many('rule-a', 2, 0, { series_identity: 'id-2', cli_version: '2.1.285' })]);
    const c = report.cases[0]!;
    expect(c.series).toHaveLength(3);
    expect(c.current).toMatchObject({ identity: 'id-2', cli: '2.1.285', trials: 2 });
    expect(c.previous).toMatchObject({ identity: 'id-2', cli: '2.1.284', trials: 3 });
    expect(c.label).toBe('INCONCLUSIVE');
  });
});

describe('pass-rates never mix readers or judges', () => {
  const judged = (judge: string, passes: number, fails: number, extra: Partial<TrialRecord> = {}) => many('gate-c', passes, fails, { judge_model: judge, ...extra });

  test('a new judge starts a new series and is never a regression from the old one', () => {
    const report = analyze([...judged('judge-old', 10, 0), ...judged('judge-new', 0, 10, { series_identity: 'id-2' })]);
    expect(report.cases[0]!.series.map(s => [s.judge, s.passes, s.trials])).toEqual([['judge-old', 10, 10], ['judge-new', 0, 10]]);
    expect(report.alarms.map(a => a.kind)).not.toContain('regression');
    expect(formatPassRates(report)).toContain('model-x / 2.1.284 / judge judge-new');
    expect(analyze([...judged('judge-old', 10, 0), ...judged('judge-old', 0, 10, { series_identity: 'id-2' })]).alarms.map(a => a.kind)).toContain('regression');
  });

  test('a new reader, or new seats behind trials that recorded no model, is never a regression', () => {
    const kinds = (before: Partial<TrialRecord>, after: Partial<TrialRecord>) =>
      analyze([...many('gate-c', 10, 0, before), ...many('gate-c', 0, 10, { series_identity: 'id-2', ...after })]).alarms.map(a => a.kind);
    expect(kinds({ model: 'reader-1' }, { model: 'reader-2' })).not.toContain('regression');
    expect(kinds({ model: undefined, series_models: 'claude a' }, { model: undefined, series_models: 'claude b' })).not.toContain('regression');
    expect(kinds({ model: undefined, series_models: 'claude a' }, { model: undefined, series_models: 'claude a' })).toContain('regression');
  });

  test('a failure before the judge joins its series\' one judge, so it still lowers that rate; between two judges it stays apart', () => {
    const early = many('gate-c', 0, 2);
    expect(analyze([...judged('judge-1', 8, 0), ...early]).cases[0]!.series.map(s => [s.judge, s.passes, s.trials])).toEqual([['judge-1', 8, 10]]);
    expect(analyze([...judged('judge-1', 8, 0), ...judged('judge-2', 8, 0), ...early]).cases[0]!.series.map(s => [s.judge, s.trials]))
      .toEqual([[null, 2], ['judge-1', 8], ['judge-2', 8]]);
  });

  test('the pre-policy column shows only the current reader and judge', () => {
    const old = (model: string) => many('rule-a', 2, 20, { policy_version: 0, source: 'backfill', model });
    expect(analyze([...old('model-old'), ...many('rule-a', 3, 0)]).cases[0]!.prePolicy).toBeNull();
    expect(analyze([...old('model-old'), ...old('model-x'), ...many('rule-a', 3, 0)]).cases[0]!.prePolicy).toMatchObject({ model: 'model-x', trials: 22 });
  });
});

describe('pass-rates pool matching branch census trials (EVAL_POLICY v2, D1 option b)', () => {
  const pooledRunIds = new Set(['branch-1', 'branch-2']);

  test('branch trials on the series main has run fill it to the entry rule', () => {
    const main = many('beh-b', 4, 0, { run_id: 'main-1' });
    const branch = [...many('beh-b', 3, 1, { run_id: 'branch-1' }), ...many('beh-b', 3, 1, { run_id: 'branch-2' })];
    expect(analyze(main, {}, { pooledRunIds }).cases[0]!.label).toBe('INCONCLUSIVE');
    const pooled = analyze([...main, ...branch], {}, { pooledRunIds }).cases[0]!;
    expect(pooled.current).toMatchObject({ passes: 10, trials: 12 });
    expect(pooled.label).toBe('FLAKY');
    expect(analyze([...main, ...branch], {}, { pooledRunIds }).alarms.map(a => `${a.kind}:${a.case}`)).toContain('drift:beh-b');
  });

  test('a branch identity main has not run is dropped and never becomes the current series', () => {
    const main = many('rule-a', 12, 0, { run_id: 'main-1' });
    const edited = many('rule-a', 0, 12, { run_id: 'branch-1', series_identity: 'branch-edit' });
    const c = analyze([...main, ...edited], {}, { pooledRunIds }).cases[0]!;
    expect(c.series).toHaveLength(1);
    expect(c.current).toMatchObject({ passes: 12, trials: 12 });
    expect(c.label).toBe('PASSING');
    expect(analyze([...main, ...edited], {}, { pooledRunIds }).alarms).toEqual([]);
    // The same records without the pooled marking are main history and do start a series.
    expect(analyze([...main, ...edited]).cases[0]!.current).toMatchObject({ identity: 'branch-edit', trials: 12 });
  });

  test('pooled runs are any completed non-main census run; weeks still count main only', () => {
    expect(isPooledTrialRun({ branch: 'garrytan/fix-wave' })).toBe(true);
    expect(isPooledTrialRun({ branch: 'main' })).toBe(false);
    expect(isPooledTrialRun({ branch: '' })).toBe(false);
    expect(isWeeklyHistoryRun({ branch: 'garrytan/fix-wave', event: 'workflow_dispatch' })).toBe(false);
  });
});

describe('pass-rates alarms count post-policy trials of the current series only', () => {
  test('backfilled pre-policy failures are displayed but never alarm', () => {
    const report = analyze(many('rule-a', 2, 20, { policy_version: 0, source: 'backfill' }));
    expect(report.alarms).toEqual([]);
    expect(report.cases[0]!.prePolicy).toMatchObject({ passes: 2, trials: 22 });
    expect(report.cases[0]!.label).toBe('INCONCLUSIVE');
  });

  test('drift proposes quarantine for a blocking case below the entry rule; a rule case is flagged as behaving like behavior', () => {
    const kinds = analyze([...many('rule-a', 8, 2), ...many('beh-b', 8, 2), ...many('mar-d', 0, 10)]).alarms.map(a => `${a.kind}:${a.case}`);
    expect([...kinds].sort()).toEqual(['drift:beh-b', 'drift:rule-a', 'rule-as-behavior:mar-d', 'rule-as-behavior:rule-a']);
    expect(analyze(many('rule-a', 19, 1)).alarms).toEqual([]);
  });

  test('the Fisher regression alarm needs the minimum trials on both sides', () => {
    const old = many('gate-c', 6, 0, { series_identity: 'old' });
    const fresh = many('gate-c', 0, 6, { series_identity: 'new' });
    expect(analyze([...old, ...fresh]).alarms.map(a => a.kind)).toContain('regression');
    expect(analyze([...old, ...fresh.slice(0, 5)]).alarms.map(a => a.kind)).not.toContain('regression');
  });

  test('quarantine exit, expiry and cap', () => {
    const exit = analyze(many('beh-b', 10, 0), { 'beh-b': qEntry() }).alarms.map(a => a.kind);
    expect(exit).toContain('quarantine-exit');
    expect(exit).not.toContain('drift');
    const weekly = Array.from({ length: 8 }, (_, i) => new Date(Date.UTC(2026, 8, 30) + i * 7 * 86_400_000).toISOString());
    expect(analyze([], { 'beh-b': qEntry() }, { weeklyRuns: weekly }).alarms.map(a => a.kind)).toContain('quarantine-expired');
    expect(analyze([], { 'beh-b': qEntry() }, { weeklyRuns: weekly.slice(0, 7) }).alarms.map(a => a.kind)).not.toContain('quarantine-expired');
    expect(quarantineRunsSince('2026-09-01', undefined, Date.UTC(2026, 9, 27))).toBe(8);
    expect(quarantineRunsSince('not a date', undefined, 0)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('pass-rates reader compatibility across EVAL_POLICY versions (rollback floor)', () => {
  const v1: PassRatePolicy = { ...EVAL_POLICY, version: 1 };
  const v2: PassRatePolicy = { ...EVAL_POLICY, version: 2 };
  const mixed = () => [...many('rule-a', 10, 0, { policy_version: 1, series_identity: 'v1-id' }),
    ...many('rule-a', 0, 12, { policy_version: 2, series_identity: 'v2-id' }),
    ...many('beh-b', 0, 3, { policy_version: 2, series_identity: 'v2-only' })];

  test('a reader meets newer-policy trials: ignored entirely, counted and printed with the fix', () => {
    const report = analyze(mixed(), {}, { policy: v1 });
    expect(report).toMatchObject({ policyVersion: 1, postPolicyTrials: 10, newerPolicyTrials: 15, olderPolicyTrials: 0 });
    expect(report.cases.map(c => c.case)).toEqual(['rule-a']);
    expect(report.cases[0]).toMatchObject({ label: 'PASSING', current: { identity: 'v1-id', policyVersion: 1, passes: 10, trials: 10 }, previous: null });
    expect(report.cases[0]!.series.map(s => s.key)).toEqual(['v1-id|model-x|2.1.284|v1']);
    expect(report.alarms).toEqual([]);
    const text = formatPassRates(report);
    expect(text).toContain('ignored 15 trial(s) recorded under a policy newer than v1');
    expect(text).toContain('Fix: run pass-rates from a checkout at or after the commit that bumped EVAL_POLICY.version');
  });

  test('a reader meets older-policy trials: visible, never scored, never a drift baseline', () => {
    const report = analyze(mixed(), {}, { policy: v2 });
    expect(report).toMatchObject({ policyVersion: 2, postPolicyTrials: 15, olderPolicyTrials: 10, newerPolicyTrials: 0 });
    const ruleA = report.cases.find(c => c.case === 'rule-a')!;
    expect(ruleA.current).toMatchObject({ identity: 'v2-id', policyVersion: 2, passes: 0, trials: 12 });
    expect(ruleA.previous).toBeNull();
    expect(ruleA.series.map(s => s.policyVersion)).toEqual([1, 2]);
    expect(report.alarms.map(a => a.kind)).not.toContain('regression');
    const onlyOld = analyze(many('rule-a', 0, 12, { policy_version: 1 }), {}, { policy: v2 });
    expect(onlyOld.cases[0]).toMatchObject({ label: 'INCONCLUSIVE', current: null });
    expect(onlyOld.alarms).toEqual([]);
    expect(formatPassRates(onlyOld)).toContain('12 under an older policy (display only)');
  });
});

describe('quarantine policy', () => {
  const policy: PassRatePolicy = EVAL_POLICY;
  const now = Date.UTC(2026, 9, 2);
  test('a valid entry has no problems', () => {
    expect(quarantinePolicyProblems({ 'beh-b': qEntry() }, registry, policy, now)).toEqual([]);
  });

  test('a product defect, a missing diagnosis or field, a bad date or a non-blocking case is rejected', () => {
    const problems = (quarantine: Record<string, QuarantineEntry>) => quarantinePolicyProblems(quarantine, registry, policy, now).map(p => p.message);
    expect(problems({ 'beh-b': qEntry({ failureClass: 'product' as QuarantineEntry['failureClass'] }) }).join()).toContain('never quarantined');
    expect(problems({ 'beh-b': qEntry({ reason: 'flaky' }) }).join()).toContain('written diagnosis');
    expect(problems({ 'beh-b': qEntry({ owner: ' ' }) }).join()).toContain('missing owner');
    expect(problems({ 'beh-b': qEntry({ enteredAt: '09/29/2026' }) }).join()).toContain('YYYY-MM-DD');
    expect(problems({ 'beh-b': qEntry({ enteredAt: '2027-01-01' }) }).join()).toContain('future');
    expect(problems({ 'mar-d': qEntry() }).join()).toContain('not blocking');
    expect(problems({ 'judge one': qEntry() }).join()).toContain('no registered E2E case');
    expect(problems({ ghost: qEntry() }).join()).toContain('no registered E2E case');
  });

  test('at most 10% of a tier may be quarantined', () => {
    // 11 periodic cases in the fixture registry: the cap is 1.
    expect(quarantinePolicyProblems({ 'beh-b': qEntry() }, registry, policy, now)).toEqual([]);
    const over = quarantinePolicyProblems({ 'beh-b': qEntry(), 'rule-a': qEntry() }, registry, policy, now);
    expect(over.map(p => p.kind)).toEqual(['quarantine-cap']);
    expect(over[0]!.message).toContain('2 quarantined periodic cases exceed the 10% cap (1 of 11)');
  });
});

describe('pass-rates inputs', () => {
  test('trial-outcomes JSONL is schema-validated; invalid lines are reported, never guessed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-'));
    const valid = trial('rule-a', 'passed');
    fs.mkdirSync(path.join(dir, 'nested'));
    fs.writeFileSync(path.join(dir, 'nested', 'trial-outcomes.jsonl'), formatTrialOutcomes([valid]) + '{"schema":"other"}\nnot json\n');
    fs.writeFileSync(path.join(dir, 'unrelated.jsonl'), formatTrialOutcomes([valid]));
    const read = readTrialOutcomeDir(dir);
    expect(read.records).toHaveLength(1);
    expect(read.records[0]).toMatchObject({ case: 'rule-a', series_identity: 'id-1' });
    expect(read.errors).toHaveLength(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('legacy records attribute by shard suffix, id, label or single-owner file, else stay unattributed', () => {
    expect(attributeLegacyRecord('/anything', 'skill-e2e-b--beh-b', registry)).toBe('beh-b');
    expect(attributeLegacyRecord('rule-a', 'skill-e2e-zzz', registry)).toBe('rule-a');
    expect(attributeLegacyRecord('/Rule a', 'skill-e2e-zzz', registry)).toBe('rule-a');
    expect(attributeLegacyRecord('/rule a extra', 'skill-e2e-zzz', registry)).toBeNull();
    expect(attributeLegacyRecord('/gate c labeled', undefined, registry)).toBe('gate-c');
    expect(attributeLegacyRecord('/a display name', 'skill-e2e-a', registry)).toBe('rule-a');
    expect(attributeLegacyRecord('/shared display', 'skill-e2e-shared', registry)).toBeNull();
  });

  test('backfill keeps only first attempts, defaults a missing attempt to 1, and labels records pre-policy', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-backfill-'));
    fs.writeFileSync(path.join(dir, 'run.json'), run([
      { ...entry_('rule-a', false, 1), exit_reason: 'timeout' }, entry_('rule-a', true, 2),
      { name: 'beh-b', suite: 's', tier: 'e2e', passed: true, duration_ms: 1, cost_usd: 0 },
      entry_('/unknown display', true, 1),
    ], { shard: 'skill-e2e-zzz' }));
    const { records, unattributed } = backfillEvalFiles(collectEvalFiles(dir), { run_id: '42', sha: 'abc' }, registry);
    expect(records.map(r => [r.case, r.outcome, r.failure_class, r.policy_version, r.source, r.run_id]))
      .toEqual([['rule-a', 'failed', 'timeout', 0, 'backfill', '42'], ['beh-b', 'passed', undefined, 0, 'backfill', '42']]);
    expect(formatTrialOutcomes(records)).toContain(TRIAL_OUTCOME_SCHEMA);
    expect(unattributed).toEqual(['/unknown display']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('pass-rates history fetch (injected, no network)', () => {
  test('lists runs per branch, deduplicated and newest first', () => {
    const fetcher: HistoryFetcher = {
      listRuns: (_repo, _workflow, branch) => branch === 'main'
        ? [{ id: 1, attempt: 1, sha: 'a', branch, createdAt: '2026-09-01T00:00:00Z' }, { id: 3, attempt: 1, sha: 'c', branch, createdAt: '2026-09-15T00:00:00Z' }]
        : [{ id: 3, attempt: 1, sha: 'c', branch, createdAt: '2026-09-15T00:00:00Z' }, { id: 2, attempt: 2, sha: 'b', branch, createdAt: '2026-09-08T00:00:00Z' }],
      listArtifacts: () => [], downloadZip: () => { throw new Error('unused'); },
    };
    expect(listWeeklyRuns({ repo: 'o/r', workflow: 'evals-periodic.yml', branches: ['feature', 'main'], limit: 10, fetcher }).map(r => r.id)).toEqual([3, 2, 1]);
  });

  test('weekly history is scheduled runs on main plus main dispatches, never a branch dispatch (EVAL_POLICY v2)', () => {
    const at = (branch: string, event: string) => isWeeklyHistoryRun({ branch, event });
    expect(at('main', 'schedule')).toBe(true);
    expect(at('main', 'workflow_dispatch')).toBe(true);
    expect(at('garrytan/fix-wave', 'workflow_dispatch')).toBe(false);
    expect(at('main', 'push')).toBe(false);
    expect(at('main', 'pull_request')).toBe(false);
    expect(at('main', undefined as unknown as string)).toBe(false);
  });

  test('downloads only matching, bounded artifacts once, and caches them', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-cache-'));
    const downloads: number[] = [];
    const fetcher: HistoryFetcher = {
      listRuns: () => [],
      listArtifacts: () => [{ id: 10, name: 'trial-outcomes-gate', size: 100 }, { id: 11, name: 'paid-slice-1', size: 100 },
        { id: 12, name: 'trial-outcomes-huge', size: 10 ** 9 }, { id: 13, name: 'trial-outcomes/../escape', size: 1 }],
      downloadZip: (_repo, id, destination) => { downloads.push(id); fs.writeFileSync(destination, storedZip({ 'trial-outcomes.jsonl': formatTrialOutcomes([trial('rule-a', 'passed')]) })); },
    };
    const options = { repo: 'o/r', run: { id: 7, attempt: 1, sha: 's', branch: 'main', createdAt: '' }, cacheDir, fetcher,
      match: (name: string) => name.startsWith('trial-outcomes') };
    const dirs = downloadRunArtifacts(options);
    expect(downloads).toEqual([10]);
    expect(dirs).toHaveLength(1);
    expect(readTrialOutcomeDir(dirs[0]!).records.map(r => r.case)).toEqual(['rule-a']);
    expect(downloadRunArtifacts(options)).toEqual(dirs);
    expect(downloads).toEqual([10]);
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  interface TestZipEntry {
    name: string;
    nameBytes?: Buffer;
    content?: string | Buffer;
    deflate?: boolean;
    versionMadeBy?: number;
    externalAttr?: number;
    flags?: number;
    overrideCrc?: number;
    overrideUncompressedSize?: number;
    overrideLocalName?: string;
    overrideCompressedBytes?: Buffer;
    dataDescriptor?: boolean;
    zip64?: boolean;
  }

  function buildTestZip(entries: TestZipEntry[], opts: { zip64Eocd?: boolean } = {}): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const e of entries) {
      const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content ?? '', 'utf8');
      const method = e.deflate ? 8 : 0;
      const compressed = e.overrideCompressedBytes ?? (e.deflate ? zlib.deflateRawSync(raw) : raw);
      const crc = (e.overrideCrc ?? (Bun.hash.crc32(raw) >>> 0)) >>> 0;
      const uncompSize = e.overrideUncompressedSize ?? raw.length;
      const compSize = compressed.length;
      const nameBytes = e.nameBytes ?? Buffer.from(e.name, 'utf8');
      const localNameBytes = e.overrideLocalName !== undefined ? Buffer.from(e.overrideLocalName, 'utf8') : nameBytes;
      const flags = (e.flags ?? 0) | (e.dataDescriptor ? 0x0008 : 0);

      let cdExtra = Buffer.alloc(0);
      let cdUncomp = uncompSize;
      let cdComp = compSize;
      let cdOffset = offset;
      if (e.zip64) {
        cdExtra = Buffer.alloc(28);
        cdExtra.writeUInt16LE(0x0001, 0);
        cdExtra.writeUInt16LE(24, 2);
        cdExtra.writeBigUInt64LE(BigInt(uncompSize), 4);
        cdExtra.writeBigUInt64LE(BigInt(compSize), 12);
        cdExtra.writeBigUInt64LE(BigInt(offset), 20);
        cdUncomp = 0xffffffff;
        cdComp = 0xffffffff;
        cdOffset = 0xffffffff;
      }

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(e.zip64 ? 45 : 20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(e.dataDescriptor ? 0 : crc, 14);
      local.writeUInt32LE(e.dataDescriptor ? 0 : compSize, 18);
      local.writeUInt32LE(e.dataDescriptor ? 0 : uncompSize, 22);
      local.writeUInt16LE(localNameBytes.length, 26);

      const dd = e.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
      if (e.dataDescriptor) {
        dd.writeUInt32LE(0x08074b50, 0);
        dd.writeUInt32LE(crc, 4);
        dd.writeUInt32LE(compSize, 8);
        dd.writeUInt32LE(uncompSize, 12);
      }

      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(e.versionMadeBy ?? 20, 4);
      central.writeUInt16LE(e.zip64 ? 45 : 20, 6);
      central.writeUInt16LE(flags, 8);
      central.writeUInt16LE(method, 10);
      central.writeUInt32LE(crc, 16);
      central.writeUInt32LE(cdComp, 20);
      central.writeUInt32LE(cdUncomp, 24);
      central.writeUInt16LE(nameBytes.length, 28);
      central.writeUInt16LE(cdExtra.length, 30);
      central.writeUInt32LE(e.externalAttr ?? 0, 38);
      central.writeUInt32LE(cdOffset, 42);

      locals.push(local, localNameBytes, compressed, dd);
      centrals.push(central, nameBytes, cdExtra);
      offset += local.length + localNameBytes.length + compressed.length + dd.length;
    }
    const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
    const tail: Buffer[] = [];
    if (opts.zip64Eocd) {
      const zip64EocdOffset = offset + cdSize;
      const z64 = Buffer.alloc(56);
      z64.writeUInt32LE(0x06064b50, 0);
      z64.writeBigUInt64LE(44n, 4);
      z64.writeUInt16LE(45, 12);
      z64.writeUInt16LE(45, 14);
      z64.writeBigUInt64LE(BigInt(entries.length), 24);
      z64.writeBigUInt64LE(BigInt(entries.length), 32);
      z64.writeBigUInt64LE(BigInt(cdSize), 40);
      z64.writeBigUInt64LE(BigInt(offset), 48);
      const loc = Buffer.alloc(20);
      loc.writeUInt32LE(0x07064b50, 0);
      loc.writeBigUInt64LE(BigInt(zip64EocdOffset), 8);
      loc.writeUInt32LE(1, 16);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(0xffff, 8);
      end.writeUInt16LE(0xffff, 10);
      end.writeUInt32LE(0xffffffff, 12);
      end.writeUInt32LE(0xffffffff, 16);
      tail.push(z64, loc, end);
    } else {
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(cdSize, 12);
      end.writeUInt32LE(offset, 16);
      tail.push(end);
    }
    return Buffer.concat([...locals, ...centrals, ...tail]);
  }

  function singleArtifactFetcher(name: string, payload: Buffer, reportedSize = payload.length): HistoryFetcher {
    return {
      listRuns: () => [],
      listArtifacts: () => [{ id: 99, name, size: reportedSize }],
      downloadZip: (_repo, _id, destination) => { fs.writeFileSync(destination, payload); },
    };
  }

  test('extracts stored, deflated, nested, data-descriptor, and ZIP64 artifacts without unzip on PATH', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-nounzip-'));
    const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-empty-path-'));
    const savedPath = process.env.PATH;
    const storedBody = formatTrialOutcomes([trial('rule-a', 'passed')]);
    const deflatedBody = formatTrialOutcomes([trial('beh-b', 'failed')]);
    const zip = buildTestZip([
      { name: 'shards/', content: '', deflate: true, versionMadeBy: (3 << 8) | 20, externalAttr: (0o040755 << 16) | 0x10 },
      { name: 'trial-outcomes.jsonl', content: storedBody },
      { name: 'shards/s1/trial-outcomes-nested.jsonl', content: deflatedBody, deflate: true, dataDescriptor: true },
      { name: 'shards/s2/meta.json', content: '{"zip64":true}', deflate: true, zip64: true },
      { name: 'empty.txt', content: '', deflate: true },
    ], { zip64Eocd: true });
    process.env.PATH = emptyPath;
    try {
      const dirs = downloadRunArtifacts({
        repo: 'o/r',
        run: { id: 8 },
        cacheDir,
        fetcher: singleArtifactFetcher('trial-outcomes-gate', zip),
        match: name => name.startsWith('trial-outcomes'),
      });
      expect(dirs).toHaveLength(1);
      expect(readTrialOutcomeDir(dirs[0]!).records.map(r => r.case).sort()).toEqual(['beh-b', 'rule-a']);
      expect(fs.readFileSync(path.join(dirs[0]!, 'shards', 's2', 'meta.json'), 'utf8')).toBe('{"zip64":true}');
      expect(fs.readFileSync(path.join(dirs[0]!, 'empty.txt'), 'utf8')).toBe('');
      expect(fs.existsSync(path.join(dirs[0]!, 'artifact.zip'))).toBe(false);
      expect(fs.existsSync(path.join(dirs[0]!, '.complete'))).toBe(true);
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.rmSync(emptyPath, { recursive: true, force: true });
    }
  });

  test('rejects zip-slip traversal, reserved names, and dot artifact names without leaving partial state', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-zipslip-'));
    try {
      const sentinel = path.join(cacheDir, 'keep.txt');
      fs.writeFileSync(sentinel, 'intact');
      const dotFetcher: HistoryFetcher = {
        listRuns: () => [],
        listArtifacts: () => [{ id: 1, name: '.', size: 10 }, { id: 2, name: '..', size: 10 }],
        downloadZip: () => { throw new Error('dot artifact names must not be downloaded'); },
      };
      expect(downloadRunArtifacts({ repo: 'o/r', run: { id: 9 }, cacheDir, fetcher: dotFetcher, match: () => true })).toEqual([]);
      expect(fs.existsSync(sentinel)).toBe(true);

      const badNames = [
        '../escape.txt',
        'sub/../../escape.txt',
        '..\\escape.txt',
        '/abs/escape.txt',
        'C:/escape.txt',
        'C:escape.txt',
        'bad\0name.txt',
        '.complete',
        '.COMPLETE',
        '.complete.',
        'NUL.txt',
        'trial-outcomes.jsonl:stream',
      ];
      for (const [idx, badName] of badNames.entries()) {
        const artifactName = `trial-outcomes-bad-${idx}`;
        const zip = buildTestZip([
          { name: 'ok.jsonl', content: 'should-not-persist' },
          { name: badName, content: 'pwned' },
        ]);
        expect(() => downloadRunArtifacts({
          repo: 'o/r',
          run: { id: 9 },
          cacheDir,
          fetcher: singleArtifactFetcher(artifactName, zip),
          match: () => true,
        })).toThrow(/unzip failed/);
        const artifactDir = path.join(cacheDir, '9', artifactName);
        expect(fs.existsSync(artifactDir)).toBe(false);
        expect(fs.existsSync(path.join(cacheDir, '9', 'escape.txt'))).toBe(false);
        expect(fs.existsSync(path.join(cacheDir, 'escape.txt'))).toBe(false);
      }
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('rejects symlink and special-file zip entries without leaving partial state', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-symlink-'));
    try {
      const cases: Array<[string, TestZipEntry]> = [
        ['unix-symlink', { name: 'link', content: 'target.txt', versionMadeBy: (3 << 8) | 20, externalAttr: (0o120777 << 16) >>> 0 }],
        ['dos-reparse', { name: 'junction', content: 'target.txt', versionMadeBy: (10 << 8) | 20, externalAttr: 0x0400 }],
        ['unix-fifo', { name: 'pipe', content: '', versionMadeBy: (3 << 8) | 20, externalAttr: (0o010644 << 16) >>> 0 }],
      ];
      for (const [label, entrySpec] of cases) {
        const zip = buildTestZip([{ name: 'ok.jsonl', content: 'clean' }, entrySpec]);
        expect(() => downloadRunArtifacts({
          repo: 'o/r',
          run: { id: 10 },
          cacheDir,
          fetcher: singleArtifactFetcher(`trial-outcomes-${label}`, zip),
          match: () => true,
        })).toThrow(/unzip failed/);
        expect(fs.existsSync(path.join(cacheDir, '10', `trial-outcomes-${label}`))).toBe(false);
      }
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('rejects corrupt archives, oversized downloads, deflate zip bombs, encoding errors, and collisions', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-corrupt-'));
    try {
      const valid = storedZip({ 'trial-outcomes.jsonl': formatTrialOutcomes([trial('rule-a', 'passed')]) });
      const bigPayload = Buffer.alloc(128 * 1024, 65);
      const bombTruthful = buildTestZip([{ name: 'bomb.jsonl', content: bigPayload, deflate: true }]);
      const bombLyingHeader = buildTestZip([{ name: 'bomb.jsonl', content: bigPayload, deflate: true, overrideUncompressedSize: 10 }]);
      expect(bombTruthful.length).toBeLessThan(1024);
      expect(bombLyingHeader.length).toBeLessThan(1024);

      // Compressible legitimate artifact under maxBytes compressed and within 16x uncompressed succeeds,
      // while an explicit stricter maxExtractedBytes cap rejects it.
      const compressibleBody = 'a'.repeat(4096);
      const compressibleZip = buildTestZip([{ name: 'compressible.jsonl', content: compressibleBody, deflate: true }]);
      expect(compressibleZip.length).toBeLessThan(1024);
      const okDirs = downloadRunArtifacts({
        repo: 'o/r', run: { id: 110 }, cacheDir, maxBytes: 1024,
        fetcher: singleArtifactFetcher('trial-outcomes-compressible', compressibleZip),
        match: () => true,
      });
      expect(fs.readFileSync(path.join(okDirs[0]!, 'compressible.jsonl'), 'utf8')).toBe(compressibleBody);

      // Distinct legacy CP437 names (UTF-8 flag clear) decode cleanly without colliding.
      const cp437Zip = buildTestZip([
        { name: 'a', nameBytes: Buffer.from([0x82, 0x2e, 0x74, 0x78, 0x74]), content: 'first' },
        { name: 'b', nameBytes: Buffer.from([0x8a, 0x2e, 0x74, 0x78, 0x74]), content: 'second' },
      ]);
      const cpDirs = downloadRunArtifacts({
        repo: 'o/r', run: { id: 111 }, cacheDir,
        fetcher: singleArtifactFetcher('trial-outcomes-cp437', cp437Zip),
        match: () => true,
      });
      expect(fs.readFileSync(path.join(cpDirs[0]!, 'é.txt'), 'utf8')).toBe('first');
      expect(fs.readFileSync(path.join(cpDirs[0]!, 'è.txt'), 'utf8')).toBe('second');

      const cases: Array<{ name: string; buf: Buffer; reportedSize?: number; maxBytes?: number; maxExtractedBytes?: number }> = [
        { name: 'not-a-zip', buf: Buffer.from('not a zip file at all') },
        { name: 'truncated', buf: valid.subarray(0, valid.length - 10) },
        { name: 'bad-crc', buf: buildTestZip([{ name: 'a.jsonl', content: 'hello', overrideCrc: 0xdeadbeef }]) },
        { name: 'bad-deflate', buf: buildTestZip([{ name: 'a.jsonl', content: 'hello', deflate: true, overrideCompressedBytes: Buffer.from([0xff, 0xff, 0xff, 0xff]) }]) },
        { name: 'name-mismatch', buf: buildTestZip([{ name: 'a.jsonl', content: 'hello', overrideLocalName: 'b.jsonl' }]) },
        { name: 'bad-utf8-name', buf: buildTestZip([{ name: 'x', nameBytes: Buffer.from([0xff, 0xfe]), flags: 0x0800, content: 'x' }]) },
        { name: 'case-collision', buf: buildTestZip([{ name: 'a.jsonl', content: 'one' }, { name: 'A.jsonl', content: 'two' }]) },
        { name: 'file-dir-collision', buf: buildTestZip([{ name: 'sub', content: 'one' }, { name: 'sub/child.jsonl', content: 'two' }]) },
        { name: 'dir-with-payload', buf: buildTestZip([{ name: 'sub/', content: '', deflate: true, overrideCompressedBytes: zlib.deflateRawSync(Buffer.from('x')) }]) },
        { name: 'oversized-disk', buf: storedZip({ 'a.jsonl': 'x'.repeat(2048) }), reportedSize: 100, maxBytes: 1024 },
        { name: 'bomb-truthful', buf: bombTruthful, reportedSize: bombTruthful.length, maxBytes: 4096 },
        { name: 'bomb-lying', buf: bombLyingHeader, reportedSize: bombLyingHeader.length, maxBytes: 4096 },
        { name: 'explicit-extracted-cap', buf: compressibleZip, reportedSize: compressibleZip.length, maxBytes: 1024, maxExtractedBytes: 2048 },
      ];
      for (const tc of cases) {
        const artifactName = `trial-outcomes-${tc.name}`;
        expect(() => downloadRunArtifacts({
          repo: 'o/r',
          run: { id: 11 },
          cacheDir,
          maxBytes: tc.maxBytes,
          maxExtractedBytes: tc.maxExtractedBytes,
          fetcher: singleArtifactFetcher(artifactName, tc.buf, tc.reportedSize),
          match: () => true,
        })).toThrow(/unzip failed/);
        expect(fs.existsSync(path.join(cacheDir, '11', artifactName))).toBe(false);
      }
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  test('versions cache markers, upgrades legacy caches, and publishes atomically under concurrent cold reads', () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-cache-v2-'));
    try {
      const payload = 'x'.repeat(8192);
      const zip = buildTestZip([{ name: 'data.jsonl', content: payload, deflate: true }]);
      expect(zip.length).toBeLessThan(1024);

      // 1. Higher-cap caller caches v2 marker; stricter caller rejects cache hit without deleting it.
      const wideDirs = downloadRunArtifacts({
        repo: 'o/r', run: { id: 12 }, cacheDir, maxBytes: 1024, maxExtractedBytes: 16384,
        fetcher: singleArtifactFetcher('trial-outcomes-shared', zip),
        match: () => true,
      });
      expect(wideDirs).toHaveLength(1);
      expect(() => downloadRunArtifacts({
        repo: 'o/r', run: { id: 12 }, cacheDir, maxBytes: 1024, maxExtractedBytes: 4096,
        fetcher: { listRuns: () => [], listArtifacts: () => [{ id: 99, name: 'trial-outcomes-shared', size: zip.length }],
          downloadZip: () => { throw new Error('must enforce cached marker without redownloading'); } },
        match: () => true,
      })).toThrow(/unzip failed.*uncompressed size exceeds limit/);
      expect(fs.readFileSync(path.join(wideDirs[0]!, 'data.jsonl'), 'utf8')).toBe(payload);

      // 2. Legacy empty .complete marker triggers safe re-extraction and replacement with v2 marker.
      const legacyDir = path.join(cacheDir, '13', 'trial-outcomes-legacy');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'stale.txt'), 'old');
      fs.writeFileSync(path.join(legacyDir, '.complete'), '');
      let legacyDownloads = 0;
      const upgraded = downloadRunArtifacts({
        repo: 'o/r', run: { id: 13 }, cacheDir,
        fetcher: {
          listRuns: () => [],
          listArtifacts: () => [{ id: 100, name: 'trial-outcomes-legacy', size: zip.length }],
          downloadZip: (_r, _id, dest) => { legacyDownloads++; fs.writeFileSync(dest, zip); },
        },
        match: () => true,
      });
      expect(legacyDownloads).toBe(1);
      expect(fs.existsSync(path.join(upgraded[0]!, 'stale.txt'))).toBe(false);
      expect(fs.readFileSync(path.join(upgraded[0]!, 'data.jsonl'), 'utf8')).toBe(payload);
      expect(JSON.parse(fs.readFileSync(path.join(upgraded[0]!, '.complete'), 'utf8')).version).toBe(2);

      // 3. Concurrent sibling publishes target while this reader is mid-download: sibling cache survives intact.
      const racedDir = path.join(cacheDir, '14', 'trial-outcomes-race');
      const raceFetcher: HistoryFetcher = {
        listRuns: () => [],
        listArtifacts: () => [{ id: 101, name: 'trial-outcomes-race', size: zip.length }],
        downloadZip: (_r, _id, dest) => {
          fs.writeFileSync(dest, zip);
          fs.mkdirSync(racedDir, { recursive: true });
          fs.writeFileSync(path.join(racedDir, 'data.jsonl'), payload);
          fs.writeFileSync(path.join(racedDir, '.complete'), JSON.stringify({ version: 2, compressedBytes: zip.length, extractedBytes: payload.length }));
        },
      };
      const raced = downloadRunArtifacts({ repo: 'o/r', run: { id: 14 }, cacheDir, fetcher: raceFetcher, match: () => true });
      expect(raced).toEqual([racedDir]);
      expect(fs.readFileSync(path.join(racedDir, 'data.jsonl'), 'utf8')).toBe(payload);
      const leftoverTemps = fs.readdirSync(path.join(cacheDir, '14')).filter(n => n.startsWith('.tmp-'));
      expect(leftoverTemps).toEqual([]);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe('pass-rates CLI', () => {
  const cli = (args: string[]) => spawnSync(process.execPath, [path.resolve(import.meta.dir, '../scripts/eval-flake-rank.ts'), ...args],
    { encoding: 'utf8', timeout: 20_000, env: CLI_ENV });

  test('--dir prints per-case pass rates; --gate fails only on ACTION REQUIRED', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'passrates-cli-'));
    const id = 'plan-ceo-review-prosons-cadence';
    const records = Array.from({ length: 12 }, (_, i) => ({ ...trial(id, i < 11 ? 'passed' : 'failed'), kind: 'behavior' as const, tier: 'periodic' }));
    fs.writeFileSync(path.join(dir, 'trial-outcomes.jsonl'), formatTrialOutcomes(records));
    const shown = cli(['--dir', dir, '--case', id]);
    expect(shown.status, shown.stderr).toBe(0);
    expect(shown.stdout).toContain(`11/12 [`);
    expect(shown.stdout).toMatch(new RegExp(`FLAKY\\s+behavior\\s+periodic.*${id}`));
    expect(shown.stdout).toContain('ACTION REQUIRED');
    expect(shown.stdout).toContain(`[drift] ${id} passes 11/12`);
    expect(cli(['--dir', dir, '--gate']).status).toBe(1);
    fs.writeFileSync(path.join(dir, 'trial-outcomes.jsonl'), formatTrialOutcomes(records.slice(0, 11)));
    const clean = cli(['--dir', dir, '--gate', '--json']);
    expect(clean.status, clean.stdout).toBe(0);
    expect(JSON.parse(clean.stdout).cases[0]).toMatchObject({ case: id, label: 'PASSING', current: { passes: 11, trials: 11 } });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

function entry_(name: string, passed: boolean, attempt: number) {
  return { name, suite: 's', tier: 'e2e', passed, attempt, duration_ms: 1000, cost_usd: 0.1 };
}
