#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * test-before-push — run the free tests most likely to fail in CI, in about
 * ten minutes, so one push can carry every fix.
 *
 * It runs, in order:
 *   1. the test files named as arguments (the ones that failed last time); if
 *      any still fails, it stops there;
 *   2. the test-code type check and the quick subset;
 *   3. in the time left, the test files this branch changed, then the test
 *      files that name a file it changed, each group shortest first.
 *
 * It is feedback, not acceptance: nothing reads its result, and CI still runs
 * every test.
 *
 * Usage:
 *   bun run test:before-push                       # before a push
 *   bun run test:before-push test/a.test.ts ...    # after a red run
 *   bun run test:before-push --minutes 20          # allow more time
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { defaultBaseBranch } from '../lib/default-base';
import { spawnSync } from '../lib/spawn-sync';
import { installChildSignalForwarding } from './lib/shard-engine';
import { collectFreeTestFiles, fullSuiteJobs, loadFreeTestDurations, readFilesFrom, selectQuickFreeFiles } from './test-free-shards';

const ROOT = path.resolve(import.meta.dir, '..');
export const DEFAULT_MINUTES = 10;
/** For a test file with no recorded time: new files are often slow end-to-end tests. */
const UNRECORDED_MS = 15_000;
/** Slower test files take about this much longer than the quick ones' speed predicts, because they start more processes. */
const SLOW_FILE_FACTOR = 1.25;
/** A slow machine must not turn a healthy run into a timeout; each test keeps its own limit. */
const WALL_SECONDS = 20 * 60;
/** Too common to say which file a test means, so these match by path. */
const COMMON_NAMES = new Set(['SKILL.md', 'README.md', 'CLAUDE.md', 'AGENTS.md', 'DRIVER.md', 'VERSION', 'index', 'package.json', 'manifest.json']);

export interface StepResult { ok: boolean; output: string }
export type RunStep = (args: string[]) => Promise<StepResult>;

export function parseArgs(argv: string[]): { files: string[]; minutes: number } {
  const files: string[] = [];
  let minutes = DEFAULT_MINUTES;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--minutes') {
      minutes = Number(argv[i += 1]);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('--minutes needs a number above 0');
    } else if (argv[i].startsWith('-')) {
      throw new Error(`unknown option ${argv[i]}; usage: bun run test:before-push [--minutes <n>] [failed test files...]`);
    } else {
      files.push(argv[i].replace(/^\.\//, ''));
    }
  }
  return { files: [...new Set(files)], minutes };
}

/** Test files that name a changed file: by its name, or by its path when the name is a common one. */
export function filesNaming(changed: string[], tests: string[], read: (file: string) => string): string[] {
  const names = new Set<string>();
  for (const file of changed) {
    if (/\.test\.tsx?$/.test(file) || file.startsWith('changelog.d/')) continue;
    const bare = file.replace(/\.(ts|tmpl)$/, '');
    const name = path.posix.basename(bare);
    names.add(COMMON_NAMES.has(name) ? bare : name);
  }
  if (!names.size) return [];
  const pattern = new RegExp(`(?<!\\w)(?:${[...names].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?!\\w)`);
  return tests.filter(test => pattern.test(read(test)));
}

/**
 * Which files fit in the time left. `slowdown` is this machine's elapsed time
 * per recorded millisecond with every worker busy; one file has one worker, so
 * it can't finish faster than `jobs` times that.
 */
export function fitInTime(groups: string[][], durations: Record<string, number>, leftMs: number, slowdown: number, jobs: number): { run: string[]; left: string[] } {
  const cost = (file: string) => durations[file] ?? UNRECORDED_MS;
  const run: string[] = [];
  const left: string[] = [];
  let remaining = leftMs / slowdown;
  for (const group of groups) {
    for (const file of [...group].sort((a, b) => cost(a) - cost(b) || a.localeCompare(b))) {
      if (cost(file) <= remaining && cost(file) * jobs * slowdown <= leftMs) {
        remaining -= cost(file);
        run.push(file);
      } else {
        left.push(file);
      }
    }
  }
  return { run, left };
}

/** Committed, uncommitted and untracked files that differ from the base branch, or null when no base resolves. */
export function changedFiles(root: string): string[] | null {
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  };
  const { branch, remote } = defaultBaseBranch(root);
  const mergeBase = branch && git('merge-base', 'HEAD', `${remote ?? 'origin'}/${branch}`)?.trim();
  if (!mergeBase) return null;
  const tracked = git('diff', '--name-only', '--diff-filter=ACMR', '-z', mergeBase);
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z');
  if (tracked === null || untracked === null) return null;
  return [...new Set(`${tracked}${untracked}`.split('\0').filter(Boolean))];
}

