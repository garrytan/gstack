import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import Anthropic from '@anthropic-ai/sdk';
import { judgeEntries } from './helpers/benchmark-judge';
import type { BenchmarkReport } from './helpers/benchmark-runner';
import { resolveEvalModel } from '../lib/eval-model';

let originalKey: string | undefined;
let create: ReturnType<typeof spyOn>;
beforeEach(() => {
  originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'stub';
  create = spyOn(Anthropic.Messages.prototype, 'create');
});
afterEach(() => {
  create.mockRestore();
  if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalKey;
});

const report = (): BenchmarkReport => ({
  prompt: 'p', workdir: '/tmp', startedAt: '2026-12-22T00:00:00Z', durationMs: 1,
  entries: [{ provider: 'claude', family: 'claude', available: true,
    result: { output: 'ok', tokens: { input: 1, output: 1 }, durationMs: 1, toolCalls: 0, modelUsed: 'm' } }],
});
const scores = '{"scores":[{"output":1,"correctness":8,"completeness":8,"code_quality":8,"edge_cases":8,"overall":8,"notes":""}]}';

test('scores after a thinking block carry the judge that served them, and the request suits an always-thinking model', async () => {
  create.mockResolvedValue({ model: 'served-judge', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: scores }] } as never);
  const r = report();
  await judgeEntries(r);
  expect(r.entries[0]).toMatchObject({ qualityScore: 8, qualityJudge: 'served-judge' });
  const request = create.mock.calls[0]![0];
  expect(request).toMatchObject({ model: resolveEvalModel('judge'), max_tokens: 2048 });
  for (const key of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) expect(request).not.toHaveProperty(key);
});

test('a reply cut off while thinking, or one without a score per output, is an error and leaves no score', async () => {
  for (const [reply, message] of [
    [{ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: '', signature: 'x' }] }, /cut off at max_tokens/],
    [{ stop_reason: 'end_turn', content: [{ type: 'text', text: 'no json' }] }, /returned 0 of 1 scores/],
  ] as const) {
    create.mockResolvedValue(reply as never);
    const r = report();
    await expect(judgeEntries(r)).rejects.toThrow(message);
    expect(r.entries[0]!.qualityScore).toBeUndefined();
  }
});
