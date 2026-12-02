/**
 * spend-ledger — the minimal shared spend ledger (plan B2; E1 extends it).
 * One JSON file per run (`<out>/spend.json`), mutated only under a file lock
 * so concurrent workers never admit past the cap: `reserve` admits an attempt
 * only when `spent + reserved + next_estimate <= cap`; `settle` moves a
 * reservation to `spent` (or to `unknown`, kept at its reservation, when the
 * host dispatched the work and no price is known: host-subagent spend is
 * `unknown`, never zero); `release` drops a reservation that never ran.
 * Reservations are plain rows in the file, so a crash between reserve and
 * settle leaves the attempt reserved until someone settles or releases it;
 * nothing is forgotten on restart. Admission is an estimate: the price table
 * is incomplete and actual cost reconciles at settle time, which is why the
 * summary shows `worst_case` (spent + reserved + unknown) beside `spent`.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';

export interface Reservation { attempt: string; estimate_usd: number; at: string; label?: string }
export interface Settlement { attempt: string; usd: number | 'unknown'; reserved_usd: number; at: string; label?: string }
export interface SpendLedger {
  schema_version: 1;
  cap_usd: number | null;
  spent_usd: number;
  reserved: Reservation[];
  settled: Settlement[];
  released: Array<{ attempt: string; estimate_usd: number; at: string }>;
}
export interface SpendSummary {
  cap_usd: number | null; spent_usd: number; reserved_usd: number; unknown_usd: number; unknown_count: number;
  worst_case_usd: number; headroom_usd: number | null; open_attempts: string[];
}

export class SpendCapExceeded extends Error {
  code = 'SPEND_CAP_EXCEEDED' as const;
  constructor(public readonly detail: { cap_usd: number; spent_usd: number; reserved_usd: number; estimate_usd: number }) {
    super(`spent ${detail.spent_usd} + reserved ${detail.reserved_usd} + estimate ${detail.estimate_usd} > cap ${detail.cap_usd}`);
  }
}

const round = (n: number) => Math.round(n * 1e6) / 1e6;

export function emptyLedger(cap: number | null): SpendLedger {
  return { schema_version: 1, cap_usd: cap, spent_usd: 0, reserved: [], settled: [], released: [] };
}

export function readLedger(file: string, cap: number | null = null): SpendLedger {
  if (!fs.existsSync(file)) return emptyLedger(cap);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SpendLedger;
  if (parsed.schema_version !== 1) throw new Error(`${file}: schema_version ${parsed.schema_version} is not 1`);
  return parsed;
}

function writeLedger(file: string, ledger: SpendLedger): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

interface LockOwner { pid?: number; host?: string; at?: string; token?: string }
type LockSnapshot =
  | { kind: 'readable'; dev: bigint; ino: bigint; mtimeMs: number; raw: string; owner: LockOwner | null }
  | { kind: 'unreadable'; dev: bigint; ino: bigint; mtimeMs: number };

let posixFlockLib: { symbols: { flock: (fd: number, op: number) => number } } | undefined;
let winGuardLib: {
  symbols: {
    CreateFileW: (name: ReturnType<typeof ptr>, access: number, share: number, sec: null, disp: number, flags: number, tmpl: number) => bigint | number;
    CloseHandle: (handle: bigint | number) => number;
  };
} | undefined;

function getPosixFlock() {
  if (!posixFlockLib) {
    const libName = process.platform === 'darwin' ? 'libSystem.B.dylib' : 'libc.so.6';
    posixFlockLib = dlopen(libName, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  }
  return posixFlockLib.symbols.flock;
}

function getWinGuard() {
  if (!winGuardLib) {
    winGuardLib = dlopen('kernel32.dll', {
      CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    });
  }
  return winGuardLib.symbols;
}

function withReclaimGuard(lock: string, fn: () => boolean): boolean {
  const guard = `${lock}.guard`;
  if (process.platform === 'win32') {
    const win = getWinGuard();
    const name = Buffer.from(path.toNamespacedPath(guard) + '\0', 'utf16le');
    // GENERIC_READ | GENERIC_WRITE | DELETE (0xC0010000), exclusive share (0),
    // OPEN_ALWAYS (4), FILE_ATTRIBUTE_NORMAL | FILE_FLAG_DELETE_ON_CLOSE (0x04000080).
    const handle = win.CreateFileW(ptr(name), 0xc0010000, 0, null, 4, 0x04000080, 0);
    if (BigInt(handle) === 0xffffffffffffffffn || BigInt(handle) === 0n) return false;
    try { return fn(); } finally { win.CloseHandle(handle); }
  }
  const flock = getPosixFlock();
  let fd: number;
  try {
    fd = fs.openSync(guard, fs.constants.O_CREAT | fs.constants.O_RDWR, 0o600);
  } catch {
    return false;
  }
  if (flock(fd, 6 /* LOCK_EX | LOCK_NB */) !== 0) {
    try { fs.closeSync(fd); } catch {}
    return false;
  }
  let liveInode = false;
  try {
    const fst = fs.fstatSync(fd, { bigint: true });
    const lst = fs.lstatSync(guard, { bigint: true });
    liveInode = fst.dev === lst.dev && fst.ino === lst.ino;
  } catch {
    liveInode = false;
  }
  if (!liveInode) {
    try { fs.closeSync(fd); } catch {}
    return false;
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(guard); } catch {}
    try { fs.closeSync(fd); } catch {}
  }
}

