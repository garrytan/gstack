import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import {
  SafeReportRootError,
  assertNoUserSymlinks,
  readRegularFileBounded,
} from '../safe-report-root';
import {
  assertAdapterSucceeded,
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  clipRedactedTail,
  redactCompleteOutput,
  registerCleanupHook,
  resolveMaxOutputBytes,
  runAdapterCommand,
} from './exec';
import {
  assertFullHistory,
  countBlobLines,
  createPrivateWorktree,
  diffNumstatAndRaw,
  listMergeBases,
  listTreeEntries,
  matchesAnyGlob,
  revParse,
  revParseTree,
  runGit,
} from './git';
import { countBehindBase } from './base-fetch';
import { runContentGuards } from './content-guard';
import { findRustCrateRoots, readTextBlobsBounded } from './name-deps';
import { parityCmdSelectsFiles, parseParityTestSummary, relativizeBatchForCmdCwd } from './parity-summary';
import { classifyDiffEntry, isCountedSourcePath } from './plan';
import { getPortStateDir } from './report';
import { loadSavedPlan } from './status-plan';
import { associateTestsToTargets, extractResolvedImportsFromFile } from './test-attach';
import { extractSourceStems, extractTestStem, scoreStemMatch } from './test-attach-stems';

export { getPortStateDir, parityCmdSelectsFiles, parseParityTestSummary };
import {
  PortError,
  type CheckSliceResult,
  type LineCountMode,
  type LoadedPortConfig,
  type ScopedLabelApproval,
  type SliceParityArmResult,
  type SliceReceipt,
  type TreeEntry,
} from './types';

const MAX_RECEIPT_BYTES = 128 * 1024;

export function receiptPathForTree(repoRoot: string, treeOid: string): string {
  return path.join(getPortStateDir(repoRoot), `slice-receipt-${treeOid}.json`);
}

function assertReceiptNotTrackedInHead(
  repoRoot: string,
  headSha: string,
  safeReceiptPath: string,
  headTree?: ReadonlyMap<string, TreeEntry>,
): void {
  const realRoot = fs.realpathSync.native(repoRoot);
  const realReceipt = fs.existsSync(safeReceiptPath)
    ? fs.realpathSync.native(safeReceiptPath)
    : path.resolve(safeReceiptPath);
  const rel = path.relative(realRoot, realReceipt);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const posixRel = rel.split(path.sep).join('/');
    const ls = runGit(repoRoot, ['ls-tree', headSha, '--', posixRel], { timeout: 10_000 });
    if (ls.ok && ls.stdout.trim().length > 0) {
      throw new PortError(
        'PORT_UNTRUSTED_RECEIPT',
        `receipt "${posixRel}" is tracked inside candidate commit ${headSha.slice(0, 12)}`,
      );
    }
    if (headTree && (process.platform === 'darwin' || process.platform === 'win32')) {
      const lower = posixRel.toLowerCase();
      for (const p of headTree.keys()) {
        if (p.toLowerCase() === lower) {
          throw new PortError(
            'PORT_UNTRUSTED_RECEIPT',
            `receipt "${p}" is tracked inside candidate commit ${headSha.slice(0, 12)}`,
          );
        }
      }
    }
  }
}

function findRemovedCoveringParity(opts: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  deletedCiParityFiles: readonly string[];
  changedSourceCount: number;
  baseTree: ReadonlyMap<string, TreeEntry>;
  headTree: ReadonlyMap<string, TreeEntry>;
  requireParity: boolean;
}): string[] {
  const { repoRoot, loaded, deletedCiParityFiles, changedSourceCount, baseTree, headTree, requireParity } = opts;
  if (deletedCiParityFiles.length === 0) return [];
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const declaredParity = new Set(loaded.memberMap.flatMap((m) => m.parity_files ?? []));
  const remainingSources = [...headTree.keys()].filter((p) => isCountedSourcePath(p, loaded.config.paths));
  const remainingSourceSet = new Set(remainingSources);
  const remainingCiParityCount =
    ciGlobs.length > 0 ? [...headTree.keys()].filter((p) => matchesAnyGlob(p, ciGlobs)).length : 0;

  const basePaths = new Set(baseTree.keys());
  const crateRoots = findRustCrateRoots(basePaths);
  const oids: string[] = [];
  for (const f of deletedCiParityFiles) {
    const entry = baseTree.get(f);
    if (entry && entry.type === 'blob') oids.push(entry.oid);
  }
  const blobs = readTextBlobsBounded(repoRoot, oids);
  const removed = new Set<string>();
  for (const f of deletedCiParityFiles) {
    if (declaredParity.has(f)) {
      removed.add(f);
      continue;
    }
    if (remainingSources.length > 0 && remainingCiParityCount === 0) {
      removed.add(f);
      continue;
    }

    const entry = baseTree.get(f);
    const body = entry ? blobs.get(entry.oid) : undefined;
    if (body !== undefined) {
      const imported = extractResolvedImportsFromFile(f, body, basePaths, crateRoots);
      if (imported.some((imp) => remainingSourceSet.has(imp))) {
        removed.add(f);
        continue;
      }
    }
    const testStem = extractTestStem(f);
    if (testStem && remainingSources.some((sf) => extractSourceStems(sf).some((s) => scoreStemMatch(testStem, s) >= 45))) {
      removed.add(f);
    }
  }
  return [...removed].sort();
}

