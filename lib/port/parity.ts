import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  assertOwnedPath,
  assertSafeReportRoot,
  readRegularFileBounded,
  SafeReportRootError,
} from '../safe-report-root';
import { expandSpecEnv } from './cmd-vars';
import {
  assertAdapterSucceeded,
  assertRepoCommandsAllowed,
  assertSafeCandidateCiEvent,
  redactCompleteOutput,
  REDACTED_WITHHELD,
  registerCleanupHook,
  resolveMaxOutputBytes,
  runAdapterCommand,
} from './exec';
import { createPrivateWorktree, readBaseBlob, revParse } from './git';
import { compareJsonLexical, isValidIsoDate, validateTolerances, type ParityTolerance } from './parity-json';
import { PortError, type CommandSpec, type LoadedPortConfig } from './types';

const MAX_CASES_BYTES = 1024 * 1024;
const RESERVED_PARITY_ENV_KEYS = new Set(['GSTACK_PORT_ARM', 'GSTACK_PORT_CASE', 'GSTACK_PORT_ARTIFACT_DIR']);

function armCmdBindsCaseId(spec: CommandSpec): boolean {
  return (
    spec.argv.some((arg) => /\{case\}/.test(arg)) ||
    Object.entries(spec.env ?? {}).some(([k, val]) => !RESERVED_PARITY_ENV_KEYS.has(k) && /\{case\}/.test(val))
  );
}

function armCmdBindsArgs(spec: CommandSpec): boolean {
  return spec.argv.some((arg) => /\{args\}/.test(arg));
}

function validateArmCmdCaseBinding(spec: CommandSpec, cases: readonly ParityCaseSpec[]): void {
  const needsBinding = cases.length > 1 || cases.some((c) => c.args.length > 0);
  if (!needsBinding) return;
  if (armCmdBindsCaseId(spec)) return;
  if (armCmdBindsArgs(spec)) {
    const distinctArgs = new Set(cases.map((c) => JSON.stringify(c.args))).size;
    if (cases.length <= 1 || distinctArgs === cases.length) return;
    throw new PortError(
      'PORT_CONFIG_INVALID',
      'parity.arm_cmd binds only {args}, which does not distinguish multiple cases with identical/empty args; bind {case} in argv or a non-reserved env variable',
    );
  }
  throw new PortError(
    'PORT_CONFIG_INVALID',
    'parity.arm_cmd must reference {case} or {args} in argv, or {case} in a non-reserved env variable, when multiple cases or case args are configured',
  );
}
const MAX_ENVELOPE_BYTES = 64 * 1024;
const MAX_DETAIL_CHARS = 600;

export interface ParityCaseSpec {
  id: string;
  args: string[];
  expected_outcome: 'success' | 'error';
  format: 'bytes' | 'json';
  artifacts: string[];
  compare_stderr: boolean;
}

export interface ParityCaseResult {
  id: string;
  arm: string;
  status: 'match' | 'mismatch' | 'refused' | 'harness_failed';
  detail?: string;
  applied?: string[];
}

export interface ParityResult {
  today: string;
  reference_arm: string;
  arms: string[];
  expected_cases: number;
  executed_cases: number;
  matched: number;
  mismatched: number;
  refused: number;
  harness_failed: number;
  cases: ParityCaseResult[];
  named_losses_applied: string[];
  unused_tolerances: string[];
  expired_tolerances: string[];
  expiring_tolerances: string[];
}

export interface RunParityOpts {
  repoRoot: string;
  loaded: LoadedPortConfig;
  headRef?: string;
  allowRepoCommands?: boolean;
  today?: string;
  maxOutputBytesOverride?: number;
}

interface ArmCapture {
  harnessError?: string;
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  artifacts: Map<string, Buffer | null>;
  hasEnvelope: boolean;
}

function casesInvalid(source: string, message: string): never {
  throw new PortError('PORT_CONFIG_INVALID', 'parity.cases_file ' + source + ': ' + message);
}

