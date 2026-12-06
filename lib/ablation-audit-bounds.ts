/**
 * Deterministic ablation bounds checker: Intention-to-Treat (ITT) reported
 * strictly before Per-Protocol (PP) dropout rates, baseline ceiling and floor
 * cut refusals, and noise-band / minimum-detectable-delta inconclusive guards.
 *
 * Pure Node/Bun builtins only (zero third-party dependencies).
 */

const FLOAT_EPS = 1e-12;
export const DEFAULT_CEILING = 0.75;
export const DEFAULT_FLOOR = 0.10;
export const DEFAULT_MDD = 0.15;
export const DEFAULT_CONFIDENCE = 0.95;

export type TrialStatus = 'completed' | 'dropout' | 'timeout' | 'error' | 'contaminated' | 'non_adherent';

export type BoundsVerdict =
  | 'ABLATION_BOUNDS_OK'
  | 'ABLATION_PILOT_HEADROOM_OK'
  | 'ABLATION_CEILING_SATURATED'
  | 'ABLATION_FLOOR_COLLAPSED'
  | 'ABLATION_INCONCLUSIVE';

export class BoundsInputError extends Error {
  readonly code = 'BOUNDS_INPUT_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'BoundsInputError';
  }
}

export interface AblationTrialRecord {
  arm: string;
  task_id?: string;
  replicate?: number;
  passed?: boolean;
  score?: number;
  max_score?: number;
  status?: TrialStatus;
  dropout_reason?: string;
  output_bytes?: number;
}

export interface AggregatedArmInput {
  assigned: number;
  completed?: number;
  passed: number;
  contaminated?: number;
  mean_output_bytes?: number;
}

export interface CheckBoundsInput {
  baseline_arm?: string;
  candidate_arm?: string;
  trials?: AblationTrialRecord[];
  arms?: Record<string, AggregatedArmInput>;
}

export interface CheckBoundsOptions {
  baselineArm?: string;
  candidateArm?: string;
  ceiling?: number;
  floor?: number;
  mdd?: number;
  confidence?: number;
  pilot?: boolean;
}

export interface ConfidenceInterval {
  low: number;
  high: number;
  level: number;
}

export interface ArmIttMetrics {
  arm: string;
  assigned: number;
  passed: number;
  rate: number;
  ci: ConfidenceInterval;
  mean_output_bytes: number | null;
}

export interface ArmPerProtocolMetrics {
  arm: string;
  adherent: number;
  completed: number;
  dropouts: number;
  contaminated: number;
  excluded_total: number;
  dropout_rate: number;
  excluded_rate: number;
  passed: number;
  rate: number | null;
  ci: ConfidenceInterval | null;
}

export interface ComparisonSummary {
  baseline_arm: string;
  candidate_arm: string;
  itt_delta: number;
  itt_delta_ci: ConfidenceInterval;
  pp_delta: number | null;
  mdd: number;
  clears_mdd: boolean;
  ci_excludes_zero: boolean;
  direction: 'candidate_better' | 'baseline_better' | 'tie';
}

export interface CheckBoundsReport {
  verdict: BoundsVerdict;
  headroom_ok: boolean;
  decisive: boolean;
  cut_authorized: boolean;
  refusal_reason: string | null;
  reporting_order: ['itt', 'per_protocol'];
  thresholds: {
    ceiling: number;
    floor: number;
    mdd: number;
    confidence: number;
  };
  baseline_arm: string;
  candidate_arm: string | null;
  itt: {
    total_assigned: number;
    arms: Record<string, ArmIttMetrics>;
  };
  per_protocol: {
    total_adherent: number;
    total_dropouts: number;
    total_contaminated: number;
    overall_dropout_rate: number;
    arms: Record<string, ArmPerProtocolMetrics>;
  };
  comparison: ComparisonSummary | null;
  warnings: string[];
}

interface NormalizedArmCounts {
  arm: string;
  assigned: number;
  completed: number;
  dropouts: number;
  contaminated: number;
  adherent: number;
  ittScoreSum: number;
  ppScoreSum: number;
  binaryOnly: boolean;
  ittScores: number[];
  ppScores: number[];
  outputBytesList: number[];
}

const DEFAULT_BASELINE_NAMES = ['baseline', 'control', 'minimal', 'none', 'c', 'condition-c', 'arm-c'];

function round4(n: number): number {
  return Number(n.toFixed(4));
}

