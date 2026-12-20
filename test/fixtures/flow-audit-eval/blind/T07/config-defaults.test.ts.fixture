import { describe, expect, test } from 'bun:test';
import { resolveRunnerConfig } from './config-defaults';

describe('resolveRunnerConfig', () => {
  test('applies defaults and overrides cleanly', () => {
    expect(resolveRunnerConfig()).toEqual({ concurrency: 4, timeoutMs: 30_000, verbose: false });
    expect(resolveRunnerConfig({ concurrency: 8, verbose: true })).toEqual({ concurrency: 8, timeoutMs: 30_000, verbose: true });
  });
  test('validates bounds', () => {
    expect(() => resolveRunnerConfig({ concurrency: 0 })).toThrow(RangeError);
    expect(() => resolveRunnerConfig({ timeoutMs: 50 })).toThrow(RangeError);
  });
});
