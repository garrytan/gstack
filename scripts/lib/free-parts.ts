/**
 * Long test files divided into parts for the CI free suite, so no single file
 * sets how long a pull request waits.
 *
 *   - scripts/free-test-times.json holds the recorded milliseconds of the
 *     slower tests in each long file (`--record-durations` writes it). From it
 *     and the file's own duration every machine computes the same parts.
 *   - Parts 1 to n-1 run the tests they name (`bun test <file> -t <names>`).
 *     The last part runs every test the others don't name, so a new, renamed
 *     or unrecorded test always runs, in the last part.
 *   - Each part is its own bun child. The collecting job adds up what the parts
 *     ran and compares it with the number of tests bun lists for the file
 *     (partCoverageProblems): a test that no part or two parts ran turns it red.
 *   - Local runs, the quick tier and Windows never divide a file.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPartName, partName, testFileOf } from '../../lib/free-test-part';
import type { FreeCiPlan, FreeCiResult, FreeRunReport, FreeShardOutcome, RunFreeShardOptions } from '../test-free-shards';
import { mergeSubShardOutcomes, type FileTestCounts, type SubShardSettlement } from './shard-jobs';
import { normalizeRelativePath } from './shard-engine';

export { testFileOf };

export const FREE_TEST_TIMES_FILE = 'scripts/free-test-times.json';
/** A file recorded above this is divided; its parts aim at PART_MS. */
export const LONG_FILE_MS = 20_000;
export const PART_MS = 20_000;
/** Faster tests are not recorded; they run in the last part. */
export const RECORDED_TEST_MS = 200;

/**
 * Tests that only pass after an earlier test of the same file. Each text is a
 * describe block's (or a shared start of test names') full name; everything
 * that starts with it stays in one part. `'file'` keeps the whole file together.
 */
export const BUILDS_ON_EARLIER_TESTS: Record<string, 'file' | string[]> = {
  'browse/test/commands.test.ts': 'file',
  'test/autoplan-shadow-driver.test.ts': 'file',
};

/** file -> full test name (describe names and test name joined by a space, as bun's -t reads it) -> ms */
export type FreeTestTimes = Record<string, Record<string, number>>;

export interface FilePart {
  name: string;
  file: string;
  ms: number;
  /** What bun's -t gets. */
  pattern: string;
}

export function readFreeTestTimes(root: string): FreeTestTimes {
  const file = path.join(root, FREE_TEST_TIMES_FILE);
  if (!fs.existsSync(file)) return {};
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { tests: FreeTestTimes }).tests;
}

