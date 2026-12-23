#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * test-regression-fast — run the targeted behavioral regression contract suite
 * under test/behavioral-regression/ offline with external API keys stripped.
 *
 * The six contract files in test/behavioral-regression/ also run inside
 * `bun run test` and hosted free CI; this script provides an opt-in fast local
 * standalone runner for those files.
 *
 * Scope boundary: provides fast local behavioral regression feedback only.
 * It does NOT replace `bun run test`, `bun run test:quick`, or hosted CI.
 *
 * Usage:
 *   bun run test:regression-fast                     # run all targeted contract files
 *   bun run test:regression-fast --list              # print discovered contract files
 *   bun run test:regression-fast 4830 4995           # run only files matching filters
 *   bun run test:regression-fast --root /path/to/sut # evaluate contracts against another tree
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  BunTestOutputClassifier,
  exactTestFileSelectors,
  forwardAndClassify,
  runShardChild,
  strictShardStatus,
  type BunTestOutputSummary,
} from './lib/shard-engine';

export const REPO_ROOT = path.resolve(import.meta.dir, '..');
export const BEHAVIORAL_REGRESSION_DIR = 'test/behavioral-regression';
export const DEFAULT_TEST_TIMEOUT_MS = 30_000;
export const DEFAULT_WALL_TIMEOUT_MS = 180_000;

export const EXTERNAL_API_KEYS_TO_STRIP = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENROUTER_API_KEY',
  'EXA_API_KEY',
  'UBICLOUD_API_KEY',
  'GSTACK_SUPABASE_API_KEY',
  'AGENTRUN_API_KEY',
  'AGENTRUN_BASE_URL',
  'TRUNK_API_TOKEN',
  'EPOCHAL_API_KEY',
  'TYPESAFE_API_KEY',
  'EVAL_ARCHIVE_S3_ACCESS_KEY_ID',
  'EVAL_ARCHIVE_S3_SECRET_ACCESS_KEY',
] as const;

export interface CliOptions {
  list: boolean;
  help: boolean;
  root?: string;
  timeoutMs: number;
  filters: string[];
}

export interface RegressionRunOutcome {
  status: 'passed' | 'failed' | 'timed-out';
  exitCode: number;
  reason?: string;
}

const HELP = `test-regression-fast — fast offline targeted behavioral regression contract checks

Usage:
  bun run test:regression-fast [options] [filter...]

Options:
  --list              Print discovered behavioral regression test files and exit 0
  --root <dir>        Evaluate the contract tests against an alternate checkout directory
  --filter <pattern>  Run only files whose path matches <pattern> (repeatable; positional args also filter)
  --timeout <ms>      Per-test timeout in milliseconds (default: ${DEFAULT_TEST_TIMEOUT_MS})
  -h, --help          Show this help message

Scope:
  Opt-in fast local runner for the focused behavioral contract tests in
  ${BEHAVIORAL_REGRESSION_DIR}/ (which also run as part of \`bun run test\` and hosted CI),
  with external API keys stripped ($0.00 API spend). This complements fast local iteration
  and is NOT equivalent coverage to \`bun run test\` or full GitHub CI.`;

export function parseCliArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { list: false, help: false, timeoutMs: DEFAULT_TEST_TIMEOUT_MS, filters: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root requires a directory path');
      opts.root = path.resolve(value);
    } else if (arg === '--filter') {
      const value = argv[++i];
      if (!value) throw new Error('--filter requires a non-empty pattern');
      opts.filters.push(value);
    } else if (arg === '--timeout') {
      const value = argv[++i];
      if (!value || !/^\d+$/.test(value) || Number.parseInt(value, 10) <= 0) {
        throw new Error(`--timeout requires a positive integer in ms, got: ${value ?? '(missing)'}`);
      }
      opts.timeoutMs = Number.parseInt(value, 10);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      opts.filters.push(arg);
    }
  }
  return opts;
}

export function discoverBehavioralRegressionFiles(repoRoot = REPO_ROOT): string[] {
  const dir = path.join(repoRoot, BEHAVIORAL_REGRESSION_DIR);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map(entry => `${BEHAVIORAL_REGRESSION_DIR}/${entry.name}`)
    .sort();
}

export function selectBehavioralRegressionFiles(allFiles: readonly string[], filters: readonly string[]): string[] {
  if (filters.length === 0) return [...allFiles];
  const selected = new Set<string>();
  const unmatched: string[] = [];
  for (const rawFilter of filters) {
    const needle = rawFilter.toLowerCase();
    const hits = allFiles.filter(file => file.toLowerCase().includes(needle));
    if (hits.length === 0) {
      unmatched.push(rawFilter);
    } else {
      for (const hit of hits) selected.add(hit);
    }
  }
  if (unmatched.length > 0) {
    throw new Error(
      `No behavioral regression test matched filter(s): ${unmatched.join(', ')}. Available files:\n  ${allFiles.join('\n  ')}`,
    );
  }
  return allFiles.filter(file => selected.has(file));
}

export function buildOfflineTestEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  targetRoot?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of EXTERNAL_API_KEYS_TO_STRIP) delete env[key];
  if (targetRoot) {
    env.GSTACK_REGRESSION_ROOT = path.resolve(targetRoot);
    delete env.FIXTURE_ROOT;
    delete env.SUT_ROOT;
  }
  return env;
}

