/**
 * Benchmark quality judge for anonymous, multi-provider scoring.
 *
 * One independent provider sees
 * the prompt + N provider outputs and scores each on: correctness, completeness,
 * code quality, edge case handling. 0-10 per dimension; overall = average.
 *
 * Each score records the judge that gave it (qualityJudge): scores from
 * different judges are never compared. A reply cut off or without scores is an
 * error, not a silently unscored report.
 *
 * Gated by the --judge CLI flag.
 */

import type { BenchmarkReport, BenchmarkEntry } from './benchmark-runner';
import { evalFrontier } from '../../lib/eval-frontier';
import { modelFamily } from '../../lib/outside-voice-runner';
import { callBenchmarkJudge } from './benchmark-judge-call';

export function benchmarkJudge(families: BenchmarkEntry['family'][]): string {
  if (!families.includes('gemini')) return evalFrontier('google/frontier');
  if (!families.includes('gpt')) return evalFrontier('openai/frontier');
  throw new Error('No independent benchmark judge: omit GPT or Gemini, or run without --judge.');
}

export async function judgeEntries(report: BenchmarkReport): Promise<void> {
  const successful = report.entries.filter(e => e.available && e.result && !e.result.error);
  if (successful.length === 0) return;
  const judge = benchmarkJudge(report.entries.map(e => e.family));
  if (successful.some(e => modelFamily(e.result!.modelUsed) === modelFamily(judge))) {
    throw new Error('The served model and judge must be independent');
  }
  const raw = await callBenchmarkJudge<{ scores: Record<string, number>[] }>(buildJudgePrompt(report.prompt, successful), judge, { max_tokens: 2048 });
  if (!Array.isArray(raw?.scores) || raw.scores.length !== successful.length) throw new Error('Expected one score per output');
  const scores = raw.scores.sort((a, b) => a.output! - b.output!).map((s, i) => {
    const { correctness, completeness, code_quality, edge_cases } = s;
    const dimensions = { correctness, completeness, code_quality, edge_cases };
    const values = Object.values(dimensions);
    if (s.output !== i + 1 || !values.every((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 10)) {
      throw new Error(`Invalid score for output ${i + 1}`);
    }
    return { dimensions: dimensions as Record<string, number>, overall: Math.round(values.reduce((a, b) => a + b, 0) / values.length) };
  });
  for (let i = 0; i < successful.length; i++) {
    const s = scores[i]!;
    successful[i].qualityScore = s.overall;
    successful[i].qualityDetails = s.dimensions;
    successful[i].qualityJudge = judge;
  }
}

function buildJudgePrompt(prompt: string, entries: BenchmarkEntry[]): string {
  const lines: string[] = [
    'You are a strict, fair technical reviewer scoring N model outputs against the same prompt.',
    '',
    '--- PROMPT ---',
    prompt.length > 4000 ? prompt.slice(0, 4000) + '\n[...truncated for judge budget...]' : prompt,
    '',
    '--- OUTPUTS ---',
  ];
  entries.forEach((e, i) => {
    const r = e.result!;
    const out = r.output.length > 3000 ? r.output.slice(0, 3000) + '\n[...truncated...]' : r.output;
    lines.push(`=== Output ${i + 1} ===`);
    lines.push(out);
    lines.push('');
  });
  lines.push('');
  lines.push('Score each output on these dimensions (0-10 per dimension):');
  lines.push('  - correctness:   does it solve what the prompt asked?');
  lines.push('  - completeness:  are edge cases and error paths addressed?');
  lines.push('  - code_quality:  naming, structure, explicitness');
  lines.push('  - edge_cases:    handling of nil/empty/invalid input');
  lines.push('');
  lines.push('Return JSON only, in this exact shape:');
  lines.push('{"scores":[');
  lines.push('  {"output":1,"correctness":N,"completeness":N,"code_quality":N,"edge_cases":N,"overall":N,"notes":"..."},');
  lines.push('  ...');
  lines.push(']}');
  lines.push('');
  lines.push('overall = rounded average of the 4 dimensions. No other commentary.');
  return lines.join('\n');
}
