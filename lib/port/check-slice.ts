import * as fs from 'node:fs';
import * as path from 'node:path';
import { slugFromEnvironment } from '../bin-context';
import { atomicWriteSync } from '../fs-atomic';
import {
  SafeReportRootError,
  assertNoUserSymlinks,
  ensurePrivateDirectory,
  readRegularFileBounded,
} from '../safe-report-root';
import { resolveStateRoot } from '../state-root';
import {
  assertAdapterSucceeded,
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  clipRedactedTail,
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
import { classifyDiffEntry } from './plan';
import { associateTestsToTargets } from './test-attach';
import {
  PortError,
  type CheckSliceResult,
  type LineCountMode,
  type LoadedPortConfig,
  type SliceParityArmResult,
  type SliceReceipt,
  type TreeEntry,
} from './types';

const MAX_RECEIPT_BYTES = 128 * 1024;

export function getPortStateDir(repoRoot: string): string {
  const stateRoot = resolveStateRoot();
  fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const safeState = assertNoUserSymlinks(stateRoot);
  const slug = slugFromEnvironment(safeState, repoRoot) || 'unknown';
  const projectsDir = path.join(safeState, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true, mode: 0o700 });
  const slugDir = path.join(projectsDir, slug);
  fs.mkdirSync(slugDir, { recursive: true, mode: 0o700 });
  return ensurePrivateDirectory(slugDir, 'port');
}

export function receiptPathForTree(repoRoot: string, treeOid: string): string {
  return path.join(getPortStateDir(repoRoot), `slice-receipt-${treeOid}.json`);
}

function assertReceiptNotTrackedInHead(repoRoot: string, headSha: string, receiptPath: string): void {
  const absReceipt = path.resolve(receiptPath);
  const realRoot = fs.realpathSync(repoRoot);
  const rel = path.relative(realRoot, absReceipt);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const posixRel = rel.split(path.sep).join('/');
    const ls = runGit(repoRoot, ['ls-tree', headSha, '--', posixRel], { timeout: 10_000 });
    if (ls.ok && ls.stdout.trim().length > 0) {
      throw new PortError(
        'PORT_UNTRUSTED_RECEIPT',
        `receipt "${posixRel}" is tracked inside candidate commit ${headSha.slice(0, 12)}`,
      );
    }
  }
}

function extractStructuredReport(text: string): Record<string, unknown> | null {
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not pure JSON.
    }
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    const idx = line.indexOf('PORT_PARITY_REPORT:');
    if (idx >= 0) {
      try {
        const parsed = JSON.parse(line.slice(idx + 'PORT_PARITY_REPORT:'.length).trim());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        // Ignore malformed marker.
      }
    }
  }
  return null;
}

function parsePlainTextCounts(
  text: string,
  resolvedFiles: string[],
): {
  filesExecuted: string[];
  executedCases: number;
  passedCases: number;
  skippedCases: number;
  failedCases: number;
  structured: false;
} | null {
  const cargoMatches = [...text.matchAll(/^test result:\s+\S+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/gim)];
  if (cargoMatches.length > 0) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const m of cargoMatches) {
      passed += Number.parseInt(m[1]!, 10);
      failed += Number.parseInt(m[2]!, 10);
      skipped += Number.parseInt(m[3]!, 10);
    }
    return { filesExecuted: resolvedFiles, executedCases: passed + skipped + failed, passedCases: passed, skippedCases: skipped, failedCases: failed, structured: false };
  }
  const summaryLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        !/^(?:\((?:pass|fail|skip)\)|[✓✗×✔✘]|ok\s+\d+|not\s+ok\s+\d+)/i.test(l) &&
        (/^(?:\d+\s+(?:pass(?:ed|ing)?|skip(?:ped|ping)?|ignored|pending|fail(?:ed|ing)?)|tests?:\s+|=+\s+.*\d+\s+(?:passed|failed|skipped))/i.test(l)),
    );
  const countScope = summaryLines.length > 0 ? summaryLines.join('\n') : text;
  const passMatches = [...countScope.matchAll(/\b(\d+)\s+pass(?:ed|ing)?\b/gi)];
  const skipMatches = [...countScope.matchAll(/\b(\d+)\s+(?:skip(?:ped|ping)?|ignored|pending)\b/gi)];
  const failMatches = [...countScope.matchAll(/\b(\d+)\s+fail(?:ed|ing)?\b/gi)];
  if (passMatches.length === 0 && skipMatches.length === 0 && failMatches.length === 0) return null;
  const passed = passMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  const skipped = skipMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  const failed = failMatches.reduce((acc, m) => acc + Number.parseInt(m[1]!, 10), 0);
  return { filesExecuted: resolvedFiles, executedCases: passed + skipped + failed, passedCases: passed, skippedCases: skipped, failedCases: failed, structured: false };
}

