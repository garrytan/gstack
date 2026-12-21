/**
 * gstack-bug-mine CLI — mine git bug-fix history, detect property-based testing
 * frameworks statically, and verify candidate tests by reverting historical
 * production hunks inside an isolated scratch git worktree.
 */
import * as path from 'node:path';
import { sanitizeRetroField } from './bug-mine-concentrate';
import {
  concentrateBugHistory,
  DEFAULT_MINE_LIMIT,
  DEFAULT_MINE_MAX_COMMITS,
  mineBugHistory,
  resolveRepoRoot,
  type ConcentrateResult,
  type MineResult,
} from './bug-mine-git';
import { detectPbt, type DetectPbtResult } from './bug-mine-pbt';
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  verifyBugTest,
  type VerifyResult,
} from './bug-mine-verify';

export * from './bug-mine-classify';
export * from './bug-mine-concentrate';
export * from './bug-mine-git';
export * from './bug-mine-pbt';
export * from './bug-mine-verify';
export * from './bug-mine-worktree';

export interface IoStreams {
  out: (text: string) => void;
  err: (text: string) => void;
}

const DEFAULT_IO: IoStreams = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

export const HELP_TEXT = `gstack-bug-mine — mine git bug-fix history and verify property tests via isolated revert mutation

Usage:
  gstack-bug-mine mine [options]         Scan git history for ranked bug-fix candidates (alias: list)
  gstack-bug-mine concentrate [options]  Dedupe incidents, normalize by exposure/KLOC, or emit ABSTAIN
  gstack-bug-mine detect-pbt [options]   Statically detect installed PBT frameworks and test runners (alias: detect)
  gstack-bug-mine verify [options]       Prove a test passes on HEAD and fails when a historical bug fix is reverted

Subcommand options:

  mine (alias: list):
    --repo <dir>              Repository path (default: current working directory)
    --since <date|ref>        Limit scan to commits after a date (e.g. "180 days ago", "2025-01-01") or git ref
    --limit <n>               Maximum ranked candidates to return (default: ${DEFAULT_MINE_LIMIT})
    --max-commits <n>         Maximum non-merge commits to inspect (default: ${DEFAULT_MINE_MAX_COMMITS})
    --path <path>             Filter history to path (repeatable; passed safely after --)
    --include-test-only       Include bug commits touching only test files
    --json                    Output structured JSON

  concentrate:
    --repo <dir>              Repository path (default: current working directory)
    --ref <ref>               Git ref to inspect (default: HEAD)
    --since <date|ref>        Window start date or git ref
    --until <date>            Window end date
    --since-epoch <seconds>   Window start unix epoch seconds (used by gstack-retro-metrics)
    --until-epoch <seconds>   Window end unix epoch seconds
    --limit <n>               Maximum concentration entries to return (default: 10; 3 with --retro)
    --max-commits <n>         Maximum commits to inspect (default: ${DEFAULT_MINE_MAX_COMMITS})
    --path <path>             Filter history to path (repeatable; passed safely after --)
    --retro                   Emit compact /retro key-value lines (COMMIT_TYPES, FIX_RATIO, DEFECT_CONCENTRATIONS)
    --json                    Output structured JSON

  detect-pbt (alias: detect):
    --repo <dir>              Directory or repository path to inspect (default: current working directory)
    --json                    Output structured JSON

  verify:
    --commit <sha>            Historical bug-fix commit to reverse-apply (required)
    --test-cmd <cmd>          Direct test command (no shell metacharacters; e.g. "bun test test/foo.test.ts")
    --test-file <path>        Candidate test file path (alias: --test); auto-selects runner if --test-cmd omitted
    -- <cmd> [args...]        Pass raw test executable and arguments directly without string tokenization
    --repo <dir>              Repository path (default: current working directory)
    --timeout <seconds>       Per-run timeout in seconds (default: ${DEFAULT_VERIFY_TIMEOUT_MS / 1000})
    --timeout-is-failure      Treat a timeout on the reverted buggy state as VERIFIED (for infinite-loop bugs)
    --json                    Output structured JSON

Exit codes:
  0   Success (for verify: verdict is VERIFIED)
  1   Verification did not prove bug detection (WEAK_TEST, HEAD_FAILED, APPLY_CONFLICT, REVERT_BUILD_ERROR, TIMEOUT, RUNNER_ERROR)
  2   Usage error or invalid repository/commit arguments
`;

