/**
 * A/A noise-floor preflight tests: exact Student-t math, interleaved
 * microbenchmark mode, independent repeated same-arm session scores vs MDD,
 * fixed-output reshuffling refusal (exit 3), fail/underpowered (exit 1), and
 * deterministic 1,000-trial Monte Carlo null calibration (<=6.4% at alpha=5%).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  evaluateAANoise,
  evaluateAANoiseFile,
  MONTE_CARLO_UPPER_BOUND_AT_005,
  monteCarloNullCalibration,
  parseAAInput,
  studentTCritical,
  studentTTwoSidedPValue,
} from '../lib/eval-aa-noise';

const BIN = path.resolve(import.meta.dir, '..', 'bin', 'gstack-eval-plan');
const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-aa-noise-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cli(args: string[], cwd: string) {
  const r = spawnSync(BIN, args, { cwd, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

describe('exact Student-t math', () => {
  test('two-sided critical values and p-values match standard reference tables', () => {
    expect(studentTCritical(0.05, 1)).toBeCloseTo(12.7062, 3);
    expect(studentTCritical(0.05, 2)).toBeCloseTo(4.3027, 3);
    expect(studentTCritical(0.05, 9)).toBeCloseTo(2.2622, 3);
    expect(studentTCritical(0.05, 18)).toBeCloseTo(2.1009, 3);
    expect(studentTCritical(0.05, 1000)).toBeCloseTo(1.9623, 3);
    expect(studentTTwoSidedPValue(0, 10)).toBe(1);
    expect(studentTTwoSidedPValue(2.262157, 9)).toBeCloseTo(0.05, 4);
    expect(studentTTwoSidedPValue(-2.262157, 9)).toBeCloseTo(0.05, 4);
  });
});

describe('aa-noise mode: microbenchmark (interleaved timings)', () => {
  test('clean interleaved pairs pass (exit 0) for JSON pairs, samples, and JSONL', () => {
    const d = tmp();
    const pairs = [
      [50.1, 50.3], [49.8, 49.6], [51.0, 50.9], [50.4, 50.5],
      [49.9, 50.0], [50.2, 50.1], [50.5, 50.4], [49.7, 49.9],
    ];
    const jsonFile = path.join(d, 'micro.json');
    const outFile = path.join(d, 'receipt.json');
    fs.writeFileSync(jsonFile, JSON.stringify({ mode: 'microbenchmark', pairs }));
    const r = cli(['aa-noise', '--mode', 'microbenchmark', '--input', jsonFile, '--mdd', '0.5', '--out', outFile], d);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('AA_NOISE: status=pass mode=microbenchmark paired=yes n=8/8');
    const receipt = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    expect(receipt).toMatchObject({ schema_version: 1, kind: 'gstack-eval-aa-noise', mode: 'microbenchmark', status: 'pass', ok: true });

    const jsonl = pairs.map(([a1, a2], i) => JSON.stringify({ pair: i + 1, a1, a2 })).join('\n') + '\n';
    expect(evaluateAANoise(parseAAInput(jsonl, 'microbenchmark'), { mode: 'microbenchmark', mdd: 0.5 }).ok).toBe(true);

    const samples = pairs.flatMap(([a1, a2], i) => [
      { pair: i + 1, arm: 'a1', ms: a1 },
      { pair: i + 1, arm: 'a2', ms: a2 },
    ]);
    expect(evaluateAANoise(parseAAInput(JSON.stringify({ samples }), 'microbenchmark'), { mode: 'microbenchmark', mddPct: 2 }).ok).toBe(true);
  });

  test('systematic interleaved bias fails with exit 1 (aa_false_win)', () => {
    const d = tmp();
    const pairs = Array.from({ length: 10 }, (_, i) => [60 + (i % 3) * 0.2, 50 + (i % 3) * 0.2]);
    const f = path.join(d, 'biased.json');
    fs.writeFileSync(f, JSON.stringify({ pairs }));
    const r = cli(['aa-noise', '--mode', 'microbenchmark', '--input', f, '--mdd', '5'], d);
    expect(r.code).toBe(1);
    expect(r.out).toContain('status=fail');
    expect(r.out).toContain('reason=aa_false_win');
    expect(r.err).toContain('(EVAL_AA_FAILED)');
  });

  test('high interleaved jitter >= MDD fails as underpowered (exit 1)', () => {
    const pairs: Array<[number, number]> = [
      [50, 62], [65, 48], [45, 60], [63, 47], [49, 64], [61, 46], [52, 65], [64, 51],
    ];
    const r = evaluateAANoise({ pairs }, { mode: 'microbenchmark', mdd: 5 });
    expect(r.status).toBe('underpowered');
    expect(r.ok).toBe(false);
    expect(r.noise_floor!).toBeGreaterThanOrEqual(5);
  });

  test('too few pairs, unpaired rows, negative timings, or mode mismatch return inconclusive (exit 3)', () => {
    const d = tmp();
    const tooFew = path.join(d, 'few.json');
    fs.writeFileSync(tooFew, JSON.stringify({ pairs: [[10, 10.1], [10.2, 10.0], [9.9, 10.0]] }));
    const r = cli(['aa-noise', '--mode', 'microbenchmark', '--input', tooFew], d);
    expect(r.code).toBe(3);
    expect(r.out).toContain('status=inconclusive');
    expect(r.err).toContain('(EVAL_AA_INCONCLUSIVE)');

    const unpaired = parseAAInput('{"pair":1,"arm":"a1","ms":10}\n{"pair":2,"arm":"a2","ms":11}\n', 'microbenchmark');
    expect(evaluateAANoise(unpaired, { mode: 'microbenchmark', mdd: 1 }).status).toBe('inconclusive');
    expect(evaluateAANoise({ pairs: [[10, -1], [10, 10], [10, 10], [10, 10], [10, 10]] }, { mode: 'microbenchmark', mdd: 1 }).status).toBe('inconclusive');
    expect(evaluateAANoise({ declaredMode: 'sessions', pairs: [[10, 10], [10, 10], [10, 10], [10, 10], [10, 10]] }, { mode: 'microbenchmark', mdd: 1 }).status).toBe('inconclusive');

    // Missing MDD/MDD% in microbenchmark mode is inconclusive, never pass
    const noMdd = evaluateAANoise({ pairs: [[50.1, 50.3], [49.8, 49.6], [51.0, 50.9], [50.4, 50.5], [49.9, 50.0]] }, { mode: 'microbenchmark' });
    expect(noMdd.status).toBe('inconclusive');
    expect(noMdd.reason).toContain('missing_mdd');

    // minPairs < 2 is clamped and empty input never passes with NaN
    const emptyRes = evaluateAANoise({ pairs: [] }, { mode: 'microbenchmark', mdd: 1, minPairs: 0 });
    expect(emptyRes.status).toBe('inconclusive');
    expect(emptyRes.ok).toBe(false);
    const emptyFile = path.join(d, 'empty.json');
    fs.writeFileSync(emptyFile, JSON.stringify({ pairs: [] }));
    expect(cli(['aa-noise', '--mode', 'microbenchmark', '--input', emptyFile, '--mdd', '1', '--min-pairs', '0'], d).code).toBe(2);
  });
});

describe('aa-noise mode: sessions (independent repeated same-arm scores vs MDD)', () => {
  test('clean independent same-arm sessions (unpaired, paired by task_id, and single-arm seeded split) pass', () => {
    const d = tmp();
    const unpaired = {
      mode: 'sessions',
      mdd: 0.10,
      sessions: [
        { session_id: 's1', arm: 'a1', score: 0.50 },
        { session_id: 's2', arm: 'a1', score: 0.52 },
        { session_id: 's3', arm: 'a1', score: 0.49 },
        { session_id: 's4', arm: 'a1', score: 0.51 },
        { session_id: 's5', arm: 'a1', score: 0.50 },
        { session_id: 's6', arm: 'a1', score: 0.48 },
        { session_id: 's7', arm: 'a2', score: 0.51 },
        { session_id: 's8', arm: 'a2', score: 0.49 },
        { session_id: 's9', arm: 'a2', score: 0.50 },
        { session_id: 's10', arm: 'a2', score: 0.52 },
        { session_id: 's11', arm: 'a2', score: 0.48 },
        { session_id: 's12', arm: 'a2', score: 0.50 },
      ],
    };
    const f = path.join(d, 'sessions.json');
    fs.writeFileSync(f, JSON.stringify(unpaired));
    const r = cli(['aa-noise', '--mode', 'sessions', '--input', f], d);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('AA_NOISE: status=pass mode=sessions paired=no n=6/6');

    const paired = {
      mode: 'sessions',
      mdd: 0.10,
      sessions: [
        { session_id: 'p1', arm: 'a1', task_id: 't1', score: 0.40 },
        { session_id: 'p2', arm: 'a2', task_id: 't1', score: 0.42 },
        { session_id: 'p3', arm: 'a1', task_id: 't2', score: 0.70 },
        { session_id: 'p4', arm: 'a2', task_id: 't2', score: 0.69 },
        { session_id: 'p5', arm: 'a1', task_id: 't3', score: 0.55 },
        { session_id: 'p6', arm: 'a2', task_id: 't3', score: 0.54 },
        { session_id: 'p7', arm: 'a1', task_id: 't4', score: 0.62 },
        { session_id: 'p8', arm: 'a2', task_id: 't4', score: 0.63 },
      ],
    };
    const pr = evaluateAANoise(parseAAInput(JSON.stringify(paired), 'sessions'), { mode: 'sessions' });
    expect(pr).toMatchObject({ ok: true, status: 'pass', paired: true, n_pairs: 4 });

    const singleArm = Array.from({ length: 8 }, (_, i) => ({ session_id: 'u-' + String(i), score: 0.5 + (i % 2 === 0 ? 0.01 : -0.01) }));
    const sr = evaluateAANoise(parseAAInput(JSON.stringify({ sessions: singleArm, mdd: 0.10 }), 'sessions'), { mode: 'sessions', seed: 7 });
    expect(sr.ok).toBe(true);
  });

  test('returns underpowered (exit 1) when repeated same-arm jitter >= MDD', () => {
    const d = tmp();
    const noisy = {
      mode: 'sessions',
      mdd: 0.10,
      a1: [0.15, 0.85, 0.20, 0.80, 0.25, 0.75],
      a2: [0.20, 0.80, 0.15, 0.85, 0.30, 0.70],
    };
    const f = path.join(d, 'noisy.json');
    fs.writeFileSync(f, JSON.stringify(noisy));
    const r = cli(['aa-noise', '--mode', 'sessions', '--input', f], d);
    expect(r.code).toBe(1);
    expect(r.out).toContain('status=underpowered');
    expect(r.out).toContain('reason=jitter_exceeds_mdd');
    expect(r.err).toContain('(EVAL_AA_FAILED)');
  });

  test('refuses fixed-output reshuffling and duplicate session IDs as inconclusive (exit 3)', () => {
    const d = tmp();
    const reshuffled = path.join(d, 'reshuffled.json');
    fs.writeFileSync(reshuffled, JSON.stringify({
      mode: 'sessions',
      mdd: 0.10,
      reshuffled: true,
      a1: [0.5, 0.51, 0.49, 0.5],
      a2: [0.5, 0.49, 0.51, 0.5],
    }));
    const r1 = cli(['aa-noise', '--mode', 'sessions', '--input', reshuffled], d);
    expect(r1.code).toBe(3);
    expect(r1.out).toContain('non_independent_sessions');
    expect(r1.err).toContain('(EVAL_AA_INCONCLUSIVE)');

    const dupIds = {
      mode: 'sessions',
      mdd: 0.10,
      sessions: [
        { session_id: 'same-1', arm: 'a1', score: 0.5 },
        { session_id: 's2', arm: 'a1', score: 0.51 },
        { session_id: 's3', arm: 'a1', score: 0.49 },
        { session_id: 'same-1', arm: 'a2', score: 0.5 },
        { session_id: 's5', arm: 'a2', score: 0.51 },
        { session_id: 's6', arm: 'a2', score: 0.49 },
      ],
    };
    const r2 = evaluateAANoise(parseAAInput(JSON.stringify(dupIds), 'sessions'), { mode: 'sessions' });
    expect(r2.status).toBe('inconclusive');
    expect(r2.reason).toContain('duplicate_session_id');

    const missingFile = evaluateAANoiseFile(path.join(d, 'does-not-exist.json'), { mode: 'sessions', mdd: 0.1 });
    expect(missingFile.status).toBe('inconclusive');
  });

  test('zero-variance identical arms/pairs return inconclusive while systematic shift fails', () => {
    const flat = evaluateAANoise({ a1: [0.6, 0.6, 0.6, 0.6], a2: [0.6, 0.6, 0.6, 0.6], mdd: 0.1 }, { mode: 'sessions' });
    expect(flat.status).toBe('inconclusive');
    expect(flat.reason).toContain('zero_variance');
    const cachedPaired = evaluateAANoise(parseAAInput(JSON.stringify({
      mode: 'sessions',
      mdd: 0.001,
      sessions: [
        { session_id: 'a1-1', arm: 'a1', task_id: 't1', score: 0.7 },
        { session_id: 'a2-1', arm: 'a2', task_id: 't1', score: 0.7 },
        { session_id: 'a1-2', arm: 'a1', task_id: 't2', score: 0.4 },
        { session_id: 'a2-2', arm: 'a2', task_id: 't2', score: 0.4 },
        { session_id: 'a1-3', arm: 'a1', task_id: 't3', score: 0.9 },
        { session_id: 'a2-3', arm: 'a2', task_id: 't3', score: 0.9 },
      ],
    }), 'sessions'), { mode: 'sessions' });
    expect(cachedPaired.status).toBe('inconclusive');
    expect(cachedPaired.reason).toContain('zero_variance');

    const shifted = evaluateAANoise({ a1: [0.8, 0.8, 0.8, 0.8], a2: [0.5, 0.5, 0.5, 0.5], mdd: 0.1 }, { mode: 'sessions' });
    expect(shifted).toMatchObject({ ok: false, status: 'fail', reason: 'aa_false_win' });

    const singleItem = evaluateAANoise({ a1: [0.5], a2: [0.5], mdd: 0.1 }, { mode: 'sessions', minPerArm: 1 });
    expect(singleItem.status).toBe('inconclusive');
    expect(singleItem.ok).toBe(false);

    // Multiple reps per (task_id, arm) aggregate by per-task mean so result is order-invariant
    const rowsA = [
      { session_id: 'r1', arm: 'a1', task_id: 't1', score: 0.2 },
      { session_id: 'r2', arm: 'a1', task_id: 't1', score: 0.8 },
      { session_id: 'r3', arm: 'a2', task_id: 't1', score: 0.3 },
      { session_id: 'r4', arm: 'a2', task_id: 't1', score: 0.7 },
      { session_id: 'r5', arm: 'a1', task_id: 't2', score: 0.6 },
      { session_id: 'r6', arm: 'a1', task_id: 't2', score: 0.4 },
      { session_id: 'r7', arm: 'a2', task_id: 't2', score: 0.55 },
      { session_id: 'r8', arm: 'a2', task_id: 't2', score: 0.50 },
      { session_id: 'r9', arm: 'a1', task_id: 't3', score: 0.7 },
      { session_id: 'r10', arm: 'a1', task_id: 't3', score: 0.9 },
      { session_id: 'r11', arm: 'a2', task_id: 't3', score: 0.75 },
      { session_id: 'r12', arm: 'a2', task_id: 't3', score: 0.80 },
    ];
    const rowsB = [...rowsA].reverse();
    const ordA = evaluateAANoise(parseAAInput(JSON.stringify({ mode: 'sessions', mdd: 0.2, sessions: rowsA }), 'sessions'), { mode: 'sessions', minPerArm: 3 });
    const ordB = evaluateAANoise(parseAAInput(JSON.stringify({ mode: 'sessions', mdd: 0.2, sessions: rowsB }), 'sessions'), { mode: 'sessions', minPerArm: 3 });
    expect(ordA.ok).toBe(true);
    expect(ordA.has_session_ids).toBe(true);
    expect(ordA.mean_diff).toBeCloseTo(ordB.mean_diff!, 10);
    expect(ordA.noise_floor).toBeCloseTo(ordB.noise_floor!, 10);
  });
});

describe('deterministic Monte Carlo null calibration (1,000 trials at alpha=5%)', () => {
  test('false-win rate stays <= 6.4% across microbenchmark, normal sessions, and bernoulli sessions', () => {
    const micro = monteCarloNullCalibration({ mode: 'microbenchmark', trials: 1000, nPerArm: 12, alpha: 0.05, seed: 20261206 });
    expect(micro.ok).toBe(true);
    expect(micro.false_win_rate).toBeLessThanOrEqual(MONTE_CARLO_UPPER_BOUND_AT_005);

    const sessionsNormal = monteCarloNullCalibration({ mode: 'sessions', distribution: 'normal', trials: 1000, nPerArm: 15, alpha: 0.05, seed: 20261206 });
    expect(sessionsNormal.ok).toBe(true);
    expect(sessionsNormal.false_win_rate).toBeLessThanOrEqual(MONTE_CARLO_UPPER_BOUND_AT_005);

    const sessionsBernoulli = monteCarloNullCalibration({ mode: 'sessions', distribution: 'bernoulli', trials: 1000, nPerArm: 20, alpha: 0.05, seed: 20261206 });
    expect(sessionsBernoulli.ok).toBe(true);
    expect(sessionsBernoulli.false_win_rate).toBeLessThanOrEqual(MONTE_CARLO_UPPER_BOUND_AT_005);

    const repeat = monteCarloNullCalibration({ mode: 'sessions', distribution: 'normal', trials: 1000, nPerArm: 15, alpha: 0.05, seed: 20261206 });
    expect(repeat.false_wins).toBe(sessionsNormal.false_wins);

    expect(monteCarloNullCalibration({ mode: 'sessions', trials: 0, nPerArm: 10 }).ok).toBe(false);
    expect(monteCarloNullCalibration({ mode: 'sessions', trials: 10, nPerArm: 1 }).ok).toBe(false);

    expect(monteCarloNullCalibration({ mode: 'microbenchmark', distribution: 'bernoulli', trials: 10, nPerArm: 8 }).ok).toBe(false);

    // Odd single-arm session count preserves all observations (3 vs 4, zero silent drops) and null row returns inconclusive (A.8)
    const oddScores = [0.50, 0.51, 0.49, 0.505, 0.495, 0.515, 0.485, 0.502, 0.498];
    const oddSessions = oddScores.map((score, i) => ({ session_id: 'odd-' + String(i), score }));
    const oddRes = evaluateAANoise(parseAAInput(JSON.stringify({ sessions: oddSessions, mdd: 0.15 }), 'sessions'), { mode: 'sessions', seed: 42 });
    expect(oddRes.ok, JSON.stringify(oddRes)).toBe(true);
    expect(oddRes.n_a1 + oddRes.n_a2).toBe(9);

    const nullRowRes = evaluateAANoise(parseAAInput(JSON.stringify({ mode: 'sessions', mdd: 0.1, sessions: [null, { score: 0.5 }] }), 'sessions'), { mode: 'sessions' });
    expect(nullRowRes.status).toBe('inconclusive');
    expect(nullRowRes.reason).toContain('invalid_input');

    const d = tmp();
    expect(cli(['aa-noise', '--calibrate', '--mode', 'sessions', '--trials', '0'], d).code).toBe(2);
    expect(cli(['aa-noise', '--calibrate', '--mode', 'sessions', '--n', '1'], d).code).toBe(2);
    expect(cli(['aa-noise', '--calibrate', '--mode', 'microbenchmark', '--distribution', 'bernoulli'], d).code).toBe(2);
    const cliCal = cli(['aa-noise', '--calibrate', '--mode', 'sessions', '--trials', '1000', '--seed', '20261206'], d);
    expect(cliCal.code, cliCal.err).toBe(0);
    expect(cliCal.out).toContain('AA_CALIBRATION: status=ok mode=sessions');
  });
});
