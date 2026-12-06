/**
 * gstack-formal-verify orchestration: bounded verifier execution, SHA-256-bound
 * JSON receipts, and must-fail-on-mutant vacuity checking.
 * Zero external dependencies (Node/Bun builtins + repo lib/ helpers only).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveStateRoot } from './state-root';
import { classifyCustom, classifyKani, classifyLean, classifyOutcome, classifyTlc, classifyZ3, type LeanAxiomProbeResult, type Z3AssumptionProbe } from './formal-verify-classify';
import {
  checkLeanStaticVacuity,
  checkZ3StaticVacuity,
  countZ3CheckSats,
  planLeanAxiomProbe,
  planZ3AssumptionProbes,
  verifyKaniCrateSpecLinkage,
} from './formal-verify-vacuity';
import { detectTool, detectTools, execBounded, formatDetectText, type DetectOptions } from './formal-verify-detect';
import {
  FormalVerifyUsageError,
  computeReceiptDigest,
  defaultReceiptPath,
  parseBounds,
  parseCustomCommand,
  resolveConfinedInputPath,
  resolveConfinedOutputPath,
  resolveWorkspaceRoot,
  sanitizeChildEnv,
  sha256Buffer,
  sha256File,
  validateTimeoutSec,
  verifyReceiptIntegrity,
  writePrivateJsonAtomic,
  type ConfinedPath,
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
export { detectTool, detectTools, formatDetectText, type DetectOptions } from './formal-verify-detect';
export {
  FormalVerifyUsageError,
  verifyReceiptIntegrity,
  computeReceiptDigest,
  resolveWorkspaceRoot,
  resolveConfinedInputPath,
  resolveConfinedOutputPath,
  parseCustomCommand,
  parseBounds,
  sanitizeChildEnv,
} from './formal-verify-paths';
export {
  buildLeanAxiomCheckSource,
  checkLeanStaticVacuity,
  checkZ3StaticVacuity,
  checkKaniStaticVacuity,
  countZ3CheckSats,
  extractZ3AssumptionOnlySpec,
  extractZ3AssumptionProbes,
  parseSmtListItems,
  planLeanAxiomProbe,
  planZ3AssumptionProbes,
  scanLeanDeclarations,
  verifyKaniCrateSpecLinkage,
} from './formal-verify-vacuity';
export { classifyCustom, classifyKani, classifyLean, classifyTlc, classifyZ3 } from './formal-verify-classify';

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

// Subprocess execution (execBounded / killProcessTree) lives in lib/formal-verify-detect.ts.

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
  configAbsPath?: string | null,
): BackendCommand {
  const tokens = parseCustomCommand(rawCmd, extraArgs, workspaceRoot);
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
    ...(configAbsPath ? { GSTACK_FORMAL_CONFIG: configAbsPath } : {}),
  };
  return { exe, args, cwd: workspaceRoot, env: childEnv, toolPath: exe, toolVersion: 'custom', cleanupDirs: [] };
}

function buildBackendInvocation(
  tool: DetectableToolName,
  detected: ToolDetectionEntry,
  specAbsPath: string,
  specBytes: Buffer,
  specSrc: string,
  configAbsPath: string | null,
  workspaceRoot: string,
  timeoutSec: number,
  boundsMap: Record<string, string>,
  env: NodeJS.ProcessEnv,
): BackendCommand {
  const cleanEnv = sanitizeChildEnv(env);
  const cleanupDirs: string[] = [];
  if (tool === 'tlc') {
    if (boundsMap.simulate !== undefined) {
      throw new FormalVerifyUsageError(
        'UNSUPPORTED_TLC_BOUND',
        'TLC random simulation (-simulate) samples traces and cannot establish a PROVED verdict; omit simulate and bound the state space in your TLA+ spec or .cfg',
      );
    }
    if (boundsMap.depth !== undefined) {
      throw new FormalVerifyUsageError(
        'UNSUPPORTED_TLC_BOUND',
        'TLC -depth applies only to random simulation (-simulate), not exhaustive BFS model checking; bound state space in your TLA+ spec or .cfg (workers=<n> is supported)',
      );
    }
    const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-tlc-'));
    if (process.platform !== 'win32') fs.chmodSync(metaDir, 0o700);
    cleanupDirs.push(metaDir);
    const tlcArgs: string[] = [];
    const jar = detected.auxiliary?.jar;
    if (jar) tlcArgs.push('-cp', jar, 'tlc2.TLC');
    tlcArgs.push('-metadir', metaDir, '-noGenerateSpecTE', '-workers', boundsMap.workers || '1');
    if (configAbsPath) tlcArgs.push('-config', configAbsPath);
    tlcArgs.push(specAbsPath);
    return {
      exe: detected.executable!,
      args: tlcArgs,
      cwd: path.dirname(specAbsPath),
      env: cleanEnv,
      toolPath: jar ? `${detected.executable} (-cp ${jar})` : detected.executable,
      toolVersion: detected.version,
      cleanupDirs,
    };
  }
  if (tool === 'lean') {
    const lakeDir = findAncestorFile(path.dirname(specAbsPath), workspaceRoot, ['lakefile.lean', 'lakefile.toml']);
    const lakeBin = detected.auxiliary?.lake;
    if (lakeDir && lakeBin && !env.GSTACK_FORMAL_LEAN_BIN) {
      return { exe: lakeBin, args: ['env', 'lean', specAbsPath], cwd: lakeDir, env: cleanEnv, toolPath: lakeBin, toolVersion: detected.version, cleanupDirs };
    }
    return { exe: detected.executable!, args: [specAbsPath], cwd: path.dirname(specAbsPath), env: cleanEnv, toolPath: detected.executable, toolVersion: detected.version, cleanupDirs };
  }
  if (tool === 'z3') {
    const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-z3-stage-'));
    if (process.platform !== 'win32') fs.chmodSync(stageDir, 0o700);
    const stagedSpec = path.join(stageDir, path.basename(specAbsPath));
    fs.writeFileSync(stagedSpec, specBytes, { mode: 0o600 });
    cleanupDirs.push(stageDir);
    return { exe: detected.executable!, args: [`-T:${timeoutSec}`, stagedSpec], cwd: workspaceRoot, env: cleanEnv, toolPath: detected.executable, toolVersion: detected.version, cleanupDirs };
  }
  const crateDir = findAncestorFile(path.dirname(specAbsPath), workspaceRoot, ['Cargo.toml']);
  const kaniArgs: string[] = [];
  if (boundsMap.unwind) kaniArgs.push('--default-unwind', boundsMap.unwind);
  if (boundsMap.harness) kaniArgs.push('--harness', boundsMap.harness);
  if (crateDir && path.basename(detected.executable!).startsWith('cargo-kani')) {
    if (path.basename(specAbsPath) === 'Cargo.toml') {
      throw new FormalVerifyUsageError(
        'KANI_CRATE_SPEC',
        'v1 single-file Kani mode requires a crate-linked .rs spec file with --bounds harness=<name> rather than Cargo.toml',
      );
    }
    if (!boundsMap.harness) {
      throw new FormalVerifyUsageError(
        'KANI_CRATE_SPEC',
        'cargo-kani in crate mode requires --bounds harness=<name> matching a #[kani::proof] function in --spec',
      );
    }
    const linked = verifyKaniCrateSpecLinkage(specAbsPath, specSrc, crateDir, boundsMap.harness);
    if (!linked.ok) throw new FormalVerifyUsageError(linked.code, linked.message);
    return { exe: detected.executable!, args: kaniArgs, cwd: crateDir, env: cleanEnv, toolPath: detected.executable, toolVersion: detected.version, cleanupDirs };
  }
  return { exe: detected.executable!, args: [...kaniArgs, specAbsPath], cwd: path.dirname(specAbsPath), env: cleanEnv, toolPath: detected.executable, toolVersion: detected.version, cleanupDirs };
}

async function runZ3AssumptionProbe(
  specSrc: string,
  inv: BackendCommand,
  deadlineMs: number,
  customCmd?: string,
  customArgs?: string[],
): Promise<Z3AssumptionProbe> {
  const plan = planZ3AssumptionProbes(specSrc);
  if (plan.hasUnprobedScope) return { ran: true, status: 'inconclusive' };
  if (plan.probes.length === 0) return { ran: false, status: 'inconclusive' };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-z3-probe-'));
  if (process.platform !== 'win32') fs.chmodSync(tmpDir, 0o700);
  try {
    for (let i = 0; i < plan.probes.length; i += 1) {
      const remainingMs = deadlineMs - performance.now();
      if (remainingMs <= 0) return { ran: true, status: 'inconclusive' };
      const probeFile = path.join(tmpDir, `assumptions-${i}.smt2`);
      fs.writeFileSync(probeFile, plan.probes[i]!, { encoding: 'utf8', mode: 0o600 });
      const perSec = Math.max(1, Math.ceil(remainingMs / 1000));
      const probeCmd = customCmd
        ? buildCustomInvocation(customCmd, customArgs ?? [], probeFile, inv.cwd, inv.env, perSec)
        : { ...inv, args: [`-T:${perSec}`, probeFile] };
      const r = await execBounded(probeCmd.exe, probeCmd.args, probeCmd.cwd, probeCmd.env, remainingMs);
      const combined = `${r.stdout}\n${r.stderr}`;
      if (r.timedOut || r.spawnError || r.signal !== null || r.exitCode !== 0 || /\(error\s+"/i.test(combined)) {
        return { ran: true, status: 'inconclusive' };
      }
      const tokens = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === 'sat' || l === 'unsat' || l === 'unknown');
      if (tokens.includes('unsat')) return { ran: true, status: 'contradictory' };
      if (tokens.length !== 1 || tokens[0] !== 'sat') return { ran: true, status: 'inconclusive' };
    }
    return { ran: true, status: 'consistent' };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runLeanAxiomProbe(
  specSrc: string,
  specAbsPath: string,
  inv: BackendCommand,
  deadlineMs: number,
  customCmd?: string,
  customArgs?: string[],
  bounds?: string,
): Promise<LeanAxiomProbeResult> {
  const plan = planLeanAxiomProbe(specSrc);
  if (plan.uncoveredCount > 0 || !plan.source) {
    return {
      ran: true,
      ok: false,
      output: '',
      error: 'Lean spec has proof obligation(s) without #print axioms coverage (anonymous example or namespaced private theorem)',
    };
  }
  const remainingMs = deadlineMs - performance.now();
  if (remainingMs <= 0) {
    return { ran: true, ok: false, output: '', error: 'Lean axiom dependency probe exceeded shared --timeout budget' };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-lean-axioms-'));
  if (process.platform !== 'win32') fs.chmodSync(tmpDir, 0o700);
  try {
    const probeFile = path.join(tmpDir, path.basename(specAbsPath));
    fs.writeFileSync(probeFile, plan.source, { encoding: 'utf8', mode: 0o600 });
    const perSec = Math.max(1, Math.ceil(remainingMs / 1000));
    const probeCmd = customCmd
      ? buildCustomInvocation(customCmd, customArgs ?? [], probeFile, inv.cwd, inv.env, perSec, bounds)
      : { ...inv, args: inv.args.map((a) => (a === specAbsPath ? probeFile : a)) };
    const r = await execBounded(probeCmd.exe, probeCmd.args, probeCmd.cwd, probeCmd.env, remainingMs);
    const output = `${r.stdout}\n${r.stderr}`;
    const hasDiagError = /^[^\r\n]+:\d+:\d+:\s*error:/im.test(output);
    const ok = !r.timedOut && !r.spawnError && r.signal === null && r.exitCode === 0 && !hasDiagError;
    const error = r.timedOut
      ? 'Lean axiom dependency probe timed out'
      : r.spawnError ?? (r.exitCode !== 0 ? `Lean axiom dependency probe exited ${r.exitCode}` : hasDiagError ? 'Lean axiom dependency probe reported an error diagnostic' : undefined);
    return { ran: true, ok, output, error };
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
    : resolveConfinedOutputPath(defaultReceiptPath(workspaceRoot, kind, tool, env, platform), workspaceRoot, stateRoot, forbiddenPaths, { stateOnly: true });
  const allowedRoots = outFlag ? [workspaceRoot, stateRoot] : [stateRoot];
  writePrivateJsonAtomic(target, receipt, allowedRoots);
  return target;
}

function collectImplicitForbiddenConfigs(fileAbsPath: string, workspaceRoot: string): string[] {
  const out: string[] = [];
  if (path.basename(fileAbsPath) !== 'Cargo.toml') {
    const crateDir = findAncestorFile(path.dirname(fileAbsPath), workspaceRoot, ['Cargo.toml']);
    if (crateDir) {
      try { out.push(resolveConfinedInputPath(path.join(crateDir, 'Cargo.toml'), workspaceRoot, { label: 'Cargo.toml' }).absPath); } catch { /* ignore */ }
    }
  }
  const siblingCfg = fileAbsPath.replace(/\.tla$/i, '.cfg');
  if (siblingCfg !== fileAbsPath && fs.existsSync(siblingCfg)) {
    try { out.push(resolveConfinedInputPath(siblingCfg, workspaceRoot, { label: 'TLC config' }).absPath); } catch { /* ignore */ }
  }
  return out;
}

