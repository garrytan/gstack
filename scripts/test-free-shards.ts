#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null
/**
 * test-free-shards — enumerate, shard, curate, and run the free test suite.
 *
 * Four jobs:
 *   1. Enumeration. Walk `browse/test/`, `test/`, `make-pdf/test/` and return
 *      every `*.test.{ts,tsx,js,jsx,mjs,cjs}` that isn't a paid-eval test.
 *   2. Sharding. Duration-pack local and isolated CI runs. Legacy --shard
 *      selection retains stable hash assignment.
 *   3. Curation (Windows-safe filter). Scan each test's content for POSIX-only
 *      patterns (`/bin/bash`, `sh -c`, raw `/tmp/`, `chmod`, `xargs`). Files
 *      that match are excluded from the Windows-safe subset — they would fail
 *      on `windows-latest` no matter how the runner shards them.
 *   4. Execution. Run `bun test` children through the shared shard engine
 *      (scripts/lib/shard-engine.ts runShardChild) and refuse to trust their
 *      exit code alone: every byte of output is classified strictly, so a child that exits 0 without bun's
 *      terminal summary (a mid-suite process.exit truncation), with `(fail)`
 *      result lines, or with fewer files run than planned is a FAILURE. An
 *      external wall-clock timeout SIGKILLs the child's process group and
 *      reports the shard as timed-out — distinct from failed.
 *
 * Execution strategy (decision ledger V3/D6 — evaluate the Bun built-in
 * first; probed 2026-08 on Bun 1.3.13):
 *   - Full-suite runs (`bun test` via package.json, `bun run test:free`) use
 *     N CONCURRENT SHARD PROCESSES, serial within each (the paid runner's
 *     model). A single `--parallel` invocation was probed and initially
 *     adopted, then abandoned: three distinct Bun 1.3.13 worker pathologies
 *     (segfault + crash-retry wedge, skipped-file hooks stalling a worker,
 *     spawn-heavy files hanging under load) each stalled the whole
 *     invocation, while process shards isolate any wedge to its own shard.
 *     Original --parallel probe results, kept for the record: it
 *     showed --parallel (a) prints the standard `Ran N tests across M files`
 *     terminal summary, (b) exits non-zero when any file fails, (c) runs each
 *     file in its own worker process (distinct pids, no shared globals), and
 *     (d) converts a mid-suite process.exit(0) — which silently truncates a
 *     serial run at exit 0 — into a per-file `(crashed: exited)` failure with
 *     a complete summary and exit 1. Strictly SAFER than the serial path and
 *     ~2x faster on a 6-file probe (0.22s -> 0.11s wall, 280% CPU); the win
 *     grows with suite size since the serial suite measured 454s.
 *   - Legacy runs (`--shards M --shard i`) keep the hash-partitioned
 *     one-child-per-shard path. Cross-runner partitioning must be
 *     deterministic and per-file stable, so bun's own `--shard=M/N`
 *     (round-robin over sorted paths — every assignment shifts when a file
 *     lands) is not used, and there are no static per-file weight lists.
 *     Shard indices are STABLE: assignFilesToShards never renumbers on
 *     occupancy, and an empty shard is a fast no-op success.
 *
 * Adapted from the McGluut/gstack fork's test-free-shards.ts (190 LOC). The
 * Windows-safe filter is upstream-original — codex flagged that sharding alone
 * doesn't fix POSIX-bound tests, so we curate the subset that actually runs
 * on the windows-latest CI job.
 *
 * Output contract (v1.66): the full child stream ALWAYS lands in a per-run
 * private log under .context/free-test-logs (path printed at start and in the
 * epilogue). The console is quiet by default — only the runner's own
 * [test:free] lines, `(fail)` result lines, bun error/crash markers
 * (`error:`, `panic:`, `crashed`, `Unhandled error`), and the terminal
 * `Ran N tests across M files` summary reach it; `--verbose` restores full
 * forwarding. After every run a stable epilogue names the failing tests
 * (attributed to files via bun's `path/to/file.test.ts:` chunk headers),
 * crashed+retried workers, and — on a wall-timeout kill — the wedge-suspect
 * files. The strict classifier consumes the FULL stream regardless of what
 * the console shows.
 *
 * Exit codes: 0 pass, 1 fail, 124 wall-clock timeout.
 *
 * Usage:
 *   bun run scripts/test-free-shards.ts                            # full suite, N concurrent shard processes
 *   bun run scripts/test-free-shards.ts --list                     # show all
 *   bun run scripts/test-free-shards.ts --windows-only --list      # show curated
 *   bun run scripts/test-free-shards.ts --windows-only             # run curated
 *   bun run scripts/test-free-shards.ts --shards 4 --shard 1       # one shard (CI matrix)
 *   bun run scripts/test-free-shards.ts --wall-timeout 600         # override the kill deadline
 *   bun run scripts/test-free-shards.ts --verbose                  # forward the full child stream
 *   bun run scripts/test-free-shards.ts --quick                    # explicit fast subset, not acceptance
 *   bun run scripts/test-free-shards.ts --files-from list.txt      # exactly these planned files (one per line)
 *   bun run scripts/test-free-shards.ts --record-file test/x.test.ts  # time one new or slower file, so CI can divide it
 *   bun run scripts/test-free-shards.ts --attribute-home           # name real-home writers: each file alone, private HOME
 *   bun run scripts/test-free-shards.ts --ci-plan plan.json --shards 20
 *   bun run scripts/test-free-shards.ts --ci-run plan.json --shard 1 --result result.json
 *   bun run scripts/test-free-shards.ts --windows-only --ci-plan plan.json --shards 8 --shard-budget-seconds 720
 *       # --shards becomes a floor: the Windows plan adds shards, up to twice it, until every
 *       # shard predicts at most 720 s, and fails past that (GST-3440).
 *   bun run scripts/test-free-shards.ts --ci-plan plan.json --shards 20 --shard-jobs 2
 *       # the plan stores a per-shard k: min(k, the shard's files that may run in parallel),
 *       # kept only when above 1, so the exclusive TREE_MUTATING shard stays one child.
 *   bun run scripts/test-free-shards.ts --ci-run plan.json --shard 1 --result result.json --jobs 4
 *       # k sub-shards side by side inside one CI job (default: the plan's per-shard k, else 1 =
 *       # one child, today's behavior; scripts/lib/shard-jobs.ts). --jobs applies only to
 *       # --ci-run and overrides the plan: a positive whole number up to the shard's file count,
 *       # else FREE_JOBS_INVALID. --ci-verify requires every result to have run at the plan's k.
 *       # GSTACK_FREE_JOBS sets the local full-suite process count and never changes --ci-run.
 *   bun run scripts/test-free-shards.ts --ci-run plan.json --shard 1 --result result.json --junit-dir junit/
 *       # also keep each child's bun JUnit report (every sub-shard and the flaky retry) in junit/;
 *       # optional caller-requested XML output. Verdicts never read them.
 *   bun run scripts/test-free-shards.ts --ci-verify plan.json --results results/
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { StringDecoder } from 'node:string_decoder';
import { createHash, randomUUID } from 'node:crypto';
import { isPaidTestFile } from '../test/helpers/paid-test-set';
import { resolveStateRoot } from '../lib/state-root';
import { attributeFreeHomeWriters, guardFreeHome, sharedFreeHome, type FreeHomeGuardFactory } from './lib/free-home-guard';
import { appendStepSummary, ciHealthSummary, SEED_REFRESH_COMMAND, unseededWarning, windowsCurationLine } from './lib/free-ci-health';
import { FREE_TEST_TIMES_FILE, LONG_FILE_MS, mergeFileTimes, partCoverageProblems, partFailureHint, planCoverageProblem, planNames, plannedNamesRunner, readFreeTestTimes, recordedAt, settleEmptiedPart, slowFileWarnings, slowTests, testFileOf, writeFreeTestTimes, type FilePart, type FreeTestTimes } from './lib/free-parts';
import { curateWindowsSafe, type CurationResult } from './lib/windows-curation';
import {
  assertSoloSeedSample, ciRunContext, junitFileTimes, junitTestTimes, p99DurationFallback, packShardsByDurationStratified, parseJobsFlag, parseJunitCounts, plannedShardJobs,
  plannedShardJobsProblem, readJunitReport, rejectJobsWithoutCiRun, rejectShardJobsWithoutCiPlan, runCiShard, SLOW_UNDER_LOAD, subShardRecordProblems,
  validateJobsForShard, type PackedShards, type ShardTestCounts, type SubShardRecord,
} from './lib/shard-jobs';
export { curateWindowsSafe, detectWindowsFragility, KNOWN_WINDOWS_INCOMPATIBLE, type CurationResult } from './lib/windows-curation';
import {
  BunTestOutputClassifier,
  createShardSandbox,
  exactTestFileSelectors,
  forEachFileAlone,
  isTerminationRequested,
  killProcessGroup,
  BunFailureSummaryParser,
  nextShardLogPath,
  openShardLog,
  parseBunFailureResult,
  parseCliFlags,
  normalizeRelativePath,
  readDurationSeed,
  runShardChild,
  strictShardStatus,
  stripAnsiLine,
  writeDurationSeed,
  zeroExecutionVerdict,
  type LanePolicy,
  type ShardChildResult,
} from './lib/shard-engine';
export { normalizeRelativePath } from './lib/shard-engine';

/**
 * Free-lane classification policy. Seeds accept zero-duration files (fast
 * files are real measurements). A shard with zero executed tests passes when
 * bun's summary still counted every planned file; missing or short file
 * counts already fail through the strict verdict.
 */
export const FREE_LANE_POLICY: LanePolicy = {
  acceptsSeedDuration: (ms) => ms >= 0,
  zeroExecution: () => 'passed',
};

const ROOT = path.resolve(import.meta.dir, '..');
// design/test was silently absent from BOTH the package.json test script and
// this list — design tests (including a teardown bomb) never ran in any CI
// or local free run. Keep the two lists in sync. This list is the single
// source of truth for free-suite roots: package.json's `test` script routes
// through this runner rather than passing its own directory globs.
export const TEST_ROOTS = [
  'browse/test',
  'test',
  'make-pdf/test',
  'design/test',
  // v1.65 orphan wire-in (decision D3a): these ran under NO script or CI —
  // written coverage that caught nothing. All were green on arrival.
  'ios-qa/daemon/test',
  'ios-qa/scripts',
  'browser-skills',
  'crew/test',
] as const;
const TEST_FILE_REGEX = /\.test\.(?:[cm]?[jt]s|tsx|jsx)$/;

export const DEFAULT_SHARD_COUNT = 20;
// Per-test timeout passed to `bun test --timeout`. 30s matches what
// package.json's `test` script used before it was repointed at this runner —
// the runner is now the single owner of that semantic.
export const FREE_TEST_TIMEOUT_MS = 30_000;
// External wall-clock deadline per spawned child (whole shard or the single
// full-suite --parallel invocation). A wedged child — a spinning main thread
// no in-process --timeout timer can interrupt — is SIGKILLed at the group
// level and reported 'timed-out', distinct from 'failed'.
// ~3.5x the observed full-suite wall (~100-160s). A wedged run should be
// killed-and-diagnosed (the epilogue prints the in-flight suspects) in
// minutes, not sat out — 15min of silence was pure diagnosis latency.
// Override per run with --wall-timeout <secs>.
export const DEFAULT_WALL_TIMEOUT_MS = 6 * 60_000;
/**
 * Full-suite shards scale their wall deadline with shard size:
 * max(DEFAULT_WALL_TIMEOUT_MS, files × PER_FILE_WALL_MS). The 6-min floor
 * keeps wedge diagnosis fast on a typical ~70-file local shard, while a
 * low-core machine (jobs=1 → the whole suite in one shard) or the Windows
 * lane (~130 files/shard) gets proportional headroom instead of a false
 * timed-out kill of a healthy run. Explicit --wall-timeout disables scaling.
 */
export const PER_FILE_WALL_MS = 5_000;
export function wallTimeoutForShard(fileCount: number, baseMs = DEFAULT_WALL_TIMEOUT_MS): number {
  return Math.max(baseMs, fileCount * PER_FILE_WALL_MS);
}

/**
 * Wall for a duration-packed shard. The count heuristic above assumes count
 * approximates cost; LPT packing breaks that BY DESIGN (a shard may hold six
 * slow Playwright files), so packed shards get max(base, predicted x 3) —
 * generous against seed drift, still bounded.
 */
export function wallTimeoutForPackedShard(predictedMs: number, baseMs = DEFAULT_WALL_TIMEOUT_MS, fileCount = 0): number {
  // Predictions transfer badly across machines: the committed duration seed
  // is recorded on fast CI, and a syscall-supervised sandbox replays those
  // files 2-4x slower (observed: a 253-file shard predicted ~242s wall-killed
  // at its 725s predicted-x3 wall while genuinely still progressing). The
  // packed wall may therefore be LOOSER than the count heuristic, never
  // tighter — it keeps the per-file floor the runner has always guaranteed.
  return Math.max(baseMs, Math.ceil(predictedMs * 3), fileCount * PER_FILE_WALL_MS);
}
/** The flaky-retry pass re-runs at most this many failing files, once, serially, in the same CI step. */
export const FLAKY_RETRY_CAP = 5;
/** No free-suite GitHub job gets a longer timeout; a plan whose shard would need more fails instead. */
export const MAX_CI_JOB_TIMEOUT_MINUTES = 90;
/**
 * The GitHub job timeout for one planned CI shard (#3850): the wall --ci-run
 * gives the shard, plus the flaky-retry pass's wall, plus the job's measured
 * setup and teardown. GitHub must never kill the job before the runner can
 * name a hung file and retry it; that kill uploads no result.
 */
export function ciShardJobTimeoutMinutes(shard: { shard: number; files: string[]; predictedMs: number }, setupSeconds: number): number {
  const runnerMs = wallTimeoutForPackedShard(shard.predictedMs, DEFAULT_WALL_TIMEOUT_MS, shard.files.length) + wallTimeoutForShard(FLAKY_RETRY_CAP);
  const minutes = Math.ceil((runnerMs / 1000 + setupSeconds) / 60);
  if (minutes > MAX_CI_JOB_TIMEOUT_MINUTES) {
    throw new Error(`FREE_JOB_TIMEOUT_OVER_CAP: CI shard ${shard.shard} needs a ${minutes}-minute job (runner wall plus retry plus ${setupSeconds} s setup), over the ${MAX_CI_JOB_TIMEOUT_MINUTES}-minute cap; plan more shards or a higher --shard-jobs instead of a longer job`);
  }
  return minutes;
}
/**
 * Full-suite parallelism: use all available CPUs, with a floor of one and a
 * per-platform cap (maxFullSuiteJobs). Shards stay serial internally; separate
 * shard processes can overlap subprocess and I/O waits without a fixed CPU
 * reserve. Prefer availableParallelism() to honor CPU affinity (Bun also
 * honors a container's cgroup CPU quota there), falling back to cpus() on
 * runtimes without it. macOS and Windows keep the cap of 6: beyond that,
 * playwright-heavy shards contended on browser launches in the original
 * M-series measurement. Linux caps at 16: on a 16-vCPU Ubicloud VM with the
 * CI lane's environment (2026-09-28), 16 shards ran the complete suite in
 * 137s versus 327s for 6. More shards are not a guaranteed speedup; compare
 * complete-suite runs before raising either cap.
 *
 * GSTACK_FREE_JOBS overrides the computed count (the free runner's analogue
 * of the paid runner's EVALS_JOBS). Exists for syscall-supervised sandboxes:
 * on Vercel sandboxes, PID 1 (sandbox-init) installs a seccomp filter whose
 * user-space supervisor saturates under ~6 concurrent bun+playwright shards
 * and starts returning EACCES from plain file syscalls (measured: 200/200
 * `git init` probes in fresh mktemp dirs fail with
 * "Cannot access work tree: Permission denied" while the suite runs, 0/200
 * when idle — access(dir, X_OK) = EACCES under strace). Fewer shards keep
 * the supervisor inside its budget. Not clamped by maxFullSuiteJobs so a
 * beefy box can also raise it deliberately.
 */
