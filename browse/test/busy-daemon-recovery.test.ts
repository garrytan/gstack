/**
 * #1781 busy-vs-dead pinning test — the "recover from a busy daemon" leg of
 * the browser-lifecycle contract, previously untested.
 *
 * Wedges a fake daemon: /health answers healthy, but the FIRST POST /command
 * hard-destroys the socket (the CLI sees ECONNRESET — exactly what a
 * single-threaded daemon under beacon load looks like). The daemon "PID"
 * is a live sleep child.
 *
 * Contract under test (cli.ts sendCommand + probeHealthWithBackoff):
 *   - CLI must NOT kill the live PID and must NOT restart the daemon
 *     (a restart drops tab/cookie state — the original crash-loop bug).
 *   - It probes /health, sees alive, and retries the SAME command against
 *     the SAME daemon instance.
 *
 * Fails on pre-#1781 code (which killed + restarted on any conn error) and
 * on any regression that reorders the busy-probe before the alive check.
 */

import { describe, test, expect, afterAll, afterEach, mock } from 'bun:test';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { isProcessAlive } from '../src/error-handling';
import { isIdempotentRetry, isPageContentInvocation } from '../src/commands';
import { classifyCommandTransportError } from '../src/cli';

const BOOT_ID = `boot-${Date.now()}`;

interface FakeDaemon {
  port: number;
  commandRequests: number;
  close: () => Promise<void>;
}

