/**
 * Redirects of the files browse fetches itself: the file arrives, cookies set
 * on the way are kept, and the headers set with `browse header` go where
 * Playwright would send them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BrowserManager } from '../src/browser-manager';
import { handleWriteCommand } from '../src/write-commands';

let bm: BrowserManager;
let site: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let base: string;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browse-redirects-'));
const seen: Array<{ path: string; headers: Record<string, string> }> = [];

function serve(route: (pathname: string) => Response) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      seen.push({ path: pathname, headers: Object.fromEntries(req.headers) });
      return route(pathname);
    },
  });
}

const redirect = (location: string, headers: Record<string, string> = {}, status = 302) =>
  new Response(null, { status, headers: { location, ...headers } });

beforeAll(async () => {
  other = serve((pathname) => pathname === '/set' ? redirect('/file', { 'set-cookie': 'other=2; Path=/' })
    : pathname === '/clear' ? redirect('/file', { 'set-cookie': 'other=; Max-Age=0; Path=/' }) : new Response('FILE'));
  site = serve((pathname) => {
    const left = /^\/hops\/(\d+)$/.exec(pathname)?.[1];
    if (left) return left === '0' ? new Response('FILE') : redirect(`/hops/${Number(left) - 1}`);
    if (pathname === '/moved') return redirect('/file', { 'set-cookie': 'site=1; Path=/' }, 301);
    if (pathname === '/away') return redirect(`http://localhost:${other.port}/set`);
    if (pathname === '/away-clear') return redirect(`http://localhost:${other.port}/clear`);
    if (pathname === '/to-attachment') return redirect('/attachment');
    if (pathname === '/attachment') return new Response('FILE', { headers: { 'content-disposition': 'attachment; filename="a.txt"' } });
    if (pathname === '/page') return new Response('<img src="/moved">', { headers: { 'content-type': 'text/html' } });
    return new Response('FILE', { headers: { 'content-type': 'image/png' } });
  });
  base = `http://127.0.0.1:${site.port}`;
  bm = new BrowserManager();
  await bm.launch();
});

beforeEach(() => { seen.length = 0; });

afterAll(async () => {
  site.stop(true);
  other.stop(true);
  await Promise.race([bm.close(), new Promise((resolve) => setTimeout(resolve, 3000))]);
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(command: string, ...args: string[]): Promise<string> {
  const session = bm.getActiveSession();
  return bm.failIfNavigationBlocked(session.getPage(), handleWriteCommand(command, args, session, bm));
}

async function download(url: string): Promise<string> {
  const result = await run('download', url, '--base64');
  return Buffer.from(result.split(',')[1], 'base64').toString();
}

const cookieNames = async () => (await bm.getPage().context().cookies()).map((cookie) => cookie.name);

describe('files behind redirects', () => {
  test('download follows them, keeps the cookies and still reaches localhost', async () => {
    expect(await download(`${base}/moved`)).toBe('FILE');
    expect(seen[1].headers.cookie).toContain('site=1');
    expect(await cookieNames()).toContain('site');
    expect(await download(`http://localhost:${other.port}/file`)).toBe('FILE');
  }, 30_000);

  test('download follows twenty and refuses one more', async () => {
    expect(await download(`${base}/hops/20`)).toBe('FILE');
    const error = await download(`${base}/hops/21`).then(() => '', (err) => String(err));
    expect(error).toContain('Max redirect count exceeded');
  }, 30_000);

  test('scrape saves an image behind a redirect', async () => {
    await run('goto', `${base}/page`);
    expect(await run('scrape', 'images', '--dir', dir)).toContain('1 succeeded, 0 failed');
    expect(fs.readFileSync(path.join(dir, 'image-001.png'), 'utf8')).toBe('FILE');
  }, 30_000);

  test('download --navigate saves a file behind a redirect', async () => {
    const file = path.join(dir, 'navigated.txt');
    expect(await run('download', `${base}/to-attachment`, file, '--navigate')).toContain('Downloaded:');
    expect(fs.readFileSync(file, 'utf8')).toBe('FILE');
  }, 30_000);

  test('Authorization stays with its own site, other extra headers go along, a Cookie header is sent once', async () => {
    await bm.setExtraHeader('Authorization', 'Bearer made-up');
    await bm.setExtraHeader('X-Extra', 'yes');
    expect(await download(`${base}/moved`)).toBe('FILE');
    expect(seen.map(({ headers }) => headers.authorization)).toEqual(['Bearer made-up', 'Bearer made-up']);

    seen.length = 0;
    expect(await download(`${base}/away`)).toBe('FILE');
    expect(seen.map(({ path: at, headers }) => [at, headers.authorization ?? 'none', headers['x-extra']])).toEqual([
      ['/away', 'Bearer made-up', 'yes'], ['/set', 'none', 'yes'], ['/file', 'none', 'yes'],
    ]);
    expect(new Set(seen.map(({ headers }) => headers['user-agent'])).size).toBe(1);
    expect(seen[2].headers.cookie).toContain('other=2');
    expect(await cookieNames()).toContain('other');

    expect(await download(`${base}/away-clear`)).toBe('FILE');
    expect(await cookieNames()).not.toContain('other');

    await bm.setExtraHeader('Cookie', 'manual=1');
    seen.length = 0;
    expect(await download(`${base}/moved`)).toBe('FILE');
    expect(seen.map(({ headers }) => headers.cookie?.includes('manual=1'))).toEqual([true, false]);

    await bm.setExtraHeader('Host', 'made-up.example');
    seen.length = 0;
    expect(await download(`${base}/moved`)).toBe('FILE');
    expect(seen.map(({ headers }) => headers.host)).toEqual(['made-up.example', new URL(base).host]);
  }, 30_000);
});
