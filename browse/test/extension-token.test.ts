/**
 * Live behavioral tests for who gets the daemon's key:
 *
 *   - GET /health NEVER carries a token — not in headed mode, not for a
 *     chrome-extension:// Origin (the two pre-v1.62 carve-outs). IRON-RULE
 *     regression tests. No other route answers with it either.
 *   - The side panel's extension is told through the browser the daemon
 *     started, and only the one with the pinned or configured id.
 *   - The daemon's own files are closed to paired agents.
 *
 * Uses the buildFetchHandler factory (same pattern as server-factory.test.ts)
 * so no listener/browser is needed. Real-HTTP coverage (Host header set by
 * the network stack) lives in pair-agent-e2e.test.ts.
 */

import { describe, test, expect, beforeEach, afterAll } from 'bun:test';
import * as crypto from 'crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  buildFetchHandler,
  GSTACK_EXTENSION_ID,
  type ServerConfig,
} from '../src/server';
import { __resetRegistry, createToken, type TokenInfo } from '../src/token-registry';
import { mayFetchFile, runAsClient } from '../src/agent-sites';
import { mayLoadFile, validateReadPath } from '../src/path-security';
import { ROUTES } from '../src/routes';
import { BrowserManager } from '../src/browser-manager';
import { resolveConfig } from '../src/config';
import { usePrivateStateRoot } from '../../test/helpers/private-state-root';

const privateRoot = usePrivateStateRoot();

const PINNED_ORIGIN = `chrome-extension://${GSTACK_EXTENSION_ID}`;
const fixtureDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-extension-token-')));
const fixtureConfig = resolveConfig({ BROWSE_STATE_FILE: path.join(fixtureDir, 'state/browse.json') });

