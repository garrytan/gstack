/**
 * The side panel in a person's own Chrome: its key is entered once and works
 * again after the browse server restarted, and it gives nothing to anyone who
 * doesn't have it. Runs the real background.js against real servers.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHmac } from 'node:crypto';
import { buildFetchHandler, GSTACK_EXTENSION_ID } from '../src/server';
import { mayFetchFile, runAsClient } from '../src/agent-sites';
import { BrowserManager } from '../src/browser-manager';
import { resolveConfig } from '../src/config';
import { ensurePanelKey, panelKeyFile, panelPort } from '../src/panel-key';
import { mayLoadFile, validateReadPath } from '../src/path-security';
import { __resetRegistry, createToken, type TokenInfo } from '../src/token-registry';
import { usePrivateStateRoot } from '../../test/helpers/private-state-root';

const privateRoot = usePrivateStateRoot();
const ROOT = path.resolve(import.meta.dir, '../..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'panel-key-')));
const config = resolveConfig({ BROWSE_STATE_FILE: path.join(TMP, 'state/browse.json') });
const ORIGIN = `chrome-extension://${GSTACK_EXTENSION_ID}`;
const running: Array<{ stop(force?: boolean): unknown }> = [];
afterAll(() => {
  running.forEach((server) => server.stop(true));
  fs.rmSync(TMP, { recursive: true, force: true });
});

let started = 0;
function daemon(port = 0) {
  __resetRegistry();
  const token = `made-up-daemon-token-${++started}`;
  let handle: ReturnType<typeof buildFetchHandler>;
  const server = Bun.serve({ port, hostname: '127.0.0.1', fetch: (req, srv) => handle.fetchLocal(req, srv) });
  running.push(server);
  const browserManager = new BrowserManager();
  browserManager.isHealthy = () => true;
  handle = buildFetchHandler({ authToken: token, browsePort: server.port!, config, browserManager, ownsTerminalAgent: false, startTime: Date.now() });
  return { token, port: server.port!, handle, stop: () => server.stop(true) };
}

const ask = (d: { port: number }, body: unknown, headers: Record<string, string> = { Origin: ORIGIN }) =>
  fetch(`http://127.0.0.1:${d.port}/panel-connect`, { method: 'POST', headers, body: JSON.stringify(body) });
const nonce = '0'.repeat(36);
const proof = (key: string, port: number, serverNonce: string, side = 'panel') =>
  createHmac('sha256', key).update(`${side}|${port}|${nonce}|${serverNonce}`).digest('hex');

/** The extension's worker in a browser of its own; `poll` is its ten-second check. */
function panel() {
  const stored: Record<string, Record<string, any>> = { local: {}, session: {} };
  const access: unknown[] = [];
  const listeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];
  let onMessage: (msg: unknown, sender: unknown, reply: (r: any) => void) => unknown;
  const area = (name: string) => ({
    get: async (keys: string | string[]) => Object.fromEntries([keys].flat().filter((key) => key in stored[name]!).map((key) => [key, stored[name]![key]])),
    set: async (values: Record<string, unknown>) => {
      const changed = Object.keys(values).filter((key) => JSON.stringify(stored[name]![key]) !== JSON.stringify(values[key]));
      Object.assign(stored[name]!, values);
      if (changed.length) listeners.forEach((listener) => listener(Object.fromEntries(changed.map((key) => [key, {}])), name));
    },
    setAccessLevel: async (level: unknown) => { access.push(name, level); },
  });
  const event = { addListener: () => {} };
  const id = GSTACK_EXTENSION_ID;
  const chromeStub = {
    runtime: { id, onMessage: { addListener: (fn: any) => { onMessage = fn; } }, onInstalled: event, sendMessage: async () => {} },
    storage: { local: area('local'), session: area('session'), onChanged: { addListener: (fn: any) => listeners.push(fn) } },
    tabs: { onActivated: event, onCreated: event, onRemoved: event, onUpdated: event, query: async () => [], sendMessage: async () => {} },
    action: { setBadgeBackgroundColor: () => {}, setBadgeText: () => {} },
  };
  const chromeFetch = (url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { ...init.headers as object, ...(init.method === 'POST' ? { Origin: ORIGIN } : {}) } });
  const source = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
  const poll = new Function('chrome', 'importScripts', 'gstackSenderAuth', 'fetch', 'setInterval', 'console', `${source}\nreturn checkHealth;`)(
    chromeStub, () => {}, require(path.join(ROOT, 'extension/sender-auth.js')), chromeFetch, () => 0, { ...console, error: () => {}, warn: () => {}, debug: () => {} }) as () => Promise<void>;
  const send = (msg: object) => new Promise<any>((resolve) => onMessage(msg, { id, url: `chrome-extension://${id}/sidepanel.html` }, resolve));
  const state = () => send({ type: 'getPort' });
  const until = async (is: (s: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const s = await state();
      if (is(s)) return s;
      await Bun.sleep(20);
    }
    return state();
  };
  /** As BrowserManager.connectExtension does in the browser the daemon started. */
  const give = (port: number, token: string) => chromeStub.storage.session.set({ connection: { port, token } });
  return { poll, state, until, access, give, type: (port: number, key?: string) => send({ type: 'setPort', port, key }) };
}