export const MAX_FULL_SUITE_JOBS = 6;
export const MAX_LINUX_FULL_SUITE_JOBS = 16;

export function maxFullSuiteJobs(platform: NodeJS.Platform = process.platform): number {
  return platform === 'linux' ? MAX_LINUX_FULL_SUITE_JOBS : MAX_FULL_SUITE_JOBS;
}

export function fullSuiteJobs(platform: NodeJS.Platform = process.platform): number {
  const raw = process.env.GSTACK_FREE_JOBS;
  if (raw !== undefined && raw !== '') {
    // Strict digits-only: parseInt would silently truncate "2abc" -> 2 and
    // "3.7" -> 3, defeating the loud-failure contract the error text claims.
    if (!/^\d+$/.test(raw.trim()) || Number.parseInt(raw, 10) <= 0) {
      throw new Error(`GSTACK_FREE_JOBS must be a positive integer, got: ${raw}`);
    }
    return Number.parseInt(raw, 10);
  }
  const availableCpus = os.availableParallelism?.() ?? os.cpus().length;
  return Math.max(1, Math.min(maxFullSuiteJobs(platform), availableCpus));
}

/**
 * Exclusive host-state fixtures: run in ONE serial shard AFTER the parallel
 * shards. The public name is retained for callers of the original tree-write
 * classification. Entries need a concrete shared-state hazard that fixture
 * directories cannot isolate, such as host-wide procfs visibility.
 * Keys are pinned against the live file census by test-free-shards.test.ts —
 * a renamed file fails the suite instead of silently dropping serialization.
 */
export const TREE_MUTATING: Record<string, string> = {
  'test/bootstrap-retention.test.ts': 'Creates nondumpable same-UID processes visible to every host procfs census; must not overlap other native-retention fixtures.',
};

export function isFreeTestFile(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath);
  if (!TEST_FILE_REGEX.test(normalized)) return false;
  return !isPaidTestFile(normalized);
}

function walkTestFiles(dirPath: string): string[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTestFiles(fullPath));
      continue;
    }
    if (TEST_FILE_REGEX.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

export function collectFreeTestFiles(rootDir = ROOT): string[] {
  const discovered = new Set<string>();
  for (const testRoot of TEST_ROOTS) {
    const absoluteRoot = path.join(rootDir, testRoot);
    if (!fs.existsSync(absoluteRoot)) continue;
    for (const fullPath of walkTestFiles(absoluteRoot)) {
      const relativePath = normalizeRelativePath(path.relative(rootDir, fullPath));
      if (isFreeTestFile(relativePath)) {
        discovered.add(relativePath);
      }
    }
  }
  return [...discovered].sort();
}

export function stableHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Hash-partition files across EXACTLY shardCount shards. Empty shards are
 * preserved: a file's shard index is a pure function of its own path and the
 * shard count, never of which other files happen to exist. A CI matrix keys
 * runners off the index, so filtering empty shards (the old behavior) would
 * renumber every later shard whenever occupancy shifted — runner 3 silently
 * running shard 4's files. An empty shard is instead a fast no-op success at
 * run time.
 */
export function assignFilesToShards(files: string[], shardCount: number): string[][] {
  if (!Number.isInteger(shardCount) || shardCount <= 0) {
    throw new Error(`Shard count must be a positive integer. Received: ${shardCount}`);
  }

  const shards = Array.from({ length: shardCount }, () => [] as string[]);
  for (const file of files) {
    const shardIndex = stableHash(file) % shardCount;
    shards[shardIndex].push(file);
  }

  return shards.map(filesInShard => filesInShard.sort());
}

// ─── Duration-aware packing (local full suite and explicit CI plans) ───────
// Hash sharding balances file COUNTS (~1.15x spread) but not cost: the 15
// Playwright-launching files land 4/3/4/1/2/1 across 6 shards, giving a
// measured 28s–97s shard spread and ~40s of idle tail on every run. LPT
// packing over recorded per-file durations reclaims most of it. The `--shard`
// legacy path is deliberately untouched — its contract is stable indices
// via assignFilesToShards/stableHash (empty shards no-op; see above).
//
// One store, no overlay: durations come from the committed seed
// (scripts/free-test-durations.json), refreshed occasionally via
// `--record-durations` (each file timed in its own child — exact, and immune
// to bun's stream buffering, where silent passers print no header to
// timestamp). GSTACK_FREE_TEST_DURATIONS overrides the path for experiments.
// The seed is a HINT, not a contract: missing file → hash-shard fallback;
// unknown file → 99th-percentile pessimism (placed early by LPT, so one slow
// new file cannot hide inside a full shard). CI shares one plan rather than independently recomputing it.

export const FREE_TEST_DURATIONS_FILE = 'scripts/free-test-durations.json';

export function loadFreeTestDurations(rootDir = ROOT): Record<string, number> | null {
  const file = process.env.GSTACK_FREE_TEST_DURATIONS
    ?? path.join(rootDir, FREE_TEST_DURATIONS_FILE);
  const seed = readDurationSeed(file, FREE_LANE_POLICY.acceptsSeedDuration);
  // No seed — hash sharding, silently (fresh checkouts are normal).
  if (seed.status === 'missing') return null;
  if (seed.status === 'corrupt') {
    // A corrupt seed (bad merge) must cost a warning, never the suite.
    console.error(`[test:free] WARNING: corrupt durations seed ${file} (${seed.error.message}) — falling back to hash sharding`);
    return null;
  }
  return Object.keys(seed.durations).length === 0 ? null : seed.durations;
}

export const WINDOWS_FREE_TEST_DURATIONS_FILE = 'scripts/free-test-durations-windows.json';

/**
 * Windows plans pack by Windows-recorded time. A file the Windows seed lacks
 * falls back to its Linux time instead of the Windows 99th percentile (161 s),
 * which once packed 27 such files as phantom load and left one shard with
 * 946 s of real Windows work against a 900 s job (GST-3440).
 */
export function loadWindowsFreeTestDurations(rootDir = ROOT): Record<string, number> {
  const read = (file: string) => {
    const seed = readDurationSeed(path.join(rootDir, file), FREE_LANE_POLICY.acceptsSeedDuration);
    if (seed.status === 'corrupt') console.error(`[test:free] WARNING: corrupt durations seed ${file} (${seed.error.message})`);
    return seed.status === 'ok' ? seed.durations : {};
  };
  return { ...read(FREE_TEST_DURATIONS_FILE), ...read(WINDOWS_FREE_TEST_DURATIONS_FILE) };
}

export type { PackedShards };

/** Duration-aware LPT bin packing; delegates to shard-jobs.ts. */
export function packShardsByDuration(
  files: string[],
  shardCount: number,
  durations: Record<string, number>,
  fallbackMs?: number,
  stratifyUnseeded = true,
): PackedShards {
  return packShardsByDurationStratified(files, shardCount, durations, fallbackMs, stratifyUnseeded);
}

/**
 * Files missing from the duration seed are packed at the 99th percentile;
 * name them (on stderr: --ci-plan's stdout is the CI matrix), and past the
 * unseeded limit also warn in the job summary with the refresh command.
 */
export function unseededFreeFiles(files: string[], durations: Record<string, number>): string[] {
  return files.filter((f) => durations[normalizeRelativePath(f)] === undefined);
}

function warnUnseededFreeFiles(files: string[], durations: Record<string, number>): void {
  const unseeded = unseededFreeFiles(files, durations);
  if (unseeded.length === 0) return;
  const shown = unseeded.slice(0, 5).join(', ') + (unseeded.length > 5 ? `, +${unseeded.length - 5} more` : '');
  console.error(`[test:free] ${unseeded.length} file(s) have no recorded duration and are packed at the 99th-percentile estimate: ${shown}.`
    + ` Refresh scripts/free-test-durations.json with \`${SEED_REFRESH_COMMAND}\`.`);
  const warning = unseededWarning(unseeded);
  if (warning) {
    console.error(`[test:free] ${warning}`);
    appendStepSummary(warning);
  }
}

export interface FreeCiPlan {
  version: 1;
  revision: string;
  id: string;
  /** `jobs` is the shard's k from --shard-jobs, present only when above 1. */
  shards: Array<{ shard: number; files: string[]; predictedMs: number; jobs?: number }>;
}

/** Files that run in the trailing serial sub-shard under k > 1, never beside another child. */
const runsSerialUnderJobs = (name: string) => testFileOf(name) in TREE_MUTATING || testFileOf(name) in SLOW_UNDER_LOAD;

const planDigest = (plan: Omit<FreeCiPlan, 'id'>): string =>
  createHash('sha256').update(JSON.stringify(plan)).digest('hex');

/**
 * The largest packed prediction whose CI job still fits MAX_CI_JOB_TIMEOUT_MINUTES
 * (inverse of ciShardJobTimeoutMinutes's prediction term).
 */
export function maxPredictedMsUnderJobCap(setupSeconds: number): number {
  return Math.floor(((MAX_CI_JOB_TIMEOUT_MINUTES * 60 - setupSeconds) * 1000 - wallTimeoutForShard(FLAKY_RETRY_CAP)) / 3);
}

/**
 * One immutable plan is shared by isolated CI machines; never repack per job.
 * With setupSeconds (--ci-plan --job-setup-seconds), a shard whose 99th-percentile
 * estimates for unseeded files would push its job past the cap has its prediction
 * cut back to the cap (GST-2193): a stale seed lengthens the job up to the cap and
 * never fails the plan. Recorded durations are never cut, so a shard whose seeded
 * files alone pass the cap still fails it.
 */
export function createFreeCiPlan(files: string[], count: number, durations: Record<string, number>, revision: string, shardJobs = 1, setupSeconds?: number, stratifyUnseeded = true): FreeCiPlan {
  const readers = files.filter(file => !(testFileOf(file) in TREE_MUTATING));
  const exclusive = files.filter(file => testFileOf(file) in TREE_MUTATING).sort();
  const packed = packShardsByDuration(readers, count, durations, undefined, stratifyUnseeded);
  const planned = packed.shards.map((files, index) => ({ files, predictedMs: packed.predictedMs[index] }));
  if (exclusive.length) planned.push({ files: exclusive, predictedMs: exclusive.reduce((ms, file) => ms + (durations[file] ?? 0), 0) });
  const limitMs = setupSeconds === undefined ? Infinity : maxPredictedMsUnderJobCap(setupSeconds);
  const seededMs = (shardFiles: string[]) => shardFiles.reduce((ms, file) => ms + (durations[normalizeRelativePath(file)] ?? 0), 0);
  const shards = planned.map(({ files, predictedMs }, index) => {
    const jobs = plannedShardJobs(files, shardJobs, runsSerialUnderJobs);
    const capped = predictedMs > limitMs && seededMs(files) <= limitMs ? limitMs : predictedMs;
    return { shard: index + 1, files, predictedMs: capped, ...(jobs ? { jobs } : {}) };
  });
  const body = { version: 1 as const, revision, shards };
  return { ...body, id: planDigest(body) };
}

/**
 * The Windows plan with the fewest shards, from `minimum` up to twice it, whose
 * every shard predicts at most `budgetMs` (--shard-budget-seconds). Needing more
 * than that means a stale Windows seed, so the plan fails instead of growing further.
 */
export function createWindowsCiPlan(files: string[], minimum: number, budgetMs: number, durations: Record<string, number>, revision: string, shardJobs = 1): FreeCiPlan {
  for (let count = minimum; count <= minimum * 2; count += 1) {
    // Joint LPT lets unseeded p99 estimates displace seeded work under hard budget caps.
    const plan = createFreeCiPlan(files, count, durations, revision, shardJobs, undefined, false);
    if (plan.shards.every(shard => shard.predictedMs <= budgetMs)) return plan;
  }
  throw new Error(`No Windows plan of ${minimum} to ${minimum * 2} shards keeps every shard within ${budgetMs / 1000} s.`
    + ` Refresh ${WINDOWS_FREE_TEST_DURATIONS_FILE} with a record_durations dispatch of windows-free-tests.yml.`);
}

/**
 * --ci-plan's stdout, the GitHub matrix. With --job-setup-seconds each entry
 * carries the shard's job timeout (ciShardJobTimeoutMinutes); without it, the
 * bare shard list the Windows lane reads.
 */
export function ciPlanMatrix(plan: FreeCiPlan, setupSeconds?: number): { shard: number[] } | { include: Array<{ shard: number; timeout_minutes: number }> } {
  if (setupSeconds === undefined) return { shard: plan.shards.map(shard => shard.shard) };
  return { include: plan.shards.map(shard => ({ shard: shard.shard, timeout_minutes: ciShardJobTimeoutMinutes(shard, setupSeconds) })) };
}

export function validateFreeCiPlan(plan: FreeCiPlan, files: string[], revision: string): void {
  const { id, version, shards } = plan;
  if (version !== 1 || plan.revision !== revision || !Array.isArray(shards) || !shards.length
    || id !== planDigest({ version, revision: plan.revision, shards })) throw new Error('CI plan identity or revision mismatch');
  if (shards.some((shard, index) => shard.shard !== index + 1 || !Array.isArray(shard.files)
    || !Number.isFinite(shard.predictedMs) || shard.predictedMs < 0)) throw new Error('Invalid CI shard plan');
  const jobsProblems = shards.map(shard => plannedShardJobsProblem(shard, runsSerialUnderJobs)).filter(Boolean);
  if (jobsProblems.length) throw new Error(`Invalid CI shard plan: ${jobsProblems.join('; ')}`);
  const planned = shards.flatMap(shard => shard.files).sort();
  const coverage = planCoverageProblem(planned, files);
  if (coverage) throw new Error(`CI plan must cover every free file exactly once: ${coverage}`);
}

export interface FreeCiResult {
  planId: string;
  revision: string;
  outcome: FreeShardOutcome;
  retry: FreeShardOutcome | null;
  /** Present only at --jobs k > 1: k and one record per sub-shard. */
  jobs?: number;
  subShards?: SubShardRecord[];
}

/** Preserve the full-suite retry cap across independently running CI jobs. */
export function eligibleFreeRetryFiles(outcomes: FreeShardOutcome[]): string[] | null {
  if (!outcomes.every(outcome => hasScopedFailureAttribution(outcome) && (outcome.status === 'passed'
    || (outcome.status === 'failed' && outcome.failingFiles.length > 0 && outcome.unattributedFailures === 0)))) return null;
  const files = [...new Set(outcomes.flatMap(outcome => outcome.failingFiles))];
  return files.length > 0 && files.length <= 5 ? files : null;
}

function hasScopedFailureAttribution(outcome: FreeShardOutcome): boolean {
  return new Set(outcome.failingFiles).size === outcome.failingFiles.length
    && outcome.failingFiles.every(file => outcome.files.includes(file));
}

export function verifyFreeCiResults(plan: FreeCiPlan, results: FreeCiResult[]): void {
  if (results.length !== plan.shards.length) throw new Error('Missing or duplicate CI shard results');
  const seen = new Set<number>();
  for (const result of results) {
    const outcome = result.outcome;
    const shard = plan.shards[outcome.shard - 1];
    if (result.planId !== plan.id || result.revision !== plan.revision || !shard || seen.has(outcome.shard)
      || JSON.stringify(outcome.files) !== JSON.stringify(shard.files)) throw new Error('CI result identity, shard or file coverage mismatch');
    seen.add(outcome.shard);
    if (!hasCompleteCiSummary(outcome)) throw new Error('Missing or incomplete CI execution summary');
    const subShardProblems = subShardRecordProblems(result);
    if (subShardProblems.length) throw new Error(`CI shard ${outcome.shard} sub-shards rejected: ${subShardProblems.join('; ')}`);
    if ((result.jobs ?? 1) !== (shard.jobs ?? 1)) throw new Error(`CI shard ${outcome.shard} ran at --jobs ${result.jobs ?? 1}; the plan says ${shard.jobs ?? 1}`);
    if (outcome.status === 'passed') {
      if (outcome.exitCode !== 0 || outcome.failingFiles.length || outcome.unattributedFailures || result.retry) throw new Error('Inconsistent passing CI result');
    } else {
      const retryFiles = eligibleFreeRetryFiles([outcome]);
      const retry = result.retry;
      if (!retryFiles || !retry || retry.status !== 'passed' || retry.exitCode !== 0
        || retry.failingFiles.length || retry.unattributedFailures
        || !hasCompleteCiSummary(retry)
        || JSON.stringify([...retry.files].sort()) !== JSON.stringify(retryFiles.sort())) throw new Error('Failed or incomplete CI shard');
    }
  }
  if (results.some(result => result.retry) && !eligibleFreeRetryFiles(results.map(result => result.outcome))) {
    throw new Error('CI retries exceed the full-suite attribution or five-file limit');
  }
  const uncovered = partCoverageProblems(plan, results);
  if (uncovered.length) throw new Error(`Divided test files did not run every test exactly once: ${uncovered.join('; ')}`);
}

function hasCompleteCiSummary(outcome: FreeShardOutcome): boolean {
  const summary = outcome.summary;
  if (!summary || !Number.isInteger(summary.testsRan) || summary.testsRan! < 0
    || summary.filesRan !== outcome.files.length) return false;
  // Empty assigned shards deliberately do not launch Bun or invent a summary.
  return outcome.files.length === 0
    ? summary.testsRan === 0 && summary.sawTerminalSummary === false
    : summary.sawTerminalSummary === true;
}

export const QUICK_CORE = [
  'test/strict-output.test.ts', 'test/gen-skill-docs.test.ts',
  'test/skill-check-driver.test.ts',
  'test/qa-functional-observer-atomic.test.ts',
  'test/test-free-shards-capture.test.ts',
];

export function selectQuickFreeFiles(files: string[], durations: Record<string, number>): string[] {
  return files.filter(file => isFreeTestFile(file)
    && (QUICK_CORE.includes(file) || (durations[file] !== undefined && durations[file] <= 2_000)));
}

export interface BuildShardArgsOptions {
  rootDir?: string;
}

export function buildShardArgs(files: string[], options: BuildShardArgsOptions = {}): string[] {
  // Exact absolute selectors: bun treats positional test paths as substring
  // filters, so a relative `test/x.test.ts` would ALSO select
  // `browse/test/x.test.ts` — shard bleed that double-runs files.
  const selectors = exactTestFileSelectors(files, options.rootDir ?? ROOT);
  return ['test', ...selectors, `--timeout=${FREE_TEST_TIMEOUT_MS}`, '--max-concurrency=1'];
}

type CliOptions = {
  dryRun: boolean;
  listOnly: boolean;
  recordDurations: boolean;
  windowsOnly: boolean;
  verbose: boolean;
  shardCount: number;
  shardIndex: number | null;
  wallTimeoutMs: number;
  /** True when --wall-timeout was passed explicitly; full-suite mode only auto-scales the default. */
  wallTimeoutExplicit: boolean;
  quick: boolean;
  attributeHome: boolean;
  ciPlan: string | null;
  ciRun: string | null;
  ciVerify: string | null;
  result: string | null;
  results: string | null;
  filesFrom: string | null; recordFile?: string;
  /** Set only by --junit-dir (with --ci-run): where each child's JUnit report is kept. */
  junitDir?: string;
  /** Set only by --jobs (with --ci-run); absent means the plan's per-shard k. */
  jobs?: number;
  /** Set only by --shard-jobs (with --ci-plan); absent means k = 1 in every shard. */
  shardJobs?: number;
  /** Set only by --job-setup-seconds (with --ci-plan): the matrix then carries each shard's job timeout. */
  jobSetupSeconds?: number;
  /** Set only by --shard-budget-seconds (with --windows-only --ci-plan): --shards is then a floor. */
  shardBudgetSeconds?: number;
};

export function parseCliOptions(argv: string[]): CliOptions {
  let dryRun = false;
  let listOnly = false;
  let recordDurations = false;
  let windowsOnly = false;
  let verbose = false;
  let shardCount = DEFAULT_SHARD_COUNT;
  let shardIndex: number | null = null;
  let wallTimeoutMs = DEFAULT_WALL_TIMEOUT_MS;
  let wallTimeoutExplicit = false;
  let quick = false;
  let attributeHome = false;
  let jobs: number | undefined;
  let shardJobs: number | undefined;
  let jobSetupSeconds: number | undefined;
  let shardBudgetSeconds: number | undefined;
  let junitDir: string | undefined, recordFile: string | undefined;
  const paths: Record<'ciPlan' | 'ciRun' | 'ciVerify' | 'result' | 'results' | 'filesFrom', string | null> = {
    ciPlan: null, ciRun: null, ciVerify: null, result: null, results: null, filesFrom: null,
  };
  const pathFlag = (flag: string, key: keyof typeof paths) => (next: () => string | undefined) => {
    const value = next();
    if (!value || value.startsWith('--')) throw new Error(`Missing path for ${flag}`);
    paths[key] = value;
  };

  parseCliFlags(argv, {
    '--dry-run': () => { dryRun = true; },
    '--list': () => { listOnly = true; },
    '--record-durations': () => { recordDurations = true; },
    '--windows-only': () => { windowsOnly = true; },
    '--verbose': () => { verbose = true; },
    '--quick': () => { quick = true; },
    '--attribute-home': () => { attributeHome = true; },
    '--ci-plan': pathFlag('--ci-plan', 'ciPlan'),
    '--ci-run': pathFlag('--ci-run', 'ciRun'),
    '--ci-verify': pathFlag('--ci-verify', 'ciVerify'),
    '--result': pathFlag('--result', 'result'),
    '--results': pathFlag('--results', 'results'),
    '--files-from': pathFlag('--files-from', 'filesFrom'), '--record-file': (next) => { recordFile = next() || '(none)'; },
    '--junit-dir': (next) => {
      const value = next();
      if (!value || value.startsWith('--')) throw new Error('Missing path for --junit-dir');
      junitDir = value;
    },
    '--jobs': (next) => { jobs = parseJobsFlag(next()); },
    '--shard-jobs': (next) => { shardJobs = parseJobsFlag(next(), '--shard-jobs'); },
    '--job-setup-seconds': (next) => {
      const value = next() ?? '';
      jobSetupSeconds = /^\d+$/.test(value) ? Number(value) : NaN;
      if (!(jobSetupSeconds > 0 && jobSetupSeconds <= 3600)) throw new Error('--job-setup-seconds needs a whole number of seconds from 1 to 3600');
    },
    '--shard-budget-seconds': (next) => {
      const value = next() ?? '';
      shardBudgetSeconds = /^\d+$/.test(value) ? Number(value) : NaN;
      if (!(shardBudgetSeconds > 0 && shardBudgetSeconds <= 21600)) throw new Error('--shard-budget-seconds needs a whole number of seconds from 1 to 21600');
    },
    '--shards': (next) => {
      const value = next();
      if (!value) throw new Error('Missing value for --shards');
      shardCount = Number.parseInt(value, 10);
    },
    '--shard': (next) => {
      const value = next();
      if (!value) throw new Error('Missing value for --shard');
      shardIndex = Number.parseInt(value, 10);
    },
    '--wall-timeout': (next) => {
      const value = Number.parseInt(next() ?? '', 10);
      if (!Number.isInteger(value) || value <= 0) throw new Error('--wall-timeout needs a positive integer (seconds)');
      wallTimeoutMs = value * 1000;
      wallTimeoutExplicit = true;
    },
  });

  const ciModes = [paths.ciPlan, paths.ciRun, paths.ciVerify].filter(Boolean).length;
  if ((paths.filesFrom || recordFile) && (quick || windowsOnly || listOnly || ciModes || recordDurations || attributeHome || (paths.filesFrom && recordFile))) throw new Error(`${paths.filesFrom ? '--files-from' : '--record-file'} cannot be combined with --quick, --windows-only, --list, --record-durations, --attribute-home or the --ci-* modes`);
  if (ciModes > 1 || (ciModes && (quick || listOnly || dryRun || recordDurations || attributeHome))) throw new Error('CI modes cannot be combined with other selection modes');
  if (paths.ciRun && (shardIndex === null || !paths.result)) throw new Error('--ci-run requires --shard and --result');
  if (paths.ciVerify && !paths.results) throw new Error('--ci-verify requires --results');
  if (junitDir !== undefined && !paths.ciRun && !quick) throw new Error('--junit-dir applies only to --ci-run or --quick');
  if (jobs !== undefined && !paths.ciRun) rejectJobsWithoutCiRun();
  if (shardJobs !== undefined && !paths.ciPlan) rejectShardJobsWithoutCiPlan();
  if (jobSetupSeconds !== undefined && !paths.ciPlan) throw new Error('--job-setup-seconds applies only to --ci-plan');
  if (shardBudgetSeconds !== undefined && !(paths.ciPlan && windowsOnly)) throw new Error('--shard-budget-seconds applies only to --windows-only --ci-plan');
  if (quick && (recordDurations || windowsOnly || shardIndex !== null)) throw new Error('--quick cannot change recording, Windows or shard selection');
  return { dryRun, listOnly, recordDurations, windowsOnly, verbose, shardCount, shardIndex, wallTimeoutMs, wallTimeoutExplicit, quick, attributeHome, ...paths, ...(jobs === undefined ? {} : { jobs }), ...(shardJobs === undefined ? {} : { shardJobs }), ...(jobSetupSeconds === undefined ? {} : { jobSetupSeconds }), ...(shardBudgetSeconds === undefined ? {} : { shardBudgetSeconds }), ...(junitDir === undefined ? {} : { junitDir }), ...(recordFile === undefined ? {} : { recordFile }) };
}

const describeLines = (lines: string[]) => `${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ` (+${lines.length - 5} more)` : ''}`;

/**
 * `--files-from <path>`: one repo-relative path per line (LF or CRLF), blank
 * lines ignored. Rejected before any planning: an unreadable file, a malformed
 * or repeated line, an empty list, or a path outside the free planned set.
 */
export function readFilesFrom(file: string, planned: readonly string[]): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`--files-from ${file}: cannot read it (${(error as NodeJS.ErrnoException).code ?? String(error)})`);
  }
  const files: string[] = [];
  const malformed: string[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line === '') return;
    const segments = line.split('/');
    if (line !== line.trim() || line.includes('\\') || line.startsWith('/') || /^[A-Za-z]:/.test(line)
      || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
      malformed.push(`line ${index + 1} ${JSON.stringify(line)}`);
    } else if (files.includes(line)) {
      malformed.push(`line ${index + 1} repeats ${line}`);
    } else {
      files.push(line);
    }
  });
  if (malformed.length) throw new Error(`--files-from ${file}: ${malformed.length} malformed line(s): ${describeLines(malformed)}; fix: one repo-relative path per line (forward slashes, no surrounding spaces, no ./ or ../, no repeats)`);
  if (!files.length) throw new Error(`--files-from ${file}: the list is empty (blank lines are ignored); nothing to run`);
  const plannedSet = new Set(planned);
  const unknown = files.filter(f => !plannedSet.has(f));
  if (unknown.length) throw new Error(`--files-from ${file}: ${unknown.length} path(s) not in the free planned set: ${describeLines(unknown)}; fix: use paths from \`bun run scripts/test-free-shards.ts --list\``);
  return files;
}