export function parseParityTestSummary(
  stdoutRaw: Buffer,
  exitCode: number | null,
  requestedFiles: readonly string[],
  stderrRaw?: Buffer,
): {
  filesExecuted: string[];
  executedCases: number;
  passedCases: number;
  skippedCases: number;
  failedCases: number;
  structured: boolean;
} {
  const stdoutText = stdoutRaw.toString('utf8').trim();
  const stderrText = stderrRaw ? stderrRaw.toString('utf8').trim() : '';
  const jsonObj = extractStructuredReport(stdoutText) ?? (stderrText ? extractStructuredReport(stderrText) : null);
  if (jsonObj) {
    const filesExecuted = Array.isArray(jsonObj.files_executed)
      ? jsonObj.files_executed.map((x) => String(x))
      : requestedFiles.length <= 1
        ? [...requestedFiles]
        : [];
    const passed = Number(jsonObj.passed_cases ?? jsonObj.passed ?? 0);
    const skipped = Number(jsonObj.skipped_cases ?? jsonObj.skipped ?? 0);
    const failed = Number(jsonObj.failed_cases ?? jsonObj.failed ?? 0);
    const executed = Number(jsonObj.executed_cases ?? jsonObj.executed ?? passed + skipped + failed);
    return {
      filesExecuted,
      executedCases: Number.isFinite(executed) ? executed : 0,
      passedCases: Number.isFinite(passed) ? passed : 0,
      skippedCases: Number.isFinite(skipped) ? skipped : 0,
      failedCases: Number.isFinite(failed) ? failed : 0,
      structured: true,
    };
  }

  const text = stderrText ? `${stdoutText}\n${stderrText}`.trim() : stdoutText;
  const normHeader = (s: string) => s.replace(/\\/g, '/').replace(/^\.\//, '');
  const fileHeaders = [
    ...[...text.matchAll(/^([^\s:]+\.(?:test|spec)\.[a-z0-9]+):\r?$/gim)].map((m) => normHeader(m[1]!)),
    ...[...text.matchAll(/^(?:PASS|FAIL)\s+([^\s()]+\.[a-z0-9]+)(?:\s|$)/gm)].map((m) => normHeader(m[1]!)),
    ...[...text.matchAll(/^\s*Running\s+(?:unittests\s+)?([^\s()]+\.rs)\b/gm)].map((m) => normHeader(m[1]!)),
    ...[...text.matchAll(/^([^\s:]+\.py)::/gm)].map((m) => normHeader(m[1]!)),
  ];
  const resolvedFiles =
    fileHeaders.length > 0 ? [...new Set(fileHeaders)] : requestedFiles.length <= 1 ? [...requestedFiles] : [];

  const counted = parsePlainTextCounts(text, resolvedFiles);
  if (counted) return counted;

  const goVerbosePass = [...text.matchAll(/^---\s+PASS:\s+\S+/gm)].length;
  const goVerboseSkip = [...text.matchAll(/^---\s+SKIP:\s+\S+/gm)].length;
  const goVerboseFail = [...text.matchAll(/^---\s+FAIL:\s+\S+/gm)].length;
  if (goVerbosePass + goVerboseSkip + goVerboseFail > 0) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: goVerbosePass + goVerboseSkip + goVerboseFail,
      passedCases: goVerbosePass,
      skippedCases: goVerboseSkip,
      failedCases: goVerboseFail,
      structured: false,
    };
  }

  if (/\bran\s+0\s+tests?\b|\b0\s+tests?\s+ran\b|\brunning\s+0\s+tests?\b|\bcollected\s+0\s+items?\b|\bno\s+tests?\s+(?:found|ran|collected|to\s+run)\b|\[no\s+test\s+files\]/i.test(text)) {
    return {
      filesExecuted: [...requestedFiles],
      executedCases: 0,
      passedCases: 0,
      skippedCases: 0,
      failedCases: 0,
      structured: false,
    };
  }

  const goPkgOk = [...text.matchAll(/^ok\s+\S+\s+(?:\d+(?:\.\d+)?s|\(cached\))/gm)].length;
  const goPkgFail = [...text.matchAll(/^FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[build failed\])?/gm)].length;
  if (goPkgOk > 0 || (exitCode !== 0 && goPkgFail > 0 && !/\[build failed\]/.test(text))) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: goPkgOk + goPkgFail,
      passedCases: goPkgOk,
      skippedCases: 0,
      failedCases: goPkgFail,
      structured: false,
    };
  }

  const ranMatch = /\bran\s+(\d+)\s+tests?\b/i.exec(text);
  if (ranMatch) {
    const count = Number.parseInt(ranMatch[1]!, 10);
    return {
      filesExecuted: resolvedFiles,
      executedCases: count,
      passedCases: exitCode === 0 ? count : 0,
      skippedCases: 0,
      failedCases: exitCode === 0 ? 0 : count,
      structured: false,
    };
  }

  const jestPass = exitCode === 0 ? [...text.matchAll(/^\s*PASS\s+\S+/gm)].length : 0;
  if (jestPass > 0) {
    return {
      filesExecuted: resolvedFiles,
      executedCases: jestPass,
      passedCases: jestPass,
      skippedCases: 0,
      failedCases: 0,
      structured: false,
    };
  }

  return {
    filesExecuted: [...requestedFiles],
    executedCases: 0,
    passedCases: 0,
    skippedCases: 0,
    failedCases: 0,
    structured: false,
  };
}