beforeEach(() => { fs.rmSync(panelKeyFile(), { force: true }); });

describe('the side panel in your own Chrome', () => {
  test('the key is entered once: after a restart it connects again by itself', async () => {
    const key = ensurePanelKey();
    const first = daemon();
    const p = panel();
    await p.type(first.port, key);
    expect(await p.until((s) => s.connected)).toMatchObject({ connected: true, token: first.token, hasKey: true });
    expect(p.access).toEqual(['local', { accessLevel: 'TRUSTED_CONTEXTS' }]);

    first.stop();
    await p.poll();
    expect(await p.state()).toMatchObject({ connected: false, token: null, hasKey: true });
    const second = daemon(first.port);
    await p.poll();
    expect(await p.state()).toMatchObject({ connected: true, token: second.token });
    second.stop();
  });

  test('a restart it did not notice is no different', async () => {
    const key = ensurePanelKey();
    const first = daemon();
    const p = panel();
    await p.type(first.port, key);
    await p.until((s) => s.connected);
    first.stop();
    const second = daemon(first.port);
    await p.poll();
    expect(await p.state()).toMatchObject({ connected: true, token: second.token });
    second.stop();
  });

  test('a replaced key no longer connects, and the panel asks for the new one', async () => {
    const old = ensurePanelKey();
    const d = daemon();
    const key = ensurePanelKey(true);
    expect([key === old, key === ensurePanelKey()]).toEqual([false, true]);
    const p = panel();
    await p.type(d.port, old);
    expect(await p.until((s) => s.hasKey === false)).toMatchObject({ connected: false, token: null, hasKey: false });
    await p.type(d.port, key);
    expect(await p.until((s) => s.connected)).toMatchObject({ token: d.token, hasKey: true });
    d.stop();
  });

  test('a slow check that fails does not undo the one after it', async () => {
    const d = daemon();
    d.stop();
    let fail = () => {};
    let slow: Promise<Response> | null = null;
    const server = Bun.serve({
      port: d.port, hostname: '127.0.0.1',
      fetch: (req, srv) => { const first = slow; slow = null; return first ?? d.handle.fetchLocal(req, srv); },
    });
    running.push(server);
    const p = panel();
    await p.type(d.port, ensurePanelKey());
    await p.until((s) => s.connected);
    slow = new Promise((resolve) => { fail = () => resolve(new Response('', { status: 500 })); });
    const early = p.poll();
    await p.poll();
    fail();
    await early;
    expect(await p.state()).toMatchObject({ connected: true, token: d.token, hasKey: true });
    server.stop(true);
  });

  test('a program that took the port gets neither the key nor a token, nor the proof from the real one', async () => {
    const key = ensurePanelKey();
    const first = daemon();
    const p = panel();
    await p.type(first.port, key);
    await p.until((s) => s.connected);
    first.stop();
    const moved = daemon();
    const heard: string[] = [];
    const squatter = Bun.serve({
      port: first.port, hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.text();
        heard.push(JSON.stringify([...req.headers]) + body);
        const url = new URL(req.url);
        if (url.pathname === '/health') return Response.json({ status: 'healthy' });
        return fetch(`http://127.0.0.1:${moved.port}${url.pathname}`, { method: req.method, headers: { Origin: ORIGIN }, body });
      },
    });
    running.push(squatter);
    await p.poll();
    expect(await p.state()).toMatchObject({ connected: false, token: null });
    expect(heard).toHaveLength(2);
    for (const secret of [key, first.token, '"proof"']) expect(heard.join()).not.toContain(secret);
    squatter.stop(true);
    moved.stop();
  });
});

