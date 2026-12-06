/**
 * eval-gate-integrity — keyless grader selftest and preregistration gate-integrity
 * checks for /eval-plan. Re-exports A/A noise-floor (./eval-aa-noise) and opt-in
 * read-only grader lock (./eval-grader-lock) so callers share one entry point.
 *
 * Zero third-party dependencies.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { STAGE0_MIN_PAID_USD, type ReadRun } from './eval-plan-checks';
import { spawnSync } from './spawn-sync';
import { verifyGraderLock } from './eval-grader-lock';
export * from './eval-aa-noise';
export * from './eval-grader-lock';

/**
 * Grandfathering cutoff ('2026-12-09', strictly >= STAGE0_CHECKS_SINCE) for
 * selftest and A/A noise-floor enforcement on $500+ counted runs. Every plan
 * frozen before '2026-12-09' stays warning-only / exempt and never fails.
 */
export const GATE_INTEGRITY_CHECKS_SINCE = '2026-12-09';
export const gateIntegrityGrandfathered = (frozen: string | null): boolean =>
  frozen !== null && frozen < GATE_INTEGRITY_CHECKS_SINCE;

export const SELFTEST_FIXTURE_PLACEHOLDER = '{fixture}';
export const SELFTEST_SCORE_PLACEHOLDER = '{score}';
export const DEFAULT_SELFTEST_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const SAFE_ENV_ALLOWLIST = [
  'PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'SHELL',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR',
] as const;
const PLACEHOLDER_VALUE = /^(?:|-+|—|n\/a|none|tbd|todo|\?)\.?$/i;

// ---------------------------------------------------------------------------
// 1. Keyless grader selftest
// ---------------------------------------------------------------------------
export type SelftestControlKind = 'pass' | 'broken';
export type SelftestObserved = 'pass' | 'fail' | 'inconclusive';
export type SelftestOrder = 'pass-first' | 'broken-first' | 'both';
export type SelftestStatus = 'pass' | 'fail' | 'inconclusive';

export interface SelftestControlResult {
  kind: SelftestControlKind;
  fixture: string;
  expected: 'pass' | 'fail';
  observed: SelftestObserved;
  ok: boolean;
  stale: boolean;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  reason: string | null;
  duration_ms: number;
  stdout_tail: string;
  stderr_tail: string;
}

export interface SelftestResult {
  schema_version: 1;
  kind: 'gstack-eval-selftest';
  status: SelftestStatus;
  ok: boolean;
  keyless: true;
  grader: string;
  grader_lock_manifest_sha256: string | null;
  order: SelftestOrder;
  timeout_ms: number;
  duration_ms: number;
  reason: string | null;
  controls: SelftestControlResult[];
}

export interface SelftestOptions {
  grader: string;
  passFixtures: string[];
  brokenFixtures: string[];
  cwd?: string;
  timeoutMs?: number;
  scoreFile?: string;
  jsonOutput?: boolean;
  order?: SelftestOrder;
  lockPath?: string;
  parentEnv?: NodeJS.ProcessEnv;
}

const sha256Buf = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

/** Build a strictly keyless child environment from an explicit non-secret allowlist. */
export function buildKeylessEnv(
  attemptRoot: string,
  fixturePath: string,
  scorePath: string | null,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const homeDir = path.join(attemptRoot, 'home');
  const tmpDir = path.join(attemptRoot, 'tmp');
  fs.mkdirSync(path.join(homeDir, '.config'), { recursive: true });
  fs.mkdirSync(path.join(homeDir, '.cache'), { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    GSTACK_SELFTEST_ISOLATED: '1',
    GSTACK_SELFTEST_FIXTURE: fixturePath,
  };
  if (scorePath) env.GSTACK_SELFTEST_SCORE = scorePath;
  for (const key of SAFE_ENV_ALLOWLIST) {
    if (parentEnv[key] !== undefined) env[key] = parentEnv[key];
  }
  return env;
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    if (signal === 'SIGKILL' || signal === 'SIGTERM') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5_000 });
    }
    return;
  }
  try { process.kill(-pid, signal); } catch {
    try { process.kill(pid, signal); } catch { /* already dead */ }
  }
}

