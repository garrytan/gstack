/**
 * breaker — fail-closed universal GSTACK_DRY_RUN side-effect gate and hard
 * retry / iteration / spend / deadline circuit breaker.
 *
 * State lives atomically (temp + rename, 0600) under:
 *   <resolveStateRoot()>/breakers/<run-id>.json
 * Blocked dry-run intents append JSONL (0600) under:
 *   <resolveStateRoot()>/breakers/dry-run.jsonl
 *
 * Exit codes:
 *   0  ok / allowed / clear
 *   2  usage or invalid input
 *   3  circuit breaker tripped (fail-closed until explicit reset)
 *   78 side effect blocked by GSTACK_DRY_RUN=1 (never mistaken for success)
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveConvergencePolicy } from './review-convergence-bridge';
import { resolveStateRoot, type StateRootEnv } from './state-root';

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_BREAKER_TRIPPED = 3;
export const EXIT_DRY_RUN_BLOCKED = 78;
export const DRY_RUN_EXIT = EXIT_DRY_RUN_BLOCKED;

export const BREAKER_COUNTER_KINDS = ['ci-retry', 'fix-round', 'mutation'] as const;
export const BREAKER_RECORD_KINDS = ['ci-retry', 'fix-round', 'mutation', 'spend'] as const;
export const BREAKER_TRIP_KINDS = ['ci-retry', 'fix-round', 'mutation', 'spend', 'deadline', 'manual', 'corrupt'] as const;

export type BreakerCounterKind = (typeof BREAKER_COUNTER_KINDS)[number];
export type BreakerRecordKind = (typeof BREAKER_RECORD_KINDS)[number];
export type BreakerTripKind = (typeof BREAKER_TRIP_KINDS)[number];
export type BreakerEnv = StateRootEnv;

export interface BreakerCaps {
  maxCiRetries: number; maxFixRounds: number | null; maxMutations: number;
  maxSpendUsd: number | null; deadlineEpoch: number | null;
}
export interface BreakerCounts { ciRetries: number; fixRounds: number; mutations: number; spendUsd: number }
export interface BreakerTrip { kind: BreakerTripKind; count: number; max: number; reason: string; trippedAt: string }
export interface BreakerHistoryEntry { ts: string; kind: BreakerTripKind; costUsd?: number; reason?: string }
export interface BreakerState {
  version: 1; runId: string; createdAt: string; updatedAt: string;
  caps: BreakerCaps; counts: BreakerCounts; tripped: BreakerTrip | null; history: BreakerHistoryEntry[];
}
export interface GuardSideEffectOptions {
  env?: BreakerEnv; recordLog?: boolean; logPath?: string; reason?: string;
  detail?: Record<string, unknown>; print?: boolean; stdout?: (line: string) => void; throwOnBlock?: boolean;
}
export interface GuardSideEffectResult {
  blocked: boolean; dryRun: boolean; action: string; target: string;
  exitCode: number; line: string; logPath?: string; logError?: string;
}
export interface InitBreakerOptions {
  runId: string; maxCiRetries?: number; maxFixRounds?: number | null; maxMutations?: number;
  maxSpendUsd?: number | null; deadlineEpoch?: number | null; env?: BreakerEnv; nowMs?: number;
}
export interface RecordBreakerOptions {
  runId: string; kind: BreakerRecordKind; costUsd?: number; reason?: string; env?: BreakerEnv; nowMs?: number;
}
export interface TripBreakerOptions {
  runId: string; kind?: Exclude<BreakerTripKind, 'corrupt'>; reason?: string; env?: BreakerEnv; nowMs?: number;
}
export interface CheckBreakerOptions {
  runId: string; env?: BreakerEnv; nowMs?: number; allowDryRun?: boolean; action?: string; target?: string;
}
export interface StatusBreakerOptions { runId: string; env?: BreakerEnv; nowMs?: number }
export interface ResetBreakerOptions { runId: string; deleteFile?: boolean; env?: BreakerEnv; nowMs?: number }
export interface BreakerEvalResult {
  ok: boolean; tripped: boolean; dryRunBlocked: boolean; exitCode: number;
  line: string; state: BreakerState | null; statePath: string; dryRun?: GuardSideEffectResult;
}
export interface BreakerStatusResult {
  ok: boolean; exitCode: number; runId: string; exists: boolean; corrupt: boolean; corruptReason?: string;
  statePath: string; tripped: boolean; trip: BreakerTrip | null; caps: BreakerCaps; counts: BreakerCounts;
  effectiveDeadlineEpoch: number | null; deadlineExpired: boolean; dryRun: boolean;
  createdAt: string | null; updatedAt: string | null; historyCount: number;
}

export const DEFAULT_BREAKER_CAPS: Readonly<BreakerCaps> = {
  maxCiRetries: 3, maxFixRounds: null, maxMutations: 20, maxSpendUsd: null, deadlineEpoch: null,
};

export function defaultMaxFixRounds(env: BreakerEnv = process.env): number | null {
  return resolveConvergencePolicy(env).defaultMaxFixRounds;
}

function effectiveMaxFixRounds(capsMaxFixRounds: number | null, env: BreakerEnv): number | null {
  const policyCap = resolveConvergencePolicy(env).defaultMaxFixRounds;
  if (capsMaxFixRounds !== null && policyCap !== null) return Math.min(capsMaxFixRounds, policyCap);
  return capsMaxFixRounds ?? policyCap;
}

const MAX_HISTORY = 100;
const LOCK_BUDGET_MS = 2_500;
const LOCK_STALE_MS = 10_000;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class BreakerUsageError extends Error {
  readonly exitCode = EXIT_USAGE;
  constructor(message: string) { super(message); this.name = 'BreakerUsageError'; }
}

export class DryRunBlockedError extends Error {
  readonly exitCode = EXIT_DRY_RUN_BLOCKED;
  readonly result: GuardSideEffectResult;
  constructor(result: GuardSideEffectResult) { super(result.line); this.name = 'DryRunBlockedError'; this.result = result; }
}

const sanitizeToken = (v: string, fallback: string) => v.replace(/[\x00-\x1f\x7f\s]+/g, '_').replace(/^_+|_+$/g, '') || fallback;
const sanitizeReason = (v: string) => v.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
const SPEND_EPSILON = 1e-12;
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const formatUsd = (v: number) => (v === 0 ? 0 : Number(v.toPrecision(12)));

function assertNonNegInt(value: number, label: string): number {
  if (!isNonNegInt(value)) throw new BreakerUsageError(`${label} must be a non-negative integer`);
  return value;
}

function assertNonNegFinite(value: number, label: string): number {
  if (!isNonNegFinite(value)) throw new BreakerUsageError(`${label} must be a non-negative finite number`);
  return value;
}

export function parseDeadlineEpoch(raw: string | undefined, env?: BreakerEnv): number | null {
  if (env?.GSTACK_TIME_BUDGET?.trim().toLowerCase() === 'off') return null;
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[1-9]\d{0,10}$/.test(trimmed)) {
    throw new BreakerUsageError(`Invalid GSTACK_DEADLINE_EPOCH: ${JSON.stringify(raw)} (expected Unix epoch seconds, 1-11 digits)`);
  }
  const epoch = Number(trimmed);
  if (!Number.isSafeInteger(epoch) || epoch <= 0) {
    throw new BreakerUsageError(`Invalid GSTACK_DEADLINE_EPOCH: ${JSON.stringify(raw)}`);
  }
  return epoch;
}

function safeEnvDeadline(env: BreakerEnv): number | null {
  try { return parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env); } catch { return null; }
}

export function validateRunId(runId: string): string {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId) || runId.includes('..')) {
    throw new BreakerUsageError(`Invalid run id ${JSON.stringify(runId)}: must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ without ".."`);
  }
  return runId;
}

export function isDryRun(env: BreakerEnv = process.env): boolean {
  const value = env.GSTACK_DRY_RUN?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function breakersDir(env: BreakerEnv = process.env): string {
  return path.join(resolveStateRoot(env), 'breakers');
}

export function dryRunLogPath(env: BreakerEnv = process.env): string {
  return path.join(breakersDir(env), 'dry-run.jsonl');
}

export function breakerStatePath(runId: string, env: BreakerEnv = process.env): string {
  const safeId = validateRunId(runId);
  const dir = path.resolve(breakersDir(env));
  const resolved = path.resolve(dir, `${safeId}.json`);
  if (!resolved.startsWith(dir + path.sep)) throw new BreakerUsageError(`Run id escapes breakers directory: ${runId}`);
  return resolved;
}

function assertNotSymlink(filePath: string): void {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error(`Refusing symlink path: ${filePath}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlink(dir);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch { /* best-effort tighten */ }
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'; }
}

