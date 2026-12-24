#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * Aggregate summary of eval runs from the project eval dir
 * (~/.gstack/projects/<slug>/evals; legacy fallback ~/.gstack-dev/evals).
 * Every average is per reader (model under test), and per judge where a judge
 * scored it; only counts and total spend cover all of them.
 *
 * Usage: bun run eval:summary
 */

import * as fs from 'fs';
import type { EvalResult, EvalTestEntry } from '../test/helpers/eval-store';
import { entryJudge, evalEntryOutcome, getProjectEvalDir, listEvalJsonFiles, recordedJudges, sameScoreSeries, scoreSeriesLabel } from '../test/helpers/eval-store';

const EVAL_DIR = getProjectEvalDir();

// Flat dir plus one level of shards/<slug>/
const files = listEvalJsonFiles(EVAL_DIR);

if (files.length === 0) {
  console.log('No eval runs yet. Run: bun run eval:bg:pr');
  process.exit(0);
}

// Load all results
const results: EvalResult[] = [];
for (const file of files) {
  try {
    results.push(JSON.parse(fs.readFileSync(file, 'utf-8')));
  } catch { continue; }
}

// Aggregate stats
const e2eRuns = results.filter(r => r.tier === 'e2e');
const judgeRuns = results.filter(r => r.tier === 'llm-judge');
const totalCost = results.reduce((s, r) => s + (r.total_cost_usd || 0), 0);
const mean = (values: number[]) => values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item); else groups.set(key(item), [item]);
  }
  return groups;
}

// A run's reader: the models its tests ran under
const runReader = (r: EvalResult) => scoreSeriesLabel([...new Set(r.tests.map(t => t.model).filter(Boolean))].sort().join(' + '), recordedJudges(r.tests).judge_model);
const scorer = (t: EvalTestEntry) => scoreSeriesLabel(t.model, entryJudge(t));

// Per-test efficiency stats (avg turns + duration across runs)
const testEfficiency = new Map<string, { name: string; reader: string; turns: number[]; durations: number[]; costs: number[] }>();
for (const r of e2eRuns) {
  for (const t of r.tests) {
    const reader = scorer(t);
    const key = `${t.name}\0${reader}`;
    if (!testEfficiency.has(key)) {
      testEfficiency.set(key, { name: t.name, reader, turns: [], durations: [], costs: [] });
    }
    const stats = testEfficiency.get(key)!;
    if (t.turns_used !== undefined) stats.turns.push(t.turns_used);
    if (t.duration_ms > 0) stats.durations.push(t.duration_ms);
    if (t.cost_usd > 0) stats.costs.push(t.cost_usd);
  }
}

// Detection rates from outcome evals
const detectionsByScorer = (runs: EvalResult[]) => groupBy(runs.flatMap(r => r.tests).filter(t => t.detection_rate !== undefined), scorer);
const detections = detectionsByScorer(e2eRuns);
const avgDetection = (tests: EvalTestEntry[]) => mean(tests.map(t => t.detection_rate!)).toFixed(1);

// Flaky tests (passed in some runs, failed in others, under one reader and judge)
const testResults = new Map<string, EvalTestEntry[]>();
const manualAccepted: Array<{ name: string; approvedBy: string; approvalUrl: string }> = [];
for (const r of results) {
  const final = new Map(r.tests.map(t => [t.name, t]));
  const manuallyAcceptedNames = new Set([...final.values()].filter(t => evalEntryOutcome(t) === 'manual-review').map(t => t.name));
  for (const t of final.values()) {
    if (evalEntryOutcome(t) === 'manual-review') manualAccepted.push({ name: t.name,
      approvedBy: t.manual_review!.approval.approved_by, approvalUrl: t.manual_review!.approval.approval_url });
  }
  for (const t of r.tests) {
    if (manuallyAcceptedNames.has(t.name)) continue;
    const key = `${r.tier}:${t.name}`;
    const outcome = evalEntryOutcome(t);
    if (outcome === 'manual-review') continue;
    if (!testResults.has(key)) testResults.set(key, []);
    testResults.get(key)!.push(t);
  }
}
const flakyTests: string[] = [];
for (const [name, entries] of testResults) {
  const failed = entries.filter(t => evalEntryOutcome(t) === 'failed');
  if (entries.some(t => evalEntryOutcome(t) === 'passed' && failed.some(f => sameScoreSeries(t, f)))) flakyTests.push(name);
}

// Branch stats
const byBranch = groupBy(e2eRuns, r => r.branch);