/** sha256 of the sorted list, one path per line: the digest a remote gate compares against its upload. */
export function filesDigest(files: readonly string[]): string {
  return createHash('sha256').update([...files].sort().map(f => `${f}\n`).join('')).digest('hex');
}

function formatShardSummary(shards: string[][]): string[] {
  return shards.map((files, index) => {
    const preview = files.slice(0, 3).join(', ');
    const suffix = files.length > 3 ? ', ...' : '';
    return `Shard ${index + 1}/${shards.length}: ${files.length} files${preview ? ` -> ${preview}${suffix}` : ''}`;
  });
}

// ---------------------------------------------------------------------------
// Output contract: console filtering + per-file failure attribution.
//
// Bun groups each file's output under a `path/to/file.test.ts:` header line
// (cwd-relative, sometimes ../-prefixed through a symlinked cwd). The
// reporter tracks the current header while consuming the stream, attributes
// `(fail)` lines and crash markers to files, and decides which lines reach
// the console in the default quiet mode. All matching happens on
// ANSI-stripped lines — colored `(fail)` lines defeated a prior grep.
// ---------------------------------------------------------------------------

const TEST_PATH_SOURCE = String.raw`\.test\.(?:[cm]?[jt]s|tsx|jsx)`;
/** A file chunk header: the path bun printed, terminated by a bare colon. */
const FILE_HEADER_RE = new RegExp(`^(\\S.*${TEST_PATH_SOURCE}):$`);
/** bun --parallel retries a crashed worker once: `<icon> crashed running <path>, retrying`. */
const CRASH_RETRY_RE = new RegExp(`crashed running (\\S*${TEST_PATH_SOURCE}), retrying`);
/** The give-up marker after the retry also crashes: `✗ <path> (crashed: exited)`. */
const CRASH_FINAL_RE = new RegExp(`(\\S*${TEST_PATH_SOURCE}) \\(crashed: [^)]+\\)`);
const TERMINAL_SUMMARY_CAPTURE_RE = /^Ran (\d+) tests? across (\d+) files?\. \[/;
/** Substrings that must reach the console even in the default quiet mode. */
const CONSOLE_ALWAYS_MARKERS = ['error:', 'panic:', 'Unhandled error', 'crashed'] as const;

export type StreamOrigin = 'stdout' | 'stderr';

export interface FreeRunFailure {
  /** Planned relative path when attributable, else the raw header path, else null. */
  file: string | null;
  testName: string;
  /** The error bun printed before the (fail) line (message, Expected/Received, location), bounded. */
  excerpt?: string[];
}

/** The failing assertion from a test's own output: from its first error: line, without blanks or CI annotations. */
export function failureExcerpt(output: string[]): string[] {
  const lines = output.filter((line) => line.trim() !== '' && !line.startsWith('::'));
  const start = lines.findIndex((line) => line.startsWith('error:'));
  return (start < 0 ? lines.slice(-3) : lines.slice(start, start + 8)).map((line) => line.trimEnd().slice(0, 240));
}

export interface FreeRunReport {
  testsRan: number | null;
  filesRan: number | null;
  sawTerminalSummary: boolean;
  /** Deduped `(fail)` lines in arrival order, attributed to the current file header. */
  failures: FreeRunFailure[];
  failedTests: number;
  unreportedFailures: number;
  /** Files that crashed a worker (bun retries once; a second crash is final). Deduped. */
  crashedFiles: string[];
  /**
   * "# Unhandled error between tests" markers, attributed to the chunk they
   * appeared in. These fail the shard via the strict classifier but produce
   * NO (fail) lines — without surfacing them here, the epilogue reads
   * "FAIL — 0 failing test(s)" and the culprit is undiscoverable from CI
   * output (first Windows lane run: a module-load throw in skill-census).
   */
  unhandledErrors: Array<{ file: string | null }>;
  /**
   * Wedge-suspect heuristic for a wall-timeout kill: files whose header was
   * seen but whose chunk never ENDED (chunk end = the next file's header, or
   * a final crash marker) before the terminal summary — i.e. "started but
   * never produced a result chunk end". Result lines deliberately do NOT end
   * a chunk: a file that printed a fail and then wedged stays listed. Known
   * limits of the approximation:
   *   - Serial (--shard CI path): bun streams live but prints a file's header
   *     lazily, on its first output line — a wedged file that printed ANY
   *     line is listed; a fully silent wedge is not.
   *   - Parallel (full-suite path): bun buffers a file's whole chunk until it
   *     COMPLETES, so a wedged file usually never prints a header (see
   *     filesWithNoOutput), and the LAST flushed chunk before the kill has no
   *     closing header, so one completed noisy file can be over-listed.
   */
  inFlight: string[];
  /** Planned files never observed in the stream (silent passers + never-flushed wedges). */
  filesWithNoOutput: number;
  /** The last nonblank line either stream printed: a native abort's message when bun dies without a summary. */
  lastOutputLine: string | null;
}

interface FileProgress {
  headerSeen: boolean;
  /** The file's chunk ended: a later file's header arrived, or it crashed out. */
  ended: boolean;
}

/**
 * Incrementally consumes the child's stdout/stderr (chunk boundaries need not
 * align to lines), attributing results to files and forwarding only
 * always-visible lines to `forward` (omit `forward` for verbose/quiet modes —
 * attribution still runs so the epilogue works in every mode).
 */
export class FreeRunReporter {
  private readonly decoders: Record<StreamOrigin, StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  private readonly pending: Record<StreamOrigin, string> = { stdout: '', stderr: '' };
  private readonly plannedSet: Set<string>;
  private readonly canonicalCache = new Map<string, string>();
  private readonly progress = new Map<string, FileProgress>();
  private readonly failureKeys = new Set<string>();
  private readonly failures: FreeRunFailure[] = [];
  private namedFailureCount = 0;
  private reportedFailedTests = 0;
  private readonly failureSummary = new BunFailureSummaryParser();
  private readonly crashed = new Set<string>();
  private currentFile: string | null = null;
  private inRecap = false;
  private readonly unhandled: Array<{ file: string | null }> = [];
  private testsRan: number | null = null;
  private filesRan: number | null = null;
  private sawSummary = false;
  private lastOutputLine: string | null = null;
  private testOutput: string[] = [];

  constructor(
    private readonly plannedFiles: string[],
    private readonly forward?: (text: string, origin: StreamOrigin) => void,
  ) {
    this.plannedSet = new Set(plannedFiles.map(normalizeRelativePath));
  }

  write(chunk: Uint8Array | string, origin: StreamOrigin): void {
    this.pending[origin] += typeof chunk === 'string'
      ? chunk
      : this.decoders[origin].write(Buffer.from(chunk));
    let newline = this.pending[origin].indexOf('\n');
    while (newline !== -1) {
      this.handleLine(this.pending[origin].slice(0, newline), origin);
      this.pending[origin] = this.pending[origin].slice(newline + 1);
      newline = this.pending[origin].indexOf('\n');
    }
  }

  /** Flush partial trailing lines (a stream killed mid-line still classifies). */
  end(): void {
    for (const origin of ['stdout', 'stderr'] as const) {
      this.pending[origin] += this.decoders[origin].end();
      if (this.pending[origin].length > 0) this.handleLine(this.pending[origin], origin);
      this.pending[origin] = '';
    }
  }

  report(): FreeRunReport {
    const inFlight = this.sawSummary
      ? []
      : [...this.progress.entries()]
          .filter(([, p]) => p.headerSeen && !p.ended)
          .map(([file]) => file)
          .sort();
    return {
      testsRan: this.testsRan,
      filesRan: this.filesRan,
      sawTerminalSummary: this.sawSummary,
      failures: [...this.failures],
      failedTests: Math.max(this.reportedFailedTests, this.failures.length),
      unreportedFailures: Math.max(0, this.reportedFailedTests - this.namedFailureCount),
      crashedFiles: [...this.crashed].sort(),
      unhandledErrors: [...this.unhandled],
      inFlight,
      filesWithNoOutput: this.plannedFiles.filter((f) => !this.progress.has(normalizeRelativePath(f))).length,
      lastOutputLine: this.lastOutputLine,
    };
  }

  private handleLine(rawLine: string, origin: StreamOrigin): void {
    // GitHub Actions: bun wraps each file's section in ::group::<header>.
    // Without stripping, the real header fails FILE_HEADER_RE, failures get
    // attributed to the PREVIOUS file, and the terminal recap's re-printed
    // (fail) lines land under a second phantom file (observed on the first
    // Linux run: 5 real failures reported as 10 across 2 files).
    const line = stripAnsiLine(rawLine).replace(/^::group::/, '');
    if (line.trim() !== '') this.lastOutputLine = line.trim();
    let visible = false;
    const failedCount = this.failureSummary.consume(line, origin);
    if (failedCount !== null) {
      this.reportedFailedTests = Math.max(this.reportedFailedTests, failedCount);
      visible = failedCount > 0;
    }

    // Bun's terminal recap ("N tests failed:") re-prints every (fail) line
    // WITHOUT re-printing file headers. Attributing those to the stale
    // currentFile invented a phantom failing file on the first Linux run
    // (5 real failures reported as 10 across 2 files, one innocent).
    if (/^\d+ tests? failed:$/.test(line)) {
      this.inRecap = true;
      if (this.currentFile) this.progressFor(this.currentFile).ended = true;
      this.currentFile = null;
    }

    if (line === '# Unhandled error between tests') {
      this.unhandled.push({ file: this.currentFile });
    }

    const header = FILE_HEADER_RE.exec(line);
    if (header) {
      const file = this.canonicalize(header[1]);
      // A new header ends the previous file's chunk — that file is no longer
      // a wedge suspect. (Bun 1.3.x prints NO (pass) lines, so chunk
      // delimiters, not result lines, are the completion signal.)
      if (this.currentFile && this.currentFile !== file) this.progressFor(this.currentFile).ended = true;
      this.currentFile = file;
      this.progressFor(file).headerSeen = true;
      this.testOutput = [];
    } else {
      const fail = parseBunFailureResult(line);
      const retry = fail ? null : CRASH_RETRY_RE.exec(line);
      const final = fail || retry ? null : CRASH_FINAL_RE.exec(line);
      if (fail) {
        visible = true;
        // In the recap, a (fail) line only records a failure the main run
        // somehow never attributed (belt and braces); known names dedupe.
        const recapDuplicate = this.inRecap
          && this.failures.some((f) => f.testName === fail);
        if (!recapDuplicate) this.namedFailureCount += 1;
        const key = `${this.currentFile ?? ''}\u0000${fail}`;
        if (!recapDuplicate && !this.failureKeys.has(key)) {
          this.failureKeys.add(key);
          const excerpt = failureExcerpt(this.testOutput);
          this.failures.push({ file: this.currentFile, testName: fail, ...(excerpt.length ? { excerpt } : {}) });
        }
        this.testOutput = [];
      } else if (retry) {
        // The file will run again — a crash+retry does not end its chunk.
        visible = true;
        this.crashed.add(this.canonicalize(retry[1]));
      } else if (final) {
        visible = true;
        const file = this.canonicalize(final[1]);
        this.crashed.add(file);
        this.progressFor(file).ended = true;
      } else if (/^\((?:pass|skip|todo)\) /.test(line)) {
        this.testOutput = [];
      } else {
        this.testOutput = [...this.testOutput.slice(-39), line];
        const summary = TERMINAL_SUMMARY_CAPTURE_RE.exec(line);
        if (summary) {
          visible = true;
          this.sawSummary = true;
          this.testsRan = Number.parseInt(summary[1], 10);
          this.filesRan = Number.parseInt(summary[2], 10);
        }
      }
    }

    if (!visible) visible = CONSOLE_ALWAYS_MARKERS.some((marker) => line.includes(marker));
    if (visible && this.forward) this.forward(`${rawLine.replace(/\r$/, '')}\n`, origin);
  }

  private progressFor(file: string): FileProgress {
    let entry = this.progress.get(file);
    if (!entry) {
      entry = { headerSeen: false, ended: false };
      this.progress.set(file, entry);
    }
    return entry;
  }

  /**
   * Map a printed path back to its planned relative path. Bun prints paths
   * relative to the child's (real)cwd, so a symlinked cwd (macOS /tmp) yields
   * `../..`-prefixed forms — strip the prefix and suffix-match.
   */
  private canonicalize(printedPath: string): string {
    const cached = this.canonicalCache.get(printedPath);
    if (cached) return cached;
    const stripped = normalizeRelativePath(printedPath).replace(/^(?:\.{1,2}\/)+/, '');
    let resolved = stripped;
    if (!this.plannedSet.has(stripped)) {
      const match = this.plannedFiles.find(
        (planned) => stripped.endsWith(`/${planned}`) || planned.endsWith(`/${stripped}`),
      );
      if (match) resolved = match;
    }
    this.canonicalCache.set(printedPath, resolved);
    return resolved;
  }
}

/**
 * The stable post-run epilogue. Success is one line; failure names every
 * failing test (deduped, attributed) and crashed worker; a wall-timeout kill
 * additionally prints the wedge-suspect list (see FreeRunReport.inFlight for
 * the heuristic and its limits).
 */
export function buildRunEpilogue(
  status: FreeShardStatus,
  report: FreeRunReport,
  elapsedMs: number,
  logPath: string,
): string[] {
  const seconds = Math.round(elapsedMs / 1000);
  if (status === 'passed') {
    return [
      `[test:free] PASS — ${report.testsRan ?? '?'} tests, ${report.filesRan ?? '?'} files, ${seconds}s. Full log: ${logPath}`,
    ];
  }
  const failingFiles = new Set(report.failures.map((f) => f.file ?? '(unattributed)'));
  const lines = [
    `[test:free] FAIL — ${report.failedTests} failing test(s) in ${failingFiles.size} ${report.unreportedFailures > 0 ? 'identified ' : ''}file(s), `
    + `${report.crashedFiles.length} crashed worker(s)${report.unhandledErrors.length > 0 ? `, ${report.unhandledErrors.length} unhandled error(s) between tests` : ''}. Full log: ${logPath}`,
  ];
  for (const failure of report.failures) {
    lines.push(`  ✗ ${failure.file ?? '(unattributed)'} — ${failure.testName}`);
    for (const line of failure.excerpt ?? []) lines.push(`      ${line}`);
  }
  if (report.unreportedFailures > 0) {
    lines.push(`  ⚠ ${report.unreportedFailures} failure(s) reported without named result lines`);
  }
  for (const file of report.crashedFiles) {
    lines.push(`  ⚠ crashed+retried: ${file}`);
  }
  for (const u of report.unhandledErrors) {
    lines.push(`  ⚠ unhandled error between tests (around ${u.file ?? 'unknown file'})`);
  }
  if (status === 'failed' && !report.sawTerminalSummary) {
    lines.push(`  ⚠ test process ended before its summary; in flight: ${report.inFlight.length > 0 ? report.inFlight.join(', ') : 'unknown'}`);
    if (report.lastOutputLine) lines.push(`  ⚠ last output: ${report.lastOutputLine}`);
  }
  if (status === 'timed-out') {
    if (report.inFlight.length > 0) {
      lines.push(`  ⏱ in flight at kill: ${report.inFlight.join(', ')}`);
    } else {
      lines.push(
        '  ⏱ in flight at kill: unknown — no open file chunk was observed '
        + '(bun --parallel buffers a file\'s output until it completes, so a silent wedge never prints); '
        + `${report.filesWithNoOutput} planned file(s) produced no output before the kill.`,
      );
    }
  }
  return lines;
}

export type FreeShardStatus = 'passed' | 'failed' | 'timed-out';

// ─── Flake ledger (WS1 telemetry) ───────────────────────────────────────────
// Single-writer JSONL: ONLY this parent runner appends (never shards, never
// tests — no concurrent-append hazard by construction). CI points
// GSTACK_FLAKE_LEDGER at $RUNNER_TEMP and uploads it as an artifact every
// run, so repeat offenders become an enumerable series instead of console
// scrollback. Fail-open with a loud stderr warning: a broken ledger must
// never red the only required lane.

export interface FlakeLedgerEntry {
  ts: string;
  runner: 'free';
  kind: 'flaky-pass';
  file: string;
  /** Shard the original failure surfaced in, when attributable. */
  shard?: number;
  /** Code-state attribution (review finding): without branch/sha the series
   *  can't tie an entry to the state that produced it, and the WS16
   *  promotion evidence needs exactly that. */
  branch?: string;
  git_sha?: string;
  /** The tests that failed in the first run, with the error each printed. */
  tests?: Array<{ name: string; excerpt: string[] }>;
}

export function flakeLedgerPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GSTACK_FLAKE_LEDGER) return env.GSTACK_FLAKE_LEDGER;
  // Local default: per-PROJECT, not the machine-global tmpdir — sibling
  // Conductor worktrees of DIFFERENT repos must not interleave into one
  // series (review finding). CI always sets GSTACK_FLAKE_LEDGER explicitly.
  try {
    const slug = spawnSync('bash', ['-c', '~/.claude/skills/gstack/bin/gstack-slug 2>/dev/null'], { stdio: 'pipe', timeout: 3000 })
      .stdout?.toString().match(/^SLUG=(.+)$/m)?.[1];
    if (slug) {
      const dir = path.join(resolveStateRoot(env), 'projects', slug);
      fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, 'flake-ledger.jsonl');
    }
  } catch { /* fall through */ }
  return path.join(os.tmpdir(), 'gstack-flake-ledger.jsonl');
}

