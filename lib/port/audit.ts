import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../fs-atomic';
import { assertOwnedPath, ensurePrivateDirectory } from '../safe-report-root';
import {
  loadMutantsCatalog,
  loadResumeJournal,
  sha256Hex,
  type JournalEntry,
  type JournalHeader,
} from './audit-catalog';
import { getPortStateDir, parseParityTestSummary } from './check-slice';
import {
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  clipRedactedTail,
  redactCompleteOutput,
  registerCleanupHook,
  resolveMaxOutputBytes,
  runAdapterCommand,
} from './exec';
import {
  cleanupOwnedWorktrees,
  createPrivateWorktree,
  listTreeEntries,
  matchesAnyGlob,
  revParse,
  revParseTree,
  runGit,
} from './git';
import {
  PortError,
  type AuditResult,
  type LoadedPortConfig,
  type MutantSpec,
  type MutantVerdict,
} from './types';

function buildCacheEnvVars(runDir: string, loaded: LoadedPortConfig): Record<string, string> {
  const mapping = {
    ...(loaded.config.commands?.build_cache_env ?? {}),
    ...(loaded.config.audit?.build_cache_env ?? {}),
  };
  const out: Record<string, string> = {};
  if (Object.keys(mapping).length === 0) return out;
  const cacheBase = ensurePrivateDirectory(runDir, 'build-cache');
  for (const [envVar, subdir] of Object.entries(mapping)) {
    const cleanSub = subdir.replace(/[^a-zA-Z0-9._-]/g, '_') || 'cache';
    out[envVar] = ensurePrivateDirectory(cacheBase, cleanSub);
  }
  return out;
}

function countNonOverlapping(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

const TEST_FILE_TOKEN_RE =
  /([a-zA-Z0-9_./-]+\.(?:test|spec)\.[a-z0-9]+|[a-zA-Z0-9_./-]+_test\.[a-z0-9]+|(?:[a-zA-Z0-9_./-]+\/)?test_[a-zA-Z0-9_.-]+\.[a-z0-9]+)/;

function normCaughtPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function extractCaughtBy(redactedText: string): string | undefined {
  const lines = redactedText.split(/\r?\n/);

  // Pass 1: explicit failing file named directly on a failure line (Jest/Vitest/pytest/Bun/Go).
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const failLine =
      /^(?:FAIL|FAILED)\s+(?:[✗×✕✘❯]\s+)?([^\s()[\]:]+\.(?:test|spec)\.[a-z0-9]+|[^\s()[\]:]+_test\.[a-z0-9]+|(?:[^\s()[\]:]+\/)?test_[^\s()[\]:]+\.[a-z0-9]+|[^\s()[\]:]+\.(?:py|rs|go|ts|tsx|js|jsx))(?:::|\s|$)/.exec(
        line,
      );
    if (failLine) return normCaughtPath(failLine[1]!);
    const symFail =
      /^[✗×✕✘❯]\s+([^\s()[\]:]+\.(?:test|spec)\.[a-z0-9]+|[^\s()[\]:]+_test\.[a-z0-9]+)(?:::|\s|$)/.exec(line);
    if (symFail) return normCaughtPath(symFail[1]!);
    const pyShort = /^([^\s:]+\.py)\s+[.sxf]*[FE][.sxfEF]*(?:\s+\[\s*\d+%\])?$/.exec(line);
    if (pyShort) return normCaughtPath(pyShort[1]!);
    const pyTrace = /^([^\s:]+\.py):\d+:\s*(?:AssertionError|E\s|[A-Za-z]+Error\b)/.exec(line);
    if (pyTrace) return normCaughtPath(pyTrace[1]!);
    if (/^\(fail\)\b/.test(line)) {
      const inline = TEST_FILE_TOKEN_RE.exec(line);
      if (inline) return normCaughtPath(inline[1]!);
    }
  }

  // Pass 2: stateful header tracking (Bun file headers + (fail), cargo Running + test result: FAILED).
  const cargoHeaders: string[] = [];
  let cargoResultIdx = 0;
  let currentHeader: string | undefined;
  let cargoFallbackHeader: string | undefined;
  let errorUnderHeader: string | undefined;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const bunHdr = /^([^\s:]+\.(?:test|spec)\.[a-z0-9]+):$/.exec(line);
    if (bunHdr) {
      currentHeader = normCaughtPath(bunHdr[1]!);
      continue;
    }
    const cargoHdr = /^Running\s+(?:unittests\s+)?([^\s()]+\.rs)\b/.exec(line);
    if (cargoHdr) {
      const h = normCaughtPath(cargoHdr[1]!);
      currentHeader = h;
      cargoHeaders.push(h);
      continue;
    }
    if (/^PASS\s+/.test(line)) {
      currentHeader = undefined;
      continue;
    }
    const cargoRes = /^test result:\s+(ok|FAILED)\b/i.exec(line);
    if (cargoRes) {
      if (cargoRes[1]!.toUpperCase() === 'FAILED') {
        return cargoHeaders[cargoResultIdx] ?? currentHeader;
      }
      cargoResultIdx++;
      continue;
    }
    if (currentHeader) {
      if (/^(?:\(fail\)\b|[✗×✕✘]\s+)/.test(line)) return currentHeader;
      if (/^test\s+\S+\s+\.\.\.\s+FAILED\b/.test(line) && !cargoFallbackHeader) {
        cargoFallbackHeader = currentHeader;
      }
      if (!errorUnderHeader && /^(?:error:|AssertionError\b|SyntaxError\b|TypeError\b|ReferenceError\b)/.test(line)) {
        errorUnderHeader = currentHeader;
      }
    }
  }
  if (cargoFallbackHeader) return cargoFallbackHeader;
  if (errorUnderHeader) return errorUnderHeader;

  // Pass 3: error/stack lines naming a test file (excluding PASS/(pass) lines).
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^(?:PASS\s+|\(pass\)\b)/.test(line)) continue;
    if (/(?:at\s+.*?\(|error:|AssertionError|FAILED|\(fail\)|panicked at)/i.test(line)) {
      const m = TEST_FILE_TOKEN_RE.exec(line);
      if (m) return normCaughtPath(m[1]!);
    }
  }

  // Pass 4: fallback only when output has no pass lines from a structured test runner.
  const hasPassLines = lines.some((l) => /^(?:PASS\s+|\(pass\)\b)/.test(l.trim()));
  if (!hasPassLines) {
    const m = TEST_FILE_TOKEN_RE.exec(redactedText);
    if (m) return normCaughtPath(m[1]!);
  }
  return undefined;
}

