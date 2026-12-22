/**
 * Concurrency, locking, stale-lock reclamation, and fail-closed tests for
 * branch review round ledger persistence in lib/branch-review-starts.ts and
 * cross-clone mutator serialization in lib/branch-review-rounds.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  branchRoundsPath,
  readBranchRoundLedger,
  recordBranchStop,
  recordCapRefusal,
  recordDispatchedRound,
} from '../lib/branch-review-rounds';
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

function gitRun(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout ?? '').trim();
}

function makeTwoCloneFixture(label: string, branch = 'feat/concurrent-clones') {
  const root = path.join(TMP, `clones-${++seq}-${label}`);
  const bare = path.join(root, 'origin.git');
  const cloneA = path.join(root, 'clone-a');
  const cloneB = path.join(root, 'clone-b');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });

  gitRun(bare, ['init', '--bare', '-b', 'main']);
  gitRun(root, ['clone', bare, cloneA]);
  gitRun(cloneA, ['checkout', '-B', 'main']);
  fs.writeFileSync(path.join(cloneA, 'app.ts'), 'export const v = 1;\n');
  gitRun(cloneA, ['add', 'app.ts']);
  gitRun(cloneA, ['commit', '-m', 'init']);
  gitRun(cloneA, ['push', '-u', 'origin', 'main']);

  gitRun(cloneA, ['checkout', '-b', branch]);
  fs.writeFileSync(path.join(cloneA, 'app.ts'), 'export const v = 2;\n');
  gitRun(cloneA, ['add', 'app.ts']);
  gitRun(cloneA, ['commit', '-m', 'feat']);
  gitRun(cloneA, ['push', '-u', 'origin', branch]);

  gitRun(root, ['clone', bare, cloneB]);
  gitRun(cloneB, ['checkout', branch]);

  const head = gitRun(cloneA, ['rev-parse', 'HEAD']);
  const tree = gitRun(cloneA, ['rev-parse', 'HEAD^{tree}']);
  const slug = `shared-clones-${seq}`;
  const env: Record<string, string> = {
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: slug,
    HOME: stateRoot,
  };
  return { root, cloneA, cloneB, stateRoot, slug, branch, head, tree, env };
}

async function spawnDeadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', 'process.exit(0)'], {
    cwd: ROOT,
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const pid = child.pid;
  await child.exited;
  return pid;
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

  test('contended live process lock fails closed until deterministically released via handshake', async () => {
    const file = nextLedgerPath('live-contention');
    const readyFlag = path.join(path.dirname(file), 'locked.ready');
    const releaseFlag = path.join(path.dirname(file), 'locked.release');
    const modPath = path.join(ROOT, 'lib/branch-review-starts.ts');
    const holderScript = `
      const fs = await import('node:fs');
      const { withLedgerFileLock } = await import(${JSON.stringify(modPath)});
      const [file, readyFlag, releaseFlag] = process.argv.slice(1);
      withLedgerFileLock(file, () => {
        fs.writeFileSync(readyFlag, 'held');
        const cap = Date.now() + 15_000;
        const sab = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(releaseFlag) && Date.now() < cap) {
          Atomics.wait(sab, 0, 0, 10);
        }
      });
    `;

    const holder = Bun.spawn(
      [process.execPath, ...bunIsolationArgs(), '-e', holderScript, file, readyFlag, releaseFlag],
      { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' },
    );

    try {
      const waitUntil = Date.now() + 10_000;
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
    } finally {
      fs.mkdirSync(path.dirname(releaseFlag), { recursive: true });
      fs.writeFileSync(releaseFlag, 'release');
      const holderExit = await holder.exited;
      const holderErr = await new Response(holder.stderr).text();
      expect(holderExit, holderErr).toBe(0);
    }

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

  test('reclaims stale locks left by dead PIDs cleanly', async () => {
    const deadPid = await spawnDeadPid();
    const file = nextLedgerPath('stale-lock');
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: deadPid, host: os.hostname(), at: new Date().toISOString(), token: 'dead-owner' }),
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

    const beforeRaw = fs.readFileSync(file, 'utf8');
    const skipped = updateLedgerFileJson<TestLedger>(file, 'feat/reentrant', 'owner-repo', () => false);
    expect(skipped.rounds.map((r) => r.id)).toEqual(['r1']);
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    expect(() =>
      updateLedgerFileJson<TestLedger>(file, 'feat/reentrant', 'owner-repo', (l) => {
        l.rounds.push(makeRound('aborted'));
        throw new Error('abort mutation');
      }),
    ).toThrow('abort mutation');
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    // Async functions fail closed BEFORE creating directories or executing their synchronous prefix.
    const asyncTarget = path.join(TMP, `case-${++seq}-async-precheck`, 'nested', 'ledger.json');
    let prefixRan = false;
    expect(() =>
      withLedgerFileLock(asyncTarget, (async () => { prefixRan = true; }) as unknown as () => void),
    ).toThrow('must be synchronous');
    expect(prefixRan).toBe(false);
    expect(fs.existsSync(path.dirname(asyncTarget))).toBe(false);

    expect(() =>
      updateLedgerFileJson<TestLedger>(
        asyncTarget,
        'feat/reentrant',
        'owner-repo',
        (async (l: TestLedger) => { prefixRan = true; l.rounds.push(makeRound('async-bad')); }) as unknown as (l: TestLedger) => void,
      ),
    ).toThrow('must be synchronous');
    expect(prefixRan).toBe(false);
    expect(fs.existsSync(path.dirname(asyncTarget))).toBe(false);

    // Non-async functions returning a Promise are also rejected without writing or leaking locks.
    expect(() =>
      updateLedgerFileJson<TestLedger>(
        file,
        'feat/reentrant',
        'owner-repo',
        (() => Promise.resolve()) as unknown as (l: TestLedger) => void,
      ),
    ).toThrow('must be synchronous');
    expect(fs.readFileSync(file, 'utf8')).toBe(beforeRaw);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);

    const missingDirFile = path.join(TMP, `case-${++seq}-bad-version`, 'nested', 'ledger.json');
    expect(() =>
      writeLedgerFileJson(missingDirFile, { v: 2, updated_at: '', rounds: [], stops: [] }, LAB_ENV),
    ).toThrow('LAB_SCHEMA_VERSION_UNSUPPORTED');
    expect(fs.existsSync(path.dirname(missingDirFile))).toBe(false);

    expect(() => withLedgerFileLock('', () => 1)).toThrow('must be non-empty');
    expect(() => withLedgerFileLock('.', () => 1)).toThrow('invalid branch review round ledger path');
    expect(() => withLedgerFileLock(file, () => 1, { timeoutMs: Number.NaN })).toThrow('invalid ledger lock timeoutMs');
    expect(() => withLedgerFileLock(file, () => 1, { timeoutMs: -1 })).toThrow('invalid ledger lock timeoutMs');
    expect(() => withLedgerFileLock(file, () => 1, { staleMs: Number.POSITIVE_INFINITY })).toThrow('invalid ledger lock staleMs');

    const regularFileParent = path.join(TMP, `case-${++seq}-not-a-dir`);
    fs.writeFileSync(regularFileParent, 'blocked');
    const enotdirEmpty = readLedgerFileJson<TestLedger>(path.join(regularFileParent, 'projects', 'ledger.json'), 'feat/enotdir', 'owner-repo');
    expect(enotdirEmpty.rounds).toEqual([]);
    expect(enotdirEmpty.stops).toEqual([]);
  });

  test.skipIf(process.platform === 'win32')('symlinked parent directory and symlink/.. paths resolve via kernel realpath', () => {
    const realRoot = path.join(TMP, `case-${++seq}-real-root`);
    const realSub = path.join(realRoot, 'sub');
    const aliasParent = path.join(TMP, `case-${seq}-alias-parent`);
    const linkSub = path.join(aliasParent, 'link');
    fs.mkdirSync(realSub, { recursive: true, mode: 0o700 });
    fs.mkdirSync(aliasParent, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realSub, linkSub, 'dir');

    const canonicalFile = path.join(realRoot, 'branch.json');
    const dotdotThroughSymlink = `${linkSub}/../branch.json`;

    withLedgerFileLock(canonicalFile, () => {
      writeLedgerFileJson(
        dotdotThroughSymlink,
        { v: 1, branch: 'feat/alias', slug: 'owner-repo', updated_at: '', rounds: [makeRound('via-link-dotdot')], stops: [] },
        {},
      );
    });

    expect(readLedgerFileJson<TestLedger>(canonicalFile, 'feat/alias', 'owner-repo').rounds.map((r) => r.id)).toEqual(['via-link-dotdot']);
    expect(fs.existsSync(path.join(aliasParent, 'branch.json'))).toBe(false);
    expect(fs.existsSync(path.join(aliasParent, 'branch.json.lock'))).toBe(false);
    expect(fs.existsSync(`${canonicalFile}.lock`)).toBe(false);
  });

  test('two separate clones sharing GSTACK_STATE_ROOT lose zero stops or rounds under concurrent branch-review-rounds mutators', async () => {
    const fx = makeTwoCloneFixture('cross-clone-stops');
    const roundsMod = path.join(ROOT, 'lib/branch-review-rounds.ts');
    const workerScript = `
      const { recordBranchStop } = await import(${JSON.stringify(roundsMod)});
      const [cwd, stateRoot, slug, branch, head, tree, workerId] = process.argv.slice(1);
      const env = { GSTACK_STATE_ROOT: stateRoot, GSTACK_PROJECT_SLUG: slug, HOME: stateRoot };
      for (let i = 0; i < 3; i++) {
        const res = recordBranchStop(cwd, env, {
          run: workerId + '-run-' + i,
          head,
          tree,
          passes: 1,
          unresolvedBlockers: [],
          reason: 'STOP_' + workerId + '_' + i,
          reversibleOptOut: true,
          branch,
        });
        if (!res.ok) throw new Error('recordBranchStop failed: ' + res.error);
      }
    `;

    const procs = [
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', workerScript, fx.cloneA, fx.stateRoot, fx.slug, fx.branch, fx.head, fx.tree, 'cloneA'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', workerScript, fx.cloneB, fx.stateRoot, fx.slug, fx.branch, fx.head, fx.tree, 'cloneB'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
    ];
    const results = await Promise.all(
      procs.map(async (p) => ({ code: await p.exited, err: await new Response(p.stderr).text() })),
    );
    for (const r of results) expect(r.code, r.err).toBe(0);

    const loc = branchRoundsPath(fx.cloneA, fx.env, fx.branch);
    const ledger = readBranchRoundLedger(loc.file, loc.branch, loc.slug);
    const reasons = new Set(ledger.stops.map((s) => s.reason));
    for (const who of ['cloneA', 'cloneB']) {
      for (let i = 0; i < 3; i++) {
        expect(reasons.has(`STOP_${who}_${i}`), `missing stop STOP_${who}_${i}`).toBe(true);
      }
    }
    expect(fs.existsSync(`${loc.file}.lock`)).toBe(false);
  });

  test('two separate clones racing recordDispatchedRound past two rounds admit and record every round without lost updates', async () => {
    const fx = makeTwoCloneFixture('cross-clone-dispatch-cap');
    const roundsMod = path.join(ROOT, 'lib/branch-review-rounds.ts');
    const workerScript = `
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { recordDispatchedRound } = await import(${JSON.stringify(roundsMod)});
      const [cwd, stateRoot, slug, branch, outRoot, workerId] = process.argv.slice(1);
      const env = {
        GSTACK_STATE_ROOT: stateRoot,
        GSTACK_PROJECT_SLUG: slug,
        HOME: stateRoot,
        GSTACK_REVIEW_CAP_MODE: 'fixed2',
      };
      let admitted = 0;
      for (let i = 0; i < 2; i++) {
        const out = path.join(outRoot, workerId + '-p' + (i + 1));
        fs.mkdirSync(out, { recursive: true });
        const res = recordDispatchedRound(cwd, env, {
          out,
          passId: 'p' + (i + 1),
          ledger: path.join(out, 'review-ledger.jsonl'),
          merged: path.join(out, 'merged.jsonl'),
          base: 'main',
          branch,
        });
        if (res.ok) admitted += 1;
      }
      console.log(admitted);
    `;

    const outRoot = path.join(fx.root, 'outs');
    fs.mkdirSync(outRoot, { recursive: true });
    const procs = [
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', workerScript, fx.cloneA, fx.stateRoot, fx.slug, fx.branch, outRoot, 'cloneA'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
      Bun.spawn([process.execPath, ...bunIsolationArgs(), '-e', workerScript, fx.cloneB, fx.stateRoot, fx.slug, fx.branch, outRoot, 'cloneB'], { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' }),
    ];
    const results = await Promise.all(
      procs.map(async (p) => ({
        code: await p.exited,
        out: await new Response(p.stdout).text(),
        err: await new Response(p.stderr).text(),
      })),
    );
    for (const r of results) expect(r.code, r.err).toBe(0);

    const totalAdmitted = results.reduce((sum, r) => sum + Number(r.out.trim()), 0);
    expect(totalAdmitted).toBe(4);
    const loc = branchRoundsPath(fx.cloneA, fx.env, fx.branch);
    const ledger = readBranchRoundLedger(loc.file, loc.branch, loc.slug);
    expect(ledger.rounds.length).toBe(4);
    expect(fs.existsSync(`${loc.file}.lock`)).toBe(false);
  });

  test('recordCapRefusal and recordDispatchedRound fail closed cleanly on ledger lock timeout without crashing', () => {
    const fx = makeTwoCloneFixture('lock-timeout-fallbacks');
    const loc = branchRoundsPath(fx.cloneA, fx.env, fx.branch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true, mode: 0o700 });
    const lock = `${loc.file}.lock`;
    fs.writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, host: os.hostname(), at: new Date().toISOString(), token: 'live-contender' }),
    );
    try {
      const capRes = recordCapRefusal(fx.cloneA, fx.env, {
        reason: 'PR_ROUND_CAP',
        branch: fx.branch,
        lockOpts: { timeoutMs: 60, staleMs: 60_000 },
      });
      expect(capRes).toBeNull();

      const out = path.join(fx.root, 'out-contended');
      fs.mkdirSync(out, { recursive: true });
      const dispRes = recordDispatchedRound(fx.cloneA, fx.env, {
        out,
        passId: 'p1',
        ledger: path.join(out, 'review-ledger.jsonl'),
        merged: path.join(out, 'merged.jsonl'),
        base: 'main',
        branch: fx.branch,
        lockOpts: { timeoutMs: 60, staleMs: 60_000 },
      });
      expect(dispRes.ok).toBe(false);
      expect(dispRes.gate.allowed).toBe(false);
      expect(dispRes.gate.mode).toBe('blocked');
      expect(dispRes.gate.reason).toContain('timed out waiting for');
      expect(fs.existsSync(loc.file)).toBe(false);
    } finally {
      fs.rmSync(lock, { force: true });
    }
  });
});