function deriveRequiredParityFiles(
  repoRoot: string,
  loaded: LoadedPortConfig,
  changedSourceFiles: readonly string[],
  strictPaths: readonly string[],
  changedFiles: readonly string[],
  headTree: ReadonlyMap<string, TreeEntry>,
): { required: string[]; missingInHead: string[] } {
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const explicitSet = new Set<string>();
  const touchedSources = [...new Set([...changedSourceFiles, ...strictPaths])].filter(
    (f) => !matchesAnyGlob(f, loaded.config.paths.test_globs),
  );

  for (const m of loaded.memberMap) {
    const touchesMember = touchedSources.some((f) => matchesAnyGlob(f, m.paths));
    if (touchesMember && m.parity_files) {
      for (const pf of m.parity_files) explicitSet.add(pf);
    }
  }

  const candidateTests: string[] = [];
  if (ciGlobs.length > 0) {
    for (const p of headTree.keys()) {
      if (matchesAnyGlob(p, ciGlobs)) candidateTests.push(p);
    }
    for (const f of changedFiles) {
      if (matchesAnyGlob(f, ciGlobs) && !headTree.has(f)) candidateTests.push(f);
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
        alreadyIncludedFiles: changedFiles,
      },
    ],
    ciParityGlobs: ciGlobs,
    candidateTestFiles: candidateTests,
  });

  const required = assoc.targetParityFiles.get('slice') ?? [];
  const missingInHead = required.filter((f) => !headTree.has(f));
  return { required, missingInHead };
}

