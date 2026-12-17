/**
 * Concurrency, locking, stale-lock reclamation, and fail-closed tests for
 * branch review round ledger persistence in lib/branch-review-starts.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readLedgerFileJson,
  updateLedgerFileJson,
  withLedgerFileLock,
  writeLedgerFileJson,
  type BranchLedgerFileBase,
} from '../lib/branch-review-starts';
import { bunIsolationArgs } from '../lib/bun-isolation';

const ROOT = path.resolve(import.meta.dir, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-review-starts-lock-'));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const nextLedgerPath = (label: string) => path.join(TMP, `case-${++seq}-${label}`, 'feat-branch-review-rounds.json');
const LAB_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const TREE_SHA = 'c'.repeat(40);
const LAB_ENV = { GSTACK_LAB_ACTIVE: 'exp-lock-test', GSTACK_LAB_HEAD: LAB_SHA };

interface TestRound {
  id: string;
  round_kind: 'full' | 'scoped';
  source: 'dispatch' | 'review-log';
  head: string;
  tree: string;
  started_at: string;
  status: string;
  blocking_open: string[];
  evidence_paths: string[];
  tool_channel?: string;
  lab_name?: string;
  tool_sha?: string;
}

interface TestLedger extends BranchLedgerFileBase {
  rounds: TestRound[];
  stops: Array<Record<string, unknown>>;
}

function makeRound(id: string, startedAt = '2026-12-17T00:00:00Z'): TestRound {
  return {
    id,
    round_kind: 'full',
    source: 'dispatch',
    head: HEAD_SHA,
    tree: TREE_SHA,
    started_at: startedAt,
    status: 'clean',
    blocking_open: [],
    evidence_paths: [],
  };
}

describe('branch-review-starts ledger locking and concurrency', () => {
  test('eight parallel processes (mixed stable and lab) lose zero updates under updateLedgerFileJson', async () => {
    const file = nextLedgerPath('parallel-procs');
    const modPath = path.join(ROOT, 'lib/branch-review-starts.ts');
    const script = `
      const { updateLedgerFileJson } = await import(${JSON.stringify(modPath)});
      const [file, workerId, channel] = process.argv.slice(1);
      const env = channel === 'lab'
        ? { GSTACK_LAB_ACTIVE: 'exp-lock-test', GSTACK_LAB_HEAD: ${JSON.stringify(LAB_SHA)} }
        : {};
      for (let i = 0; i < 5; i++) {
        updateLedgerFileJson(
          file,
          'feat/concurrent',
          'owner-repo',
          (ledger) => {
            ledger.rounds.push({
              id: workerId + '-r' + i,
              round_kind: 'full',
              source: 'dispatch',
              head: ${JSON.stringify(HEAD_SHA)},
              tree: ${JSON.stringify(TREE_SHA)},
              started_at: new Date(Date.UTC(2026, 11, 17, 0, 0, i)).toISOString(),
              status: 'clean',
              blocking_open: [],
              evidence_paths: [],
            });
          },
          env,
          { timeoutMs: 20_000 },
        );
      }
    `;

    const procs = Array.from({ length: 8 }, (_, idx) => {
      const channel = idx % 2 === 0 ? 'stable' : 'lab';
      return Bun.spawn(
        [process.execPath, ...bunIsolationArgs(), '-e', script, file, `w${idx}-${channel}`, channel],
        { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
      );
    });
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        out: await new Response(p.stdout).text(),
        err: await new Response(p.stderr).text(),
      })),
    );
    for (const r of results) {
      expect(r.code, r.err).toBe(0);
    }

    const saved = readLedgerFileJson<TestLedger>(file, 'feat/concurrent', 'owner-repo');
    expect(saved.rounds).toHaveLength(40);
    const ids = new Set(saved.rounds.map((r) => r.id));
    expect(ids.size).toBe(40);
    for (let w = 0; w < 8; w++) {
      const channel = w % 2 === 0 ? 'stable' : 'lab';
      for (let i = 0; i < 5; i++) {
        const id = `w${w}-${channel}-r${i}`;
        const row = saved.rounds.find((r) => r.id === id);
        expect(row, `missing round ${id}`).toBeDefined();
        if (channel === 'lab') {
          expect(row?.tool_channel).toBe('lab');
          expect(row?.lab_name).toBe('exp-lock-test');
          expect(row?.tool_sha).toBe(LAB_SHA);
        } else {
          expect(row?.tool_channel).toBeUndefined();
        }
      }
    }

    const entries = fs.readdirSync(path.dirname(file));
    expect(entries).toEqual([path.basename(file)]);
  });

  test('concurrent lab writeLedgerFileJson never clobbers concurrent stable stops, rounds, or stop locks', async () => {
    const file = nextLedgerPath('stable-vs-lab-race');
    const modPath = path.join(ROOT, 'lib/branch-review-starts.ts');

    // Seed initial stable state so both channels contend immediately.
    writeLedgerFileJson(
      file,
      {
        v: 1,
        branch: 'feat/race',
        slug: 'owner-repo',
        updated_at: '2026-12-17T00:00:00Z',
        rounds: [makeRound('stable-seed', '2026-12-17T00:00:00Z')],
        stops: [],
      },
      {},
    );

    const stableScript = `
      const { updateLedgerFileJson } = await import(${JSON.stringify(modPath)});
      const [file, idx] = process.argv.slice(1);
      for (let i = 0; i < 4; i++) {
        updateLedgerFileJson(
          file,
          'feat/race',
          'owner-repo',
          (ledger) => {
            ledger.external_prior_stop_locked = true;
            ledger.rounds.push({
              id: 'stable-' + idx + '-' + i,
              round_kind: 'full',
              source: 'review-log',
              head: ${JSON.stringify(HEAD_SHA)},
              tree: ${JSON.stringify(TREE_SHA)},
              started_at: '2026-12-17T00:01:0' + i + 'Z',
              status: 'issues_found',
              blocking_open: ['lib/a.ts::b'],
              evidence_paths: [],
            });
            ledger.stops.push({
              at: '2026-12-17T00:02:0' + i + 'Z',
              head: ${JSON.stringify(HEAD_SHA)},
              tree: ${JSON.stringify(TREE_SHA)},
              rounds: 2,
              cap: 2,
              reason: 'STOP_' + idx + '_' + i,
              unresolved_blockers: ['lib/a.ts::b'],
              evidence_paths: [],
              source: 'stop',
            });
          },
          {},
          { timeoutMs: 20_000 },
        );
      }
    `;

    const labScript = `
      const { writeLedgerFileJson } = await import(${JSON.stringify(modPath)});
      const [file, idx] = process.argv.slice(1);
      const env = { GSTACK_LAB_ACTIVE: 'exp-race', GSTACK_LAB_HEAD: ${JSON.stringify(LAB_SHA)} };
      for (let i = 0; i < 6; i++) {
        // Deliberately write a lab payload that omits all stable rounds, stops, and stop locks.
        writeLedgerFileJson(
          file,
          {
            v: 1,
            branch: 'feat/race',
            slug: 'owner-repo',
            updated_at: '',
            rounds: [{
              id: 'lab-' + idx + '-' + i,
              round_kind: 'full',
              source: 'dispatch',
              head: ${JSON.stringify(HEAD_SHA)},
              tree: ${JSON.stringify(TREE_SHA)},
              started_at: '2026-12-17T00:05:0' + i + 'Z',
              status: 'clean',
              blocking_open: [],
              evidence_paths: [],
            }],
            stops: [],
          },
          env,
          { timeoutMs: 20_000 },
        );
      }
    `;

    const procs = [
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', stableScript, file, 's0'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', stableScript, file, 's1'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', labScript, file, 'l0'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', labScript, file, 'l1'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
    ];
    const outcomes = await Promise.all(
      procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })),
    );
    for (const o of outcomes) expect(o.code, o.err).toBe(0);

    const finalLedger = readLedgerFileJson<TestLedger>(file, 'feat/race', 'owner-repo');
    expect(finalLedger.external_prior_stop_locked).toBe(true);
    const roundIds = new Set(finalLedger.rounds.map((r) => r.id));
    expect(roundIds.has('stable-seed')).toBe(true);
    for (const s of ['s0', 's1']) {
      for (let i = 0; i < 4; i++) {
        expect(roundIds.has(`stable-${s}-${i}`)).toBe(true);
        expect(finalLedger.stops.some((st) => st.reason === `STOP_${s}_${i}`)).toBe(true);
      }
    }
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
  });

  test('parallel in-process promises lose zero updates and preserve private permissions', async () => {
    const file = nextLedgerPath('parallel-promises');
    const tasks = Array.from({ length: 20 }, (_, i) => (async () => {
      await new Promise((resolve) => setTimeout(resolve, (i % 4) * 2));
      updateLedgerFileJson<TestLedger>(
        file,
        'feat/promises',
        'owner-repo',
        (ledger) => {
          ledger.rounds.push(makeRound(`p-${i}`, new Date(Date.UTC(2026, 11, 17, 0, 0, i)).toISOString()));
        },
        {},
      );
    })());
    await Promise.all(tasks);

    const saved = readLedgerFileJson<TestLedger>(file, 'feat/promises', 'owner-repo');
    expect(saved.rounds).toHaveLength(20);
    expect(new Set(saved.rounds.map((r) => r.id)).size).toBe(20);
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)]);

    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.dirname(file)).mode;
      const fileMode = fs.statSync(file).mode;
      expect(dirMode & 0o777).toBe(0o700);
      expect(fileMode & 0o777).toBe(0o600);
    }
  });

  test('writeLedgerFileJson acquires the lock before guardBranchLedgerWrite reads disk', () => {
    const file = nextLedgerPath('guard-inside-lock');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, '{not valid json', 'utf8');
    const lock = `${file}.lock`;
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: 'live-holder' }),
    );
    try {
      // If guardBranchLedgerWrite ran before taking the lock, this would throw LAB_LEDGER_UNREADABLE.
      expect(() =>
        writeLedgerFileJson(
          file,
          { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [], stops: [] },
          LAB_ENV,
          { timeoutMs: 80, staleMs: 60_000 },
        ),
      ).toThrow('timed out waiting for');
      expect(fs.readFileSync(file, 'utf8')).toBe('{not valid json');
    } finally {
      fs.rmSync(lock, { force: true });
    }

    // Once unlocked, guardBranchLedgerWrite fails closed on the corrupt file and cleans up the lock.
    expect(() =>
      writeLedgerFileJson(
        file,
        { v: 1, branch: 'feat/x', slug: 'owner-repo', updated_at: '', rounds: [], stops: [] },
        LAB_ENV,
      ),
    ).toThrow('LAB_LEDGER_UNREADABLE');
    expect(fs.readFileSync(file, 'utf8')).toBe('{not valid json');
    expect(fs.existsSync(lock)).toBe(false);
  });

  test('contended live process lock fails closed on timeout without stealing the lock, then succeeds once released', async () => {
    const file = nextLedgerPath('live-contention');
    const readyFlag = path.join(path.dirname(file), 'locked.ready');
    const modPath = path.join(ROOT, 'lib/branch-review-starts.ts');
    const holderScript = `
      const fs = await import('node:fs');
      const { withLedgerFileLock } = await import(${JSON.stringify(modPath)});
      const [file, readyFlag] = process.argv.slice(1);
      withLedgerFileLock(file, () => {
        fs.writeFileSync(readyFlag, 'held');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
      });
    `;

    const holder = Bun.spawn(
      [process.execPath, ...bunIsolationArgs(), '-e', holderScript, file, readyFlag],
      { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
    );

    const waitUntil = Date.now() + 5_000;
    while (!fs.existsSync(readyFlag) && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fs.existsSync(readyFlag)).toBe(true);

    expect(() =>
      updateLedgerFileJson<TestLedger>(
        file,
        'feat/contended',
        'owner-repo',
        (l) => { l.rounds.push(makeRound('should-timeout')); },
        {},
        { timeoutMs: 60, staleMs: 60_000 },
      ),
    ).toThrow('timed out waiting for');
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);

    const holderExit = await holder.exited;
    const holderErr = await new Response(holder.stderr).text();
    expect(holderExit, holderErr).toBe(0);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    updateLedgerFileJson<TestLedger>(
      file,
      'feat/contended',
      'owner-repo',
      (l) => { l.rounds.push(makeRound('after-release')); },
      {},
    );
    expect(readLedgerFileJson<TestLedger>(file, 'feat/contended', 'owner-repo').rounds.map((r) => r.id)).toEqual(['after-release']);
  });

  test('reclaims stale locks left by dead PIDs cleanly', () => {
    const file = nextLedgerPath('stale-lock');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: 999999, host: os.hostname(), at: new Date().toISOString(), token: 'dead-owner' }),
    );

    updateLedgerFileJson<TestLedger>(
      file,
      'feat/stale',
      'owner-repo',
      (l) => { l.rounds.push(makeRound('recovered-round')); },
      {},
    );

    expect(readLedgerFileJson<TestLedger>(file, 'feat/stale', 'owner-repo').rounds.map((r) => r.id)).toEqual(['recovered-round']);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    expect(fs.existsSync(`${file}.lock.guard`)).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('dangling symlink lock fails closed without following or unlinking symlink', () => {
    const file = nextLedgerPath('symlink-lock');
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.symlinkSync(path.join(path.dirname(file), 'nonexistent-target'), lock);
    try {
      expect(() =>
        writeLedgerFileJson(
          file,
          { v: 1, branch: 'feat/sym', slug: 'owner-repo', updated_at: '', rounds: [], stops: [] },
          {},
          { timeoutMs: 60, staleMs: 60_000 },
        ),
      ).toThrow('timed out waiting for');
      expect(fs.lstatSync(lock).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });

  test('re-entrant withLedgerFileLock, conditional skip, error cleanup, and input guards fail closed cleanly', () => {
    const file = nextLedgerPath('semantics');

    // Re-entrant write inside withLedgerFileLock does not self-deadlock and releases lock on exit.
    const written = withLedgerFileLock(file, () => {
      writeLedgerFileJson(
        file,
        { v: 1, branch: 'feat/reentrant', slug: 'owner-repo', updated_at: '', rounds: [makeRound('r1')], stops: [] },
        {},
      );
      return readLedgerFileJson<TestLedger>(file, 'feat/reentrant', 'owner-repo');
    });
    expect(written.rounds.map((r) => r.id)).toEqual(['r1']);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    // Returning false skips rewriting the file.
    const beforeRaw = fs.readFileSync(file, 'utf8');
    const skipped = updateLedgerFileJson<TestLedger>(file, 'feat/reentrant', 'owner-repo', () => false);
    expect(skipped.rounds.map((r) => r.id)).toEqual(['r1']);
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    // Throwing inside mutate leaves the file untouched and releases the lock.
    expect(() =>
      updateLedgerFileJson<TestLedger>(file, 'feat/reentrant', 'owner-repo', (l) => {
        l.rounds.push(makeRound('aborted'));
        throw new Error('abort mutation');
      }),
    ).toThrow('abort mutation');
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    // Async callbacks are rejected synchronously without writing or leaking locks.
    expect(() =>
      updateLedgerFileJson<TestLedger>(
        file,
        'feat/reentrant',
        'owner-repo',
        (async (l: TestLedger) => { l.rounds.push(makeRound('async-bad')); }) as unknown as (l: TestLedger) => void,
      ),
    ).toThrow('must be synchronous');
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    // Unsupported schema version fails closed without creating directories or lock files.
    const missingDirFile = path.join(TMP, `case-${++seq}-bad-version`, 'nested', 'ledger.json');
    expect(() =>
      writeLedgerFileJson(missingDirFile, { v: 2, updated_at: '', rounds: [], stops: [] }, LAB_ENV),
    ).toThrow('LAB_SCHEMA_VERSION_UNSUPPORTED');
    expect(fs.existsSync(path.dirname(missingDirFile))).toBe(false);

    // Invalid paths and lock options fail closed immediately.
    expect(() => withLedgerFileLock('', () => 1)).toThrow('must be non-empty');
    expect(() => withLedgerFileLock(file, () => 1, { timeoutMs: Number.NaN })).toThrow('invalid ledger lock timeoutMs');
    expect(() => withLedgerFileLock(file, () => 1, { timeoutMs: -1 })).toThrow('invalid ledger lock timeoutMs');
    expect(() => withLedgerFileLock(file, () => 1, { staleMs: Number.POSITIVE_INFINITY })).toThrow('invalid ledger lock staleMs');
  });

  test.skipIf(process.platform === 'win32')('symlinked parent directory resolves to the same canonical lock key', () => {
    const realDir = path.join(TMP, `case-${++seq}-real-dir`);
    const linkDir = path.join(TMP, `case-${seq}-link-dir`);
    fs.mkdirSync(realDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realDir, linkDir, 'dir');

    const realFile = path.join(realDir, 'branch.json');
    const linkFile = path.join(linkDir, 'branch.json');

    // Holding lock via canonical path allows re-entrant write through symlink alias without deadlock.
    withLedgerFileLock(realFile, () => {
      writeLedgerFileJson(
        linkFile,
        { v: 1, branch: 'feat/alias', slug: 'owner-repo', updated_at: '', rounds: [makeRound('via-link')], stops: [] },
        {},
      );
    });

    expect(readLedgerFileJson<TestLedger>(realFile, 'feat/alias', 'owner-repo').rounds.map((r) => r.id)).toEqual(['via-link']);
    expect(fs.existsSync(`${realFile}.lock`)).toBe(false);
  });
});
