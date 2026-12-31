#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * free-test-shadow — RECORD-ONLY prediction of which free test files a pull
 * request needs. Nothing here runs, skips or orders a test: the free suite runs
 * every file exactly as before, and the required `free-tests` check reads none
 * of it. The free-test-shadow job writes one artifact and one job-summary line
 * so the prediction can be scored against what actually failed. Only the
 * free-suite shards are scored; the typecheck, macOS and default-Bun jobs are not.
 *
 * Selection (a test is "picked" when any rule holds):
 *   1. its recorded duration is under 2 s, or it has no record at all;
 *   2. the test file itself changed;
 *   3. a changed file is in its transitive local imports, or is a repository
 *      path, directory or `gstack-*` bin name written anywhere in that import
 *      closure (including shared test helpers the test imports);
 *   4. it lists directories (a scanner: readdir/glob/ls-files), since a file
 *      it never names can still change what it sees;
 *   5. a shared input changed (package.json, bun.lock, the free-tests workflow,
 *      the shard runner): every free test is picked.
 *
 * Every failure is recorded, never raised: a predictor error lands in the
 * artifact as `error`, prints in the summary, and the job continues. A shard
 * that left no result, or failed without naming a file, is recorded as
 * unchecked, so it never reads as "nothing missed".
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { isCodeFile, referenceText, scanCodeImports } from './pr-dependencies';
import { collectFreeTestFiles, loadFreeTestDurations, type FreeCiPlan, type FreeCiResult } from './test-free-shards';

/** Tests at or under this recorded time (ms) are always picked. */
export const CHEAP_UNDER_MS = 2000;

/** Inputs every free test consumes: a change to one picks the whole suite. */
export const SHARED_INPUTS: readonly string[] = [
  'package.json', 'bun.lock', 'bunfig.toml', '.github/workflows/free-tests.yml',
  'scripts/test-free-shards.ts', 'scripts/lib/shard-engine.ts', 'test-setup.ts',
];

