import { describe, expect, test } from 'bun:test';
import {
  EXCLUDED_BILLING_CATEGORIES,
  PRICING,
  estimateCostUsd,
  openaiResponsesUsageCostUsd,
} from '../lib/pricing';
import { codexUsageCostUsd } from './helpers/codex-session-runner';
import { GptAdapter, resultFromCodexStream } from './helpers/providers/gpt';
import { GatewayAdapter } from './helpers/providers/gateway';
import { SpendTracker } from '../crew/lib/crew-local-spend';

describe('gpt-6.3-astra OpenAI Responses cache_write_tokens pricing ($10/MTok)', () => {
  test('PRICING tracks single-tier <=272k standard rates with $10/MTok cache_write_per_mtok for gpt-6.3-astra', () => {
    expect(PRICING['gpt-6.3-astra']).toEqual({
      input_per_mtok: 8.00,
      output_per_mtok: 40.00,
      cached_input_per_mtok: 0.40,
      cache_write_per_mtok: 10.00,
      as_of: '2026-12',
    });
    expect(EXCLUDED_BILLING_CATEGORIES).toContain('service-tier multipliers (priority, flex, batch) and long-context surcharges');
    expect(PRICING['gpt-6.2-astra']!.cache_write_per_mtok).toBeUndefined();
    expect(PRICING['gpt-6.2-sol']!.cache_write_per_mtok).toBeUndefined();
    expect(PRICING['gpt-6.1-sol']!.cache_write_per_mtok).toBeUndefined();
    expect(PRICING['gemini-4-carbon']).toMatchObject({ input_per_mtok: 4.00, output_per_mtok: 20.00, cached_input_per_mtok: 0.20, eval_arm: false });
    expect(PRICING['claude-opus-5-5']).toMatchObject({ input_per_mtok: 4.00, output_per_mtok: 20.00, cached_input_per_mtok: 0.20 });
  });

  test('openaiResponsesUsageCostUsd prices nested Responses input_tokens_details and flat Codex fields identically at $10/MTok', () => {
    const responsesCost = openaiResponsesUsageCostUsd({
      input_tokens: 1_019_919,
      input_tokens_details: { cached_tokens: 971_729, cache_write_tokens: 48_108 },
      output_tokens: 5_663,
    }, 'gpt-6.3-astra');
    const codexCost = openaiResponsesUsageCostUsd({
      input_tokens: 1_019_919,
      cached_input_tokens: 971_729,
      cache_write_input_tokens: 48_108,
      output_tokens: 5_663,
    }, 'openai/gpt-6.3-astra');
    const expected = +(82 * 8 / 1e6 + 971_729 * 0.40 / 1e6 + 48_108 * 10 / 1e6 + 5_663 * 40 / 1e6).toFixed(6);
    expect(expected).toBe(1.096948);
    expect(responsesCost).toBe(1.096948);
    expect(codexCost).toBe(1.096948);
    expect(openaiResponsesUsageCostUsd({ input_tokens: 1_000_000, input_tokens_details: { cache_write_tokens: 1_000_000 } }, 'gpt-6.3-astra')).toBe(10);
    expect(openaiResponsesUsageCostUsd({ input_tokens: 1_000_000, input_tokens_details: { cache_write_tokens: 1_000_000 } }, 'gpt-6.2-astra')).toBe(8);
  });

  test('openaiResponsesUsageCostUsd handles omitted input_tokens, clamping, non-finite inputs, and unpriced models', () => {
    expect(openaiResponsesUsageCostUsd({ cache_write_tokens: 1_000_000 }, 'gpt-6.3-astra')).toBe(10);
    expect(openaiResponsesUsageCostUsd({ input_tokens_details: { cached_tokens: 500_000, cache_write_tokens: 1_000_000 } }, 'gpt-6.3-astra')).toBe(10.2);
    expect(openaiResponsesUsageCostUsd({ input_tokens: 100_000, cached_input_tokens: 80_000, cache_write_input_tokens: 50_000 }, 'gpt-6.3-astra'))
      .toBe(+(80_000 * 0.40 / 1e6 + 20_000 * 10 / 1e6).toFixed(6));
    expect(openaiResponsesUsageCostUsd({ input_tokens: Number.NaN, output_tokens: -5 }, 'gpt-6.3-astra')).toBe(0);
    expect(openaiResponsesUsageCostUsd({ input_tokens: 1000, output_tokens: 100 }, 'gpt-0-unpriced')).toBeUndefined();
  });

  test('estimateCostUsd supports explicit cache_write without double-counting GatewayAdapter camelCase cacheWrite', () => {
    expect(estimateCostUsd({ input: 82, cached: 971_729, cache_write: 48_108, output: 5_663 }, 'gpt-6.3-astra')).toBe(1.096948);
    expect(estimateCostUsd({ input: 0, cached: 0, cache_write: 1_000_000, output: 0 }, 'gpt-6.2-sol')).toBe(2);
    const gw = new GatewayAdapter('particle');
    expect(gw.estimateCost({ input: 1_000_000, output: 1_000_000, cached: 1_000_000, cacheWrite: 1_000_000 }, 'particle-ai/particle-1'))
      .toBe(1.53);
  });

  test('codexUsageCostUsd, GptAdapter, and crew SpendTracker price gpt-6.3-astra cache writes at $10/MTok', () => {
    expect(codexUsageCostUsd({
      input: 1_019_919, cached_input: 971_729, cache_write_input: 48_108, output: 5_663, reasoning_output: 1000,
    }, 'gpt-6.3-astra')).toBe(1.096948);
    expect(codexUsageCostUsd({
      input: 25_009, cached_input: 12_437, cache_write_input: 12_566, output: 86, reasoning_output: 0,
    }, 'gpt-6.1-sol')).toBe(0.027248);

    const turnLine = JSON.stringify({
      type: 'turn.completed',
      model: 'gpt-6.3-astra',
      usage: { input_tokens: 1_019_919, cached_input_tokens: 971_729, cache_write_input_tokens: 48_108, output_tokens: 5_663 },
    });
    const parsed = resultFromCodexStream(turnLine, { model: 'gpt-6.3-astra' });
    expect(parsed.tokens).toEqual({ input: 82, cached: 971_729, cacheWrite: 48_108, output: 5_663 });
    expect(new GptAdapter().estimateCost(parsed.tokens, 'gpt-6.3-astra')).toBe(1.096948);

    // Omitted input_tokens agrees with openaiResponsesUsageCostUsd instead of zeroing cached/cacheWrite.
    const omittedInputLine = JSON.stringify({
      type: 'turn.completed',
      model: 'gpt-6.3-astra',
      usage: { input_tokens_details: { cached_tokens: 500_000, cache_write_tokens: 1_000_000 }, output_tokens: 0 },
    });
    const omittedParsed = resultFromCodexStream(omittedInputLine, { model: 'gpt-6.3-astra' });
    expect(omittedParsed.tokens).toEqual({ input: 0, cached: 500_000, cacheWrite: 1_000_000, output: 0 });
    expect(new GptAdapter().estimateCost(omittedParsed.tokens, 'gpt-6.3-astra')).toBe(10.2);

    const tracker = new SpendTracker('codex', 'gpt-6.3-astra');
    tracker.ingestLine(turnLine);
    expect(tracker.totalUsd()).toBe(1.096948);

    const trackerNested = new SpendTracker('codex', 'gpt-6.3-astra');
    trackerNested.ingestLine(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 1_000_000 }, output_tokens: 0 },
    }));
    expect(trackerNested.totalUsd()).toBe(10);
  });
});