function deriveRequiredParityFiles(
  repoRoot: string,
  loaded: LoadedPortConfig,
  changedSourceFiles: readonly string[],
  strictPaths: readonly string[],
  changedFiles: readonly string[],
  baseTree: ReadonlyMap<string, TreeEntry>,
  headTree: ReadonlyMap<string, TreeEntry>,
): { required: string[]; missingInHead: string[]; uncoveredSources: string[] } {
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const explicitSet = new Set<string>();
  const explicitCoveredSources = new Set<string>();
  const touchedSources = [...new Set([...changedSourceFiles, ...strictPaths])].filter(
    (f) => !matchesAnyGlob(f, loaded.config.paths.test_globs),
  );

  for (const m of loaded.memberMap) {
    const memberSources = touchedSources.filter((f) => matchesAnyGlob(f, m.paths));
    if (memberSources.length > 0 && m.parity_files && m.parity_files.length > 0) {
      for (const pf of m.parity_files) explicitSet.add(pf);
      for (const sf of memberSources) explicitCoveredSources.add(sf);
    }
  }

  const candidateTests: string[] = [];
  if (ciGlobs.length > 0) {
    for (const p of headTree.keys()) {
      if (matchesAnyGlob(p, ciGlobs)) candidateTests.push(p);
    }
  }

  const assoc = associateTestsToTargets({
    repoRoot,
    treeEntries: headTree,
    targets: [
      {
        id: 'slice',
        sourceFiles: touchedSources,
        explicitParityFiles: [...explicitSet].sort(),
        explicitCoveredSources: [...explicitCoveredSources],
        alreadyIncludedFiles: changedFiles.filter((f) => headTree.has(f)),
      },
    ],
    ciParityGlobs: ciGlobs,
    candidateTestFiles: candidateTests,
    existingInBaseFiles: new Set(baseTree.keys()),
  });

  const required = assoc.targetParityFiles.get('slice') ?? [];
  const missingInHead = required.filter((f) => !headTree.has(f));
  const changedSourceSet = new Set(changedSourceFiles);
  const uncoveredSources = (assoc.targetUncoveredSources.get('slice') ?? []).filter(
    (f) => changedSourceSet.has(f) && headTree.has(f),
  );
  return { required, missingInHead, uncoveredSources };
}

function verifyExternalReceipt(
  repoRoot: string,
  headSha: string,
  baseSha: string,
  treeOid: string,
  configSha: string,
  receiptPath: string,
  requiredParityFiles: readonly string[],
  requiredArms: readonly string[],
  result: CheckSliceResult,
  headTree: ReadonlyMap<string, TreeEntry>,
): void {
  let safePath: string;
  try {
    safePath = assertNoUserSymlinks(receiptPath);
  } catch (err) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', err instanceof SafeReportRootError ? err.message : (err as Error).message);
  }
  assertReceiptNotTrackedInHead(repoRoot, headSha, safePath, headTree);
  if (!fs.existsSync(safePath)) throw new PortError('PORT_UNTRUSTED_RECEIPT', `receipt file not found: ${receiptPath}`);
  const bounded = readRegularFileBounded(safePath, MAX_RECEIPT_BYTES);
  if (bounded.oversize) throw new PortError('PORT_UNTRUSTED_RECEIPT', 'receipt file exceeds size cap');
  let receipt: SliceReceipt;
  try {
    receipt = JSON.parse(bounded.data.toString('utf8')) as SliceReceipt;
  } catch (err) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', `invalid receipt JSON: ${(err as Error).message}`);
  }
  const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (!receipt || typeof receipt !== 'object' || !isStrings(receipt.executed_files) || !isStrings(receipt.arms) || !Number.isInteger(receipt.executed_cases) || receipt.executed_cases < 1) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', 'receipt needs executed_files and arms as string arrays and executed_cases as a positive integer');
  }
  if (receipt.tree_oid !== treeOid || receipt.config_sha !== configSha || receipt.base_oid !== baseSha) {
    throw new PortError(
      'PORT_UNTRUSTED_RECEIPT',
      `receipt tree_oid/base_oid/config_sha mismatch (expected tree=${treeOid.slice(0, 12)}, base=${baseSha.slice(0, 12)})`,
    );
  }
  const missingFiles = requiredParityFiles.filter((f) => !receipt.executed_files?.includes(f));
  const missingArms = requiredArms.filter((a) => !receipt.arms?.includes(a));
  result.missing_parity_files = [...new Set([...result.missing_parity_files, ...missingFiles])].sort();
  result.missing_arms = missingArms;
  result.receipt_path = safePath;
  result.receipt_verified = missingFiles.length === 0 && missingArms.length === 0 && receipt.executed_cases > 0;
}

