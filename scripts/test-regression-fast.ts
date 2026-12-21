#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * test-regression-fast — run the targeted behavioral regression contract suite
 * under test/behavioral-regression/ offline with external API keys stripped.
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
import { spawnSync } from '../lib/spawn-sync';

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
  Runs the focused behavioral contract tests in ${BEHAVIORAL_REGRESSION_DIR}/ with external
  API keys stripped ($0.00 API spend). This complements fast local iteration and is NOT
  equivalent coverage to \`bun run test\` or full GitHub CI.`;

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

export function main(argv: readonly string[] = process.argv.slice(2), repoRoot = REPO_ROOT): number {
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

  const absFiles = selected.map(file => path.join(repoRoot, file));
  const childEnv = buildOfflineTestEnv(process.env, opts.root);
  const targetCwd = opts.root ?? repoRoot;

  console.log(
    `[test:regression-fast] Running ${selected.length}/${allFiles.length} targeted behavioral regression file(s) (offline; external API keys stripped)${opts.root ? ` against ${opts.root}` : ''}.`,
  );
  console.log(
    '[test:regression-fast] Scope: targeted behavioral regression feedback only — not equivalent coverage to `bun run test` or full CI.',
  );

  const startedAt = Date.now();
  const result = spawnSync(
    process.execPath,
    [...bunIsolationArgs(), 'test', `--timeout=${opts.timeoutMs}`, '--max-concurrency=1', ...absFiles],
    {
      cwd: targetCwd,
      env: childEnv,
      stdio: 'inherit',
      timeout: DEFAULT_WALL_TIMEOUT_MS,
    },
  );
  const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(2);

  if (result.error || result.signal) {
    console.error(
      `[test:regression-fast] FAIL (${result.error?.message ?? `signal ${result.signal}`}, ${elapsedSeconds}s)`,
    );
    return 1;
  }

  const exitCode = result.status ?? 1;
  console.log(`[test:regression-fast] ${exitCode === 0 ? 'PASS' : 'FAIL'} (exit ${exitCode}, ${elapsedSeconds}s)`);
  return exitCode;
}

if (import.meta.main) {
  process.exit(main());
}