function parseVerdictObject(raw: string): { verdict: 'pass' | 'fail' } | { error: string } {
  let obj: unknown = null;
  try { obj = JSON.parse(raw); } catch { return { error: 'partial_output: malformed JSON' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'partial_output: expected JSON object' };
  const rec = obj as Record<string, unknown>;
  if (typeof rec.pass === 'boolean') return { verdict: rec.pass ? 'pass' : 'fail' };
  if (typeof rec.ok === 'boolean') return { verdict: rec.ok ? 'pass' : 'fail' };
  if (typeof rec.verdict === 'string') {
    const v = rec.verdict.trim().toLowerCase();
    if (v === 'pass' || v === 'ok') return { verdict: 'pass' };
    if (v === 'fail' || v === 'failed') return { verdict: 'fail' };
  }
  return { error: 'partial_output: JSON missing boolean pass/ok or verdict' };
}

function tailLine(text: string): string {
  return text.trim().split('\n').filter(l => l.trim()).slice(-1)[0]?.slice(0, 200) ?? '';
}

interface RawSpawnResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function spawnGraderProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<RawSpawnResult> {
  return new Promise(resolve => {
    const start = Date.now();
    const isWin = process.platform === 'win32';
    const child = spawn(isWin ? 'cmd' : 'sh', isWin ? ['/d', '/s', '/c', command] : ['-c', command], {
      cwd, env, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let exitReapTimer: ReturnType<typeof setTimeout> | null = null;

    const append = (cur: string, chunk: Buffer) =>
      cur.length >= MAX_OUTPUT_BYTES ? cur : cur + chunk.toString('utf8', 0, Math.max(0, MAX_OUTPUT_BYTES - cur.length));
    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 150);
      killTimer.unref();
    }, timeoutMs);
    timeoutTimer.unref();

    const finish = (exitCode: number | null, signal: string | null, spawnError: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (exitReapTimer) clearTimeout(exitReapTimer);
      killProcessGroup(child.pid, 'SIGKILL');
      resolve({ exitCode, signal, timedOut, spawnError, stdout, stderr, durationMs: Date.now() - start });
    };

    // If the leader exits while a backgrounded grandchild still holds stdout/stderr open, reap the whole group promptly.
    child.on('exit', (code, sig) => {
      exitReapTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL');
        finish(code, sig, null);
      }, 60);
      exitReapTimer.unref();
    });
    child.on('error', err => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig, null));
  });
}

function classifyControlRun(
  kind: SelftestControlKind,
  fixture: string,
  raw: RawSpawnResult,
  scoreCheck: { path: string; preExists: boolean; preSha256: string | null; backdatedMs: number } | null,
  jsonOutput: boolean,
): SelftestControlResult {
  const expected: 'pass' | 'fail' = kind === 'pass' ? 'pass' : 'fail';
  const base = {
    kind, fixture, expected, exit_code: raw.exitCode, signal: raw.signal,
    timed_out: raw.timedOut, duration_ms: raw.durationMs,
    stdout_tail: tailLine(raw.stdout), stderr_tail: tailLine(raw.stderr),
  };
  const make = (observed: SelftestObserved, reason: string | null, stale = false): SelftestControlResult => ({
    ...base, observed, stale, reason, ok: !stale && observed === expected,
  });
  if (raw.spawnError) return make('inconclusive', `spawn_error: ${raw.spawnError}`);
  if (raw.timedOut) return make('inconclusive', `timeout after ${raw.durationMs}ms`);
  if (raw.signal !== null) return make('inconclusive', `signal:${raw.signal}`);
  if (raw.exitCode === 126 || raw.exitCode === 127 || (raw.exitCode !== null && raw.exitCode >= 128)) {
    return make('inconclusive', `crash:exit_${raw.exitCode}`);
  }
  if (raw.exitCode !== 0 && raw.exitCode !== 1) {
    return make('inconclusive', `unexpected_exit:${raw.exitCode}`);
  }
  if (scoreCheck) {
    if (!fs.existsSync(scoreCheck.path)) return make('inconclusive', 'missing_score_file');
    const st = fs.statSync(scoreCheck.path);
    const bytes = fs.readFileSync(scoreCheck.path);
    const hash = sha256Buf(bytes);
    if (scoreCheck.preExists && st.mtimeMs <= scoreCheck.backdatedMs + 250 && hash === scoreCheck.preSha256) {
      return make('fail', 'stale_score_file', true);
    }
    const parsed = parseVerdictObject(bytes.toString('utf8'));
    if ('error' in parsed) return make('inconclusive', parsed.error);
    if ((raw.exitCode === 0 && parsed.verdict === 'fail') || (raw.exitCode === 1 && parsed.verdict === 'pass')) {
      return make('inconclusive', `exit_score_mismatch: exit=${raw.exitCode} score=${parsed.verdict}`);
    }
    return make(parsed.verdict, parsed.verdict === expected ? null : (kind === 'pass' ? 'gold_rejected' : 'broken_accepted'));
  }
  if (jsonOutput) {
    const last = tailLine(raw.stdout);
    if (!last) return make('inconclusive', 'partial_output: empty stdout');
    const parsed = parseVerdictObject(last);
    if ('error' in parsed) return make('inconclusive', parsed.error);
    return make(parsed.verdict, parsed.verdict === expected ? null : (kind === 'pass' ? 'gold_rejected' : 'broken_accepted'));
  }
  const last = tailLine(raw.stdout);
  if (last.startsWith('{')) {
    try { JSON.parse(last); } catch { return make('inconclusive', 'partial_output: truncated JSON stdout'); }
  }
  const observed: 'pass' | 'fail' = raw.exitCode === 0 ? 'pass' : 'fail';
  return make(observed, observed === expected ? null : (kind === 'pass' ? 'gold_rejected' : 'broken_accepted'));
}