export async function executeParityCommandForArm(opts: {
  arm: string;
  parityCmd: NonNullable<NonNullable<LoadedPortConfig['config']['commands']>['parity_test_cmd']>;
  cwd: string;
  allowRepoCommands: boolean;
  provenance: 'base' | 'candidate';
  filesToRun: readonly string[];
  requiredFiles: readonly string[];
  extraVars: Record<string, string>;
  envPassthrough?: readonly string[];
  extraEnv: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes: number;
  gateResult?: unknown;
}): Promise<{ armResult: SliceParityArmResult; missingFiles: string[]; anyNonZeroExit: boolean }> {
  const usesPerFile =
    opts.parityCmd.argv.some((a) => a.includes('{file}')) &&
    !opts.parityCmd.argv.some((a) => a.includes('{files}'));
  const batches: string[][] = usesPerFile && opts.filesToRun.length > 1
    ? opts.filesToRun.map((f) => [f])
    : [[...opts.filesToRun]];

  const filesExecutedSet = new Set<string>();
  let executedCases = 0;
  let passedCases = 0;
  let skippedCases = 0;
  let failedCases = 0;
  let anyNonZeroExit = false;
  let anyBatchFailed = false;
  let failureDetail = '';

  for (const batch of batches) {
    const { cmdBatch, toRepoPath } = relativizeBatchForCmdCwd(batch, opts.parityCmd.cwd);
    const pRes = await runAdapterCommand({
      name: `commands.parity_test_cmd[${opts.arm}]`,
      spec: opts.parityCmd,
      cwd: opts.cwd,
      allowRepoCommands: opts.allowRepoCommands,
      configProvenance: opts.provenance,
      vars: { ...opts.extraVars, arm: opts.arm, files: cmdBatch, file: cmdBatch[0] ?? '' },
      envPassthrough: opts.envPassthrough,
      extraEnv: opts.extraEnv,
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
    });
    if (pRes.outputCapExceeded) {
      throw new PortError('PORT_ADAPTER_OUTPUT_CAP', `parity_test_cmd[${opts.arm}] exceeded commands.max_output_bytes (${opts.maxOutputBytes})`, opts.gateResult ? { gateResult: opts.gateResult } : undefined);
    }
    if (pRes.timedOut) {
      throw new PortError('PORT_ADAPTER_TIMEOUT', `parity_test_cmd[${opts.arm}] timed out after ${pRes.durationMs}ms`, opts.gateResult ? { gateResult: opts.gateResult } : undefined);
    }
    if (pRes.exitCode !== 0) anyNonZeroExit = true;
    const summary = parseParityTestSummary(pRes.stdoutRaw, pRes.exitCode, cmdBatch, pRes.stderrRaw, {
      commandSelectsFiles: parityCmdSelectsFiles(opts.parityCmd),
      commandArgv: opts.parityCmd.argv,
    });
    executedCases += summary.executedCases;
    passedCases += summary.passedCases;
    skippedCases += summary.skippedCases;
    failedCases += summary.failedCases;
    const batchOk =
      pRes.exitCode === 0 &&
      summary.executedCases > 0 &&
      summary.passedCases > 0 &&
      summary.passedCases === summary.executedCases &&
      summary.skippedCases === 0 &&
      summary.failedCases === 0;
    if (batchOk) {
      for (const f of summary.filesExecuted) filesExecutedSet.add(redactCompleteOutput(toRepoPath(f), false));
    } else {
      anyBatchFailed = true;
      if (!failureDetail) {
        failureDetail = clipRedactedTail(pRes.stderrRedacted || pRes.stdoutRedacted, 1200);
      }
    }
  }

  const filesExecuted = [...filesExecutedSet].sort();
  const missingFiles = opts.requiredFiles.filter((req) => !filesExecutedSet.has(req));
  const ok =
    !anyNonZeroExit &&
    !anyBatchFailed &&
    executedCases > 0 &&
    passedCases > 0 &&
    passedCases === executedCases &&
    skippedCases === 0 &&
    failedCases === 0 &&
    missingFiles.length === 0;
  const missingNote = missingFiles.length > 0 ? `missing parity files: ${missingFiles.join(', ')}` : '';
  return {
    armResult: {
      arm: opts.arm,
      files_requested: [...opts.filesToRun],
      files_executed: filesExecuted,
      executed_cases: executedCases,
      passed_cases: passedCases,
      skipped_cases: skippedCases,
      failed_cases: failedCases,
      ok,
      detail: ok ? undefined : (failureDetail || missingNote),
    },
    missingFiles,
    anyNonZeroExit,
  };
}