function readCasesText(repoRoot: string, loaded: LoadedPortConfig, relPath: string, headSha: string | null): { text: string; source: string } {
  if (path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
    throw new PortError('PORT_UNSAFE_PATH', 'parity.cases_file "' + relPath + '" escapes repository root');
  }
  if (loaded.trust === 'base') {
    const blob = readBaseBlob(repoRoot, loaded.baseSha, relPath, MAX_CASES_BYTES);
    if (!blob.found) casesInvalid(relPath, 'not found at ' + loaded.baseRef);
    return { text: (blob as { content: string }).content, source: 'base@' + loaded.baseSha.slice(0, 12) + ':' + relPath };
  }
  if (headSha) {
    const blob = readBaseBlob(repoRoot, headSha, relPath, MAX_CASES_BYTES);
    if (!blob.found) casesInvalid(relPath, 'not found at ' + headSha.slice(0, 12));
    return { text: (blob as { content: string }).content, source: headSha.slice(0, 12) + ':' + relPath };
  }
  let target: string;
  try {
    target = assertOwnedPath(assertSafeReportRoot(repoRoot), relPath);
  } catch (err) {
    throw new PortError('PORT_UNSAFE_PATH', err instanceof SafeReportRootError ? err.message : (err as Error).message);
  }
  if (!fs.existsSync(target)) casesInvalid(relPath, 'not found in the worktree');
  const bounded = readRegularFileBounded(target, MAX_CASES_BYTES);
  if (bounded.oversize) casesInvalid(relPath, 'exceeds ' + MAX_CASES_BYTES + ' bytes');
  return { text: bounded.data.toString('utf8'), source: relPath };
}

export function parseParityCases(text: string, source: string): ParityCaseSpec[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    casesInvalid(source, 'invalid JSON: ' + (err as Error).message);
  }
  const root = parsed as { schema_version?: unknown; cases?: unknown };
  if (!root || typeof root !== 'object' || root.schema_version !== 1 || !Array.isArray(root.cases)) {
    casesInvalid(source, 'must be { "schema_version": 1, "cases": [...] }');
  }
  const rawCases = root.cases as unknown[];
  if (rawCases.length === 0) casesInvalid(source, 'lists zero cases; a parity run with no cases proves nothing');
  const allowed = new Set(['id', 'args', 'expected_outcome', 'format', 'artifacts', 'compare_stderr', 'description']);
  const seen = new Set<string>();
  return rawCases.map((raw, i) => {
    const at = '/cases/' + i;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) casesInvalid(source, at + ' must be an object');
    const c = raw as Record<string, unknown>;
    for (const key of Object.keys(c)) if (!allowed.has(key)) casesInvalid(source, at + '/' + key + ' is an unknown key');
    if (typeof c.id !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(c.id)) casesInvalid(source, at + '/id must match [A-Za-z0-9._-]{1,120}');
    if (seen.has(c.id as string)) casesInvalid(source, at + '/id "' + c.id + '" is duplicated');
    seen.add(c.id as string);
    const strArr = (val: unknown, key: string): string[] => {
      if (val === undefined) return [];
      if (!Array.isArray(val) || val.some((v) => typeof v !== 'string')) casesInvalid(source, at + '/' + key + ' must be an array of strings');
      return [...(val as string[])];
    };
    const artifacts = strArr(c.artifacts, 'artifacts');
    for (const a of artifacts) {
      if (!a || path.isAbsolute(a) || a.split(/[\\/]/).includes('..') || ['status.json', 'stdout', 'stderr'].includes(a)) {
        casesInvalid(source, at + '/artifacts entry "' + a + '" must be a relative name other than status.json, stdout or stderr');
      }
    }
    const outcome = c.expected_outcome ?? 'success';
    if (outcome !== 'success' && outcome !== 'error') casesInvalid(source, at + '/expected_outcome must be "success" or "error"');
    const format = c.format ?? 'bytes';
    if (format !== 'bytes' && format !== 'json') casesInvalid(source, at + '/format must be "bytes" or "json"');
    if (c.compare_stderr !== undefined && typeof c.compare_stderr !== 'boolean') casesInvalid(source, at + '/compare_stderr must be a boolean');
    return {
      id: c.id as string,
      args: strArr(c.args, 'args'),
      expected_outcome: outcome as ParityCaseSpec['expected_outcome'],
      format: format as ParityCaseSpec['format'],
      artifacts,
      compare_stderr: c.compare_stderr === true,
    };
  });
}