function readLockOwner(lockFile: string): { pid: number; token: string } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { pid?: unknown; token?: unknown };
    if (typeof parsed?.pid === 'number' && typeof parsed?.token === 'string') return { pid: parsed.pid, token: parsed.token };
  } catch { /* unreadable or missing */ }
  return null;
}

function tryReapDeadLock(lockFile: string): boolean {
  const reapGuard = `${lockFile}.reap`;
  try {
    const st = fs.lstatSync(lockFile);
    if (st.isSymbolicLink() || Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
    const owner = readLockOwner(lockFile);
    if (!owner || isPidAlive(owner.pid)) return false;
    const guardToken = randomBytes(8).toString('hex');
    const guardPayload = JSON.stringify({ pid: process.pid, token: guardToken, createdAt: Date.now() });
    try {
      fs.writeFileSync(reapGuard, guardPayload, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') { try { fs.chmodSync(reapGuard, 0o600); } catch { /* ignore */ } }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
      try {
        const gst = fs.lstatSync(reapGuard);
        const gOwner = readLockOwner(reapGuard);
        if (!gst.isSymbolicLink() && Date.now() - gst.mtimeMs > LOCK_STALE_MS && (!gOwner || !isPidAlive(gOwner.pid))) {
          fs.rmSync(reapGuard, { force: true });
        }
      } catch { /* ignore stale reap guard inspection */ }
      return false;
    }
    try {
      const st2 = fs.lstatSync(lockFile);
      if (st2.isSymbolicLink() || Date.now() - st2.mtimeMs <= LOCK_STALE_MS) return false;
      const owner2 = readLockOwner(lockFile);
      if (!owner2 || owner2.pid !== owner.pid || owner2.token !== owner.token || isPidAlive(owner2.pid)) return false;
      fs.unlinkSync(lockFile);
      return true;
    } finally {
      const gCur = readLockOwner(reapGuard);
      if (gCur && gCur.pid === process.pid && gCur.token === guardToken) {
        try { fs.rmSync(reapGuard, { force: true }); } catch { /* ignore cleanup */ }
      }
    }
  } catch {
    return false;
  }
}

function withFileLock<T>(targetFile: string, fn: () => T): T {
  ensurePrivateDir(path.dirname(targetFile));
  const lockFile = `${targetFile}.lock`;
  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  const deadline = Date.now() + LOCK_BUDGET_MS;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') { try { fs.chmodSync(lockFile, 0o600); } catch { /* ignore */ } }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      if (tryReapDeadLock(lockFile)) continue;
      if (Date.now() > deadline) throw new Error(`Breaker state is locked: ${lockFile}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally {
    const current = readLockOwner(lockFile);
    if (current && current.pid === process.pid && current.token === token) {
      try { fs.rmSync(lockFile, { force: true }); } catch { /* best-effort unlock */ }
    }
  }
}

function writeAtomicJson(filePath: string, data: BreakerState): void {
  ensurePrivateDir(path.dirname(filePath));
  assertNotSymlink(filePath);
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

function appendDryRunLog(logFile: string, entry: Record<string, unknown>, ownedDir: boolean): { ok: true } | { ok: false; error: string } {
  try {
    const parent = path.dirname(logFile);
    if (ownedDir) ensurePrivateDir(parent);
    else { fs.mkdirSync(parent, { recursive: true }); assertNotSymlink(parent); }
    assertNotSymlink(logFile);
    const existed = fs.existsSync(logFile);
    fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    if (!existed && process.platform !== 'win32') fs.chmodSync(logFile, 0o600);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) };
  }
}

export function guardSideEffect(action: string, target: string, opts: GuardSideEffectOptions = {}): GuardSideEffectResult {
  const env = opts.env ?? process.env;
  const safeAction = sanitizeToken(action, 'side-effect');
  const safeTarget = sanitizeToken(target, 'unknown');
  if (!isDryRun(env)) {
    return { blocked: false, dryRun: false, action: safeAction, target: safeTarget, exitCode: EXIT_OK, line: '' };
  }
  const safeReason = opts.reason ? sanitizeReason(opts.reason) : '';
  const line = safeReason
    ? `DRY_RUN_BLOCKED: action=${safeAction} target=${safeTarget} reason=${safeReason}`
    : `DRY_RUN_BLOCKED: action=${safeAction} target=${safeTarget}`;
  let recordedPath: string | undefined;
  let logError: string | undefined;
  if (opts.recordLog !== false) {
    const ownedDir = opts.logPath === undefined;
    const targetLog = opts.logPath ?? dryRunLogPath(env);
    const logged = appendDryRunLog(targetLog, {
      ts: new Date().toISOString(), action: safeAction, target: safeTarget,
      ...(safeReason ? { reason: safeReason } : {}), ...(opts.detail ? { detail: opts.detail } : {}),
    }, ownedDir);
    if (logged.ok) recordedPath = targetLog; else logError = logged.error;
  }
  if (opts.print !== false) (opts.stdout ?? ((s: string) => process.stdout.write(`${s}\n`)))(line);
  const result: GuardSideEffectResult = {
    blocked: true, dryRun: true, action: safeAction, target: safeTarget, exitCode: EXIT_DRY_RUN_BLOCKED, line,
    ...(recordedPath ? { logPath: recordedPath } : {}), ...(logError ? { logError } : {}),
  };
  if (opts.throwOnBlock) throw new DryRunBlockedError(result);
  return result;
}

function defaultState(runId: string, nowIso: string, caps: Partial<BreakerCaps> = {}, env: BreakerEnv = process.env): BreakerState {
  return {
    version: 1, runId, createdAt: nowIso, updatedAt: nowIso,
    caps: {
      maxCiRetries: caps.maxCiRetries ?? DEFAULT_BREAKER_CAPS.maxCiRetries,
      maxFixRounds: caps.maxFixRounds !== undefined ? caps.maxFixRounds : defaultMaxFixRounds(env),
      maxMutations: caps.maxMutations ?? DEFAULT_BREAKER_CAPS.maxMutations,
      maxSpendUsd: caps.maxSpendUsd ?? DEFAULT_BREAKER_CAPS.maxSpendUsd,
      deadlineEpoch: caps.deadlineEpoch ?? DEFAULT_BREAKER_CAPS.deadlineEpoch,
    },
    counts: { ciRetries: 0, fixRounds: 0, mutations: 0, spendUsd: 0 },
    tripped: null,
    history: [],
  };
}

type ReadStateResult = { kind: 'missing' } | { kind: 'ok'; state: BreakerState } | { kind: 'corrupt'; reason: string };

function isValidState(raw: unknown, expectedRunId: string): raw is BreakerState {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  if (s.version !== 1 || s.runId !== expectedRunId || typeof s.createdAt !== 'string' || typeof s.updatedAt !== 'string') return false;
  if (!s.caps || typeof s.caps !== 'object' || !s.counts || typeof s.counts !== 'object' || !Array.isArray(s.history)) return false;
  const caps = s.caps as Record<string, unknown>;
  const counts = s.counts as Record<string, unknown>;
  if (!isNonNegInt(caps.maxCiRetries) || (caps.maxFixRounds !== null && !isNonNegInt(caps.maxFixRounds)) || !isNonNegInt(caps.maxMutations)) return false;
  if (caps.maxSpendUsd !== null && !isNonNegFinite(caps.maxSpendUsd)) return false;
  if (caps.deadlineEpoch !== null && (!isNonNegInt(caps.deadlineEpoch) || caps.deadlineEpoch <= 0)) return false;
  if (!isNonNegInt(counts.ciRetries) || !isNonNegInt(counts.fixRounds) || !isNonNegInt(counts.mutations) || !isNonNegFinite(counts.spendUsd)) return false;
  if (s.tripped !== null) {
    if (!s.tripped || typeof s.tripped !== 'object') return false;
    const t = s.tripped as Record<string, unknown>;
    if (typeof t.kind !== 'string' || !(BREAKER_TRIP_KINDS as readonly string[]).includes(t.kind)) return false;
    if (typeof t.count !== 'number' || !Number.isFinite(t.count) || typeof t.max !== 'number' || !Number.isFinite(t.max)) return false;
    if (typeof t.reason !== 'string' || typeof t.trippedAt !== 'string') return false;
  }
  return true;
}

function readState(filePath: string, runId: string): ReadStateResult {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) return { kind: 'corrupt', reason: 'breaker state file is a symlink' };
    if (!st.isFile()) return { kind: 'corrupt', reason: 'breaker state path is not a regular file' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'corrupt', reason: `cannot stat breaker state: ${(error as Error)?.message ?? error}` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!isValidState(parsed, runId)) return { kind: 'corrupt', reason: 'breaker state failed schema validation' };
    return { kind: 'ok', state: parsed };
  } catch (error) {
    return { kind: 'corrupt', reason: `invalid breaker JSON: ${(error as Error)?.message ?? error}` };
  }
}

function effectiveDeadline(capsDeadline: number | null, env: BreakerEnv, lenientEnv = false): number | null {
  const envDeadline = lenientEnv ? safeEnvDeadline(env) : parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env);
  if (capsDeadline !== null && envDeadline !== null) return Math.min(capsDeadline, envDeadline);
  return capsDeadline ?? envDeadline;
}

function evaluateLimits(state: BreakerState, env: BreakerEnv, nowMs: number, customReason?: string): BreakerTrip | null {
  if (state.tripped) return state.tripped;
  const trippedAt = new Date(nowMs).toISOString();
  const nowEpoch = Math.floor(nowMs / 1000);
  const deadline = effectiveDeadline(state.caps.deadlineEpoch, env);
  if (deadline !== null && nowEpoch >= deadline) {
    return { kind: 'deadline', count: nowEpoch, max: deadline, reason: sanitizeReason(customReason || `deadline expired (GSTACK_DEADLINE_EPOCH=${deadline})`), trippedAt };
  }
  if (state.counts.ciRetries > state.caps.maxCiRetries) {
    return { kind: 'ci-retry', count: state.counts.ciRetries, max: state.caps.maxCiRetries, reason: sanitizeReason(customReason || 'CI retry cap exceeded'), trippedAt };
  }
  const maxFixRounds = effectiveMaxFixRounds(state.caps.maxFixRounds, env);
  if (maxFixRounds !== null && state.counts.fixRounds > maxFixRounds) {
    return { kind: 'fix-round', count: state.counts.fixRounds, max: maxFixRounds, reason: sanitizeReason(customReason || 'fix round cap exceeded'), trippedAt };
  }
  if (state.counts.mutations > state.caps.maxMutations) {
    return { kind: 'mutation', count: state.counts.mutations, max: state.caps.maxMutations, reason: sanitizeReason(customReason || 'mutation cap exceeded'), trippedAt };
  }
  if (state.caps.maxSpendUsd !== null) {
    const overSpend = state.caps.maxSpendUsd === 0
      ? state.counts.spendUsd > 0
      : state.counts.spendUsd > state.caps.maxSpendUsd + SPEND_EPSILON;
    if (overSpend) {
      return { kind: 'spend', count: formatUsd(state.counts.spendUsd), max: state.caps.maxSpendUsd, reason: sanitizeReason(customReason || 'spend cap exceeded'), trippedAt };
    }
  }
  return null;
}

export function formatTrippedLine(trip: BreakerTrip): string {
  return `BREAKER_TRIPPED: kind=${trip.kind} count=${trip.count}/${trip.max} reason=${sanitizeReason(trip.reason)}`;
}

export function formatOkLine(state: BreakerState, env: BreakerEnv, initialized = false): string {
  const parts = [
    'BREAKER: ok', `run=${state.runId}`, ...(initialized ? ['initialized=true'] : []),
    `ci_retry=${state.counts.ciRetries}/${state.caps.maxCiRetries}`,
    `fix_round=${state.counts.fixRounds}/${effectiveMaxFixRounds(state.caps.maxFixRounds, env) ?? 'unbounded'}`,
    `mutation=${state.counts.mutations}/${state.caps.maxMutations}`,
  ];
  if (state.caps.maxSpendUsd !== null) parts.push(`spend=${formatUsd(state.counts.spendUsd)}/${state.caps.maxSpendUsd}`);
  const deadline = effectiveDeadline(state.caps.deadlineEpoch, env);
  if (deadline !== null) parts.push(`deadline=${deadline}`);
  return parts.join(' ');
}

function trippedResult(trip: BreakerTrip, state: BreakerState | null, statePath: string): BreakerEvalResult {
  return { ok: false, tripped: true, dryRunBlocked: false, exitCode: EXIT_BREAKER_TRIPPED, line: formatTrippedLine(trip), state, statePath };
}

function okResult(state: BreakerState, env: BreakerEnv, statePath: string, initialized = false): BreakerEvalResult {
  return { ok: true, tripped: false, dryRunBlocked: false, exitCode: EXIT_OK, line: formatOkLine(state, env, initialized), state, statePath };
}

function corruptResult(statePath: string, reason: string): BreakerEvalResult {
  return trippedResult({ kind: 'corrupt', count: 1, max: 0, reason: `${reason}; run reset`, trippedAt: new Date().toISOString() }, null, statePath);
}

export function initBreaker(opts: InitBreakerOptions): BreakerEvalResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env);
  let explicitDeadline: number | null | undefined;
  if (opts.deadlineEpoch !== undefined) {
    if (opts.deadlineEpoch === null) explicitDeadline = null;
    else {
      const d = assertNonNegInt(opts.deadlineEpoch, 'deadlineEpoch');
      if (d <= 0 || d > 99_999_999_999) throw new BreakerUsageError('deadlineEpoch must be Unix epoch seconds (1-11 digits)');
      explicitDeadline = d;
    }
  }
  const nextCi = opts.maxCiRetries !== undefined ? assertNonNegInt(opts.maxCiRetries, 'maxCiRetries') : undefined;
  const nextFix = opts.maxFixRounds !== undefined
    ? (opts.maxFixRounds === null ? null : assertNonNegInt(opts.maxFixRounds, 'maxFixRounds'))
    : undefined;
  const nextMut = opts.maxMutations !== undefined ? assertNonNegInt(opts.maxMutations, 'maxMutations') : undefined;
  const nextSpend = opts.maxSpendUsd !== undefined
    ? (opts.maxSpendUsd === null ? null : assertNonNegFinite(opts.maxSpendUsd, 'maxSpendUsd'))
    : undefined;
  const filePath = breakerStatePath(runId, env);

  return withFileLock(filePath, () => {
    const existing = readState(filePath, runId);
    if (existing.kind === 'corrupt') return corruptResult(filePath, existing.reason);
    if (existing.kind === 'ok') {
      const state = existing.state;
      if (state.tripped) return trippedResult(state.tripped, state, filePath);
      state.caps = {
        maxCiRetries: nextCi ?? state.caps.maxCiRetries,
        maxFixRounds: nextFix !== undefined ? nextFix : state.caps.maxFixRounds,
        maxMutations: nextMut ?? state.caps.maxMutations,
        maxSpendUsd: nextSpend !== undefined ? nextSpend : state.caps.maxSpendUsd,
        deadlineEpoch: explicitDeadline !== undefined ? explicitDeadline : state.caps.deadlineEpoch,
      };
      state.updatedAt = nowIso;
      const trip = evaluateLimits(state, env, nowMs);
      if (trip) {
        state.tripped = trip;
        writeAtomicJson(filePath, state);
        return trippedResult(trip, state, filePath);
      }
      writeAtomicJson(filePath, state);
      return okResult(state, env, filePath, false);
    }
    const state = defaultState(runId, nowIso, {
      maxCiRetries: nextCi ?? DEFAULT_BREAKER_CAPS.maxCiRetries,
      maxFixRounds: nextFix !== undefined ? nextFix : defaultMaxFixRounds(env),
      maxMutations: nextMut ?? DEFAULT_BREAKER_CAPS.maxMutations,
      maxSpendUsd: nextSpend !== undefined ? nextSpend : null,
      deadlineEpoch: explicitDeadline !== undefined ? explicitDeadline : null,
    }, env);
    const trip = evaluateLimits(state, env, nowMs);
    if (trip) {
      state.tripped = trip;
      writeAtomicJson(filePath, state);
      return trippedResult(trip, state, filePath);
    }
    writeAtomicJson(filePath, state);
    return okResult(state, env, filePath, true);
  });
}

export function recordBreaker(opts: RecordBreakerOptions): BreakerEvalResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (!(BREAKER_RECORD_KINDS as readonly string[]).includes(opts.kind)) {
    throw new BreakerUsageError(`Unknown record kind: ${opts.kind} (expected ${BREAKER_RECORD_KINDS.join('|')})`);
  }
  const costUsd = opts.costUsd !== undefined ? assertNonNegFinite(opts.costUsd, 'costUsd') : undefined;
  if (opts.kind === 'spend' && costUsd === undefined) throw new BreakerUsageError('record --kind spend requires --cost-usd <amount>');
  parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env);
  const filePath = breakerStatePath(runId, env);

  return withFileLock(filePath, () => {
    const existing = readState(filePath, runId);
    if (existing.kind === 'corrupt') return corruptResult(filePath, existing.reason);
    const state = existing.kind === 'ok' ? existing.state : defaultState(runId, nowIso, {}, env);
    if (state.tripped) return trippedResult(state.tripped, state, filePath);

    const preTrip = evaluateLimits(state, env, nowMs, opts.reason);
    if (preTrip) {
      state.tripped = preTrip;
      state.updatedAt = nowIso;
      writeAtomicJson(filePath, state);
      return trippedResult(preTrip, state, filePath);
    }

    if (opts.kind === 'ci-retry') state.counts.ciRetries += 1;
    else if (opts.kind === 'fix-round') state.counts.fixRounds += 1;
    else if (opts.kind === 'mutation') state.counts.mutations += 1;
    if (costUsd !== undefined) state.counts.spendUsd = state.counts.spendUsd + costUsd;

    state.history.push({ ts: nowIso, kind: opts.kind, ...(costUsd !== undefined ? { costUsd } : {}), ...(opts.reason ? { reason: sanitizeReason(opts.reason) } : {}) });
    if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);
    state.updatedAt = nowIso;

    const trip = evaluateLimits(state, env, nowMs, opts.reason);
    if (trip) state.tripped = trip;
    writeAtomicJson(filePath, state);
    return trip ? trippedResult(trip, state, filePath) : okResult(state, env, filePath);
  });
}

export function tripBreaker(opts: TripBreakerOptions): BreakerEvalResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const kind = opts.kind ?? 'manual';
  const rawKind: string = kind;
  if (!(BREAKER_TRIP_KINDS as readonly string[]).includes(rawKind) || rawKind === 'corrupt') {
    throw new BreakerUsageError(`Invalid trip kind: ${rawKind}`);
  }
  parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env);
  const filePath = breakerStatePath(runId, env);

  return withFileLock(filePath, () => {
    const existing = readState(filePath, runId);
    if (existing.kind === 'corrupt') return corruptResult(filePath, existing.reason);
    const state = existing.kind === 'ok' ? existing.state : defaultState(runId, nowIso, {}, env);
    if (!state.tripped) {
      const reason = sanitizeReason(opts.reason || 'manually tripped');
      state.tripped = { kind, count: 1, max: 0, reason, trippedAt: nowIso };
      state.history.push({ ts: nowIso, kind, reason });
      if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);
      state.updatedAt = nowIso;
      writeAtomicJson(filePath, state);
    }
    return trippedResult(state.tripped, state, filePath);
  });
}

export function checkBreaker(opts: CheckBreakerOptions): BreakerEvalResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  parseDeadlineEpoch(env.GSTACK_DEADLINE_EPOCH, env);
  const filePath = breakerStatePath(runId, env);

  const evalLocked = (): BreakerEvalResult => {
    const existing = readState(filePath, runId);
    if (existing.kind === 'corrupt') return corruptResult(filePath, existing.reason);
    const state = existing.kind === 'ok' ? existing.state : defaultState(runId, nowIso, {}, env);
    const trip = evaluateLimits(state, env, nowMs);
    if (trip) {
      if (!state.tripped) {
        state.tripped = trip;
        state.updatedAt = nowIso;
        writeAtomicJson(filePath, state);
      }
      return trippedResult(trip, state, filePath);
    }
    if (!opts.allowDryRun && isDryRun(env)) {
      const dry = guardSideEffect(opts.action ?? 'breaker-check', opts.target ?? `run:${runId}`, { env, print: false });
      return { ok: false, tripped: false, dryRunBlocked: true, exitCode: EXIT_DRY_RUN_BLOCKED, line: dry.line, state, statePath: filePath, dryRun: dry };
    }
    return okResult(state, env, filePath);
  };

  if (fs.existsSync(filePath)) return withFileLock(filePath, evalLocked);
  const probe = readState(filePath, runId);
  if (probe.kind === 'corrupt') return corruptResult(filePath, probe.reason);
  const temp = defaultState(runId, nowIso, {}, env);
  if (evaluateLimits(temp, env, nowMs)) return withFileLock(filePath, evalLocked);
  return evalLocked();
}

export function statusBreaker(opts: StatusBreakerOptions): BreakerStatusResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowEpoch = Math.floor(nowMs / 1000);
  const filePath = breakerStatePath(runId, env);
  const existing = readState(filePath, runId);
  const dryRun = isDryRun(env);
  if (existing.kind === 'corrupt') {
    const envDeadline = safeEnvDeadline(env);
    return {
      ok: false, exitCode: EXIT_BREAKER_TRIPPED, runId, exists: true, corrupt: true, corruptReason: existing.reason,
      statePath: filePath, tripped: true,
      trip: { kind: 'corrupt', count: 1, max: 0, reason: existing.reason, trippedAt: new Date(nowMs).toISOString() },
      caps: { ...DEFAULT_BREAKER_CAPS }, counts: { ciRetries: 0, fixRounds: 0, mutations: 0, spendUsd: 0 },
      effectiveDeadlineEpoch: envDeadline, deadlineExpired: envDeadline !== null && nowEpoch >= envDeadline,
      dryRun, createdAt: null, updatedAt: null, historyCount: 0,
    };
  }
  const exists = existing.kind === 'ok';
  const state = exists ? existing.state : defaultState(runId, new Date(nowMs).toISOString(), {}, env);
  const deadline = effectiveDeadline(state.caps.deadlineEpoch, env, true);
  const safeEnv = safeEnvDeadline(env) === null && env.GSTACK_DEADLINE_EPOCH?.trim() ? { ...env, GSTACK_DEADLINE_EPOCH: undefined } : env;
  const trip = state.tripped ?? evaluateLimits(state, safeEnv, nowMs);
  return {
    ok: true, exitCode: EXIT_OK, runId, exists, corrupt: false, statePath: filePath, tripped: trip !== null, trip,
    caps: { ...state.caps, maxFixRounds: effectiveMaxFixRounds(state.caps.maxFixRounds, safeEnv) }, counts: state.counts, effectiveDeadlineEpoch: deadline,
    deadlineExpired: deadline !== null && nowEpoch >= deadline, dryRun,
    createdAt: exists ? state.createdAt : null, updatedAt: exists ? state.updatedAt : null, historyCount: state.history.length,
  };
}

export function resetBreaker(opts: ResetBreakerOptions): BreakerEvalResult {
  const env = opts.env ?? process.env;
  const runId = validateRunId(opts.runId);
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const nowEpoch = Math.floor(nowMs / 1000);
  const filePath = breakerStatePath(runId, env);

  return withFileLock(filePath, () => {
    const existing = readState(filePath, runId);
    if (opts.deleteFile) {
      if (existing.kind !== 'missing') fs.rmSync(filePath, { force: true });
      return { ok: true, tripped: false, dryRunBlocked: false, exitCode: EXIT_OK, line: `BREAKER: reset run=${runId} deleted=true`, state: null, statePath: filePath };
    }
    const savedDeadline = existing.kind === 'ok' && existing.state.caps.deadlineEpoch !== null && existing.state.caps.deadlineEpoch > nowEpoch
      ? existing.state.caps.deadlineEpoch
      : null;
    const caps: BreakerCaps = existing.kind === 'ok'
      ? { ...existing.state.caps, maxFixRounds: effectiveMaxFixRounds(existing.state.caps.maxFixRounds, env), deadlineEpoch: savedDeadline }
      : { ...DEFAULT_BREAKER_CAPS, maxFixRounds: defaultMaxFixRounds(env) };
    if (existing.kind === 'corrupt') fs.rmSync(filePath, { force: true });
    const fresh = defaultState(runId, nowIso, caps, env);
    writeAtomicJson(filePath, fresh);
    return { ok: true, tripped: false, dryRunBlocked: false, exitCode: EXIT_OK, line: `BREAKER: reset run=${runId}`, state: fresh, statePath: filePath };
  });
}
