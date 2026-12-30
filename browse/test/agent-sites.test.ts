import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { hasSite, isLimited, mayUse, sitesOn } from '../src/agent-sites';
import { TEMP_DIR } from '../src/platform';
import type { TokenInfo } from '../src/token-registry';

const client = (domains?: string[]) => ({ clientId: 'helper', domains, tabPolicy: 'own-only' }) as TokenInfo;

describe('which sites a client may use', () => {
  test('its own, with the subdomains it was given', () => {
    const limited = client(['shop.example', '*.docs.example']);
    for (const url of ['https://shop.example/a', 'http://SHOP.example:8080/', 'https://docs.example/', 'https://api.docs.example/x', 'blob:https://shop.example/1', 'about:blank', '']) {
      expect([url, mayUse(limited, url)]).toEqual([url, true]);
    }
    for (const url of ['https://other.example/', 'https://www.shop.example/', 'https://shop.example.other.example/', 'blob:https://other.example/1', 'file:///tmp/a.html', 'data:text/html,a', 'about:blankish', 'not a url']) {
      expect([url, mayUse(limited, url)]).toEqual([url, false]);
    }
  });

  test('without a list, or as the owner: every page', () => {
    for (const info of [null, client(), client([]), { ...client(['shop.example']), clientId: 'root' }]) {
      expect(isLimited(info)).toBe(false);
      expect(mayUse(info, 'https://other.example/')).toBe(true);
      expect(mayUse(info, 'file:///tmp/a.html')).toBe(true);
    }
  });

  test('a page counts for every site it shows', () => {
    const page = (...urls: string[]) => ({ url: () => urls[0]!, frames: () => urls.map((url) => ({ url: () => url })) });
    expect(sitesOn(page('https://a.example/x?y', 'https://a.example/z', 'https://b.example/', 'about:blank'))).toEqual(['https://a.example', 'https://b.example']);
    expect(sitesOn(page('about:blank'))).toEqual(['about:blank']);
    expect(hasSite('about:srcdoc')).toBe(false);
  });
});