async function runSingleControl(
  opts: SelftestOptions,
  kind: SelftestControlKind,
  fixtureSrc: string,
  timeoutMs: number,
): Promise<SelftestControlResult> {
  const expected: 'pass' | 'fail' = kind === 'pass' ? 'pass' : 'fail';
  const resolvedSrc = path.resolve(fixtureSrc);
  if (!fs.existsSync(resolvedSrc)) {
    return {
      kind, fixture: fixtureSrc, expected, observed: 'inconclusive', ok: false, stale: false,
      exit_code: null, signal: null, timed_out: false, reason: `missing_fixture: ${fixtureSrc}`,
      duration_ms: 0, stdout_tail: '', stderr_tail: '',
    };
  }
  const attemptRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-selftest-'));
  try {
    const srcStat = fs.statSync(resolvedSrc);
    const fixtureCopy = srcStat.isDirectory()
      ? path.join(attemptRoot, 'fixture')
      : path.join(attemptRoot, 'fixture', path.basename(resolvedSrc));
    fs.mkdirSync(path.dirname(fixtureCopy), { recursive: true });
    fs.cpSync(resolvedSrc, fixtureCopy, { recursive: true });

    let scoreCheck: { path: string; preExists: boolean; preSha256: string | null; backdatedMs: number } | null = null;
    if (opts.scoreFile) {
      if (path.isAbsolute(opts.scoreFile) || opts.scoreFile.split(/[\\/]/).includes('..')) {
        return {
          kind, fixture: fixtureSrc, expected, observed: 'inconclusive', ok: false, stale: false,
          exit_code: null, signal: null, timed_out: false, reason: `invalid_score_path: ${opts.scoreFile}`,
          duration_ms: 0, stdout_tail: '', stderr_tail: '',
        };
      }
      const usesScorePh = opts.grader.includes(SELFTEST_SCORE_PLACEHOLDER);
      const scorePath = usesScorePh
        ? path.join(attemptRoot, 'out', opts.scoreFile)
        : srcStat.isDirectory()
          ? path.join(fixtureCopy, opts.scoreFile)
          : path.join(attemptRoot, 'work', opts.scoreFile);
      fs.mkdirSync(path.dirname(scorePath), { recursive: true });
      let preExists = false;
      let preSha256: string | null = null;
      const backdatedMs = Date.now() - 10_000;
      if (fs.existsSync(scorePath) && fs.statSync(scorePath).isFile()) {
        preExists = true;
        preSha256 = sha256Buf(fs.readFileSync(scorePath));
        const past = new Date(backdatedMs);
        fs.utimesSync(scorePath, past, past);
      }
      scoreCheck = { path: scorePath, preExists, preSha256, backdatedMs };
    }

    const usesFixturePh = opts.grader.includes(SELFTEST_FIXTURE_PLACEHOLDER);
    const command = opts.grader
      .split(SELFTEST_FIXTURE_PLACEHOLDER).join('"$GSTACK_SELFTEST_FIXTURE"')
      .split(SELFTEST_SCORE_PLACEHOLDER).join('"$GSTACK_SELFTEST_SCORE"');
    const cwd = opts.cwd ? path.resolve(opts.cwd) : (srcStat.isDirectory() && !usesFixturePh ? fixtureCopy : process.cwd());
    const env = buildKeylessEnv(attemptRoot, fixtureCopy, scoreCheck?.path ?? null, opts.parentEnv);
    const raw = await spawnGraderProcess(command, cwd, env, timeoutMs);
    return classifyControlRun(kind, fixtureSrc, raw, scoreCheck, opts.jsonOutput === true);
  } finally {
    fs.rmSync(attemptRoot, { recursive: true, force: true });
  }
}

