export interface RunnerConfig {
  concurrency: number;
  timeoutMs: number;
  verbose: boolean;
}

export type PartialRunnerConfig = Partial<RunnerConfig>;

const DEFAULTS: Readonly<RunnerConfig> = {
  concurrency: 4,
  timeoutMs: 30_000,
  verbose: false,
};

export function resolveRunnerConfig(input: PartialRunnerConfig = {}): RunnerConfig {
  const concurrency = input.concurrency ?? DEFAULTS.concurrency;
  const timeoutMs = input.timeoutMs ?? DEFAULTS.timeoutMs;
  const verbose = input.verbose ?? DEFAULTS.verbose;

  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new RangeError('concurrency must be an integer between 1 and 64');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 600_000) {
    throw new RangeError('timeoutMs must be an integer between 100 and 600000');
  }
  return { concurrency, timeoutMs, verbose };
}