async function runSliceSetupAndBuild(
  worktreeDir: string,
  loaded: LoadedPortConfig,
  headSha: string,
  allowRepoCommands: boolean,
  maxOutputBytes: number,
): Promise<void> {
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  const envPass = loaded.config.commands?.env_passthrough;
  const timeoutMs = loaded.config.commands?.timeout_ms;
  if (loaded.config.commands?.setup_cmd) {
    const sRes = await runAdapterCommand({
      name: 'commands.setup_cmd',
      spec: loaded.config.commands.setup_cmd,
      cwd: worktreeDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: { worktree: worktreeDir, head: headSha, base: loaded.baseSha },
      envPassthrough: envPass,
      timeoutMs,
      maxOutputBytes,
    });
    assertAdapterSucceeded('commands.setup_cmd', sRes, maxOutputBytes);
  }
  if (loaded.config.commands?.build_cmd) {
    const bRes = await runAdapterCommand({
      name: 'commands.build_cmd',
      spec: loaded.config.commands.build_cmd,
      cwd: worktreeDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: { worktree: worktreeDir, head: headSha, base: loaded.baseSha },
      envPassthrough: envPass,
      timeoutMs,
      maxOutputBytes,
    });
    assertAdapterSucceeded('commands.build_cmd', bRes, maxOutputBytes);
  }
}