export function appendFlakeLedger(
  entries: FlakeLedgerEntry[],
  ledgerPath: string,
  warn: (line: string) => void = (line) => console.error(line),
): boolean {
  if (entries.length === 0) return true;
  try {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return true;
  } catch (error) {
    warn(`[test:free] WARNING: could not append flake ledger at ${ledgerPath} `
      + `(${error instanceof Error ? error.message : String(error)}) — flaky-pass telemetry lost for this run, verdict unaffected`);
    return false;
  }
}

export interface FreeShardOutcome {
  shard: number;
  files: string[];
  status: FreeShardStatus;
  exitCode: number | null;
  elapsedMs: number;
  groupPid: number | null;
  /** Required by CI receipts; optional for existing local caller fixtures. */
  summary?: Pick<FreeRunReport, 'testsRan' | 'filesRan' | 'sawTerminalSummary'>;
  /**
   * Repo-relative files with attributed test failures or crashes, deduped.
   * Feeds the opt-in flaky retry pass (GSTACK_FREE_RETRY_FLAKY) — empty on
   * pass, and empty when every failure was unattributed (retry would be
   * meaningless without knowing what to re-run).
   */
  failingFiles: string[];
  /**
   * Count of failure evidence the retry pass CANNOT re-run by file: fail
   * lines seen before any file-chunk header, unhandled errors between tests,
   * and a truncated run (no terminal summary). Nonzero vetoes the flaky
   * retry for the whole run — retrying only failingFiles would re-run a
   * subset and mask the rest as a FLAKY-PASS, re-opening the silent-truncation
   * hole the strict classifier exists to close.
   */
  unattributedFailures: number;
  /** Named failures with their excerpts, so a flaky pass records what failed the first time. */
  failures?: FreeRunFailure[];
  /** Per-file test and expect() counts from bun's JUnit report (--ci-run only). */
  counts?: ShardTestCounts;
  /** Wedge suspects at a wall-timeout kill (FreeRunReport.inFlight). */
  inFlight?: string[];
}

