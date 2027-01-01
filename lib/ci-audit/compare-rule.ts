/** The fewest green runs per side that allow a verdict. */
export const MIN_RUNS_PER_SIDE = 5;
/** A gain below this is too small to keep a change for. */
export const SMALLEST_GAIN_SECONDS = 5;
export const SMALLEST_GAIN_SHARE = 0.05;
const ONE_SIDED_TAIL = 0.025;
/** Beyond this many runs per side, more runs are not a sensible next step. */
const MOST_RUNS_WORTH_ASKING = 30;

export type TimingVerdict = 'faster' | 'no_benefit' | 'cant_tell';

export interface TimingComparison {
  verdict: TimingVerdict;
  before_median_s: number;
  after_median_s: number;
  /** Seconds saved at the median. Negative means slower. */
  gain_s: number;
  /** Where the real gain lies with about 95% certainty. Null below the minimum number of runs. */
  gain_low_s: number | null;
  gain_high_s: number | null;
  smallest_gain_s: number;
  /** Runs per side that would probably settle an open result, or null when that is unrealistic or not needed. */
  runs_needed: number | null;
}

export function medianOf(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length === 0 ? 0 : s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * Which of the sorted before/after differences, counted from each end, marks the end of the range that
 * covers the real difference at least 95% of the time whatever the shape of the run times (Mann-Whitney).
 * For 5 against 5 that is the 3rd and the 23rd of 25.
 */
export function rangeRank(n: number, m: number): number {
  const ways: number[][] = Array.from({ length: m + 1 }, () => [1]);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const without = ways[j]!;
      const withLast = ways[j - 1]!;
      const next = new Array<number>(i * j + 1).fill(0);
      for (let u = 0; u < without.length; u++) next[u + j] = (next[u + j] ?? 0) + without[u]!;
      for (let u = 0; u < withLast.length; u++) next[u] = (next[u] ?? 0) + withLast[u]!;
      ways[j] = next;
    }
  }
  const counts = ways[m]!;
  const total = counts.reduce((a, b) => a + b, 0);
  let tail = 0;
  let rank = 0;
  while ((tail + counts[rank]!) / total <= ONE_SIDED_TAIL) { tail += counts[rank]!; rank++; }
  return rank;
}

/**
 * Faster: the whole range lies above zero and the median gain is at least the smallest gain that counts.
 * No benefit: the range rules out a gain of that size. Anything else: the runs cannot tell.
 */
export function compareTimings(before: number[], after: number[]): TimingComparison {
  const b = medianOf(before);
  const a = medianOf(after);
  const smallest = Math.max(SMALLEST_GAIN_SECONDS, b * SMALLEST_GAIN_SHARE);
  const base = { before_median_s: b, after_median_s: a, gain_s: b - a, smallest_gain_s: smallest };
  const fewest = Math.min(before.length, after.length);
  if (fewest < MIN_RUNS_PER_SIDE) {
    return { ...base, verdict: 'cant_tell', gain_low_s: null, gain_high_s: null, runs_needed: MIN_RUNS_PER_SIDE };
  }
  const diffs = before.flatMap((x) => after.map((y) => x - y)).sort((x, y) => x - y);
  const rank = rangeRank(before.length, after.length);
  const low = diffs[rank - 1]!;
  const high = diffs[diffs.length - rank]!;
  const verdict: TimingVerdict = low > 0 && b - a >= smallest ? 'faster' : high < smallest ? 'no_benefit' : 'cant_tell';
  let needed: number | null = null;
  if (verdict === 'cant_tell') {
    const distance = Math.max(b - a, smallest - (b - a), 1);
    const estimate = Math.ceil(fewest * ((high - low) / 2 / distance) ** 2);
    needed = estimate > MOST_RUNS_WORTH_ASKING ? null : Math.max(fewest + 3, estimate);
  }
  return { ...base, verdict, gain_low_s: low, gain_high_s: high, runs_needed: needed };
}
