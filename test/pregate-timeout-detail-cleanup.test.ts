/**
 * Regression tests for three pregate speed and reliability fixes:
 *   1. --step-timeout propagates into the per-runner timeout (no 600 s silent override).
 *   2. Long PREGATE_DETAIL lines preserve the complete fix: hint without mid-word truncation.
 *   3. Cancelling gstack-pregate or gstack-ship-preflight (SIGTERM, SIGHUP, or abrupt parent exit)
 *      reaps child test runners and grandchildren cleanly with zero orphan leaks.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { buildContext } from '../lib/pregate/context';
import { binAsync, pregateStepTimeoutArgs, runLanes } from '../lib/ship-bin-common';
import { formatPregateDetail } from '../lib/ship-preflight';
import { BASE_PREGATE, BIN, cleanup, commit, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/pregate-fixture';
import { lineOf, PREFLIGHT, shipFixture, type ShipFx } from './helpers/ship-bin-fixture';

setDefaultTimeout(120_000);

const repos: FixtureRepo[] = [];
const shipFixtures: ShipFx[] = [];
const strayPids: number[] = [];

afterEach(() => {
  while (strayPids.length) {
    const pid = strayPids.pop()!;
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  while (repos.length) cleanup(repos.pop()!);
  while (shipFixtures.length) shipFixtures.pop()!.cleanup();
});

const LANE = 'tests=printf " 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n"';
const POLICY = { runner: 'node --test {files}', dependencies: { 'README.md': [], 'CHANGELOG.md': [] } };
const PASSING = "const test = require('node:test');\ntest('ok', () => {});\n";

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function goneSoon(pid: number, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await Bun.sleep(50);
  }
  return !alive(pid);
}

async function waitPids(file: string, count: number, ms = 30_000): Promise<number[]> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fs.existsSync(file)) {
      const nums = fs.readFileSync(file, 'utf8').trim().split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 1);
      if (nums.length >= count) return nums;
    }
    await Bun.sleep(40);
  }
  throw new Error(`timed out waiting for ${count} pid(s) in ${file}`);
}

function pregateCheck(repo: FixtureRepo, id: string) {
  const rec = JSON.parse(fs.readFileSync(path.join(repo.work, '.gstack/tmp/pregate.json'), 'utf8'));
  return rec.checks.find((c: { id: string }) => c.id === id);
}

describe('bug 1: --step-timeout propagates into per-runner timeout (no 600s silent cap)', () => {
  test('buildContext honors stepTimeoutMs and step_timeout_s while keeping the 600 s default when omitted', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);

    const def = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, env: { ...process.env, ...repo.env } });
    expect('ctx' in def).toBe(true);
    if ('ctx' in def) {
      expect(def.ctx.timeoutMs).toBe(600_000);
      expect(def.ctx.timeoutSource).toBe('the 600 s default');
    }

    const withStep = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, stepTimeoutMs: 7_200_000, env: { ...process.env, ...repo.env } });
    expect('ctx' in withStep).toBe(true);
    if ('ctx' in withStep) {
      expect(withStep.ctx.timeoutMs).toBe(7_200_000);
      expect(withStep.ctx.timeoutSource).toBe('--step-timeout');
    }

    const withBoth = buildContext({ repoRoot: repo.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, timeoutMs: 1_200_000, stepTimeoutMs: 7_200_000, env: { ...process.env, ...repo.env } });
    expect('ctx' in withBoth).toBe(true);
    if ('ctx' in withBoth) {
      expect(withBoth.ctx.timeoutMs).toBe(1_200_000);
      expect(withBoth.ctx.timeoutSource).toBe('--timeout');
    }

    const repoWithStepCfg = makeFixtureRepo({ pregate: { ...BASE_PREGATE, step_timeout_s: 7200 } });
    repos.push(repoWithStepCfg);
    const fromCfg = buildContext({ repoRoot: repoWithStepCfg.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, env: { ...process.env, ...repoWithStepCfg.env } });
    expect('ctx' in fromCfg).toBe(true);
    if ('ctx' in fromCfg) {
      expect(fromCfg.ctx.timeoutMs).toBe(7_200_000);
      expect(fromCfg.ctx.timeoutSource).toContain('step_timeout_s from ');
    }

    // --policy-from head preserves trusted base step_timeout_s when a PR adds lanes
    const fromHeadPreservesBase = buildContext({ repoRoot: repoWithStepCfg.work, base: 'main', policyFrom: 'head', allowRepoCommands: true, env: { ...process.env, ...repoWithStepCfg.env } });
    expect('ctx' in fromHeadPreservesBase).toBe(true);
    if ('ctx' in fromHeadPreservesBase) {
      expect(fromHeadPreservesBase.ctx.timeoutMs).toBe(7_200_000);
      expect(fromHeadPreservesBase.ctx.timeoutSource).toContain('step_timeout_s from ');
    }

    // --policy-from head never adopts a head-only step_timeout_s when no base policy exists
    const headOnly = makeFixtureRepo({ pregate: null });
    repos.push(headOnly);
    commit(headOnly, { '.gstack/pregate.json': JSON.stringify({ ...BASE_PREGATE, step_timeout_s: 7200 }) + '\n' });
    const fromHeadOnly = buildContext({ repoRoot: headOnly.work, base: 'main', policyFrom: 'head', allowRepoCommands: true, env: { ...process.env, ...headOnly.env } });
    expect('ctx' in fromHeadOnly).toBe(true);
    if ('ctx' in fromHeadOnly) {
      expect(fromHeadOnly.ctx.timeoutMs).toBe(600_000);
      expect(fromHeadOnly.ctx.timeoutSource).toBe('the 600 s default');
    }

    const fromRemote = buildContext({ repoRoot: repoWithStepCfg.work, base: 'main', policyFrom: 'base', allowRepoCommands: true, remote: { spendCapUsd: 10 }, env: { ...process.env, ...repoWithStepCfg.env } });
    expect('ctx' in fromRemote).toBe(true);
    if ('ctx' in fromRemote) {
      expect(fromRemote.ctx.timeoutMs).toBe(600_000);
      expect(fromRemote.ctx.timeoutSource).toBe('the 600 s default');
    }
  });

  test('gstack-pregate accepts --step-timeout directly and applies it to the runner process', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, {
      'test/slow.serial.test.js': "const test = require('node:test');\ntest('slow', async () => { await new Promise(r => setTimeout(r, 5000)); });\n",
    });
    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--stall-timeout', '0', '--step-timeout', '2']);
    expect(r.status).toBe(EXIT.fail);
    const lanes = pregateCheck(repo, 'lanes');
    expect(lanes).toMatchObject({ status: 'incomplete', code: 'PREGATE_INCOMPLETE' });
    expect(lanes.detail).toContain('a runner process timed out after 2000 ms (--step-timeout applies to each runner process');

    for (const bad of ['0', '86401', '1.5', 'abc']) {
      const u = runBin(repo, 'gstack-pregate', ['--base', 'main', '--step-timeout', bad]);
      expect(u.status).toBe(EXIT.usage);
      expect(u.err).toContain('--step-timeout needs whole seconds from 1 to 86400');
    }
  });

  test('pregateStepTimeoutArgs forwards --step-timeout when it raises the runner timeout and preserves explicit --timeout and defaults', () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    expect(pregateStepTimeoutArgs(repo.work, 'main', { seconds: 7200, source: '--step-timeout' }, '7200')).toEqual(['--step-timeout', '7200']);
    expect(pregateStepTimeoutArgs(repo.work, 'main', { seconds: 3, source: '--step-timeout' }, '3')).toEqual([]);
    expect(pregateStepTimeoutArgs(repo.work, 'main', { seconds: 3600, source: 'the default; set --step-timeout or step_timeout_s' }, undefined)).toEqual([]);
    expect(pregateStepTimeoutArgs(repo.work, 'main', { seconds: 7200, source: '--step-timeout' }, '7200', '1200')).toEqual(['--timeout', '1200']);

    const noBase = makeFixtureRepo({ pregate: null });
    repos.push(noBase);
    const prevState = process.env.GSTACK_STATE_ROOT;
    try {
      process.env.GSTACK_STATE_ROOT = noBase.env.GSTACK_STATE_ROOT;
      const { defaultUserConfigPath } = require('../lib/pregate/context');
      const userCfg = defaultUserConfigPath(noBase.work);
      fs.mkdirSync(path.dirname(userCfg), { recursive: true });
      fs.writeFileSync(userCfg, JSON.stringify({ ...BASE_PREGATE, timeout_s: 1 }) + '\n');
      expect(pregateStepTimeoutArgs(noBase.work, 'main', { seconds: 15, source: '--step-timeout' }, '15')).toEqual(['--step-timeout', '15']);

      // User policy resolving inside the checkout must be rejected (matching buildContext), so --step-timeout 1200 is still forwarded against the 600s default
      const inRepoState = path.join(noBase.work, '.evil-state');
      process.env.GSTACK_STATE_ROOT = inRepoState;
      const inRepoCfg = defaultUserConfigPath(noBase.work);
      fs.mkdirSync(path.dirname(inRepoCfg), { recursive: true });
      fs.writeFileSync(inRepoCfg, JSON.stringify({ ...BASE_PREGATE, timeout_s: 3600 }) + '\n');
      expect(pregateStepTimeoutArgs(noBase.work, 'main', { seconds: 1200, source: '--step-timeout' }, '1200')).toEqual(['--step-timeout', '1200']);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('gstack-ship-preflight --tests-only --step-timeout forwards the budget so runners are not cut off by a shorter default timeout', () => {
    const slow = "const test = require('node:test');\ntest('takes 2.5s', async () => { await new Promise(r => setTimeout(r, 2500)); });\n";
    const f = shipFixture(
      { '.gstack/pregate.json': JSON.stringify({ ...POLICY, timeout_s: 1 }) + '\n', 'test/x.test.js': PASSING },
      { 'test/slow.serial.test.js': slow },
    );
    shipFixtures.push(f);

    const withoutStep = f.run(PREFLIGHT, ['--tests-only', '--base', 'main', '--lane', LANE]);
    expect(withoutStep.status).toBe(3);
    expect(lineOf(withoutStep.stdout, 'PREGATE')).toMatch(/^PREGATE: (tests |all )?incomplete/);
    expect(lineOf(withoutStep.stdout, 'PREGATE_DETAIL')).toContain('timed out after 1000 ms');

    const withStep = f.run(PREFLIGHT, ['--tests-only', '--base', 'main', '--step-timeout', '15', '--lane', LANE]);
    expect(withStep.status, withStep.stdout + withStep.stderr).toBe(0);
    expect(lineOf(withStep.stdout, 'PREGATE')).toMatch(/^PREGATE: pass/);
  });
});

describe('bug 2: PREGATE_DETAIL never truncates mid-word or hides the fix: flag', () => {
  test('formatPregateDetail preserves short lines, keeps complete fix: hints, and breaks only on word boundaries', () => {
    const shortLine = 'gstack-pregate: lanes: short failure; fix: rerun with --timeout 1200 (PREGATE_INCOMPLETE)';
    expect(formatPregateDetail(shortLine)).toBe(shortLine);

    const longWithFix = 'gstack-pregate: lanes: a runner process timed out after 600000 ms (the 600 s default applies to each runner process; 7165 files; last file started: packages/core/test/integration/subsystems/long-suite/very-slow-case.test.ts); fix: raise --timeout or --step-timeout, or split the selection; a timed-out lane never passes (PREGATE_INCOMPLETE)';
    const formatted = formatPregateDetail(longWithFix);
    expect(formatted).toContain('; fix: raise --timeout or --step-timeout, or split the selection; a timed-out lane never passes (PREGATE_INCOMPLETE)');
    expect(formatted).toContain('timed out after 600000 ms');
    expect(formatted).not.toMatch(/[A-Za-z0-9]…|…[A-Za-z0-9]/);

    const longWithoutFix = 'gstack-pregate: ' + Array.from({ length: 45 }, (_, i) => `segment${i}`).join(' ');
    const noFixFormatted = formatPregateDetail(longWithoutFix);
    expect(noFixFormatted.length).toBeLessThanOrEqual(300);
    expect(noFixFormatted).toContain(' … ');
    expect(noFixFormatted).not.toMatch(/[A-Za-z0-9]…|…[A-Za-z0-9]/);
  });

  test('long timeout detail in gstack-ship-preflight keeps the complete fix: hint and avoids mid-word cuts', () => {
    const longTestPath = 'test/packages/platform-core/integration/subsystems/very-deeply-nested-verification-suite/extremely-long-runner-timeout-case.serial.test.js';
    const slow = "const test = require('node:test');\ntest('slow', async () => { await new Promise(r => setTimeout(r, 4000)); });\n";
    const f = shipFixture(
      { '.gstack/pregate.json': JSON.stringify({ ...POLICY, timeout_s: 1 }) + '\n', 'test/x.test.js': PASSING },
      { [longTestPath]: slow },
    );
    shipFixtures.push(f);

    const r = f.run(PREFLIGHT, ['--tests-only', '--base', 'main', '--lane', LANE]);
    expect(r.status).toBe(3);
    const detailLine = lineOf(r.stdout, 'PREGATE_DETAIL') ?? '';
    expect(detailLine).toContain('timed out after 1000 ms');
    expect(detailLine).toContain('; fix: raise --timeout');
    expect(detailLine).toContain('(PREGATE_INCOMPLETE)');
    // Verify the ellipsis never slices straight through the middle of an ASCII word.
    expect(detailLine).not.toMatch(/[A-Za-z0-9]…|…[A-Za-z0-9]/);
  });
});

describe('bug 3: cancelling gstack-pregate or gstack-ship-preflight reaps child and grandchild processes', () => {
  const SPAWN_GRANDCHILDREN = `const test = require('node:test');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
test('spawns graceful, SIGTERM-ignoring, and detached grandchildren', async () => {
  const root = path.join(__dirname, '..', '..');
  const pidFile = path.join(root, 'tree.pids');
  const gracefulReady = path.join(root, 'graceful-ready.txt');
  const gracefulMarker = path.join(root, 'graceful-term.txt');
  // Grandchild 1: handles SIGTERM cleanly and records cleanup before exiting.
  const graceful = spawn(process.execPath, ['-e', "const fs = require('node:fs'); process.on('SIGTERM', () => { fs.writeFileSync(process.argv[2], 'cleaned'); process.exit(0); }); fs.writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000);", gracefulReady, gracefulMarker], { stdio: 'ignore' });
  // Grandchild 2: stays in runner process group and ignores SIGTERM (must be escalated to SIGKILL).
  const stubborn = spawn('sh', ['-c', "trap '' TERM; sleep 60"], { stdio: 'ignore' });
  // Grandchild 3: starts its own session/process group.
  const detached = spawn('sh', ['-c', 'sleep 60'], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(pidFile, [process.pid, graceful.pid, stubborn.pid, detached.pid].join('\\n') + '\\n');
  await new Promise(r => setTimeout(r, 60000));
});
`;

  test.skipIf(process.platform === 'win32')('SIGTERM to gstack-pregate reaps child, SIGTERM-trapping grandchild, and detached grandchild', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'test/tree.test.js': SPAWN_GRANDCHILDREN });

    const child = spawn(BIN('gstack-pregate'), ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--stall-timeout', '0'], {
      cwd: repo.work,
      env: { ...process.env, ...repo.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr!.on('data', d => { err += d; });
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));

    const pids = await waitPids(path.join(repo.root, 'tree.pids'), 4);
    strayPids.push(...pids);
    const readyAt = Date.now() + 10_000;
    while (!fs.existsSync(path.join(repo.root, 'graceful-ready.txt')) && Date.now() < readyAt) await Bun.sleep(25);
    child.kill('SIGTERM');

    expect(await exited).toBe(143);
    expect(err).toContain('gstack-pregate: cancelled by SIGTERM; killed 1 test process group(s); no pregate.json written');
    expect(fs.existsSync(path.join(repo.root, 'graceful-term.txt'))).toBe(true);
    for (const pid of pids) expect(await goneSoon(pid), `pid ${pid} should be reaped`).toBe(true);
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('SIGHUP to gstack-pregate reaps child and grandchild processes', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    commit(repo, { 'test/tree.test.js': SPAWN_GRANDCHILDREN });

    const child = spawn(BIN('gstack-pregate'), ['--base', 'main', '--allow-repo-commands', '--stage', 'tests', '--stall-timeout', '0'], {
      cwd: repo.work,
      env: { ...process.env, ...repo.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr!.on('data', d => { err += d; });
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));

    const pids = await waitPids(path.join(repo.root, 'tree.pids'), 4);
    strayPids.push(...pids);
    child.kill('SIGHUP');

    expect(await exited).toBe(129);
    expect(err).toContain('gstack-pregate: cancelled by SIGHUP; killed 1 test process group(s); no pregate.json written');
    for (const pid of pids) expect(await goneSoon(pid), `pid ${pid} should be reaped on SIGHUP`).toBe(true);
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('SIGTERM to gstack-ship-preflight reaps gstack-pregate and its child/grandchild test runners', async () => {
    const f = shipFixture(
      { '.gstack/pregate.json': JSON.stringify(POLICY) + '\n', 'test/x.test.js': PASSING },
      { 'test/tree.test.js': SPAWN_GRANDCHILDREN },
    );
    shipFixtures.push(f);

    const child = spawn(PREFLIGHT, ['--tests-only', '--base', 'main', '--lane', LANE], {
      cwd: f.work,
      env: { ...process.env, HOME: f.root, GSTACK_STATE_ROOT: f.state },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>(resolve => child.on('exit', code => resolve(code)));

    const pids = await waitPids(path.join(f.root, 'tree.pids'), 4);
    strayPids.push(...pids);
    child.kill('SIGTERM');

    expect(await exited).toBe(143);
    for (const pid of pids) expect(await goneSoon(pid), `pid ${pid} should be reaped when preflight receives SIGTERM`).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('abrupt SIGKILL of gstack-ship-preflight still triggers parent-exit cleanup in gstack-pregate', async () => {
    const f = shipFixture(
      { '.gstack/pregate.json': JSON.stringify(POLICY) + '\n', 'test/x.test.js': PASSING },
      { 'test/tree.test.js': SPAWN_GRANDCHILDREN },
    );
    shipFixtures.push(f);

    const child = spawn(PREFLIGHT, ['--tests-only', '--base', 'main', '--lane', LANE], {
      cwd: f.work,
      env: { ...process.env, HOME: f.root, GSTACK_STATE_ROOT: f.state },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>(resolve => child.on('exit', () => resolve()));

    const pids = await waitPids(path.join(f.root, 'tree.pids'), 4);
    strayPids.push(...pids);
    const readyAt = Date.now() + 10_000;
    while (!fs.existsSync(path.join(f.root, 'graceful-ready.txt')) && Date.now() < readyAt) await Bun.sleep(25);
    child.kill('SIGKILL');
    await exited;

    for (const pid of pids) expect(await goneSoon(pid, 6000), `pid ${pid} should be reaped after parent SIGKILL`).toBe(true);
    expect(fs.existsSync(path.join(f.root, 'graceful-term.txt'))).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('GSTACK_PARENT_GUARD exits 143 immediately when the named parent died before startup', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const shortLived = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = shortLived.pid!;
    await new Promise<void>(resolve => shortLived.on('exit', () => resolve()));

    const r = runBin(repo, 'gstack-pregate', ['--base', 'main', '--allow-repo-commands', '--stage', 'tests'], {
      GSTACK_PARENT_GUARD: String(deadPid),
    });
    expect(r.status).toBe(143);
    expect(r.err).toContain('cancelled by parent-exit');
    expect(fs.existsSync(path.join(repo.work, '.gstack/tmp/pregate.json'))).toBe(false);
  });

  test.skipIf(process.platform === 'win32')('GSTACK_PARENT_GUARD exits 143 even when the dead parent is still an unreaped zombie', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    // Fork an intermediate parent that exits immediately without being waited on (so it stays a zombie Z
    // where kill(guardPid, 0) still succeeds), then spawn gstack-pregate with GSTACK_PARENT_GUARD=<zombie>.
    const py = [
      'import os, subprocess, sys, time',
      'z = os.fork()',
      'if z == 0:',
      '    os._exit(0)',
      'time.sleep(0.15)',
      'env = dict(os.environ, GSTACK_PARENT_GUARD=str(z))',
      'r = subprocess.run([sys.argv[1], "--help"], cwd=sys.argv[2], env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)',
      'os.waitpid(z, 0)',
      'sys.stderr.write(r.stderr)',
      'sys.exit(r.returncode)',
    ].join('\n');
    const helper = spawn('python3', ['-c', py, BIN('gstack-pregate'), repo.work], {
      cwd: repo.work,
      env: { ...process.env, ...repo.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    helper.stderr!.on('data', d => { err += d; });
    const code = await new Promise<number | null>(resolve => helper.on('exit', c => resolve(c)));
    expect(code).toBe(143);
    expect(err).toContain('cancelled by parent-exit');
  });

  test.skipIf(process.platform === 'win32')('runLanes timeout reaps the non-detached gstack-evidence worker subprocess tree', async () => {
    const repo = makeFixtureRepo();
    repos.push(repo);
    const pidFile = path.join(repo.root, 'lane-worker.pid');
    const prevState = process.env.GSTACK_STATE_ROOT;
    try {
      process.env.GSTACK_STATE_ROOT = repo.env.GSTACK_STATE_ROOT;
      const res = await runLanes(
        repo.work,
        [{ label: 'slow', command: `bash -c 'echo $$ > "${pidFile}"; sleep 600'` }],
        1,
        { timeoutMs: 2_000 },
      );
      expect(res[0]!.exit).not.toBe(0);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
    const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(workerPid) && workerPid > 1).toBe(true);
    if (Number.isInteger(workerPid) && workerPid > 1) strayPids.push(workerPid);
    expect(await goneSoon(workerPid, 6000), `lane worker pid ${workerPid} should be reaped on runLanes timeout`).toBe(true);
  });

  test('binAsync detaches signal cleanup handlers after the child exits', async () => {
    const before = process.listenerCount('SIGTERM');
    const res = await binAsync(process.cwd(), 'gstack-pregate', ['--help'], 10_000);
    expect(res.status).toBe(0);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});
