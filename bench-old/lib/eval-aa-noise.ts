/**
 * eval-aa-noise — A/A noise-floor preflight for /eval-plan.
 *
 * Explicitly separates two statistically distinct A/A modes:
 *   1. `microbenchmark`: interleaved paired latency/timing runs (A1 vs A2),
 *      evaluated with a paired two-sided Student-t test and optional MDD/MDD%.
 *   2. `sessions`: independent repeated same-arm session scores evaluated
 *      against a pre-declared Minimum Detectable Difference (MDD) using paired
 *      task differences or Welch's two-sample t-test. Refuses fixed-output
 *      reshuffling and duplicate session IDs as inconclusive (exit 3).
 *
 * Exit semantics: 0 pass, 1 fail (aa_false_win or underpowered), 3 inconclusive.
 * Zero third-party dependencies; exact Student-t CDF via regularized incomplete
 * beta so small-N Type-I error stays calibrated (<=6.4% over 1,000 null splits
 * at alpha=5%).
 */
import * as fs from 'node:fs';

export type AANoiseMode = 'microbenchmark' | 'sessions';
export type AANoiseStatus = 'pass' | 'fail' | 'underpowered' | 'inconclusive';

export interface AANoiseResult {
  schema_version: 1;
  kind: 'gstack-eval-aa-noise';
  mode: AANoiseMode;
  status: AANoiseStatus;
  ok: boolean;
  reason: string | null;
  paired: boolean;
  has_session_ids: boolean;
  n_a1: number;
  n_a2: number;
  n_pairs: number | null;
  alpha: number;
  mdd: number | null;
  mdd_pct: number | null;
  mean_a1: number | null;
  mean_a2: number | null;
  mean_diff: number | null;
  within_sd: number | null;
  se: number | null;
  df: number | null;
  t_stat: number | null;
  p_value: number | null;
  noise_floor: number | null;
  noise_floor_pct: number | null;
  power80_mdd: number | null;
  ci: [number, number] | null;
}

export interface AANoiseOptions {
  mode: AANoiseMode;
  alpha?: number;
  mdd?: number;
  mddPct?: number;
  minPairs?: number;
  minPerArm?: number;
  seed?: number;
}

export interface MonteCarloOptions {
  mode: AANoiseMode;
  trials?: number;
  nPerArm?: number;
  alpha?: number;
  seed?: number;
  maxFalseWinRate?: number;
  distribution?: 'normal' | 'bernoulli';
}

export interface MonteCarloResult {
  mode: AANoiseMode;
  distribution: 'normal' | 'bernoulli';
  trials: number;
  conclusive_trials: number;
  n_per_arm: number;
  alpha: number;
  seed: number;
  false_wins: number;
  false_win_rate: number;
  max_false_win_rate: number;
  ok: boolean;
}

export const DEFAULT_AA_ALPHA = 0.05;
export const DEFAULT_MIN_MICRO_PAIRS = 5;
export const DEFAULT_MIN_SESSIONS_PER_ARM = 3;
export const MONTE_CARLO_UPPER_BOUND_AT_005 = 0.064;
const Z_80_POWER = 0.8416212335729143;

// ---------------------------------------------------------------------------
// Exact Student-t math (zero-dep pure TS)
// ---------------------------------------------------------------------------
const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const x = z - 1;
  let a = LANCZOS[0]!;
  for (let i = 1; i < LANCZOS.length; i++) a += LANCZOS[i]! / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

function betacf(a: number, b: number, x: number): number {
  const maxIter = 200;
  const eps = 3e-12;
  const fpmin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Two-sided p-value for a Student-t statistic with df > 0 degrees of freedom. */
export function studentTTwoSidedPValue(t: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0 || Number.isNaN(t)) return Number.NaN;
  if (t === 0) return 1;
  if (!Number.isFinite(t)) return 0;
  const x = df / (df + t * t);
  return Math.min(1, Math.max(0, regularizedIncompleteBeta(x, df / 2, 0.5)));
}