export interface ShardCommand {
  command: string;
  args: string[];
}

export interface RunFreeShardOptions {
  /** External wall-clock deadline; on expiry the child's process GROUP is SIGKILLed. */
  wallTimeoutMs?: number;
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Override the spawned command. Tests inject fake pass/fail/slow commands; `junitPath` is set with testCounts. */
  commandFor?: (files: string[], junitPath?: string) => ShardCommand;
  /** Ask bun for a JUnit report in the shard sandbox and record per-file counts on the outcome (--ci-run). */
  testCounts?: boolean;
  /** Set when the one planned name is a part of a long file (lib/free-parts.ts): the child runs only that part's tests. */
  part?: FilePart;
  onJunit?: (xml: string) => void;
  /** Also keep the child's JUnit report in this directory, one uniquely named file per child (--junit-dir). Never read by a verdict. */
  junitDir?: string;
  /** Suppress ALL child output from the console (tests). The classifier and the log file still see every byte. */
  quiet?: boolean;
  /** Forward the full child stream to the console (legacy firehose). Default: the quiet filtered console. */
  verbose?: boolean;
  /**
   * Console sink for child-stream output (tests inject to assert quiet vs
   * verbose behavior). Default: process.stdout / process.stderr by origin.
   * Runner-owned [test:free] lines go through `log`, not this sink.
   */
  consoleWrite?: (text: string) => void;
  /** Per-run full-stream log path (tests inject). Default: a private retained file under .context/free-test-logs. */
  logFilePath?: string;
  log?: (line: string) => void;
  /** Home tripwire for this shard. Default: guard the real home and name this shard's files. */
  homeGuard?: FreeHomeGuardFactory;
}

const EPILOGUE_WORD: Record<FreeShardStatus, string> = {
  passed: 'pass',
  failed: 'fail',
  'timed-out': 'timed-out',
};