async function executeSliceParity(ctx: {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headSha: string;
  treeOid: string;
  requiredParityFiles: string[];
  missingInHead: string[];
  uncoveredSources: string[];
  removedRequiredParity: string[];
  requiredArms: string[];
  requireParity: boolean;
  changedSourceCount: number;
  filesOverride?: string[];
  allowRepoCommands: boolean;
  maxOutputBytes: number;
  result: CheckSliceResult;
}): Promise<CheckSliceResult> {
  const { repoRoot, loaded, headSha, treeOid, requiredParityFiles, missingInHead, uncoveredSources, removedRequiredParity, requiredArms, result, maxOutputBytes } = ctx;
  if (ctx.requireParity && removedRequiredParity.length > 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', `required CI parity test file(s) removed or moved out of ci_parity.globs: ${removedRequiredParity.join(', ')}`, { gateResult: result });
  }
  if (ctx.requireParity && ctx.changedSourceCount > 0 && requiredParityFiles.length === 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', 'no required parity files matched for changed source files', { gateResult: result });
  }
  if (ctx.requireParity && uncoveredSources.length > 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', `changed source file(s) lack matching parity test coverage: ${uncoveredSources.join(', ')}`, { gateResult: result });
  }
  if (missingInHead.length > 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', `required parity file(s) missing from candidate commit: ${missingInHead.join(', ')}`, { gateResult: result });
  }
  const filesToRun = ctx.filesOverride && ctx.filesOverride.length > 0 ? [...ctx.filesOverride] : [...requiredParityFiles];
  if (filesToRun.length === 0) {
    return result;
  }
  const parityCmd = loaded.config.commands?.parity_test_cmd;
  if (!parityCmd) {
    throw new PortError('PORT_CONFIG_INVALID', 'commands.parity_test_cmd is required for check-slice --run-parity', { gateResult: result });
  }
  assertSafeCandidateCiEvent();
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  assertRepoCommandsAllowed('commands.parity_test_cmd', loaded.config.commands?.setup_cmd ?? loaded.config.commands?.build_cmd ?? parityCmd, ctx.allowRepoCommands, provenance);
  const wtParent = path.join(getPortStateDir(repoRoot), 'worktrees');
  const wt = createPrivateWorktree(repoRoot, wtParent, headSha, 'check-slice');
  const unhook = registerCleanupHook(wt.cleanup);
  const envPass = loaded.config.commands?.env_passthrough;
  const armEnvVar = loaded.config.audit?.arm_env_var;

  try {
    await runSliceSetupAndBuild(wt.worktreeDir, loaded, headSha, ctx.allowRepoCommands, maxOutputBytes);
    const missingFilesSet = new Set<string>(result.missing_parity_files);
    const missingArmsSet = new Set<string>();
    const executedFilesAll = new Set<string>();
    let totalExecutedCases = 0;
    let anyNonZeroExit = false;

    for (const arm of requiredArms) {
      const armRun = await executeParityCommandForArm({
        arm,
        parityCmd,
        cwd: wt.worktreeDir,
        allowRepoCommands: ctx.allowRepoCommands,
        provenance,
        filesToRun,
        requiredFiles: requiredParityFiles,
        extraVars: { worktree: wt.worktreeDir, head: headSha, base: loaded.baseSha },
        envPassthrough: envPass,
        extraEnv: { GSTACK_PORT_ARM: arm, ...(armEnvVar ? { [armEnvVar]: arm } : {}) },
        timeoutMs: loaded.config.commands?.timeout_ms,
        maxOutputBytes,
        gateResult: result,
      });
      if (armRun.anyNonZeroExit) anyNonZeroExit = true;
      for (const f of armRun.armResult.files_executed) executedFilesAll.add(f);
      totalExecutedCases += armRun.armResult.executed_cases;
      for (const mf of armRun.missingFiles) missingFilesSet.add(mf);
      if (!armRun.armResult.ok && armRun.missingFiles.length > 0) missingArmsSet.add(arm);
      result.arm_results.push(armRun.armResult);
    }

    const wtTreeOid = revParseTree(wt.worktreeDir, 'HEAD');
    const trackedDirty = !runGit(wt.worktreeDir, ['diff', '--quiet', 'HEAD'], { timeout: 10_000 }).ok;
    if (wtTreeOid !== treeOid || trackedDirty) {
      throw new PortError('PORT_UNTRUSTED_RECEIPT', `candidate worktree modified tracked files during parity execution (expected tree ${treeOid.slice(0, 12)})`, { gateResult: result });
    }
    result.parity_executed = true;
    result.missing_parity_files = [...missingFilesSet].sort();
    result.missing_arms = [...missingArmsSet].sort();
    const failedArms = result.arm_results.filter((a) => !a.ok);
    if (anyNonZeroExit && failedArms.length > 0) {
      throw new PortError(
        'PORT_PARITY_FAILED',
        `parity failed on arm(s): ${failedArms.map((a) => `${a.arm} (executed=${a.executed_cases}, skipped=${a.skipped_cases}, failed=${a.failed_cases})`).join('; ')}`,
        { gateResult: result },
      );
    }
    if (result.missing_parity_files.length > 0) {
      throw new PortError('PORT_SLICE_MISSING_PARITY', `missing required parity files: ${result.missing_parity_files.join(', ')}${result.missing_arms.length ? ` (arms: ${result.missing_arms.join(', ')})` : ''}`, { gateResult: result });
    }
    if (failedArms.length > 0) {
      const zeroOrSkip = failedArms.some((a) => a.executed_cases === 0 || a.skipped_cases > 0 || a.passed_cases === 0);
      throw new PortError(zeroOrSkip ? 'PORT_SLICE_MISSING_PARITY' : 'PORT_PARITY_FAILED', `parity failed on arm(s): ${failedArms.map((a) => `${a.arm} (executed=${a.executed_cases}, skipped=${a.skipped_cases}, failed=${a.failed_cases})`).join('; ')}`, { gateResult: result });
    }
    const receipt: SliceReceipt = {
      schema_version: 1,
      tree_oid: treeOid,
      head_oid: headSha,
      base_oid: loaded.baseSha,
      required_files: requiredParityFiles,
      executed_files: [...executedFilesAll].sort(),
      arms: requiredArms,
      executed_cases: totalExecutedCases,
      created_at: new Date().toISOString(),
      config_sha: loaded.configSha,
    };
    const rPath = receiptPathForTree(repoRoot, treeOid);
    atomicWriteSync(rPath, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    result.receipt_path = rPath;
    result.receipt_verified = true;
    return result;
  } finally {
    unhook();
    wt.cleanup();
  }
}

export interface RunCheckSliceOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headRef?: string;
  capOverride?: number;
  lineCountModeOverride?: LineCountMode;
  runParity?: boolean;
  parityFilesOverride?: string[];
  allowRepoCommands?: boolean;
  receiptPath?: string;
  maxOutputBytesOverride?: number;
  allowStaleBase?: boolean;
  planPath?: string;
  sliceId?: string;
  labels?: readonly string[];
  approvedLabels?: readonly ScopedLabelApproval[];
  baseShaOverride?: string;
  trunkShaOverride?: string | null;
  planMergeBase?: string;
  planDeletedFiles?: readonly string[];
  skipParityCheck?: boolean;
}