function resolveToday(explicit?: string): string {
  const today = explicit ?? new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(today)) {
    throw new PortError('PORT_USAGE', '--today must be a valid calendar date YYYY-MM-DD (got ' + today + ')');
  }
  return today;
}

function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(toDay + 'T00:00:00Z') - Date.parse(fromDay + 'T00:00:00Z')) / 86_400_000);
}

function readArtifact(dir: string, name: string, maxBytes: number): Buffer | null {
  let target: string;
  try {
    target = assertOwnedPath(dir, name);
  } catch {
    return null;
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(target);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const bounded = readRegularFileBounded(target, maxBytes);
  if (bounded.oversize) {
    throw new PortError('PORT_ADAPTER_OUTPUT_CAP', 'parity artifact "' + name + '" exceeds commands.max_output_bytes (' + maxBytes + ')');
  }
  return bounded.data;
}

async function captureArm(ctx: {
  spec: CommandSpec;
  arm: string;
  parityCase: ParityCaseSpec;
  loaded: LoadedPortConfig;
  workDir: string;
  headSha: string | null;
  allowRepoCommands: boolean;
  maxOutputBytes: number;
}): Promise<ArmCapture> {
  const artifactDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-parity-')));
  fs.chmodSync(artifactDir, 0o700);
  const vars = {
    arm: ctx.arm,
    case: ctx.parityCase.id,
    args: ctx.parityCase.args,
    artifact_dir: artifactDir,
    worktree: ctx.workDir,
    ...(ctx.headSha ? { head: ctx.headSha } : {}),
  };
  try {
    const res = await runAdapterCommand({
      name: 'parity.arm_cmd[' + ctx.arm + ']',
      spec: ctx.spec,
      cwd: ctx.workDir,
      allowRepoCommands: ctx.allowRepoCommands,
      configProvenance: ctx.loaded.trust === 'base' ? 'base' : 'candidate',
      vars,
      envPassthrough: ctx.loaded.config.commands?.env_passthrough,
      extraEnv: {
        ...expandSpecEnv(ctx.spec, { arm: ctx.arm, case: ctx.parityCase.id, artifact_dir: artifactDir, worktree: ctx.workDir, ...(ctx.headSha ? { head: ctx.headSha } : {}) }),
        GSTACK_PORT_ARM: ctx.arm,
        GSTACK_PORT_CASE: ctx.parityCase.id,
        GSTACK_PORT_ARTIFACT_DIR: artifactDir,
      },
      timeoutMs: ctx.loaded.config.commands?.timeout_ms,
      maxOutputBytes: ctx.maxOutputBytes,
    });
    if (res.outputCapExceeded || res.stdoutTruncated || res.stderrTruncated) {
      throw new PortError('PORT_ADAPTER_OUTPUT_CAP', 'parity.arm_cmd[' + ctx.arm + '] case ' + ctx.parityCase.id + ' exceeded commands.max_output_bytes (' + ctx.maxOutputBytes + ')');
    }
    if (res.timedOut) {
      throw new PortError('PORT_ADAPTER_TIMEOUT', 'parity.arm_cmd[' + ctx.arm + '] case ' + ctx.parityCase.id + ' timed out after ' + res.durationMs + 'ms');
    }
    const capture: ArmCapture = {
      exitCode: res.exitCode ?? -1,
      stdout: res.stdoutRaw,
      stderr: res.stderrRaw,
      artifacts: new Map(),
      hasEnvelope: false,
    };
    const envelope = readArtifact(artifactDir, 'status.json', MAX_ENVELOPE_BYTES);
    if (envelope) {
      capture.hasEnvelope = true;
      let env: { harness?: unknown; exit_code?: unknown } | null = null;
      try {
        env = JSON.parse(envelope.toString('utf8'));
      } catch {
        env = null;
      }
      if (!env || env.harness !== 'ok' || !Number.isInteger(env.exit_code)) {
        capture.harnessError = 'status.json must be {"harness":"ok","exit_code":<int>}';
      } else if (res.exitCode !== 0) {
        capture.harnessError = 'the harness exited ' + res.exitCode + ' after writing status.json';
      } else {
        const stdoutArtifact = readArtifact(artifactDir, 'stdout', ctx.maxOutputBytes);
        const stderrArtifact = readArtifact(artifactDir, 'stderr', ctx.maxOutputBytes);
        const needStderr = ctx.parityCase.compare_stderr || Boolean(ctx.loaded.config.parity?.refusal_pattern);
        if (stdoutArtifact === null) {
          capture.harnessError = 'status.json present without stdout artifact';
        } else if (needStderr && stderrArtifact === null) {
          capture.harnessError = 'status.json present without stderr artifact';
        } else {
          capture.exitCode = env.exit_code as number;
          capture.stdout = stdoutArtifact;
          capture.stderr = stderrArtifact ?? Buffer.alloc(0);
        }
      }
    } else if (res.signalCode) {
      capture.harnessError = 'killed by ' + res.signalCode;
    }
    for (const name of ctx.parityCase.artifacts) capture.artifacts.set(name, readArtifact(artifactDir, name, ctx.maxOutputBytes));
    return capture;
  } finally {
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
}

function normalize(buf: Buffer, lineEndings: 'exact' | 'lf'): Buffer {
  if (lineEndings === 'exact' || !buf.includes(13)) return buf;
  return Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/** Redacts each complete buffer first; only then picks the lines around the first difference. */
function describeByteDiff(label: string, ref: Buffer, port: Buffer): string {
  let offset = 0;
  const n = Math.min(ref.length, port.length);
  while (offset < n && ref[offset] === port[offset]) offset += 1;
  let line = 1;
  for (let i = 0; i < offset; i += 1) if (ref[i] === 10) line += 1;
  const excerpt = (buf: Buffer): string => {
    const redacted = redactCompleteOutput(buf, false);
    if (redacted === REDACTED_WITHHELD) return redacted;
    if (redacted !== buf.toString('utf8')) return '[REDACTED: output contained secret-shaped text]';
    return JSON.stringify((redacted.split('\n')[line - 1] ?? '').slice(0, 160));
  };
  return label + ' differs at byte ' + offset + ' (line ' + line + '): reference=' + excerpt(ref) + ' port=' + excerpt(port);
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeStrictUtf8(buf: Buffer): { ok: true; text: string } | { ok: false } {
  try {
    return { ok: true, text: STRICT_UTF8.decode(buf) };
  } catch {
    return { ok: false };
  }
}

function compareStream(
  label: string,
  ref: Buffer,
  port: Buffer,
  useJson: boolean,
  tolerances: readonly ParityTolerance[],
  applied: Set<string>,
): string | null {
  if (!useJson) return ref.equals(port) ? null : describeByteDiff(label, ref, port);
  const refDec = decodeStrictUtf8(ref);
  const portDec = decodeStrictUtf8(port);
  if (!refDec.ok || !portDec.ok) {
    const which = !refDec.ok && !portDec.ok ? 'both arms' : !refDec.ok ? 'reference arm' : 'port arm';
    const suffix = ref.equals(port) ? '' : '; ' + describeByteDiff(label, ref, port);
    return label + ' is not valid UTF-8 JSON on ' + which + suffix;
  }
  if (ref.equals(port)) {
    try {
      JSON.parse(refDec.text);
      return null;
    } catch (err) {
      return label + ' is not valid JSON (' + (err as Error).message + ')';
    }
  }
  let cmp: ReturnType<typeof compareJsonLexical>;
  try {
    cmp = compareJsonLexical(refDec.text, portDec.text, tolerances);
  } catch (err) {
    return label + ' is not valid JSON (' + (err as Error).message + '); ' + describeByteDiff(label, ref, port);
  }
  for (const name of cmp.applied) applied.add(name);
  if (cmp.equal) return null;
  const d = cmp.first_diff!;
  const clean = (buf: Buffer, text: string) => redactCompleteOutput(buf, false) === text;
  const values = clean(ref, refDec.text) && clean(port, portDec.text) ? ' reference=' + d.reference + ' port=' + d.port : ' [values withheld]';
  return label + ' differs at ' + d.path + ' (' + d.reason + '):' + values;
}

function judgeCase(
  parityCase: ParityCaseSpec,
  arm: string,
  ref: ArmCapture,
  port: ArmCapture,
  cfg: { lineEndings: 'exact' | 'lf'; refusal: RegExp | null; tolerances: readonly ParityTolerance[] },
): ParityCaseResult {
  const base = { id: parityCase.id, arm };
  const harness = (detail: string): ParityCaseResult => ({ ...base, status: 'harness_failed', detail });
  if (ref.harnessError) return harness('reference arm: ' + ref.harnessError);
  if (port.harnessError) return harness('port arm: ' + port.harnessError);
  if (parityCase.expected_outcome === 'error') {
    if (!ref.hasEnvelope || !port.hasEnvelope) return harness('an expected-error case needs {artifact_dir}/status.json from both arms so a startup crash cannot pass as the intended error');
    if (ref.exitCode === 0) return harness('reference arm exited 0 on an expected-error case');
  } else if (ref.exitCode !== 0) {
    return harness('reference arm exited ' + ref.exitCode + ' on an expected-success case' + (port.exitCode !== 0 ? ' (port arm exited ' + port.exitCode + ' too: shared crash)' : ''));
  }
  if (cfg.refusal) {
    const hit = (c: ArmCapture): string | null => {
      if (cfg.refusal!.test(c.stdout.toString('utf8'))) return 'stdout';
      if (cfg.refusal!.test(c.stderr.toString('utf8'))) return 'stderr';
      for (const name of parityCase.artifacts) {
        const buf = c.artifacts.get(name);
        if (!buf) continue;
        if (cfg.refusal!.test(buf.toString('utf8'))) return 'artifact "' + name + '"';
      }
      return null;
    };
    const portHit = hit(port);
    const refHit = hit(ref);
    if (portHit) {
      return {
        ...base,
        status: 'refused',
        detail: refHit
          ? 'both arms printed the refusal pattern (' + portHit + '); equal refusals are not parity'
          : parityCase.expected_outcome === 'error'
            ? 'port arm printed the refusal pattern in ' + portHit + ' on an expected-error case; a refusal is not error-path parity'
            : 'port arm refused a call the reference arm served (' + portHit + ')',
      };
    }
    if (refHit) {
      return {
        ...base,
        status: 'refused',
        detail: 'reference arm printed the refusal pattern in ' + refHit + '; a refused reference call cannot certify parity',
      };
    }
  }
  if (ref.exitCode !== port.exitCode) return { ...base, status: 'mismatch', detail: 'exit code differs: reference=' + ref.exitCode + ' port=' + port.exitCode };
  const applied = new Set<string>();
  const tolerances = cfg.tolerances.filter((t) => t.cases.includes(parityCase.id));
  const norm = (b: Buffer) => normalize(b, cfg.lineEndings);
  const useJson = parityCase.format === 'json';
  let detail = compareStream('stdout', norm(ref.stdout), norm(port.stdout), useJson, tolerances, applied);
  if (!detail && parityCase.compare_stderr) detail = compareStream('stderr', norm(ref.stderr), norm(port.stderr), false, tolerances, applied);
  for (const name of parityCase.artifacts) {
    if (detail) break;
    const a = ref.artifacts.get(name) ?? null;
    const b = port.artifacts.get(name) ?? null;
    if (!a) return harness('reference arm did not write artifact "' + name + '"');
    if (!b) detail = 'port arm did not write artifact "' + name + '"';
    else detail = compareStream('artifact ' + name, norm(a), norm(b), useJson && name.endsWith('.json'), tolerances, applied);
  }
  if (detail) return { ...base, status: 'mismatch', detail: detail.slice(0, MAX_DETAIL_CHARS), applied: [...applied].sort() };
  return { ...base, status: 'match', applied: [...applied].sort() };
}

export async function runParity(opts: RunParityOpts): Promise<ParityResult> {
  const { repoRoot, loaded } = opts;
  const parityCfg = loaded.config.parity;
  const arms = loaded.config.arms;
  if (!parityCfg?.arm_cmd || !parityCfg.cases_file) throw new PortError('PORT_CONFIG_INVALID', 'parity needs parity.arm_cmd and parity.cases_file in .gstack/port.json');
  if (!arms || arms.port_arms.length === 0) throw new PortError('PORT_CONFIG_INVALID', 'parity needs arms.reference_arm and at least one arms.port_arms entry');
  const today = resolveToday(opts.today);
  const tolerances = validateTolerances(parityCfg.tolerances, loaded.configSource);
  const effectiveHeadRef = opts.headRef ?? (loaded.effectiveCi ? 'HEAD' : undefined);
  const headSha = effectiveHeadRef ? revParse(repoRoot, effectiveHeadRef) : null;
  const casesText = readCasesText(repoRoot, loaded, parityCfg.cases_file, headSha);
  const cases = parseParityCases(casesText.text, casesText.source);
  validateArmCmdCaseBinding(parityCfg.arm_cmd, cases);
  const caseIds = new Set(cases.map((c) => c.id));
  for (const tol of tolerances) {
    const unknown = tol.cases.find((c) => !caseIds.has(c));
    if (unknown) throw new PortError('PORT_CONFIG_INVALID', 'parity tolerance "' + tol.name + '" names unknown case "' + unknown + '"');
  }
  let refusal: RegExp | null = null;
  if (parityCfg.refusal_pattern) {
    try {
      refusal = new RegExp(parityCfg.refusal_pattern);
    } catch (err) {
      throw new PortError('PORT_CONFIG_INVALID', '/parity/refusal_pattern is not a valid regular expression: ' + (err as Error).message);
    }
  }
  const expired = tolerances.filter((t) => t.expires !== undefined && t.expires < today);
  const live = tolerances.filter((t) => !expired.includes(t));
  const warnDays = parityCfg.expiry_warn_days ?? 14;
  const maxOutputBytes = resolveMaxOutputBytes(opts.maxOutputBytesOverride, loaded.config.commands?.max_output_bytes);
  const results: ParityCaseResult[] = [];
  const appliedAll = new Set<string>();
  const allowRepo = Boolean(opts.allowRepoCommands);
  const provenance = loaded.trust === 'base' ? 'base' : 'candidate';
  let wtParent: string | null = null;
  let handle: ReturnType<typeof createPrivateWorktree> | null = null;
  let unhook: (() => void) | null = null;
  if (headSha) {
    assertSafeCandidateCiEvent();
    assertRepoCommandsAllowed('parity.arm_cmd', loaded.config.commands?.setup_cmd ?? loaded.config.commands?.build_cmd ?? parityCfg.arm_cmd, allowRepo, provenance);
    wtParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-port-parity-wt-')));
    handle = createPrivateWorktree(repoRoot, wtParent, headSha, 'parity');
    unhook = registerCleanupHook(handle.cleanup);
  }
  const workDir = handle ? handle.worktreeDir : repoRoot;
  try {
    if (handle) {
      const envPass = loaded.config.commands?.env_passthrough;
      const timeoutMs = loaded.config.commands?.timeout_ms;
      const setupVars = { worktree: workDir, head: headSha!, base: loaded.baseSha };
      for (const [cmdName, spec] of [['commands.setup_cmd', loaded.config.commands?.setup_cmd], ['commands.build_cmd', loaded.config.commands?.build_cmd]] as const) {
        if (!spec) continue;
        const r = await runAdapterCommand({
          name: cmdName, spec, cwd: workDir, allowRepoCommands: allowRepo, configProvenance: provenance,
          vars: setupVars, envPassthrough: envPass, extraEnv: expandSpecEnv(spec, setupVars), timeoutMs, maxOutputBytes,
        });
        assertAdapterSucceeded(cmdName, r, maxOutputBytes);
      }
    }
    const armCtx = { spec: parityCfg.arm_cmd, loaded, workDir, headSha, allowRepoCommands: allowRepo, maxOutputBytes };
    for (const parityCase of cases) {
      const ref = await captureArm({ ...armCtx, arm: arms.reference_arm, parityCase });
      for (const arm of arms.port_arms) {
        const port = await captureArm({ ...armCtx, arm, parityCase });
        const verdict = judgeCase(parityCase, arm, ref, port, { lineEndings: parityCfg.line_endings ?? 'exact', refusal, tolerances: live });
        if (verdict.detail) verdict.detail = redactCompleteOutput(verdict.detail, false);
        for (const name of verdict.applied ?? []) appliedAll.add(name);
        results.push(verdict);
      }
    }
  } finally {
    unhook?.();
    handle?.cleanup();
    if (wtParent) fs.rmSync(wtParent, { recursive: true, force: true });
  }
  const count = (s: ParityCaseResult['status']) => results.filter((r) => r.status === s).length;
  const result: ParityResult = {
    today,
    reference_arm: arms.reference_arm,
    arms: [...arms.port_arms],
    expected_cases: cases.length,
    executed_cases: new Set(results.map((r) => r.id)).size,
    matched: count('match'),
    mismatched: count('mismatch'),
    refused: count('refused'),
    harness_failed: count('harness_failed'),
    cases: results,
    named_losses_applied: [...appliedAll].sort(),
    unused_tolerances: live.filter((t) => !appliedAll.has(t.name)).map((t) => t.name).sort(),
    expired_tolerances: expired.map((t) => t.name + ' (expired ' + t.expires + ')').sort(),
    expiring_tolerances: live
      .filter((t) => t.expires !== undefined && daysBetween(today, t.expires) <= warnDays)
      .map((t) => t.name + ' (expires ' + t.expires + ')')
      .sort(),
  };
  if (result.harness_failed > 0) {
    const first = results.find((r) => r.status === 'harness_failed')!;
    throw new PortError('PORT_PARITY_HARNESS_FAILED', 'case ' + first.id + ' [' + first.arm + ']: ' + first.detail, { gateResult: result });
  }
  if (result.executed_cases !== result.expected_cases) {
    throw new PortError('PORT_PARITY_FAILED', 'executed ' + result.executed_cases + ' of ' + result.expected_cases + ' cases', { gateResult: result });
  }
  if (result.mismatched > 0 || result.refused > 0) {
    throw new PortError('PORT_PARITY_FAILED', result.mismatched + ' mismatched and ' + result.refused + ' refused of ' + results.length + ' case/arm comparisons', { gateResult: result });
  }
  if (expired.length > 0) {
    throw new PortError('PORT_PARITY_FAILED', 'expired tolerance(s): ' + result.expired_tolerances.join(', ') + '; renew or remove them', { gateResult: result });
  }
  return result;
}