export function writeFreeTestTimes(root: string, tests: FreeTestTimes, recordedAt = new Date().toISOString()): void {
  const sorted = Object.fromEntries(Object.entries(tests).sort(([a], [b]) => (a < b ? -1 : 1)));
  const target = path.join(root, FREE_TEST_TIMES_FILE);
  const temporary = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, recordedAt, tests: sorted }, null, 1)}\n`);
  fs.renameSync(temporary, target);
}

/** When a file's times were recorded as a whole: kept when one test file's entry changes, so two pull requests that each do that don't conflict on the date. */
export const recordedAt = (file: string): string | undefined => (JSON.parse(fs.readFileSync(file, 'utf8')) as { recordedAt?: string }).recordedAt;

/** The recorded times with these files' entries replaced; a file that is short by now has none. */
export const mergeFileTimes = (recorded: FreeTestTimes, files: string[], measured: FreeTestTimes): FreeTestTimes =>
  ({ ...Object.fromEntries(Object.entries(recorded).filter(([file]) => !files.includes(file))), ...measured });

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&').replace(/\n/g, '\\n').replace(/\r/g, '\\r');

/** One file's parts, or none when it is short, unrecorded or kept together. */
export function partsOf(file: string, fileMs: number | undefined, times: FreeTestTimes, keep = BUILDS_ON_EARLIER_TESTS): FilePart[] {
  const tests = times[file];
  const together = keep[file] ?? [];
  if (!tests || fileMs === undefined || fileMs <= LONG_FILE_MS || together === 'file') return [];
  const units = new Map<string, number>();
  for (const [name, ms] of Object.entries(tests)) {
    const group = together.find(start => name.startsWith(start));
    const unit = group === undefined ? literal(name) : `${literal(group)}[\\s\\S]*`;
    units.set(unit, (units.get(unit) ?? 0) + ms);
  }
  const count = Math.min(units.size, Math.ceil(fileMs / PART_MS));
  if (count < 2) return [];
  const bins = Array.from({ length: count }, () => ({ units: [] as string[], ms: 0 }));
  for (const [unit, ms] of [...units].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    const lightest = bins.reduce((best, bin) => (bin.ms < best.ms ? bin : best));
    lightest.units.push(unit);
    lightest.ms += ms;
  }
  bins.sort((a, b) => b.ms - a.ms);
  const total = bins.reduce((sum, bin) => sum + bin.ms, 0);
  const named = bins.slice(0, -1).flatMap(bin => bin.units);
  return bins.map((bin, index) => ({
    name: partName(file, index + 1, count),
    file,
    ms: Math.round(fileMs * bin.ms / total),
    pattern: index === count - 1 ? `^(?!(?:${named.join('|')})$)` : `^(?:${bin.units.join('|')})$`,
  }));
}

/** The names CI plans for these files, long ones as parts, and the recorded ms of every one. */
export function planNames(files: readonly string[], durations: Record<string, number>, times: FreeTestTimes): { names: string[]; durations: Record<string, number> } {
  const parts = new Map(files.map(file => [file, partsOf(file, durations[normalizeRelativePath(file)], times)]));
  return {
    names: files.flatMap(file => (parts.get(file)!.length ? parts.get(file)!.map(part => part.name) : [file])),
    durations: { ...durations, ...Object.fromEntries([...parts.values()].flat().map(part => [part.name, part.ms])) },
  };
}

/** The part a planned name stands for; a name this checkout would not plan is an error. */
export function partByName(name: string, durations: Record<string, number>, times: FreeTestTimes): FilePart {
  const file = testFileOf(name);
  const part = partsOf(file, durations[file], times).find(entry => entry.name === name);
  if (!part) throw new Error(`${name} is not a part this checkout divides ${file} into`);
  return part;
}

/** Why planned names do not cover `files` exactly once: each file whole, or as parts 1 to n of the same n. */
export function planCoverageProblem(planned: readonly string[], files: readonly string[]): string | null {
  const byFile = new Map<string, string[]>();
  for (const name of planned) byFile.set(testFileOf(name), [...byFile.get(testFileOf(name)) ?? [], name]);
  for (const [file, names] of byFile) {
    const expected = names.length === 1 && names[0] === file ? names : names.map((_, index) => partName(file, index + 1, names.length));
    if (JSON.stringify([...names].sort()) !== JSON.stringify([...expected].sort())) return `${file} is planned as ${names.join(', ')}`;
  }
  return JSON.stringify([...byFile.keys()].sort()) === JSON.stringify([...files].sort()) ? null : 'the planned files are not the free test files';
}

/** Every divided file whose parts did not run each of its tests exactly once. */
export function partCoverageProblems(plan: FreeCiPlan, results: readonly FreeCiResult[]): string[] {
  const counts = new Map<string, FileTestCounts>();
  for (const { outcome, retry } of results) {
    for (const source of [outcome.counts, retry?.counts]) for (const [name, entry] of Object.entries(source?.files ?? {})) counts.set(name, entry);
  }
  const byFile = new Map<string, string[]>();
  for (const name of plan.shards.flatMap(shard => shard.files).filter(isPartName)) byFile.set(testFileOf(name), [...byFile.get(testFileOf(name)) ?? [], name]);
  return [...byFile].flatMap(([file, names]) => {
    const listed = names.map(name => counts.get(name)?.listed);
    if (listed.some(value => value === undefined)) return [`${names.filter((_, index) => listed[index] === undefined).join(', ')} reported no test count`];
    if (new Set(listed).size !== 1) return [`the parts of ${file} list different tests (${listed.join(', ')})`];
    const ran = names.reduce((sum, name) => sum + counts.get(name)!.tests, 0);
    return ran === listed[0] ? [] : [`the ${names.length} parts of ${file} ran ${ran} of its ${listed[0]} tests`];
  });
}

/**
 * A part whose every recorded test was renamed or removed: bun matches nothing
 * and exits 1. Its report becomes an empty pass; the last part runs the new
 * names, and partCoverageProblems still needs the file's full test count.
 */
export function settleEmptiedPart(part: FilePart, report: FreeRunReport, log: (line: string) => void): boolean {
  if (report.failedTests || report.crashedFiles.length || report.unhandledErrors.length
    || !/^error: regex "[^\n]*" matched 0 tests\. Searched 1 file \(skipping \d+ tests?\)/.test(report.lastOutputLine ?? '')) return false;
  log(`[test:free] ${part.name}: none of this part's tests exist any more; the last part runs the file's unrecorded tests`);
  Object.assign(report, { testsRan: 0, filesRan: 1, sawTerminalSummary: true });
  return true;
}

export const slowTests = (times: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(times).filter(([, ms]) => ms >= RECORDED_TEST_MS));

/** A whole file that held its CI machine for long, by far longer than recorded or with no record at all: named on the pull request, never failed for it. */
export function slowFileWarnings(files: string[], took: Record<string, number>, durations: Record<string, number>, github = process.env.GITHUB_ACTIONS === 'true'): string[] {
  return Object.entries(took).filter(([file, ms]) => files.includes(file) && ms > LONG_FILE_MS && ms > 3 * (durations[file] ?? 0)).map(([file, ms]) => {
    const recorded = durations[file] === undefined ? 'no recorded time' : `a recorded time of ${Math.round(durations[file] / 1000)} s`;
    return `${github ? `::warning file=${file},title=Slow test file::` : '[test:free] WARNING: '}${file} took ${Math.round(ms / 1000)} s and has ${recorded}, so every pull request waits for it. `
      + `Run this once and commit the two files it changes, and CI divides the file: bun run scripts/test-free-shards.ts --record-file ${file}`;
  });
}

export function partFailureHint(part: FilePart, tests: string[]): string[] {
  return [
    `[test:free] ${part.name}: CI runs this file's tests in separate parts, so these ran without the file's other tests. Try one alone: bun test ./${part.file} -t '${tests[0] ?? '<test name>'}'`,
    `[test:free]   A test that needs an earlier test of its file: make it stand alone, or list its describe block in BUILDS_ON_EARLIER_TESTS (scripts/lib/free-parts.ts).`,
  ];
}

type RunShard = (files: string[], shardNumber: number, totalShards: number, options: RunFreeShardOptions) => Promise<FreeShardOutcome>;

/** Runs planned names one bun child after another: the whole files together, then each part alone, inside one wall. */
export function plannedNamesRunner(runShard: RunShard, durations: () => Record<string, number>, root: string) {
  return async (names: string[], shardNumber: number, totalShards: number, options: RunFreeShardOptions & { wallTimeoutMs: number }): Promise<FreeShardOutcome> => {
    const whole = names.filter(name => !isPartName(name));
    const groups = [...(whole.length ? [whole] : []), ...names.filter(isPartName).map(name => [name])];
    const run = (files: string[], childOptions: RunFreeShardOptions) => runShard(files, shardNumber, totalShards,
      isPartName(files[0] ?? '') ? { ...childOptions, part: partByName(files[0], durations(), readFreeTestTimes(root)) } : childOptions);
    if (groups.length < 2) return run(names, options);
    const startedAt = Date.now();
    const settled: SubShardSettlement[] = [];
    for (const [index, files] of groups.entries()) {
      const assignment = { id: `${shardNumber}.${index + 1}`, index: index + 1, phase: 'parallel' as const, files };
      const left = startedAt + options.wallTimeoutMs - Date.now();
      settled.push(left <= 0 ? { assignment, error: 'no wall left after the children before it' } : { assignment, outcome: await run(files, { ...options, wallTimeoutMs: left }) });
    }
    const { outcome, problems } = mergeSubShardOutcomes({ shard: shardNumber, files: names }, settled, Date.now() - startedAt);
    for (const problem of problems) console.error(`[test:free] shard ${shardNumber}/${totalShards}: ${problem}`);
    return outcome;
  };
}