afterAll(() => {
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const token = 'ext-token-test-' + crypto.randomBytes(16).toString('hex');
  return {
    authToken: token,
    browsePort: 34567,
    idleTimeoutMs: 1_800_000,
    config: fixtureConfig,
    browserManager: new BrowserManager(),
    ownsTerminalAgent: false,
    startTime: Date.now(),
    ...overrides,
  };
}

function headedBrowserManager(): BrowserManager {
  const bm = new BrowserManager();
  // connectionMode is private; force the headed value the old /health
  // carve-out keyed on.
  (bm as any).connectionMode = 'headed';
  return bm;
}

describe('GET /health never carries a token (IRON RULE)', () => {
  beforeEach(() => __resetRegistry());

  test('headed mode: no token field in the body', async () => {
    const handle = buildFetchHandler(makeConfig({ browserManager: headedBrowserManager() }));
    const resp = await handle.fetchLocal(new Request('http://127.0.0.1:34567/health'), null);
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    expect(body.token).toBeUndefined();
    expect(body.mode).toBe('headed');
  });

  test('chrome-extension Origin (even the pinned one): no token field', async () => {
    const handle = buildFetchHandler(makeConfig());
    const resp = await handle.fetchLocal(new Request('http://127.0.0.1:34567/health', {
      headers: { Origin: PINNED_ORIGIN },
    }), null);
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    expect(body.token).toBeUndefined();
  });

  test('headed mode AND pinned chrome-extension Origin together: still no token', async () => {
    const handle = buildFetchHandler(makeConfig({ browserManager: headedBrowserManager() }));
    const resp = await handle.fetchLocal(new Request('http://127.0.0.1:34567/health', {
      headers: { Origin: PINNED_ORIGIN },
    }), null);
    const body = await resp.json() as any;
    expect(body.token).toBeUndefined();
  });
});

describe('GET /health is liveness-only', () => {
  beforeEach(() => __resetRegistry());

  // Folds the former server-auth / security-audit-r2 / sidebar-tabs /
  // server-security-surface source greps into one check on the real body.
  // #2557: no `security` field (its only data source had no writer).
  const FORBIDDEN = ['token', 'security', 'currentUrl', 'currentMessage', 'agentStatus', 'messageQueue', 'agentStartTime', 'chatEnabled'];

  for (const [label, browserManager, headers] of [
    ['default mode', () => new BrowserManager(), {}],
    ['headed mode + pinned extension Origin', headedBrowserManager, { Origin: PINNED_ORIGIN }],
  ] as const) {
    test(`${label}: no token, security, browsing-state or chat fields; terminal port survives`, async () => {
      const handle = buildFetchHandler(makeConfig({ browserManager: browserManager() }));
      const resp = await handle.fetchLocal(new Request('http://127.0.0.1:34567/health', { headers }), null);
      expect(resp.status).toBe(200);
      const body = await resp.json() as Record<string, unknown>;
      expect(FORBIDDEN.filter((key) => key in body)).toEqual([]);
      expect('terminalPort' in body).toBe(true);
    });
  }
});

describe("the daemon's key", () => {
  beforeEach(() => __resetRegistry());

  test('no route answers with it, whoever asks', async () => {
    const cfg = makeConfig();
    const handle = buildFetchHandler(cfg);
    for (const { method, path: route } of ROUTES) {
      for (const Origin of [undefined, PINNED_ORIGIN, 'http://127.0.0.1:34567']) {
        const resp = await handle.fetchLocal(new Request(`http://127.0.0.1:34567${route}`, {
          method: method === '*' ? 'GET' : method,
          headers: { Host: '127.0.0.1:34567', ...(Origin ? { Origin } : {}) },
        }), null);
        expect([route, (resp.headers.get('content-type') ?? '').includes('event-stream') ? '' : await resp.text()])
          .toEqual([route, expect.not.stringContaining(cfg.authToken)]);
      }
    }
  });
});

describe('connecting the side panel', () => {
  beforeEach(() => __resetRegistry());

  const worker = (id: string) => {
    const told: unknown[] = [];
    return { told, url: () => `chrome-extension://${id}/background.js`, evaluate: async (_fn: unknown, connection: unknown) => { told.push(connection); } };
  };

  function browserWith(...workers: ReturnType<typeof worker>[]) {
    const bm = new BrowserManager();
    const context = Object.assign(new EventEmitter(), { serviceWorkers: () => workers });
    (bm as any).context = context;
    return { bm, context };
  }

  test('the daemon tells its extension the port and the key, each new worker too, and no other extension', () => {
    const [own, other, later] = [worker(GSTACK_EXTENSION_ID), worker('a'.repeat(32)), worker(GSTACK_EXTENSION_ID)];
    const { bm, context } = browserWith(own, other);
    const cfg = makeConfig({ browserManager: bm });
    buildFetchHandler(cfg);
    context.emit('serviceworker', later);
    const connection = { port: 34567, token: cfg.authToken };
    expect([own.told, later.told, other.told]).toEqual([[connection], [connection], []]);
  });

  test('a browser opened later is connected as well, each one once', () => {
    const { bm } = browserWith();
    const cfg = makeConfig({ browserManager: bm });
    buildFetchHandler(cfg);
    const own = worker(GSTACK_EXTENSION_ID);
    (bm as any).context = Object.assign(new EventEmitter(), { serviceWorkers: () => [own] });
    bm.connectExtension();
    bm.connectExtension();
    expect(own.told).toEqual([{ port: 34567, token: cfg.authToken }]);
  });

  test('gstack-config browse_extension_id moves it to the configured extension; the env var does not', () => {
    const fork = 'b'.repeat(32);
    const saved = process.env.BROWSE_EXTENSION_ID;
    process.env.BROWSE_EXTENSION_ID = fork;
    try {
      const [before, after, pinned] = [worker(fork), worker(fork), worker(GSTACK_EXTENSION_ID)];
      buildFetchHandler(makeConfig({ browserManager: browserWith(before).bm }));
      expect(before.told).toEqual([]);
      fs.writeFileSync(path.join(privateRoot.dir, 'config.yaml'), `browse_extension_id: ${fork}\n`);
      __resetRegistry();
      buildFetchHandler(makeConfig({ browserManager: browserWith(after, pinned).bm }));
      expect([after.told.length, pinned.told.length]).toEqual([1, 0]);
    } finally {
      if (saved === undefined) delete process.env.BROWSE_EXTENSION_ID;
      else process.env.BROWSE_EXTENSION_ID = saved;
    }
  });
});

describe("the daemon's own files", () => {
  beforeEach(() => __resetRegistry());
  const agent = (domains?: string[]) => ({ clientId: 'agent', domains }) as unknown as TokenInfo;
  const reads = async (info: TokenInfo | null, file: string) => {
    let allowed = true;
    await runAsClient(info, async () => {
      try { validateReadPath(file); } catch { allowed = false; }
      return { status: 200 };
    });
    return [allowed, mayFetchFile(info, file)];
  };

  test('are the owner\'s alone; an agent still reads other files of the project', async () => {
    buildFetchHandler(makeConfig());
    const state = path.join(fixtureDir, 'state');
    const files = Object.fromEntries(['browse.json', 'browse-states/me.json', 'qa-reports/report.html', '../page.html'].map((name) => {
      const file = path.join(state, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
      return [name, file];
    }));
    for (const name of ['browse.json', 'browse-states/me.json']) {
      expect([name, await reads(null, files[name]), await reads(agent(), files[name]), await reads(agent(['example.com']), files[name])])
        .toEqual([name, [true, true], [false, false], [false, false]]);
    }
    for (const name of ['qa-reports/report.html', '../page.html']) expect([name, await reads(agent(), files[name])]).toEqual([name, [true, true]]);
  });

  test('while an agent is paired, the browser opens only local files that goto would open', () => {
    const cfg = makeConfig();
    buildFetchHandler(cfg);
    const page = path.join(fixtureDir, 'page.html');
    fs.writeFileSync(page, '<p>hi</p>');
    const answers = () => [page, path.join(fixtureDir, 'state/browse.json'), path.resolve(os.homedir(), '..')].map((file) => mayLoadFile(pathToFileURL(file).href));
    expect(answers()).toEqual([true, true, true]);
    createToken({ clientId: 'agent' });
    expect(answers()).toEqual([true, false, false]);
  });
});