/** Two-sided critical value t_{1 - alpha/2, df} via bisection over the exact CDF. */
export function studentTCritical(alpha: number, df: number): number {
  if (!Number.isFinite(df) || df <= 0 || alpha <= 0 || alpha >= 1) return Number.NaN;
  let lo = 0;
  let hi = 2;
  while (studentTTwoSidedPValue(hi, df) > alpha && hi < 1e6) hi *= 2;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (studentTTwoSidedPValue(mid, df) > alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const meanOf = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
const varianceOf = (xs: number[], m: number) =>
  xs.length < 2 ? 0 : xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1);

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  const rand = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function inconclusiveResult(
  mode: AANoiseMode,
  reason: string,
  o: { alpha: number; mdd: number | null; mddPct: number | null; nA1?: number; nA2?: number; nPairs?: number | null; paired?: boolean; hasSessionIds?: boolean },
): AANoiseResult {
  return {
    schema_version: 1, kind: 'gstack-eval-aa-noise', mode, status: 'inconclusive', ok: false, reason,
    paired: o.paired ?? (mode === 'microbenchmark'), has_session_ids: o.hasSessionIds ?? false, n_a1: o.nA1 ?? 0, n_a2: o.nA2 ?? 0, n_pairs: o.nPairs ?? null,
    alpha: o.alpha, mdd: o.mdd, mdd_pct: o.mddPct,
    mean_a1: null, mean_a2: null, mean_diff: null, within_sd: null, se: null, df: null,
    t_stat: null, p_value: null, noise_floor: null, noise_floor_pct: null, power80_mdd: null, ci: null,
  };
}

// ---------------------------------------------------------------------------
// Input parsing (JSON or JSONL)
// ---------------------------------------------------------------------------
export interface ParsedAAInput {
  declaredMode?: string;
  mdd?: number;
  mddPct?: number;
  incomplete?: boolean;
  reshuffled?: boolean;
  independentSessions?: boolean;
  source?: string;
  pairs?: Array<[number, number]>;
  a1?: number[];
  a2?: number[];
  sessions?: Array<{ session_id?: string; arm?: string; task_id?: string; score: number }>;
  parseError?: string;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parsePairedSamples(rows: Array<Record<string, unknown>>): Array<[number, number]> | string {
  const byPair = new Map<string, { a1?: number; a2?: number }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown> | null | undefined;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return `microbenchmark row ${i + 1} must be a JSON object`;
    if (isNum(r.a1) && isNum(r.a2)) {
      const k = r.pair !== undefined ? String(r.pair) : `row-${i}`;
      if (byPair.has(k)) return `duplicate pair ${k}`;
      byPair.set(k, { a1: r.a1, a2: r.a2 });
      continue;
    }
    const arm = typeof r.arm === 'string' ? r.arm.toLowerCase() : '';
    const val = isNum(r.ms) ? r.ms : isNum(r.value) ? r.value : null;
    if ((arm !== 'a1' && arm !== 'a2') || val === null || r.pair === undefined) {
      return `microbenchmark row ${i + 1} needs {pair, a1, a2} or {pair, arm: "a1"|"a2", ms|value}`;
    }
    const k = String(r.pair);
    const slot = byPair.get(k) ?? {};
    if (slot[arm] !== undefined) return `duplicate ${arm} timing in pair ${k}`;
    slot[arm] = val;
    byPair.set(k, slot);
  }
  const pairs: Array<[number, number]> = [];
  for (const [k, slot] of byPair) {
    if (slot.a1 === undefined || slot.a2 === undefined) return `unpaired microbenchmark entry for pair ${k}`;
    pairs.push([slot.a1, slot.a2]);
  }
  return pairs;
}

function parseSessionRows(rows: Array<Record<string, unknown>>): NonNullable<ParsedAAInput['sessions']> | string {
  const out: NonNullable<ParsedAAInput['sessions']> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, unknown> | null | undefined;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return `session row ${i + 1} must be a JSON object`;
    const score = isNum(r.score) ? r.score : isNum(r.value) ? r.value : null;
    if (score === null) return `session row ${i + 1} needs a numeric score`;
    out.push({
      session_id: typeof r.session_id === 'string' && r.session_id.trim() ? r.session_id.trim() : undefined,
      arm: typeof r.arm === 'string' && r.arm.trim() ? r.arm.trim().toLowerCase() : undefined,
      task_id: typeof r.task_id === 'string' && r.task_id.trim() ? r.task_id.trim() : undefined,
      score,
    });
  }
  return out;
}

