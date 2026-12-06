/**
 * gstack-formal-verify orchestration: bounded verifier execution, SHA-256-bound
 * JSON receipts, and must-fail-on-mutant vacuity checking.
 * Zero external dependencies (Node/Bun builtins + repo lib/ helpers only).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveStateRoot } from './state-root';
import { classifyCustom, classifyOutcome, classifyZ3, type Z3AssumptionProbe } from './formal-verify-classify';
import { countZ3CheckSats, extractZ3AssumptionOnlySpec } from './formal-verify-vacuity';
import { detectTools, formatDetectText, type DetectOptions } from './formal-verify-detect';
import {
  FormalVerifyUsageError,
  computeReceiptDigest,
  defaultReceiptPath,
  parseBounds,
  parseCustomCommand,
  resolveConfinedInputPath,
  resolveConfinedOutputPath,
  resolveWorkspaceRoot,
  sha256File,
  validateTimeoutSec,
  verifyReceiptIntegrity,
  writePrivateJsonAtomic,
} from './formal-verify-paths';
import {
  DEFAULT_TIMEOUT_SEC,
  EXIT_CODES,
  TOOL_INSTALL_HINTS,
  type DetectableToolName,
  type ExecOutcome,
  type FormalToolName,
  type FormalVerifyReceipt,
  type RunOptions,
  type RunResult,
  type ToolDetectionEntry,
  type ToolSelection,
  type VacuityCheckOptions,
  type VacuityCheckReceipt,
  type VacuityCheckResult,
  type VacuityVerdict,
} from './formal-verify-types';

export * from './formal-verify-types';
export { detectTools, formatDetectText, type DetectOptions } from './formal-verify-detect';
export {
  FormalVerifyUsageError,
  verifyReceiptIntegrity,
  computeReceiptDigest,
  resolveWorkspaceRoot,
  resolveConfinedInputPath,
  resolveConfinedOutputPath,
  parseCustomCommand,
  parseBounds,
} from './formal-verify-paths';
export {
  checkLeanStaticVacuity,
  checkZ3StaticVacuity,
  checkKaniStaticVacuity,
  countZ3CheckSats,
  extractZ3AssumptionOnlySpec,
} from './formal-verify-vacuity';
export { classifyCustom, classifyZ3 } from './formal-verify-classify';

export function inferToolFromSpec(specPath: string): DetectableToolName | null {
  const base = path.basename(specPath);
  if (base === 'Cargo.toml') return 'kani';
  const ext = path.extname(base).toLowerCase();
  if (ext === '.tla') return 'tlc';
  if (ext === '.lean') return 'lean';
  if (ext === '.smt2' || ext === '.smt') return 'z3';
  if (ext === '.rs') return 'kani';
  return null;
}

function resolveTool(tool: ToolSelection, specRelPath: string, hasCustomCmd: boolean): FormalToolName {
  if (tool !== 'auto') return tool;
  if (hasCustomCmd) return 'cmd';
  const inferred = inferToolFromSpec(specRelPath);
  if (!inferred) {
    throw new FormalVerifyUsageError(
      'UNKNOWN_SPEC_EXTENSION',
      `cannot infer verifier for '${specRelPath}'; pass --tool tlc|lean|z3|kani|cmd`,
    );
  }
  return inferred;
}

function findAncestorFile(startDir: string, stopRoot: string, filenames: string[]): string | null {
  let cur = path.resolve(startDir);
  const realStop = fs.realpathSync(stopRoot);
  for (let i = 0; i < 64; i += 1) {
    for (const name of filenames) {
      const candidate = path.join(cur, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return cur;
    }
    if (cur === realStop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    const rel = path.relative(realStop, parent);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break;
    cur = parent;
  }
  return null;
}

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;

function sanitizeChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  delete out.GSTACK_FORMAL_SIGNING_KEY;
  return out;
}

function killProcessTree(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // process already exited
    }
  }
}

function execBounded(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    const start = Date.now();
    const detached = process.platform !== 'win32';
    const child = spawn(exe, args, {
      cwd,
      env: sanitizeChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached,
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let overflow = false;
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      const elapsedMs = Date.now() - start;
      const errMsg = overflow
        ? `${exe}: output exceeded ${MAX_CAPTURE_BYTES} bytes (SPAWN_OUTPUT_INCOMPLETE)`
        : spawnError;
      resolve({
        exitCode: overflow || timedOut ? null : exitCode,
        signal,
        timedOut,
        spawnError: timedOut ? null : errMsg,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        elapsedMs,
      });
    };

    const forceClosePipes = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    };

    const stopTree = () => {
      if (hardKillTimer) return;
      killProcessTree(child.pid, 'SIGTERM');
      hardKillTimer = setTimeout(() => {
        killProcessTree(child.pid, 'SIGKILL');
        forceClosePipes();
        finish(null, 'SIGKILL');
      }, 150);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopTree();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes + chunk.length <= MAX_CAPTURE_BYTES) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      } else if (!overflow) {
        overflow = true;
        stopTree();
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes + chunk.length <= MAX_CAPTURE_BYTES) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      } else if (!overflow) {
        overflow = true;
        stopTree();
      }
    });

    child.on('error', (err: Error) => {
      spawnError = err.message;
      finish(null, null);
    });

    child.on('exit', (code, signal) => {
      if (settled || exitDrainTimer) return;
      exitDrainTimer = setTimeout(() => {
        forceClosePipes();
        finish(code, signal);
      }, 250);
    });

    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

interface BackendCommand {
  exe: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  toolPath: string | null;
  toolVersion: string | null;
  cleanupDirs: string[];
}

function buildCustomInvocation(
  rawCmd: string,
  extraArgs: string[],
  specAbsPath: string,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  timeoutSec: number,
  bounds?: string,
): BackendCommand {
  const tokens = parseCustomCommand(rawCmd, extraArgs);
  const exe = tokens[0]!;
  const rest = tokens.slice(1);
  let substituted = false;
  const args = rest.map((tok) => {
    if (tok === '{spec}') {
      substituted = true;
      return specAbsPath;
    }
    return tok;
  });
  if (!substituted) args.push(specAbsPath);
  const childEnv: NodeJS.ProcessEnv = {
    ...sanitizeChildEnv(env),
    GSTACK_FORMAL_SPEC: specAbsPath,
    GSTACK_FORMAL_TIMEOUT_SEC: String(timeoutSec),
    ...(bounds ? { GSTACK_FORMAL_BOUNDS: bounds } : {}),
  };
  return {
    exe,
    args,
    cwd: workspaceRoot,
    env: childEnv,
    toolPath: exe,
    toolVersion: 'custom',
    cleanupDirs: [],
  };
}

function buildBackendInvocation(
  tool: DetectableToolName,
  detected: ToolDetectionEntry,
  specAbsPath: string,
  configAbsPath: string | null,
  workspaceRoot: string,
  timeoutSec: number,
  boundsMap: Record<string, string>,
  env: NodeJS.ProcessEnv,
): BackendCommand {
  const cleanupDirs: string[] = [];
  if (tool === 'tlc') {
    const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-tlc-'));
    if (process.platform !== 'win32') fs.chmodSync(metaDir, 0o700);
    cleanupDirs.push(metaDir);
    const tlcArgs: string[] = [];
    const jar = detected.auxiliary?.jar;
    if (jar) tlcArgs.push('-cp', jar, 'tlc2.TLC');
    tlcArgs.push('-metadir', metaDir, '-workers', boundsMap.workers || '1');
    if (boundsMap.depth) tlcArgs.push('-depth', boundsMap.depth);
    if (configAbsPath) tlcArgs.push('-config', configAbsPath);
    tlcArgs.push(specAbsPath);
    return {
      exe: detected.executable!,
      args: tlcArgs,
      cwd: path.dirname(specAbsPath),
      env,
      toolPath: jar ? `${detected.executable} (-cp ${jar})` : detected.executable,
      toolVersion: detected.version,
      cleanupDirs,
    };
  }
  if (tool === 'lean') {
    const lakeDir = findAncestorFile(path.dirname(specAbsPath), workspaceRoot, ['lakefile.lean', 'lakefile.toml']);
    const lakeBin = detected.auxiliary?.lake;
    if (lakeDir && lakeBin && !env.GSTACK_FORMAL_LEAN_BIN) {
      return {
        exe: lakeBin,
        args: ['env', 'lean', specAbsPath],
        cwd: lakeDir,
        env,
        toolPath: lakeBin,
        toolVersion: detected.version,
        cleanupDirs,
      };
    }
    return {
      exe: detected.executable!,
      args: [specAbsPath],
      cwd: path.dirname(specAbsPath),
      env,
      toolPath: detected.executable,
      toolVersion: detected.version,
      cleanupDirs,
    };
  }
  if (tool === 'z3') {
    return {
      exe: detected.executable!,
      args: [`-T:${timeoutSec}`, specAbsPath],
      cwd: workspaceRoot,
      env,
      toolPath: detected.executable,
      toolVersion: detected.version,
      cleanupDirs,
    };
  }
  const crateDir = findAncestorFile(path.dirname(specAbsPath), workspaceRoot, ['Cargo.toml']);
  const kaniArgs: string[] = [];
  if (boundsMap.unwind) kaniArgs.push('--default-unwind', boundsMap.unwind);
  if (boundsMap.harness) kaniArgs.push('--harness', boundsMap.harness);
  if (crateDir && path.basename(detected.executable!).startsWith('cargo-kani')) {
    if (path.basename(specAbsPath) !== 'Cargo.toml' && !boundsMap.harness) {
      throw new FormalVerifyUsageError(
        'KANI_CRATE_SPEC',
        'cargo-kani in crate mode verifies the whole crate rather than a standalone .rs file; pass --spec path/to/Cargo.toml or --bounds harness=<name>',
      );
    }
    return {
      exe: detected.executable!,
      args: kaniArgs,
      cwd: crateDir,
      env: sanitizeChildEnv(env),
      toolPath: detected.executable,
      toolVersion: detected.version,
      cleanupDirs,
    };
  }
  return {
    exe: detected.executable!,
    args: [...kaniArgs, specAbsPath],
    cwd: path.dirname(specAbsPath),
    env,
    toolPath: detected.executable,
    toolVersion: detected.version,
    cleanupDirs,
  };
}

async function runZ3AssumptionProbe(
  specSrc: string,
  inv: BackendCommand,
  timeoutSec: number,
  customCmd?: string,
  customArgs?: string[],
): Promise<Z3AssumptionProbe> {
  const probeSpec = extractZ3AssumptionOnlySpec(specSrc);
  if (!probeSpec) return { ran: false, status: 'inconclusive' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-z3-probe-'));
  if (process.platform !== 'win32') fs.chmodSync(tmpDir, 0o700);
  try {
    const probeFile = path.join(tmpDir, 'assumptions.smt2');
    fs.writeFileSync(probeFile, probeSpec, { encoding: 'utf8', mode: 0o600 });
    const probeTimeoutMs = Math.min(timeoutSec, 15) * 1000;
    const probeCmd = customCmd
      ? buildCustomInvocation(customCmd, customArgs ?? [], probeFile, inv.cwd, inv.env, Math.min(timeoutSec, 15))
      : { ...inv, args: [`-T:${Math.min(timeoutSec, 15)}`, probeFile] };
    const r = await execBounded(probeCmd.exe, probeCmd.args, probeCmd.cwd, probeCmd.env, probeTimeoutMs);
    if (r.timedOut || r.spawnError) return { ran: true, status: 'inconclusive' };
    const tokens = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === 'sat' || l === 'unsat' || l === 'unknown');
    if (tokens.includes('unsat')) return { ran: true, status: 'contradictory' };
    if (tokens.length > 0 && tokens.every((t) => t === 'sat')) return { ran: true, status: 'consistent' };
    return { ran: true, status: 'inconclusive' };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function exitCodeForRunVerdict(verdict: FormalVerifyReceipt['verdict']): number {
  if (verdict === 'PROVED') return EXIT_CODES.OK;
  if (verdict === 'COUNTEREXAMPLE') return EXIT_CODES.FAILED;
  if (verdict === 'UNAVAILABLE') return EXIT_CODES.UNAVAILABLE;
  return EXIT_CODES.ERROR;
}

function signReceipt<T extends Record<string, unknown>>(body: T, env: NodeJS.ProcessEnv): T & { receipt_sha256: string; hmac_sha256?: string } {
  const signingKey = env.GSTACK_FORMAL_SIGNING_KEY || undefined;
  const digest = computeReceiptDigest(body, signingKey);
  return { ...body, ...digest };
}

function persistReceiptIfRequested(
  receipt: unknown,
  workspaceRoot: string,
  kind: 'run' | 'vacuity-check',
  tool: FormalToolName,
  outFlag: string | undefined,
  noReceipt: boolean | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  forbiddenPaths: readonly string[] = [],
): string | null {
  if (noReceipt) return null;
  const stateRoot = resolveStateRoot(env, platform);
  const target = outFlag
    ? resolveConfinedOutputPath(outFlag, workspaceRoot, stateRoot, forbiddenPaths)
    : defaultReceiptPath(workspaceRoot, kind, tool, env, platform);
  writePrivateJsonAtomic(target, receipt);
  return target;
}

export async function runVerification(options: RunOptions): Promise<RunResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutSec = validateTimeoutSec(options.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const boundsMap = parseBounds(options.bounds);
  const workspaceRoot = resolveWorkspaceRoot(options.root);
  const spec = resolveConfinedInputPath(options.spec, workspaceRoot, { label: '--spec' });
  const specSha = sha256File(spec.absPath);
  const specSrc = fs.readFileSync(spec.absPath, 'utf8');

  const tool = resolveTool(options.tool, spec.relPath, Boolean(options.cmd));
  let configConfined = options.config
    ? resolveConfinedInputPath(options.config, workspaceRoot, { label: '--config' })
    : null;
  if (!configConfined && tool === 'tlc') {
    const siblingCfg = spec.absPath.replace(/\.tla$/i, '.cfg');
    if (siblingCfg !== spec.absPath && fs.existsSync(siblingCfg)) {
      configConfined = resolveConfinedInputPath(siblingCfg, workspaceRoot, { label: 'TLC config' });
    }
  }
  const configSha = configConfined ? sha256File(configConfined.absPath) : null;
  const forbiddenOutputs = [spec.absPath, ...(configConfined ? [configConfined.absPath] : [])];

  const stateRoot = resolveStateRoot(env, platform);
  if (options.out && !options.noReceipt) {
    resolveConfinedOutputPath(options.out, workspaceRoot, stateRoot, forbiddenOutputs);
  }

  let inv: BackendCommand;
  if (options.cmd) {
    inv = buildCustomInvocation(options.cmd, options.cmdArgs ?? [], spec.absPath, workspaceRoot, env, timeoutSec, options.bounds);
  } else {
    if (tool === 'cmd') {
      throw new FormalVerifyUsageError('MISSING_CMD', '--tool cmd requires --cmd <argv>');
    }
    const detected = detectTools({ env, platform }).tools[tool];
    if (!detected.available || !detected.executable) {
      const hint = TOOL_INSTALL_HINTS[tool].hint;
      const receipt = signReceipt(
        {
          schema_version: 1 as const,
          kind: 'run' as const,
          generated_at: new Date().toISOString(),
          tool,
          tool_version: null,
          tool_path: null,
          spec_path: spec.relPath,
          spec_sha256: specSha,
          config_path: configConfined?.relPath ?? null,
          config_sha256: configSha,
          bounds: options.bounds ?? null,
          timeout_sec: timeoutSec,
          elapsed_ms: 0,
          exit_code: null,
          verdict: 'UNAVAILABLE' as const,
          reason_code: 'TOOL_UNAVAILABLE',
          vacuity: { passed: false, violations: [] },
          stats: null,
          counterexample: { present: false, summary: null, truncated: false },
          output_excerpt: detected.error ?? `${tool} is not installed`,
          install_hint: hint,
        },
        env,
      );
      const receiptPath = persistReceiptIfRequested(receipt, workspaceRoot, 'run', tool, options.out, options.noReceipt, env, platform, forbiddenOutputs);
      return { receipt, receiptPath, exitCode: EXIT_CODES.UNAVAILABLE };
    }
    inv = buildBackendInvocation(tool, detected, spec.absPath, configConfined?.absPath ?? null, workspaceRoot, timeoutSec, boundsMap, env);
  }

  try {
    const exec = await execBounded(inv.exe, inv.args, inv.cwd, inv.env, timeoutSec * 1000);
    let z3Probe: Z3AssumptionProbe | undefined;
    if (tool === 'z3' && !exec.timedOut && exec.exitCode === 0 && !exec.spawnError) {
      const lines = exec.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === 'sat' || l === 'unsat' || l === 'unknown');
      const expectedChecks = countZ3CheckSats(specSrc);
      if (lines.length > 0 && lines.every((l) => l === 'unsat') && (expectedChecks === 0 || lines.length === expectedChecks)) {
        z3Probe = await runZ3AssumptionProbe(specSrc, inv, timeoutSec, options.cmd, options.cmdArgs);
      }
    }

    const allowedAxioms = new Set(options.allowAxioms ?? []);
    const classified = classifyOutcome(tool, exec, specSrc, { allowedAxioms, z3AssumptionProbe: z3Probe });
    const receipt: FormalVerifyReceipt = signReceipt(
      {
        schema_version: 1 as const,
        kind: 'run' as const,
        generated_at: new Date().toISOString(),
        tool,
        tool_version: classified.customToolVersion ?? inv.toolVersion,
        tool_path: inv.toolPath,
        spec_path: spec.relPath,
        spec_sha256: specSha,
        config_path: configConfined?.relPath ?? null,
        config_sha256: configSha,
        bounds: options.bounds ?? null,
        timeout_sec: timeoutSec,
        elapsed_ms: exec.elapsedMs,
        exit_code: exec.exitCode,
        verdict: classified.verdict,
        reason_code: classified.reasonCode,
        vacuity: classified.vacuity,
        stats: classified.stats,
        counterexample: classified.counterexample,
        output_excerpt: classified.outputExcerpt,
      },
      env,
    );
    const receiptPath = persistReceiptIfRequested(receipt, workspaceRoot, 'run', tool, options.out, options.noReceipt, env, platform, forbiddenOutputs);
    return { receipt, receiptPath, exitCode: exitCodeForRunVerdict(receipt.verdict) };
  } finally {
    for (const dir of inv.cleanupDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function runVacuityCheck(options: VacuityCheckOptions): Promise<VacuityCheckResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const workspaceRoot = resolveWorkspaceRoot(options.root);
  const specConfined = resolveConfinedInputPath(options.spec, workspaceRoot, { label: '--spec' });
  const mutantConfined = resolveConfinedInputPath(options.mutant, workspaceRoot, { label: '--mutant' });
  const configConfined = options.config
    ? resolveConfinedInputPath(options.config, workspaceRoot, { label: '--config' })
    : null;
  const forbiddenOutputs = [
    specConfined.absPath,
    mutantConfined.absPath,
    ...(configConfined ? [configConfined.absPath] : []),
  ];

  const stateRoot = resolveStateRoot(env, platform);
  if (options.out && !options.noReceipt) {
    resolveConfinedOutputPath(options.out, workspaceRoot, stateRoot, forbiddenOutputs);
  }

  const baseRunOpts: RunOptions = {
    ...options,
    root: workspaceRoot,
    out: undefined,
    noReceipt: true,
  };
  const specResult = await runVerification({ ...baseRunOpts, spec: specConfined.absPath });

  if (specResult.receipt.verdict === 'UNAVAILABLE') {
    const receipt: VacuityCheckReceipt = signReceipt(
      {
        schema_version: 1 as const,
        kind: 'vacuity-check' as const,
        generated_at: new Date().toISOString(),
        tool: specResult.receipt.tool,
        tool_version: specResult.receipt.tool_version,
        spec_path: specConfined.relPath,
        spec_sha256: specResult.receipt.spec_sha256,
        mutant_path: mutantConfined.relPath,
        mutant_sha256: sha256File(mutantConfined.absPath),
        verdict: 'UNAVAILABLE' as const,
        reason: `verifier '${specResult.receipt.tool}' is not installed`,
        spec_run: specResult.receipt,
        mutant_run: null,
      },
      env,
    );
    const receiptPath = persistReceiptIfRequested(
      receipt,
      workspaceRoot,
      'vacuity-check',
      receipt.tool,
      options.out,
      options.noReceipt,
      env,
      platform,
      forbiddenOutputs,
    );
    return { receipt, receiptPath, exitCode: EXIT_CODES.UNAVAILABLE };
  }

  const mutantResult = await runVerification({ ...baseRunOpts, tool: specResult.receipt.tool, spec: mutantConfined.absPath });
  const identicalBytes = specResult.receipt.spec_sha256 === mutantResult.receipt.spec_sha256;

  let verdict: VacuityVerdict;
  let reason: string;
  let exitCode: number;

  if (mutantResult.receipt.verdict === 'PROVED') {
    verdict = 'VACUOUS_PASS';
    reason = identicalBytes
      ? 'mutant passed verification (mutant file is byte-identical to spec)'
      : 'mutant ALSO passed verification; specification or invariant is vacuous or disconnected';
    exitCode = EXIT_CODES.FAILED;
  } else if (specResult.receipt.verdict !== 'PROVED') {
    verdict = 'SPEC_FAILED';
    reason = `base spec did not prove (verdict=${specResult.receipt.verdict}${specResult.receipt.reason_code ? `, reason=${specResult.receipt.reason_code}` : ''})`;
    exitCode = EXIT_CODES.FAILED;
  } else if (mutantResult.receipt.verdict === 'COUNTEREXAMPLE') {
    verdict = 'NON_VACUOUS';
    reason = 'base spec PROVED and broken mutant was rejected with COUNTEREXAMPLE';
    exitCode = EXIT_CODES.OK;
  } else {
    verdict = 'MUTANT_INCONCLUSIVE';
    reason = `base spec PROVED, but mutant ended with ${mutantResult.receipt.verdict} instead of COUNTEREXAMPLE or proof rejection`;
    exitCode = EXIT_CODES.ERROR;
  }

  const receipt: VacuityCheckReceipt = signReceipt(
    {
      schema_version: 1 as const,
      kind: 'vacuity-check' as const,
      generated_at: new Date().toISOString(),
      tool: specResult.receipt.tool,
      tool_version: specResult.receipt.tool_version,
      spec_path: specConfined.relPath,
      spec_sha256: specResult.receipt.spec_sha256,
      mutant_path: mutantConfined.relPath,
      mutant_sha256: mutantResult.receipt.spec_sha256,
      verdict,
      reason,
      spec_run: specResult.receipt,
      mutant_run: mutantResult.receipt,
    },
    env,
  );
  const receiptPath = persistReceiptIfRequested(
    receipt,
    workspaceRoot,
    'vacuity-check',
    receipt.tool,
    options.out,
    options.noReceipt,
    env,
    platform,
    forbiddenOutputs,
  );
  return { receipt, receiptPath, exitCode };
}

export function formatRunText(res: RunResult): string {
  const r = res.receipt;
  const lines: string[] = [
    `Verdict: ${r.verdict}${r.reason_code ? ` (${r.reason_code})` : ''}`,
    `Tool: ${r.tool}${r.tool_version ? ` — ${r.tool_version}` : ''}`,
    `Spec: ${r.spec_path} (sha256:${r.spec_sha256.slice(0, 12)})`,
  ];
  if (r.stats) {
    const parts = Object.entries(r.stats)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length) lines.push(`Stats: ${parts.join(' ')}`);
  }
  if (!r.vacuity.passed && r.vacuity.violations.length > 0) {
    lines.push('Vacuity violations:');
    for (const v of r.vacuity.violations) lines.push(`  - [${v.code}] ${v.message}`);
  }
  if (r.counterexample.present && r.counterexample.summary) {
    lines.push('Counterexample / proof rejection:');
    lines.push(r.counterexample.summary);
  }
  if (r.install_hint) lines.push(`Install: ${r.install_hint}`);
  lines.push(
    `FORMAL_VERIFY: verdict=${r.verdict} tool=${r.tool} elapsed_ms=${r.elapsed_ms} spec_sha256=${r.spec_sha256.slice(0, 12)} receipt=${res.receiptPath ?? 'none'}`,
  );
  return lines.join('\n') + '\n';
}

export function formatVacuityText(res: VacuityCheckResult): string {
  const r = res.receipt;
  const mutantVerdict = r.mutant_run ? r.mutant_run.verdict : 'SKIPPED';
  const lines: string[] = [
    `Vacuity Verdict: ${r.verdict}`,
    `Reason: ${r.reason}`,
    `Spec: ${r.spec_path} -> ${r.spec_run.verdict} (sha256:${r.spec_sha256.slice(0, 12)})`,
    `Mutant: ${r.mutant_path} -> ${mutantVerdict} (sha256:${r.mutant_sha256.slice(0, 12)})`,
    `FORMAL_VERIFY_VACUITY: verdict=${r.verdict} tool=${r.tool} spec=${r.spec_run.verdict} mutant=${mutantVerdict} receipt=${res.receiptPath ?? 'none'}`,
  ];
  return lines.join('\n') + '\n';
}
