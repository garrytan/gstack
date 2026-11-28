/**
 * #4812 public-only mode against a real Chromium. One loopback HTTP fixture
 * plays the public site (the guard's reason hook allows exactly its port);
 * another plays a private service and counts every TCP connection it gets.
 * The public page aims images, fetch, a WebSocket, an iframe, a form POST and
 * a redirect at the private service by 127.0.0.1 and by localhost. With the
 * guard as Chromium's only proxy the private service must see no connection;
 * the same page without the guard reaches it (negative control). Then the
 * daemon itself: a public-only goto to loopback is refused with the code and
 * fix (goto and download), the CLI refuses an unguardable setup and a mismatched
 * daemon, and BrowserManager's own launch carries the public-only switches.
 *
 * Value: protects=no Chromium connection (subresource, fetch, WebSocket, frame, form, redirect, page.request) reaches a non-public address in public-only mode, loopback included, and the daemon wires the mode end to end;
 *   fails_when=Chromium gets a bypass list or loses the WebRTC switch, Playwright stops proxying loopback, the guard lets a loopback port through, page.request skips the proxy, the daemon starts without the guard, or the CLI reuses a daemon in the other mode;
 *   why_new=address-guard.test.ts drives the guard with a SOCKS client, which cannot show what Chromium routes around a proxy;
 *   seam=the guard's reason hook counts one fixture port as public; no_claim=service workers, WebRTC traffic and real DNS rebinding are not exercised here (the WebRTC switch is checked on the command line; the single lookup is unit-tested); Windows is skipped
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium } from 'playwright';
import { startAddressGuard } from '../src/address-guard';
import { addressRefusalReason, WEBRTC_PROXIED_ONLY_ARG } from '../src/public-only';
import { BrowserManager } from '../src/browser-manager';
import { readPidCmdline } from '../src/xvfb';

let publicServer: http.Server;
let publicPort = 0;
let privateServer: net.Server;
let privatePort = 0;
let privateHits = 0;
const privateSockets = new Set<net.Socket>();

beforeAll(async () => {
  privateServer = net.createServer((sock) => {
    privateHits++;
    privateSockets.add(sock);
    sock.on('close', () => privateSockets.delete(sock));
    sock.on('error', () => {});
    sock.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok');
  });
  await new Promise<void>((resolve) => privateServer.listen(0, '127.0.0.1', resolve));
  privatePort = (privateServer.address() as net.AddressInfo).port;
  publicServer = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { Location: `http://127.0.0.1:${privatePort}/redirected` }); res.end(); return; }
    const priv = `http://127.0.0.1:${privatePort}`;
    const named = `http://localhost:${privatePort}`;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><title>public</title>
      <img src="${priv}/img"><img src="${named}/img"><img src="/redirect">
      <iframe src="${priv}/frame"></iframe><iframe name="sink"></iframe>
      <form id="f" method="post" action="${priv}/form" target="sink"><input name="a" value="1"></form>
      <script>
        fetch('${priv}/fetch', { mode: 'no-cors' }).catch(() => {});
        fetch('${named}/fetch', { mode: 'no-cors' }).catch(() => {});
        try { new WebSocket('ws://127.0.0.1:${privatePort}/ws'); } catch {}
        document.getElementById('f').submit();
      </script>`);
  });
  await new Promise<void>((resolve) => publicServer.listen(0, '127.0.0.1', resolve));
  publicPort = (publicServer.address() as net.AddressInfo).port;
});

afterAll(async () => {
  publicServer.closeAllConnections();
  await new Promise<void>((resolve) => publicServer.close(() => resolve()));
  for (const sock of privateSockets) sock.destroy();
  await new Promise<void>((resolve) => privateServer.close(() => resolve()));
});

const reason = (address: string, port: number) => (port === publicPort && address === '127.0.0.1' ? null : addressRefusalReason(address));

async function loadPublicPage(proxy: { server: string } | undefined): Promise<{ title: string; requestError: string | null }> {
  const browser = await chromium.launch({ headless: true, ...(proxy ? { proxy } : {}), args: proxy ? [WEBRTC_PROXIED_ONLY_ARG] : [] });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${publicPort}/`, { waitUntil: 'load', timeout: 20_000 });
    await page.waitForTimeout(1_500);
    const requestError = await page.request.fetch(`http://127.0.0.1:${privatePort}/api`, { timeout: 5_000 }).then(() => null, (err: Error) => err.message);
    await page.request.fetch(`http://127.0.0.1:${publicPort}/redirect`, { timeout: 5_000 }).catch(() => null);
    return { title: await page.title(), requestError };
  } finally {
    await browser.close();
  }
}

describe.skipIf(process.platform === 'win32')('#4812 public-only: Chromium through the guard', () => {
  test('negative control: without the guard the public page reaches the private service', async () => {
    privateHits = 0;
    const r = await loadPublicPage(undefined);
    expect(r.title).toBe('public');
    expect(privateHits).toBeGreaterThan(0);
  }, 60_000);

  test('with the guard as the only proxy, the page loads and the private service sees no connection', async () => {
    const guard = await startAddressGuard({ reason });
    try {
      privateHits = 0;
      const r = await loadPublicPage({ server: `socks5://127.0.0.1:${guard.port}` });
      expect(r.title).toBe('public');
      expect(r.requestError).not.toBeNull();
      expect(privateHits).toBe(0);
    } finally {
      await guard.close();
    }
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('#4812 public-only: the Chromium command line BrowserManager launches', () => {
  let saved: string | undefined;
  let dir = '';
  beforeAll(() => {
    saved = process.env.BROWSE_STATE_FILE;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-public-only-args-'));
    process.env.BROWSE_STATE_FILE = path.join(dir, 'state', 'browse.json');
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.BROWSE_STATE_FILE;
    else process.env.BROWSE_STATE_FILE = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function switchesOf(manager: BrowserManager): Promise<string[]> {
    try {
      await manager.launch();
      const info = manager.getChromiumProcInfo();
      if (!info) throw new Error('BrowserManager recorded no Chromium pid');
      return readPidCmdline(info.pid).split(' ').filter(arg => arg.startsWith('--'));
    } finally {
      await Promise.race([manager.close(), new Promise(resolve => setTimeout(resolve, 5000))]).catch(() => {});
    }
  }

  test('public-only adds the WebRTC switch and keeps the guard as the only proxy with Playwright\'s <-loopback> rule; default mode has no WebRTC switch', async () => {
    const guard = await startAddressGuard({ reason });
    try {
      const guarded = new BrowserManager();
      guarded.setProxyConfig({ server: `socks5://127.0.0.1:${guard.port}` });
      guarded.setPublicOnly();
      const on = await switchesOf(guarded);
      expect(on).toContain(WEBRTC_PROXIED_ONLY_ARG);
      expect(on).toContain(`--proxy-server=socks5://127.0.0.1:${guard.port}`);
      expect(on.filter(arg => arg.startsWith('--proxy-bypass-list='))).toEqual(['--proxy-bypass-list=<-loopback>']);
    } finally {
      await guard.close();
    }
    expect(await switchesOf(new BrowserManager())).not.toContain(WEBRTC_PROXIED_ONLY_ARG);
  }, 90_000);

  test('a bypass list refuses the launch before Chromium starts', async () => {
    const manager = new BrowserManager();
    manager.setProxyConfig({ server: 'socks5://127.0.0.1:9', bypass: 'localhost' });
    manager.setPublicOnly();
    await expect(manager.launch()).rejects.toThrow('its proxy bypass list is set');
    expect(manager.getChromiumProcInfo()).toBeNull();
  }, 30_000);
});

const CLI = path.resolve(import.meta.dir, '../src/cli.ts');
let scratch = '';
let stateFile = '';

async function browse(args: string[], extraEnv: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(BROWSE_|GSTACK_|NO_PROXY$|no_proxy$|HTTPS?_PROXY$|https?_proxy$|ALL_PROXY$|all_proxy$|PLAYWRIGHT_DISABLE_)/.test(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: scratch,
    GSTACK_HOME: path.join(scratch, '.gstack'),
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ...(process.platform === 'darwin' ? ['Library', 'Caches'] : ['.cache']), 'ms-playwright'),
    BROWSE_STATE_FILE: stateFile,
    BROWSE_PARENT_PID: '0',
  }, extraEnv);
  const cli = Bun.spawn([process.execPath, CLI, ...args], { cwd: scratch, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => cli.kill('SIGKILL'), 60_000);
  const [code, stdout, stderr] = await Promise.all([cli.exited, new Response(cli.stdout).text(), new Response(cli.stderr).text()]);
  clearTimeout(timer);
  return { code, out: stdout + stderr };
}

describe.skipIf(process.platform === 'win32')('#4812 public-only: the daemon and CLI', () => {
  beforeAll(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-public-only-'));
    stateFile = path.join(scratch, 'state', 'browse.json');
  });
  afterAll(() => {
    if (fs.existsSync(stateFile)) {
      try { process.kill(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  test('goto a loopback service is refused with the code and fix, and the daemon records the mode', async () => {
    privateHits = 0;
    const r = await browse(['--public-only', 'goto', `http://127.0.0.1:${privatePort}/`], {});
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('public-only: on');
    expect(r.out).toContain('[PUBLIC_ONLY_REFUSED]');
    expect(r.out).toContain("run 'browse disconnect'");
    expect(privateHits).toBe(0);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).publicOnly).toBe(true);
    const download = await browse(['--public-only', 'download', `http://127.0.0.1:${privatePort}/x`, path.join(scratch, 'x.bin')], {});
    expect(download.code).not.toBe(0);
    expect(download.out).toContain('[PUBLIC_ONLY_REFUSED]');
    expect(privateHits).toBe(0);
    const plain = await browse(['url'], {});
    expect(plain.code).toBe(1);
    expect(plain.out).toContain('started in public-only mode, so it was not reused');
    expect((await browse(['--public-only', 'stop'], {})).code).toBe(0);
  }, 120_000);

  test('the CLI refuses an HTTP(S) upstream, --headed and a typo with exit 2, before starting anything', async () => {
    const proxied = await browse(['goto', 'https://example.com'], { BROWSE_PUBLIC_ONLY: '1', HTTPS_PROXY: 'http://proxy.invalid:3128' });
    expect(proxied.code).toBe(2);
    expect(proxied.out).toContain('BROWSE_PUBLIC_ONLY_UPSTREAM=trusted');
    expect((await browse(['--headed', 'goto', 'https://example.com'], { BROWSE_PUBLIC_ONLY: '1' })).code).toBe(2);
    expect((await browse(['goto', 'https://example.com'], { BROWSE_PUBLIC_ONLY: 'yes' })).code).toBe(2);
    expect(fs.existsSync(stateFile)).toBe(false);
  }, 60_000);
});