function tryAcquireLink(lockPath: string, payload: string): boolean {
  const tmp = `${lockPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, payload);
    fs.linkSync(tmp, lockPath);
    return true;
  } catch (e: any) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function inspectLock(lockPath: string): LockSnapshot | null {
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(lockPath, { bigint: true });
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const mtimeMs = Number(st.mtimeNs / 1_000_000n);
  if (!st.isFile()) return { kind: 'unreadable', dev: st.dev, ino: st.ino, mtimeMs };
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    let owner: LockOwner | null = null;
    try { owner = JSON.parse(raw) as LockOwner; } catch {}
    return { kind: 'readable', dev: st.dev, ino: st.ino, mtimeMs, raw, owner };
  } catch (e: any) {
    if (e.code === 'ENOENT') return null;
    return { kind: 'unreadable', dev: st.dev, ino: st.ino, mtimeMs };
  }
}

function isLockStale(snap: LockSnapshot, staleMs: number): boolean {
  if (snap.kind === 'readable' && snap.owner) {
    const sameHost = snap.owner.host === os.hostname();
    if (sameHost && typeof snap.owner.pid === 'number') {
      try {
        process.kill(snap.owner.pid, 0);
        return false;
      } catch (k: any) {
        return k.code !== 'EPERM';
      }
    }
    const age = Date.now() - Date.parse(snap.owner.at ?? '');
    return Number.isFinite(age) && age > staleMs;
  }
  return Date.now() - snap.mtimeMs > staleMs;
}

function sameLockSnapshot(a: LockSnapshot, b: LockSnapshot): boolean {
  if (a.kind !== b.kind || a.dev !== b.dev || a.ino !== b.ino) return false;
  return a.kind === 'readable' && b.kind === 'readable' ? a.raw === b.raw : a.mtimeMs === b.mtimeMs;
}

function reclaimStaleLock(lock: string, staleMs: number): boolean {
  return withReclaimGuard(lock, () => {
    const first = inspectLock(lock);
    if (!first) return true;
    if (!isLockStale(first, staleMs)) return false;
    const second = inspectLock(lock);
    if (!second || !sameLockSnapshot(first, second)) return false;
    try {
      fs.unlinkSync(lock);
      return true;
    } catch (e: any) {
      return e.code === 'ENOENT';
    }
  });
}

/** Exclusive-create lock with OS-serialized stale-owner reclamation; holds for one mutation only. */
export function withFileLock<T>(file: string, fn: () => T, opts: { timeoutMs?: number; staleMs?: number } = {}): T {
  const lock = `${file}.lock`;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const staleMs = opts.staleMs ?? 60_000;
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = randomBytes(16).toString('hex');
  for (;;) {
    const payload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token });
    if (tryAcquireLink(lock, payload)) break;
    const observed = inspectLock(lock);
    const reclaimed = observed !== null && isLockStale(observed, staleMs) && reclaimStaleLock(lock, staleMs);
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${lock}`);
    if (reclaimed) continue;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 20));
  }
  try {
    return fn();
  } finally {
    try {
      const current = inspectLock(lock);
      if (current?.kind === 'readable' && current.owner?.token === token) fs.unlinkSync(lock);
    } catch {}
  }
}