export function failedFilesIn(output: string): string[] {
  return [...output.matchAll(/^\[test:free\] FAILED FILES: (.+)$/gm)].flatMap(match => match[1].split(' '));
}

/** This Bun goes first on PATH: tests that build their own PATH would otherwise find a version-picking wrapper that can't find Bun. */
const runStep: RunStep = args => new Promise((resolve, reject) => {
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` };
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'], detached: process.platform !== 'win32' });
  const forwarding = installChildSignalForwarding(child);
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk; process.stdout.write(chunk); });
  child.once('error', reject);
  child.once('close', code => { forwarding.dispose(); resolve({ ok: code === 0, output }); });
});

export interface Deps { run: RunStep; changed: () => string[] | null; free: string[]; durations: Record<string, number>; read: (file: string) => string; now: () => number; jobs: number; log: (line: string) => void }

export async function testBeforePush(argv: string[], deps: Deps): Promise<number> {
  const { files, minutes } = parseArgs(argv);
  const log = (line: string) => deps.log(`[before-push] ${line}`);
  const started = deps.now();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-before-push-'));
  const failed = new Set<string>();
  const problems: string[] = [];
  const runTests = async (label: string, args: string[]) => {
    const result = await deps.run([...bunIsolationArgs(), 'run', 'scripts/test-free-shards.ts', '--wall-timeout', String(WALL_SECONDS), ...args]);
    if (result.ok) return true;
    const named = failedFilesIn(result.output);
    named.forEach(file => failed.add(file));
    problems.push(`${label}: ${named.length ? `${named.length} test file(s) failed` : 'failed without naming a test file; read its log above'}`);
    return false;
  };
  const runList = (label: string, list: string[]) => {
    const file = path.join(scratch, 'files.txt');
    fs.writeFileSync(file, `${list.join('\n')}\n`);
    readFilesFrom(file, deps.free);
    log(`${label}: ${list.length} file(s)`);
    return runTests(label, ['--files-from', file]);
  };
  const finish = () => {
    if (!problems.length) return 0;
    for (const problem of problems) log(problem);
    if (failed.size) log(`fix them all, then run: bun run test:before-push ${[...failed].sort().join(' ')}`);
    return 1;
  };
  try {
    if (files.length && !await runList('files that failed last time', files)) return finish();

    if (!(await deps.run([...bunIsolationArgs(), 'run', 'typecheck:test'])).ok) problems.push('test-code type check: failed');
    const quick = selectQuickFreeFiles(deps.free, deps.durations);
    const quickStarted = deps.now();
    await runTests('quick tests', ['--quick']);
    const quickMs = deps.now() - quickStarted;

    const changed = deps.changed();
    if (!changed) {
      log('no base branch found, so only the quick tests ran; CI runs the rest');
      return finish();
    }
    const done = new Set([...quick, ...files]);
    const changedTests = deps.free.filter(file => changed.includes(file) && !done.has(file));
    changedTests.forEach(file => done.add(file));
    const naming = filesNaming(changed, deps.free.filter(file => !done.has(file)), deps.read);
    const slowdown = SLOW_FILE_FACTOR * quickMs / quick.reduce((sum, file) => sum + (deps.durations[file] ?? UNRECORDED_MS), 0);
    const { run, left } = fitInTime([changedTests, naming], deps.durations, minutes * 60_000 - (deps.now() - started), slowdown, deps.jobs);
    if (run.length) await runList('changed tests, and tests that name a changed file', run);
    const minutesTaken = ((deps.now() - started) / 60_000).toFixed(1);
    log(`took ${minutesTaken} of ${minutes} minutes; ran ${run.length} related test file(s) beyond the quick ones`);
    if (left.length) log(`left to CI, too slow for the time left: ${left.length} file(s), including ${left.slice(0, 5).join(' ')}`);
    return finish();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await testBeforePush(process.argv.slice(2), {
      run: runStep,
      changed: () => changedFiles(ROOT),
      free: collectFreeTestFiles(),
      durations: loadFreeTestDurations() ?? {},
      read: file => fs.readFileSync(path.join(ROOT, file), 'utf8'),
      now: Date.now,
      jobs: fullSuiteJobs(),
      log: line => console.log(line),
    });
  } catch (error) {
    console.error(`[before-push] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
