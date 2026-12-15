/**
 * Regression tests for clean headed `browse disconnect` (#5422):
 *   1. Server `disconnect` defers shutdown() until after the HTTP 200 response
 *      flushes (matching `stop` and `restart`).
 *   2. CLI `browse disconnect` receives HTTP 200, prints the normal clean
 *      message ("Disconnected from real browser."), and waits (bounded poll)
 *      for the daemon PID, state file, and headed Chromium profile locks to
 *      clear before returning — preventing an immediate `browse connect` race.
 *   3. Unresponsive-daemon fallback still force-kills and cleans state/locks
 *      when the server does not answer, returns "Not in headed mode", or
 *      returns HTTP 200 and fails to exit within the shutdown budget.
 */

import { describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { handleMetaCommand } from '../src/meta-commands';
import {
  DISCONNECT_SHUTDOWN_TIMEOUT_MS,
  hasChromiumProfileLocks,
  isSameDaemonState,
  waitForDisconnectShutdown,
} from '../src/cli';
import { isProcessAlive } from '../src/error-handling';
import { profileOwner } from '../src/chromium-profiles';

const CLI_PATH = path.resolve(import.meta.dir, '../src/cli.ts');
const SERVER_PATH = path.resolve(import.meta.dir, '../src/server.ts');
const SERVER_URL = pathToFileURL(SERVER_PATH).href;
const CONFIG_URL = pathToFileURL(path.resolve(import.meta.dir, '../src/config.ts')).href;
const UNREACHABLE_LOOPBACK_PORT = 1;

function baseEnv(stateFile: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.BROWSE_STATE_FILE = stateFile;
  delete env.CHROMIUM_PROFILE;
  for (const [k, v] of Object.entries(extra)) env[k] = v;
  return env;
}

function runCli(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [...bunIsolationArgs(), 'run', CLI_PATH, ...args], {
      timeout: timeoutMs,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function seedProfileLocks(profileDir: string): void {
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'SingletonCookie'), 'cookie');
  fs.writeFileSync(path.join(profileDir, 'SingletonSocket'), 'socket');
  if (process.platform !== 'win32') {
    const lockPath = path.join(profileDir, 'SingletonLock');
    try { fs.unlinkSync(lockPath); } catch {}
    fs.symlinkSync(`${os.hostname()}-999999999`, lockPath);
  }
}

function lockExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (err: any) {
    return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
  }
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

function spawnHeadedServerStub(
  stateFile: string,
  profileDir: string,
  closeDelayMs: number,
): ChildProcess {
  const script = `
    import * as fs from 'fs';
    import { buildFetchHandler, __testInternals__ } from ${JSON.stringify(SERVER_URL)};
    import { resolveConfig } from ${JSON.stringify(CONFIG_URL)};

    const token = 'test-disconnect-token';
    const bm = __testInternals__.browserManager as any;
    bm.getConnectionMode = () => 'headed';
    bm.isWatching = () => false;
    bm.getCurrentUrl = () => 'about:blank';
    bm.getTabCount = () => 1;
    bm.hasCookieImports = () => false;
    bm.resetFailures = () => {};
    bm.ensureCommandTab = async () => undefined;
    bm.close = async () => {
      await new Promise((r) => setTimeout(r, ${closeDelayMs}));
    };

    const handle = buildFetchHandler({
      authToken: token,
      browsePort: 0,
      idleTimeoutMs: 1800000,
      config: resolveConfig(),
      ownsTerminalAgent: false,
      browserManager: bm,
    });

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: handle.fetchLocal,
    });

    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({
      pid: process.pid,
      instanceId: __testInternals__.serverInstanceId,
      port: server.port,
      token,
      startedAt: new Date().toISOString(),
      serverPath: ${JSON.stringify(SERVER_PATH)},
      mode: 'headed',
    }, null, 2));

    process.stdin.resume();
    const bye = () => process.exit(0);
    process.stdin.on('end', bye);
    process.stdin.on('error', bye);
    process.stdin.on('close', bye);
  `;
  return spawn(process.execPath, [...bunIsolationArgs(), '-e', script], {
    env: baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function spawnNonExitingHttpStub(
  stateFile: string,
  responseBody: string,
  ignoreSigterm = false,
): ChildProcess {
  const script = `
    import * as fs from 'fs';
    const token = 'test-stuck-token';
    if (${JSON.stringify(ignoreSigterm)}) {
      process.on('SIGTERM', () => {});
    }
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === '/command' && req.method === 'POST') {
          return new Response(${JSON.stringify(responseBody)}, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({
      pid: process.pid,
      instanceId: 'stub-instance',
      port: server.port,
      token,
      startedAt: new Date().toISOString(),
      serverPath: '',
      mode: 'headed',
    }, null, 2));
    process.stdin.resume();
    const bye = () => process.exit(0);
    process.stdin.on('end', bye);
    process.stdin.on('error', bye);
    process.stdin.on('close', bye);
  `;
  return spawn(process.execPath, [...bunIsolationArgs(), '-e', script], {
    env: baseEnv(stateFile),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('disconnect acknowledgement ordering (meta-commands)', () => {
  test('headed disconnect acknowledges before invoking shutdown', async () => {
    let shutdownCalls = 0;
    let resolveShutdown!: () => void;
    const shutdownFired = new Promise<void>((resolve) => { resolveShutdown = resolve; });
    const manager = {
      getConnectionMode: () => 'headed',
      getActiveSession: () => ({}),
    } as any;

    const result = await handleMetaCommand('disconnect', [], manager, async () => {
      shutdownCalls += 1;
      resolveShutdown();
    });

    expect(result).toBe('Disconnected. Server will restart in headless mode on next command.');
    expect(shutdownCalls).toBe(0);
    await Promise.race([
      shutdownFired,
      Bun.sleep(1_000).then(() => { throw new Error('Timed out waiting for deferred disconnect shutdown'); }),
    ]);
    expect(shutdownCalls).toBe(1);
  });

  test('non-headed disconnect returns message without invoking shutdown', async () => {
    let shutdownCalls = 0;
    const manager = {
      getConnectionMode: () => 'launched',
      getActiveSession: () => ({}),
    } as any;

    const result = await handleMetaCommand('disconnect', [], manager, async () => {
      shutdownCalls += 1;
    });

    expect(result).toBe('Not in headed mode — nothing to disconnect.');
    await Bun.sleep(60);
    expect(shutdownCalls).toBe(0);
  });
});

describe('browse disconnect end-to-end clean shutdown and fallback', () => {
  test('returns HTTP 200, prints clean disconnect message, and waits for daemon/state/locks to clear before returning', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-disconnect-clean-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const profileDir = path.join(tmpDir, 'chromium-profile');
    seedProfileLocks(profileDir);

    // 250ms close delay ensures a CLI that exits immediately on HTTP 200
    // without waiting would still see a live PID, state file, and locks.
    const daemon = spawnHeadedServerStub(stateFile, profileDir, 250);
    try {
      await waitForFile(stateFile);
      const env = baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir });

      const result = await runCli(['disconnect'], env);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe('Disconnected from real browser.');
      expect(result.stdout).not.toContain('server was unresponsive');

      // Immediately after CLI returns (zero extra sleep): daemon, state, and locks are already gone.
      expect(isProcessAlive(daemon.pid!)).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);
      expect(lockExists(path.join(profileDir, 'SingletonCookie'))).toBe(false);
      expect(lockExists(path.join(profileDir, 'SingletonSocket'))).toBe(false);
      if (process.platform !== 'win32') {
        expect(lockExists(path.join(profileDir, 'SingletonLock'))).toBe(false);
      }
      expect(profileOwner(profileDir)).toEqual({ state: 'free' });

      // An immediate follow-up command sees clean disconnected state (no race).
      const second = await runCli(['disconnect'], env);
      expect(second.code).toBe(0);
      expect(second.stdout.trim()).toBe('Not in headed/custom-config mode — nothing to disconnect.');
    } finally {
      try { daemon.stdin?.end(); } catch {}
      try { daemon.kill('SIGKILL'); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  test('falls back to force cleanup when headed server is unreachable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-disconnect-unresponsive-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const readyFile = path.join(tmpDir, 'wedged.ready');
    const profileDir = path.join(tmpDir, 'chromium-profile');
    seedProfileLocks(profileDir);

    const wedged = spawn(process.execPath, [
      ...bunIsolationArgs(),
      '-e',
      `import * as fs from 'fs'; process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready'); process.stdin.resume(); const bye = () => process.exit(0); process.stdin.on('end', bye); process.stdin.on('error', bye); process.stdin.on('close', bye);`,
    ], { stdio: ['pipe', 'ignore', 'ignore'] });

    try {
      await waitForFile(readyFile);
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: wedged.pid,
        instanceId: 'wedged-instance',
        port: UNREACHABLE_LOOPBACK_PORT,
        token: 'wedged-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'headed',
      }, null, 2));

      const result = await runCli(['disconnect'], baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir }));

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe('Disconnected (server was unresponsive — force cleaned).');
      expect(isProcessAlive(wedged.pid!)).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);
      expect(lockExists(path.join(profileDir, 'SingletonCookie'))).toBe(false);
      expect(lockExists(path.join(profileDir, 'SingletonSocket'))).toBe(false);
      if (process.platform !== 'win32') {
        expect(lockExists(path.join(profileDir, 'SingletonLock'))).toBe(false);
      }
    } finally {
      try { wedged.stdin?.end(); } catch {}
      try { wedged.kill('SIGKILL'); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  test('falls back to force cleanup when server returns HTTP 200 but fails to exit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-disconnect-hung-200-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const profileDir = path.join(tmpDir, 'chromium-profile');
    seedProfileLocks(profileDir);

    const stuck = spawnNonExitingHttpStub(
      stateFile,
      'Disconnected. Server will restart in headless mode on next command.',
    );
    try {
      await waitForFile(stateFile);
      const result = await runCli(['disconnect'], baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir }));

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe('Disconnected (server was unresponsive — force cleaned).');
      expect(isProcessAlive(stuck.pid!)).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);
      expect(lockExists(path.join(profileDir, 'SingletonCookie'))).toBe(false);
      if (process.platform !== 'win32') {
        expect(lockExists(path.join(profileDir, 'SingletonLock'))).toBe(false);
      }
    } finally {
      try { stuck.stdin?.end(); } catch {}
      try { stuck.kill('SIGKILL'); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  test('falls back immediately to force cleanup when server replies "Not in headed mode"', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-disconnect-mode-drift-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const profileDir = path.join(tmpDir, 'chromium-profile');
    seedProfileLocks(profileDir);

    const drifted = spawnNonExitingHttpStub(
      stateFile,
      'Not in headed mode — nothing to disconnect.',
    );
    try {
      await waitForFile(stateFile);
      const started = Date.now();
      const result = await runCli(['disconnect'], baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir }));
      const elapsedMs = Date.now() - started;

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe('Disconnected (server was unresponsive — force cleaned).');
      expect(isProcessAlive(drifted.pid!)).toBe(false);
      expect(fs.existsSync(stateFile)).toBe(false);
      // Should not burn the full graceful-exit timeout when the server declined shutdown.
      expect(elapsedMs).toBeLessThan(DISCONNECT_SHUTDOWN_TIMEOUT_MS - 1_500);
    } finally {
      try { drifted.stdin?.end(); } catch {}
      try { drifted.kill('SIGKILL'); } catch {}
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, 30_000);

  test('ignores non-positive PIDs (0 and -1) during force cleanup instead of signaling process group or UID', async () => {
    for (const badPid of [0, -1]) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-disconnect-bad-pid-'));
      const stateFile = path.join(tmpDir, 'browse.json');
      const profileDir = path.join(tmpDir, 'chromium-profile');
      seedProfileLocks(profileDir);
      try {
        fs.writeFileSync(stateFile, JSON.stringify({
          pid: badPid,
          instanceId: 'corrupt-instance',
          port: UNREACHABLE_LOOPBACK_PORT,
          token: 'corrupt-token',
          startedAt: new Date().toISOString(),
          serverPath: '',
          mode: 'headed',
        }, null, 2));

        const result = await runCli(['disconnect'], baseEnv(stateFile, { CHROMIUM_PROFILE: profileDir }));

        expect(result.code).toBe(0);
        expect(result.stdout.trim()).toBe('Disconnected (server was unresponsive — force cleaned).');
        expect(fs.existsSync(stateFile)).toBe(false);
        expect(lockExists(path.join(profileDir, 'SingletonCookie'))).toBe(false);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  }, 30_000);
});

describe('waitForDisconnectShutdown and state/lock helpers', () => {
  test('DISCONNECT_SHUTDOWN_TIMEOUT_MS exceeds server.ts bounded headed teardown budget', () => {
    // 25ms defer + 2s stopAgentByRecord + 2s persistSessionState + 5s closeRaceMs + 1s cleanupXvfb ≈ 10.025s
    expect(DISCONNECT_SHUTDOWN_TIMEOUT_MS).toBeGreaterThanOrEqual(10_500);
  });

  test('isSameDaemonState distinguishes pid and instanceId', () => {
    expect(isSameDaemonState(null, { pid: 10, instanceId: 'a' })).toBe(false);
    expect(isSameDaemonState({ pid: 11, instanceId: 'a' }, { pid: 10, instanceId: 'a' })).toBe(false);
    expect(isSameDaemonState({ pid: 10, instanceId: 'a' }, { pid: 10, instanceId: 'a' })).toBe(true);
    expect(isSameDaemonState({ pid: 10, instanceId: 'b' }, { pid: 10, instanceId: 'a' })).toBe(false);
    expect(isSameDaemonState({ pid: 10 }, { pid: 10, instanceId: 'a' })).toBe(false);
    expect(isSameDaemonState({ pid: 10, instanceId: 'a' }, { pid: 10 })).toBe(false);
    expect(isSameDaemonState({ pid: 10 }, { pid: 10 })).toBe(true);
  });

  test('hasChromiumProfileLocks detects regular lock files and dangling SingletonLock symlinks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-lock-detect-'));
    try {
      expect(hasChromiumProfileLocks(tmpDir)).toBe(false);

      const cookiePath = path.join(tmpDir, 'SingletonCookie');
      fs.writeFileSync(cookiePath, 'cookie');
      expect(hasChromiumProfileLocks(tmpDir)).toBe(true);
      fs.unlinkSync(cookiePath);
      expect(hasChromiumProfileLocks(tmpDir)).toBe(false);

      if (process.platform !== 'win32') {
        const lockPath = path.join(tmpDir, 'SingletonLock');
        fs.symlinkSync(`${os.hostname()}-999999999`, lockPath);
        // fs.existsSync returns false on dangling symlinks; lstat-based detection must return true.
        expect(fs.existsSync(lockPath)).toBe(false);
        expect(hasChromiumProfileLocks(tmpDir)).toBe(true);
        fs.unlinkSync(lockPath);
        expect(hasChromiumProfileLocks(tmpDir)).toBe(false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('waits until PID exits, state file is removed, and headed profile locks clear', async () => {
    let tick = 0;
    let clock = 0;
    const ok = await waitForDisconnectShutdown(
      { pid: 4242, instanceId: 'inst-1', mode: 'headed' },
      {
        isAlive: () => tick < 1,
        stateFileExists: () => tick < 2,
        readCurrentState: () => ({ pid: 4242, instanceId: 'inst-1' }),
        hasProfileLocks: () => tick < 3,
        sleep: async (ms) => { clock += ms; tick += 1; },
        now: () => clock,
        timeoutMs: 500,
        pollIntervalMs: 20,
      },
    );
    expect(ok).toBe(true);
    expect(tick).toBe(3);
  });

  test('returns false on timeout if PID stays alive, state file remains, or locks remain', async () => {
    for (const stuck of ['pid', 'state', 'locks'] as const) {
      let clock = 0;
      const ok = await waitForDisconnectShutdown(
        { pid: 4242, instanceId: 'inst-1', mode: 'headed' },
        {
          isAlive: () => stuck === 'pid',
          stateFileExists: () => stuck === 'state',
          readCurrentState: () => ({ pid: 4242, instanceId: 'inst-1' }),
          hasProfileLocks: () => stuck === 'locks',
          sleep: async (ms) => { clock += ms; },
          now: () => clock,
          timeoutMs: 100,
          pollIntervalMs: 25,
        },
      );
      expect(ok).toBe(false);
      expect(clock).toBe(100);
    }
  });

  test('succeeds without blocking on a concurrent successor daemon locks once target PID exits', async () => {
    let tick = 0;
    let clock = 0;
    const ok = await waitForDisconnectShutdown(
      { pid: 4242, instanceId: 'inst-old', mode: 'headed' },
      {
        isAlive: () => tick < 1,
        stateFileExists: () => true,
        readCurrentState: () => ({ pid: 5555, instanceId: 'inst-new' }),
        hasProfileLocks: () => true, // belongs to successor daemon
        sleep: async (ms) => { clock += ms; tick += 1; },
        now: () => clock,
        timeoutMs: 500,
        pollIntervalMs: 20,
      },
    );
    expect(ok).toBe(true);
    expect(tick).toBe(1);
  });
});