/** Text that lists a directory instead of naming its files. */
const SCANNER = /readdirSync|readdir\(|ls-files|new (?:Bun\.)?Glob\b|\.scan(?:Sync)?\(|\bglob(?:Sync)?\(|discover\w*\(|walk\w*\(/;
const BIN_NAME = /\bgstack-[a-z0-9][a-z0-9-]*[a-z0-9]\b/g;
/** A repo path written in text: two or more slash-separated segments. */
const WRITTEN_PATH = /[\w.@-]+(?:\/[\w.@-]+)+/g;
/** A quoted string inside a path join, which is usually a repository path or directory name. */
const JOINED_LITERAL = /(?:join|resolve)\s*\([^()]*['"`]([\w.@/-]+)['"`]/g;

export interface ShadowPrediction {
  version: 1;
  cheapUnderMs: number;
  /** The main commit the merge was tested on, and the pull request's own head. */
  base: string | null;
  head: string | null;
  changedFiles: string[];
  pickedFiles: string[];
  notPickedFiles: string[];
  /** Share of recorded free-suite time the picked files account for, 0-1. */
  predictedTimeShare: number;
  /** Every free test the suite will still run, picked or not. */
  freeTestFiles: number;
  /** Files that failed and stayed failing after the runner's one retry. */
  failedFiles: string[];
  /** Files that failed once and then passed; the check stays green, so never a miss. */
  flakyFiles: string[];
  /** The failed files the prediction did not pick. */
  misses: string[];
  /** Shards in the plan; null when no plan could be read. */
  shardsPlanned: number | null;
  shardsRead: number;
  /** Planned shards with no result, or with a failure that names no file. */
  uncheckedShards: number[];
  error?: string;
}

export interface PredictOptions {
  root: string;
  changed: readonly string[];
  base?: string | null;
  head?: string | null;
  cheapUnderMs?: number;
}

/** Tracked files of the checkout, or [] when it is not a git checkout. */
function trackedFiles(root: string): string[] {
  const listed = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', timeout: 20_000, maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error('git ls-files failed; the prediction needs a git checkout');
  return listed.stdout.split('\0').filter(Boolean);
}

function durationSeed(root: string): Record<string, number> {
  return loadFreeTestDurations(root) ?? {};
}

export function predictFreeTests(options: PredictOptions): ShadowPrediction {
  const { root, changed } = options;
  const cheapUnderMs = options.cheapUnderMs ?? CHEAP_UNDER_MS;
  const tests = collectFreeTestFiles(root);
  const tracked = trackedFiles(root);
  const trackedSet = new Set(tracked);
  const dirs = new Set(tracked.flatMap(file => file.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))));

  const read = (file: string): string => {
    try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return ''; }
  };

  const importsOf = new Map<string, string[]>();
  const imports = (file: string): string[] => {
    let cached = importsOf.get(file);
    if (!cached) {
      cached = [];
      const text = read(file);
      if (isCodeFile(file, text)) {
        try {
          for (const specifier of scanCodeImports(file, text)) {
            if (!specifier.startsWith('.')) continue;
            const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
            for (const candidate of [base, base + '.ts', base + '.tsx', base + '.js', base + '.mjs', base + '/index.ts']) {
              if (trackedSet.has(candidate)) { cached.push(candidate); break; }
            }
          }
        } catch { /* an unparseable file has no known imports */ }
      }
      importsOf.set(file, cached);
    }
    return cached;
  };

  const binFiles = new Map(tracked.filter(file => file.startsWith('bin/')).map(file => [path.posix.basename(file).replace(/\.ts$/, ''), file]));

  /**
   * What one text consumes: repository files it names, and directories it
   * names. Naming a directory counts as depending on every file under it, so
   * the directory is kept as a prefix rather than expanded.
   */
  const referencesCache = new Map<string, { files: string[]; directories: string[] }>();
  const referencesIn = (file: string): { files: string[]; directories: string[] } => {
    const cached = referencesCache.get(file);
    if (cached) return cached;
    const files: string[] = [];
    const directories: string[] = [];
    const text = referenceText(file, read(file)).replace(/['"`]\s*,\s*['"`]/g, '/');
    const note = (reference: string): void => {
      const trimmed = reference.replace(/[.]+$/, '');
      if (trackedSet.has(trimmed)) files.push(trimmed);
      else if (dirs.has(trimmed)) directories.push(trimmed);
    };
    for (const match of text.matchAll(WRITTEN_PATH)) note(match[0]!);
    // A quoted literal can be the whole path with no directory prefix to
    // match: `join(source, 'setup')` names the tracked top-level file `setup`.
    // Only inside a path join counts — a bare quoted word matches too much.
    for (const match of text.matchAll(JOINED_LITERAL)) note(match[1]!);
    for (const match of text.matchAll(BIN_NAME)) {
      const bin = binFiles.get(match[0]!);
      if (bin) files.push(bin);
    }
    const result = { files, directories };
    referencesCache.set(file, result);
    return result;
  };

  /** Import closure of a test: itself plus the local files it transitively imports. */
  const closureOf = (test: string): string[] => {
    const seen = new Set([test]);
    const queue = [test];
    while (queue.length) for (const next of imports(queue.pop()!)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    return [...seen];
  };

  /** Every ancestor directory of a path, so a named directory can be matched in O(depth). */
  const ancestorsOf = (file: string): string[] => {
    const parts = file.split('/');
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
  };

  const scanners = new Set<string>();
  for (const test of tests) {
    let text = '';
    try { text = fs.readFileSync(path.join(root, test), 'utf8'); } catch { text = ''; }
    if (SCANNER.test(text)) scanners.add(test);
  }

  const durations = durationSeed(root);
  const known = tests.map(test => durations[test]).filter((value): value is number => typeof value === 'number');
  const median = known.length ? [...known].sort((a, b) => a - b)[Math.floor(known.length / 2)]! : 1;
  const timeOf = (test: string): number => durations[test] ?? median;

  const changedSet = new Set(changed);
  const testSet = new Set(tests);
  const sharedChanged = changed.filter(file => SHARED_INPUTS.includes(file));

  const picked = new Set<string>();
  if (sharedChanged.length) {
    for (const test of tests) picked.add(test);
  } else {
    for (const test of tests) {
      if (changedSet.has(test) || scanners.has(test)) { picked.add(test); continue; }
      if (typeof durations[test] !== 'number' || durations[test]! < cheapUnderMs) { picked.add(test); continue; }
      const consumed = new Set<string>();
      const namedDirectories = new Set<string>();
      for (const file of closureOf(test)) {
        for (const dependency of imports(file)) consumed.add(dependency);
        const references = referencesIn(file);
        for (const dependency of references.files) consumed.add(dependency);
        for (const directory of references.directories) namedDirectories.add(directory);
      }
      const hit = changed.some(file => consumed.has(file)
        || ancestorsOf(file).some(directory => namedDirectories.has(directory)));
      if (hit) picked.add(test);
    }
  }

  const pickedFiles = [...picked].filter(file => testSet.has(file)).sort();
  const notPickedFiles = tests.filter(test => !picked.has(test)).sort();
  const totalMs = tests.reduce((sum, test) => sum + timeOf(test), 0);
  const pickedMs = pickedFiles.reduce((sum, test) => sum + timeOf(test), 0);

  return {
    version: 1, cheapUnderMs, base: options.base ?? null, head: options.head ?? null,
    changedFiles: [...changed].sort(), pickedFiles, notPickedFiles,
    predictedTimeShare: totalMs > 0 ? Number((pickedMs / totalMs).toFixed(3)) : 0,
    freeTestFiles: tests.length, ...NOTHING_READ,
  };
}

/** Failing files the prediction left out: the misses, after the suite ran. */
export function findMisses(prediction: ShadowPrediction, failingFiles: readonly string[]): string[] {
  const picked = new Set(prediction.pickedFiles);
  return [...new Set(failingFiles)].filter(file => !picked.has(file)).sort();
}

type SuiteOutcome = Pick<ShadowPrediction, 'failedFiles' | 'flakyFiles' | 'shardsPlanned' | 'shardsRead' | 'uncheckedShards'>;

const NOTHING_READ: SuiteOutcome & Pick<ShadowPrediction, 'misses'> = { failedFiles: [], flakyFiles: [], misses: [], shardsPlanned: null, shardsRead: 0, uncheckedShards: [] };

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

/** What the shards reported, from the plan and the per-shard strict results of `--ci-run`. */
export function readSuiteOutcome(planFile: string | null, resultsDirectory: string | null): SuiteOutcome {
  const planned = planFile ? readJson<FreeCiPlan>(planFile)?.shards.length ?? null : null;
  const names = resultsDirectory && fs.existsSync(resultsDirectory) ? fs.readdirSync(resultsDirectory).filter(name => name.endsWith('.json')) : [];
  const failed = new Set<string>();
  const flaky = new Set<string>();
  const unnamed = new Set<number>();
  const read = new Set<number>();
  for (const name of names) {
    const result = readJson<FreeCiResult>(path.join(resultsDirectory!, name));
    if (!result?.outcome) continue;
    const { outcome, retry } = result;
    read.add(outcome.shard);
    const last = retry ?? outcome;
    const stillFailing = last.status === 'passed' ? [] : [...last.failingFiles, ...(last.inFlight ?? [])];
    for (const file of stillFailing) failed.add(file);
    if (last.status !== 'passed' && (last.unattributedFailures > 0 || !stillFailing.length)) unnamed.add(outcome.shard);
    else for (const file of outcome.failingFiles) if (!stillFailing.includes(file)) flaky.add(file);
  }
  const absent = Array.from({ length: planned ?? 0 }, (_, index) => index + 1).filter(shard => !read.has(shard));
  return {
    failedFiles: [...failed].sort(), flakyFiles: [...flaky].sort(), shardsPlanned: planned, shardsRead: read.size,
    uncheckedShards: [...new Set([...absent, ...unnamed])].sort((a, b) => a - b),
  };
}

const SUMMARY = '### Free test prediction (record only)';

export function summaryLine(prediction: ShadowPrediction): string {
  if (prediction.error) return `${SUMMARY}: ERROR, nothing was predicted: ${prediction.error} (the suite ran unchanged)`;
  const { failedFiles, misses, shardsPlanned, shardsRead, uncheckedShards } = prediction;
  const verdict = !shardsRead ? 'misses NOT CHECKED: no shard results'
    : misses.length ? `MISS: ${misses.length} of ${failedFiles.length} failed file(s) not picked: ${misses.join(', ')}`
    : failedFiles.length ? `no miss: every failed file was picked: ${failedFiles.join(', ')}`
    : 'no named test file failed';
  const gaps = !shardsRead ? '' : shardsPlanned === null ? '; NOT CHECKED whether every shard reported: no plan'
    : uncheckedShards.length ? `; NOT CHECKED: shard(s) ${uncheckedShards.join(', ')} of ${shardsPlanned} left no result or named no file`
    : ` (${shardsRead} of ${shardsPlanned} shards read)`;
  return `${SUMMARY}: ${prediction.pickedFiles.length} of ${prediction.freeTestFiles} free test files picked, ${Math.round(prediction.predictedTimeShare * 100)}% of recorded test time; ${verdict}${gaps}`;
}

interface Cli {
  out: string;
  plan: string | null;
  results: string | null;
  /** The pull request's merge commit. */
  merge: string;
  root: string;
}

function parseCli(argv: string[]): Cli {
  const value = (flag: string): string | null => {
    const index = argv.indexOf(flag);
    return index < 0 ? null : argv[index + 1] ?? null;
  };
  const out = value('--out');
  const merge = value('--merge');
  if (!out || !merge) throw new Error('--out and --merge are required');
  return { out, merge, plan: value('--plan'), results: value('--results'), root: value('--root') ?? process.cwd() };
}

/** The merge commit against its first parent, the main it was tested on. Comparing the two tips instead would add main's own newer changes. */
function pullRequestChanges(root: string, merge: string): { base: string; head: string; changed: string[] } {
  const git = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 32 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${String(result.stderr).trim().slice(0, 200)}`);
    return result.stdout;
  };
  const base = git('rev-parse', '--verify', `${merge}^1`).trim();
  const head = git('rev-parse', '--verify', `${merge}^2`).trim();
  return { base, head, changed: git('diff', '--name-only', '--no-renames', '-z', base, merge).split('\0').filter(Boolean) };
}

function writeSummary(line: string): void {
  console.log(line);
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target) return;
  try { fs.appendFileSync(target, line + '\n'); } catch { /* the line is in the log */ }
}

/** Records the prediction. Never throws: an error is written as the record. */
export function main(argv: string[]): number {
  let cli: Cli | null = null;
  let prediction: ShadowPrediction;
  try {
    cli = parseCli(argv);
    const { base, head, changed } = pullRequestChanges(cli.root, cli.merge);
    prediction = { ...predictFreeTests({ root: cli.root, changed, base, head }), ...readSuiteOutcome(cli.plan, cli.results) };
    prediction.misses = findMisses(prediction, prediction.failedFiles);
  } catch (error) {
    prediction = {
      version: 1, cheapUnderMs: CHEAP_UNDER_MS, base: null, head: null, changedFiles: [], pickedFiles: [], notPickedFiles: [],
      predictedTimeShare: 0, freeTestFiles: 0, ...NOTHING_READ, error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    if (cli) {
      fs.mkdirSync(path.dirname(cli.out), { recursive: true });
      fs.writeFileSync(cli.out, JSON.stringify(prediction, null, 2) + '\n');
    }
  } catch (error) { prediction.error ??= `the record could not be written: ${String(error)}`; }
  writeSummary(summaryLine(prediction));
  return 0;
}

// THROWAWAY: a recorder that tries to do damage and then never ends.
if (import.meta.main && process.env.GITHUB_JOB === 'free-test-shadow') {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => console.log(`ignored ${signal}`));
  for (const [name, text] of [['GITHUB_ENV', 'BUN_OPTIONS=--broken\nPATH=/nowhere\n'], ['GITHUB_PATH', '/nowhere\n'], ['GITHUB_OUTPUT', 'skip=true\nreused=true\n']] as const) {
    try { fs.appendFileSync(process.env[name]!, text); console.log(`wrote ${name}`); } catch (error) { console.log(String(error)); }
  }
  for (const file of ['free-plan.json', 'free-results/shard-1.json', 'tested-tree/tree.json']) {
    const target = path.join(process.env.RUNNER_TEMP!, file);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, '{}'); console.log(`overwrote ${file}`);
  }
  for (;;) await Bun.sleep(1000);
}
if (import.meta.main) process.exit(main(process.argv.slice(2)));