function trackShardBrowser(stateDir: string, env: NodeJS.ProcessEnv) {
  class BrowserCleanupError extends Error {}
  class CaptureStopped extends Error {}
  class ProcessExited extends Error {}
  type Identity = { pid: number; parent: number; start: string; daemon: number; root: boolean };
  type Capture = { abort: AbortController; deadline: number; probes: Set<Promise<unknown>>; killed: Set<string>; records?: [string, string] };
  const identities = new Map<number, Identity>(), nativeStarts = new Map<string, string>(), interrupted = new Set<string>(), errors = new Set<string>();
  const stateFile = env.BROWSE_STATE_FILE!;
  let stopping = false, ready = true, closed = false, forced = false, cancellation = false, observed = false, alive = true, treeCaptured = false, fatal = false, incompleteTree = false;
  let deadline = Infinity, forceAt = Infinity, active: Capture | null = null, pending: Promise<void> | null = null, probeSlots = 0;
  const probeWait: Array<() => void> = [];
  const check = (capture: Capture) => {
    if (closed || capture.abort.signal.aborted || active !== capture || (!forced && performance.now() >= forceAt)) throw new CaptureStopped();
    if (performance.now() >= Math.min(capture.deadline, deadline)) throw new BrowserCleanupError('browser ownership deadline exceeded');
  };
  const probe = async (capture: Capture, command: string, args: string[], timeout: number) => {
    check(capture);
    while (probeSlots >= 16) {
      await new Promise<void>(resolve => {
        const wake = () => { capture.abort.signal.removeEventListener('abort', wake); const i = probeWait.indexOf(wake); if (i >= 0) probeWait.splice(i, 1); resolve(); };
        capture.abort.signal.addEventListener('abort', wake, { once: true }); probeWait.push(wake);
      });
      check(capture);
    }
    const remaining = Math.min(timeout, capture.deadline - performance.now() - 100, deadline - performance.now() - 100);
    if (remaining <= 0) throw new BrowserCleanupError('browser ownership deadline exceeded');
    probeSlots++;
    const task = new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(command, args, { detached: true, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      let output = '', failed = false, done = false, reaper: ReturnType<typeof setTimeout> | undefined;
      const finish = (status: number | null) => {
        if (done) return; done = true; clearTimeout(timer); clearTimeout(reaper);
        capture.abort.signal.removeEventListener('abort', stop); child.stdout?.destroy(); child.unref();
        if (failed) reject(new BrowserCleanupError('browser identity probe did not complete'));
        else resolve({ status, stdout: output });
      };
      const stop = () => { if (done || failed) return; failed = true; clearTimeout(timer); killProcessGroup(child, 'SIGKILL'); reaper = setTimeout(() => finish(null), 100); };
      const timer = setTimeout(() => { if (!closed) errors.add('browser identity probe did not complete'); stop(); }, Math.max(1, Math.min(remaining, forced ? Infinity : forceAt - performance.now())));
      capture.abort.signal.addEventListener('abort', stop, { once: true });
      child.once('error', () => { failed = true; finish(null); });
      child.once('close', finish);
      child.stdout?.on('data', chunk => { output += chunk.toString(); if (output.length > 65536) stop(); });
    });
    capture.probes.add(task);
    try { const result = await task; check(capture); return result; }
    finally { capture.probes.delete(task); probeSlots--; probeWait.shift()?.(); }
  };

  const failure = (error: unknown) => {
    if (error instanceof CaptureStopped || error instanceof ProcessExited) return;
    const code = (error as NodeJS.ErrnoException)?.code;
    const file = (error as NodeJS.ErrnoException & { path?: string })?.path;
    const pid = typeof file === 'string' ? /^\/proc\/(\d+)\//.exec(file)?.[1] : undefined;
    if (pid && identities.has(Number(pid)) && ['EACCES', 'EPERM', 'ENOENT', 'ESRCH'].includes(code ?? '')) return;
    errors.add(error instanceof BrowserCleanupError ? error.message : 'browser ownership unavailable');
  };

  const LINUX_PF_EXITING = 0x4;
  type Inspected = Omit<Identity, 'daemon' | 'root'> & { exiting?: boolean };
  const inspectLinux = (pid: number): Inspected | null => {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = raw.slice(raw.lastIndexOf(') ') + 2).trim().split(/\s+/);
      if (!/^\d+$/.test(fields[19] ?? '')) throw new BrowserCleanupError('process start identity unavailable');
      const flags = /^\d+$/.test(fields[6] ?? '') ? Number(fields[6]) : 0;
      return fields[0] === 'Z' || fields[0] === 'X' ? null
        : { pid, parent: Number(fields[1]), start: fields[19], exiting: (flags & LINUX_PF_EXITING) !== 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') return null;
      throw error;
    }
  };
  const inspect = async (capture: Capture, pid: number): Promise<Inspected | null> => {
    check(capture);
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new BrowserCleanupError('invalid process identity');
    if (process.platform === 'linux') return inspectLinux(pid);
    const result = await probe(capture, 'ps', ['-p', String(pid), '-o', 'ppid=,stat=,lstart='], 500);
    if (result.status === 1 && !result.stdout.trim()) return null;
    if (result.status !== 0) throw new BrowserCleanupError('process identity unavailable');
    const fields = result.stdout.trim().split(/\s+/);
    return fields[1]?.startsWith('Z') ? null : { pid, parent: Number(fields[0]), start: fields.slice(2).join(' ') };
  };
  const required = [`BROWSE_STATE_FILE=${stateFile}`, `GSTACK_FREE_SHARD_ID=${env.GSTACK_FREE_SHARD_ID}`];
  const boundLinux = (pid: number) => {
    try {
      const values = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
      return required.every(value => values.includes(value));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  const bound = async (capture: Capture, pid: number): Promise<boolean> => {
    check(capture);
    if (process.platform === 'linux') return boundLinux(pid);
    const [command, environment] = await Promise.all([
      probe(capture, 'ps', ['-ww', '-p', String(pid), '-o', 'command='], 500),
      probe(capture, 'ps', ['eww', '-p', String(pid), '-o', 'command='], 500),
    ]);
    if (command.status !== 0 || environment.status !== 0) return false;
    const prefix = command.stdout.trim();
    if (!prefix || !environment.stdout.trim().startsWith(prefix + ' ')) return false;
    const values = ' ' + environment.stdout.trim().slice(prefix.length).trim() + ' ';
    return required.every(value => values.includes(' ' + value + ' '));
  };
  const live = async (capture: Capture, identity: Identity): Promise<boolean> => {
    const current = await inspect(capture, identity.pid);
    check(capture);
    if (!current) return false;
    if (!current.start || current.start !== identity.start) {
      errors.add('captured process identity was replaced');
      return false;
    }
    return true;
  };
  const record = (file: string): any => { try { // a record a shutting-down daemon removes mid-read is absent
    if (!fs.existsSync(file)) return null;
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 65536) throw new BrowserCleanupError('unsafe browser state record');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
  const nativeStart = async (capture: Capture, identity: Identity): Promise<string> => {
    check(capture);
    const key = `${identity.pid}:${identity.start}`;
    const recorded = nativeStarts.get(key);
    if (recorded) return recorded;
    if (!await live(capture, identity)) throw new ProcessExited('process exited before its native identity was captured');
    const result = await probe(capture, 'ps', ['-p', String(identity.pid), '-o', 'lstart='], 2000);
    const value = result.status === 0 ? result.stdout.trim().replace(/\s+/g, ' ') : '';
    if (!await live(capture, identity)) throw new ProcessExited('process exited during its native identity probe');
    if (!value) throw new BrowserCleanupError('native process identity unavailable');
    check(capture);
    nativeStarts.set(key, value);
    return value;
  };
  const remember = (capture: Capture, identity: Identity) => {
    check(capture);
    const previous = identities.get(identity.pid);
    if (previous && previous.start !== identity.start) throw new BrowserCleanupError('captured process identity was replaced');
    if (stopping && !previous) treeCaptured = false;
    identities.set(identity.pid, identity);
  };
  const retryableStop = (error: unknown) => error instanceof CaptureStopped || (error instanceof BrowserCleanupError && error.message === 'browser identity probe did not complete');
  const descendants = async (capture: Capture, parent: Identity, visited: Set<number>, parallel = false): Promise<void> => {
    check(capture);
    if (visited.has(parent.pid)) return;
    visited.add(parent.pid);
    if (visited.size > 256) throw new BrowserCleanupError('owned browser process limit exceeded');
    if (!parallel && !await live(capture, parent)) return;
    let children: number[];
    if (process.platform === 'linux') {
      try { children = fs.readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
    } else {
      const result = await probe(capture, 'pgrep', ['-P', String(parent.pid)], 500);
      if (result.status !== 0 && result.status !== 1) throw new BrowserCleanupError('owned child identities unavailable');
      children = result.stdout.trim().split(/\s+/).filter(Boolean).map(Number);
    }
    if (parallel) {
      const unseen = [...new Set(children)].filter(pid => !visited.has(pid));
      const cap = Math.max(0, 257 - visited.size), overflow = unseen.length > cap;
      if (overflow) incompleteTree = true;
      const inspected = await Promise.allSettled((overflow ? unseen.slice(0, cap) : unseen).map(pid => inspect(capture, pid)));
      check(capture);
      let firstErr = inspected.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason; if (firstErr) incompleteTree = true;
      const next = inspected.flatMap(r => r.status === 'fulfilled' && r.value && r.value.parent === parent.pid ? [{ ...r.value, daemon: parent.daemon, root: false }] : []);
      if (next.length && await live(capture, parent)) {
        for (const identity of next) remember(capture, identity);
        const rec = await Promise.allSettled(next.map(identity => descendants(capture, identity, visited, true)));
        firstErr ??= rec.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
      }
      if (firstErr) { incompleteTree = true; throw firstErr; }
      if (overflow) throw new BrowserCleanupError('owned browser process limit exceeded');
      if (!parent.root) await signalOne(capture, parent, true);
      return;
    }
    for (const pid of children) {
      const child = await inspect(capture, pid);
      if (!child || child.parent !== parent.pid || !await live(capture, parent)) continue;
      const identity = { ...child, daemon: parent.daemon, root: false };
      remember(capture, identity);
      await descendants(capture, identity, visited);
    }
  };
  const capture = async (operation: Capture, treeOnly = false) => {
    const inStopping = stopping; check(operation);
    if (inStopping) incompleteTree = false;
    if (!treeOnly) ready = true;
    if (process.platform === 'win32') return;
    try {
      if (fs.realpathSync(stateDir) !== stateDir) throw new BrowserCleanupError('shard directory was replaced');
      const directory = path.dirname(stateFile);
      if (fs.existsSync(directory) && (!fs.lstatSync(directory).isDirectory()
        || fs.lstatSync(directory).isSymbolicLink())) throw new BrowserCleanupError('browser directory was replaced');
      const state = record(stateFile);
      if (state?.pid !== undefined && !(treeOnly && identities.get(state.pid)?.root)) {
        const current = await inspect(operation, state.pid);
        if (current) {
          if (!await bound(operation, current.pid)) {
            const after = await inspect(operation, current.pid);
            const known = identities.get(current.pid);
            if (!after || (known?.root && known.start === current.start && after.start === current.start && after.exiting)) {
              if (!after && inStopping) treeCaptured = true;
              ready = false;
              return;
            }
            throw new BrowserCleanupError('daemon is not bound to this shard');
          }
          remember(operation, { ...current, daemon: current.pid, root: true });
        } else if (!identities.has(state.pid)) {
          throw new BrowserCleanupError('daemon exited before ownership was captured');
        }
      }
      for (const identity of identities.values()) {
        if (!identity.root) continue;
        if (treeOnly) {
          const [isLive, isBound] = await Promise.all([live(operation, identity), bound(operation, identity.pid)]);
          if (!isLive) continue;
          if (!isBound) {
            const after = await inspect(operation, identity.pid); check(operation);
            if (!after || after.exiting) continue;
            if (!after.start || after.start !== identity.start) { errors.add('captured process identity was replaced'); continue; }
            throw new BrowserCleanupError('daemon environment changed before termination');
          }
        }
        await descendants(operation, identity, new Set(), treeOnly);
      }
      if (inStopping) treeCaptured = true;
      if (treeOnly) return;
      const validateChild = async (pid: unknown, start: unknown, daemon: unknown) => {
        check(operation);
        if (!Number.isSafeInteger(pid) || (pid as number) <= 1) throw new BrowserCleanupError('invalid browser child identity');
        const identity = identities.get(pid as number);
        if (!identity && identities.get(daemon as number)?.root) throw new BrowserCleanupError(
          `browser child ownership is unconfirmed: recorded pid ${pid} (${await inspect(operation, pid as number) ? 'alive' : 'exited'}) was never seen in daemon ${daemon}'s process tree`);
        if (!identity || identity.daemon !== daemon || identity.root) throw new BrowserCleanupError('browser child ownership is unconfirmed');
        if (await live(operation, identity) && (typeof start !== 'string' || !start
          || await nativeStart(operation, identity) !== start.replace(/\s+/g, ' '))) throw new BrowserCleanupError('browser child identity was replaced');
      };
      const agent = record(path.join(directory, 'terminal-agent-pid'));
      const validations: Promise<unknown>[] = [];
      if (agent) {
        const daemon = identities.get(agent.ownerPid);
        if (!daemon?.root || (state?.pid !== undefined && agent.ownerPid !== state.pid)) throw new BrowserCleanupError('terminal owner is unconfirmed');
        validations.push(nativeStart(operation, daemon).then(start => {
          if (start !== agent.ownerStartTime?.replace(/\s+/g, ' ')) throw new BrowserCleanupError('terminal owner is unconfirmed');
        }));
        if (agent.pid === 0) ready = false;
        else validations.push(validateChild(agent.pid, agent.startTime, agent.ownerPid));
      }
      if (state?.chromiumPid !== undefined) validations.push(validateChild(state.chromiumPid, state.chromiumStartTime, state.pid));
      const results = await Promise.allSettled(validations);
      check(operation);
      const rejected = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (rejected.length) throw rejected.find(reason => !(reason instanceof ProcessExited)) ?? rejected[0];
      operation.records = [JSON.stringify(state), JSON.stringify(agent)];
    } catch (error) {
      check(operation);
      if (inStopping && !retryableStop(error)) fatal = true;
      ready = false;
      failure(error);
    }
  };
  const signalOne = async (operation: Capture, identity: Identity, force: boolean) => {
    if (!force && (!identity.root || !ready || errors.size > 0)) return;
    const key = `${identity.pid}:${identity.start}`;
    if (force ? operation.killed.has(key) : interrupted.has(key)) return;
    try {
      if (!identity.root && !await live(operation, identity)) return;
      if (identity.root) {
        if (!await bound(operation, identity.pid)) {
          const after = await inspect(operation, identity.pid);
          check(operation);
          if (!after) return;
          if (!after.start || after.start !== identity.start) { errors.add('captured process identity was replaced'); return; }
          if (after.exiting) return;
          throw new BrowserCleanupError('daemon environment changed before termination');
        }
        if (!await live(operation, identity)) return;
      }
      check(operation);
      if (!force && (!operation.records || JSON.stringify(record(stateFile)) !== operation.records[0]
        || JSON.stringify(record(path.join(path.dirname(stateFile), 'terminal-agent-pid'))) !== operation.records[1])) {
        ready = false;
        return;
      }
      process.kill(identity.pid, force ? 'SIGKILL' : 'SIGINT');
      if (force) operation.killed.add(key); else interrupted.add(key);
    } catch (error) {
      check(operation);
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure(error);
    }
  };
  const signalOwned = async (operation: Capture, force: boolean, includeRoot = true) => {
    const all = [...identities.values()];
    if (force) await Promise.all(all.filter(id => !id.root).map(id => signalOne(operation, id, true)));
    if (includeRoot) for (const identity of all) if (identity.root) await signalOne(operation, identity, force);
  };
  const forceLinux = () => {
    if (process.platform !== 'linux') return;
    try {
      const dir = path.dirname(stateFile);
      if (fs.realpathSync(stateDir) === stateDir && fs.existsSync(dir) && fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink()) {
        const state = record(stateFile);
        if (state?.pid !== undefined && !identities.has(state.pid)) {
          const cur = inspectLinux(state.pid);
          if (cur && boundLinux(cur.pid)) identities.set(cur.pid, { ...cur, daemon: cur.pid, root: true });
        }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure(error); }
    const walk = (parent: Identity, visited: Set<number>) => {
      if (visited.has(parent.pid)) return;
      visited.add(parent.pid);
      if (visited.size > 256) { incompleteTree = true; fatal = true; errors.add('owned browser process limit exceeded'); return; }
      let kids: number[] = [];
      try { kids = fs.readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure(error); }
      for (const pid of kids) {
        if (visited.has(pid)) continue; if (visited.size >= 256) { incompleteTree = true; fatal = true; errors.add('owned browser process limit exceeded'); return; }
        const child = inspectLinux(pid);
        if (!child || child.parent !== parent.pid || inspectLinux(parent.pid)?.start !== parent.start) continue;
        const id = { ...child, daemon: parent.daemon, root: false };
        if (!identities.has(pid)) identities.set(pid, id);
        walk(id, visited);
      }
    };
    for (const id of [...identities.values()]) {
      if (!id.root) continue;
      try { const cur = inspectLinux(id.pid); if (cur && cur.start === id.start && boundLinux(id.pid)) walk(id, new Set()); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure(error); }
    }
    for (const identity of [...identities.values()].sort((a, b) => Number(a.root) - Number(b.root))) {
      if (identity.root && incompleteTree) continue;
      try {
        const current = inspectLinux(identity.pid);
        if (!current) continue;
        if (current.start !== identity.start) throw new BrowserCleanupError('captured process identity was replaced');
        if (identity.root && !boundLinux(identity.pid)) {
          const after = inspectLinux(identity.pid);
          if (!after || after.exiting) continue;
          if (after.start !== identity.start) throw new BrowserCleanupError('captured process identity was replaced');
          throw new BrowserCleanupError('daemon environment changed before termination');
        }
        if (inspectLinux(identity.pid)?.start === identity.start) process.kill(identity.pid, 'SIGKILL');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure(error); }
    }
  };
  const enqueue = () => {
    if (closed || pending || process.platform === 'win32') return;
    const operation: Capture = { abort: new AbortController(), deadline: Math.min(performance.now() + 10000, deadline), probes: new Set(), killed: new Set() };
    active = operation;
    pending = (async () => {
      try {
        if (!forced || !treeCaptured) await capture(operation, forced);
        if (stopping) {
          if (!forced || treeCaptured || fatal) await signalOwned(operation, forced, !forced || treeCaptured || !incompleteTree);
          else if (performance.now() >= deadline - 1000) await signalOwned(operation, true, false);
          const stillAlive = (await Promise.all([...identities.values()].map(identity => live(operation, identity)))).some(Boolean);
          check(operation);
          alive = stillAlive || (!treeCaptured && !fatal);
          observed = true;
        }
      } catch (error) { if (!closed && !operation.abort.signal.aborted) failure(error); }
      finally { operation.abort.abort(); await Promise.allSettled([...operation.probes]); if (active === operation) active = null; }
    })().finally(() => { pending = null; });
  };
  const signal = (force: boolean) => {
    if (closed) return;
    if (!cancellation) {
      cancellation = true; stopping = true;
      deadline = Math.min(deadline, performance.now() + 5800);
      forceAt = Math.min(forceAt, performance.now() + 5000);
      active?.abort.abort();
    }
    if (force) { if (!forced) { forced = true; treeCaptured = false; } active?.abort.abort(); forceLinux(); }
    if (pending) void pending.then(enqueue); else enqueue();
  };
  const timer = setInterval(enqueue, process.platform === 'darwin' ? 1000 : 250);
  timer.unref();
  return {
    signal,
    async settle(): Promise<string | null> {
      clearInterval(timer);
      if (process.platform === 'win32') { closed = true; return null; }
      stopping = true;
      deadline = Math.min(deadline, performance.now() + 10000);
      forceAt = Math.min(forceAt, performance.now() + 5000);
      active?.abort.abort();
      try {
        while (true) {
          if (performance.now() >= deadline) { errors.add('owned browser settlement deadline exceeded'); break; }
          if (!forced && performance.now() >= forceAt) { forced = true; treeCaptured = false; active?.abort.abort(); forceLinux(); }
          if (pending) await pending;
          enqueue();
          if (pending) await pending;
          if (observed && !alive) break;
          const nextBound = forced ? deadline : Math.min(forceAt, deadline);
          await new Promise(resolve => setTimeout(resolve, Math.min(forced ? 10 : 50, Math.max(0, nextBound - performance.now()))));
        }
      } catch {
        errors.add('owned browser settlement could not be verified');
      } finally {
        closed = true;
        clearInterval(timer);
        active?.abort.abort();
        if (pending) await pending;
      }
      return errors.size ? [...errors].join('; ') : null;
    },
  };
}

/**
 * Drain one child pipe into `onChunk`. Capture failures are recorded as data
 * in `failures`, never thrown: the caller still waits for the child's real exit.
 */
function captureFreeStream(
  stream: NodeJS.ReadableStream | null,
  origin: StreamOrigin,
  failures: Map<StreamOrigin, Error>,
  onChunk: (chunk: Buffer | string) => void,
): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!stream) {
      failures.set(origin, new Error('configured pipe is missing'));
      resolve();
      return;
    }
    const readable = stream as NodeJS.ReadableStream & { readableEnded: boolean; destroyed: boolean; errored: Error | null };
    let ended = readable.readableEnded;
    const incomplete = (error?: Error | null): void => {
      // A delayed error replaces the initial destroyed-stream diagnostic
      // with its original cause.
      if (error) failures.set(origin, error);
      else if (!failures.has(origin)) failures.set(origin, new Error('stream closed before end'));
      resolve();
    };
    // Even an already-destroyed pipe can emit error on the next tick.
    stream.on('error', incomplete);
    stream.once('end', () => { ended = true; resolve(); });
    stream.once('close', () => {
      if (!ended) incomplete(readable.errored);
      else resolve();
    });
    stream.on('data', onChunk);
    if (ended) resolve();
    else if (readable.destroyed) incomplete(readable.errored);
  });
}

/** Why a shard did not pass, on stderr (the epilogue repeats the names). */
function explainFreeVerdict(label: string, status: FreeShardStatus, facts: {
  cleanupError: string | null; stateDir: string; evidenceComplete: boolean; exitCode: number | null;
  summary: ReturnType<BunTestOutputClassifier['end']>; expectedFiles: number; wallTimeoutMs: number;
}): void {
  const { summary, exitCode } = facts;
  if (facts.cleanupError) console.error(`${label} shard cleanup or home containment failed: ${facts.cleanupError}; retained ${facts.stateDir}`);
  if (status === 'timed-out') {
    console.error(
      `${label} exceeded the ${Math.round(facts.wallTimeoutMs / 1000)}s wall-clock deadline — `
      + 'killed the process group. Reporting as TIMED-OUT (distinct from failed).',
    );
  } else if (status === 'failed' && facts.evidenceComplete && (exitCode ?? 1) === 0) {
    const reason = summary.failedTests > 0 || summary.unhandledBetweenTests > 0
      ? `reported ${summary.failedTests} failing test(s) and ${summary.unhandledBetweenTests} unhandled error(s) between tests`
      : summary.terminalFileCounts.length === 0
        ? "never printed bun's terminal summary — the run was truncated (a process.exit fired mid-suite)"
        : `bun's summary reported ${summary.terminalFileCounts.join(', ')} file(s), expected ${facts.expectedFiles}`;
    console.error(`${label} exited 0 but ${reason}. Treating as FAILED.`);
  } else if (status === 'failed' && (exitCode ?? 1) !== 0) {
    console.error(`${label} failed with exit code ${exitCode ?? 'signal'}`);
  }
}

/** The recovery step and, only when the failure scope is complete, a focused rerun. */
function logFreeRecovery(log: (line: string) => void, outcome: FreeShardOutcome, facts: {
  cleanupError: string | null; logWriteFailed: boolean; captureIncomplete: boolean; rootDir: string;
}): void {
  const problem = facts.cleanupError ? 'Owned-process cleanup or home containment is unconfirmed; inspect the reported paths and retained state before another run.'
    : facts.logWriteFailed ? 'The evidence log could not be retained; repair the log destination before another run.'
      : facts.captureIncomplete ? 'Evidence capture is incomplete; repair the stream or early exit before another run.'
        : outcome.status === 'timed-out' ? 'Execution exceeded its deadline; inspect the last completed step before changing code or rerunning.'
          : 'A test or module failed; the root cause is not established. Inspect the full log and repair the cause first.';
  log(`[test:free] Recovery: ${problem} See docs/TESTING_INTERNALS.md.`);
  const focused = outcome.failingFiles.filter(file => outcome.files.includes(file) && fs.existsSync(path.resolve(facts.rootDir, file)));
  if (!outcome.unattributedFailures && focused.length) {
    log(`[test:free] After repair, focused check: bun test ${focused.map(file => `'${file.replaceAll("'", "'\\''")}'`).join(' ')}`);
  } else {
    log('[test:free] No complete narrower failure scope is available; do not treat a subset rerun as complete coverage.');
  }
}

/**
 * Backstop for fixtures that commit and then list, watch or remove `.git`:
 * git's detached auto-maintenance child creates and deletes
 * `.git/objects/maintenance.lock` after `git commit` has returned. Appends
 * `maintenance.auto=false` and `gc.auto=0` after any inherited GIT_CONFIG_*
 * pairs; a malformed inherited count is left untouched so git still rejects it.
 */
export function disableGitAutoMaintenance(env: NodeJS.ProcessEnv): void {
  const inherited = (env.GIT_CONFIG_COUNT ?? '').trim();
  if (inherited !== '' && !/^\d+$/.test(inherited)) return;
  const count = inherited === '' ? 0 : Number(inherited);
  env[`GIT_CONFIG_KEY_${count}`] = 'maintenance.auto';
  env[`GIT_CONFIG_VALUE_${count}`] = 'false';
  env[`GIT_CONFIG_KEY_${count + 1}`] = 'gc.auto';
  env[`GIT_CONFIG_VALUE_${count + 1}`] = '0';
  env.GIT_CONFIG_COUNT = String(count + 2);
}

/** One line per shard, printed after the run: `[test:free] shard i/N: M files, XXs, pass|fail|timed-out`. */
function shardEpilogue(outcome: FreeShardOutcome, totalShards: number): string {
  return `[test:free] shard ${outcome.shard}/${totalShards}: ${outcome.files.length} files, `
    + `${Math.round(outcome.elapsedMs / 1000)}s, ${EPILOGUE_WORD[outcome.status]}`;
}

/**
 * Run one shard (or the whole suite, in --parallel full-suite mode) in its own
 * bun process and classify the result strictly.
 *
 * Verdict integrity: the child's exit code is never trusted alone. Output is
 * fed through BunTestOutputClassifier, and strictTestExitCode requires bun's
 * terminal summary to report EXACTLY the planned file count — a shard that
 * exits 0 without the summary (mid-suite process.exit truncation), with
 * `(fail)` result lines, or having run fewer files than planned is a FAILURE.
 * This is enforced for injected fake commands too (unlike the paid runner),
 * so tests can pin the summary-missing => failure backstop; fake passing
 * commands must print a synthetic `Ran N tests across M files. [Xms]` line.
 *
 * Per-shard temp isolation: each spawned child gets its own throwaway TMPDIR
 * (TEMP/TMP on Windows) so shards can't trip over each other's temp files.
 * Deliberately NOT GSTACK_HOME: injecting one shared scratch home for a whole
 * invocation made 6,900 tests share a MUTABLE state dir — config tests wrote
 * keys into it and relink/update-check tests then read them (measured: 12
 * cross-contamination failures on the first full run). Tests that need
 * GSTACK_HOME isolation mkdtemp their own per test — the repo convention —
 * and the hermetic-env machinery covers E2E children.
 */
export async function runFreeShard(
  planned: string[],
  shardNumber: number,
  totalShards: number,
  options: RunFreeShardOptions = {},
): Promise<FreeShardOutcome> {
  const { part } = options;
  const files = part ? [part.file] : planned;
  const nameOf = (file: string) => (part && file === part.file ? part.name : file);
  const log = options.log ?? ((line: string) => console.log(line));
  const label = `[test:free] shard ${shardNumber}/${totalShards}`;

  // Empty shard = fast no-op SUCCESS. Indices are stable for the CI matrix,
  // so an unoccupied index must not fail or shift work to a different runner.
  if (files.length === 0) {
    const outcome: FreeShardOutcome = {
      shard: shardNumber, files: [], status: 'passed', exitCode: 0, elapsedMs: 0, groupPid: null, failingFiles: [], unattributedFailures: 0,
      summary: { testsRan: 0, filesRan: 0, sawTerminalSummary: false },
    };
    log(shardEpilogue(outcome, totalShards));
    return outcome;
  }

  const rootDir = options.rootDir ?? ROOT;
  const wallTimeoutMs = options.wallTimeoutMs ?? DEFAULT_WALL_TIMEOUT_MS;
  log(`${label} (${part ? part.name : `${files.length} files`})`);

  // Full-stream capture: EVERY child byte lands here, whatever the console
  // shows. Printed once at start so a wedged or noisy run is inspectable
  // without a re-run.
  const logPath = options.logFilePath ?? nextDefaultLogPath(rootDir);
  const shardLog = openShardLog(logPath, label, 0o600);
  log(`[test:free] full log: ${logPath}`);

  // realpath: the browser tracker refuses a state dir whose path resolves elsewhere.
  const { stateDir, env } = createShardSandbox('gstack-free-shard-', options.env ?? process.env, { realpath: true });
  // The JUnit reporter leaves the console stream byte-identical (Bun 1.4.2); it only adds per-file counts.
  const junitPath = options.testCounts || options.junitDir || options.onJunit ? path.join(stateDir, 'junit.xml') : undefined;
  const { command, args } = options.commandFor
    ? options.commandFor(files, junitPath)
    : { command: process.execPath, args: [...buildShardArgs(files, { rootDir }), ...(part ? ['-t', part.pattern] : []), ...(junitPath ? ['--reporter=junit', `--reporter-outfile=${junitPath}`] : [])] };
  let junitXml = null as string | null;
  // CLI renders otherwise share the repo's .gstack/browse.json, where concurrent
  // shards and prior daemons replace each other's state; override inherited state.
  env.BROWSE_STATE_FILE = path.join(stateDir, '.gstack', 'browse.json');
  env.GSTACK_FREE_SHARD_ID = randomUUID();
  disableGitAutoMaintenance(env);
  const home = options.homeGuard ? options.homeGuard(files, env, stateDir) : guardFreeHome(files, env);

  const startedAt = Date.now();
  const classifier = new BunTestOutputClassifier();

  // Console policy: quiet => nothing; verbose => the raw firehose; default =>
  // only always-visible lines (fail results, crash markers, error/panic
  // markers, the terminal summary), selected by the reporter. The reporter
  // consumes the stream in EVERY mode so the epilogue can attribute failures.
  const emitToConsole = (text: string, origin: StreamOrigin): void => {
    if (options.quiet) return;
    if (options.consoleWrite) {
      options.consoleWrite(text);
      return;
    }
    (origin === 'stdout' ? process.stdout : process.stderr).write(text);
  };
  const reporter = new FreeRunReporter(files, options.verbose ? undefined : emitToConsole);

  const captureFailures = new Map<StreamOrigin, Error>();
  const drained = new Set<StreamOrigin>();
  const consumeStream = (stream: NodeJS.ReadableStream | null, origin: StreamOrigin): Promise<void> =>
    captureFreeStream(stream, origin, captureFailures, (chunk) => {
      classifier.write(chunk, origin); // strict verdict ALWAYS sees the full stream
      shardLog.write(chunk);
      reporter.write(chunk, origin);
      if (options.verbose) emitToConsole(typeof chunk === 'string' ? chunk : chunk.toString('utf8'), origin);
    }).then(() => { drained.add(origin); });

  let child: ShardChildResult = { exitCode: null, timedOut: false, groupPid: null };
  let cleanupError = null as string | null;
  try {
    // Shared spawn/detached/group-kill/wall-timer/reap lifecycle. The browser
    // tracker rides along: forwarded signals reach it, and it settles after
    // the final group kill.
    child = await runShardChild({
      command, args, cwd: rootDir, env, timeoutMs: wallTimeoutMs,
      attach: () => {
        const browser = trackShardBrowser(stateDir, env);
        return { signal: (force) => browser.signal(force), settle: async () => { cleanupError = await browser.settle() ?? home.verify(); } };
      },
      hookStreams: (spawned) => [consumeStream(spawned.stdout, 'stdout'), consumeStream(spawned.stderr, 'stderr')],
    });
  } catch (error) {
    child = (error as { shardResult?: ShardChildResult } | null)?.shardResult ?? child;
    throw error;
  } finally {
    // A wall-expired child is not drained: its unread tail is lost evidence.
    for (const origin of ['stdout', 'stderr'] as const) {
      if (!drained.has(origin) && !captureFailures.has(origin)) captureFailures.set(origin, new Error('stream did not drain before the wall deadline'));
    }
    reporter.end();
    for (const [origin, error] of captureFailures) {
      const diagnostic = `${label} ${origin} capture incomplete: ${error.message} `
        + `(child exit ${child.exitCode ?? 'signal'}). Full log: ${logPath}`;
      console.error(diagnostic);
      shardLog.write(diagnostic + '\n');
    }
    await new Promise<void>((resolve) => shardLog.stream.end(() => resolve()));
    if (junitPath) junitXml = readJunitReport(junitPath);
    if (junitXml !== null) options.onJunit?.(junitXml);
    if (options.junitDir && junitXml !== null) {
      try {
        fs.mkdirSync(options.junitDir, { recursive: true });
        fs.writeFileSync(path.join(options.junitDir, `junit-${shardNumber}-of-${totalShards}-${env.GSTACK_FREE_SHARD_ID}.xml`), junitXml);
      } catch (error) {
        log(`${label} could not keep its JUnit report: ${error instanceof Error ? error.message : String(error)}; the verdict is unchanged`);
      }
    }
    try {
      if (!cleanupError) fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of a throwaway temp dir — a locked file on
      // Windows must not turn a real verdict into an exception.
      if (process.platform !== 'win32') cleanupError = 'could not remove the owned shard directory';
    }
  }

  const { exitCode, timedOut, groupPid } = child;
  const logWriteFailed = shardLog.failed;
  const summary = classifier.end();
  let status: FreeShardStatus = strictShardStatus({
    timedOut, exitCode, summary, expectedFiles: files.length,
    evidenceComplete: !cleanupError && !logWriteFailed && captureFailures.size === 0,
  });
  if (status === 'passed' && zeroExecutionVerdict(reporter.report().testsRan, FREE_LANE_POLICY, { promisedAll: true }) === 'passed-empty') {
    status = 'failed';
  }

  const report = reporter.report();
  if (part && status === 'failed' && exitCode === 1 && !cleanupError && !logWriteFailed && !captureFailures.size && settleEmptiedPart(part, report, log)) status = 'passed';

  explainFreeVerdict(label, status, {
    cleanupError, stateDir, exitCode, summary, expectedFiles: files.length, wallTimeoutMs,
    evidenceComplete: !cleanupError && !logWriteFailed && captureFailures.size === 0,
  });

  for (const failure of report.failures) failure.file &&= nameOf(failure.file);
  const failingFiles = status === 'passed' ? [] : [...new Set([
    ...report.failures.map((f) => f.file).filter((f): f is string => !!f),
    ...report.crashedFiles.map(nameOf),
  ])];
  const unattributedFailures = status === 'passed' ? 0
    : report.failures.filter((f) => !f.file).length
      + report.unreportedFailures
      + report.unhandledErrors.length
      + captureFailures.size
      + (logWriteFailed ? 1 : 0)
      + (cleanupError ? 1 : 0)
      + (report.sawTerminalSummary ? 0 : 1);
  const outcome: FreeShardOutcome = {
    shard: shardNumber, files: planned, status, exitCode: status === 'passed' ? 0 : exitCode, elapsedMs: Date.now() - startedAt, groupPid, failingFiles, unattributedFailures,
    ...(status === 'passed' ? {} : { failures: report.failures }),
    summary: { testsRan: report.testsRan, filesRan: report.filesRan, sawTerminalSummary: report.sawTerminalSummary },
    ...(options.testCounts ? { counts: parseJunitCounts(junitXml, files, report.testsRan, rootDir, part) } : {}),
    ...(status === 'timed-out' && report.inFlight.length ? { inFlight: report.inFlight.map(nameOf) } : {}),
  };
  log(shardEpilogue(outcome, totalShards));
  for (const line of buildRunEpilogue(status, report, outcome.elapsedMs, logPath)) log(line);
  if (part && report.failures.length) for (const line of partFailureHint(part, report.failures.map(f => f.testName))) log(line);
  if (status !== 'passed') {
    logFreeRecovery(log, outcome, {
      cleanupError, logWriteFailed, rootDir, captureIncomplete: captureFailures.size > 0 || !report.sawTerminalSummary,
    });
  }
  return outcome;
}

/** Retained private log under .context/free-test-logs; never through a link. */
function nextDefaultLogPath(rootDir: string): string {
  let directory = fs.realpathSync(rootDir);
  for (const part of ['.context', 'free-test-logs']) {
    directory = path.join(directory, part);
    const existing = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) throw new Error('Free-test log directory must not traverse links');
    if (!existing) fs.mkdirSync(directory, { mode: 0o700 });
  }
  fs.chmodSync(directory, 0o700);
  return nextShardLogPath(directory, 'gstack-free-test');
}