function parsePositiveInt(raw: string, flag: string, max: number): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || n > max) {
    throw new Error(`${flag} must be between 1 and ${max}, got "${raw}"`);
  }
  return n;
}

function parsePositiveNumber(raw: string, flag: string, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    throw new Error(`${flag} must be a positive number <= ${max}, got "${raw}"`);
  }
  return n;
}

function truncateCell(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 3))}...`;
}

export function formatMineTable(result: MineResult): string {
  const lines: string[] = [];
  const winBits = [
    `scanned=${result.scannedCommits}`,
    `matched=${result.matchedBugCommits}`,
    `showing=${result.candidates.length}`,
  ];
  if (result.window.since) winBits.push(`since=${result.window.since}`);
  if (result.window.paths.length > 0) winBits.push(`paths=${result.window.paths.join(',')}`);
  lines.push(`BUG_MINE: ${winBits.join(' ')}`);

  if (result.candidates.length === 0) {
    lines.push('No matching bug-fix commits found in the scanned window.');
    return `${lines.join('\n')}\n`;
  }

  lines.push('');
  lines.push(
    `${'SCORE'.padEnd(6)} ${'RECURR'.padEnd(6)} ${'SHA'.padEnd(10)} ${'DATE'.padEnd(10)} ${'DIFF'.padEnd(10)} ${'TOP PROD FILE'.padEnd(32)} SUBJECT`,
  );
  lines.push('-'.repeat(110));

  for (const c of result.candidates) {
    const diffStr = `+${c.diffStats.insertions}/-${c.diffStats.deletions}`;
    const topFile = c.recurrence.hotspotFile || c.productionFiles[0] || '-';
    const recurStr = `${c.recurrence.maxFileBugFixes}x`;
    lines.push(
      `${String(c.score).padEnd(6)} ${recurStr.padEnd(6)} ${c.shortSha.padEnd(10)} ${c.date.slice(0, 10).padEnd(10)} ${truncateCell(diffStr, 10).padEnd(10)} ${truncateCell(topFile, 32).padEnd(32)} ${truncateCell(c.subject, 52)}`,
    );
  }

  if (result.hotspots.length > 0) {
    lines.push('');
    lines.push('Hotspot files (most recurring bug fixes):');
    for (const h of result.hotspots.slice(0, 10)) {
      lines.push(`  ${String(h.bugFixCount).padStart(3)}x  ${h.file}  (latest: ${h.latestDate.slice(0, 10)})`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatConcentrationTable(result: ConcentrateResult): string {
  const { analysis } = result;
  const { intentSummary: intent, dedupe } = analysis;
  const lines = [
    `BUG_MINE_CONCENTRATE: status=${analysis.status} scanned=${result.scannedCommits} incidents=${dedupe.distinctIncidents}/${dedupe.rawDefectCommits}raw dedup=${dedupe.dedupRatio}x baseline=${Math.round(analysis.baselineDefectShare * 100)}% threshold=${Math.round(analysis.requiredDefectShare * 100)}% excluded_noise=${analysis.excludedNoiseTouches}`,
    `FIX_RATIO: ${intent.fixRatioDisplay}`,
    `FIX_RATIO_CLASSIFIED: ${intent.fixRatioClassifiedDisplay}`,
  ];
  if (analysis.status === 'abstain') {
    lines.push(`ABSTAIN (${analysis.abstainReason}): ${analysis.abstainDetail}`);
    return `${lines.join('\n')}\n`;
  }
  lines.push('', `${'SCORE'.padEnd(7)} ${'INC/RAW'.padEnd(9)} ${'TOUCH'.padEnd(6)} ${'FIX%'.padEnd(10)} ${'INC/KLOC'.padEnd(9)} FILE`, '-'.repeat(92));
  for (const f of analysis.files) {
    lines.push(
      `${f.score.toFixed(1).padEnd(7)} ${`${f.distinctIncidents}/${f.rawDefectCommits}`.padEnd(9)} ${String(f.totalTouches).padEnd(6)} ${`${Math.round(f.defectShare * 100)}%(${f.enrichment.toFixed(1)}x)`.padEnd(10)} ${(f.incidentsPerKloc !== null ? f.incidentsPerKloc.toFixed(1) : 'n/a').padEnd(9)} ${f.file}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatRetroConcentration(result: ConcentrateResult): string {
  const { analysis } = result;
  const { intentSummary: intent, dedupe } = analysis;
  const lines = [
    `SCANNED_COMMITS: ${result.scannedCommits}`,
    `COMMIT_TYPES: ${sanitizeRetroField(intent.commitTypesDisplay)}`,
    `FIX_RATIO: ${sanitizeRetroField(intent.fixRatioDisplay)}`,
    `FIX_RATIO_CLASSIFIED: ${sanitizeRetroField(intent.fixRatioClassifiedDisplay)}`,
  ];
  if (analysis.status === 'abstain') {
    lines.push(`DEFECT_CONCENTRATIONS: ABSTAIN (${analysis.abstainReason}: ${sanitizeRetroField(analysis.abstainDetail ?? '')})`);
    return `${lines.join('\n')}\n`;
  }
  lines.push(
    `DEFECT_CONCENTRATIONS: ok (incidents=${dedupe.distinctIncidents}/${dedupe.rawDefectCommits}raw, dedup=${dedupe.dedupRatio}x, baseline=${Math.round(analysis.baselineDefectShare * 100)}%, excluded_noise=${analysis.excludedNoiseTouches})`,
  );
  for (const f of analysis.files.slice(0, 3)) {
    const kloc = f.incidentsPerKloc !== null ? f.incidentsPerKloc.toFixed(1) : 'n/a';
    lines.push(
      `DEFECT_CONCENTRATION: ${sanitizeRetroField(f.file)}|incidents=${f.distinctIncidents}/${f.rawDefectCommits}raw|touches=${f.totalTouches}|fix_share=${Math.round(f.defectShare * 100)}%(${f.enrichment.toFixed(1)}x)|inc_per_kloc=${kloc}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatDetectPbt(result: DetectPbtResult): string {
  const lines: string[] = [];
  lines.push(
    `BUG_MINE_PBT: ecosystems=${result.ecosystems.join(',') || 'none'} installed=${result.installed.length} runner=${result.suggestedRunner ?? 'none'}`,
  );

  if (result.installed.length > 0) {
    lines.push('');
    lines.push('Installed property-based testing libraries:');
    for (const lib of result.installed) {
      const ver = lib.versionSpec ? ` (${lib.versionSpec})` : '';
      const kind = lib.builtin ? ' [stdlib]' : '';
      lines.push(`  - ${lib.name}${ver}${kind}  [${lib.ecosystem}, ${lib.manifest}]`);
    }
  } else {
    lines.push('No property-based testing libraries detected in repository manifests.');
  }

  if (result.runners.length > 0) {
    lines.push('');
    lines.push('Suggested test runner commands:');
    for (const r of result.runners) {
      lines.push(`  - ${r.ecosystem}: ${r.command}  (${r.source})`);
    }
  }

  if (result.recommendations.length > 0) {
    lines.push('');
    lines.push('Install suggestions:');
    for (const rec of result.recommendations) {
      lines.push(`  - ${rec.ecosystem} (${rec.library}): ${rec.installCommand}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatVerifyResult(result: VerifyResult): string {
  const headState = !result.headRun
    ? 'skipped'
    : result.headRun.passed
      ? 'pass'
      : result.headRun.failureKind === 'timeout'
        ? 'timeout'
        : result.headRun.failureKind === 'runner_error'
          ? 'error'
          : 'fail';
  const revState = !result.revertedRun
    ? 'skipped'
    : result.revertedRun.passed
      ? 'pass'
      : result.revertedRun.failureKind === 'compile_or_load_error'
        ? 'build_error'
        : result.revertedRun.failureKind === 'timeout'
          ? 'timeout'
          : result.revertedRun.failureKind === 'runner_error'
            ? 'error'
            : 'fail';

  const lines: string[] = [
    `Commit:   ${result.shortSha}${result.subject ? ` — ${result.subject}` : ''}`,
    `Command:  ${result.command.join(' ')}`,
    `Prod:     ${result.productionFiles.join(', ') || '(none)'}`,
  ];
  if (result.skippedTestFiles.length > 0) {
    lines.push(`Skipped:  ${result.skippedTestFiles.join(', ')} (test files kept intact)`);
  }
  if (result.syncedTestFiles.length > 0) {
    lines.push(`Synced:   ${result.syncedTestFiles.join(', ')} (working-tree test copied to scratch worktree)`);
  }
  lines.push(`Reason:   ${result.reason}`);
  lines.push(
    `BUG_MINE_VERIFY: verdict=${result.verdict} commit=${result.shortSha} head=${headState} reverted=${revState} cleaned=${result.worktreeCleaned}`,
  );
  return `${lines.join('\n')}\n`;
}

function handleMine(args: string[], io: IoStreams): number {
  let repo = process.cwd();
  let since: string | undefined;
  let limit = DEFAULT_MINE_LIMIT;
  let maxCommits = DEFAULT_MINE_MAX_COMMITS;
  const paths: string[] = [];
  let includeTestOnly = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') {
      io.out(HELP_TEXT);
      return 0;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--include-test-only') {
      includeTestOnly = true;
    } else if (a === '--repo') {
      const v = args[++i];
      if (!v) throw new Error('--repo requires a directory path');
      repo = v;
    } else if (a === '--since') {
      const v = args[++i];
      if (!v) throw new Error('--since requires a date or git ref');
      since = v;
    } else if (a === '--limit') {
      const v = args[++i];
      if (!v) throw new Error('--limit requires a positive integer');
      limit = parsePositiveInt(v, '--limit', 1000);
    } else if (a === '--max-commits') {
      const v = args[++i];
      if (!v) throw new Error('--max-commits requires a positive integer');
      maxCommits = parsePositiveInt(v, '--max-commits', 20_000);
    } else if (a === '--path') {
      const v = args[++i];
      if (!v) throw new Error('--path requires a path value');
      paths.push(v);
    } else {
      throw new Error(`Unknown flag for mine: ${a}`);
    }
  }

  const result = mineBugHistory({ repo, since, limit, maxCommits, paths, includeTestOnly });
  io.out(json ? `${JSON.stringify(result, null, 2)}\n` : formatMineTable(result));
  return 0;
}

function parseEpochInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flag} must be unix epoch seconds, got "${raw}"`);
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n)) throw new Error(`${flag} out of range: "${raw}"`);
  return n;
}

function handleConcentrate(args: string[], io: IoStreams): number {
  const opts: { repo: string; ref?: string; since?: string; until?: string; sinceEpoch?: number; untilEpoch?: number; limit?: number; maxCommits?: number | null; paths: string[] } = {
    repo: process.cwd(), paths: [],
  };
  let retro = false;
  let json = false;
  const need = (i: number, flag: string) => {
    const v = args[i];
    if (!v) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') { io.out(HELP_TEXT); return 0; }
    else if (a === '--json') json = true;
    else if (a === '--retro') retro = true;
    else if (a === '--repo') opts.repo = need(++i, a);
    else if (a === '--ref') opts.ref = need(++i, a);
    else if (a === '--since') opts.since = need(++i, a);
    else if (a === '--until') opts.until = need(++i, a);
    else if (a === '--since-epoch') opts.sinceEpoch = parseEpochInt(need(++i, a), a);
    else if (a === '--until-epoch') opts.untilEpoch = parseEpochInt(need(++i, a), a);
    else if (a === '--limit') opts.limit = parsePositiveInt(need(++i, a), a, 200);
    else if (a === '--max-commits') opts.maxCommits = parsePositiveInt(need(++i, a), a, 20_000);
    else if (a === '--path') opts.paths.push(need(++i, a));
    else throw new Error(`Unknown flag for concentrate: ${a}`);
  }
  const result = concentrateBugHistory({ ...opts, limit: opts.limit ?? (retro ? 3 : 10), maxCommits: opts.maxCommits === undefined ? (retro ? null : DEFAULT_MINE_MAX_COMMITS) : opts.maxCommits });
  io.out(json ? `${JSON.stringify(result, null, 2)}\n` : retro ? formatRetroConcentration(result) : formatConcentrationTable(result));
  return 0;
}

function handleDetectPbt(args: string[], io: IoStreams): number {
  let repo = process.cwd();
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') {
      io.out(HELP_TEXT);
      return 0;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--repo') {
      const v = args[++i];
      if (!v) throw new Error('--repo requires a directory path');
      repo = v;
    } else {
      throw new Error(`Unknown flag for detect-pbt: ${a}`);
    }
  }

  let root = path.resolve(repo);
  try {
    root = resolveRepoRoot(repo);
  } catch {
    // Allow static manifest detection even outside a git repo.
  }

  const result = detectPbt(root);
  io.out(json ? `${JSON.stringify(result, null, 2)}\n` : formatDetectPbt(result));
  return 0;
}

async function handleVerify(args: string[], io: IoStreams): Promise<number> {
  let repo = process.cwd();
  let commit: string | undefined;
  let testCmd: string | undefined;
  let testFile: string | undefined;
  let testArgv: string[] | undefined;
  let timeoutSeconds: number | undefined;
  let timeoutIsFailure = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      testArgv = args.slice(i + 1);
      if (testArgv.length === 0) throw new Error('Expected command arguments after "--"');
      break;
    }
    if (a === '--help' || a === '-h') {
      io.out(HELP_TEXT);
      return 0;
    } else if (a === '--json') {
      json = true;
    } else if (a === '--timeout-is-failure') {
      timeoutIsFailure = true;
    } else if (a === '--repo') {
      const v = args[++i];
      if (!v) throw new Error('--repo requires a directory path');
      repo = v;
    } else if (a === '--commit') {
      const v = args[++i];
      if (!v) throw new Error('--commit requires a commit SHA or ref');
      commit = v;
    } else if (a === '--test-cmd' || a === '--cmd') {
      const v = args[++i];
      if (!v) throw new Error(`${a} requires a command string`);
      testCmd = v;
    } else if (a === '--test-file' || a === '--test') {
      const v = args[++i];
      if (!v) throw new Error(`${a} requires a file path`);
      testFile = v;
    } else if (a === '--timeout') {
      const v = args[++i];
      if (!v) throw new Error('--timeout requires seconds');
      timeoutSeconds = parsePositiveNumber(v, '--timeout', 3600);
    } else {
      throw new Error(`Unknown flag for verify: ${a}`);
    }
  }

  if (!commit) throw new Error('verify requires --commit <sha>');
  if (testCmd !== undefined && testArgv !== undefined) {
    throw new Error('Pass either --test-cmd or -- <argv...>, not both');
  }

  const result = await verifyBugTest({
    repo,
    commit,
    testCmd,
    testArgv,
    testFile,
    timeoutSeconds,
    timeoutIsFailure,
  });

  io.out(json ? `${JSON.stringify(result, null, 2)}\n` : formatVerifyResult(result));
  return result.verified ? 0 : 1;
}

export async function bugMineMain(argv: string[], io: IoStreams = DEFAULT_IO): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    io.out(HELP_TEXT);
    return 0;
  }

  try {
    if (sub === 'mine' || sub === 'list') return handleMine(rest, io);
    if (sub === 'concentrate') return handleConcentrate(rest, io);
    if (sub === 'detect-pbt' || sub === 'detect') return handleDetectPbt(rest, io);
    if (sub === 'verify') return await handleVerify(rest, io);
    io.err(`gstack-bug-mine: unknown subcommand "${sub}"\n\n${HELP_TEXT}`);
    return 2;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.err(`gstack-bug-mine: ${msg}\n`);
    return 2;
  }
}