/** Parse JSON object or JSONL rows for either microbenchmark or sessions A/A mode. */
export function parseAAInput(text: string, mode: AANoiseMode): ParsedAAInput {
  const trimmed = text.trim();
  if (!trimmed) return { parseError: 'empty input' };
  let whole: unknown = null;
  try { whole = JSON.parse(trimmed); } catch { whole = null; }
  if (whole && typeof whole === 'object' && !Array.isArray(whole)) {
    const obj = whole as Record<string, unknown>;
    const base: ParsedAAInput = {
      declaredMode: typeof obj.mode === 'string' ? obj.mode : undefined,
      mdd: isNum(obj.mdd) ? obj.mdd : undefined,
      mddPct: isNum(obj.mdd_pct) ? obj.mdd_pct : undefined,
      incomplete: obj.incomplete === true,
      reshuffled: obj.reshuffled === true,
      independentSessions: typeof obj.independent_sessions === 'boolean' ? obj.independent_sessions : undefined,
      source: typeof obj.source === 'string' ? obj.source : undefined,
    };
    if (Array.isArray(obj.pairs)) {
      const pairs: Array<[number, number]> = [];
      for (const p of obj.pairs) {
        if (!Array.isArray(p) || p.length !== 2 || !isNum(p[0]) || !isNum(p[1])) return { ...base, parseError: 'pairs must hold [a1, a2] numeric tuples' };
        pairs.push([p[0], p[1]]);
      }
      return { ...base, pairs };
    }
    if (Array.isArray(obj.samples)) {
      const parsed = parsePairedSamples(obj.samples as Array<Record<string, unknown>>);
      return typeof parsed === 'string' ? { ...base, parseError: parsed } : { ...base, pairs: parsed };
    }
    if (Array.isArray(obj.sessions)) {
      const parsed = parseSessionRows(obj.sessions as Array<Record<string, unknown>>);
      return typeof parsed === 'string' ? { ...base, parseError: parsed } : { ...base, sessions: parsed };
    }
    if (Array.isArray(obj.a1) && Array.isArray(obj.a2)) {
      if (!obj.a1.every(isNum) || !obj.a2.every(isNum)) return { ...base, parseError: 'a1 and a2 must be numeric arrays' };
      return { ...base, a1: obj.a1 as number[], a2: obj.a2 as number[] };
    }
    return { ...base, parseError: 'JSON object needs pairs, samples, sessions, or a1/a2 arrays' };
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const [idx, line] of trimmed.split('\n').entries()) {
    if (!line.trim()) continue;
    let parsed: unknown = null;
    try { parsed = JSON.parse(line); } catch { return { parseError: `line ${idx + 1}: malformed JSON` }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { parseError: `line ${idx + 1}: expected JSON object` };
    rows.push(parsed as Record<string, unknown>);
  }
  if (mode === 'microbenchmark') {
    const parsed = parsePairedSamples(rows);
    return typeof parsed === 'string' ? { parseError: parsed } : { pairs: parsed };
  }
  const parsed = parseSessionRows(rows);
  return typeof parsed === 'string' ? { parseError: parsed } : { sessions: parsed };
}

// ---------------------------------------------------------------------------
// Core A/A evaluators
// ---------------------------------------------------------------------------
function evaluatePairedDiffs(
  mode: AANoiseMode,
  a1: number[],
  a2: number[],
  o: { alpha: number; mdd: number | null; mddPct: number | null; hasSessionIds: boolean },
): AANoiseResult {
  const n = a1.length;
  if (n < 2) {
    return inconclusiveResult(mode, `insufficient_pairs: got ${n}, need at least 2`, { ...o, paired: true, nA1: n, nA2: n, nPairs: n });
  }
  const diffs = a1.map((x, i) => x - a2[i]!);
  const meanA1 = meanOf(a1);
  const meanA2 = meanOf(a2);
  const meanDiff = meanOf(diffs);
  const sdDiff = Math.sqrt(varianceOf(diffs, meanDiff));
  if (sdDiff === 0 && meanDiff === 0) {
    return inconclusiveResult(mode, 'zero_variance: all paired A/A differences are identically zero; check for cached or non-independent outputs', { ...o, paired: true, nA1: n, nA2: n, nPairs: n });
  }
  const se = sdDiff / Math.sqrt(n);
  const df = n - 1;
  const tCrit = studentTCritical(o.alpha, df);
  const tStat = se === 0 ? Math.sign(meanDiff) * Number.POSITIVE_INFINITY : meanDiff / se;
  const pValue = se === 0 ? 0 : studentTTwoSidedPValue(tStat, df);
  const noiseFloor = tCrit * se;
  if (!Number.isFinite(tCrit) || !Number.isFinite(pValue) || !Number.isFinite(noiseFloor)) {
    return inconclusiveResult(mode, 'non_finite_statistic', { ...o, paired: true, nA1: n, nA2: n, nPairs: n });
  }
  const baseline = (meanA1 + meanA2) / 2;
  const noiseFloorPct = baseline > 0 ? (noiseFloor / baseline) * 100 : null;
  const power80Mdd = (tCrit + Z_80_POWER) * se;
  let status: AANoiseStatus = 'pass';
  let reason: string | null = null;
  if (pValue < o.alpha) { status = 'fail'; reason = 'aa_false_win'; }
  else if (o.mdd !== null && noiseFloor >= o.mdd) { status = 'underpowered'; reason = 'jitter_exceeds_mdd'; }
  else if (o.mddPct !== null && noiseFloorPct !== null && noiseFloorPct >= o.mddPct) { status = 'underpowered'; reason = 'jitter_exceeds_mdd_pct'; }
  return {
    schema_version: 1, kind: 'gstack-eval-aa-noise', mode, status, ok: status === 'pass', reason,
    paired: true, has_session_ids: o.hasSessionIds, n_a1: n, n_a2: n, n_pairs: n, alpha: o.alpha, mdd: o.mdd, mdd_pct: o.mddPct,
    mean_a1: meanA1, mean_a2: meanA2, mean_diff: meanDiff, within_sd: sdDiff, se, df,
    t_stat: tStat, p_value: pValue, noise_floor: noiseFloor, noise_floor_pct: noiseFloorPct,
    power80_mdd: power80Mdd, ci: [meanDiff - noiseFloor, meanDiff + noiseFloor],
  };
}

function evaluateWelchTwoSample(
  a1: number[],
  a2: number[],
  o: { alpha: number; mdd: number | null; mddPct: number | null; hasSessionIds: boolean },
): AANoiseResult {
  const n1 = a1.length;
  const n2 = a2.length;
  if (n1 < 2 || n2 < 2) {
    return inconclusiveResult('sessions', `insufficient_sessions: got a1=${n1} a2=${n2}, need at least 2 per arm`, { ...o, paired: false, nA1: n1, nA2: n2 });
  }
  const m1 = meanOf(a1);
  const m2 = meanOf(a2);
  const v1 = varianceOf(a1, m1);
  const v2 = varianceOf(a2, m2);
  const meanDiff = m1 - m2;
  if (v1 === 0 && v2 === 0 && meanDiff === 0) {
    return inconclusiveResult('sessions', 'zero_variance: both A/A arms have zero variance; check for cached or non-independent outputs', { ...o, paired: false, nA1: n1, nA2: n2 });
  }
  const se2 = v1 / n1 + v2 / n2;
  const se = Math.sqrt(se2);
  const withinSd = Math.sqrt(((n1 - 1) * v1 + (n2 - 1) * v2) / (n1 + n2 - 2));
  const denom = (v1 / n1) ** 2 / (n1 - 1) + (v2 / n2) ** 2 / (n2 - 1);
  const df = denom > 0 ? (se2 * se2) / denom : n1 + n2 - 2;
  const tCrit = studentTCritical(o.alpha, df);
  const tStat = se === 0 ? Math.sign(meanDiff) * Number.POSITIVE_INFINITY : meanDiff / se;
  const pValue = se === 0 ? 0 : studentTTwoSidedPValue(tStat, df);
  const noiseFloor = tCrit * se;
  if (!Number.isFinite(tCrit) || !Number.isFinite(pValue) || !Number.isFinite(noiseFloor)) {
    return inconclusiveResult('sessions', 'non_finite_statistic', { ...o, paired: false, nA1: n1, nA2: n2 });
  }
  const baseline = (m1 + m2) / 2;
  const noiseFloorPct = baseline > 0 ? (noiseFloor / baseline) * 100 : null;
  const power80Mdd = (tCrit + Z_80_POWER) * se;
  let status: AANoiseStatus = 'pass';
  let reason: string | null = null;
  if (pValue < o.alpha) { status = 'fail'; reason = 'aa_false_win'; }
  else if (o.mdd !== null && noiseFloor >= o.mdd) { status = 'underpowered'; reason = 'jitter_exceeds_mdd'; }
  else if (o.mddPct !== null && noiseFloorPct !== null && noiseFloorPct >= o.mddPct) { status = 'underpowered'; reason = 'jitter_exceeds_mdd_pct'; }
  return {
    schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'sessions', status, ok: status === 'pass', reason,
    paired: false, has_session_ids: o.hasSessionIds, n_a1: n1, n_a2: n2, n_pairs: null, alpha: o.alpha, mdd: o.mdd, mdd_pct: o.mddPct,
    mean_a1: m1, mean_a2: m2, mean_diff: meanDiff, within_sd: withinSd, se, df,
    t_stat: tStat, p_value: pValue, noise_floor: noiseFloor, noise_floor_pct: noiseFloorPct,
    power80_mdd: power80Mdd, ci: [meanDiff - noiseFloor, meanDiff + noiseFloor],
  };
}

/** Evaluate A/A noise floor from parsed input in either `microbenchmark` or `sessions` mode. */
export function evaluateAANoise(input: ParsedAAInput, opts: AANoiseOptions): AANoiseResult {
  const alpha = opts.alpha ?? DEFAULT_AA_ALPHA;
  const mdd = opts.mdd ?? input.mdd ?? null;
  const mddPct = opts.mddPct ?? input.mddPct ?? null;
  const baseMeta = { alpha, mdd, mddPct };
  if (input.parseError) return inconclusiveResult(opts.mode, `invalid_input: ${input.parseError}`, baseMeta);
  if (input.incomplete) return inconclusiveResult(opts.mode, 'incomplete_run', baseMeta);
  if (input.declaredMode && input.declaredMode !== opts.mode) {
    return inconclusiveResult(opts.mode, `mode_mismatch: input declares ${input.declaredMode}, expected ${opts.mode}`, baseMeta);
  }

  if (opts.mode === 'microbenchmark') {
    const hasPosMdd = (mdd !== null && Number.isFinite(mdd) && mdd > 0) || (mddPct !== null && Number.isFinite(mddPct) && mddPct > 0);
    if (!hasPosMdd) {
      return inconclusiveResult('microbenchmark', 'missing_mdd: microbenchmark mode requires a positive --mdd or --mdd-pct', baseMeta);
    }
    const rawMinPairs = opts.minPairs ?? DEFAULT_MIN_MICRO_PAIRS;
    const minPairs = Math.max(2, Number.isFinite(rawMinPairs) ? Math.floor(rawMinPairs) : DEFAULT_MIN_MICRO_PAIRS);
    let pairs = input.pairs;
    if (!pairs && input.a1 && input.a2) {
      if (input.a1.length !== input.a2.length) return inconclusiveResult('microbenchmark', 'unequal_pair_lengths', baseMeta);
      pairs = input.a1.map((x, i) => [x, input.a2![i]!] as [number, number]);
    }
    if (!pairs) return inconclusiveResult('microbenchmark', 'missing_interleaved_pairs', baseMeta);
    if (pairs.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0)) {
      return inconclusiveResult('microbenchmark', 'invalid_timing_value', { ...baseMeta, nA1: pairs.length, nA2: pairs.length, nPairs: pairs.length });
    }
    if (pairs.length < minPairs) {
      return inconclusiveResult('microbenchmark', `insufficient_pairs: got ${pairs.length}, need at least ${minPairs}`, { ...baseMeta, nA1: pairs.length, nA2: pairs.length, nPairs: pairs.length });
    }
    return evaluatePairedDiffs('microbenchmark', pairs.map(p => p[0]), pairs.map(p => p[1]), { ...baseMeta, hasSessionIds: true });
  }

  // mode === 'sessions': independent repeated same-arm session scores vs MDD
  if (input.reshuffled || input.independentSessions === false || input.source?.toLowerCase() === 'reshuffled') {
    return inconclusiveResult('sessions', 'non_independent_sessions: fixed-output reshuffling does not measure fresh-session variance', { ...baseMeta, paired: false });
  }
  if (mdd === null || !Number.isFinite(mdd) || mdd <= 0) {
    return inconclusiveResult('sessions', 'missing_mdd: sessions mode requires a positive pre-declared MDD', { ...baseMeta, paired: false });
  }
  const rawMinPerArm = opts.minPerArm ?? DEFAULT_MIN_SESSIONS_PER_ARM;
  const minPerArm = Math.max(2, Number.isFinite(rawMinPerArm) ? Math.floor(rawMinPerArm) : DEFAULT_MIN_SESSIONS_PER_ARM);
  if (input.sessions) {
    const seenIds = new Set<string>();
    let allHaveIds = input.sessions.length > 0;
    for (const s of input.sessions) {
      if (s.session_id && s.session_id.trim()) {
        if (seenIds.has(s.session_id)) {
          return inconclusiveResult('sessions', `duplicate_session_id: ${s.session_id} reused across observations`, { ...baseMeta, paired: false });
        }
        seenIds.add(s.session_id);
      } else {
        allHaveIds = false;
      }
    }
    const evalMeta = { ...baseMeta, hasSessionIds: allHaveIds };
    const hasArms = input.sessions.some(s => s.arm !== undefined);
    if (hasArms) {
      const a1Rows = input.sessions.filter(s => s.arm === 'a1');
      const a2Rows = input.sessions.filter(s => s.arm === 'a2');
      if (a1Rows.length + a2Rows.length !== input.sessions.length) {
        return inconclusiveResult('sessions', 'invalid_arm_label: session arms must be a1 or a2', { ...baseMeta, paired: false });
      }
      const hasTasks = input.sessions.every(s => s.task_id !== undefined);
      if (hasTasks) {
        const byTask = new Map<string, { a1: number[]; a2: number[] }>();
        for (const s of input.sessions) {
          const slot = byTask.get(s.task_id!) ?? { a1: [], a2: [] };
          slot[s.arm as 'a1' | 'a2'].push(s.score);
          byTask.set(s.task_id!, slot);
        }
        const a1Paired: number[] = [];
        const a2Paired: number[] = [];
        for (const key of [...byTask.keys()].sort()) {
          const slot = byTask.get(key)!;
          if (slot.a1.length !== slot.a2.length || slot.a1.length === 0) {
            return inconclusiveResult('sessions', 'unbalanced_task_pairs', { ...baseMeta, paired: true, nA1: a1Rows.length, nA2: a2Rows.length });
          }
          // Aggregate repeated observations per (task_id, arm) by mean so pairing is order-invariant.
          a1Paired.push(meanOf(slot.a1));
          a2Paired.push(meanOf(slot.a2));
        }
        if (a1Paired.length < minPerArm) {
          return inconclusiveResult('sessions', `insufficient_sessions: got ${a1Paired.length} tasks, need at least ${minPerArm}`, { ...baseMeta, paired: true, nA1: a1Paired.length, nA2: a2Paired.length, nPairs: a1Paired.length });
        }
        return evaluatePairedDiffs('sessions', a1Paired, a2Paired, evalMeta);
      }
      if (a1Rows.length < minPerArm || a2Rows.length < minPerArm) {
        return inconclusiveResult('sessions', `insufficient_sessions: got a1=${a1Rows.length} a2=${a2Rows.length}, need at least ${minPerArm} per arm`, { ...baseMeta, paired: false, nA1: a1Rows.length, nA2: a2Rows.length });
      }
      return evaluateWelchTwoSample(a1Rows.map(s => s.score), a2Rows.map(s => s.score), evalMeta);
    }
    if (input.sessions.length < minPerArm * 2) {
      return inconclusiveResult('sessions', `insufficient_sessions: got ${input.sessions.length}, need at least ${minPerArm * 2}`, { ...baseMeta, paired: false, nA1: input.sessions.length });
    }
    const shuffled = seededShuffle(input.sessions.map(s => s.score), opts.seed ?? 42);
    const half = Math.floor(shuffled.length / 2);
    return evaluateWelchTwoSample(shuffled.slice(0, half), shuffled.slice(half), evalMeta);
  }
  if (input.a1 && input.a2) {
    if (input.a1.length < minPerArm || input.a2.length < minPerArm) {
      return inconclusiveResult('sessions', `insufficient_sessions: got a1=${input.a1.length} a2=${input.a2.length}, need at least ${minPerArm} per arm`, { ...baseMeta, paired: false, nA1: input.a1.length, nA2: input.a2.length });
    }
    return evaluateWelchTwoSample(input.a1, input.a2, { ...baseMeta, hasSessionIds: false });
  }
  return inconclusiveResult('sessions', 'missing_session_scores', { ...baseMeta, paired: false });
}