export function exitCodeFor(status: FreeShardStatus): number {
  if (status === 'passed') return 0;
  return status === 'timed-out' ? 124 : 1;
}

/** Per-file deadline for `--record-durations`: an explicit --wall-timeout, else the one-file default. */
export function recordingWallTimeoutMs(options: Pick<CliOptions, 'wallTimeoutExplicit' | 'wallTimeoutMs'>): number {
  return options.wallTimeoutExplicit ? options.wallTimeoutMs : wallTimeoutForShard(1);
}

/**
 * `--record-durations`: time every file in its own child (exact per-file wall,
 * immune to bun's stream buffering) and write the committed seed atomically.
 * Uses the same isolated, strictly classified children as a normal run.
 * Run against an immutable checkout; never time while editing its inputs.
 * An explicit --wall-timeout sets the per-file deadline, so a file slower than
 * the default deadline is timed in full instead of being killed and recorded
 * at the deadline.
 */
async function recordFreeTestDurations(files: string[], jobs: number, wallTimeoutMs: number, one = false): Promise<number> {
  const durations: Record<string, number> = {};
  const tests: FreeTestTimes = {};
  const failed: string[] = [];
  console.log(`[test:free] recording per-file durations: ${files.length} files across ${jobs} workers`);
  const phaseHome = guardFreeHome(files, process.env, { kind: 'concurrent', shards: jobs });
  // As in full-suite mode, finish parallel work before exclusive host-state fixtures.
  await forEachFileAlone(files.filter(file => !(file in TREE_MUTATING)), files.filter(file => file in TREE_MUTATING), jobs, async (file, index) => {
    const outcome = await runFreeShard([file], index + 1, files.length, {
      wallTimeoutMs, quiet: true, homeGuard: sharedFreeHome, onJunit: xml => { tests[file] = slowTests(junitTestTimes(xml)); },
    });
    assertSoloSeedSample(file, outcome);
    if (outcome.elapsedMs <= LONG_FILE_MS) delete tests[file];
    durations[normalizeRelativePath(file)] = outcome.elapsedMs;
    if (outcome.status !== 'passed') failed.push(file);
  });
  const homeChange = phaseHome.verify();
  if (homeChange) console.error(`[test:free] ${homeChange}`);
  if (Object.keys(durations).length !== files.length) {
    throw new Error('Duration recording was interrupted; the seed was not replaced.');
  }

  const target = process.env.GSTACK_FREE_TEST_DURATIONS ?? path.join(ROOT, FREE_TEST_DURATIONS_FILE);
  // Atomic: a killed recorder never leaves a truncated seed behind.
  writeDurationSeed(target, one ? { ...loadFreeTestDurations(), ...durations } : durations, one ? recordedAt(target) : undefined);
  if (!process.env.GSTACK_FREE_TEST_DURATIONS) writeFreeTestTimes(ROOT, one ? mergeFileTimes(readFreeTestTimes(ROOT), files, tests) : tests, one ? recordedAt(path.join(ROOT, FREE_TEST_TIMES_FILE)) : undefined);
  console.log(`[test:free] wrote ${Object.keys(durations).length} durations to ${path.relative(ROOT, target)}`);
  if (failed.length > 0 || homeChange) {
    // Failures still recorded (a red file's duration is still a real cost),
    // but surfaced loudly — recording from a broken tree deserves a look.
    console.error(`[test:free] WARNING: ${failed.length} file(s) failed while recording:`);
    for (const f of failed) console.error(`  ✗ ${f}`);
    return 1;
  }
  return 0;
}

/** Planned names as CI plans them: whole files in one child, each part of a divided file in its own. */
const runFreeNames = plannedNamesRunner(runFreeShard, () => loadFreeTestDurations() ?? {}, ROOT);
async function retryFailedFreeFiles(
  outcomes: FreeShardOutcome[], totalShards: number,
  options: Pick<CliOptions, 'wallTimeoutExplicit' | 'wallTimeoutMs' | 'verbose' | 'junitDir'>,
): Promise<{ exitCode: number; retry: FreeShardOutcome | null }> {
  let worst = Math.max(...outcomes.map(outcome => exitCodeFor(outcome.status)));
  let retry: FreeShardOutcome | null = null;
  const shardTimeout = (count: number) => options.wallTimeoutExplicit
    ? options.wallTimeoutMs : wallTimeoutForShard(count, options.wallTimeoutMs);
  // Opt-in flaky retry (GSTACK_FREE_RETRY_FLAKY=1): when every failure is an
  // attributed test failure (no timeouts, no unattributed carnage), re-run
  // just the failing files ONCE in a fresh serial shard. A clean retry
  // downgrades the run to a loud flaky-pass; a repeat failure stays a
  // failure. Default OFF: dev boxes should see flakes, not absorb them.
  // Exists for syscall-supervised sandboxes (see fullSuiteJobs) where a run
  // lands 0-1 spurious browser-timing failures under an otherwise-green
  // suite. Capped so a genuinely broken tree never masquerades as flaky.
  if (
    worst !== 0
    && process.env.GSTACK_FREE_RETRY_FLAKY === '1'
    && !isTerminationRequested()
    && outcomes.every((o) => o.status !== 'timed-out')
  ) {
    const flakyFiles = [...new Set(outcomes.flatMap((o) => o.failingFiles))]
      .filter((f): f is string => typeof f === 'string' && f.length > 0);
    // "Fully attributed" is per-failure, not per-shard: a shard with one
    // attributed failure PLUS a headerless failure / unhandled error /
    // truncated run must veto the retry — re-running only failingFiles would
    // mask the unattributable evidence as a FLAKY-PASS.
    const allAttributed = outcomes.every((o) => hasScopedFailureAttribution(o) && (o.status === 'passed'
      || (o.failingFiles.length > 0 && o.unattributedFailures === 0)));
    if (allAttributed && flakyFiles.length > 0 && flakyFiles.length <= FLAKY_RETRY_CAP) {
      console.log(`[test:free] flaky-retry: re-running ${flakyFiles.length} failing file(s) once, serially: ${flakyFiles.join(', ')}`);
      const retryOutcome = await runFreeNames(flakyFiles, totalShards + 1, totalShards + 1, {
        wallTimeoutMs: shardTimeout(flakyFiles.length),
        verbose: options.verbose,
        testCounts: true,
        ...(options.junitDir ? { junitDir: options.junitDir } : {}),
      });
      retry = retryOutcome;
      if (retryOutcome.status === 'passed') {
        console.log(`[test:free] FLAKY-PASS — ${flakyFiles.length} file(s) failed once and passed on serial retry: ${flakyFiles.join(', ')}`);
        console.log('[test:free] treat repeat offenders as real flakes worth fixing, not noise.');
        // Durable record (WS1): console lines vanish with the scrollback; the
        // ledger makes repeat offenders rankable across runs (eval:flake-rank).
        const ts = new Date().toISOString();
        // Two separate calls: `rev-parse --abbrev-ref HEAD HEAD` abbreviates
        // BOTH revs, printing the branch twice — git_sha recorded the branch
        // name (codex adversarial finding).
        const ledgerBranch = (spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: 5000 }).stdout ?? '').trim();
        const ledgerSha = (spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: 5000 }).stdout ?? '').trim();
        appendFlakeLedger(
          flakyFiles.map((file) => ({
            ts,
            runner: 'free' as const,
            kind: 'flaky-pass' as const,
            file: testFileOf(file),
            shard: outcomes.find((o) => o.failingFiles.includes(file))?.shard,
            tests: outcomes.flatMap((o) => o.failures ?? []).filter((f) => f.file === file).map((f) => ({ name: f.testName, excerpt: f.excerpt ?? [] })),
            ...(ledgerBranch ? { branch: ledgerBranch } : {}),
            ...(ledgerSha ? { git_sha: ledgerSha.slice(0, 12) } : {}),
          })),
          flakeLedgerPath(),
        );
        worst = 0;
      } else {
        console.error('[test:free] flaky-retry FAILED — the failures reproduce serially; not flaky.');
      }
    } else {
      console.log(`[test:free] flaky-retry skipped: ${allAttributed ? `${flakyFiles.length} failing file(s) exceeds cap ${FLAKY_RETRY_CAP}` : 'failures not fully attributed'}.`);
    }
  }
  return { exitCode: worst, retry };
}