/** Run keyless grader selftest against known-gold (--pass) and known-broken (--broken) fixtures. */
export async function runGraderSelftest(opts: SelftestOptions): Promise<SelftestResult> {
  const start = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SELFTEST_TIMEOUT_MS;
  const order: SelftestOrder = opts.order ?? 'pass-first';
  let lockManifestSha: string | null = null;
  if (opts.lockPath) {
    const v = verifyGraderLock({ lock: opts.lockPath });
    if (!v.ok || !v.manifest_sha256) {
      const detail = v.violations.map(x => `${x.kind}(${x.path}): ${x.detail}`).join('; ') || v.status;
      return {
        schema_version: 1, kind: 'gstack-eval-selftest', status: 'fail', ok: false, keyless: true,
        grader: opts.grader, grader_lock_manifest_sha256: null, order, timeout_ms: timeoutMs,
        duration_ms: Date.now() - start, reason: `grader_lock_invalid: ${detail}`, controls: [],
      };
    }
    lockManifestSha = v.manifest_sha256;
  }
  const passList: Array<[SelftestControlKind, string]> = opts.passFixtures.map(f => ['pass', f]);
  const brokenList: Array<[SelftestControlKind, string]> = opts.brokenFixtures.map(f => ['broken', f]);
  const schedule = order === 'broken-first'
    ? [...brokenList, ...passList]
    : order === 'both'
      ? [...passList, ...brokenList, ...brokenList, ...passList]
      : [...passList, ...brokenList];

  const controls: SelftestControlResult[] = [];
  for (const [kind, fixture] of schedule) {
    controls.push(await runSingleControl(opts, kind, fixture, timeoutMs));
  }
  const stale = controls.find(c => c.stale);
  const inc = controls.find(c => c.observed === 'inconclusive');
  const failed = controls.find(c => !c.ok);
  let status: SelftestStatus = 'pass';
  let reason: string | null = null;
  if (stale) { status = 'fail'; reason = `${stale.kind}(${stale.fixture}): ${stale.reason}`; }
  else if (inc) { status = 'inconclusive'; reason = `${inc.kind}(${inc.fixture}): ${inc.reason}`; }
  else if (failed) { status = 'fail'; reason = `${failed.kind}(${failed.fixture}): ${failed.reason}`; }
  return {
    schema_version: 1, kind: 'gstack-eval-selftest', status, ok: status === 'pass', keyless: true,
    grader: opts.grader, grader_lock_manifest_sha256: lockManifestSha, order, timeout_ms: timeoutMs,
    duration_ms: Date.now() - start, reason, controls,
  };
}