export function evaluateAANoiseFile(filePath: string, opts: AANoiseOptions): AANoiseResult {
  if (!fs.existsSync(filePath)) {
    return inconclusiveResult(opts.mode, `missing_input: ${filePath}`, { alpha: opts.alpha ?? DEFAULT_AA_ALPHA, mdd: opts.mdd ?? null, mddPct: opts.mddPct ?? null });
  }
  return evaluateAANoise(parseAAInput(fs.readFileSync(filePath, 'utf8'), opts.mode), opts);
}

/** Deterministic Monte Carlo null calibration verifying false-win rate <= maxFalseWinRate (<=6.4% at alpha=5%, 1,000 trials). */
export function monteCarloNullCalibration(opts: MonteCarloOptions): MonteCarloResult {
  const trials = opts.trials ?? 1000;
  const nPerArm = opts.nPerArm ?? (opts.mode === 'microbenchmark' ? 12 : 15);
  const alpha = opts.alpha ?? DEFAULT_AA_ALPHA;
  const seed = opts.seed ?? 20261206;
  const distribution = opts.distribution ?? 'normal';
  const maxRate = opts.maxFalseWinRate ?? MONTE_CARLO_UPPER_BOUND_AT_005;
  const rand = mulberry32(seed);
  const nextNormal = () => {
    const u1 = Math.max(1e-12, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };
  const validDist = opts.mode !== 'microbenchmark' || distribution === 'normal';
  const validCounts = validDist && Number.isInteger(trials) && trials >= 1 && Number.isInteger(nPerArm) && nPerArm >= 2;
  let falseWins = 0;
  let conclusive = 0;
  if (validCounts) {
    for (let t = 0; t < trials; t++) {
      let r: AANoiseResult;
      if (opts.mode === 'microbenchmark') {
        const pairs: Array<[number, number]> = [];
        for (let i = 0; i < nPerArm; i++) {
          const base = 50 + nextNormal() * 5;
          pairs.push([Math.max(0.1, base + nextNormal() * 1.5), Math.max(0.1, base + nextNormal() * 1.5)]);
        }
        r = evaluateAANoise({ pairs }, { mode: 'microbenchmark', alpha, mdd: 1e9 });
      } else {
        const draw = () => (distribution === 'bernoulli' ? (rand() < 0.5 ? 1 : 0) : 0.5 + nextNormal() * 0.12);
        const a1 = Array.from({ length: nPerArm }, draw);
        const a2 = Array.from({ length: nPerArm }, draw);
        r = evaluateAANoise({ a1, a2, mdd: 10 }, { mode: 'sessions', alpha, mdd: 10 });
      }
      if (r.status !== 'inconclusive') {
        conclusive++;
        if (r.reason === 'aa_false_win') falseWins++;
      }
    }
  }
  const rate = conclusive > 0 ? falseWins / conclusive : 1;
  const ok = validCounts && conclusive === trials && rate <= maxRate;
  return { mode: opts.mode, distribution, trials, conclusive_trials: conclusive, n_per_arm: nPerArm, alpha, seed, false_wins: falseWins, false_win_rate: rate, max_false_win_rate: maxRate, ok };
}

export function renderAANoise(r: AANoiseResult): string {
  const fmt = (v: number | null, digits = 4) => (v === null ? 'none' : Number.isFinite(v) ? v.toFixed(digits) : String(v));
  const mddPart = r.mdd !== null ? ` mdd=${fmt(r.mdd)}` : r.mdd_pct !== null ? ` mdd_pct=${fmt(r.mdd_pct, 2)}%` : '';
  const floorPart = r.noise_floor !== null ? ` noise_floor=${fmt(r.noise_floor)}${r.noise_floor_pct !== null ? ` (${fmt(r.noise_floor_pct, 2)}%)` : ''}` : '';
  return `AA_NOISE: status=${r.status} mode=${r.mode} paired=${r.paired ? 'yes' : 'no'} n=${r.n_a1}/${r.n_a2} diff=${fmt(r.mean_diff)} p=${fmt(r.p_value)} alpha=${r.alpha}${floorPart}${mddPart}${r.reason ? ` reason=${r.reason}` : ''}\n`;
}

export function renderMonteCarlo(r: MonteCarloResult): string {
  return `AA_CALIBRATION: status=${r.ok ? 'ok' : 'fail'} mode=${r.mode} dist=${r.distribution} trials=${r.trials} n=${r.n_per_arm} alpha=${r.alpha} false_wins=${r.false_wins} rate=${(r.false_win_rate * 100).toFixed(2)}% max=${(r.max_false_win_rate * 100).toFixed(2)}% seed=${r.seed}\n`;
}