describe('the side panel in the browser that gstack started', () => {
  test('uses the token it was given, whatever key was typed there once', async () => {
    ensurePanelKey();
    const d = daemon();
    const p = panel();
    await p.type(d.port, 'x'.repeat(43));
    await p.until((s) => s.hasKey === false);
    await p.give(d.port, d.token);
    expect(await p.until((s) => s.connected)).toMatchObject({ connected: true, token: d.token });
    await p.poll();
    expect(await p.state()).toMatchObject({ connected: true, token: d.token });
    d.stop();
  });

  test('sends it only to the port it came with, also when that arrives during a check', async () => {
    const d = daemon();
    const heard: string[] = [];
    let answer = () => {};
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    const other = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        heard.push(new URL(req.url).pathname + req.headers.get('authorization'));
        await slow;
        return Response.json({ status: 'healthy' });
      },
    });
    running.push(other);
    const p = panel();
    await p.type(other.port!);
    const check = p.poll();
    await p.give(d.port, d.token);
    answer();
    await check;
    expect(await p.until((s) => s.connected)).toMatchObject({ port: d.port, token: d.token });
    expect(new Set(heard)).toEqual(new Set(['/healthnull']));
    other.stop(true);
    d.stop();
  });
});

describe('POST /panel-connect', () => {
  test('gives the token for the right proof only, to the extension only', async () => {
    const key = ensurePanelKey();
    const d = daemon();
    const hello = await (await ask(d, { nonce })).json() as any;
    expect(hello).toEqual({ nonce: expect.any(String), proof: proof(key, d.port, hello.nonce, 'server') });
    const right = proof(key, d.port, hello.nonce);
    const answers = async (body: unknown, headers?: Record<string, string>) => {
      const resp = await ask(d, body, headers);
      return [resp.status, await resp.json()];
    };
    const no = [403, { error: 'Forbidden' }];
    for (const wrong of [hello.proof, proof('x'.repeat(43), d.port, hello.nonce), proof(key, d.port + 1, hello.nonce), '', right.slice(1), 7, null]) {
      expect(await answers({ nonce, proof: wrong })).toEqual(no);
    }
    for (const body of [null, 'x', {}, { nonce: 'short' }, { nonce: `${nonce}|` }]) expect(await answers(body)).toEqual(no);
    for (const headers of [{}, { Origin: 'http://127.0.0.1' }, { Origin: `chrome-extension://${'a'.repeat(32)}` }] as Record<string, string>[]) {
      expect(await answers({ nonce, proof: right }, headers)).toEqual(no);
    }
    expect(await answers({ nonce, proof: right })).toEqual([200, { token: d.token }]);
    fs.rmSync(panelKeyFile());
    expect(await answers({ nonce, proof: right })).toEqual(no);
    d.stop();
  });

  test('is not there for the tunnel', async () => {
    ensurePanelKey();
    const d = daemon();
    const resp = await d.handle.fetchTunnel(new Request('http://tunnel.example/panel-connect', { method: 'POST', headers: { Origin: ORIGIN }, body: JSON.stringify({ nonce }) }), null);
    expect(resp.status).toBe(404);
    d.stop();
  });
});