function resolveImplicitConfig(
  specAbsPath: string,
  explicitConfig: string | undefined,
  tool: FormalToolName,
  workspaceRoot: string,
  hasCustomCmd = false,
): { config: ConfinedPath | null; extraForbidden: string[] } {
  const extraForbidden: string[] = [];
  let cargoManifest: ConfinedPath | null = null;
  if (tool === 'kani' && path.basename(specAbsPath) !== 'Cargo.toml') {
    const crateDir = findAncestorFile(path.dirname(specAbsPath), workspaceRoot, ['Cargo.toml']);
    if (crateDir) {
      cargoManifest = resolveConfinedInputPath(path.join(crateDir, 'Cargo.toml'), workspaceRoot, { label: 'Cargo.toml' });
      extraForbidden.push(cargoManifest.absPath);
    }
  }
  if (explicitConfig) {
    const conf = resolveConfinedInputPath(explicitConfig, workspaceRoot, { label: '--config' });
    if (tool === 'kani' && !hasCustomCmd && cargoManifest && conf.absPath !== cargoManifest.absPath) {
      throw new FormalVerifyUsageError(
        'KANI_CONFIG_NOT_SUPPORTED',
        'native Kani uses the enclosing Cargo.toml; omit --config or point it to that Cargo.toml',
      );
    }
    return { config: conf, extraForbidden };
  }
  if (tool === 'tlc') {
    const siblingCfg = specAbsPath.replace(/\.tla$/i, '.cfg');
    if (siblingCfg !== specAbsPath && fs.existsSync(siblingCfg)) {
      return { config: resolveConfinedInputPath(siblingCfg, workspaceRoot, { label: 'TLC config' }), extraForbidden };
    }
  }
  if (cargoManifest) return { config: cargoManifest, extraForbidden };
  return { config: null, extraForbidden };
}