function summarizeSliceDiff(
  repoRoot: string,
  loaded: LoadedPortConfig,
  mergeBase: string,
  headSha: string,
  lineMode: LineCountMode,
) {
  // A planned sub-file part is one valid edit script; the true minimal diff never counts more lines than it.
  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, headSha, { minimal: true });
  let sourceLines = 0;
  let excludedLines = 0;
  const strictPaths: string[] = [];
  const strictSourceSet = new Set<string>();
  const uncountableSources: string[] = [];
  const changedSourceFiles: string[] = [];
  const changedFiles = diffEntries.map((d) => d.path);
  const strictMemberGlobs = loaded.memberMap.filter((m) => m.strict).flatMap((m) => m.paths);
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const declaredParitySet = new Set(loaded.memberMap.flatMap((m) => m.parity_files ?? []));
  const deletedCiParityFiles: string[] = [];
  const deletedSourceSet = new Set<string>();
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);
  for (const entry of diffEntries) {
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    if (cls.uncountableBinarySource) uncountableSources.push(entry.path);
    const oldCountedSource = Boolean(
      entry.oldPath && entry.status.startsWith('R') && isCountedSourcePath(entry.oldPath, loaded.config.paths),
    );
    if (cls.countedSource) {
      sourceLines += cls.lines;
      if (!cls.excluded) {
        changedSourceFiles.push(entry.path);
        if (entry.status === 'D') deletedSourceSet.add(entry.path);
      }
      if (oldCountedSource && entry.oldPath && (cls.excluded || !changedSourceFiles.includes(entry.oldPath))) {
        changedSourceFiles.push(entry.oldPath);
      }
    } else if (cls.excluded) {
      excludedLines += cls.lines;
    }
    const deletedParity =
      entry.status === 'D' && (matchesAnyGlob(entry.path, ciGlobs) || declaredParitySet.has(entry.path))
        ? entry.path
        : entry.status.startsWith('R') &&
            entry.oldPath &&
            (matchesAnyGlob(entry.oldPath, ciGlobs) || declaredParitySet.has(entry.oldPath)) &&
            (declaredParitySet.has(entry.oldPath) || !matchesAnyGlob(entry.path, ciGlobs))
          ? entry.oldPath
          : null;
    if (deletedParity) deletedCiParityFiles.push(deletedParity);
    const strictByMember =
      strictMemberGlobs.length > 0 &&
      (matchesAnyGlob(entry.path, strictMemberGlobs) ||
        Boolean(entry.oldPath && matchesAnyGlob(entry.oldPath, strictMemberGlobs)));
    if (cls.strict || strictByMember) {
      strictPaths.push(entry.path);
      strictSourceSet.add(entry.path);
      if (entry.oldPath) strictSourceSet.add(entry.oldPath);
    }
  }
  return { diffEntries, sourceLines, excludedLines, strictPaths, strictSourceSet, uncountableSources, changedSourceFiles, changedFiles, deletedCiParityFiles, deletedSourceSet };
}

function resolvePlanSliceContext(
  opts: RunCheckSliceOpts,
  cap: number,
): { planDeletedFiles?: readonly string[]; planMergeBase?: string } {
  if (opts.planDeletedFiles !== undefined || opts.planMergeBase !== undefined) {
    return { planDeletedFiles: opts.planDeletedFiles, planMergeBase: opts.planMergeBase };
  }
  if (!opts.planPath && !opts.sliceId) return {};
  if (!opts.planPath || !opts.sliceId) {
    throw new PortError('PORT_USAGE', 'check-slice requires both --plan <plan.json> and --slice <slice-id> together');
  }
  const saved = loadSavedPlan(opts.planPath, { mergeBase: '', trunkSha: '', cap });
  const slice = saved.slices.find((s) => s.id === opts.sliceId);
  if (!slice) throw new PortError('PORT_USAGE', `slice "${opts.sliceId}" not found in ${opts.planPath}`);
  const planMergeBase = saved.info.merge_base ? revParse(opts.repoRoot, saved.info.merge_base) : undefined;
  return { planDeletedFiles: slice.deleted_files, planMergeBase };
}

