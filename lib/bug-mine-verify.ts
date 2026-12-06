/**
 * Isolated revert-mutation verification for gstack-bug-mine.
 * Proves a candidate property test PASSES at HEAD and FAILS when the
 * historical bug-fix commit's production-file hunks are reverse-applied
 * inside a detached scratch git worktree (never mutating the user's checkout).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import { classifyPath, normalizePosixPath } from './bug-mine-classify';
import { assertSafeGitRef, resolveRepoRoot, runGit } from './bug-mine-git';
import { inferTestRunnerForFile } from './bug-mine-pbt';

export const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
const OUTPUT_PREVIEW_LIMIT = 8_000;
const TEST_MAX_BUFFER = 16 * 1024 * 1024;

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
  /\bnot ok\s+\d+\b/,
];

const COMPILE_OR_LOAD_ERROR_PATTERNS = [
  /# Unhandled error between tests/,
  /\bSyntaxError:/,
  /\bIndentationError:/,
  /\bImportError:/,
  /\bModuleNotFoundError:/,
  /\bCannot find module\b/i,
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
  timedOut: boolean;
  spawnError: string | null;
  stdout: string;
  stderr: string;
}): FailureKind | null {
  if (run.timedOut) return 'timeout';
  if (run.spawnError) return 'runner_error';
  if (run.exitCode === 0) return null;

  const combined = `${run.stdout}\n${run.stderr}`;
  const hasCompileOrLoad = COMPILE_OR_LOAD_ERROR_PATTERNS.some((re) => re.test(combined));
  const hasTestExecFailure = TEST_EXECUTION_FAILURE_PATTERNS.some((re) => re.test(combined));

  if (hasCompileOrLoad && !hasTestExecFailure) {
    return 'compile_or_load_error';
  }
  return 'assertion_or_runtime';
}

function truncatePreview(text: string): string {
  if (text.length <= OUTPUT_PREVIEW_LIMIT) return text;
  const half = Math.floor(OUTPUT_PREVIEW_LIMIT / 2) - 32;
  return `${text.slice(0, half)}\n... [${text.length - half * 2} chars truncated] ...\n${text.slice(-half)}`;
}

function buildCleanTestEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'GIT_DIR' || k === 'GIT_WORK_TREE' || k === 'GIT_INDEX_FILE' || k === 'GIT_COMMON_DIR') {
      continue;
    }
    env[k] = v;
  }
  return env;
}

function resolveExecutable(cmd: string): string {
  if (
    cmd === 'bun' &&
    typeof Bun !== 'undefined' &&
    !Bun.which('bun') &&
    path.basename(process.execPath).toLowerCase().startsWith('bun')
  ) {
    return process.execPath;
  }
  return cmd;
}

function executeTestCommand(cwd: string, argv: readonly string[], timeoutMs: number): CommandRunResult {
  const start = Date.now();
  const executable = resolveExecutable(argv[0]!);
  const args = argv.slice(1);

  const r = spawnSync(executable, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: TEST_MAX_BUFFER,
    env: buildCleanTestEnv(),
    windowsHide: true,
  });

  const durationMs = Date.now() - start;
  const errObj = r.error as NodeJS.ErrnoException | undefined;
  const errCode = errObj?.code;
  const timedOut = errCode === 'ETIMEDOUT' || r.signal === 'SIGTERM';
  const spawnError = !timedOut && errObj ? `${errCode ?? 'ERROR'}: ${errObj.message}` : null;
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  const exitCode = r.status;
  const failureKind = classifyRunFailure({ exitCode, timedOut, spawnError, stdout, stderr });

  return {
    passed: failureKind === null,
    exitCode,
    signal: r.signal ?? null,
    durationMs,
    timedOut,
    spawnError,
    failureKind,
    stdout: truncatePreview(stdout),
    stderr: truncatePreview(stderr),
  };
}

function resolveRepoRelativeFile(repoRoot: string, targetDir: string, inputPath: string): string {
  const realRoot = fs.realpathSync(repoRoot);
  const candidates = [
    path.resolve(repoRoot, inputPath),
    path.resolve(targetDir, inputPath),
    path.resolve(inputPath),
  ];
  const candidate = candidates.find((p) => fs.existsSync(p));
  if (!candidate) {
    throw new Error(`Test file does not exist: ${inputPath}`);
  }
  const realFile = fs.realpathSync(candidate);
  const rel = path.relative(realRoot, realFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Test file must live inside repository root (${repoRoot}): ${inputPath}`);
  }
  if (!fs.statSync(realFile).isFile()) {
    throw new Error(`Test file is not a regular file: ${inputPath}`);
  }
  return normalizePosixPath(rel);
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
    const targetPath = normalizePosixPath(secondPath ?? firstPath);
    const oldNorm = secondPath ? normalizePosixPath(firstPath) : null;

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

function syncCandidateTestsIntoWorktree(
  repoRoot: string,
  worktreeDir: string,
  explicitTestFileRel: string | null,
  command: readonly string[],
): string[] {
  const realRoot = fs.realpathSync(repoRoot);
  const toCheck = new Set<string>();
  if (explicitTestFileRel) toCheck.add(explicitTestFileRel);

  for (const arg of command.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    const candidate = path.resolve(repoRoot, arg);
    if (!fs.existsSync(candidate)) continue;
    try {
      const real = fs.realpathSync(candidate);
      if (!fs.statSync(real).isFile()) continue;
      const rel = path.relative(realRoot, real);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const norm = normalizePosixPath(rel);
      if (classifyPath(norm) === 'test') toCheck.add(norm);
    } catch {
      continue;
    }
  }

  const synced: string[] = [];
  for (const rel of toCheck) {
    const src = path.join(realRoot, rel);
    const dst = path.join(worktreeDir, rel);
    const srcBuf = fs.readFileSync(src);
    const same =
      fs.existsSync(dst) &&
      fs.statSync(dst).isFile() &&
      Buffer.compare(fs.readFileSync(dst), srcBuf) === 0;
    if (!same) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, srcBuf);
      synced.push(rel);
    }
  }
  return synced;
}

function resolveVerifyCommand(
  repoRoot: string,
  options: VerifyOptions,
): { command: string[]; explicitTestFileRel: string | null } {
  const explicitTestFileRel = options.testFile
    ? resolveRepoRelativeFile(repoRoot, options.repo, options.testFile)
    : null;

  if (options.testArgv && options.testArgv.length > 0) {
    return { command: [...options.testArgv], explicitTestFileRel };
  }
  if (options.testCmd !== undefined) {
    const parsed = parseCommandArgv(options.testCmd);
    if (explicitTestFileRel && !parsed.some((a) => normalizePosixPath(a) === explicitTestFileRel)) {
      return { command: [...parsed, explicitTestFileRel], explicitTestFileRel };
    }
    return { command: parsed, explicitTestFileRel };
  }
  if (explicitTestFileRel) {
    return {
      command: inferTestRunnerForFile(repoRoot, explicitTestFileRel),
      explicitTestFileRel,
    };
  }
  throw new Error('Provide --test-cmd "<cmd>", --test-file <path>, or -- <argv...>');
}

function cleanupWorktree(repoRoot: string, tmpRoot: string, wtDir: string, symlinks: string[]): boolean {
  let clean = true;
  for (const link of symlinks) {
    try {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
    } catch {
      clean = false;
    }
  }
  const rm = runGit(repoRoot, ['worktree', 'remove', '--force', wtDir], { timeoutMs: 30_000 });
  if (!rm.ok) {
    runGit(repoRoot, ['worktree', 'prune'], { timeoutMs: 15_000 });
  }
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    clean = false;
  }
  runGit(repoRoot, ['worktree', 'prune'], { timeoutMs: 15_000 });
  return clean && !fs.existsSync(tmpRoot);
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
      reason: `Failed to run test command on reverted state: ${revertedRun.spawnError ?? 'unknown error'}`,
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

function runVerificationInWorktree(params: {
  wtDir: string;
  shortSha: string;
  command: readonly string[];
  patch: string;
  timeoutMs: number;
  timeoutIsFailure: boolean;
}): {
  verdict: VerifyVerdict;
  reason: string;
  headRun: CommandRunResult;
  applyResult: ApplyResult | null;
  revertedRun: CommandRunResult | null;
} {
  const { wtDir, shortSha, command, patch, timeoutMs, timeoutIsFailure } = params;
  const headRun = executeTestCommand(wtDir, command, timeoutMs);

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
        reason: `Failed to run test command on HEAD: ${headRun.spawnError ?? 'unknown error'}`,
        headRun,
        applyResult: null,
        revertedRun: null,
      };
    }
    return {
      verdict: 'HEAD_FAILED',
      reason: `Candidate test failed on current HEAD (exit ${headRun.exitCode ?? 'null'}); test must pass on HEAD before revert verification.`,
      headRun,
      applyResult: null,
      revertedRun: null,
    };
  }

  const checkApply = runGit(wtDir, ['apply', '--reverse', '--check', '--whitespace=nowarn'], {
    input: patch,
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

  const doApply = runGit(wtDir, ['apply', '--reverse', '--whitespace=nowarn'], { input: patch });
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
  const revertedRun = executeTestCommand(wtDir, command, timeoutMs);
  const evaluated = evaluateRevertedRun(shortSha, revertedRun, timeoutMs, timeoutIsFailure);
  return { ...evaluated, headRun, applyResult, revertedRun };
}

export function verifyBugTest(options: VerifyOptions): VerifyResult {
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

  const patchRun = runGit(repoRoot, [
    'diff',
    '--binary',
    '--no-ext-diff',
    '--no-textconv',
    info.parentSha,
    info.sha,
    '--',
    ...info.prodPatchPaths,
  ]);
  if (!patchRun.ok) {
    throw new Error(`Failed to generate production diff for ${baseResult.shortSha}: ${patchRun.stderr.trim()}`);
  }
  if (!patchRun.stdout.trim()) {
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

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bm-'));
  const hooksDir = path.join(tmpRoot, 'hooks');
  const wtDir = path.join(tmpRoot, 'wt');
  fs.mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const symlinks: string[] = [];

  let syncedTestFiles: string[] = [];
  let outcome: ReturnType<typeof runVerificationInWorktree>;
  let worktreeCleaned = false;

  try {
    const addWt = runGit(repoRoot, ['-c', `core.hooksPath=${hooksDir}`, 'worktree', 'add', '--detach', wtDir, 'HEAD']);
    if (!addWt.ok) {
      throw new Error(`Failed to create scratch worktree: ${addWt.stderr.trim()}`);
    }

    const srcNm = path.join(repoRoot, 'node_modules');
    const dstNm = path.join(wtDir, 'node_modules');
    if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
      fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
      symlinks.push(dstNm);
    }

    syncedTestFiles = syncCandidateTestsIntoWorktree(repoRoot, wtDir, explicitTestFileRel, command);
    outcome = runVerificationInWorktree({
      wtDir,
      shortSha: baseResult.shortSha,
      command,
      patch: patchRun.stdout,
      timeoutMs,
      timeoutIsFailure: Boolean(options.timeoutIsFailure),
    });
  } finally {
    worktreeCleaned = cleanupWorktree(repoRoot, tmpRoot, wtDir, symlinks);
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