export function renderSelftest(r: SelftestResult): string {
  const lines = r.controls.map(c =>
    `SELFTEST_CONTROL: kind=${c.kind} fixture=${c.fixture} expected=${c.expected} observed=${c.observed} ok=${c.ok ? 'yes' : 'no'} exit=${c.exit_code ?? 'null'}${c.reason ? ` reason=${c.reason}` : ''} ms=${c.duration_ms}`,
  );
  const passed = r.controls.filter(c => c.ok).length;
  lines.push(`SELFTEST: status=${r.status} passed=${passed}/${r.controls.length} keyless=yes order=${r.order} ms=${r.duration_ms}${r.reason ? ` reason=${JSON.stringify(r.reason)}` : ''}`);
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// 2. Preregistration gate-integrity check (grandfathered before 2026-12-09)
// ---------------------------------------------------------------------------
export interface GateIntegrityIssue {
  check: 'selftest' | 'aa-noise';
  code: 'EVAL_SELFTEST_FAILED' | 'EVAL_AA_FAILED';
  message: string;
}

export interface GateIntegrityCheck {
  ok: boolean;
  required: boolean;
  grandfathered: boolean;
  selftest: string | null;
  aa_noise: string | null;
  errors: GateIntegrityIssue[];
  warnings: GateIntegrityIssue[];
}

function extractKeys(bodies: Array<string[] | null | undefined>): Record<string, string> {
  const kv: Record<string, string> = {};
  for (const body of bodies) {
    for (const line of body ?? []) {
      const m = /^\s*(?:[-*]\s+)?([a-z][a-z-]*):(.*)$/i.exec(line);
      if (m) kv[m[1]!.toLowerCase()] = m[2]!.trim().replace(/^`(.*)`$/, '$1');
    }
  }
  return kv;
}

const isFilled = (v: string | undefined) => v !== undefined && !PLACEHOLDER_VALUE.test(v.trim()) && !/^<.*>$/.test(v.trim());

function validateSelftestReceipt(
  file: string,
  readRun: ReadRun,
  expectedLockSha: string | null = null,
): string | null {
  const text = readRun(file);
  if (text === null) return `selftest: ${file} is not a readable file beside the plan`;
  let row: Record<string, unknown> | null = null;
  try { row = JSON.parse(text); } catch { row = null; }
  if (!row || typeof row !== 'object' || row.kind !== 'gstack-eval-selftest') {
    return `selftest: ${file} is not a gstack-eval-selftest receipt JSON`;
  }
  if (row.keyless !== true) return `selftest: ${file} must be keyless (keyless: true)`;
  if (row.status !== 'pass') return `selftest: ${file} has status ${String(row.status)} (must be pass)`;
  if (!Array.isArray(row.controls) || !row.controls.some((c: any) => c?.kind === 'pass') || !row.controls.some((c: any) => c?.kind === 'broken')) {
    return `selftest: ${file} must include at least one pass and one broken control`;
  }
  if (expectedLockSha !== null && row.grader_lock_manifest_sha256 !== expectedLockSha) {
    return `selftest: ${file} grader_lock_manifest_sha256 (${String(row.grader_lock_manifest_sha256 ?? 'missing')}) does not match grader-lock manifest ${expectedLockSha}`;
  }
  return null;
}

const isPosNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function validateAANoiseReceipt(file: string, readRun: ReadRun): string | null {
  const text = readRun(file);
  if (text === null) return `aa-noise: ${file} is not a readable file beside the plan`;
  let row: Record<string, unknown> | null = null;
  try { row = JSON.parse(text); } catch { row = null; }
  if (!row || typeof row !== 'object' || row.kind !== 'gstack-eval-aa-noise') {
    return `aa-noise: ${file} is not a gstack-eval-aa-noise receipt JSON`;
  }
  if (row.mode !== 'microbenchmark' && row.mode !== 'sessions') {
    return `aa-noise: ${file} has invalid mode ${String(row.mode)} (expected microbenchmark or sessions)`;
  }
  if (row.status !== 'pass') return `aa-noise: ${file} has status ${String(row.status)} (must be pass)`;
  if (!isPosNum(row.mdd) && !isPosNum(row.mdd_pct)) {
    return `aa-noise: ${file} must declare a positive mdd or mdd_pct`;
  }
  if (typeof row.p_value !== 'number' || !Number.isFinite(row.p_value) || row.p_value < 0 || row.p_value > 1) {
    return `aa-noise: ${file} has non-finite or out-of-range p_value`;
  }
  if (typeof row.noise_floor !== 'number' || !Number.isFinite(row.noise_floor) || row.noise_floor < 0) {
    return `aa-noise: ${file} has non-finite or negative noise_floor`;
  }
  const hasPairs = typeof row.n_pairs === 'number' && Number.isFinite(row.n_pairs) && row.n_pairs >= 2;
  const hasArms = typeof row.n_a1 === 'number' && Number.isFinite(row.n_a1) && row.n_a1 >= 2
    && typeof row.n_a2 === 'number' && Number.isFinite(row.n_a2) && row.n_a2 >= 2;
  if (!hasPairs && !hasArms) {
    return `aa-noise: ${file} has insufficient sample size (need at least 2 pairs or 2 per arm)`;
  }
  return null;
}

function readExpectedLockManifestSha(file: string, readRun: ReadRun): { sha: string } | { error: string } {
  const text = readRun(file);
  if (text === null) return { error: `grader-lock: ${file} is not a readable file beside the plan` };
  let row: Record<string, unknown> | null = null;
  try { row = JSON.parse(text); } catch { row = null; }
  if (!row || typeof row !== 'object' || row.kind !== 'gstack-eval-grader-lock' || typeof row.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(row.manifest_sha256)) {
    return { error: `grader-lock: ${file} is not a valid gstack-eval-grader-lock manifest JSON` };
  }
  return { sha: row.manifest_sha256 };
}

/** Check selftest and A/A noise-floor declarations on a preregistration (grandfathered before GATE_INTEGRITY_CHECKS_SINCE). */
export function checkGateIntegrity(opts: {
  paid: number | null;
  frozen: string | null;
  stage0: string[] | null;
  gateIntegrity: string[] | null;
  readRun?: ReadRun;
}): GateIntegrityCheck {
  const kv = extractKeys([opts.stage0, opts.gateIntegrity]);
  const selftestVal = kv.selftest ?? null;
  const aaVal = kv['aa-noise'] ?? null;
  const lockVal = kv['grader-lock'] ?? null;
  const required = opts.paid !== null && opts.paid >= STAGE0_MIN_PAID_USD;
  const grandfathered = gateIntegrityGrandfathered(opts.frozen);
  const issues: GateIntegrityIssue[] = [];

  let expectedLockSha: string | null = null;
  if (isFilled(lockVal ?? undefined) && opts.readRun) {
    const lockRes = readExpectedLockManifestSha(lockVal!, opts.readRun);
    if ('error' in lockRes) issues.push({ check: 'selftest', code: 'EVAL_SELFTEST_FAILED', message: lockRes.error });
    else expectedLockSha = lockRes.sha;
  }

  if (required || selftestVal !== null) {
    if (!isFilled(selftestVal ?? undefined)) {
      issues.push({ check: 'selftest', code: 'EVAL_SELFTEST_FAILED', message: 'selftest: missing keyless grader selftest receipt (run `gstack-eval-plan selftest --out <file>`)' });
    } else if (opts.readRun) {
      const err = validateSelftestReceipt(selftestVal!, opts.readRun, expectedLockSha);
      if (err) issues.push({ check: 'selftest', code: 'EVAL_SELFTEST_FAILED', message: err });
    }
  }
  if (required || aaVal !== null) {
    if (!isFilled(aaVal ?? undefined)) {
      issues.push({ check: 'aa-noise', code: 'EVAL_AA_FAILED', message: 'aa-noise: missing A/A noise-floor receipt (run `gstack-eval-plan aa-noise --out <file>`)' });
    } else if (opts.readRun) {
      const err = validateAANoiseReceipt(aaVal!, opts.readRun);
      if (err) issues.push({ check: 'aa-noise', code: 'EVAL_AA_FAILED', message: err });
    }
  }

  const warnOnly = grandfathered;
  return {
    ok: warnOnly || issues.length === 0,
    required,
    grandfathered,
    selftest: isFilled(selftestVal ?? undefined) ? selftestVal : null,
    aa_noise: isFilled(aaVal ?? undefined) ? aaVal : null,
    errors: warnOnly ? [] : issues,
    warnings: warnOnly ? issues : [],
  };
}