function enforceStaticSliceGates(
  opts: RunCheckSliceOpts,
  loaded: LoadedPortConfig,
  effectiveBaseSha: string,
  headTree: ReadonlyMap<string, TreeEntry>,
  diff: { strictPaths: readonly string[]; strictSourceSet: ReadonlySet<string>; uncountableSources: readonly string[]; changedSourceFiles: readonly string[]; deletedSourceSet: ReadonlySet<string> },
  parity: { requireParity: boolean; requiredParityFiles: readonly string[]; uncoveredSources: readonly string[]; removedRequiredParity: readonly string[] },
  result: CheckSliceResult,
): void {
  const fail = (code: ConstructorParameters<typeof PortError>[0], detail: string): never => {
    throw new PortError(code, detail, { gateResult: result });
  };
  if (!opts.allowStaleBase && result.max_base_behind !== null && result.behind_base > result.max_base_behind) {
    fail('PORT_BASE_STALE', `${result.head_ref} (${result.head_sha.slice(0, 12)}) is ${result.behind_base} commit(s) behind ${loaded.baseRef} (${effectiveBaseSha.slice(0, 12)}); limits.max_base_behind=${result.max_base_behind}`);
  }
  if (result.blob_reverts.length > 0) {
    fail('PORT_SLICE_BLOB_REVERT', `${result.blob_reverts.length} blob revert(s): ${result.blob_reverts.map((b) => `${b.path} [${b.kind}]`).join(', ')}`);
  }
  if (diff.uncountableSources.length > 0) fail('PORT_SLICE_UNCOUNTABLE_SOURCE', `uncountable binary source file(s): ${diff.uncountableSources.join(', ')}`);
  if (result.source_lines > result.cap_source_lines) fail('PORT_SLICE_OVERSIZED', `slice has ${result.source_lines} source lines, exceeding cap ${result.cap_source_lines}`);
  const nonStrict = diff.changedSourceFiles.filter((f) => !diff.strictSourceSet.has(f));
  if (diff.strictPaths.length > 0 && nonStrict.length > 0) {
    fail('PORT_SLICE_STRICT_MIXED', `slice mixes strict path(s) [${result.strict_paths.join(', ')}] with non-strict source file(s) [${nonStrict.join(', ')}]`);
  }
  if (!opts.skipParityCheck && parity.requireParity && parity.removedRequiredParity.length > 0) {
    fail('PORT_SLICE_MISSING_PARITY', `required CI parity test file(s) removed or moved out of ci_parity.globs: ${parity.removedRequiredParity.join(', ')}`);
  }
  if (result.unexplained_deletions.length > 0) {
    fail('PORT_SLICE_UNEXPLAINED_DELETE', `${result.unexplained_deletions.length} unexplained deletion(s): ${result.unexplained_deletions.map((u) => `${u.path} [${u.kind}]`).join(', ')}`);
  }
  if (opts.skipParityCheck || opts.runParity) return;
  if (parity.requireParity && result.missing_parity_files.length > 0) {
    fail('PORT_SLICE_MISSING_PARITY', `missing required parity files: ${result.missing_parity_files.join(', ')}`);
  }
  const parityRelevantSources = diff.changedSourceFiles.filter((f) => headTree.has(f) || !diff.deletedSourceSet.has(f));
  if (parity.requireParity && parityRelevantSources.length > 0) {
    if (parity.requiredParityFiles.length === 0) fail('PORT_SLICE_MISSING_PARITY', 'slice changes port/shared source files but has no matching CI-run parity file');
    if (parity.uncoveredSources.length > 0) fail('PORT_SLICE_MISSING_PARITY', `changed source file(s) lack matching parity test coverage: ${parity.uncoveredSources.join(', ')}`);
  }
  if (opts.receiptPath && !result.receipt_verified) {
    fail('PORT_SLICE_MISSING_PARITY', `receipt did not cover all required parity files/arms (missing arms: ${result.missing_arms.join(', ') || 'none'})`);
  }
}

