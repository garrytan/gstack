/**
 * lib/spend-ledger.ts (plan B2): admission is `spent + reserved + unknown +
 * estimate <= cap` under a file lock; reservations survive a crash; unknown
 * settlements count at their reservation; concurrent writers never admit past
 * the cap. Pins the wire contract (file shape, codes, counts), not prose.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SpendCapExceeded, readLedger, release, renderSpend, reserve, settle, summarize, withFileLock } from '../lib/spend-ledger';

const ROOT = path.resolve(import.meta.dir, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
const ledgerFile = () => path.join(TMP, `run-${++n}`, 'spend.json');

describe('spend ledger admission', () => {
  test('reserve admits up to the cap and refuses the attempt that would cross it, leaving the file unchanged', () => {
    const file = ledgerFile();
    reserve(file, 'a1', 0.4, { cap: 1 });
    reserve(file, 'a2', 0.5, { cap: 1 });
    expect(() => reserve(file, 'a3', 0.2)).toThrow(SpendCapExceeded);
    const ledger = readLedger(file);
    expect(ledger.reserved.map(r => r.attempt)).toEqual(['a1', 'a2']);
    expect(summarize(ledger)).toMatchObject({ cap_usd: 1, spent_usd: 0, reserved_usd: 0.9, worst_case_usd: 0.9, headroom_usd: 0.1 });
    try { reserve(file, 'a3', 0.2); } catch (e: any) { expect(e.code).toBe('SPEND_CAP_EXCEEDED'); expect(e.detail).toEqual({ cap_usd: 1, spent_usd: 0, reserved_usd: 0.9, estimate_usd: 0.2 }); }
  });

  test('settle moves a reservation to spent; an unknown settlement keeps its reservation in worst_case, never zero', () => {
    const file = ledgerFile();
    reserve(file, 'native-1', 0.3, { cap: 2 });
    reserve(file, 'outside-1', 0.5);
    settle(file, 'outside-1', 0.42);
    settle(file, 'native-1', 'unknown');
    const s = summarize(readLedger(file));
    expect(s).toMatchObject({ spent_usd: 0.42, reserved_usd: 0, unknown_usd: 0.3, unknown_count: 1, worst_case_usd: 0.72, open_attempts: [] });
    expect(renderSpend(s)).toBe('SPEND: spent=0.42 reserved=0.00 unknown=1(0.30) worst_case=0.72 cap=2.00');
    // a later reservation is admitted against worst_case, so the unknown charge still counts
    expect(() => reserve(file, 'outside-2', 1.3)).toThrow(SpendCapExceeded);
    reserve(file, 'outside-2', 1.28);
  });

  test('reserve, settle and release are idempotent per attempt', () => {
    const file = ledgerFile();
    reserve(file, 'x', 0.1, { cap: 1 });
    reserve(file, 'x', 0.9);
    expect(readLedger(file).reserved).toHaveLength(1);
    settle(file, 'x', 0.05);
    settle(file, 'x', 0.05);
    expect(readLedger(file).spent_usd).toBe(0.05);
    expect(() => reserve(file, 'x', 0.1)).toThrow(/already settled/);
    reserve(file, 'y', 0.2);
    release(file, 'y');
    release(file, 'y');
    const ledger = readLedger(file);
    expect(ledger.reserved).toEqual([]);
    expect(ledger.released).toHaveLength(1);
  });

  test('a reservation written before a crash is still held by the next process', () => {
    const file = ledgerFile();
    const crash = spawnSync('bun', ['-e', `
      const { reserve } = await import(${JSON.stringify(path.join(ROOT, 'lib/spend-ledger.ts'))});
      reserve(process.argv[1], 'crashed', 0.6, { cap: 1 });
      process.kill(process.pid, 'SIGKILL');
    `, file], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    // POSIX reports the signal; Windows reports a non-zero status for a killed process.
    expect(crash.signal === 'SIGKILL' || (crash.signal === null && crash.status !== 0), JSON.stringify({ signal: crash.signal, status: crash.status })).toBe(true);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    const ledger = readLedger(file);
    expect(ledger.reserved.map(r => r.attempt)).toEqual(['crashed']);
    expect(() => reserve(file, 'next', 0.5)).toThrow(SpendCapExceeded);
    reserve(file, 'next', 0.4);
  });

  test('a stale lock left by a dead pid is reclaimed', () => {
    const file = ledgerFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.lock`, JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString() }));
    reserve(file, 'after-stale', 0.1, { cap: 1 });
    expect(readLedger(file).reserved).toHaveLength(1);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    expect(fs.existsSync(`${file}.lock.guard`)).toBe(false);
  });

  test('stale-owner check never unlinks a live successor lock after a holder exits', () => {
    const file = ledgerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const livePayload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: 'live-successor' });
    const deadPayload = JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString(), token: 'dead-predecessor' });
    fs.writeFileSync(lock, livePayload);

    const realRead = fs.readFileSync;
    let lockReads = 0;
    const readSpy = spyOn(fs, 'readFileSync').mockImplementation(((p: any, ...rest: any[]) => {
      if (String(p) === lock && ++lockReads <= 2) return deadPayload;
      return (realRead as any).call(fs, p, ...rest);
    }) as typeof fs.readFileSync);
    try {
      expect(() => withFileLock(file, () => 'stolen', { timeoutMs: 80 })).toThrow('timed out waiting for');
      expect(fs.existsSync(lock)).toBe(true);
      expect(realRead(lock, 'utf8')).toBe(livePayload);
      expect(fs.existsSync(`${lock}.guard`)).toBe(false);
    } finally {
      readSpy.mockRestore();
      fs.rmSync(lock, { force: true });
    }
  });

  test('confirmed-live local owner is not prematurely evicted at staleMs while a reused PID recovers', () => {
    const file = ledgerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Live owner older than staleMs (2x) without foreign-token PID reuse stays held.
    const agedAt = new Date(Date.now() - 120_000).toISOString();
    const livePayload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: agedAt });
    fs.writeFileSync(lock, livePayload);
    try {
      expect(() => withFileLock(file, () => 'stolen', { timeoutMs: 60, staleMs: 60_000 })).toThrow('timed out waiting for');
      expect(fs.readFileSync(lock, 'utf8')).toBe(livePayload);
    } finally {
      fs.rmSync(lock, { force: true });
    }

    // Reused PID (foreign token owned by an exited earlier incarnation) recovers cleanly.
    const reusedPayload = JSON.stringify({ pid: process.pid, host: os.hostname(), at: agedAt, token: 'crashed-reused-pid', incarnation: 'prior-boot:1' });
    fs.writeFileSync(lock, reusedPayload);
    try {
      expect(withFileLock(file, () => 'recovered', { timeoutMs: 200, staleMs: 10 })).toBe('recovered');
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  test.skipIf(process.platform === 'win32')('dangling symlink lock fails closed at timeout without spinning or following link', () => {
    const file = ledgerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(path.join(path.dirname(file), 'nonexistent-target'), lock);
    try {
      expect(() => withFileLock(file, () => 'acquired', { timeoutMs: 60, staleMs: 60_000 })).toThrow('timed out waiting for');
      expect(fs.lstatSync(lock).isSymbolicLink()).toBe(true);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('unreadable lock fails closed at timeout without deleting a private lock', () => {
    const file = ledgerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(lock, 'private-lock');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    fs.chmodSync(lock, 0o000);
    try {
      expect(() => withFileLock(file, () => 'stolen', { timeoutMs: 60, staleMs: 1000 })).toThrow('timed out waiting for');
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      try { fs.chmodSync(lock, 0o600); } catch {}
      fs.rmSync(lock, { force: true });
    }
  });

  test('failed stale-lock unlink respects timeout instead of looping forever', () => {
    const file = ledgerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString(), token: 'dead-held' }));
    const realUnlink = fs.unlinkSync;
    const unlinkSpy = spyOn(fs, 'unlinkSync').mockImplementation(((p: any) => {
      if (String(p) === lock) {
        const err: any = new Error('EBUSY');
        err.code = 'EBUSY';
        throw err;
      }
      return (realUnlink as any).call(fs, p);
    }) as typeof fs.unlinkSync);
    try {
      expect(() => withFileLock(file, () => 'stolen', { timeoutMs: 60 })).toThrow('timed out waiting for');
      expect(fs.existsSync(lock)).toBe(true);
    } finally {
      unlinkSpy.mockRestore();
      fs.rmSync(lock, { force: true });
    }
  });

  test('eight concurrent writers never admit past the cap', () => {
    const file = ledgerFile();
    const script = `
      const { reserve } = await import(${JSON.stringify(path.join(ROOT, 'lib/spend-ledger.ts'))});
      let ok = 0;
      for (let i = 0; i < 5; i++) {
        try { reserve(process.argv[1], process.argv[2] + '-' + i, 0.25, { cap: 2 }); ok++; } catch (e) { if (e.code !== 'SPEND_CAP_EXCEEDED') throw e; }
      }
      console.log(ok);
    `;
    const procs = Array.from({ length: 8 }, (_, i) => Bun.spawn(['bun', '-e', script, file, `w${i}`], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }));
    const results = procs.map(p => ({ code: p.exited, out: new Response(p.stdout).text(), err: new Response(p.stderr).text() }));
    return Promise.all(results.map(async r => ({ code: await r.code, out: await r.out, err: await r.err }))).then(all => {
      for (const r of all) expect(r.code, r.err).toBe(0);
      const admitted = all.reduce((s, r) => s + Number(r.out.trim()), 0);
      expect(admitted).toBe(8);
      const ledger = readLedger(file);
      expect(ledger.reserved).toHaveLength(8);
      expect(summarize(ledger).worst_case_usd).toBe(2);
      expect(fs.existsSync(`${file}.lock`)).toBe(false);
    });
  });
});
