#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * List eval runs from the project eval dir (~/.gstack/projects/<slug>/evals;
 * legacy fallback ~/.gstack-dev/evals). Runs with different readers (models
 * under test) or judges print as separate tables.
 *
 * Usage: bun run eval:list [--branch <name>] [--tier e2e|llm-judge] [--limit N]
 */

import * as fs from 'fs';
import { evalEntryOutcome, getProjectEvalDir, listEvalJsonFiles, recordedJudges, scoreSeriesLabel } from '../test/helpers/eval-store';

const EVAL_DIR = getProjectEvalDir();

// Parse args
const args = process.argv.slice(2);
let filterBranch: string | null = null;
let filterTier: string | null = null;
let limit = 20;

function parseLimit(raw: string | undefined): number {
  if (!raw || !/^[1-9]\d*$/.test(raw)) {
    console.error('eval:list: --limit requires a positive integer');
    process.exit(1);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    console.error('eval:list: --limit requires a positive integer');
    process.exit(1);
  }
  return parsed;
}

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--branch' && args[i + 1]) { filterBranch = args[++i]; }
  else if (args[i] === '--tier' && args[i + 1]) { filterTier = args[++i]; }
  else if (args[i] === '--limit') { limit = parseLimit(args[++i]); }
}

// Read eval files (flat dir plus one level of shards/<slug>/)
const files = listEvalJsonFiles(EVAL_DIR);

if (files.length === 0) {
  console.log('No eval runs yet. Run: bun run eval:bg:pr');
  process.exit(0);
}

// Parse top-level fields from each file
interface RunSummary {
  file: string;
  timestamp: string;
  branch: string;
  tier: string;
  version: string;
  passed: number;
  manual: Array<{ name: string; approvedBy: string; approvalUrl: string }>;
  total: number;
  cost: number;
  duration: number;
  turns: number;
  series: string;
}

const runs: RunSummary[] = [];
for (const file of files) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (filterBranch && data.branch !== filterBranch) continue;
    if (filterTier && data.tier !== filterTier) continue;
    const totalTurns = (data.tests || []).reduce((s: number, t: any) => s + (t.turns_used || 0), 0);
    const tests = Array.isArray(data.tests) ? data.tests : null;
    const final = tests ? [...new Map<string, any>(tests.map((t: any) => [t.name, t] as const)).values()] : [];
    const manual = final.filter((t: any) => evalEntryOutcome(t) === 'manual-review').map((t: any) => ({
      name: t.name, approvedBy: t.manual_review.approval.approved_by, approvalUrl: t.manual_review.approval.approval_url,
    }));
    runs.push({
      file,
      timestamp: data.timestamp || '',
      branch: data.branch || 'unknown',
      tier: data.tier || 'unknown',
      version: data.version || '?',
      passed: tests ? tests.filter((t: any) => evalEntryOutcome(t) === 'passed').length : data.passed || 0,
      manual,
      total: data.total_tests || 0,
      cost: data.total_cost_usd || 0,
      duration: data.total_duration_ms || 0,
      turns: totalTurns,
      series: scoreSeriesLabel([...new Set((tests ?? []).map((t: any) => t.model).filter(Boolean))].sort().join(' + '), recordedJudges(tests ?? []).judge_model),
    });
  } catch { continue; }
}

// Sort by timestamp descending
runs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

// Apply limit
const displayed = runs.slice(0, limit);

// Print table
console.log('');
console.log(`Eval History (${runs.length} total runs)`);
console.log('═'.repeat(105));
const columns =
  '  ' +
  'Date'.padEnd(17) +
  'Branch'.padEnd(25) +
  'Tier'.padEnd(12) +
  'Pass'.padEnd(8) +
  'Cost'.padEnd(8) +
  'Turns'.padEnd(7) +
  'Duration'.padEnd(10) +
  'Version';

function printRun(run: RunSummary): void {
  const date = run.timestamp.replace('T', ' ').slice(0, 16);
  const branch = run.branch.length > 23 ? run.branch.slice(0, 20) + '...' : run.branch.padEnd(25);
  const pass = `${run.passed}/${run.total}`.padEnd(8);
  const cost = `$${run.cost.toFixed(2)}`.padEnd(8);
  const turns = run.turns > 0 ? `${run.turns}t`.padEnd(7) : ''.padEnd(7);
  const dur = run.duration > 0 ? `${Math.round(run.duration / 1000)}s`.padEnd(10) : ''.padEnd(10);
  const manual = run.manual.map(entry => `MANUAL/unscored ${entry.name}: approved by ${entry.approvedBy} (${entry.approvalUrl})`).join('; ');
  console.log(`  ${date.padEnd(17)}${branch}${run.tier.padEnd(12)}${pass}${cost}${turns}${dur}v${run.version}${manual ? `  ${manual}` : ''}`);
}

const tables = [...new Set(displayed.map(run => run.series))];
for (const series of tables) {
  console.log(`  ${series}`);
  console.log(columns);
  console.log('─'.repeat(105));
  displayed.filter(run => run.series === series).forEach(printRun);
  console.log('─'.repeat(105));
}

const totalCost = runs.reduce((s, r) => s + r.cost, 0);
const totalDur = runs.reduce((s, r) => s + r.duration, 0);
const totalTurns = runs.reduce((s, r) => s + r.turns, 0);
console.log(`  ${runs.length} runs | $${totalCost.toFixed(2)} total | ${totalTurns} turns | ${Math.round(totalDur / 1000)}s | Showing: ${displayed.length}`);
console.log(`  Dir: ${EVAL_DIR}`);
console.log('');