/** /health healthy; first POST /command → socket destroy; then 200 + BOOT_ID. */
async function startWedgedDaemon(): Promise<FakeDaemon> {
  const state = { commandRequests: 0 };
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
      return;
    }
    if (req.url === '/command' && req.method === 'POST') {
      state.commandRequests += 1;
      if (state.commandRequests === 1) {
        req.socket.destroy(); // wedged: connection dies mid-request
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`RECOVERED ${BOOT_ID}`);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('fake daemon: bad address');
  return {
    port: addr.port,
    get commandRequests() { return state.commandRequests; },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

function runCli(args: string[], env: Record<string, string>, timeoutMs = 20_000):
  Promise<{ code: number; stdout: string; stderr: string }> {
  const cliPath = path.resolve(__dirname, '../src/cli.ts');
  return new Promise((resolve) => {
    const proc = spawn('bun', ['run', cliPath, ...args], { timeout: timeoutMs, env });
    let stdout = ''; let stderr = '';
    proc.stdout.on('data', (d) => stdout += d.toString());
    proc.stderr.on('data', (d) => stderr += d.toString());
    proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const spawnedChildren: ChildProcess[] = [];
function spawnSleepPid(seconds = 60): ChildProcess {
  const child = spawn('sleep', [String(seconds)], { stdio: 'ignore' });
  spawnedChildren.push(child);
  return child;
}
function killDaemonGroup(stateFile: string): void {
  try {
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    if (st?.pid && isProcessAlive(st.pid)) {
      try { process.kill(-st.pid, 'SIGKILL'); } catch {
        try { process.kill(st.pid, 'SIGKILL'); } catch {}
      }
    }
  } catch { /* no state file */ }
}
afterEach(() => { mock.restore(); });
afterAll(() => {
  for (const child of spawnedChildren) {
    try { child.kill('SIGKILL'); } catch {}
  }
});

describe('#1781 busy-daemon recovery (CLI integration)', () => {
  test('retries without kill; same daemon instance, state file untouched', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-busy-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const daemon = await startWedgedDaemon();
    try {
      // A live process standing in for the daemon PID. If the CLI takes the
      // dead path it SIGTERMs this child — the aliveness assert catches it.
      const daemonPidChild = spawnSleepPid(60);
      const daemonPid = daemonPidChild.pid!;

      const stateContent = {
        pid: daemonPid,
        port: daemon.port,
        token: 'busy-test-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'launched' as const,
      };
      fs.writeFileSync(stateFile, JSON.stringify(stateContent, null, 2));

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;

      const result = await runCli(['status'], env);

      // Recovered: retried the same command against the same daemon instance.
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`RECOVERED ${BOOT_ID}`);
      // The fork's CLI announces the busy retry on stderr; ours retries at the
      // probe layer without a message. Either is fine — the load-bearing
      // behavior is retry-without-kill, asserted below.
      expect(daemon.commandRequests).toBe(2); // wedged once, served once

      // Never killed, never restarted — tab/cookie state intact.
      expect(result.stderr).not.toContain('Restarting');
      expect(isProcessAlive(daemonPid)).toBe(true);
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))).toEqual(stateContent);
    } finally {
      // Cleanup must run even when an assertion throws — otherwise a failed
      // run leaks the wedged fake daemon and the tmp dir.
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('isIdempotentRetry strict allowlist & transport error classification', () => {
  test('negative controls: writes, arbitrary JS, compound commands, and mutating read flags return false', () => {
    const nonIdempotent: Array<[string, string[]]> = [
      ['click', ['#add']],
      ['fill', ['#email', 'a@b.test']],
      ['goto', ['https://example.test']],
      ['reload', []],
      ['js', ['document.title']],
      ['eval', ['/tmp/script.js']],
      ['chain', ['[["text"]]']],
      ['tab-each', ['text']],
      ['cdp', ['Page.getLayoutMetrics']],
      ['diff', ['https://a.test', 'https://b.test']],
      ['snapshot', ['-D']],
      ['snapshot', ['--diff']],
      ['snapshot', ['-i', '-D']],
      ['snapshot', ['-a']],
      ['snapshot', ['-o', '/tmp/snap.png']],
      ['snapshot', ['-H', '{}']],
      ['snapshot', ['--unknown']],
      ['storage', ['set', 'k', 'v']],
      ['storage', ['set']],
      ['console', ['--clear']],
      ['console', ['--clear', '--all-tabs']],
      ['console', ['--all-tabs', '--clear']],
      ['console', ['--unknown']],
      ['network', ['--clear']],
      ['network', ['--clear', '--all-tabs']],
      ['network', ['--capture']],
      ['network', ['--capture', 'stop']],
      ['network', ['--export', '/tmp/net.jsonl']],
      ['dialog', ['--clear']],
      ['dialog', ['--clear', '--all-tabs']],
      ['cookie-import-browser', ['chromium', '--all']],
      ['text', ['--out', '/tmp/out.txt']],
      ['tab', ['1']],
      ['newtab', []],
      ['closetab', []],
      ['stop', []],
      ['restart', []],
      ['screenshot', ['/tmp/s.png']],
      ['pdf', ['/tmp/p.pdf']],
      ['responsive', []],
      ['setcontent', ['/tmp/a.html']],
      ['unknown-cmd', []],
    ];
    for (const [cmd, args] of nonIdempotent) {
      expect(isIdempotentRetry(cmd, args), `expected ${cmd} ${args.join(' ')} to be non-idempotent`).toBe(false);
    }
    // Mutating flag orders match read-commands.ts dispatch: --clear anywhere, --capture/--export only at args[0]
    expect(isPageContentInvocation('console', ['--all-tabs', '--clear'])).toBe(false);
    expect(isPageContentInvocation('network', ['--all-tabs', '--clear'])).toBe(false);
    expect(isPageContentInvocation('dialog', ['--all-tabs', '--clear'])).toBe(false);
    expect(isPageContentInvocation('network', ['--capture', 'stop'])).toBe(false);
    expect(isPageContentInvocation('network', ['--export', '/tmp/out.json'])).toBe(false);
    expect(isPageContentInvocation('network', ['--all-tabs', '--capture', 'stop'])).toBe(true);
    expect(isPageContentInvocation('network', ['--bodies', '--export', '/tmp/out.json'])).toBe(true);
  });

  test('positive controls: provably read-only commands and allowlisted flags return true', () => {
    const idempotent: Array<[string, string[]]> = [
      ['text', []],
      ['text', ['h1']],
      ['text', ['--tab-id', '2', 'h1']],
      ['status', []],
      ['status', ['--session', 's1']],
      ['url', []],
      ['tabs', []],
      ['html', []],
      ['html', ['#main']],
      ['links', []],
      ['forms', []],
      ['accessibility', []],
      ['css', ['h1', 'color']],
      ['attrs', ['@e1']],
      ['is', ['visible', '#btn']],
      ['cookies', []],
      ['perf', []],
      ['storage', []],
      ['console', []],
      ['console', ['--errors']],
      ['console', ['--all-tabs']],
      ['console', ['--errors', '--all-tabs']],
      ['console', ['--all-tabs', '--errors']],
      ['network', []],
      ['network', ['--all-tabs']],
      ['network', ['--bodies']],
      ['dialog', []],
      ['dialog', ['--all-tabs']],
      ['memory', []],
      ['memory', ['--json']],
      ['data', ['--og']],
      ['media', ['--images', '#gallery']],
      ['inspect', ['--history']],
      ['snapshot', []],
      ['snapshot', ['-i', '-c', '-d', '2', '-s', '#main', '-C']],
      ['ux-audit', []],
      ['help', []],
    ];
    for (const [cmd, args] of idempotent) {
      expect(isIdempotentRetry(cmd, args), `expected ${cmd} ${args.join(' ')} to be idempotent`).toBe(true);
    }
  });

  test('classifyCommandTransportError separates ECONNREFUSED from ECONNRESET and unclassified fetch failed', () => {
    expect(classifyCommandTransportError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe('connection-refused');
    expect(classifyCommandTransportError(Object.assign(new Error('refused'), { code: 'ConnectionRefused' }))).toBe('connection-refused');
    expect(classifyCommandTransportError(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe('connection-refused');
    expect(classifyCommandTransportError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe('uncertain-delivery');
    expect(classifyCommandTransportError(Object.assign(new Error('closed'), { code: 'ConnectionClosed' }))).toBe('uncertain-delivery');
    expect(classifyCommandTransportError(new Error('fetch failed'))).toBe('uncertain-delivery');
    expect(classifyCommandTransportError(new Error('unrelated error'))).toBe('other');
  });

  test('unclassified fetch failed and ECONNRESET refuse replay across mutating read/meta commands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-isolated-state-'));
    const stateFile = path.join(tmpDir, 'missing-browse.json');
    const cliModule = path.resolve(__dirname, '../src/cli.ts');
    const script = `
      import { sendCommand } from ${JSON.stringify(cliModule)};
      const fakeState = { port: 1, token: 'synthetic', pid: 2147483646, startedAt: new Date().toISOString(), serverPath: '' };
      const cases = [
        ['click', ['#add'], new Error('fetch failed')],
        ['storage', ['set', 'k', 'v'], Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
        ['console', ['--clear'], Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
        ['network', ['--capture'], Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
        ['snapshot', ['-D'], Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
        ['diff', ['https://a.test', 'https://b.test'], Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
      ];
      for (const [cmd, args, err] of cases) {
        let calls = 0;
        globalThis.fetch = (async () => { calls++; throw err; });
        let threw = '';
        try {
          await sendCommand(fakeState, cmd, args);
        } catch (e) {
          threw = String(e?.message || e);
        }
        if (!/outcome unknown.*not replayed/i.test(threw) || calls !== 1) {
          console.error('FAIL', cmd, args, { calls, threw });
          process.exit(1);
        }
      }
      console.log('ALL_CASES_OK');
    `;
    try {
      const res = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const proc = spawn('bun', [...bunIsolationArgs(), '-e', script], {
          timeout: 15_000,
          env: { ...process.env, BROWSE_STATE_FILE: stateFile },
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => stdout += d.toString());
        proc.stderr.on('data', (d) => stderr += d.toString());
        proc.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
      });
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain('ALL_CASES_OK');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/** Helper: daemon that answers /health healthy until POST /command destroys socket, then answers /health 503. */
async function startDropThenUnhealthyDaemon(): Promise<FakeDaemon> {
  const state = { commandRequests: 0, healthy: true };
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (state.healthy) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'healthy' }));
      } else {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'wedged' }));
      }
      return;
    }
    if (req.url === '/command' && req.method === 'POST') {
      state.commandRequests += 1;
      state.healthy = false;
      req.socket.destroy();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('fake daemon: bad address');
  return {
    port: addr.port,
    get commandRequests() { return state.commandRequests; },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

describe('non-replay safety & Bun.serve idleTimeout (CLI integration)', () => {
  test('ECONNRESET on live healthy daemon does NOT replay non-idempotent commands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-noreplay-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const daemon = await startWedgedDaemon();
    try {
      const daemonPidChild = spawnSleepPid(60);
      const daemonPid = daemonPidChild.pid!;
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: daemonPid,
        port: daemon.port,
        token: 'noreplay-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'launched' as const,
      }, null, 2));

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;

      const result = await runCli(['click', '#add'], env);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('outcome unknown');
      expect(result.stderr).toContain('not replayed');
      expect(daemon.commandRequests).toBe(1);
      expect(isProcessAlive(daemonPid)).toBe(true);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('ECONNRESET on live unhealthy PID stays report-busy with zero write resend', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-busy-reset-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const daemon = await startDropThenUnhealthyDaemon();
    try {
      const daemonPidChild = spawnSleepPid(60);
      const daemonPid = daemonPidChild.pid!;
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: daemonPid,
        port: daemon.port,
        token: 'busy-reset-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'launched' as const,
      }, null, 2));

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;

      const result = await runCli(['click', '#add'], env, 30_000);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('Daemon busy');
      expect(result.stderr).toContain('not replayed');
      expect(daemon.commandRequests).toBe(1);
      expect(isProcessAlive(daemonPid)).toBe(true);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 35_000);

  test('ECONNRESET + live unhealthy PID + --force-restart exits nonzero with zero write resend', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-force-noreplay-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const daemon = await startDropThenUnhealthyDaemon();
    try {
      const daemonPidChild = spawnSleepPid(60);
      const daemonPid = daemonPidChild.pid!;
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: daemonPid,
        port: daemon.port,
        token: 'force-noreplay-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'launched' as const,
      }, null, 2));

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;

      const result = await runCli(['--force-restart', 'click', '#add'], env, 30_000);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain('outcome unknown');
      expect(result.stderr).toContain('not replayed');
      expect(result.stderr).not.toContain('killing live daemon');
      expect(daemon.commandRequests).toBe(1);
      expect(isProcessAlive(daemonPid)).toBe(true);
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 35_000);

  test('ECONNREFUSED + dead PID replays goto after restarting dead daemon', async () => {
    if (process.platform === 'win32') return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-refused-replay-'));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-refused-profile-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>Replayed Goto Target</h1></body></html>');
    });
    await new Promise<void>((resolve, reject) => {
      targetServer.once('error', reject);
      targetServer.listen(0, '127.0.0.1', () => resolve());
    });
    const targetPort = (targetServer.address() as { port: number }).port;

    // Dying daemon: answers /health once so ensureServer() hands off to sendCommand(),
    // after closing its listening socket and killing its dummy PID, so POST /command
    // hits genuine ECONNREFUSED against a dead PID.
    const dyingPidChild = spawnSleepPid(60);
    const dyingPid = dyingPidChild.pid!;
    let dyingServerClosed = false;
    const dyingServer = http.createServer((req, res) => {
      if (req.url === '/health') {
        dyingServer.close();
        dyingServerClosed = true;
        // The CLI reads the PID as soon as its POST is refused, and a killed child still counts as alive until it is reaped.
        dyingPidChild.once('exit', () => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
          res.end(JSON.stringify({ status: 'healthy' }));
        });
        dyingPidChild.kill('SIGKILL');
        return;
      }
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      dyingServer.once('error', reject);
      dyingServer.listen(0, '127.0.0.1', () => resolve());
    });
    const dyingPort = (dyingServer.address() as { port: number }).port;

    try {
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: dyingPid,
        port: dyingPort,
        token: 'refused-replay-token',
        startedAt: new Date().toISOString(),
        serverPath: '',
        mode: 'launched' as const,
      }, null, 2));

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;
      env.CHROMIUM_PROFILE = profileDir;

      const result = await runCli(['goto', `http://127.0.0.1:${targetPort}/`], env, 45_000);
      expect(result.code).toBe(0);
      expect(result.stderr).toContain('Restarting');
      expect(result.stdout).toContain(`127.0.0.1:${targetPort}`);
    } finally {
      killDaemonGroup(stateFile);
      if (!dyingServerClosed) {
        await new Promise<void>((r) => dyingServer.close(() => r()));
      }
      await new Promise<void>((r) => targetServer.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }, 60_000);

  test('server.ts configures Bun.serve idleTimeout: 120 and >10s chain completes without ECONNRESET', async () => {
    const serverSrc = fs.readFileSync(path.resolve(import.meta.dir, '../src/server.ts'), 'utf-8');
    expect(serverSrc).toMatch(/Bun\.serve\(\{[\s\S]*?idleTimeout:\s*120[\s\S]*?fetch:\s*handle\.fetchLocal/);
    if (process.platform === 'win32') return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-idletimeout-'));
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-idletimeout-profile-'));
    const stateFile = path.join(tmpDir, 'browse.json');
    try {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.BROWSE_STATE_FILE = stateFile;
      env.CHROMIUM_PROFILE = profileDir;

      // Boot real server.ts daemon first
      const boot = await runCli(['status'], env, 30_000);
      expect(boot.code).toBe(0);

      // Run a >10s chain over real Bun.serve HTTP — under Bun 1.4.4's default
      // 10s idleTimeout this would fail with ECONNRESET at 10s.
      const chainPayload = JSON.stringify([
        ['js', 'await new Promise(r => setTimeout(r, 11000)); return "chain-survived-11s"'],
        ['url'],
      ]);
      const result = await runCli(['chain', chainPayload], env, 30_000);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('chain-survived-11s');
      expect(result.stderr).not.toContain('ECONNRESET');
    } finally {
      killDaemonGroup(stateFile);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }, 60_000);
});
