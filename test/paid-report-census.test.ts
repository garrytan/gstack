/**
 * Census attribution in the paid report (I4): every JUnit testcase of a
 * non-trial shard is a case result, a zero-credit deselection with its
 * reason, or listed by name as unattributed. Fixtures are trimmed from the
 * 2026-10-03 periodic and gate census artifacts (run 37151477069, commit
 * ac20ef1), whose report counted deselections as SKIPPED 82/282 and left
 * 72/24 testcases unattributed. Budget records follow the current declared
 * policy. The gate fixture's plan-mode shard is re-shaped to
 * test/skill-e2e-office-hours-auto-mode.test.ts, a whole-file case like the
 * retired one it was captured from.
 * The periodic fixture is re-shaped to the current case shards: with /qa removed
 * its fix-loop shard is re-shaped to the design-consultation-existing case shard
 * (its ten skipped siblings are sibling deselections), and the review carve runs as a case of the consolidated
 * test/carve-section-loading.test.ts. With /cso removed (GST-3920), its
 * multi-case shard is re-shaped to test/skill-e2e-shared-libs-periodic.test.ts
 * (two in-lane cases) in the periodic fixture and test/skill-e2e-retro.test.ts
 * (one gate case, one periodic sibling) in the gate fixture.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DESELECTION_REASONS, RUNTIME_SKIP_REASON, attributeJUnitCase, formatPanelLine, resolvePaidShardBudget, runPaidReport, type JUnitCase } from '../scripts/test-paid-shards';
import { panelVerdict } from './helpers/eval-store';
import { trialRecordProblems as trialRecordProblemsV1 } from './fixtures/trial-record-v1-reader';

const FIXTURES = path.join(import.meta.dir, 'fixtures', 'paid-report-census');

let base: string;
beforeAll(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'paid-report-census-')); });
afterAll(() => { fs.rmSync(base, { recursive: true, force: true }); });

let runs = 0;
function report(lane: 'periodic' | 'gate', edit: (dir: string) => void = () => {}, env: NodeJS.ProcessEnv = {}) {
  const dir = path.join(base, `${lane}-${++runs}`);
  fs.cpSync(path.join(FIXTURES, lane), dir, { recursive: true });
  edit(dir);
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { lines.push(args.join(' ')); };
  console.error = console.log;
  let status: number;
  try { status = runPaidReport(dir, { env }); } finally { console.log = log; console.error = error; }
  const history = fs.readFileSync(path.join(dir, 'trial-outcomes.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { status, out: lines.join('\n'), dir, history };
}

const junit = (dir: string, slug: string) => path.join(dir, 'paid-slice-1-a1', 'shards', slug, 'junit.xml');

describe('census attribution from the 2026-10-03 artifacts', () => {
  test('periodic: deselections and hook placeholders are zero-credit, every executed testcase maps to one case', () => {
    const r = report('periodic');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('  rule 6/6 · behavior 1/1 · judge 0/0 · quarantined 0 (0 failing the lane)');
    expect(r.out).toContain('  SKIPPED 0 · INFRA 0 · INCOMPLETE 0 · unattributed 0 · ACTION REQUIRED 0');
    expect(r.out).toContain(`deselected testcases, zero credit (22):`);
    expect(r.out).toContain(`    20  ${DESELECTION_REASONS.sibling}`);
    expect(r.out).toContain('     2  gate-tier case (this lane runs periodic)');
    expect(r.out).toContain('  ⚠ test/skill-e2e-test-value.test.ts (2 skipped — 2 gate-tier case (this lane runs periodic))');
    expect(r.out).not.toContain('UNATTRIBUTED');
    expect(r.history.map(record => `${record.case}:${record.outcome}`).sort()).toEqual([
      'benchmark-providers-live:passed', 'carve-section-loading-review:passed', 'codex-recommendation-substance:passed',
      'design-consultation-core:passed', 'design-consultation-existing:passed', 'shared-libs-opportunity-judgment:passed', 'shared-libs-pr-coverage:passed',
    ]);
    expect(r.history.find(record => record.case === 'benchmark-providers-live')).toMatchObject({ file: 'test/skill-e2e-benchmark-providers.test.ts', source: 'junit' });
    expect(r.history.filter(record => record.file === 'test/skill-e2e-design.test.ts').sort((a, b) => a.case.localeCompare(b.case)))
      .toEqual(['design-consultation-core', 'design-consultation-existing'].map(id => expect.objectContaining({ case: id, outcome: 'passed', source: 'junit' })));
    expect(r.history.some(record => record.outcome === 'skipped')).toBe(false);
  });

  test('gate: other-tier cases and hook placeholders are deselected; a multi-test case is one result', () => {
    const r = report('gate');
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('  rule 2/2 · behavior 0/0 · judge 0/0 · quarantined 0 (0 failing the lane)');
    expect(r.out).toContain('  SKIPPED 0 · INFRA 0 · INCOMPLETE 0 · unattributed 0 · ACTION REQUIRED 0');
    expect(r.out).toContain('    13  periodic-tier case (this lane runs gate)');
    expect(r.out).toContain(`     2  ${DESELECTION_REASONS.hook}`);
    expect(r.out).toContain(`  ⚠ test/skill-e2e-aside.test.ts (5 skipped — 2 ${DESELECTION_REASONS.hook}; 3 periodic-tier case (this lane runs gate))`);
    expect(r.history.map(record => `${record.case}:${record.outcome}`).sort()).toEqual(['office-hours-auto-mode:passed', 'retro-base-branch:passed']);
  });

  test('a selected in-lane case that skipped is SKIPPED with its reason; an unattributable testcase is listed by name', () => {
    const r = report('periodic', dir => {
      const review = junit(dir, 'skill-e2e-design--design-consultation-existing');
      fs.writeFileSync(review, fs.readFileSync(review, 'utf8').replace(/(<testcase name="design-consultation-existing"[^>]*?) \/>/, '$1><skipped /></testcase>'));
      const libs = junit(dir, 'skill-e2e-shared-libs-periodic');
      fs.writeFileSync(libs, fs.readFileSync(libs, 'utf8').replace(/<\/testsuite>(\r?\n)<\/testsuites>/,
        '<testcase name="an unlabeled helper" classname="/deslop-shared-libs periodic" time="1" file="test/skill-e2e-shared-libs-periodic.test.ts" line="9" />$1</testsuite>$1</testsuites>'));
    });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('  SKIPPED 1 · INFRA 0 · INCOMPLETE 0 · unattributed 1 · ACTION REQUIRED 0');
    expect(r.out).toContain(`[test:paid]   ◌ design-consultation-existing  test/skill-e2e-design.test.ts#design-consultation-existing (design-consultation-existing): ${RUNTIME_SKIP_REASON}`);
    expect(r.out).toContain('[test:paid]   ? test/skill-e2e-shared-libs-periodic.test.ts :: an unlabeled helper (passed)');
    const summary = fs.readFileSync(path.join(r.dir, 'report-summary.md'), 'utf8');
    expect(summary).toContain('**Skipped, deselected and unattributed testcases**');
    expect(summary).toContain('? test/skill-e2e-shared-libs-periodic.test.ts :: an unlabeled helper (passed)');
    const collector = JSON.parse(fs.readFileSync(path.join(r.dir, 'collector-outcomes.json'), 'utf8'));
    expect(collector.census.unattributed).toEqual(['test/skill-e2e-shared-libs-periodic.test.ts :: an unlabeled helper (passed)']);
    expect(collector.census.skipped).toHaveLength(1);
    expect(collector.verdict.counts).toMatchObject({ skipped: 1, unattributed: 1 });
  });
});

describe('a case shard\'s result records are its one case\'s cost (2026-10-26 train 76db1d1f10c4: 54 of 136 trials cost-unknown, verdict $24.41 under a $32.92 run)', () => {
  const shard = (dir: string, slug: string) => path.join(dir, 'paid-slice-1-a1', 'shards', slug);
  const results = (dir: string, slug: string, tests: Array<Record<string, unknown>>) =>
    fs.writeFileSync(path.join(shard(dir, slug), 'e2e-2026-10-26.json'), JSON.stringify({ tests, total_cost_usd: tests.reduce((sum, t) => sum + Number(t.cost_usd), 0) }));
  const collector = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'collector-outcomes.json'), 'utf8'));

  test('a record named by its display label ("/design-consultation existing") belongs to the shard\'s only case, so the trial and the verdict carry its cost', () => {
    const r = report('periodic', dir => results(dir, 'skill-e2e-design--design-consultation-existing',
      [{ name: '/design-consultation existing', suite: 'Design Consultation E2E', tier: 'e2e', passed: true, duration_ms: 1000, cost_usd: 1.23 }]));
    const trial = r.history.find(record => record.case === 'design-consultation-existing');
    expect(trial).toMatchObject({ outcome: 'passed', cost_usd: 1.23 });
    expect(trial.cost_known).toBeUndefined();
    expect(collector(r.dir).verdict.costUsd).toBe(1.23);
    expect(r.out).toContain('cost $1.23 known + 6 of 7 trial(s) cost unknown');
  });

  test('a multi-case shard whose records carry display labels keeps those trials cost-unknown instead of guessing', () => {
    const r = report('periodic', dir => results(dir, 'skill-e2e-shared-libs-periodic',
      [{ name: '/deslop-shared-libs pr coverage', suite: 'shared-libs', tier: 'e2e', passed: true, duration_ms: 1000, cost_usd: 0.5 },
        { name: 'shared-libs-opportunity-judgment', suite: 'shared-libs', tier: 'e2e', passed: true, duration_ms: 1000, cost_usd: 0.25 }]));
    expect(r.history.find(record => record.case === 'shared-libs-pr-coverage')).toMatchObject({ cost_usd: 0, cost_known: false });
    expect(r.history.find(record => record.case === 'shared-libs-opportunity-judgment')).toMatchObject({ cost_usd: 0.25 });
    expect(r.history.find(record => record.case === 'shared-libs-opportunity-judgment').cost_known).toBeUndefined();
    expect(collector(r.dir).verdict.costUsd).toBe(0.75);
  });

  test('a record-less trial\'s streamed session cost reaches the trial and the verdict total once (GSTA-150 outside voice: $0.65 known, headline $0.00)', () => {
    const ledger = (dir: string, slug: string, costs: number[]) => fs.writeFileSync(path.join(shard(dir, slug), 'session-ledger.jsonl'),
      costs.map(cost => JSON.stringify({ key: 'k', runner: 'agent-sdk', started_at: 't', elapsed_ms: 1, end: 'aborted', billed: false, streamed_cost_usd: cost })).join('\n') + '\n');
    const r = report('periodic', dir => {
      ledger(dir, 'skill-e2e-design--design-consultation-existing', [0.4, 0.25]);
      results(dir, 'skill-e2e-benchmark-providers', [{ name: 'benchmark-providers-live', suite: 's', tier: 'e2e', passed: true, duration_ms: 1, cost_usd: 0.1 }]);
      ledger(dir, 'skill-e2e-benchmark-providers', [0.5]);
    });
    expect(r.history.find(record => record.case === 'design-consultation-existing')).toMatchObject({ outcome: 'passed', cost_usd: 0.65 });
    expect(r.history.find(record => record.case === 'benchmark-providers-live')).toMatchObject({ cost_usd: 0.6 });
    expect(collector(r.dir).verdict.costUsd).toBe(1.25);
    expect(r.out).toContain('cost $1.25 known + 5 of 7 trial(s) cost unknown');
  });

  test('a billed session\'s cost is already in its collector total, so the verdict never adds it again (Codex host, unbound label record)', () => {
    const r = report('periodic', dir => {
      results(dir, 'skill-e2e-shared-libs-periodic', [{ name: '/deslop-shared-libs pr coverage', suite: 'shared-libs', tier: 'e2e', passed: true, duration_ms: 1, cost_usd: 0.5 }]);
      fs.writeFileSync(path.join(shard(dir, 'skill-e2e-shared-libs-periodic'), 'session-ledger.jsonl'),
        JSON.stringify({ key: 'k', runner: 'codex', started_at: 't', elapsed_ms: 1, end: 'completed', billed: true, cost_usd: 0.5 }) + '\n');
    });
    expect(collector(r.dir).verdict.costUsd).toBe(0.5);
  });

  // Value: protects=a failed case shard's trial reads its failure class, exit reason, error and cost from the display-labelled record the shard
  // wrote, not a generic 'assertion' with the JUnit message (the same attribution the cost fix made; train-gate's INFRA/VERDICT class follows failure_class);
  // fails_when=failedRecord is looked up through the old name/case_id-only filter again so the record's class and error are dropped;
  // existing_gap=both attribution rows above use passing records, so the failedRecord branch of the widened filter is unexercised; seam=none
  test('a failed display-labelled record in a case shard supplies the trial\'s failure class, exit reason and error, not a bare assertion', () => {
    const r = report('periodic', dir => {
      const review = junit(dir, 'skill-e2e-design--design-consultation-existing');
      fs.writeFileSync(review, fs.readFileSync(review, 'utf8').replace('failures="0"', 'failures="1"')
        .replace(/(<testcase name="design-consultation-existing"[^>]*?) \/>/, '$1><failure type="AssertionError" message="design-consultation-existing: expected a fix commit" /></testcase>'));
      results(dir, 'skill-e2e-design--design-consultation-existing', [{ name: '/design-consultation existing', suite: 'Design Consultation E2E', tier: 'e2e', passed: false, duration_ms: 1000, cost_usd: 2.5,
        failure_class: 'timeout', exit_reason: 'timeout', timeout_at_turn: 7, error: 'no terminal outcome within 1800000ms\nsecond line' }]);
    });
    expect(r.status, r.out).toBe(1);
    const trial = r.history.find(record => record.case === 'design-consultation-existing');
    expect(trial).toMatchObject({ outcome: 'failed', failure_class: 'timeout', exit_reason: 'timeout', error: 'no terminal outcome within 1800000ms', cost_usd: 2.5 });
    expect(trial.cost_known).toBeUndefined();
    expect(r.out).toContain('✗ design-consultation-existing  rule  FAIL  timeout at turn 7 — no terminal outcome within 1800000ms');
    expect(trialRecordProblemsV1(trial)).toEqual([]);
  });
});

describe('record builders attach ledger sessions and failure causes (plan 0.1/0.2)', () => {
  const noOp = (dir: string) => path.join(dir, 'paid-slice-1-a1', 'shards', 'skill-e2e-office-hours-auto-mode');
  const failNoOp = (dir: string) => {
    const file = path.join(noOp(dir), 'junit.xml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
      .replace('failures="0"', 'failures="1"')
      .replace(/(<testcase name="plan-ceo-review reaches a terminal outcome outside plan mode"[^>]*?) \/>/,
        '$1><failure type="AssertionError" message="plan-ceo-review: outcome=timeout (no terminal outcome within 180000ms)" /></testcase>'));
    fs.writeFileSync(path.join(noOp(dir), 'session-ledger.jsonl'), [
      { key: 'pty:session#1', runner: 'pty', started_at: 't', budget_ms: 180_000, elapsed_ms: 16_800, end: 'completed' },
      { key: 'pty:session#2', runner: 'pty', started_at: 't', budget_ms: 180_000, elapsed_ms: 180_050, end: 'observer_timeout' },
    ].map(row => JSON.stringify(row)).join('\n') + '\nnot json\n');
  };

  test('a JUnit-only PTY case gets failure_cause and sessions from its ledger; failure_class is unchanged', () => {
    const r = report('gate', failNoOp);
    const noOpRecord = r.history.find(record => record.case === 'office-hours-auto-mode');
    expect(noOpRecord).toMatchObject({ outcome: 'failed', failure_class: 'assertion', failure_cause: 'observer_timeout',
      failure_cause_evidence: 'plan-ceo-review: outcome=timeout (no terminal outcome within 180000ms)',
      sessions: [{ key: 'pty:session#1', runner: 'pty', elapsed_ms: 16_800, budget_ms: 180_000, end: 'completed' },
        { key: 'pty:session#2', runner: 'pty', elapsed_ms: 180_050, budget_ms: 180_000, end: 'observer_timeout' }] });
    for (const record of r.history) expect(trialRecordProblemsV1(record), record.case).toEqual([]);
    // Its five tests run concurrently: JUnit times sum to 346 s, the shard's wall is 176.5 s (lane S A2).
    expect(noOpRecord.duration_ms).toBe(176_495);
    const plain = report('gate', dir => { failNoOp(dir); fs.rmSync(path.join(noOp(dir), 'session-ledger.jsonl')); });
    const without = plain.history.find(record => record.case === 'office-hours-auto-mode');
    expect(without.failure_class).toBe(noOpRecord.failure_class);
    expect(without.sessions).toBeUndefined();
    const collector = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, 'collector-outcomes.json'), 'utf8'));
    expect(collector(plain.dir).verdict).toEqual(collector(r.dir).verdict);
  });
});

describe('red lines carry their values, evidence and a one-case command (plan 0.3)', () => {
  const JUDGE_CASE = 'llm-judge-recommendation';
  const JUDGE_FILE = 'test/llm-judge-recommendation.test.ts';
  const addJudgeRed = (dir: string) => {
    const shard = path.join(dir, 'paid-slice-1-a1', 'shards', 'llm-judge-recommendation');
    fs.mkdirSync(shard, { recursive: true });
    const message = 'expect(received).toBeGreaterThanOrEqual(expected)\n\nExpected: &gt;= 4\nReceived: 3.6666666666666665\n';
    fs.writeFileSync(path.join(shard, 'junit.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="${JUDGE_FILE}">`
      + `<testcase name="${JUDGE_CASE}" classname="llm-judge recommendation" time="34.8" file="${JUDGE_FILE}" line="9">`
      + `<failure type="AssertionError" message="${message.replace(/\n/g, '&#10;')}" /></testcase></testsuite></testsuites>\n`);
    // Trimmed from census 37198445662's paid-slice-5-a1 qa-only record, relabeled as the remaining judge case
    // after the standalone skill-text judges were removed.
    fs.writeFileSync(path.join(shard, '1.91.19-x-llm-judge-2026-10-04-1129.json'), JSON.stringify({ tier: 'llm-judge', total_cost_usd: 0.06, tests: [{
      name: JUDGE_CASE, suite: 'llm-judge recommendation', tier: 'llm-judge', passed: false, duration_ms: 34829, cost_usd: 0.06, execution: 'executed',
      judge_scores: { clarity: 3.6666666666666665, completeness: 4.333333333333333, actionability: 3.6666666666666665 },
      judge_reasoning: '[sample 1] The bundle is thorough. Clarity suffers from extreme density and cross-file indirection. Two actionability concerns: Browser Quick allots 30 seconds.\n[sample 2] Deliverables are concrete.\n[sample 3] Execution is feasible.',
      exit_reason: 'validation_failed', error: message.replace('&gt;', '>') }] }));
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const budget = resolvePaidShardBudget([JUDGE_FILE]);
    manifest.entries.push({ file: JUDGE_FILE, slice: 1, status: 'planned', estimatedMs: 35_000, budget });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const slicePath = path.join(dir, 'paid-slice-1-a1', 'slice-1.json');
    const slice = JSON.parse(fs.readFileSync(slicePath, 'utf8'));
    slice.outcomes.push({ files: [JUDGE_FILE], status: 'failed', exitCode: 1, elapsedMs: 35_000, executedTests: 1, skippedTests: 0, budget });
    fs.writeFileSync(slicePath, JSON.stringify(slice));
  };

  test('a judge red names each failing dimension, its mean, samples and rationale, its artifact and an exact one-case command', () => {
    const r = report('periodic', addJudgeRed, { GITHUB_RUN_ID: '37198445662' });
    const line = r.out.split('\n').find(l => l.includes(`✗ ${JUDGE_CASE}`))!;
    expect(line).toContain('FAIL  assertion — expect(received).toBeGreaterThanOrEqual(expected)');
    expect(line).toContain('· cause assertion  clarity 3.67 < 4 (3 samples) "Clarity suffers from extreme density and cross-file indirection."; '
      + 'actionability 3.67 < 4 (3 samples) "Two actionability concerns: Browser Quick allots 30 seconds."');
    expect(line).toContain('evidence: paid-slice-1-a1/shards/llm-judge-recommendation (fetch: bun run eval:pass-rates --run 37198445662 --case llm-judge-recommendation)');
    expect(line).toContain('after a repair: bun run scripts/test-paid-shards.ts --tier periodic --case llm-judge-recommendation');
    expect(line).not.toContain('rerun:');
    const record = r.history.find(x => x.case === JUDGE_CASE);
    expect(record).toMatchObject({ failure_class: 'assertion', error: 'expect(received).toBeGreaterThanOrEqual(expected)', failure_cause: 'assertion',
      failure_detail: { judge: [expect.objectContaining({ dimension: 'clarity', mean: 3.67 }), expect.objectContaining({ dimension: 'actionability', mean: 3.67 })] } });
    expect(trialRecordProblemsV1(record)).toEqual([]);
  });

  test('a recorded judge score names its judge on the red line and in history; an old record says unrecorded', () => {
    const unnamed = report('periodic', addJudgeRed);
    expect(unnamed.out).toContain('[judge unrecorded]');
    const named = report('periodic', dir => {
      addJudgeRed(dir);
      const file = path.join(dir, 'paid-slice-1-a1', 'shards', 'llm-judge-recommendation', '1.91.19-x-llm-judge-2026-10-04-1129.json');
      const run = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...run, tests: run.tests.map((t: object) => ({ ...t, model: 'reader-1', judge_model: 'judge-1' })) }));
    });
    expect(named.out.split('\n').find(l => l.includes(`✗ ${JUDGE_CASE}`))).toContain('[judge judge-1]');
    expect(named.history.find(x => x.case === JUDGE_CASE)).toMatchObject({ model: 'reader-1', judge_model: 'judge-1' });
  });

  test('a behavior panel line names the failed trial\'s cause, values, slice artifact and an n-trial one-case command', () => {
    const verdict = panelVerdict({ case: 'plan-review-prosons-neutral-neg', kind: 'behavior', panel: { n: 3, k: 2 }, quarantined: false, trials: [
      { trial: 1, outcome: 'failed', failure_class: 'assertion', exit_reason: 'success', error: 'expect(received).not.toMatch(expected)',
        failure_cause: 'assertion', failure_cause_evidence: 'session completed; check failed',
        failure_detail: { expected: 'not /taste call/i', received: '"a taste call"' } } as any,
      { trial: 2, outcome: 'failed', failure_class: 'assertion' }, { trial: 3, outcome: 'passed' }] });
    const line = formatPanelLine({ ...verdict, file: 'test/skill-e2e-plan-prosons.test.ts', slices: { 1: 7, 2: 9, 3: 9 } }, 'periodic',
      { artifacts: new Map([[7, 'paid-slice-7-a1']]), runId: '37193478719' });
    expect(line).toContain('t1: assertion (session completed; check failed) — expect(received).not.toMatch(expected)  · cause assertion: session completed; check failed  Expected: not /taste call/i · Received: "a taste call"');
    expect(line).toContain('evidence: paid-slice-7-a1/shards/skill-e2e-plan-prosons--plan-review-prosons-neutral-neg.t1 (fetch: bun run eval:pass-rates --run 37193478719 --case plan-review-prosons-neutral-neg)');
    expect(line).toContain('after a repair: bun run scripts/test-paid-shards.ts --tier periodic --case plan-review-prosons-neutral-neg --trials 3');
  });

  test('a rule red shows Expected/Received and selects only its case; the summary fence cannot be broken', () => {
    const r = report('gate', dir => {
      const file = path.join(dir, 'paid-slice-1-a1', 'shards', 'skill-e2e-office-hours-auto-mode', 'junit.xml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/(<testcase name="plan-ceo-review reaches a terminal outcome outside plan mode"[^>]*?) \/>/,
        '$1><failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: &quot;asked&quot;&#10;Received: &quot;```@team&lt;/details&gt;&quot;" /></testcase>'));
      addJudgeRed(dir);
    });
    const line = r.out.split('\n').find(l => l.includes('✗ office-hours-auto-mode'))!;
    expect(line).toContain('Expected: "asked" · Received: "```@\u200bteam</details>"');
    expect(line).toContain('evidence: paid-slice-1-a1/shards/skill-e2e-office-hours-auto-mode');
    expect(line).not.toContain('(fetch:');
    expect(line).toContain('after a repair: bun run scripts/test-paid-shards.ts --tier gate --case office-hours-auto-mode');
    const summary = fs.readFileSync(path.join(r.dir, 'report-summary.md'), 'utf8');
    const lines = summary.split('\n');
    const at = lines.findIndex(l => l.includes('✗ office-hours-auto-mode'));
    const open = lines.slice(0, at).findLast(l => /^`{3,}$/.test(l))!;
    expect(open.length).toBeGreaterThan(3);
    expect(lines.slice(at).find(l => /^`{3,}$/.test(l))).toBe(open);
    expect(summary).not.toMatch(/@team/);
    if (summary.includes('**ACTION REQUIRED')) expect(summary.trimEnd().endsWith('Guide: docs/evals/census-red.md')).toBe(true);
    const collector = JSON.parse(fs.readFileSync(path.join(r.dir, 'collector-outcomes.json'), 'utf8'));
    expect(collector.failures.join('\n')).not.toContain('`');
  });
});

describe('attributeJUnitCase', () => {
  const tc = (name: string, outcome: JUnitCase['outcome'], line: number | null = 1): JUnitCase =>
    ({ name, classname: 's', outcome, timeMs: 0, ...(line === null ? {} : { line }) });
  const file = 'test/skill-e2e-review.test.ts';

  test('isolated and unselected in-lane cases are deselected; a selected skip is a case', () => {
    expect(attributeJUnitCase(tc('review-sql-injection', 'skipped'), { key: file, tier: 'gate', excludeCases: ['review-sql-injection'] }))
      .toEqual({ kind: 'deselected', reason: DESELECTION_REASONS.isolated });
    expect(attributeJUnitCase(tc('review-sql-injection', 'skipped'), { key: file, tier: 'gate', selection: { e2e: ['review-enum-completeness'], judges: null } }))
      .toEqual({ kind: 'deselected', reason: DESELECTION_REASONS.selection });
    expect(attributeJUnitCase(tc('review-sql-injection', 'skipped'), { key: file, tier: 'gate', selection: { e2e: ['review-sql-injection'], judges: null } }))
      .toEqual({ kind: 'case', id: 'review-sql-injection' });
  });

  test('only a skipped, line-less "(unnamed)" is a hook placeholder; a failing hook or a stray case-shard result is never deselected', () => {
    expect(attributeJUnitCase(tc('(unnamed)', 'skipped', null), { key: file, tier: 'gate' })).toEqual({ kind: 'deselected', reason: DESELECTION_REASONS.hook });
    expect(attributeJUnitCase(tc('(unnamed)', 'failed', null), { key: file, tier: 'gate' })).toEqual({ kind: 'unattributed' });
    expect(attributeJUnitCase(tc('(unnamed)', 'skipped'), { key: file, tier: 'gate' })).toEqual({ kind: 'unattributed' });
    const shard = 'test/skill-e2e-design.test.ts#design-consultation-core';
    expect(attributeJUnitCase(tc('design-consultation-core', 'passed'), { key: shard, tier: 'periodic' })).toEqual({ kind: 'case', id: 'design-consultation-core' });
    expect(attributeJUnitCase(tc('needs Aside', 'skipped'), { key: shard, tier: 'periodic' })).toEqual({ kind: 'deselected', reason: DESELECTION_REASONS.sibling });
    expect(attributeJUnitCase(tc('needs Aside', 'passed'), { key: shard, tier: 'periodic' })).toEqual({ kind: 'unattributed' });
  });

  test('a SKIPPED panel line names its reason and never calls a skipped trial an assertion', () => {
    const verdict = panelVerdict({ case: 'office-hours-brain-writeback', kind: 'behavior', panel: { n: 3, k: 2 },
      trials: [1, 2, 3].map(trial => ({ trial, outcome: 'skipped' as const })), quarantined: false });
    const line = formatPanelLine({ ...verdict, file: 'test/skill-e2e-review.test.ts', slices: {} }, 'periodic');
    expect(line).toContain('t1: skipped; t2: skipped; t3: skipped  [every trial skipped (no verdict credit)]');
    expect(line).not.toContain('assertion');
  });
});