// Print summary
console.log('');
console.log('Eval Summary');
console.log('═'.repeat(70));
console.log(`  Total runs:        ${results.length} (${e2eRuns.length} e2e, ${judgeRuns.length} llm-judge)`);
console.log(`  Total spend:       $${totalCost.toFixed(2)}`);
if (manualAccepted.length) {
  console.log(`  Manual accepted:   ${manualAccepted.length} unscored provider refusal(s)`);
  for (const entry of manualAccepted) console.log(`    ${entry.name}: approved by ${entry.approvedBy} (${entry.approvalUrl})`);
}
for (const [reader, runs] of groupBy(e2eRuns, runReader)) {
  const turns = runs.map(r => r.tests.reduce((s, t) => s + (t.turns_used || 0), 0)).filter(n => n > 0);
  const duration = mean(runs.map(r => r.total_duration_ms || 0));
  console.log(`  ${reader} (${runs.length} e2e runs)`);
  console.log(`  Avg cost/e2e:      $${mean(runs.map(r => r.total_cost_usd)).toFixed(2)}`);
  if (duration > 0) console.log(`  Avg duration/e2e:  ${Math.round(duration / 1000)}s`);
  if (turns.length > 0) console.log(`  Avg turns/e2e:     ${Math.round(mean(turns))}`);
}
for (const [reader, runs] of groupBy(judgeRuns, runReader)) {
  console.log(`  Avg cost/judge:    $${mean(runs.map(r => r.total_cost_usd)).toFixed(2)} (${reader}, ${runs.length} runs)`);
}
for (const [series, tests] of detections) {
  console.log(`  Avg detection:     ${avgDetection(tests)} bugs (${series})`);
}
console.log('─'.repeat(70));

// Per-test efficiency averages (only if we have enough data)
if (testEfficiency.size > 0 && e2eRuns.length >= 2) {
  console.log('  Per-test efficiency (averages across runs):');
  const sorted = [...testEfficiency.entries()]
    .filter(([, s]) => s.turns.length >= 2)
    .sort((a, b) => {
      const avgA = a[1].costs.reduce((s, c) => s + c, 0) / a[1].costs.length;
      const avgB = b[1].costs.reduce((s, c) => s + c, 0) / b[1].costs.length;
      return avgB - avgA;
    });
  const readers = new Map([...groupBy(sorted, ([, s]) => s.name)].map(([name, series]) => [name, series.length]));
  for (const [, stats] of sorted) {
    const { name } = stats;
    const avgT = Math.round(stats.turns.reduce((a, b) => a + b, 0) / stats.turns.length);
    const avgD = Math.round(stats.durations.reduce((a, b) => a + b, 0) / stats.durations.length / 1000);
    const avgC = (stats.costs.reduce((a, b) => a + b, 0) / stats.costs.length).toFixed(2);
    const label = name.length > 30 ? name.slice(0, 27) + '...' : name.padEnd(30);
    console.log(`    ${label}  $${avgC}  ${avgT}t  ${avgD}s  (${stats.turns.length} runs)${readers.get(name)! > 1 ? `  ${stats.reader}` : ''}`);
  }
  console.log('─'.repeat(70));
}

if (flakyTests.length > 0) {
  console.log(`  Flaky tests (${flakyTests.length}):`);
  for (const name of flakyTests) {
    console.log(`    - ${name}`);
  }
  console.log('─'.repeat(70));
}

if (byBranch.size > 0) {
  console.log('  Branches:');
  for (const [branch, runs] of byBranch) console.log(`    ${branch.padEnd(30)} ${runs.length} runs`);
  for (const series of detections.keys()) {
    console.log(`  Detection by branch (${series}):`);
    const rows = [...byBranch].flatMap(([branch, runs]) => {
      const scores = detectionsByScorer(runs).get(series);
      return scores ? [{ branch, value: avgDetection(scores) }] : [];
    });
    for (const { branch, value } of rows.sort((a, b) => Number(b.value) - Number(a.value))) {
      console.log(`    ${branch.padEnd(30)} avg det: ${value}`);
    }
  }
  console.log('─'.repeat(70));
}

// Date range
const timestamps = results.map(r => r.timestamp).filter(Boolean).sort();
if (timestamps.length > 0) {
  const first = timestamps[0].replace('T', ' ').slice(0, 16);
  const last = timestamps[timestamps.length - 1].replace('T', ' ').slice(0, 16);
  console.log(`  Date range: ${first} → ${last}`);
}

console.log(`  Dir: ${EVAL_DIR}`);
console.log('');