function bumpMtimeForward(filePath: string, minMs: number): void {
  const sec = Math.ceil(Math.max(Date.now(), minMs) / 1000) + 2;
  fs.utimesSync(filePath, sec, sec);
}

async function runBaselinePreflight(opts: {
  worktreeDir: string;
  loaded: LoadedPortConfig;
  parityFiles: string[];
  arms: string[];
  cacheEnv: Record<string, string>;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<void> {
  const { worktreeDir, loaded, parityFiles, arms, cacheEnv, allowRepoCommands, maxOutputBytes } = opts;
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  const envPass = loaded.config.commands?.env_passthrough;
  const armEnvVar = loaded.config.audit?.arm_env_var;
  const parityCmd = loaded.config.commands!.parity_test_cmd!;

  if (loaded.config.commands?.setup_cmd) {
    const sRes = await runAdapterCommand({
      name: 'commands.setup_cmd',
      spec: loaded.config.commands.setup_cmd,
      cwd: worktreeDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: { worktree: worktreeDir },
      envPassthrough: envPass,
      extraEnv: cacheEnv,
      timeoutMs: loaded.config.commands.timeout_ms,
      maxOutputBytes,
    });
    if (sRes.exitCode !== 0 || sRes.timedOut || sRes.outputCapExceeded) {
      throw new PortError(
        'PORT_AUDIT_BASELINE_FAILED',
        `baseline setup_cmd failed: ${clipRedactedTail(sRes.stderrRedacted || sRes.stdoutRedacted, 800)}`,
      );
    }
  }

  if (loaded.config.commands?.build_cmd) {
    const bRes = await runAdapterCommand({
      name: 'commands.build_cmd',
      spec: loaded.config.commands.build_cmd,
      cwd: worktreeDir,
      allowRepoCommands,
      configProvenance: provenance,
      vars: { worktree: worktreeDir },
      envPassthrough: envPass,
      extraEnv: cacheEnv,
      timeoutMs: loaded.config.commands.timeout_ms,
      maxOutputBytes,
    });
    if (bRes.exitCode !== 0 || bRes.timedOut || bRes.outputCapExceeded) {
      throw new PortError(
        'PORT_AUDIT_BASELINE_FAILED',
        `baseline build_cmd failed: ${clipRedactedTail(bRes.stderrRedacted || bRes.stdoutRedacted, 800)}`,
      );
    }
  }

  const batches = getAuditParityBatches(parityCmd, parityFiles);
  for (const arm of arms) {
    for (const batch of batches) {
      const pRes = await runAdapterCommand({
        name: `commands.parity_test_cmd[baseline:${arm}]`,
        spec: parityCmd,
        cwd: worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: worktreeDir, arm, files: batch, file: batch[0] ?? '' },
        envPassthrough: envPass,
        extraEnv: {
          ...cacheEnv,
          GSTACK_PORT_ARM: arm,
          ...(armEnvVar ? { [armEnvVar]: arm } : {}),
        },
        timeoutOverrideMs: loaded.config.audit?.timeout_ms,
        timeoutMs: loaded.config.commands!.timeout_ms,
        maxOutputBytes,
      });
      if (pRes.outputCapExceeded) {
        throw new PortError('PORT_ADAPTER_OUTPUT_CAP', `baseline parity_test_cmd[${arm}] exceeded commands.max_output_bytes (${maxOutputBytes})`);
      }
      const summary = parseParityTestSummary(pRes.stdoutRaw, pRes.exitCode, batch, pRes.stderrRaw);
      if (pRes.timedOut || pRes.exitCode !== 0 || summary.executedCases === 0 || summary.failedCases > 0 || summary.skippedCases > 0) {
        const failFile = extractCaughtBy(pRes.stderrRedacted + '\n' + pRes.stdoutRedacted) ?? batch[0] ?? 'unknown';
        throw new PortError(
          'PORT_AUDIT_BASELINE_FAILED',
          `baseline parity failed on arm=${arm} file=${failFile}: ${clipRedactedTail(pRes.stderrRedacted || pRes.stdoutRedacted, 800)}`,
        );
      }
    }
  }
}

function getAuditParityBatches(
  parityCmd: NonNullable<NonNullable<LoadedPortConfig['config']['commands']>['parity_test_cmd']>,
  parityFiles: readonly string[],
): string[][] {
  const usesPerFile =
    parityCmd.argv.some((a) => a.includes('{file}')) &&
    !parityCmd.argv.some((a) => a.includes('{files}'));
  return usesPerFile && parityFiles.length > 1 ? parityFiles.map((f) => [f]) : [[...parityFiles]];
}

const FAULT_SIGNALS = new Set(['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGTRAP', 'SIGSYS']);
const FAULT_EXIT_CODES = new Set([132, 133, 134, 135, 136, 139, 159]);
const INFRA_SIGNALS = new Set(['SIGKILL', 'SIGTERM', 'SIGINT', 'SIGHUP']);
const INFRA_EXIT_CODES = new Set([129, 130, 137, 143]);

function classifySignalExit(exitCode: number | null, signalCode: string | null): 'fault' | 'infra' | null {
  if (signalCode && FAULT_SIGNALS.has(signalCode)) return 'fault';
  if (exitCode !== null && FAULT_EXIT_CODES.has(exitCode)) return 'fault';
  if (signalCode && INFRA_SIGNALS.has(signalCode)) return 'infra';
  if (exitCode !== null && INFRA_EXIT_CODES.has(exitCode)) return 'infra';
  if (exitCode === null || signalCode !== null) return 'infra';
  return null;
}

function isCompileFailureOutput(output: string): boolean {
  return /(?:^|\s)(?:error\[E\d+\]|error\s+TS\d+:|SyntaxError:|IndentationError:|could not compile|compilation failed|failed to compile|build failed|\[build failed\])/im.test(
    output,
  );
}

function applyMutantToFile(
  mutant: MutantSpec,
  worktreeDir: string,
  targetPath: string,
  origBytes: Buffer,
  origMtimeMs: number,
): { ok: true; mutatedMtimeMs: number } | { ok: false; detail: string } {
  if (typeof mutant.find === 'string') {
    const origText = origBytes.toString('utf8');
    const matches = countNonOverlapping(origText, mutant.find);
    if (matches !== 1) {
      return { ok: false, detail: `find pattern matched ${matches} times (expected exactly 1)` };
    }
    fs.writeFileSync(targetPath, origText.replace(mutant.find, () => mutant.replace ?? ''));
    bumpMtimeForward(targetPath, origMtimeMs + 2000);
    return { ok: true, mutatedMtimeMs: fs.statSync(targetPath).mtimeMs };
  }
  if (typeof mutant.patch === 'string') {
    const stat = runGit(worktreeDir, ['apply', '--numstat', '-'], { input: mutant.patch, timeout: 15_000 });
    if (!stat.ok) return { ok: false, detail: `patch numstat failed: ${stat.stderr.trim().slice(0, 300)}` };
    const touched = stat.stdout
      .split(/\r?\n/)
      .map((l) => l.split('\t')[2]?.trim())
      .filter((p): p is string => Boolean(p));
    const expectedPath = mutant.file.replace(/\\/g, '/');
    const bad = touched.filter((p) => p !== expectedPath);
    if (touched.length === 0 || bad.length > 0) {
      return { ok: false, detail: `patch must touch only "${expectedPath}" (got: ${touched.join(', ') || 'none'})` };
    }
    const chk = runGit(worktreeDir, ['apply', '--check', '-'], { input: mutant.patch, timeout: 15_000 });
    if (!chk.ok) return { ok: false, detail: `patch failed to apply cleanly: ${chk.stderr.trim().slice(0, 300)}` };
    const app = runGit(worktreeDir, ['apply', '-'], { input: mutant.patch, timeout: 15_000 });
    if (!app.ok) return { ok: false, detail: `patch apply failed: ${app.stderr.trim().slice(0, 300)}` };
    bumpMtimeForward(targetPath, origMtimeMs + 2000);
    return { ok: true, mutatedMtimeMs: fs.statSync(targetPath).mtimeMs };
  }
  return { ok: false, detail: 'mutant declares neither find nor patch' };
}

function classifyMutantParityResult(
  mutant: MutantSpec,
  pRes: Awaited<ReturnType<typeof runAdapterCommand>>,
  loaded: LoadedPortConfig,
  parityFiles: readonly string[],
  startedAt: number,
  maxOutputBytes: number,
): MutantVerdict {
  if (pRes.outputCapExceeded) {
    throw new PortError('PORT_ADAPTER_OUTPUT_CAP', `parity_test_cmd[${mutant.id}] exceeded commands.max_output_bytes (${maxOutputBytes})`);
  }
  if (pRes.timedOut) {
    return { id: mutant.id, file: mutant.file, status: 'timeout', duration_ms: Date.now() - startedAt, detail: 'parity suite timed out' };
  }
  const sigKind = classifySignalExit(pRes.exitCode, pRes.signalCode);
  if (sigKind === 'infra') {
    return {
      id: mutant.id,
      file: mutant.file,
      status: 'unbuildable',
      duration_ms: Date.now() - startedAt,
      exit_code: pRes.exitCode,
      detail: `parity command terminated by signal ${pRes.signalCode ?? `exit ${pRes.exitCode}`}`,
    };
  }
  if (sigKind === 'fault') {
    const sigLabel = pRes.signalCode ?? `exit-${pRes.exitCode}`;
    return {
      id: mutant.id,
      file: mutant.file,
      status: 'caught',
      duration_ms: Date.now() - startedAt,
      exit_code: pRes.exitCode,
      caught_by: `signal:${sigLabel}`,
      detail: `parity process crashed with signal ${sigLabel}`,
    };
  }
  if (pRes.exitCode !== 0) {
    const combined = `${pRes.stderrRedacted}\n${pRes.stdoutRedacted}`;
    const summary = parseParityTestSummary(pRes.stdoutRaw, pRes.exitCode, parityFiles, pRes.stderrRaw);
    const ranAnyTest = summary.executedCases > 0 || /\bRan\s+[1-9]\d*\s+tests?\b/i.test(combined);
    const runnerInfraError = /\b(?:ENOENT|EACCES|command not found|unknown option|unrecognized option|invalid option|Cannot find module|ModuleNotFoundError|No such file or directory)\b/i.test(combined);
    if (
      !summary.structured &&
      !ranAnyTest &&
      ((!loaded.config.commands?.build_cmd && isCompileFailureOutput(combined)) || runnerInfraError)
    ) {
      return {
        id: mutant.id,
        file: mutant.file,
        status: 'unbuildable',
        duration_ms: Date.now() - startedAt,
        exit_code: pRes.exitCode,
        detail: clipRedactedTail(pRes.stderrRedacted || pRes.stdoutRedacted, 400),
      };
    }
    return {
      id: mutant.id,
      file: mutant.file,
      status: 'caught',
      duration_ms: Date.now() - startedAt,
      exit_code: pRes.exitCode,
      caught_by: extractCaughtBy(combined),
      detail: clipRedactedTail(pRes.stderrRedacted || pRes.stdoutRedacted, 400),
    };
  }
  return { id: mutant.id, file: mutant.file, status: 'survived', duration_ms: Date.now() - startedAt, exit_code: 0 };
}

async function evaluateSingleMutant(opts: {
  mutant: MutantSpec;
  worktreeDir: string;
  loaded: LoadedPortConfig;
  parityFiles: string[];
  defaultArm: string;
  cacheEnv: Record<string, string>;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<MutantVerdict> {
  const { mutant, worktreeDir, loaded, parityFiles, defaultArm, cacheEnv, allowRepoCommands, maxOutputBytes } = opts;
  const startedAt = Date.now();
  if (mutant.equivalent) {
    return { id: mutant.id, file: mutant.file, status: 'declared_equivalent', duration_ms: 0, detail: mutant.equivalent_reason };
  }
  let targetPath: string;
  try {
    targetPath = assertOwnedPath(worktreeDir, mutant.file);
  } catch (err) {
    return { id: mutant.id, file: mutant.file, status: 'stale', duration_ms: Date.now() - startedAt, detail: `unsafe target path: ${(err as Error).message}` };
  }
  if (!fs.existsSync(targetPath)) {
    return { id: mutant.id, file: mutant.file, status: 'stale', duration_ms: Date.now() - startedAt, detail: `target file missing: ${mutant.file}` };
  }

  const origBytes = fs.readFileSync(targetPath);
  const origStat = fs.statSync(targetPath);
  let mutatedMtimeMs = origStat.mtimeMs;
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  const envPass = loaded.config.commands?.env_passthrough;
  const armEnvVar = loaded.config.audit?.arm_env_var;
  const arm = mutant.arm ?? defaultArm;
  const timeoutOverrideMs = mutant.timeout_ms ?? loaded.config.audit?.timeout_ms;
  const timeoutMs = loaded.config.commands?.timeout_ms;

  try {
    const applied = applyMutantToFile(mutant, worktreeDir, targetPath, origBytes, origStat.mtimeMs);
    if (!applied.ok) {
      return { id: mutant.id, file: mutant.file, status: 'stale', duration_ms: Date.now() - startedAt, detail: applied.detail };
    }
    mutatedMtimeMs = applied.mutatedMtimeMs;

    if (loaded.config.commands?.build_cmd) {
      const bRes = await runAdapterCommand({
        name: `commands.build_cmd[${mutant.id}]`,
        spec: loaded.config.commands.build_cmd,
        cwd: worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: worktreeDir, mutant_id: mutant.id },
        envPassthrough: envPass,
        extraEnv: cacheEnv,
        timeoutOverrideMs,
        timeoutMs,
        maxOutputBytes,
      });
      if (bRes.outputCapExceeded) {
        throw new PortError('PORT_ADAPTER_OUTPUT_CAP', `build_cmd[${mutant.id}] exceeded commands.max_output_bytes (${maxOutputBytes})`);
      }
      if (bRes.timedOut) {
        return { id: mutant.id, file: mutant.file, status: 'timeout', duration_ms: Date.now() - startedAt, detail: 'build timed out' };
      }
      if (bRes.exitCode !== 0) {
        return {
          id: mutant.id,
          file: mutant.file,
          status: 'unbuildable',
          duration_ms: Date.now() - startedAt,
          exit_code: bRes.exitCode,
          detail: clipRedactedTail(bRes.stderrRedacted || bRes.stdoutRedacted, 600),
        };
      }
    }

    const paritySpec = loaded.config.commands!.parity_test_cmd!;
    let finalVerdict: MutantVerdict = { id: mutant.id, file: mutant.file, status: 'survived', duration_ms: Date.now() - startedAt, exit_code: 0 };
    for (const batch of getAuditParityBatches(paritySpec, parityFiles)) {
      const pRes = await runAdapterCommand({
        name: `commands.parity_test_cmd[${mutant.id}]`,
        spec: paritySpec,
        cwd: worktreeDir,
        allowRepoCommands,
        configProvenance: provenance,
        vars: { worktree: worktreeDir, arm, files: batch, file: batch[0] ?? '', mutant_id: mutant.id },
        envPassthrough: envPass,
        extraEnv: {
          ...cacheEnv,
          GSTACK_PORT_ARM: arm,
          GSTACK_PORT_MUTANT_ID: mutant.id,
          ...(armEnvVar ? { [armEnvVar]: arm } : {}),
        },
        timeoutOverrideMs,
        timeoutMs,
        maxOutputBytes,
      });
      finalVerdict = classifyMutantParityResult(mutant, pRes, loaded, batch, startedAt, maxOutputBytes);
      if (finalVerdict.status !== 'survived') break;
    }
    return finalVerdict;
  } finally {
    if (typeof mutant.patch === 'string') {
      runGit(worktreeDir, ['checkout', '--', '.'], { timeout: 15_000 });
      runGit(worktreeDir, ['clean', '-fdq'], { timeout: 15_000 });
    }
    fs.writeFileSync(targetPath, origBytes);
    bumpMtimeForward(targetPath, mutatedMtimeMs + 2000);
  }
}

function summarizeVerdicts(
  selected: readonly MutantSpec[],
  completed: ReadonlyMap<string, MutantVerdict>,
  meta: { runId: string; headSha: string; treeOid: string; catalogSha: string; order: 'forward' | 'reverse'; resumedFrom?: string; journalPath: string },
): AuditResult {
  const verdicts = selected.map((m) => completed.get(m.id)).filter((v): v is MutantVerdict => Boolean(v));
  let caught = 0;
  let survived = 0;
  let unbuildable = 0;
  let timeout = 0;
  let stale = 0;
  let declaredEquivalent = 0;
  for (const v of verdicts) {
    if (v.status === 'caught') caught++;
    else if (v.status === 'survived') survived++;
    else if (v.status === 'unbuildable') unbuildable++;
    else if (v.status === 'timeout') timeout++;
    else if (v.status === 'stale') stale++;
    else if (v.status === 'declared_equivalent') declaredEquivalent++;
  }
  const total = selected.length;
  const sum = caught + survived + unbuildable + timeout + stale + declaredEquivalent;
  return {
    run_id: meta.runId,
    mode: 'run',
    head_sha: meta.headSha,
    tree_oid: meta.treeOid,
    catalog_sha: meta.catalogSha,
    order: meta.order,
    resumed_from: meta.resumedFrom,
    journal_path: meta.journalPath,
    total,
    reachable: caught + survived,
    caught,
    survived,
    unbuildable,
    timeout,
    stale,
    declared_equivalent: declaredEquivalent,
    reconciled: verdicts.length === total && sum === total,
    verdicts,
  };
}

function initOrResumeAuditJournal(opts: {
  stateDir: string;
  resume?: string | true;
  treeOid: string;
  headSha: string;
  configSha: string;
  catalogSha: string;
  expectedIds: string[];
}): { runId: string; journalPath: string; resumedFrom?: string; completed: Map<string, MutantVerdict> } {
  const completed = new Map<string, MutantVerdict>();
  if (opts.resume) {
    const resumed = loadResumeJournal(opts.stateDir, opts.resume, {
      treeOid: opts.treeOid,
      configSha: opts.configSha,
      catalogSha: opts.catalogSha,
      expectedIds: opts.expectedIds,
    });
    for (const [k, v] of resumed.completed.entries()) completed.set(k, v);
    return { runId: resumed.runId, journalPath: resumed.journalPath, resumedFrom: resumed.runId, completed };
  }
  const runId = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const journalPath = path.join(opts.stateDir, `audit-${runId}.jsonl`);
  const header: JournalHeader = {
    type: 'header',
    schema_version: 1,
    run_id: runId,
    tree_oid: opts.treeOid,
    head_oid: opts.headSha,
    config_sha: opts.configSha,
    catalog_sha: opts.catalogSha,
    expected_ids: opts.expectedIds,
    created_at: new Date().toISOString(),
  };
  atomicWriteSync(journalPath, JSON.stringify(header) + '\n', { mode: 0o600 });
  return { runId, journalPath, completed };
}

function collectAuditParityFiles(repoRoot: string, headSha: string, loaded: LoadedPortConfig): string[] {
  const headTree = listTreeEntries(repoRoot, headSha);
  const ciGlobs = loaded.config.ci_parity?.globs ?? [];
  const parityFilesSet = new Set<string>();
  for (const m of loaded.memberMap) {
    for (const pf of m.parity_files ?? []) {
      if (headTree.has(pf)) parityFilesSet.add(pf);
    }
  }
  for (const p of headTree.keys()) {
    if (matchesAnyGlob(p, ciGlobs)) parityFilesSet.add(p);
  }
  return [...parityFilesSet].sort();
}

function buildNonRunAuditResult(
  mode: 'list' | 'cleanup',
  headSha: string,
  treeOid: string,
  catalogSha: string,
  order: 'forward' | 'reverse',
  extra: Partial<AuditResult>,
): AuditResult {
  return {
    run_id: mode,
    mode,
    head_sha: headSha,
    tree_oid: treeOid,
    catalog_sha: catalogSha,
    order,
    total: 0,
    reachable: 0,
    caught: 0,
    survived: 0,
    unbuildable: 0,
    timeout: 0,
    stale: 0,
    declared_equivalent: 0,
    reconciled: true,
    verdicts: [],
    ...extra,
  };
}

export interface RunAuditOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headRef?: string;
  mutantsFileOverride?: string;
  mutantIds?: string[];
  listOnly?: boolean;
  cleanupOnly?: boolean;
  order?: 'forward' | 'reverse';
  resume?: string | true;
  allowRepoCommands?: boolean;
  maxOutputBytesOverride?: number;
}

function selectMutantsById(mutants: MutantSpec[], ids?: string[]): MutantSpec[] {
  if (!ids || ids.length === 0) return mutants;
  const byId = new Map(mutants.map((m) => [m.id, m]));
  return ids.map((id) => {
    const found = byId.get(id);
    if (!found) throw new PortError('PORT_USAGE', `unknown --mutant id "${id}" not found in catalog`);
    return found;
  });
}

export async function runAudit(opts: RunAuditOpts): Promise<AuditResult> {
  const { repoRoot, loaded } = opts;
  const stateDir = getPortStateDir(repoRoot);
  const wtParent = path.join(stateDir, 'audit-wt');

  if (opts.cleanupOnly) {
    return buildNonRunAuditResult('cleanup', loaded.trunkSha ?? loaded.baseSha, '', '', 'forward', {
      cleanup: cleanupOwnedWorktrees(repoRoot, wtParent),
    });
  }

  const headRef = opts.headRef ?? 'HEAD';
  const headSha = revParse(repoRoot, headRef);
  const treeOid = revParseTree(repoRoot, headSha);
  const order: 'forward' | 'reverse' = opts.order ?? 'forward';
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);

  const usesMutantsCmd = !opts.mutantsFileOverride && !loaded.config.audit?.mutants_file && Boolean(loaded.config.commands?.mutants_cmd);
  const wtAttemptId = `attempt-${crypto.randomBytes(6).toString('hex')}`;
  const preWt = usesMutantsCmd && Boolean(opts.allowRepoCommands)
    ? createPrivateWorktree(repoRoot, wtParent, headSha, 'audit', wtAttemptId)
    : null;
  const unhookPre = preWt ? registerCleanupHook(preWt.cleanup) : null;
  const dropPreWt = () => { if (unhookPre) unhookPre(); preWt?.cleanup(); };

  let selected: MutantSpec[];
  let selectedCatalogSha: string;
  let journalInit: ReturnType<typeof initOrResumeAuditJournal>;
  try {
    const catalog = await loadMutantsCatalog({
      repoRoot, worktreeDir: preWt?.worktreeDir, loaded,
      mutantsFileOverride: opts.mutantsFileOverride, allowRepoCommands: Boolean(opts.allowRepoCommands), maxOutputBytes,
    });
    selected = selectMutantsById(catalog.mutants, opts.mutantIds);
    if (opts.listOnly) {
      dropPreWt();
      return buildNonRunAuditResult('list', headSha, treeOid, catalog.catalogSha, order, {
        total: selected.length,
        reachable: selected.filter((m) => !m.equivalent).length,
        declared_equivalent: selected.filter((m) => m.equivalent).length,
        listed: selected.map((m) => ({ id: m.id, file: m.file, equivalent: Boolean(m.equivalent), description: m.description })),
      });
    }
    assertSafeCandidateCiEvent();
    const parityCmd = loaded.config.commands?.parity_test_cmd;
    if (!parityCmd) throw new PortError('PORT_CONFIG_INVALID', 'audit requires commands.parity_test_cmd');
    assertRepoCommandsAllowed(
      'commands.parity_test_cmd',
      loaded.config.commands?.setup_cmd ?? loaded.config.commands?.build_cmd ?? parityCmd,
      Boolean(opts.allowRepoCommands),
      loaded.trust === 'base' ? 'base' : 'candidate',
    );
    selectedCatalogSha = sha256Hex(JSON.stringify(selected));
    journalInit = initOrResumeAuditJournal({
      stateDir, resume: opts.resume, treeOid, headSha, configSha: loaded.configSha,
      catalogSha: selectedCatalogSha, expectedIds: selected.map((m) => m.id),
    });
  } catch (err) {
    dropPreWt();
    throw err;
  }
  const { runId, journalPath, resumedFrom, completed } = journalInit;
  const parityFiles = collectAuditParityFiles(repoRoot, headSha, loaded);
  const arms = loaded.config.arms ? [...loaded.config.arms.port_arms] : ['default'];
  const preflightArms = [...new Set([...arms, ...selected.map((m) => m.arm).filter((a): a is string => Boolean(a))])];
  const wt = preWt ?? createPrivateWorktree(repoRoot, wtParent, headSha, 'audit', wtAttemptId);
  const unhook = unhookPre ?? registerCleanupHook(wt.cleanup);
  const cacheEnv = buildCacheEnvVars(wt.runDir, loaded);

  try {
    await runBaselinePreflight({
      worktreeDir: wt.worktreeDir,
      loaded,
      parityFiles,
      arms: preflightArms,
      cacheEnv,
      allowRepoCommands: true,
      maxOutputBytes,
    });

    const ordered = order === 'reverse' ? [...selected].reverse() : [...selected];
    for (let i = 0; i < ordered.length; i++) {
      const mutant = ordered[i]!;
      if (completed.has(mutant.id)) continue;
      process.stderr.write(`[audit ${i + 1}/${ordered.length}] ${redactCompleteOutput(mutant.id, false)} (${redactCompleteOutput(mutant.file, false)})...\n`);
      const verdict = await evaluateSingleMutant({
        mutant,
        worktreeDir: wt.worktreeDir,
        loaded,
        parityFiles,
        defaultArm: arms[0]!,
        cacheEnv,
        allowRepoCommands: true,
        maxOutputBytes,
      });
      completed.set(mutant.id, verdict);
      const entry: JournalEntry = { type: 'result', verdict };
      fs.appendFileSync(journalPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    }
  } finally {
    unhook();
    wt.cleanup();
  }

  const result = summarizeVerdicts(selected, completed, {
    runId,
    headSha,
    treeOid,
    catalogSha: selectedCatalogSha,
    order,
    resumedFrom,
    journalPath,
  });

  if (!result.reconciled || result.stale > 0 || result.unbuildable > 0 || result.timeout > 0 || result.reachable === 0) {
    throw new PortError(
      'PORT_AUDIT_INCOMPLETE',
      `reconciled=${result.reconciled} reachable=${result.reachable} stale=${result.stale} unbuildable=${result.unbuildable} timeout=${result.timeout}`,
      { gateResult: result },
    );
  }
  if (result.survived > 0) {
    throw new PortError(
      'PORT_AUDIT_SURVIVORS',
      `${result.survived}/${result.reachable} reachable mutant(s) survived: ${result.verdicts.filter((v) => v.status === 'survived').map((v) => v.id).join(', ')}`,
      { gateResult: result },
    );
  }
  return result;
}