function verifyExternalReceipt(
  repoRoot: string,
  headSha: string,
  treeOid: string,
  configSha: string,
  receiptPath: string,
  requiredParityFiles: readonly string[],
  requiredArms: readonly string[],
  result: CheckSliceResult,
): void {
  assertReceiptNotTrackedInHead(repoRoot, headSha, receiptPath);
  let safePath: string;
  try {
    safePath = assertNoUserSymlinks(receiptPath);
  } catch (err) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', err instanceof SafeReportRootError ? err.message : (err as Error).message);
  }
  if (!fs.existsSync(safePath)) throw new PortError('PORT_UNTRUSTED_RECEIPT', `receipt file not found: ${receiptPath}`);
  const bounded = readRegularFileBounded(safePath, MAX_RECEIPT_BYTES);
  if (bounded.oversize) throw new PortError('PORT_UNTRUSTED_RECEIPT', 'receipt file exceeds size cap');
  let receipt: SliceReceipt;
  try {
    receipt = JSON.parse(bounded.data.toString('utf8')) as SliceReceipt;
  } catch (err) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', `invalid receipt JSON: ${(err as Error).message}`);
  }
  if (receipt.tree_oid !== treeOid || receipt.config_sha !== configSha) {
    throw new PortError('PORT_UNTRUSTED_RECEIPT', `receipt tree_oid/config_sha mismatch (expected tree=${treeOid.slice(0, 12)})`);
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
  let failureDetail = '';

  for (const batch of batches) {
    const pRes = await runAdapterCommand({
      name: `commands.parity_test_cmd[${opts.arm}]`,
      spec: opts.parityCmd,
      cwd: opts.cwd,
      allowRepoCommands: opts.allowRepoCommands,
      configProvenance: opts.provenance,
      vars: { ...opts.extraVars, arm: opts.arm, files: batch, file: batch[0] ?? '' },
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
    const summary = parseParityTestSummary(pRes.stdoutRaw, pRes.exitCode, batch, pRes.stderrRaw);
    executedCases += summary.executedCases;
    passedCases += summary.passedCases;
    skippedCases += summary.skippedCases;
    failedCases += summary.failedCases;
    if (pRes.exitCode !== 0 || summary.executedCases > 0 || summary.structured) {
      for (const f of summary.filesExecuted) filesExecutedSet.add(f);
    }
    if (!(pRes.exitCode === 0 && summary.executedCases > 0 && summary.skippedCases === 0 && summary.failedCases === 0) && !failureDetail) {
      failureDetail = clipRedactedTail(pRes.stderrRedacted || pRes.stdoutRedacted, 1200);
    }
  }

  const filesExecuted = [...filesExecutedSet].sort();
  const missingFiles = opts.requiredFiles.filter((req) => !filesExecutedSet.has(req));
  const ok = !anyNonZeroExit && executedCases > 0 && skippedCases === 0 && failedCases === 0 && missingFiles.length === 0;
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
  requiredArms: string[];
  requireParity: boolean;
  sourceLines: number;
  filesOverride?: string[];
  allowRepoCommands: boolean;
  maxOutputBytes: number;
  result: CheckSliceResult;
}): Promise<CheckSliceResult> {
  const { repoRoot, loaded, headSha, treeOid, requiredParityFiles, missingInHead, requiredArms, result, maxOutputBytes } = ctx;
  assertSafeCandidateCiEvent();
  const parityCmd = loaded.config.commands?.parity_test_cmd;
  if (!parityCmd) throw new PortError('PORT_CONFIG_INVALID', 'commands.parity_test_cmd is required for check-slice --run-parity');
  if (ctx.requireParity && ctx.sourceLines > 0 && requiredParityFiles.length === 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', 'no required parity files matched for changed source files', { gateResult: result });
  }
  if (missingInHead.length > 0) {
    throw new PortError('PORT_SLICE_MISSING_PARITY', `required parity file(s) missing from candidate commit: ${missingInHead.join(', ')}`, { gateResult: result });
  }
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  assertRepoCommandsAllowed('commands.parity_test_cmd', loaded.config.commands?.setup_cmd ?? loaded.config.commands?.build_cmd ?? parityCmd, ctx.allowRepoCommands, provenance);

  const filesToRun = ctx.filesOverride && ctx.filesOverride.length > 0 ? [...ctx.filesOverride] : [...requiredParityFiles];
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
    if (result.missing_parity_files.length > 0) {
      throw new PortError('PORT_SLICE_MISSING_PARITY', `missing required parity files: ${result.missing_parity_files.join(', ')}${result.missing_arms.length ? ` (arms: ${result.missing_arms.join(', ')})` : ''}`, { gateResult: result });
    }
    const failedArms = result.arm_results.filter((a) => !a.ok);
    if (failedArms.length > 0) {
      const zeroOrSkip = !anyNonZeroExit && failedArms.some((a) => a.executed_cases === 0 || a.skipped_cases > 0);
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
}

export async function runCheckSlice(opts: RunCheckSliceOpts): Promise<CheckSliceResult> {
  const { repoRoot, loaded } = opts;
  assertFullHistory(repoRoot, 'check-slice');

  const headRef = opts.headRef ?? 'HEAD';
  const headSha = revParse(repoRoot, headRef);
  const treeOid = revParseTree(repoRoot, headSha);
  const mergeBases = listMergeBases(repoRoot, loaded.baseSha, headSha);
  const mergeBase = mergeBases[0] ?? loaded.baseSha;
  const cap = opts.capOverride ?? loaded.limits.cap_source_lines;
  const lineMode = opts.lineCountModeOverride ?? loaded.limits.line_count_mode;
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);

  const diffEntries = diffNumstatAndRaw(repoRoot, mergeBase, headSha);
  const headTree = listTreeEntries(repoRoot, headSha);
  let sourceLines = 0;
  let excludedLines = 0;
  const strictPaths: string[] = [];
  const uncountableSources: string[] = [];
  const changedSourceFiles: string[] = [];
  const changedFiles = diffEntries.map((d) => d.path);

  const strictMemberGlobs = loaded.memberMap.filter((m) => m.strict).flatMap((m) => m.paths);
  const countLines = (oid: string) => countBlobLines(repoRoot, oid);
  for (const entry of diffEntries) {
    const cls = classifyDiffEntry(entry, loaded.config.paths, lineMode, countLines);
    if (cls.uncountableBinarySource) uncountableSources.push(entry.path);
    if (cls.countedSource) {
      sourceLines += cls.lines;
      changedSourceFiles.push(entry.path);
    } else if (cls.excluded) {
      excludedLines += cls.lines;
    }
    if (cls.strict || (strictMemberGlobs.length > 0 && matchesAnyGlob(entry.path, strictMemberGlobs))) {
      strictPaths.push(entry.path);
    }
  }

  const { required: requiredParityFiles, missingInHead } = deriveRequiredParityFiles(
    repoRoot,
    loaded,
    changedSourceFiles,
    strictPaths,
    changedFiles,
    headTree,
  );
  const requiredArms = loaded.config.arms
    ? [loaded.config.arms.reference_arm, ...loaded.config.arms.port_arms]
    : ['default'];

  const requireParity =
    Boolean(loaded.config.ci_parity) && loaded.config.ci_parity?.require_per_slice !== false;

  const result: CheckSliceResult = {
    head_ref: headRef,
    head_sha: headSha,
    tree_oid: treeOid,
    merge_base: mergeBase,
    cap_source_lines: cap,
    line_count_mode: lineMode,
    source_lines: sourceLines,
    excluded_lines: excludedLines,
    strict: strictPaths.length > 0,
    strict_paths: strictPaths.sort(),
    changed_files: changedFiles,
    required_parity_files: requiredParityFiles,
    missing_parity_files: [...missingInHead],
    required_arms: requiredArms,
    missing_arms: [],
    uncountable_sources: uncountableSources.sort(),
    parity_executed: false,
    arm_results: [],
  };

  if (opts.receiptPath) {
    verifyExternalReceipt(repoRoot, headSha, treeOid, loaded.configSha, opts.receiptPath, requiredParityFiles, requiredArms, result);
  }
  if (uncountableSources.length > 0) {
    throw new PortError('PORT_SLICE_UNCOUNTABLE_SOURCE', `uncountable binary source file(s): ${uncountableSources.join(', ')}`, { gateResult: result });
  }
  if (sourceLines > cap) {
    throw new PortError('PORT_SLICE_OVERSIZED', `slice has ${sourceLines} source lines, exceeding cap ${cap}`, { gateResult: result });
  }
  const strictSet = new Set(strictPaths);
  const nonStrictSourceFiles = changedSourceFiles.filter((f) => !strictSet.has(f));
  if (strictPaths.length > 0 && nonStrictSourceFiles.length > 0) {
    throw new PortError(
      'PORT_SLICE_STRICT_MIXED',
      `slice mixes strict path(s) [${result.strict_paths.join(', ')}] with non-strict source file(s) [${nonStrictSourceFiles.join(', ')}]`,
      { gateResult: result },
    );
  }
  if (opts.runParity) {
    return executeSliceParity({
      repoRoot,
      loaded,
      headSha,
      treeOid,
      requiredParityFiles,
      missingInHead,
      requiredArms,
      requireParity,
      sourceLines,
      filesOverride: opts.parityFilesOverride,
      allowRepoCommands: Boolean(opts.allowRepoCommands),
      maxOutputBytes,
      result,
    });
  }

  if (requireParity && sourceLines > 0) {
    if (requiredParityFiles.length === 0) {
      throw new PortError(
        'PORT_SLICE_MISSING_PARITY',
        'slice changes port/shared source files but has no matching CI-run parity file',
        { gateResult: result },
      );
    }
    if (result.missing_parity_files.length > 0) {
      throw new PortError(
        'PORT_SLICE_MISSING_PARITY',
        `missing required parity files: ${result.missing_parity_files.join(', ')}`,
        { gateResult: result },
      );
    }
    if (opts.receiptPath && !result.receipt_verified) {
      throw new PortError(
        'PORT_SLICE_MISSING_PARITY',
        `receipt did not cover all required parity files/arms (missing arms: ${result.missing_arms.join(', ') || 'none'})`,
        { gateResult: result },
      );
    }
  }

  return result;
}