export function evaluateRegressionRun(input: {
  timedOut: boolean;
  evidenceComplete: boolean;
  childExitCode: number | null;
  summary: BunTestOutputSummary;
  expectedFiles: number;
}): RegressionRunOutcome {
  const verdict = strictShardStatus({
    timedOut: input.timedOut,
    evidenceComplete: input.evidenceComplete,
    exitCode: input.childExitCode,
    summary: input.summary,
    expectedFiles: input.expectedFiles,
  });
  if (verdict === 'timed-out') {
    return { status: 'timed-out', exitCode: 124, reason: 'exceeded wall-clock timeout' };
  }
  const executedTests = input.summary.terminalTestCounts.reduce((acc, n) => acc + n, 0);
  if (verdict === 'passed' && executedTests > 0) {
    return { status: 'passed', exitCode: 0 };
  }
  const exitCode = input.childExitCode && input.childExitCode !== 0 ? input.childExitCode : 1;
  if (input.childExitCode === 0) {
    if (!input.evidenceComplete) {
      return { status: 'failed', exitCode: 1, reason: 'incomplete stream capture before exit 0' };
    }
    if (input.summary.failedTests > 0 || input.summary.unhandledBetweenTests > 0) {
      return {
        status: 'failed',
        exitCode: 1,
        reason: `child exited 0 with ${input.summary.failedTests} failing test(s) and ${input.summary.unhandledBetweenTests} unhandled error(s)`,
      };
    }
    if (!input.summary.terminalFileCounts.includes(input.expectedFiles)) {
      return {
        status: 'failed',
        exitCode: 1,
        reason: `incomplete run: child exited 0 without terminal summary for all ${input.expectedFiles} selected file(s) (reported: [${input.summary.terminalFileCounts.join(', ')}])`,
      };
    }
    if (executedTests <= 0) {
      return { status: 'failed', exitCode: 1, reason: 'incomplete run: terminal summary reported 0 executed tests' };
    }
  }
  return { status: 'failed', exitCode };
}

export async function main(argv: readonly string[] = process.argv.slice(2), repoRoot = REPO_ROOT): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (error) {
    console.error(`[test:regression-fast] ${(error as Error).message}`);
    console.error('Run with --help for usage.');
    return 2;
  }

  if (opts.help) {
    console.log(HELP);
    return 0;
  }

  if (opts.root && (!fs.existsSync(opts.root) || !fs.statSync(opts.root).isDirectory())) {
    console.error(`[test:regression-fast] --root directory does not exist: ${opts.root}`);
    return 2;
  }

  const allFiles = discoverBehavioralRegressionFiles(repoRoot);
  if (allFiles.length === 0) {
    console.error(`[test:regression-fast] No behavioral regression test files found under ${BEHAVIORAL_REGRESSION_DIR}/`);
    return 2;
  }

  let selected: string[];
  try {
    selected = selectBehavioralRegressionFiles(allFiles, opts.filters);
  } catch (error) {
    console.error(`[test:regression-fast] ${(error as Error).message}`);
    return 2;
  }

  if (opts.list) {
    for (const file of selected) console.log(file);
    return 0;
  }

  const selectors = exactTestFileSelectors(selected, repoRoot);
  const childEnv = buildOfflineTestEnv(process.env, opts.root);
  const targetCwd = opts.root ?? repoRoot;

  console.log(
    `[test:regression-fast] Running ${selected.length}/${allFiles.length} targeted behavioral regression file(s) (offline; external API keys stripped)${opts.root ? ` against ${opts.root}` : ''}.`,
  );
  console.log(
    '[test:regression-fast] Scope: targeted behavioral regression feedback only — not equivalent coverage to `bun run test` or full CI.',
  );

  const startedAt = Date.now();
  const classifier = new BunTestOutputClassifier();
  let childResult;
  try {
    childResult = await runShardChild({
      command: process.execPath,
      args: [...bunIsolationArgs(), 'test', `--timeout=${opts.timeoutMs}`, '--max-concurrency=1', ...selectors],
      cwd: targetCwd,
      env: childEnv,
      timeoutMs: DEFAULT_WALL_TIMEOUT_MS,
      hookStreams: child => {
        const streams: Array<Promise<void>> = [];
        if (child.stdout) streams.push(forwardAndClassify(child.stdout, process.stdout, classifier, 'stdout'));
        if (child.stderr) streams.push(forwardAndClassify(child.stderr, process.stderr, classifier, 'stderr'));
        return streams;
      },
    });
  } catch (error) {
    const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(2);
    console.error(`[test:regression-fast] FAIL (${(error as Error).message}, ${elapsedSeconds}s)`);
    return 1;
  }

  const summary = classifier.end();
  const outcome = evaluateRegressionRun({
    timedOut: childResult.timedOut,
    evidenceComplete: !childResult.incompleteCapture,
    childExitCode: childResult.exitCode,
    summary,
    expectedFiles: selected.length,
  });
  const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(2);

  if (outcome.status === 'timed-out') {
    console.error(`[test:regression-fast] TIMED-OUT (exit ${outcome.exitCode}, ${elapsedSeconds}s)`);
    return outcome.exitCode;
  }
  if (outcome.status === 'passed') {
    console.log(`[test:regression-fast] PASS (exit 0, ${elapsedSeconds}s)`);
    return 0;
  }
  const detail = outcome.reason ? ` — ${outcome.reason}` : '';
  console.error(`[test:regression-fast] FAIL (exit ${outcome.exitCode}, ${elapsedSeconds}s)${detail}`);
  return outcome.exitCode;
}

if (import.meta.main) {
  main().then(code => process.exit(code));
}