describe('working on allowed sites', () => {
  const OWNER = 'owner-made-up-0123456789abcdef01';
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sites-')));
  const page = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });
  const site = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: (req) => {
      const { pathname, port } = new URL(req.url);
      if (pathname === '/moved') return Response.redirect(`http://sub.localhost:${port}/second`, 302);
      if (pathname === '/second') return page('<p>second page</p>');
      if (pathname === '/price') return page('<h1>shop title</h1><p id=price>42 EUR</p><div style="opacity:0"><p id=planted>made-up order</p></div><iframe src=/framed></iframe>');
      if (pathname === '/framed') return page('<p id=note>framed note</p><div style="opacity:0"><p id=planted>made-up order</p></div>');
      return page('<p>first page</p><a id=next href=/moved>next</a><a id=window target=_blank href=/second>window</a>');
    },
  });
  const home = `http://127.0.0.1:${site.port}`;
  let daemon: ReturnType<typeof Bun.spawn>;
  let base = '';
  let token = '';

  const run = async (as: string, command: string, args: string[] = [], tabId?: number) => {
    const res = await fetch(`${base}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
      body: JSON.stringify({ command, args, tabId }),
    });
    return { status: res.status, text: await res.text() };
  };
  const openTab = async () => JSON.parse((await run(token, 'newtab', [home])).text).tabId as number;

  beforeAll(async () => {
    const stateFile = path.join(dir, '.gstack', 'browse.json');
    daemon = Bun.spawn([process.execPath, path.resolve(import.meta.dir, '../src/server.ts')], {
      cwd: dir,
      env: { ...process.env, AUTH_TOKEN: OWNER, BROWSE_PORT: '0', BROWSE_STATE_FILE: stateFile, BROWSE_PARENT_PID: '0', GSTACK_CHROMIUM_NO_SANDBOX: '1' },
      stdout: 'ignore', stderr: 'ignore',
    });
    for (let i = 0; i < 600 && !base; i++) {
      try { base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(stateFile, 'utf8')).port}`; } catch { await Bun.sleep(50); }
    }
    const minted = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER}`, 'content-type': 'application/json' },
      body: JSON.stringify({ clientId: 'helper', scopes: ['read', 'write', 'admin', 'meta'], domains: ['127.0.0.1', '*.localhost'], tabPolicy: 'own-only', rateLimit: 0 }),
    });
    token = (await minted.json() as { token: string }).token;
  }, 45_000);

  afterAll(async () => {
    daemon.kill('SIGINT');
    await Promise.race([daemon.exited, Bun.sleep(8_000)]);
    daemon.kill('SIGKILL');
    await daemon.exited;
    site.stop(true);
    for (let tries = 0; ; tries++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch (error) { if (tries === 40) throw error; await Bun.sleep(250); }
    }
  }, 30_000);

  test('redirects, subdomains, links and history', async () => {
    const tab = await openTab();
    expect((await run(token, 'click', ['#next'], tab)).status).toBe(200);
    expect((await run(token, 'text', [], tab)).text).toContain('second page');
    expect((await run(token, 'url', [], tab)).text).toContain('sub.localhost');
    expect((await run(token, 'back', [], tab)).status).toBe(200);
    expect((await run(token, 'text', [], tab)).text).toContain('first page');
    for (const [command, ...args] of [['goto', `${home}/moved`], ['reload'], ['snapshot'], ['screenshot', '--base64'], ['diff', home, `${home}/second`], ['network'], ['console']]) {
      expect([command, (await run(token, command!, args, tab)).status]).toEqual([command, 200]);
    }
    expect((await run(token, 'network', [], tab)).text).toContain('/moved');
  }, 30_000);

  test('text with a selector reads that element, and nothing hidden, also inside a frame', async () => {
    const tab = await openTab();
    // What was hidden is named in a warning above the page's own text.
    const read = async (...args: string[]) => {
      const { status, text } = await run(token, 'text', args, tab);
      return { status, text: text.split('BEGIN UNTRUSTED WEB CONTENT').at(-1)! };
    };
    await run(token, 'goto', [`${home}/price`], tab);
    const price = await read('#price');
    expect(price.text).toContain('42 EUR');
    expect(price.text).not.toContain('shop title');
    const missing = await read('#nope');
    expect(missing.status).not.toBe(200);
    expect(missing.text).toContain('Selector not found: #nope');
    expect(missing.text).not.toContain('shop title');
    expect(await read('#planted')).toMatchObject({ status: 200, text: expect.not.stringContaining('made-up order') });

    expect((await run(token, 'frame', ['iframe'], tab)).status).toBe(200);
    expect((await read('#note')).text).toContain('framed note');
    expect((await read()).text).toContain('framed note');
    for (const args of [[], ['#planted']]) {
      expect(await read(...args)).toMatchObject({ status: 200, text: expect.not.stringContaining('made-up order') });
    }
  }, 30_000);

  test('a new window belongs to the client that opened it', async () => {
    const tab = await openTab();
    expect((await run(token, 'click', ['#window'], tab)).status).toBe(200);
    let opened: RegExpMatchArray | undefined;
    for (let i = 0; i < 50 && !opened; i++) {
      opened = [...(await run(token, 'tabs')).text.matchAll(/\[(\d+)\][^\n]*\/second/g)].find((match) => Number(match[1]) > tab);
      if (!opened) await Bun.sleep(50);
    }
    expect((await run(token, 'text', [], Number(opened![1]))).text).toContain('second page');
  }, 30_000);

  test('the client can fetch the files it made', async () => {
    const tab = await openTab();
    const file = path.join(fs.realpathSync(TEMP_DIR), `agent-sites-${process.pid}.png`);
    try {
      expect((await run(token, 'screenshot', [file], tab)).status).toBe(200);
      const res = await fetch(`${base}/file?path=${encodeURIComponent(file)}`, { headers: { authorization: `Bearer ${token}` } });
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(fs.statSync(file).size);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }, 30_000);

  test("the owner's tabs come back when a client changes the user agent", async () => {
    const tab = await openTab();
    await run(OWNER, 'newtab', [`${home}/second`]);
    const count = (text: string) => text.trim().split('\n').length;
    const before = count((await run(OWNER, 'tabs')).text);
    expect((await run(token, 'useragent', ['Made/1.0'], tab)).status).toBe(200);
    const after = (await run(OWNER, 'tabs')).text;
    expect(count(after)).toBe(before);
    expect(after).toContain(`${home}/second`);
  }, 30_000);
});