const VALID_TRIAL_STATUSES = new Set<TrialStatus>(['completed', 'dropout', 'timeout', 'error', 'contaminated', 'non_adherent']);

function zForConfidence(confidence: number): number {
  if (Math.abs(confidence - 0.90) < 0.0005) return 1.6448536269514722;
  if (Math.abs(confidence - 0.95) < 0.0005) return 1.959963984540054;
  if (Math.abs(confidence - 0.99) < 0.0005) return 2.5758293035489004;
  throw new BoundsInputError(`Unsupported confidence level "${confidence}". Supported values: 0.90, 0.95, 0.99.`);
}

function wilsonIntervalRaw(successes: number, n: number, confidence: number = DEFAULT_CONFIDENCE): ConfidenceInterval {
  if (n <= 0) return { low: 0, high: 1, level: confidence };
  const p = Math.min(1, Math.max(0, successes / n));
  const z = zForConfidence(confidence);
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return {
    low: Math.max(0, center - half),
    high: Math.min(1, center + half),
    level: confidence,
  };
}

export function wilsonInterval(successes: number, n: number, confidence: number = DEFAULT_CONFIDENCE): ConfidenceInterval {
  const raw = wilsonIntervalRaw(successes, n, confidence);
  return { low: round4(raw.low), high: round4(raw.high), level: raw.level };
}

function boundedScoreIntervalRaw(values: number[], confidence: number): ConfidenceInterval {
  const n = values.length;
  if (n === 0) return { low: 0, high: 1, level: confidence };
  const sum = values.reduce((a, b) => a + b, 0);
  const mean = sum / n;
  // Use the conservative wider envelope of the bounded [0,1] Wilson interval and the sample SE interval
  // so repeated constant fractional scores at small N never produce a zero-width CI.
  const wilson = wilsonIntervalRaw(sum, n, confidence);
  if (n === 1) return wilson;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  const z = zForConfidence(confidence);
  return {
    low: Math.max(0, Math.min(wilson.low, mean - z * se)),
    high: Math.min(1, Math.max(wilson.high, mean + z * se)),
    level: confidence,
  };
}

function newcombeWilsonDeltaIntervalRaw(
  candRate: number,
  candCi: ConfidenceInterval,
  baseRate: number,
  baseCi: ConfidenceInterval,
  confidence: number = DEFAULT_CONFIDENCE,
): ConfidenceInterval {
  const delta = candRate - baseRate;
  const lowErr = Math.sqrt((candRate - candCi.low) ** 2 + (baseCi.high - baseRate) ** 2);
  const highErr = Math.sqrt((candCi.high - candRate) ** 2 + (baseRate - baseCi.low) ** 2);
  return {
    low: Math.max(-1, delta - lowErr),
    high: Math.min(1, delta + highErr),
    level: confidence,
  };
}

export function newcombeWilsonDeltaInterval(
  candRate: number,
  candCi: ConfidenceInterval,
  baseRate: number,
  baseCi: ConfidenceInterval,
  confidence: number = DEFAULT_CONFIDENCE,
): ConfidenceInterval {
  const raw = newcombeWilsonDeltaIntervalRaw(candRate, candCi, baseRate, baseCi, confidence);
  return { low: round4(raw.low), high: round4(raw.high), level: raw.level };
}

function normalizeTrialScore(trial: AblationTrialRecord, index: number): { value: number; isBinary: boolean } {
  if (typeof trial.passed === 'boolean') {
    return { value: trial.passed ? 1 : 0, isBinary: true };
  }
  if (typeof trial.score === 'number' && Number.isFinite(trial.score)) {
    const maxScore = typeof trial.max_score === 'number' && trial.max_score > 0 ? trial.max_score : 1;
    const norm = trial.score / maxScore;
    if (norm < 0 || norm > 1.0001) {
      throw new BoundsInputError(`Trial #${index + 1} score ${trial.score} is out of range [0, ${maxScore}].`);
    }
    const clamped = Math.min(1, Math.max(0, norm));
    return { value: clamped, isBinary: clamped === 0 || clamped === 1 };
  }
  throw new BoundsInputError(`Trial #${index + 1} must include boolean "passed" or numeric "score".`);
}

