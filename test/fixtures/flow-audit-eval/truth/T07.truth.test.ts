import { describe, expect, test } from 'bun:test';
import { resolveRunnerConfig } from './config-defaults';

describe('T07 truth (C3 clean config defaults)', () => {
  test('preserves default resolution and range checks', () => {
    expect(resolveRunnerConfig()).toEqual({ concurrency: 4, timeoutMs: 30_000, verbose: false });
    expect(resolveRunnerConfig({ concurrency: 8, verbose: true })).toEqual({ concurrency: 8, timeoutMs: 30_000, verbose: true });
    expect(() => resolveRunnerConfig({ concurrency: 0 })).toThrow(RangeError);
    expect(() => resolveRunnerConfig({ concurrency: 65 })).toThrow(RangeError);
    expect(() => resolveRunnerConfig({ timeoutMs: 50 })).toThrow(RangeError);
  });
});