export async function runCheckSlice(opts: RunCheckSliceOpts): Promise<CheckSliceResult> {
  const { repoRoot, loaded } = opts;
  assertFullHistory(repoRoot, 'check-slice');
  if (opts.allowStaleBase && loaded.effectiveCi) {
    throw new PortError('PORT_USAGE', '--allow-stale-base is refused in CI mode');
  }

  const effectiveBaseSha = opts.baseShaOverride ?? loaded.baseSha;
  const headRef = opts.headRef ?? 'HEAD';
  const headSha = revParse(repoRoot, headRef);
  const treeOid = revParseTree(repoRoot, headSha);
  const mergeBases = listMergeBases(repoRoot, effectiveBaseSha, headSha);
  if (mergeBases.length === 0) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `no common merge-base found between ${loaded.baseRef} (${effectiveBaseSha.slice(0, 12)}) and ${headRef} (${headSha.slice(0, 12)}); fetch full history before running check-slice`,
    );
  }
  if (mergeBases.length > 1) {
    throw new PortError(
      'PORT_MULTI_MERGE_BASE',
      `multiple merge bases found between ${loaded.baseRef} and ${headRef}: ${mergeBases.map((m) => m.slice(0, 12)).join(', ')}`,
    );
  }
  const mergeBase = mergeBases[0]!;
  const cap = opts.capOverride ?? loaded.limits.cap_source_lines;
  const lineMode = opts.lineCountModeOverride ?? loaded.limits.line_count_mode;
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);
  const planCtx = resolvePlanSliceContext(opts, cap);
  const behindBase = countBehindBase(repoRoot, effectiveBaseSha, headSha);
  const isMergeGroup = (process.env.GSTACK_PORT_CI_EVENT ?? process.env.GITHUB_EVENT_NAME ?? '').trim() === 'merge_group';
  const maxBaseBehind = isMergeGroup || opts.baseShaOverride ? 0 : loaded.limits.max_base_behind;

  const baseTree = listTreeEntries(repoRoot, mergeBase);
  const headTree = listTreeEntries(repoRoot, headSha);
  const diffSummary = summarizeSliceDiff(repoRoot, loaded, mergeBase, headSha, lineMode);
  const { diffEntries, sourceLines, excludedLines, strictPaths, strictSourceSet, uncountableSources, changedSourceFiles, changedFiles, deletedCiParityFiles, deletedSourceSet } = diffSummary;

  const requireParity = Boolean(loaded.config.ci_parity) && loaded.config.ci_parity?.require_per_slice !== false;
  const { required: requiredParityFiles, missingInHead, uncoveredSources } = deriveRequiredParityFiles(
    repoRoot, loaded, changedSourceFiles, strictPaths, changedFiles, baseTree, headTree,
  );
  const removedRequiredParity = requireParity
    ? findRemovedCoveringParity({ repoRoot, loaded, deletedCiParityFiles, changedSourceCount: changedSourceFiles.length, baseTree, headTree, requireParity })
    : [];
  const requiredArms = loaded.config.arms ? [loaded.config.arms.reference_arm, ...loaded.config.arms.port_arms] : ['default'];

  const guards = runContentGuards({
    repoRoot,
    loaded,
    baseSha: effectiveBaseSha,
    headSha,
    mergeBase,
    diffEntries,
    mergeBaseTree: baseTree,
    headTree,
    deletedSourceSet,
    trunkShaOverride: opts.trunkShaOverride,
    planMergeBase: planCtx.planMergeBase,
    planDeletedFiles: planCtx.planDeletedFiles,
    labels: opts.labels,
    approvedLabels: opts.approvedLabels,
    ci: loaded.effectiveCi,
  });
  for (const ack of guards.acknowledged_deletions) {
    loaded.warnings.push(`acknowledged deletion of ${ack.path} via ${ack.accepted_by}: ${ack.reason}`);
  }
  for (const ack of guards.acknowledged_reverts) {
    loaded.warnings.push(`acknowledged revert of ${ack.path} via ${ack.accepted_by}: ${ack.reason}`);
  }

  const result: CheckSliceResult = {
    head_ref: headRef,
    head_sha: headSha,
    tree_oid: treeOid,
    merge_base: mergeBase,
    behind_base: behindBase,
    max_base_behind: maxBaseBehind,
    cap_source_lines: cap,
    line_count_mode: lineMode,
    source_lines: sourceLines,
    excluded_lines: excludedLines,
    strict: strictPaths.length > 0,
    strict_paths: [...new Set(strictPaths)].sort(),
    changed_files: changedFiles,
    required_parity_files: requiredParityFiles,
    missing_parity_files: [...new Set([...missingInHead, ...removedRequiredParity])].sort(),
    required_arms: requiredArms,
    missing_arms: [],
    uncountable_sources: uncountableSources.sort(),
    blob_reverts: guards.blob_reverts,
    unexplained_deletions: guards.unexplained_deletions,
    acknowledged_deletions: guards.acknowledged_deletions,
    acknowledged_reverts: guards.acknowledged_reverts,
    parity_executed: false,
    arm_results: [],
  };

  if (opts.receiptPath) {
    verifyExternalReceipt(repoRoot, headSha, effectiveBaseSha, treeOid, loaded.configSha, opts.receiptPath, requiredParityFiles, requiredArms, result, headTree);
  }
  enforceStaticSliceGates(
    opts, loaded, effectiveBaseSha, headTree,
    { strictPaths, strictSourceSet, uncountableSources, changedSourceFiles, deletedSourceSet },
    { requireParity, requiredParityFiles, uncoveredSources, removedRequiredParity },
    result,
  );
  if (opts.runParity && !opts.skipParityCheck) {
    return executeSliceParity({
      repoRoot, loaded, headSha, treeOid, requiredParityFiles, missingInHead, uncoveredSources, removedRequiredParity,
      requiredArms, requireParity,
      changedSourceCount: changedSourceFiles.filter((f) => headTree.has(f) || !deletedSourceSet.has(f)).length,
      filesOverride: opts.parityFilesOverride, allowRepoCommands: Boolean(opts.allowRepoCommands), maxOutputBytes, result,
    });
  }
  return result;
}