function normalizeArmCounts(input: CheckBoundsInput): Map<string, NormalizedArmCounts> {
  const map = new Map<string, NormalizedArmCounts>();

  if (Array.isArray(input.trials) && input.trials.length > 0) {
    input.trials.forEach((trial, idx) => {
      if (!trial || typeof trial.arm !== 'string' || !trial.arm.trim()) {
        throw new BoundsInputError(`Trial #${idx + 1} is missing a non-empty "arm" name.`);
      }
      const arm = trial.arm.trim();
      const entry = map.get(arm) ?? {
        arm,
        assigned: 0,
        completed: 0,
        dropouts: 0,
        contaminated: 0,
        adherent: 0,
        ittScoreSum: 0,
        ppScoreSum: 0,
        binaryOnly: true,
        ittScores: [],
        ppScores: [],
        outputBytesList: [],
      };
      const status: TrialStatus = trial.status ?? 'completed';
      if (!VALID_TRIAL_STATUSES.has(status)) {
        throw new BoundsInputError(`Trial #${idx + 1} has invalid status "${String(status)}".`);
      }
      entry.assigned += 1;
      if (typeof trial.output_bytes === 'number' && Number.isFinite(trial.output_bytes) && trial.output_bytes >= 0) {
        entry.outputBytesList.push(trial.output_bytes);
      }

      if (status === 'completed') {
        const { value, isBinary } = normalizeTrialScore(trial, idx);
        entry.completed += 1;
        entry.adherent += 1;
        entry.ittScoreSum += value;
        entry.ppScoreSum += value;
        entry.ittScores.push(value);
        entry.ppScores.push(value);
        if (!isBinary) entry.binaryOnly = false;
      } else if (status === 'contaminated' || status === 'non_adherent') {
        entry.completed += 1;
        entry.contaminated += 1;
        entry.ittScores.push(0);
      } else {
        entry.dropouts += 1;
        entry.ittScores.push(0);
      }
      map.set(arm, entry);
    });
    return map;
  }

  if (input.arms && typeof input.arms === 'object' && Object.keys(input.arms).length > 0) {
    for (const [arm, stats] of Object.entries(input.arms)) {
      if (!stats || typeof stats !== 'object' || Array.isArray(stats)) {
        throw new BoundsInputError(`Arm "${arm}" must be an object of aggregate counts.`);
      }
      if (typeof stats.assigned !== 'number' || !Number.isInteger(stats.assigned) || stats.assigned <= 0) {
        throw new BoundsInputError(`Arm "${arm}" must have a positive integer "assigned" count.`);
      }
      if (stats.completed !== undefined && (typeof stats.completed !== 'number' || !Number.isInteger(stats.completed))) {
        throw new BoundsInputError(`Arm "${arm}" field "completed" must be an integer.`);
      }
      if (stats.contaminated !== undefined && (typeof stats.contaminated !== 'number' || !Number.isInteger(stats.contaminated))) {
        throw new BoundsInputError(`Arm "${arm}" field "contaminated" must be an integer.`);
      }
      if (typeof stats.passed !== 'number' || !Number.isFinite(stats.passed)) {
        throw new BoundsInputError(`Arm "${arm}" field "passed" must be a finite number.`);
      }
      if (
        stats.mean_output_bytes !== undefined
        && stats.mean_output_bytes !== null
        && (typeof stats.mean_output_bytes !== 'number' || !Number.isFinite(stats.mean_output_bytes) || stats.mean_output_bytes < 0)
      ) {
        throw new BoundsInputError(`Arm "${arm}" field "mean_output_bytes" must be a non-negative finite number.`);
      }
      const completed = stats.completed ?? stats.assigned;
      const contaminated = stats.contaminated ?? 0;
      if (completed < 0 || completed > stats.assigned) {
        throw new BoundsInputError(`Arm "${arm}" completed (${completed}) must be within [0, assigned=${stats.assigned}].`);
      }
      if (contaminated < 0 || contaminated > completed) {
        throw new BoundsInputError(`Arm "${arm}" contaminated (${contaminated}) must be within [0, completed=${completed}].`);
      }
      const adherent = completed - contaminated;
      if (stats.passed < 0 || stats.passed > adherent) {
        throw new BoundsInputError(`Arm "${arm}" passed (${stats.passed}) must be within [0, adherent=${adherent}].`);
      }
      map.set(arm, {
        arm,
        assigned: stats.assigned,
        completed,
        dropouts: stats.assigned - completed,
        contaminated,
        adherent,
        ittScoreSum: stats.passed,
        ppScoreSum: stats.passed,
        binaryOnly: Number.isInteger(stats.passed),
        ittScores: [],
        ppScores: [],
        outputBytesList: typeof stats.mean_output_bytes === 'number' ? [stats.mean_output_bytes] : [],
      });
    }
    return map;
  }

  throw new BoundsInputError('Input must provide a non-empty "trials" array or "arms" object.');
}

