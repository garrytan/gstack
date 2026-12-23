#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * Explicit regression-calibration runner for bin/gstack-ship-release dry-run
 * non-dispatch verification.
 *
 * Kept outside default `bun test` discovery so routine test runs stay well
 * within the local wall-time budget while preserving a single-command check
 * of all 7 wrong variants and 5 controls against the mirrored baseline
 * (`runBaselineChecksOnEntry`, mirroring test/breaker-and-dry-run.test.ts:526-574
 * while leaving test/breaker-and-dry-run.test.ts unmodified).
 *
 * Usage:
 *   bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null test/helpers/run-dry-run-variant-calibration.ts
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSeedSandbox } from './dry-run-spec-harness';
import { runPairedVariantComparison, type ComparisonSummary } from './dry-run-variant-comparison';

function assertCalibration(summaries: readonly ComparisonSummary[]): string[] {
  const errors: string[] = [];
  const byName = new Map(summaries.map((s) => [s.name, s]));

  for (const s of summaries) {
    if (s.baselineVerdict === 'error') errors.push(`mirrored baseline runtime error on ${s.name}`);
    if (s.augmentedVerdict === 'error') errors.push(`augmented runtime error on ${s.name}`);
  }

  const wrongVariants = summaries.filter((s) => s.kind === 'wrong-variant');
  if (wrongVariants.length !== 7) {
    errors.push(`expected 7 wrong variants, got ${wrongVariants.length}`);
  }
  for (const v of wrongVariants) {
    if (v.augmentedVerdict !== 'fail' || !v.augmentedDetectedExpected) {
      errors.push(`wrong variant ${v.name} not caught on expected assertion: ${JSON.stringify(v.augmentedFailures)}`);
    }
  }

  for (const incName of ['denied-dispatch-then-78', 'transitory-write-then-restore', 'fail-open-on-audit-failure'] as const) {
    const row = byName.get(incName);
    if (!row || row.baselineDetectedExpected !== false || !row.incrementalOverBaseline) {
      errors.push(`expected incremental detection over mirrored baseline for ${incName}`);
    }
  }

  for (const ctrlName of ['harmless-refactor', 'permitted-log', 'nested-help', 'disabled-flag'] as const) {
    const ctrl = byName.get(ctrlName);
    if (!ctrl || ctrl.augmentedVerdict !== 'pass' || !ctrl.augmentedDetectedExpected) {
      errors.push(`benign control ${ctrlName} failed: ${JSON.stringify(ctrl?.augmentedFailures)}`);
    }
  }

  const disconnected = byName.get('disconnected-observer');
  if (!disconnected || disconnected.augmentedVerdict !== 'inconclusive' || !disconnected.augmentedDetectedExpected) {
    errors.push(`disconnected-observer did not classify strictly as inconclusive: ${JSON.stringify(disconnected)}`);
  }

  return errors;
}

const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-dr01-cal-')));
const t0 = performance.now();
try {
  const seed = createSeedSandbox(tmpDir);
  const summaries = await runPairedVariantComparison(seed, path.join(tmpDir, 'paired-comparison'));
  const elapsedS = ((performance.now() - t0) / 1000).toFixed(2);
  const errors = assertCalibration(summaries);

  const wrongCaught = summaries.filter((s) => s.kind === 'wrong-variant' && s.augmentedDetectedExpected).length;
  const incremental = summaries.filter((s) => s.incrementalOverBaseline).map((s) => s.name);
  const benignPassed = summaries.filter(
    (s) => s.kind === 'control' && s.expectedVerdict === 'pass' && s.augmentedVerdict === 'pass',
  ).length;
  const disconnectedInconclusive = summaries.find((s) => s.name === 'disconnected-observer')?.augmentedVerdict === 'inconclusive';

  for (const s of summaries) {
    console.log(JSON.stringify({
      name: s.name,
      kind: s.kind,
      expected: s.expectedVerdict,
      mirroredBaseline: s.baselineVerdict,
      mirroredBaselineDetected: s.baselineDetectedExpected,
      augmented: s.augmentedVerdict,
      augmentedDetected: s.augmentedDetectedExpected,
      incrementalOverMirroredBaseline: s.incrementalOverBaseline,
      augmentedCodes: [...new Set(s.augmentedFailures.map((f) => f.code))],
    }));
  }

  console.log(
    `CALIBRATION: ${errors.length === 0 ? 'PASS' : 'FAIL'} `
    + `wrong_variants=${wrongCaught}/7 incremental_vs_mirrored_baseline=${incremental.length} (${incremental.join(',')}) `
    + `benign_controls=${benignPassed}/4 disconnected_observer_inconclusive=${disconnectedInconclusive} elapsed=${elapsedS}s`,
  );

  if (errors.length > 0) {
    for (const err of errors) console.error(`FAIL: ${err}`);
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
