import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  EXTERNAL_API_KEYS_TO_STRIP,
  REPO_ROOT,
  buildOfflineTestEnv,
  discoverBehavioralRegressionFiles,
  evaluateRegressionRun,
  parseCliArgs,
  selectBehavioralRegressionFiles,
} from '../scripts/test-regression-fast';
import { resolveRegressionRoot } from './behavioral-regression/root';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'test-regression-fast.ts');

function runCli(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, [...bunIsolationArgs(), SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

describe('test:regression-fast runner and root resolution', () => {
  test('discovers all 6 targeted behavioral regression contract files', () => {
    const files = discoverBehavioralRegressionFiles();
    expect(files).toEqual([
      'test/behavioral-regression/browse-nav-and-defer-4223-4284.test.ts',
      'test/behavioral-regression/codex-rollout-spawn-4522-4526.test.ts',
      'test/behavioral-regression/context-checkpoint-backfill-5099-5109.test.ts',
      'test/behavioral-regression/lean-preamble-auq-markers-4995-5005.test.ts',
      'test/behavioral-regression/plan-floor-review-judge-4830-4849.test.ts',
      'test/behavioral-regression/ship-budget-run-binding-4877-4882.test.ts',
    ]);
  });

  test('parseCliArgs parses flags, filters, and rejects unknown flags or bad timeouts', () => {
    expect(parseCliArgs(['--list'])).toEqual({
      list: true,
      help: false,
      timeoutMs: 30_000,
      filters: [],
    });
    expect(parseCliArgs(['--timeout', '15000', '--filter', '4830', '4995'])).toEqual({
      list: false,
      help: false,
      timeoutMs: 15_000,
      filters: ['4830', '4995'],
    });
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown flag/);
    expect(() => parseCliArgs(['--timeout', '0'])).toThrow(/positive integer/);
    expect(() => parseCliArgs(['--root'])).toThrow(/requires a directory path/);
  });

  test('selectBehavioralRegressionFiles matches case-insensitively and rejects unmatched filters', () => {
    const all = discoverBehavioralRegressionFiles();
    expect(selectBehavioralRegressionFiles(all, ['4830', '4995'])).toEqual([
      'test/behavioral-regression/lean-preamble-auq-markers-4995-5005.test.ts',
      'test/behavioral-regression/plan-floor-review-judge-4830-4849.test.ts',
    ]);
    expect(() => selectBehavioralRegressionFiles(all, ['does-not-exist'])).toThrow(/No behavioral regression test matched/);
  });

  test('buildOfflineTestEnv strips external API keys and prioritizes explicit --root override', () => {
    const seeded: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      FIXTURE_ROOT: '/stale/fixture',
      SUT_ROOT: '/stale/sut',
    };
    for (const key of EXTERNAL_API_KEYS_TO_STRIP) seeded[key] = 'dummy-token-value';
    const cleaned = buildOfflineTestEnv(seeded, REPO_ROOT);
    for (const key of EXTERNAL_API_KEYS_TO_STRIP) {
      expect(cleaned[key]).toBeUndefined();
    }
    expect(cleaned.GSTACK_REGRESSION_ROOT).toBe(path.resolve(REPO_ROOT));
    expect(cleaned.FIXTURE_ROOT).toBeUndefined();
    expect(cleaned.SUT_ROOT).toBeUndefined();
  });

  test('resolveRegressionRoot defaults to checkout root, respects override precedence, and rejects missing dirs', () => {
    expect(resolveRegressionRoot({})).toBe(REPO_ROOT);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-reg-root-'));
    try {
      expect(resolveRegressionRoot({ GSTACK_REGRESSION_ROOT: tmp, FIXTURE_ROOT: REPO_ROOT })).toBe(path.resolve(tmp));
      expect(resolveRegressionRoot({ FIXTURE_ROOT: tmp, SUT_ROOT: REPO_ROOT })).toBe(path.resolve(tmp));
      expect(resolveRegressionRoot({ SUT_ROOT: tmp })).toBe(path.resolve(tmp));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(() => resolveRegressionRoot({ GSTACK_REGRESSION_ROOT: path.join(os.tmpdir(), 'nonexistent-gstack-reg-root-99999') })).toThrow(
      /does not exist/,
    );
  });

  test('CLI --list prints all 6 suites without running tests and rejects unmatched filters with exit 2', () => {
    const listed = runCli(['--list']);
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.trim().split(/\r?\n/)).toHaveLength(6);

    const badFilter = runCli(['no-such-pair-99999']);
    expect(badFilter.status).toBe(2);
    expect(badFilter.stderr).toContain('No behavioral regression test matched');

    const badRoot = runCli(['--root', path.join(os.tmpdir(), 'missing-regression-root-99999')]);
    expect(badRoot.status).toBe(2);
    expect(badRoot.stderr).toContain('--root directory does not exist');
  });

  test('evaluateRegressionRun rejects exit-0 runs that omit or undercount the terminal summary', () => {
    const truncated = evaluateRegressionRun({
      timedOut: false,
      evidenceComplete: true,
      childExitCode: 0,
      summary: {
        failedTests: 0,
        unhandledBetweenTests: 0,
        terminalFileCounts: [],
        terminalTestCounts: [],
        skippedTests: 0,
        passedTests: 0,
      },
      expectedFiles: 2,
    });
    expect(truncated.status).toBe('failed');
    expect(truncated.exitCode).toBe(1);
    expect(truncated.reason).toContain('incomplete run');

    const partial = evaluateRegressionRun({
      timedOut: false,
      evidenceComplete: true,
      childExitCode: 0,
      summary: {
        failedTests: 0,
        unhandledBetweenTests: 0,
        terminalFileCounts: [1],
        terminalTestCounts: [3],
        skippedTests: 0,
        passedTests: 3,
      },
      expectedFiles: 2,
    });
    expect(partial.status).toBe('failed');
    expect(partial.exitCode).toBe(1);

    const complete = evaluateRegressionRun({
      timedOut: false,
      evidenceComplete: true,
      childExitCode: 0,
      summary: {
        failedTests: 0,
        unhandledBetweenTests: 0,
        terminalFileCounts: [2],
        terminalTestCounts: [6],
        skippedTests: 0,
        passedTests: 6,
      },
      expectedFiles: 2,
    });
    expect(complete).toEqual({ status: 'passed', exitCode: 0 });
  });

  test('CLI fails closed when a target --root module calls process.exit(0) during import', () => {
    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-reg-early-exit-'));
    try {
      fs.mkdirSync(path.join(fakeRoot, 'test', 'helpers'), { recursive: true });
      fs.mkdirSync(path.join(fakeRoot, 'test', 'fixtures'), { recursive: true });
      fs.writeFileSync(path.join(fakeRoot, 'test', 'helpers', 'plan-floor-review.ts'), 'process.exit(0);\n');
      fs.writeFileSync(path.join(fakeRoot, 'test', 'fixtures', 'forcing-finding-seeds.ts'), 'export const FORCING_FLOOR_CEO = {};\n');
      const run = runCli(['--root', fakeRoot, 'plan-floor-review-judge']);
      expect(run.status).toBe(1);
      expect(run.stdout).not.toContain('PASS (exit 0');
      expect(run.stderr).toContain('FAIL (exit 1');
      expect(run.stderr).toContain('incomplete run');
    } finally {
      fs.rmSync(fakeRoot, { recursive: true, force: true });
    }
  });

  test('CLI executes a filtered cross-platform behavioral contract and prints the non-equivalence caveat', () => {
    const run = runCli(['plan-floor-review-judge']);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain('Running 1/6 targeted behavioral regression file(s)');
    expect(run.stdout).toContain('not equivalent coverage to `bun run test` or full CI');
    expect(run.stdout).toContain('PASS (exit 0');
  });
});