function selectBaselineAndCandidate(
  armNames: string[],
  input: CheckBoundsInput,
  opts: CheckBoundsOptions,
): { baseline: string; candidate: string | null } {
  let baseline = opts.baselineArm ?? input.baseline_arm;
  if (!baseline) {
    if (armNames.length === 1) {
      baseline = armNames[0];
    } else {
      const matched = armNames.filter((n) => DEFAULT_BASELINE_NAMES.includes(n.toLowerCase()));
      if (matched.length === 1) {
        baseline = matched[0];
      } else {
        throw new BoundsInputError(
          `Ambiguous baseline arm among [${armNames.join(', ')}]. Pass --baseline <arm> or set "baseline_arm" in input.`,
        );
      }
    }
  }
  if (!armNames.includes(baseline)) {
    throw new BoundsInputError(`Baseline arm "${baseline}" not found in arms [${armNames.join(', ')}].`);
  }

  const explicitCandidate = opts.candidateArm ?? input.candidate_arm ?? null;
  if (opts.pilot) {
    if (explicitCandidate && !armNames.includes(explicitCandidate)) {
      throw new BoundsInputError(`Candidate arm "${explicitCandidate}" not found in arms [${armNames.join(', ')}].`);
    }
    return { baseline, candidate: null };
  }
  if (armNames.length === 1) {
    if (explicitCandidate) {
      throw new BoundsInputError(
        `Requested candidate arm "${explicitCandidate}" is missing from results (only baseline "${baseline}" present).`,
      );
    }
    return { baseline, candidate: null };
  }

  let candidate = explicitCandidate;
  const others = armNames.filter((n) => n !== baseline);
  if (!candidate) {
    if (others.length === 1) {
      candidate = others[0];
    } else {
      throw new BoundsInputError(
        `Multiple non-baseline arms [${others.join(', ')}]. Pass --candidate <arm> or set "candidate_arm" in input.`,
      );
    }
  }
  if (!armNames.includes(candidate)) {
    throw new BoundsInputError(`Candidate arm "${candidate}" not found in arms [${armNames.join(', ')}].`);
  }
  if (candidate === baseline) {
    throw new BoundsInputError('Candidate arm must differ from baseline arm.');
  }
  return { baseline, candidate };
}

interface RawArmStats {
  ittRate: number;
  ittCi: ConfidenceInterval;
  ppRate: number | null;
  dropoutRate: number;
}

function buildArmMetrics(
  counts: Map<string, NormalizedArmCounts>,
  confidence: number,
): {
  ittArms: Record<string, ArmIttMetrics>;
  ppArms: Record<string, ArmPerProtocolMetrics>;
  rawByArm: Record<string, RawArmStats>;
} {
  const ittArms: Record<string, ArmIttMetrics> = {};
  const ppArms: Record<string, ArmPerProtocolMetrics> = {};
  const rawByArm: Record<string, RawArmStats> = {};

  for (const [arm, c] of counts.entries()) {
    const ittRate = c.ittScoreSum / c.assigned;
    const ittCiRaw = c.binaryOnly || c.ittScores.length === 0
      ? wilsonIntervalRaw(c.ittScoreSum, c.assigned, confidence)
      : boundedScoreIntervalRaw(c.ittScores, confidence);
    const meanBytes = c.outputBytesList.length > 0
      ? Math.round(c.outputBytesList.reduce((a, b) => a + b, 0) / c.outputBytesList.length)
      : null;

    ittArms[arm] = {
      arm,
      assigned: c.assigned,
      passed: round4(c.ittScoreSum),
      rate: round4(ittRate),
      ci: { low: round4(ittCiRaw.low), high: round4(ittCiRaw.high), level: ittCiRaw.level },
      mean_output_bytes: meanBytes,
    };

    const excluded = c.dropouts + c.contaminated;
    const ppRate = c.adherent > 0 ? c.ppScoreSum / c.adherent : null;
    const ppCiRaw = c.adherent > 0
      ? (c.binaryOnly || c.ppScores.length === 0
        ? wilsonIntervalRaw(c.ppScoreSum, c.adherent, confidence)
        : boundedScoreIntervalRaw(c.ppScores, confidence))
      : null;

    ppArms[arm] = {
      arm,
      adherent: c.adherent,
      completed: c.completed,
      dropouts: c.dropouts,
      contaminated: c.contaminated,
      excluded_total: excluded,
      dropout_rate: round4(c.dropouts / c.assigned),
      excluded_rate: round4(excluded / c.assigned),
      passed: round4(c.ppScoreSum),
      rate: ppRate !== null ? round4(ppRate) : null,
      ci: ppCiRaw ? { low: round4(ppCiRaw.low), high: round4(ppCiRaw.high), level: ppCiRaw.level } : null,
    };
    rawByArm[arm] = { ittRate, ittCi: ittCiRaw, ppRate, dropoutRate: c.dropouts / c.assigned };
  }
  return { ittArms, ppArms, rawByArm };
}

