/**
 * Isolated revert-mutation verification for gstack-bug-mine.
 * Proves a candidate property test PASSES at HEAD and FAILS when the
 * historical bug-fix commit's production-file hunks are reverse-applied
 * inside a detached scratch git worktree (never mutating the user's checkout).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { classifyPath, normalizePosixPath } from './bug-mine-classify';
import { assertSafeGitRef, resolveRepoRoot, runGit, runGitBuffer } from './bug-mine-git';
import { inferTestRunnerForFile } from './bug-mine-pbt';
import {
  cleanupScratchWorktree,
  createScratchWorktree,
  executeTestCommandAsync,
  killActiveTestProcesses,
  realpathSyncSafe,
  resetWorktreeBetweenRuns,
  syncCandidateTestsIntoWorktree,
  type ScratchWorktreeHandle,
} from './bug-mine-worktree';

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;

export type VerifyVerdict =
  | 'VERIFIED'
  | 'WEAK_TEST'
  | 'HEAD_FAILED'
  | 'APPLY_CONFLICT'
  | 'REVERT_BUILD_ERROR'
  | 'TIMEOUT'
  | 'RUNNER_ERROR'
  | 'NO_PROD_CHANGES'
  | 'NO_PARENT_COMMIT'
  | 'MERGE_COMMIT';

export type FailureKind =
  | 'assertion_or_runtime'
  | 'compile_or_load_error'
  | 'timeout'
  | 'runner_error';

export interface CommandRunResult {
  passed: boolean;
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  timedOut: boolean;
  spawnError: string | null;
  failureKind: FailureKind | null;
  stdout: string;
  stderr: string;
}

export interface ApplyResult {
  applied: boolean;
  conflict: boolean;
  error: string | null;
}

export interface VerifyOptions {
  repo: string;
  commit: string;
  testCmd?: string;
  testArgv?: string[];
  testFile?: string;
  timeoutSeconds?: number;
  timeoutIsFailure?: boolean;
}

export interface VerifyResult {
  verdict: VerifyVerdict;
  verified: boolean;
  repoRoot: string;
  commit: string;
  shortSha: string;
  subject: string;
  productionFiles: string[];
  skippedTestFiles: string[];
  skippedOtherFiles: string[];
  syncedTestFiles: string[];
  command: string[];
  headRun: CommandRunResult | null;
  applyResult: ApplyResult | null;
  revertedRun: CommandRunResult | null;
  reason: string;
  worktreeCleaned: boolean;
}

const SHELL_DISALLOWED_UNQUOTED = new Set([';', '|', '&', '<', '>', '`', '$', '(', ')', '\n', '\r']);

export function parseCommandArgv(cmd: string): string[] {
  const input = cmd.trim();
  if (!input) throw new Error('Test command cannot be empty');

  const argv: string[] = [];
  let cur = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) throw new Error('Unterminated backslash escape in --test-cmd');
        cur += next;
        i += 1;
      } else if (ch === '`' || (ch === '$' && input[i + 1] === '(')) {
        throw new Error(
          'Shell command substitution is not allowed in --test-cmd; pass a direct command or use -- <argv...>',
        );
      } else {
        cur += ch;
      }
      continue;
    }

    if (SHELL_DISALLOWED_UNQUOTED.has(ch)) {
      throw new Error(
        `Shell metacharacter "${ch === '\n' || ch === '\r' ? '\\n' : ch}" is not allowed in --test-cmd; pass a direct executable and arguments or use -- <argv...>`,
      );
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        argv.push(cur);
        cur = '';
        hasToken = false;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) throw new Error('Unterminated backslash escape in --test-cmd');
      cur += next;
      hasToken = true;
      i += 1;
    } else {
      cur += ch;
      hasToken = true;
    }
  }

  if (quote !== null) throw new Error(`Unterminated ${quote} quote in --test-cmd`);
  if (hasToken) argv.push(cur);
  if (argv.length === 0) throw new Error('Test command cannot be empty');
  return argv;
}

const TEST_EXECUTION_FAILURE_PATTERNS = [
  /^\(fail\)\s/m,
  /\bFAILED\b.*::/,
  /\bAssertionError\b/,
  /^\s*---\s+FAIL:/m,
  /\btest result:\s+FAILED\./,
];

const COMPILE_OR_LOAD_ERROR_PATTERNS = [
  /# Unhandled error between tests/,
  /\bTest suite failed to run\b/i,
  /\bSyntaxError:/,
  /\bIndentationError:/,
  /\bImportError:/,
  /\bModuleNotFoundError:/,
  /\bCannot find module\b/i,
  /\bCannot find package\b/i,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bERR_UNSUPPORTED_DIR_IMPORT\b/,
  /\bERR_UNKNOWN_FILE_EXTENSION\b/,
  /\bFailed to load url\b/i,
  /\bFailed to resolve import\b/i,
  /^\s*FAIL\s+\S+\s+\[\s*\S+\s*\]/m,
  /\bResolveMessage:/,
  /\bExport named ['"][^'"]+['"] not found\b/i,
  /\bdoes not provide an export named\b/i,
  /\bTS\d{4}:/,
  /\berror\[E\d{4}\]:/,
  /\bcould not compile\b/i,
  /\[build failed\]|\[setup failed\]/i,
  /^ERROR collecting\b/m,
  /\bNo tests found\b/i,
  /^error:\s+Expected\b/m,
];

export function classifyRunFailure(run: {
  exitCode: number | null;
  signal?: string | null;
  timedOut: boolean;
  spawnError: string | null;
  stdout: string;
  stderr: string;
}): FailureKind | null {
  if (run.spawnError) return 'runner_error';
  if (run.timedOut) return 'timeout';
  if (run.exitCode === 0) return null;
  if (run.exitCode === null) return 'runner_error';

  const combined = `${run.stdout}\n${run.stderr}`;
  const hasCompileOrLoad = COMPILE_OR_LOAD_ERROR_PATTERNS.some((re) => re.test(combined));
  const hasTestExecFailure = TEST_EXECUTION_FAILURE_PATTERNS.some((re) => re.test(combined));

  if (hasCompileOrLoad && !hasTestExecFailure) {
    return 'compile_or_load_error';
  }
  return 'assertion_or_runtime';
}

function resolveRepoRelativeFile(repoRoot: string, targetDir: string, inputPath: string): string {
  const realRoot = realpathSyncSafe(repoRoot);
  const candidates = [
    path.resolve(repoRoot, inputPath),
    path.resolve(targetDir, inputPath),
    path.resolve(inputPath),
  ];
  const candidate = candidates.find((p) => fs.existsSync(p));
  if (!candidate) {
    throw new Error(`Test file does not exist: ${inputPath}`);
  }
  const realFile = realpathSyncSafe(candidate);
  const rel = path.relative(realRoot, realFile);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Test file must live inside repository root (${repoRoot}): ${inputPath}`);
  }
  if (!fs.statSync(realFile).isFile()) {
    throw new Error(`Test file is not a regular file: ${inputPath}`);
  }
  return process.platform === 'win32' ? normalizePosixPath(rel) : rel;
}

function rebaseAbsolutePathIfInsideRepo(realRoot: string, candidate: string): string | null {
  if (!path.isAbsolute(candidate) || !fs.existsSync(candidate)) return null;
  try {
    const realArg = realpathSyncSafe(candidate);
    const rel = path.relative(realRoot, realArg);
    if (rel === '') return '.';
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const formatted = process.platform === 'win32' ? normalizePosixPath(rel) : rel;
      return `./${formatted}`;
    }
  } catch {
    return null;
  }
  return null;
}

function rebaseRepoAbsoluteArgs(repoRoot: string, argv: string[]): string[] {
  const realRoot = realpathSyncSafe(repoRoot);
  return argv.map((arg, index) => {
    if (index === 0 || !arg) return arg;
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      if (eq > 0) {
        const rebased = rebaseAbsolutePathIfInsideRepo(realRoot, arg.slice(eq + 1));
        if (rebased !== null) return `${arg.slice(0, eq + 1)}${rebased}`;
      }
      return arg;
    }
    return rebaseAbsolutePathIfInsideRepo(realRoot, arg) ?? arg;
  });
}

interface CommitChanges {
  sha: string;
  parentSha: string;
  subject: string;
  productionFiles: string[];
  prodPatchPaths: string[];
  skippedTestFiles: string[];
  skippedOtherFiles: string[];
}

type InspectCommitOutcome =
  | { ok: true; data: CommitChanges }
  | { ok: false; verdict: 'NO_PARENT_COMMIT' | 'MERGE_COMMIT'; sha: string; subject: string; reason: string };

function inspectCommit(
  repoRoot: string,
  commitRef: string,
  explicitTestFileRel: string | null,
): InspectCommitOutcome {
  const safeRef = assertSafeGitRef(commitRef, '--commit');
  const rev = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${safeRef}^{commit}`]);
  if (!rev.ok || !rev.stdout.trim()) {
    throw new Error(`Commit not found: ${commitRef}`);
  }
  const sha = rev.stdout.trim();

  const parentsRun = runGit(repoRoot, ['rev-list', '--parents', '-n', '1', sha]);
  if (!parentsRun.ok) throw new Error(`Failed to inspect parents of ${sha}: ${parentsRun.stderr.trim()}`);
  const parentParts = parentsRun.stdout.trim().split(/\s+/).filter(Boolean);

  const subjRun = runGit(repoRoot, ['show', '-s', '--format=%s', sha]);
  const subject = subjRun.ok ? subjRun.stdout.trim() : '';

  if (parentParts.length < 2) {
    return {
      ok: false,
      verdict: 'NO_PARENT_COMMIT',
      sha,
      subject,
      reason: `Commit ${sha.slice(0, 10)} is a root commit with no parent to revert to.`,
    };
  }
  if (parentParts.length > 2) {
    return {
      ok: false,
      verdict: 'MERGE_COMMIT',
      sha,
      subject,
      reason: `Commit ${sha.slice(0, 10)} is a merge commit (${parentParts.length - 1} parents); pass a non-merge bug-fix commit.`,
    };
  }

  const parentSha = parentParts[1]!;
  const diffNames = runGit(repoRoot, ['diff', '--name-status', '-z', parentSha, sha]);
  if (!diffNames.ok) {
    throw new Error(`Failed to list files for ${sha}: ${diffNames.stderr.trim()}`);
  }

  const tokens = diffNames.stdout.split('\0');
  const productionFiles: string[] = [];
  const prodPatchPathSet = new Set<string>();
  const skippedTestFiles: string[] = [];
  const skippedOtherFiles: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i]!;
    if (!status) continue;
    const isRenameOrCopy = status.startsWith('R') || status.startsWith('C');
    const firstPath = tokens[++i];
    if (!firstPath) break;
    const secondPath = isRenameOrCopy ? tokens[++i] : undefined;
    const rawTarget = secondPath ?? firstPath;
    const targetPath = process.platform === 'win32' ? normalizePosixPath(rawTarget) : rawTarget;
    const oldNorm = secondPath ? (process.platform === 'win32' ? normalizePosixPath(firstPath) : firstPath) : null;

    const isExplicitTest =
      explicitTestFileRel !== null &&
      (targetPath === explicitTestFileRel || oldNorm === explicitTestFileRel);
    const cat = isExplicitTest ? 'test' : classifyPath(targetPath);

    if (cat === 'production') {
      productionFiles.push(targetPath);
      prodPatchPathSet.add(targetPath);
      if (oldNorm) prodPatchPathSet.add(oldNorm);
    } else if (cat === 'test') {
      skippedTestFiles.push(targetPath);
    } else {
      skippedOtherFiles.push(targetPath);
    }
  }

  return {
    ok: true,
    data: {
      sha,
      parentSha,
      subject,
      productionFiles,
      prodPatchPaths: [...prodPatchPathSet],
      skippedTestFiles,
      skippedOtherFiles,
    },
  };
}

function resolveVerifyCommand(
  repoRoot: string,
  options: VerifyOptions,
): { command: string[]; explicitTestFileRel: string | null } {
  const explicitTestFileRel = options.testFile
    ? resolveRepoRelativeFile(repoRoot, options.repo, options.testFile)
    : null;

  let rawCommand: string[];
  if (options.testArgv && options.testArgv.length > 0) {
    rawCommand = [...options.testArgv];
  } else if (options.testCmd !== undefined) {
    const parsed = parseCommandArgv(options.testCmd);
    if (explicitTestFileRel && !parsed.some((a) => normalizePosixPath(a) === explicitTestFileRel)) {
      rawCommand = [...parsed, `./${explicitTestFileRel}`];
    } else {
      rawCommand = parsed;
    }
  } else if (explicitTestFileRel) {
    rawCommand = inferTestRunnerForFile(repoRoot, explicitTestFileRel);
  } else {
    throw new Error('Provide --test-cmd "<cmd>", --test-file <path>, or -- <argv...>');
  }

  return {
    command: rebaseRepoAbsoluteArgs(repoRoot, rawCommand),
    explicitTestFileRel,
  };
}

function evaluateRevertedRun(
  shortSha: string,
  revertedRun: CommandRunResult,
  timeoutMs: number,
  timeoutIsFailure: boolean,
): { verdict: VerifyVerdict; reason: string } {
  if (revertedRun.passed) {
    return {
      verdict: 'WEAK_TEST',
      reason: `Test passed on HEAD AND still passed after reverting ${shortSha}; it does not catch this historical bug.`,
    };
  }
  if (revertedRun.failureKind === 'timeout') {
    if (timeoutIsFailure) {
      return {
        verdict: 'VERIFIED',
        reason: `Test passed on HEAD and timed out on reverted ${shortSha} (--timeout-is-failure).`,
      };
    }
    return {
      verdict: 'TIMEOUT',
      reason: `Test timed out on reverted ${shortSha} after ${timeoutMs}ms (pass --timeout-is-failure if testing an infinite-loop bug).`,
    };
  }
  if (revertedRun.failureKind === 'runner_error') {
    return {
      verdict: 'RUNNER_ERROR',
      reason: `Failed to run test command on reverted state: ${revertedRun.spawnError ?? `killed by signal ${revertedRun.signal ?? 'unknown'}`}`,
    };
  }
  if (revertedRun.failureKind === 'compile_or_load_error') {
    return {
      verdict: 'REVERT_BUILD_ERROR',
      reason: `Reverting ${shortSha} caused a syntax, compile, or import error rather than a test assertion failure.`,
    };
  }
  return {
    verdict: 'VERIFIED',
    reason: `Test passed on HEAD and failed (exit ${revertedRun.exitCode ?? 'non-zero'}) when ${shortSha} production hunks were reverted.`,
  };
}

async function runCommandClassified(
  cwd: string,
  argv: readonly string[],
  timeoutMs: number,
  cacheDir: string,
): Promise<CommandRunResult> {
  const raw = await executeTestCommandAsync(cwd, argv, timeoutMs, cacheDir);
  const failureKind = classifyRunFailure({
    exitCode: raw.exitCode,
    signal: raw.signal,
    timedOut: raw.timedOut,
    spawnError: raw.spawnError,
    stdout: raw.fullStdout,
    stderr: raw.fullStderr,
  });
  return {
    passed: failureKind === null,
    exitCode: raw.exitCode,
    signal: raw.signal,
    durationMs: raw.durationMs,
    timedOut: raw.timedOut,
    spawnError: raw.spawnError,
    failureKind,
    stdout: raw.stdout,
    stderr: raw.stderr,
  };
}

async function runVerificationInWorktree(params: {
  handle: ScratchWorktreeHandle;
  shortSha: string;
  explicitTestFileRel: string | null;
  command: readonly string[];
  patchBuf: Buffer;
  timeoutMs: number;
  timeoutIsFailure: boolean;
}): Promise<{
  verdict: VerifyVerdict;
  reason: string;
  headRun: CommandRunResult;
  applyResult: ApplyResult | null;
  revertedRun: CommandRunResult | null;
}> {
  const { handle, shortSha, explicitTestFileRel, command, patchBuf, timeoutMs, timeoutIsFailure } = params;
  const headRun = await runCommandClassified(handle.wtDir, command, timeoutMs, handle.headCacheDir);

  if (!headRun.passed) {
    if (headRun.failureKind === 'timeout') {
      return {
        verdict: 'TIMEOUT',
        reason: `Candidate test timed out on HEAD after ${timeoutMs}ms.`,
        headRun,
        applyResult: null,
        revertedRun: null,
      };
    }
    if (headRun.failureKind === 'runner_error') {
      return {
        verdict: 'RUNNER_ERROR',
        reason: `Failed to run test command on HEAD: ${headRun.spawnError ?? `killed by signal ${headRun.signal ?? 'unknown'}`}`,
        headRun,
        applyResult: null,
        revertedRun: null,
      };
    }
    const usesIsolatedBun = command[0] === 'bun' && command.some((a) => a.startsWith('--config='));
    const bunfigHint = usesIsolatedBun && fs.existsSync(path.join(handle.repoRoot, 'bunfig.toml'))
      ? ' Note: inferred bun runner isolates bunfig.toml; pass --test-cmd "bun test <file>" if your suite depends on bunfig.toml [test] settings.'
      : '';
    return {
      verdict: 'HEAD_FAILED',
      reason: `Candidate test failed on current HEAD (exit ${headRun.exitCode ?? 'null'}); test must pass on HEAD before revert verification.${bunfigHint}`,
      headRun,
      applyResult: null,
      revertedRun: null,
    };
  }

  resetWorktreeBetweenRuns(handle);
  syncCandidateTestsIntoWorktree(handle.repoRoot, handle.wtDir, explicitTestFileRel, command);

  const checkApply = runGitBuffer(handle.wtDir, ['apply', '--reverse', '--check', '--whitespace=nowarn'], {
    input: patchBuf,
  });
  if (!checkApply.ok) {
    return {
      verdict: 'APPLY_CONFLICT',
      reason: `Production hunks of ${shortSha} could not reverse-apply cleanly on HEAD (code has drifted).`,
      headRun,
      applyResult: { applied: false, conflict: true, error: checkApply.stderr.trim() || 'patch did not apply cleanly' },
      revertedRun: null,
    };
  }

  const doApply = runGitBuffer(handle.wtDir, ['apply', '--reverse', '--whitespace=nowarn'], {
    input: patchBuf,
  });
  if (!doApply.ok) {
    return {
      verdict: 'APPLY_CONFLICT',
      reason: `Reverse-applying production hunks of ${shortSha} failed.`,
      headRun,
      applyResult: { applied: false, conflict: true, error: doApply.stderr.trim() || 'git apply failed' },
      revertedRun: null,
    };
  }

  const applyResult: ApplyResult = { applied: true, conflict: false, error: null };
  const revertedRun = await runCommandClassified(handle.wtDir, command, timeoutMs, handle.revertedCacheDir);
  const evaluated = evaluateRevertedRun(shortSha, revertedRun, timeoutMs, timeoutIsFailure);
  return { ...evaluated, headRun, applyResult, revertedRun };
}

export async function verifyBugTest(options: VerifyOptions): Promise<VerifyResult> {
  const repoRoot = resolveRepoRoot(options.repo);
  const timeoutMs =
    options.timeoutSeconds !== undefined
      ? Math.round(options.timeoutSeconds * 1000)
      : DEFAULT_VERIFY_TIMEOUT_MS;
  const { command, explicitTestFileRel } = resolveVerifyCommand(repoRoot, options);

  const inspected = inspectCommit(repoRoot, options.commit, explicitTestFileRel);
  if (!inspected.ok) {
    return {
      verdict: inspected.verdict,
      verified: false,
      repoRoot,
      commit: inspected.sha,
      shortSha: inspected.sha.slice(0, 10),
      subject: inspected.subject,
      productionFiles: [],
      skippedTestFiles: [],
      skippedOtherFiles: [],
      syncedTestFiles: [],
      command,
      headRun: null,
      applyResult: null,
      revertedRun: null,
      reason: inspected.reason,
      worktreeCleaned: true,
    };
  }

  const info = inspected.data;
  const baseResult = {
    repoRoot,
    commit: info.sha,
    shortSha: info.sha.slice(0, 10),
    subject: info.subject,
    productionFiles: info.productionFiles,
    skippedTestFiles: info.skippedTestFiles,
    skippedOtherFiles: info.skippedOtherFiles,
    command,
  };

  if (info.productionFiles.length === 0) {
    return {
      ...baseResult,
      verdict: 'NO_PROD_CHANGES',
      verified: false,
      syncedTestFiles: [],
      headRun: null,
      applyResult: null,
      revertedRun: null,
      reason: `Commit ${baseResult.shortSha} modified no production files (only test or non-code files).`,
      worktreeCleaned: true,
    };
  }

  const patchRun = runGitBuffer(repoRoot, [
    '--literal-pathspecs',
    'diff',
    '--binary',
    '--no-ext-diff',
    '--no-textconv',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    info.parentSha,
    info.sha,
    '--',
    ...info.prodPatchPaths,
  ]);
  if (!patchRun.ok) {
    throw new Error(`Failed to generate production diff for ${baseResult.shortSha}: ${patchRun.stderr.trim()}`);
  }
  if (patchRun.stdout.length === 0) {
    return {
      ...baseResult,
      verdict: 'NO_PROD_CHANGES',
      verified: false,
      syncedTestFiles: [],
      headRun: null,
      applyResult: null,
      revertedRun: null,
      reason: `Commit ${baseResult.shortSha} produced an empty production diff.`,
      worktreeCleaned: true,
    };
  }

  const handle = createScratchWorktree(repoRoot);
  let cleaned = false;
  const ensureClean = () => {
    if (cleaned) return true;
    cleaned = true;
    return cleanupScratchWorktree(handle);
  };
  const onSignal = (sig: NodeJS.Signals) => {
    killActiveTestProcesses();
    ensureClean();
    process.exit(sig === 'SIGHUP' ? 129 : sig === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);

  let syncedTestFiles: string[] = [];
  let outcome: Awaited<ReturnType<typeof runVerificationInWorktree>>;
  let worktreeCleaned = false;

  try {
    syncedTestFiles = syncCandidateTestsIntoWorktree(repoRoot, handle.wtDir, explicitTestFileRel, command);
    outcome = await runVerificationInWorktree({
      handle,
      shortSha: baseResult.shortSha,
      explicitTestFileRel,
      command,
      patchBuf: patchRun.stdout,
      timeoutMs,
      timeoutIsFailure: Boolean(options.timeoutIsFailure),
    });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGHUP', onSignal);
    worktreeCleaned = ensureClean();
  }

  return {
    ...baseResult,
    verdict: outcome.verdict,
    verified: outcome.verdict === 'VERIFIED',
    syncedTestFiles,
    headRun: outcome.headRun,
    applyResult: outcome.applyResult,
    revertedRun: outcome.revertedRun,
    reason: outcome.reason,
    worktreeCleaned,
  };
}
