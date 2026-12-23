import { DEFAULT_JUDGE_MAX_TOKENS } from '../../lib/eval-model';
import { evalFrontier } from '../../lib/eval-frontier';
import { apiKeyFor, callModel } from '../../lib/outside-voice-api';
import { modelFamily } from '../../lib/outside-voice-runner';
import { JUDGE_MS } from './eval-budgets';
import type { CallJudgeOptions } from './llm-judge';

export function requireBenchmarkJudge(model?: string): asserts model is string {
  if (!model || ![evalFrontier('google/frontier'), evalFrontier('openai/frontier')].includes(model)) {
    throw new Error(`Unsupported benchmark judge ${model}`);
  }
  const family = modelFamily(model);
  if (!apiKeyFor(family)) {
    throw new Error(`${model} requires ${family === 'google' ? 'GEMINI_API_KEY or GOOGLE_API_KEY' : 'OPENAI_API_KEY'} before benchmarking`);
  }
}

export async function callBenchmarkJudge<T>(prompt: string, model?: string, opts: CallJudgeOptions = {}): Promise<T> {
  requireBenchmarkJudge(model);
  opts.signal?.throwIfAborted();
  const maxTokens = opts.max_tokens ?? DEFAULT_JUDGE_MAX_TOKENS;
  const reply = await callModel({
    model, prompt, maxTokens, signal: opts.signal, timeoutMs: JUDGE_MS, jsonSchema: opts.jsonSchema,
    receipt: { sink: 'benchmark-judge', consent: 'requested benchmark grading or judge calibration', payloadClass: 'benchmark-prompt' },
  });
  const { input_tokens, output_tokens } = reply.usage;
  const usage = input_tokens !== undefined && output_tokens !== undefined ? { input_tokens, output_tokens } : null;
  opts.onResponse?.({ id: null, model: reply.reportedModel ?? null, stop_reason: reply.stop_reason ?? null, usage });
  opts.signal?.throwIfAborted();
  if (reply.reportedModel !== model) throw new Error(`Expected judge ${model}, served ${reply.reportedModel ?? 'unknown'}`);
  if (reply.truncated) throw new Error(`Judge truncated at max_tokens=${maxTokens}`);
  if (reply.stop_reason !== (reply.provider === 'google' ? 'STOP' : 'stop')) {
    throw new Error(`Judge did not complete: ${reply.stop_reason ?? 'no finish reason'}`);
  }
  return JSON.parse(reply.text) as T;
}