export function checkBounds(input: CheckBoundsInput, opts: CheckBoundsOptions = {}): CheckBoundsReport {
  const ceiling = opts.ceiling ?? DEFAULT_CEILING;
  const floor = opts.floor ?? DEFAULT_FLOOR;
  const mdd = opts.mdd ?? DEFAULT_MDD;
  const confidence = opts.confidence ?? DEFAULT_CONFIDENCE;

  if (ceiling <= 0 || ceiling > 1 || floor < 0 || floor >= 1 || floor >= ceiling) {
    throw new BoundsInputError(`Invalid bounds: require 0 <= floor (${floor}) < ceiling (${ceiling}) <= 1.`);
  }
  if (mdd < 0 || mdd > 1) {
    throw new BoundsInputError(`Invalid MDD (${mdd}): must be within [0, 1].`);
  }

  const counts = normalizeArmCounts(input);
  const armNames = [...counts.keys()];
  const { baseline, candidate } = selectBaselineAndCandidate(armNames, input, opts);
  const { ittArms, ppArms, rawByArm } = buildArmMetrics(counts, confidence);

  const totalAssigned = [...counts.values()].reduce((s, c) => s + c.assigned, 0);
  const totalAdherent = [...counts.values()].reduce((s, c) => s + c.adherent, 0);
  const totalDropouts = [...counts.values()].reduce((s, c) => s + c.dropouts, 0);
  const totalContaminated = [...counts.values()].reduce((s, c) => s + c.contaminated, 0);

  const warnings: string[] = [];
  const baseItt = ittArms[baseline];
  const basePp = ppArms[baseline];
  const baseRaw = rawByArm[baseline];

  if (baseRaw.dropoutRate > 0) {
    warnings.push(`Baseline arm "${baseline}" had ${basePp.dropouts}/${baseItt.assigned} dropout(s) (${(baseRaw.dropoutRate * 100).toFixed(1)}%); ITT counts dropouts as non-pass.`);
  }
  if (baseRaw.ppRate !== null && baseRaw.ppRate + FLOAT_EPS >= ceiling && baseRaw.ittRate + FLOAT_EPS < ceiling) {
    warnings.push(`Per-Protocol baseline rate (${(baseRaw.ppRate * 100).toFixed(1)}%) hits ceiling while ITT (${(baseRaw.ittRate * 100).toFixed(1)}%) was lowered only by dropouts.`);
  }

  let comparison: ComparisonSummary | null = null;
  if (candidate) {
    const candItt = ittArms[candidate];
    const candPp = ppArms[candidate];
    const candRaw = rawByArm[candidate];
    if (Math.abs(candRaw.dropoutRate - baseRaw.dropoutRate) + FLOAT_EPS >= 0.10) {
      warnings.push(
        `Differential dropout across arms: "${candidate}" ${(candRaw.dropoutRate * 100).toFixed(1)}% vs "${baseline}" ${(baseRaw.dropoutRate * 100).toFixed(1)}%.`,
      );
    }
    if (candItt.mean_output_bytes !== null && baseItt.mean_output_bytes !== null) {
      const minB = Math.min(candItt.mean_output_bytes, baseItt.mean_output_bytes);
      const maxB = Math.max(candItt.mean_output_bytes, baseItt.mean_output_bytes);
      if (minB > 0 && maxB / minB + FLOAT_EPS >= 1.25) {
        warnings.push(
          `VERBOSITY_BIAS_WARNING: mean output byte ratio is ${(maxB / minB).toFixed(2)}x ("${candidate}" ${candItt.mean_output_bytes} B vs "${baseline}" ${baseItt.mean_output_bytes} B).`,
        );
      }
    }
    const rawDelta = candRaw.ittRate - baseRaw.ittRate;
    const rawDeltaCi = newcombeWilsonDeltaIntervalRaw(candRaw.ittRate, candRaw.ittCi, baseRaw.ittRate, baseRaw.ittCi, confidence);
    const ppDelta = candRaw.ppRate !== null && baseRaw.ppRate !== null ? round4(candRaw.ppRate - baseRaw.ppRate) : null;
    const clearsMdd = Math.abs(rawDelta) + FLOAT_EPS >= mdd;
    const ciExcludesZero = rawDeltaCi.low > FLOAT_EPS || rawDeltaCi.high < -FLOAT_EPS;
    const direction = rawDelta > FLOAT_EPS ? 'candidate_better' : (rawDelta < -FLOAT_EPS ? 'baseline_better' : 'tie');
    comparison = {
      baseline_arm: baseline,
      candidate_arm: candidate,
      itt_delta: round4(rawDelta),
      itt_delta_ci: { low: round4(rawDeltaCi.low), high: round4(rawDeltaCi.high), level: rawDeltaCi.level },
      pp_delta: ppDelta,
      mdd,
      clears_mdd: clearsMdd,
      ci_excludes_zero: ciExcludesZero,
      direction,
    };
  }

  let verdict: BoundsVerdict;
  let headroomOk = false;
  let decisive = false;
  let cutAuthorized = false;
  let refusalReason: string | null = null;

  const allArmsAtFloor = Object.values(rawByArm).every((a) => a.ittRate - FLOAT_EPS <= floor);

  if (baseRaw.ittRate + FLOAT_EPS >= ceiling) {
    verdict = 'ABLATION_CEILING_SATURATED';
    refusalReason = `Baseline arm "${baseline}" ITT rate (${(baseRaw.ittRate * 100).toFixed(1)}%) meets or exceeds ceiling (${(ceiling * 100).toFixed(1)}%); cut verdict refused.`;
  } else if (baseRaw.ittRate - FLOAT_EPS <= floor || allArmsAtFloor) {
    verdict = 'ABLATION_FLOOR_COLLAPSED';
    refusalReason = `Baseline arm "${baseline}" ITT rate (${(baseRaw.ittRate * 100).toFixed(1)}%) is at or below floor (${(floor * 100).toFixed(1)}%); cut verdict refused.`;
  } else if (!comparison) {
    verdict = 'ABLATION_PILOT_HEADROOM_OK';
    headroomOk = true;
    cutAuthorized = false;
  } else if (!comparison.clears_mdd || !comparison.ci_excludes_zero) {
    verdict = 'ABLATION_INCONCLUSIVE';
    headroomOk = true;
    const parts: string[] = [];
    if (!comparison.clears_mdd) {
      parts.push(`|ITT delta| (${(Math.abs(comparison.itt_delta) * 100).toFixed(1)}pp) < MDD (${(mdd * 100).toFixed(1)}pp)`);
    }
    if (!comparison.ci_excludes_zero) {
      parts.push(
        `${Math.round(confidence * 100)}% CI [${(comparison.itt_delta_ci.low * 100).toFixed(1)}pp, ${(comparison.itt_delta_ci.high * 100).toFixed(1)}pp] overlaps zero`,
      );
    }
    refusalReason = `Noise-band tie (${parts.join('; ')}); cut verdict refused.`;
  } else {
    verdict = 'ABLATION_BOUNDS_OK';
    headroomOk = true;
    decisive = true;
    cutAuthorized = comparison.direction === 'baseline_better';
  }

  return {
    verdict,
    headroom_ok: headroomOk,
    decisive,
    cut_authorized: cutAuthorized,
    refusal_reason: refusalReason,
    reporting_order: ['itt', 'per_protocol'],
    thresholds: { ceiling, floor, mdd, confidence },
    baseline_arm: baseline,
    candidate_arm: candidate,
    itt: {
      total_assigned: totalAssigned,
      arms: ittArms,
    },
    per_protocol: {
      total_adherent: totalAdherent,
      total_dropouts: totalDropouts,
      total_contaminated: totalContaminated,
      overall_dropout_rate: totalAssigned > 0 ? round4(totalDropouts / totalAssigned) : 0,
      arms: ppArms,
    },
    comparison,
    warnings,
  };
}