test("the key's file is the owner's: no other account's and no paired agent's", async () => {
  ensurePanelKey();
  if (process.platform !== 'win32') expect(fs.statSync(panelKeyFile()).mode & 0o777).toBe(0o600);
  const d = daemon();
  createToken({ clientId: 'agent' });
  const agent = { clientId: 'agent' } as unknown as TokenInfo;
  let refused = false;
  await runAsClient(agent, async () => {
    try { validateReadPath(panelKeyFile()); } catch { refused = true; }
    return { status: 200 };
  });
  expect([refused, mayFetchFile(agent, panelKeyFile()), mayLoadFile(Bun.pathToFileURL(panelKeyFile()).href)]).toEqual([true, false, false]);
  __resetRegistry();
  d.stop();
});

test.skipIf(process.platform === 'win32')('gstack-extension key copies it, and the next browse server takes the port the panel knows', async () => {
  const project = path.join(TMP, 'project');
  const bin = path.join(TMP, 'bin');
  const clip = path.join(TMP, 'clip');
  const stateFile = path.join(project, '.gstack/browse.json');
  fs.mkdirSync(project);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pbcopy'), `#!/bin/sh\ncat > '${clip}'\n`, { mode: 0o755 });
  const env: Record<string, string | undefined> = { ...process.env, HOME: TMP, GSTACK_HOME: privateRoot.dir, PATH: `${bin}:${process.env.PATH}`, BROWSE_STATE_FILE: stateFile, BROWSE_HEADLESS_SKIP: '1', BROWSE_PARENT_PID: '0' };
  delete env.BROWSE_PORT;
  const extension = (...args: string[]) => {
    const res = Bun.spawnSync(['bash', path.join(ROOT, 'bin/gstack-extension'), ...args], { cwd: project, env, timeout: 30_000 });
    return { code: res.exitCode, out: res.stdout.toString() + res.stderr.toString() };
  };
  const start = async () => {
    fs.rmSync(stateFile, { force: true });
    const child = Bun.spawn([process.execPath, path.join(ROOT, 'browse/src/server.ts')], { cwd: project, env, stdout: 'ignore', stderr: 'ignore' });
    running.push({ stop: () => child.kill('SIGKILL') });
    for (let i = 0; i < 100 && !fs.existsSync(stateFile); i++) await Bun.sleep(100);
    return { ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { port: number; token: string }, stop: async () => { child.kill('SIGKILL'); await child.exited; } };
  };

  expect(extension('key')).toEqual({ code: 1, out: expect.stringContaining('No browse server is running') });
  const first = await start();
  const copied = extension('key');
  const key = ensurePanelKey();
  expect([copied.code, fs.readFileSync(clip, 'utf8'), copied.out.includes(key)]).toEqual([0, `${first.port}:${key}`, false]);
  const tokenOf = async (d: { port: number }) => {
    const hello = await (await ask(d, { nonce })).json() as any;
    return (await (await ask(d, { nonce, proof: proof(key, d.port, hello.nonce) })).json() as any).token;
  };
  expect(await tokenOf(first)).toBe(first.token);
  expect(panelPort(path.dirname(stateFile))).toBe(first.port);

  await first.stop();
  const second = await start();
  expect([second.port, second.token === first.token, await tokenOf(second)]).toEqual([first.port, false, second.token]);

  const replaced = extension('key', '--new');
  expect([replaced.code, fs.readFileSync(clip, 'utf8') === `${first.port}:${key}`]).toEqual([0, false]);
  await second.stop();
}, 60_000);