function inputsUnchanged(specPath: string, specSha: string, configPath: string | null, configSha: string | null): boolean {
  try {
    if (fs.lstatSync(specPath).isSymbolicLink() || sha256File(specPath) !== specSha) return false;
    if (configPath && configSha && (fs.lstatSync(configPath).isSymbolicLink() || sha256File(configPath) !== configSha)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function runVerification(options: RunOptions): Promise<RunResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const timeoutSec = validateTimeoutSec(options.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const boundsMap = parseBounds(options.bounds);
  const workspaceRoot = resolveWorkspaceRoot(options.root);
  const spec = resolveConfinedInputPath(options.spec, workspaceRoot, { label: '--spec' });
  const specBytes = fs.readFileSync(spec.absPath);
  const specSha = sha256Buffer(specBytes);
  const specSrc = specBytes.toString('utf8');
  const allowAxiomsList = [...new Set((options.allowAxioms ?? []).map((s) => s.trim()).filter(Boolean))].sort();

  const tool = resolveTool(options.tool, spec.relPath, Boolean(options.cmd));
  const { config: configConfined, extraForbidden } = resolveImplicitConfig(spec.absPath, options.config, tool, workspaceRoot, Boolean(options.cmd));
  const configSha = configConfined ? sha256File(configConfined.absPath) : null;
  const forbiddenOutputs = [
    spec.absPath,
    ...(configConfined ? [configConfined.absPath] : []),
    ...extraForbidden,
    ...collectImplicitForbiddenConfigs(spec.absPath, workspaceRoot),
  ];

  const stateRoot = resolveStateRoot(env, platform);
  if (options.out && !options.noReceipt) {
    resolveConfinedOutputPath(options.out, workspaceRoot, stateRoot, forbiddenOutputs);
  }

  const runStart = performance.now();
  const deadlineMs = runStart + timeoutSec * 1000;
  let inv: BackendCommand;
  if (options.cmd) {
    inv = buildCustomInvocation(options.cmd, options.cmdArgs ?? [], spec.absPath, workspaceRoot, env, timeoutSec, options.bounds, configConfined?.absPath);
  } else {
    if (tool === 'cmd') {
      throw new FormalVerifyUsageError('MISSING_CMD', '--tool cmd requires --cmd <argv>');
    }
    const leanLakeDir = tool === 'lean'
      ? findAncestorFile(path.dirname(spec.absPath), workspaceRoot, ['lakefile.lean', 'lakefile.toml'])
      : null;
    const leanCwd = tool === 'lean' ? (leanLakeDir ?? path.dirname(spec.absPath)) : undefined;
    const probeTimeoutMs = Math.min(timeoutSec * 1000, 30_000);
    const detected = detectTool(tool, { env, platform, cwd: leanCwd, leanLakeDir, probeTimeoutMs });
    if (!detected.available || !detected.executable) {
      const timedOutProbe = Boolean(detected.probeTimedOut);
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
          allow_axioms: allowAxiomsList,
          bounds: options.bounds ?? null,
          timeout_sec: timeoutSec,
          elapsed_ms: Math.max(0, Math.round(performance.now() - runStart)),
          exit_code: null,
          verdict: timedOutProbe ? ('TIMEOUT' as const) : ('UNAVAILABLE' as const),
          reason_code: timedOutProbe ? 'TIMEOUT' : 'TOOL_UNAVAILABLE',
          vacuity: { passed: false, violations: [] },
          stats: null,
          counterexample: { present: false, summary: null, truncated: false },
          output_excerpt: detected.error ?? `${tool} is not installed`,
          ...(timedOutProbe ? {} : { install_hint: hint }),
        },
        env,
      );
      const receiptPath = persistReceiptIfRequested(receipt, workspaceRoot, 'run', tool, options.out, options.noReceipt, env, platform, forbiddenOutputs);
      return { receipt, receiptPath, exitCode: timedOutProbe ? EXIT_CODES.ERROR : EXIT_CODES.UNAVAILABLE };
    }
    inv = buildBackendInvocation(tool, detected, spec.absPath, specBytes, specSrc, configConfined?.absPath ?? null, workspaceRoot, timeoutSec, boundsMap, env);
  }

  try {
    const preZ3Violations = tool === 'z3' ? checkZ3StaticVacuity(specSrc) : [];
    const mutatedBefore = !inputsUnchanged(spec.absPath, specSha, configConfined?.absPath ?? null, configSha);
    const remainingBeforeMain = deadlineMs - performance.now();
    const exec = mutatedBefore || preZ3Violations.length > 0
      ? { exitCode: null, signal: null, timedOut: false, spawnError: mutatedBefore ? 'input spec or config changed before solver start (INPUT_MUTATED_DURING_RUN)' : null, stdout: '', stderr: '', elapsedMs: 0 }
      : remainingBeforeMain <= 0
        ? { exitCode: null, signal: null, timedOut: true, spawnError: null, stdout: '', stderr: '', elapsedMs: 0 }
        : await execBounded(inv.exe, inv.args, inv.cwd, inv.env, Math.max(1, remainingBeforeMain));
    const mutatedAfterMain = !mutatedBefore && !inputsUnchanged(spec.absPath, specSha, configConfined?.absPath ?? null, configSha);

    const allowedAxioms = new Set(allowAxiomsList);
    let z3Probe: Z3AssumptionProbe | undefined;
    let leanAxiomProbe: LeanAxiomProbeResult | undefined;
    if (!mutatedBefore && !mutatedAfterMain && preZ3Violations.length === 0 && !exec.timedOut && exec.exitCode === 0 && !exec.spawnError && exec.signal === null) {
      if (tool === 'z3' && !/\(error\s+"/i.test(`${exec.stdout}\n${exec.stderr}`)) {
        const lines = exec.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === 'sat' || l === 'unsat' || l === 'unknown');
        const expectedChecks = countZ3CheckSats(specSrc);
        if (lines.length > 0 && lines.every((l) => l === 'unsat') && (expectedChecks === 0 || lines.length === expectedChecks)) {
          z3Probe = await runZ3AssumptionProbe(specSrc, inv, deadlineMs, options.cmd, options.cmdArgs);
        }
      } else if (tool === 'lean' && checkLeanStaticVacuity(specSrc, allowedAxioms).length === 0 && !/^[^\r\n]+:\d+:\d+:\s*error:/im.test(`${exec.stdout}\n${exec.stderr}`)) {
        leanAxiomProbe = await runLeanAxiomProbe(specSrc, spec.absPath, inv, deadlineMs, options.cmd, options.cmdArgs, options.bounds);
      }
    }
    const mutatedAfter = mutatedAfterMain || (!mutatedBefore && !inputsUnchanged(spec.absPath, specSha, configConfined?.absPath ?? null, configSha));

    const classified = mutatedBefore || mutatedAfter
      ? { verdict: 'TOOL_ERROR' as const, reasonCode: 'INPUT_MUTATED_DURING_RUN', vacuity: { passed: false, violations: [] }, stats: null, counterexample: { present: false, summary: null, truncated: false }, outputExcerpt: 'input spec or config changed during verification; refusing to bind receipt to stale hash' }
      : preZ3Violations.length > 0
        ? { verdict: 'TOOL_ERROR' as const, reasonCode: 'VACUOUS_PROOF_REJECTED', vacuity: { passed: false, violations: preZ3Violations, assumption_consistency: 'skipped' as const }, stats: null, counterexample: { present: false, summary: null, truncated: false }, outputExcerpt: preZ3Violations.map((v) => v.message).join('\n') }
        : classifyOutcome(tool, exec, specSrc, { allowedAxioms, z3AssumptionProbe: z3Probe, leanAxiomProbe, specPath: spec.absPath, specCwd: inv.cwd });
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
        allow_axioms: allowAxiomsList,
        bounds: options.bounds ?? null,
        timeout_sec: timeoutSec,
        elapsed_ms: Math.max(0, Math.round(performance.now() - runStart)),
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
  const tool = resolveTool(options.tool, specConfined.relPath, Boolean(options.cmd));
  const specCfgRes = resolveImplicitConfig(specConfined.absPath, options.config, tool, workspaceRoot, Boolean(options.cmd));
  const specConfig = specCfgRes.config;
  const mutantCfgRes = options.config ? { config: null, extraForbidden: [] } : resolveImplicitConfig(mutantConfined.absPath, undefined, tool, workspaceRoot, Boolean(options.cmd));
  const mutantSiblingConfig = mutantCfgRes.config;
  const forbiddenOutputs = [
    specConfined.absPath,
    mutantConfined.absPath,
    ...(specConfig ? [specConfig.absPath] : []),
    ...(mutantSiblingConfig ? [mutantSiblingConfig.absPath] : []),
    ...specCfgRes.extraForbidden,
    ...mutantCfgRes.extraForbidden,
    ...collectImplicitForbiddenConfigs(specConfined.absPath, workspaceRoot),
    ...collectImplicitForbiddenConfigs(mutantConfined.absPath, workspaceRoot),
  ];

  const stateRoot = resolveStateRoot(env, platform);
  if (options.out && !options.noReceipt) {
    resolveConfinedOutputPath(options.out, workspaceRoot, stateRoot, forbiddenOutputs);
  }

  const pinnedConfig = specConfig && tool === 'tlc' ? specConfig.absPath : options.config;
  const baseRunOpts: RunOptions = { ...options, root: workspaceRoot, config: pinnedConfig, out: undefined, noReceipt: true };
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
    const receiptPath = persistReceiptIfRequested(receipt, workspaceRoot, 'vacuity-check', receipt.tool, options.out, options.noReceipt, env, platform, forbiddenOutputs);
    return { receipt, receiptPath, exitCode: EXIT_CODES.UNAVAILABLE };
  }

  const mutantResult = await runVerification({ ...baseRunOpts, tool: specResult.receipt.tool, spec: mutantConfined.absPath });
  const baseMutatedAfterMutant = !inputsUnchanged(
    specConfined.absPath,
    specResult.receipt.spec_sha256,
    specConfig?.absPath ?? null,
    specResult.receipt.config_sha256 ?? null,
  );
  const identicalBytes = specResult.receipt.spec_sha256 === mutantResult.receipt.spec_sha256;
  const checkConfigFixed = specResult.receipt.tool === 'tlc' || Boolean(options.config);
  const configMismatch = checkConfigFixed && (specResult.receipt.config_sha256 ?? null) !== (mutantResult.receipt.config_sha256 ?? null);

  let verdict: VacuityVerdict;
  let reason: string;
  let exitCode: number;

  if (baseMutatedAfterMutant) {
    verdict = 'MUTANT_INCONCLUSIVE';
    reason = 'base spec or config changed during mutant verification; refusing to bind paired receipt (INPUT_MUTATED_DURING_RUN)';
    exitCode = EXIT_CODES.ERROR;
  } else if (mutantResult.receipt.verdict === 'PROVED') {
    verdict = 'VACUOUS_PASS';
    reason = identicalBytes
      ? 'mutant passed verification (mutant file is byte-identical to spec)'
      : 'mutant ALSO passed verification; specification or invariant is vacuous or disconnected';
    exitCode = EXIT_CODES.FAILED;
  } else if (specResult.receipt.verdict !== 'PROVED') {
    verdict = 'SPEC_FAILED';
    reason = `base spec did not prove (verdict=${specResult.receipt.verdict}${specResult.receipt.reason_code ? `, reason=${specResult.receipt.reason_code}` : ''})`;
    exitCode = EXIT_CODES.FAILED;
  } else if (identicalBytes) {
    verdict = 'MUTANT_INCONCLUSIVE';
    reason = 'mutant file is byte-identical to spec; vacuity-check requires a distinct mutated specification';
    exitCode = EXIT_CODES.ERROR;
  } else if (configMismatch) {
    verdict = 'MUTANT_INCONCLUSIVE';
    reason = 'spec and mutant ran with different configuration files; vacuity-check requires fixed verification settings';
    exitCode = EXIT_CODES.ERROR;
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
  const receiptPath = persistReceiptIfRequested(receipt, workspaceRoot, 'vacuity-check', receipt.tool, options.out, options.noReceipt, env, platform, forbiddenOutputs);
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