async function main(): Promise<number> {
  const options = parseCliOptions(process.argv.slice(2));
  const allFiles = collectFreeTestFiles();
  if (allFiles.length === 0) {
    throw new Error('No free test files were discovered.');
  }

  if (options.ciPlan || options.ciRun || options.ciVerify) {
    // The plan binds its exact file set, so a Windows plan cannot verify as a Linux one or vice versa.
    const curation = options.windowsOnly ? curateWindowsSafe(allFiles) : null;
    const ciFiles = curation ? curation.safe : allFiles;
    const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', timeout: 5_000 });
    if (git.status !== 0 || !git.stdout.trim()) throw new Error('Cannot bind CI plan to the checkout revision');
    const revision = git.stdout.trim();
    const writeJson = (file: string, value: unknown) => {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      const temporary = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
      fs.renameSync(temporary, file);
    };
    if (options.ciPlan) {
      const durations = curation ? loadWindowsFreeTestDurations() : loadFreeTestDurations() ?? {};
      if (curation) {
        const line = windowsCurationLine(curation);
        console.error(`[test:free] ${line}`);
        appendStepSummary(line);
      }
      warnUnseededFreeFiles(ciFiles, durations);
      const budgetSeconds = options.shardBudgetSeconds;
      const divided = planNames(curation ? [] : ciFiles, durations, readFreeTestTimes(ROOT));
      const plan = budgetSeconds !== undefined
        ? createWindowsCiPlan(ciFiles, options.shardCount, budgetSeconds * 1000, durations, revision, options.shardJobs)
        : createFreeCiPlan(curation ? ciFiles : divided.names, options.shardCount, curation ? durations : divided.durations, revision, options.shardJobs, options.jobSetupSeconds);
      if (budgetSeconds !== undefined) {
        const line = `Windows plan: ${plan.shards.length} shards, heaviest ${Math.round(Math.max(...plan.shards.map(shard => shard.predictedMs)) / 1000)} s of a ${budgetSeconds} s budget`;
        console.error(`[test:free] ${line}`);
        appendStepSummary(line);
      }
      validateFreeCiPlan(plan, ciFiles, revision);
      const matrix = ciPlanMatrix(plan, options.jobSetupSeconds);
      if ('include' in matrix) {
        const line = `job timeout per shard (runner wall + flaky retry + ${options.jobSetupSeconds} s setup): ${matrix.include.map(entry => `${entry.shard}=${entry.timeout_minutes}m`).join(' ')}`;
        console.error(`[test:free] ${line}`);
        appendStepSummary(line);
      }
      writeJson(options.ciPlan, plan);
      console.log(JSON.stringify(matrix));
      return 0;
    }
    const plan = JSON.parse(fs.readFileSync((options.ciRun ?? options.ciVerify)!, 'utf8')) as FreeCiPlan;
    validateFreeCiPlan(plan, ciFiles, revision);
    if (options.ciVerify) {
      const results = fs.readdirSync(options.results!).filter(file => file.endsWith('.json'))
        .map(file => JSON.parse(fs.readFileSync(path.join(options.results!, file), 'utf8')) as FreeCiResult);
      for (const section of ciHealthSummary(plan, results)) {
        console.log(`[test:free] ${section}`);
        appendStepSummary(section);
      }
      verifyFreeCiResults(plan, results);
      console.log(`[test:free] CI PASS: ${ciFiles.length} files across ${results.length} isolated shards; slowest ${Math.round(Math.max(...results.map(result => result.outcome.elapsedMs + (result.retry?.elapsedMs ?? 0))) / 1000)}s including retries`);
      return 0;
    }
    const shard = plan.shards[options.shardIndex! - 1];
    if (!shard || shard.shard !== options.shardIndex) throw new Error('CI shard index is outside the plan');
    const jobs = options.jobs ?? shard.jobs ?? 1;
    validateJobsForShard(jobs, shard.files.length, shard.shard);
    const durations = curation ? loadWindowsFreeTestDurations() : planNames(ciFiles, loadFreeTestDurations() ?? {}, readFreeTestTimes(ROOT)).durations;
    const scopedDurations = Object.fromEntries(ciFiles.flatMap(f => {
      const ms = durations[normalizeRelativePath(f)];
      return typeof ms === 'number' ? [[f, ms]] : [];
    }));
    const globalFallback = p99DurationFallback(scopedDurations);
    const { result, exitCode } = await runCiShard({
      plan, shard, revision, jobs, verbose: options.verbose, context: ciRunContext(options.ciRun!),
      wallTimeoutMs: options.wallTimeoutExplicit ? options.wallTimeoutMs
        : wallTimeoutForPackedShard(shard.predictedMs, options.wallTimeoutMs, shard.files.length),
    }, {
      runShard: (files, shardNumber, totalShards, runOptions) => runFreeNames(files, shardNumber, totalShards, { ...runOptions, ...(options.junitDir ? { junitDir: options.junitDir } : {}), ...(curation ? {} : { onJunit: xml => slowFileWarnings(shard.files, junitFileTimes(xml), durations).forEach(line => console.log(line)) }) }),
      retry: outcomes => retryFailedFreeFiles(outcomes, plan.shards.length, options),
      pack: (files, count) => packShardsByDuration(files, count, durations, globalFallback).shards,
      isSerial: runsSerialUnderJobs,
      terminationRequested: isTerminationRequested,
    });
    writeJson(options.result!, result);
    return exitCode;
  }

  let files = allFiles;
  if (options.filesFrom) {
    files = readFilesFrom(options.filesFrom, allFiles);
    console.log(`[test:free] files-from ${options.filesFrom}: ${files.length} files, sha256=${filesDigest(files)}`);
  }
  if (options.quick) {
    const missing = QUICK_CORE.filter(file => !allFiles.includes(file));
    if (missing.length) throw new Error(`Quick core files missing: ${missing.join(', ')}`);
    const durations = loadFreeTestDurations() ?? {};
    files = selectQuickFreeFiles(allFiles, durations);
    const unknown = allFiles.filter(file => durations[file] === undefined && !QUICK_CORE.includes(file)).length;
    console.log(`[test:free] QUICK SUBSET: ${files.length}/${allFiles.length} files; ${unknown} unclassified and ${allFiles.length - files.length - unknown} slow files excluded. Full CI remains required; this is not release acceptance.`);
  }
  let curationReport: CurationResult | null = null;
  if (options.windowsOnly) {
    curationReport = curateWindowsSafe(allFiles);
    files = curationReport.safe;
    console.log(`[test:free] ${windowsCurationLine(curationReport)}`);
    if (options.listOnly && curationReport.excluded.length > 0) {
      console.log('\nExcluded (POSIX-fragile):');
      for (const { file, reason } of curationReport.excluded) {
        console.log(`  - ${file}  [${reason}]`);
      }
    }
  }

  if (options.listOnly) {
    console.log(`\nDiscovered ${files.length} test files.`);
    for (const file of files) console.log(`  ${file}`);
    return 0;
  }

  if (options.recordFile && !allFiles.includes(options.recordFile)) throw new Error(`--record-file ${options.recordFile}: not a free test file (bun run scripts/test-free-shards.ts --list names them)`);
  if (options.recordFile) return recordFreeTestDurations([options.recordFile], 1, recordingWallTimeoutMs(options), true);
  if (options.recordDurations) return recordFreeTestDurations(files, fullSuiteJobs(), recordingWallTimeoutMs(options));
  if (options.attributeHome) return attributeFreeHomeWriters(files.filter(file => !(file in TREE_MUTATING)), files.filter(file => file in TREE_MUTATING),
    fullSuiteJobs(), (file, index, homeGuard) => runFreeShard([file], index + 1, files.length, { wallTimeoutMs: wallTimeoutForShard(1), quiet: true, log: () => {}, homeGuard }));

  if (options.dryRun) {
    const shards = assignFilesToShards(files, options.shardCount);
    const occupied = shards.filter((s) => s.length > 0).length;
    console.log(
      `\nWould run ${files.length} files across ${shards.length} shards (${occupied} occupied). `
      + 'Without --shard, the full suite runs as N concurrent shard processes '
      + '(plus an exclusive host-state shard) instead.',
    );
    for (const line of formatShardSummary(shards)) console.log(line);
    return 0;
  }

  if (options.shardIndex !== null) {
    // Bounds-check against the REQUESTED shard count, not post-assignment
    // occupancy — indices must be stable for a CI matrix, and an empty shard
    // is a valid fast no-op.
    if (!Number.isInteger(options.shardIndex) || options.shardIndex < 1 || options.shardIndex > options.shardCount) {
      throw new Error(`--shard must be between 1 and ${options.shardCount}. Received: ${options.shardIndex}`);
    }
    const shards = assignFilesToShards(files, options.shardCount);
    const outcome = await runFreeShard(shards[options.shardIndex - 1], options.shardIndex, options.shardCount, {
      wallTimeoutMs: options.wallTimeoutMs,
      verbose: options.verbose,
    });
    return exitCodeFor(outcome.status);
  }

  // Full-suite mode: N concurrent shard PROCESSES, serial within each — the
  // paid runner's proven model. One `bun test --parallel` invocation was
  // tried first (decision V3) and abandoned after three distinct
  // worker-runtime pathologies in a single day on Bun 1.3.13: a segfault
  // whose crashed-worker retry wedged the run (security-live-playwright), a
  // gated file's still-running file-level hooks stalling a worker
  // (compare-board), and spawn-heavy files hanging workers under load
  // (session-runner-timeout). Plain child processes have none of these:
  // proven spawn semantics, per-shard group-kill, per-shard logs, and a
  // wedge only ever costs its own shard.
  const jobs = fullSuiteJobs();
  // Phase split: exclusive host-state fixtures run AFTER the parallel shards,
  // so their shared process or filesystem state cannot interfere with readers.
  const exclusive = files.filter((f) => f in TREE_MUTATING);
  const readers = files.filter((f) => !(f in TREE_MUTATING));
  const durations = loadFreeTestDurations();
  if (durations) warnUnseededFreeFiles(files, durations);
  const packed = durations ? packShardsByDuration(readers, jobs, durations) : null;
  const shards = packed ? packed.shards : assignFilesToShards(readers, jobs);
  const totalShards = jobs + (exclusive.length > 0 ? 1 : 0);
  console.log(`[test:free] full suite: ${readers.length} files across ${jobs} shard processes`
    + (packed ? ' (duration-packed)' : '')
    + (exclusive.length > 0 ? `, then ${exclusive.length} exclusive host-state file(s) serially` : ''));
  if (packed) {
    // One line per shard so a packing regression is diagnosable from any log.
    packed.predictedMs.forEach((ms, i) => {
      console.log(`[test:free]   shard ${i + 1}: ${shards[i].length} files, predicted ~${Math.round(ms / 1000)}s`);
    });
  }
  const shardTimeout = (fileCount: number): number =>
    options.wallTimeoutExplicit ? options.wallTimeoutMs : wallTimeoutForShard(fileCount, options.wallTimeoutMs);
  const phaseHome = guardFreeHome(readers, process.env, { kind: 'concurrent', shards: shards.length });
  const outcomes = await Promise.all(
    shards.map((shardFiles, index) => runFreeShard(shardFiles, index + 1, totalShards, {
      homeGuard: sharedFreeHome,
      // Packed shards get duration-aware walls: LPT decouples file count from
      // cost BY DESIGN, so the 5s/file heuristic would undersize a shard
      // holding few expensive files.
      wallTimeoutMs: packed && !options.wallTimeoutExplicit
        ? wallTimeoutForPackedShard(packed.predictedMs[index], options.wallTimeoutMs, shardFiles.length)
        : shardTimeout(shardFiles.length),
      verbose: options.verbose,
      ...(options.junitDir ? { junitDir: options.junitDir } : {}),
    })),
  );
  const homeChange = phaseHome.verify();
  if (homeChange) console.error(`[test:free] ${homeChange}`);
  // Cancellation stops the run: don't launch the exclusive host-state shard
  // after a SIGINT/SIGTERM already killed the parallel phase.
  if (exclusive.length > 0 && !isTerminationRequested()) {
    const exclusiveOutcome = await runFreeShard(exclusive, totalShards, totalShards, {
      wallTimeoutMs: shardTimeout(exclusive.length),
      verbose: options.verbose,
      ...(options.junitDir ? { junitDir: options.junitDir } : {}),
    });
    if (exclusiveOutcome.status !== 'passed') {
      // Fixture safety rests on each test restoring default state itself; a
      // SIGKILL at the wall deadline (or a mid-regeneration crash) defeats
      // that by construction. Say so, loudly, before someone commits
      // regenerated SKILL.md / .agents artifacts by accident.
      const dirty = spawnSyncGitStatusGenerated();
      if (dirty.length > 0) {
        console.error('[test:free] ⚠ exclusive host-state shard did not finish cleanly — generated artifacts are dirty:');
        for (const line of dirty.slice(0, 20)) console.error(`[test:free]   ${line}`);
        console.error('[test:free]   restore with: bun run gen:skill-docs (or git checkout -- <paths>)');
      }
    }
    outcomes.push(exclusiveOutcome);
  }

  const exitCode = Math.max(homeChange ? 1 : 0, (await retryFailedFreeFiles(outcomes, totalShards, options)).exitCode);
  const failingFiles = [...new Set(outcomes.flatMap(outcome => outcome.failingFiles))].sort();
  if (exitCode !== 0 && failingFiles.length) console.log(`[test:free] FAILED FILES: ${failingFiles.join(' ')}`);
  if (options.filesFrom) {
    // The machine-read result for a remote gate: tests from each shard's own summary; failed counts failing files, plus one per failed shard with none attributed.
    const tests = outcomes.reduce((sum, outcome) => sum + (outcome.summary?.testsRan ?? 0), 0);
    const failing = outcomes.filter(outcome => outcome.status !== 'passed');
    const failed = exitCode === 0 ? 0 : Math.max(1, new Set(failing.flatMap(outcome => outcome.failingFiles)).size + failing.filter(outcome => !outcome.failingFiles.length).length);
    console.log(`[test:free] FILES-FROM RESULT: files=${files.length} tests=${tests} failed=${failed} exit=${exitCode}`);
  }
  return exitCode;
}

/** Dirty generated artifacts (SKILL.md / host outputs) after a failed exclusive shard. */
function spawnSyncGitStatusGenerated(): string[] {
  const result = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0 || !result.stdout) return [];
  return result.stdout.split('\n').filter((line) =>
    /SKILL\.md$/.test(line) || line.includes('.agents/') || line.includes('.factory/'));
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`[test:free] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
