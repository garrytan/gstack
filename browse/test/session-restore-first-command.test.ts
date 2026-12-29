/**
 * After a restart with BROWSE_PERSIST_STATE=1 the daemon answers before the
 * saved tabs are back. A command that came in then said every tab was closed
 * and ran on a new blank tab, or on whichever tab was back first, and stopping
 * the daemon in that time saved the half-restored tabs over the good ones.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { settledWithin } from '../src/session-persist';

const CLI = path.resolve(import.meta.dir, '../src/cli.ts');
let root = '';
let slowMs = 1_500;
let slowAsked = 0;
let web: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browse-restore-')));
  web = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: 60,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/slow') { slowAsked++; await Bun.sleep(slowMs); }
      return new Response(`<title>${pathname}</title><p>page ${pathname}</p>`, { headers: { 'content-type': 'text/html' } });
    },
  });
});

afterAll(() => {
  web.stop(true);
  fs.rmSync(root, { recursive: true, force: true });
});

function project(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const saved = path.join(dir, 'session-state.json');
  const urls = ['/first', '/slow'].map((p) => `http://127.0.0.1:${web.port}${p}`);
  fs.writeFileSync(saved, JSON.stringify({
    version: 1, savedAt: new Date().toISOString(), cookies: [],
    pages: urls.map((url, i) => ({ url, isActive: i === 1, storage: null })),
  }));
  const env = {
    ...process.env, GSTACK_HOME: path.join(dir, 'home'),
    BROWSE_STATE_FILE: path.join(dir, 'browse.json'), BROWSE_PARENT_PID: '0', BROWSE_SESSION: 'off',
    BROWSE_PERSIST_STATE: '1', BROWSE_PERSIST_INTERVAL_MS: '100', BROWSE_TAB: '',
  };
  const browse = (...args: string[]) => new Promise<string>((resolve) => {
    const child = spawn('bun', ['run', CLI, ...args], { env, timeout: 60_000 });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  });
  return { urls, browse, savedUrls: () => JSON.parse(fs.readFileSync(saved, 'utf8')).pages.map((p: { url: string }) => p.url) };
}

test('the first command after a restart runs on the saved tab', async () => {
  slowMs = 1_500;
  const { browse, savedUrls, urls } = project('first');
  try {
    const out = await browse('text');
    expect(out).toContain('page /slow');
    expect(out).not.toContain('every tab was closed');
    expect((await browse('tabs')).match(/\[\d+\]/g)).toHaveLength(2);
    expect(savedUrls()).toEqual(urls);
  } finally {
    await browse('stop');
  }
}, 90_000);

test('stopping while the tabs are loading keeps all of them for the next start', async () => {
  slowMs = 12_000;
  slowAsked = 0;
  const { browse, savedUrls, urls } = project('stop');
  try {
    const waiting = browse('text');
    while (slowAsked === 0) await Bun.sleep(50);
    await Bun.sleep(500);
    expect(savedUrls()).toEqual(urls);
    expect(await browse('status')).toContain('Status: healthy');
    await browse('stop');
    await waiting;
    expect(savedUrls()).toEqual(urls);
  } finally {
    await browse('stop');
  }
}, 90_000);

test('stopping while one tab is stuck keeps the other tabs', async () => {
  slowMs = 0;
  const { browse, savedUrls, urls } = project('stuck');
  try {
    await browse('text');
    while (savedUrls().length !== 2) await Bun.sleep(50);
    await browse('tab', '2');
    await browse('js', 'setTimeout(() => { for (;;); }, 200); 1');
    await Bun.sleep(1_000);
    await browse('stop');
    await Bun.sleep(500);
    expect(savedUrls()).toEqual(urls);
  } finally {
    await browse('stop');
  }
}, 90_000);

test('a wait for the saved tabs ends, whatever the pages do', async () => {
  expect(await settledWithin(new Promise(() => {}), 20)).toBe(false);
  expect(await settledWithin(Promise.reject(new Error('restore failed')), 1_000)).toBe(true);
});
