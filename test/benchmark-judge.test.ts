import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeEntries } from './helpers/benchmark-judge';
import { callBenchmarkJudge } from './helpers/benchmark-judge-call';
import type { BenchmarkEntry, BenchmarkReport } from './helpers/benchmark-runner';
import { ARM_JUDGE_MODEL, ARM_JUDGE_SCHEMA, armJudge } from './helpers/llm-judge';
import { ARM_PAIR_SCHEMA, armPairJudge } from './helpers/arm-pair-judge';
import { evalFrontier } from '../lib/eval-frontier';
import { loadCalibrationConfigs, runSample } from '../scripts/judge-calibration';

const original = new Map<string, string | undefined>();
let dir: string;
let transport: ReturnType<typeof spyOn>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bench-judge-'));
  for (const [key, value] of Object.entries({ GSTACK_STATE_ROOT: dir, GSTACK_OFFLINE: '0', GEMINI_API_KEY: 'stub', OPENAI_API_KEY: 'stub', ANTHROPIC_API_KEY: '' })) {
    original.set(key, process.env[key]);
    process.env[key] = value;
  }
  transport = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected API call'));
});
afterEach(() => {
  transport.mockRestore();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const neon = evalFrontier('google/frontier');
const astra = evalFrontier('openai/frontier');
const reply = (value: unknown, finishReason = 'STOP', modelVersion = neon) => Response.json({
  modelVersion, usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, thoughtsTokenCount: 4 },
  candidates: [{ finishReason, content: { parts: [{ thought: true, text: 'hidden' }, { text: JSON.stringify(value) }] } }],
});
const report = (...families: BenchmarkEntry['family'][]): BenchmarkReport => ({
  prompt: 'p', workdir: '/tmp', startedAt: '2026-12-22T00:00:00Z', durationMs: 1,
  entries: families.map(family => ({ provider: family, family, available: true,
    result: { output: 'ok', tokens: { input: 1, output: 1 }, durationMs: 1, toolCalls: 0, modelUsed: `${family}-private-id` } })),
});
const score = (output: number, n: number) => ({ output, correctness: n, completeness: n, code_quality: n, edge_cases: n, overall: n });
const verdict = { over_engineering: 0, construct: 'none', reasoning: 'Scoped change' };
const sent = (i = 0) => JSON.parse(transport.mock.calls[i]![1].body);

test('scores after a thinking block carry the judge that served them, and the request suits an always-thinking model', async () => {
  transport.mockResolvedValueOnce(reply({ scores: [score(2, 3), score(1, 8)] }));
  const r = report('claude', 'gpt');
  await judgeEntries(r);
  expect(r.entries.map(e => [e.qualityScore, e.qualityJudge])).toEqual([[8, neon], [3, neon]]);
  expect(transport.mock.calls[0]![0]).toContain(`${neon}:generateContent`);
  expect(sent().generationConfig.maxOutputTokens).toBe(2048);
  expect(JSON.stringify(sent())).not.toContain('private-id');
  for (const key of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) expect(sent().generationConfig).not.toHaveProperty(key);
});

test('a reply cut off while thinking, or one without a score per output, is an error and leaves no score', async () => {
  for (const response of [reply({}, 'MAX_TOKENS'), reply({}, 'SAFETY'), reply({}), reply({ scores: [score(1, 4)] }),
    reply({ scores: [score(1, 1), score(1, 3)] }), reply({ scores: [score(1, 5), score(2, 11)] }),
    reply({ scores: [score(1, 4), score(2, 2)] }, 'STOP', 'gemini-4-argon')]) {
    transport.mockResolvedValueOnce(response);
    const r = report('claude', 'gpt');
    await expect(judgeEntries(r)).rejects.toThrow();
    expect(r.entries.every(e => e.qualityScore === undefined)).toBe(true);
  }
});

test('one independent grader for the whole comparison or no grade', async () => {
  await expect(judgeEntries(report('claude', 'gemini', 'gpt'))).rejects.toThrow(/independent/);
  expect(transport).not.toHaveBeenCalled();
  transport.mockResolvedValueOnce(Response.json({ model: astra, choices: [{ finish_reason: 'stop',
    message: { content: JSON.stringify({ scores: [score(1, 4), score(2, 6)] }) } }] }));
  const r = report('claude', 'gemini');
  await judgeEntries(r);
  expect(sent().model).toBe(astra);
  expect(r.entries.map(e => e.qualityJudge)).toEqual([astra, astra]);
});

test('an inferred model cannot identify the judge behind a score', async () => {
  const scores = [score(1, 4), score(2, 6)];
  const anonymous = await reply({ scores }).json() as Record<string, unknown>;
  delete anonymous.modelVersion;
  for (const [second, response] of [
    ['gpt', Response.json(anonymous)],
    ['gpt', reply({ scores }, 'STOP', 'unrecognized')],
    ['gemini', Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ scores }) } }] })],
  ] as const) {
    transport.mockResolvedValueOnce(response);
    const r = report('claude', second);
    await expect(judgeEntries(r)).rejects.toThrow(/Expected judge/);
    expect(r.entries.every(e => e.qualityJudge === undefined && e.qualityScore === undefined)).toBe(true);
  }
});

test('the arm judge, both pair orders and the labelled calibration send the same Neon contract', async () => {
  expect(ARM_JUDGE_MODEL).toBe(neon);
  transport.mockResolvedValueOnce(reply(verdict));
  expect(await armJudge('ticket', '+ requested change', { call: callBenchmarkJudge })).toMatchObject({ ...verdict, judge_model: neon });
  const pair = { diff_a: verdict, diff_b: verdict };
  transport.mockResolvedValueOnce(reply(pair)).mockResolvedValueOnce(reply(pair));
  expect((await armPairJudge('ticket', 'x', 'y')).winner).toBe('tie');
  const { all } = await loadCalibrationConfigs();
  const live = all.find(c => c.corpus === 'arm')!;
  transport.mockResolvedValueOnce(reply(verdict));
  const record = await runSample(live, { item: { id: 'mock', inputs: { task: 'ticket', diff: 'x' }, category: 'pass', rationale: 'minimal', expected: 'pass', split: 'dev' }, phase: 'new', sample: 1 });
  expect(record).toMatchObject({ status: 'ok', model: neon, usage: { input_tokens: 12, output_tokens: 12 } });
  expect(record.cost_usd).toBeGreaterThan(0);
  for (const [i, schema] of [ARM_JUDGE_SCHEMA, ARM_PAIR_SCHEMA, ARM_PAIR_SCHEMA, ARM_JUDGE_SCHEMA].entries()) {
    expect(transport.mock.calls[i]![0]).toContain(`${neon}:generateContent`);
    expect(sent(i).generationConfig).toEqual({ maxOutputTokens: 8192, responseMimeType: 'application/json', responseJsonSchema: schema });
  }
});