export function summarize(ledger: SpendLedger): SpendSummary {
  const reserved = round(ledger.reserved.reduce((s, r) => s + r.estimate_usd, 0));
  const unknown = ledger.settled.filter(s => s.usd === 'unknown');
  const unknownUsd = round(unknown.reduce((s, r) => s + r.reserved_usd, 0));
  const worst = round(ledger.spent_usd + reserved + unknownUsd);
  return {
    cap_usd: ledger.cap_usd, spent_usd: round(ledger.spent_usd), reserved_usd: reserved, unknown_usd: unknownUsd,
    unknown_count: unknown.length, worst_case_usd: worst,
    headroom_usd: ledger.cap_usd === null ? null : round(ledger.cap_usd - worst),
    open_attempts: ledger.reserved.map(r => r.attempt),
  };
}

/** Admit one attempt: `spent + reserved + unknown + estimate <= cap`, atomically under the lock. */
export function reserve(file: string, attempt: string, estimateUsd: number, opts: { cap?: number | null; label?: string; now?: Date } = {}): SpendLedger {
  if (!Number.isFinite(estimateUsd) || estimateUsd < 0) throw new Error(`estimate must be a non-negative number, got ${estimateUsd}`);
  return withFileLock(file, () => {
    const ledger = readLedger(file, opts.cap ?? null);
    if (opts.cap !== undefined) ledger.cap_usd = opts.cap;
    if (ledger.reserved.some(r => r.attempt === attempt)) return ledger;
    if (ledger.settled.some(s => s.attempt === attempt)) throw new Error(`attempt ${attempt} is already settled`);
    const summary = summarize(ledger);
    if (ledger.cap_usd !== null && round(summary.worst_case_usd + estimateUsd) > ledger.cap_usd) {
      throw new SpendCapExceeded({ cap_usd: ledger.cap_usd, spent_usd: summary.spent_usd, reserved_usd: round(summary.reserved_usd + summary.unknown_usd), estimate_usd: estimateUsd });
    }
    ledger.reserved.push({ attempt, estimate_usd: round(estimateUsd), at: (opts.now ?? new Date()).toISOString(), ...(opts.label ? { label: opts.label } : {}) });
    writeLedger(file, ledger);
    return ledger;
  });
}

/** Move a reservation to spent (actual cost) or to unknown (kept at its reservation). Idempotent per attempt. */
export function settle(file: string, attempt: string, usd: number | 'unknown', opts: { now?: Date } = {}): SpendLedger {
  if (usd !== 'unknown' && (!Number.isFinite(usd) || usd < 0)) throw new Error(`usd must be 'unknown' or a non-negative number, got ${usd}`);
  return withFileLock(file, () => {
    const ledger = readLedger(file);
    if (ledger.settled.some(s => s.attempt === attempt)) return ledger;
    const i = ledger.reserved.findIndex(r => r.attempt === attempt);
    const reservation = i >= 0 ? ledger.reserved.splice(i, 1)[0]! : { attempt, estimate_usd: 0, at: '' };
    if (usd !== 'unknown') ledger.spent_usd = round(ledger.spent_usd + usd);
    ledger.settled.push({ attempt, usd: usd === 'unknown' ? 'unknown' : round(usd), reserved_usd: reservation.estimate_usd, at: (opts.now ?? new Date()).toISOString(), ...(reservation.label ? { label: reservation.label } : {}) });
    writeLedger(file, ledger);
    return ledger;
  });
}

/** Drop a reservation for an attempt that never ran (cancelled before dispatch). */
export function release(file: string, attempt: string, opts: { now?: Date } = {}): SpendLedger {
  return withFileLock(file, () => {
    const ledger = readLedger(file);
    const i = ledger.reserved.findIndex(r => r.attempt === attempt);
    if (i < 0) return ledger;
    const [row] = ledger.reserved.splice(i, 1);
    ledger.released.push({ attempt, estimate_usd: row!.estimate_usd, at: (opts.now ?? new Date()).toISOString() });
    writeLedger(file, ledger);
    return ledger;
  });
}

/** Change the cap (an owner's budget raise); every later admission checks the new cap. */
export function setCap(file: string, cap: number | null): SpendLedger {
  return withFileLock(file, () => {
    const ledger = readLedger(file, cap);
    ledger.cap_usd = cap;
    writeLedger(file, ledger);
    return ledger;
  });
}

export function renderSpend(summary: SpendSummary): string {
  const cap = summary.cap_usd === null ? 'none' : summary.cap_usd.toFixed(2);
  return `SPEND: spent=${summary.spent_usd.toFixed(2)} reserved=${summary.reserved_usd.toFixed(2)} unknown=${summary.unknown_count}(${summary.unknown_usd.toFixed(2)}) worst_case=${summary.worst_case_usd.toFixed(2)} cap=${cap}`;
}
