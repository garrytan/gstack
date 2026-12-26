/**
 * #5848: a window the page opens itself (target=_blank, window.open) must be a
 * tab in headless mode too. Only launchHeaded() listened for new pages, so the
 * click succeeded while the window stayed out of `tabs` and out of reach.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { BrowserManager } from '../src/browser-manager';
import { handleWriteCommand } from '../src/write-commands';

const LINK_LOCAL = 'http://169.254.170.2/v2/credentials';

let bm: BrowserManager;
let server: ReturnType<typeof Bun.serve>;
let base: string;

beforeAll(async () => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      const html = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { 'Content-Type': 'text/html' } });
      if (pathname === '/popup') return html(`<button id="approve" onclick="opener.postMessage('approved', '*'); window.close()">Approve</button><button id="nested" onclick="window.open('/plain')">More</button>`);
      if (pathname === '/plain') return html('<p>plain</p>');
      return html(`<a id="blank" href="/plain" target="_blank">new window</a>
        <button id="open" onclick="window.open('/popup')">open</button>
        <button id="blocked" onclick="window.open('${LINK_LOCAL}')">blocked</button>
        <p id="got"></p><script>onmessage = (e) => { document.querySelector('#got').textContent = e.data; }</script>`);
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  bm = new BrowserManager();
  await bm.launch();
});

afterAll(async () => {
  try { server.stop(true); } catch {}
  try { await Promise.race([bm?.close(), new Promise((resolve) => setTimeout(resolve, 3000))]); } catch {}
});

const run = (command: string, args: string[]) => handleWriteCommand(command, args, bm.getActiveSession(), bm);
const tabs = () => bm.getTabListWithTitles();

async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const tabAt = (path: string) => until(`a tab at ${path}`, async () => (await tabs()).find((t) => t.url === base + path));

let opener: number;
beforeEach(async () => {
  await bm.closeAllPages();
  opener = await bm.newTab(`${base}/`);
});

describe('windows opened by a page (headless)', () => {
  test('a target=_blank link becomes a tab and the opener stays active', async () => {
    await run('click', ['#blank']);
    const popup = await tabAt('/plain');
    expect(popup.id).not.toBe(opener);
    expect(bm.getActiveTabId()).toBe(opener);
    expect(bm.getTabCount()).toBe(2);
  }, 30_000);

  test('a window.open pop-up can be driven, reaches its opener, and leaves the list when it closes', async () => {
    await run('click', ['#open']);
    bm.switchTab((await tabAt('/popup')).id);
    await run('click', ['#approve']);
    await until('the pop-up to leave the tab list', () => bm.getTabCount() === 1);
    expect(bm.getActiveTabId()).toBe(opener);
    await until('the opener to get the message', async () => (await bm.getPage().textContent('#got')) === 'approved');
  }, 30_000);

  test('a pop-up opened by a pop-up is a tab', async () => {
    await run('click', ['#open']);
    bm.switchTab((await tabAt('/popup')).id);
    await run('click', ['#nested']);
    await tabAt('/plain');
    expect(bm.getTabCount()).toBe(3);
  }, 30_000);

  test('a pop-up belongs to the client that owns its opener', async () => {
    bm.transferTab(opener, 'agent-a');
    await run('click', ['#open']);
    const popup = await tabAt('/popup');
    expect(bm.checkTabAccess(popup.id, 'agent-a', { ownOnly: true })).toBe(true);
    expect(bm.checkTabAccess(popup.id, 'agent-b', { ownOnly: true })).toBe(false);
  }, 30_000);

  test('pop-ups are still tracked after the context is rebuilt', async () => {
    expect(await bm.recreateContext()).toBeNull();
    await run('click', ['#open']);
    await tabAt('/popup');
    expect(bm.getTabCount()).toBe(2);
  }, 60_000);

  // The pop-up's first request is sent before Playwright reports the page, so
  // guardNavigations never sees it. Serve the blocked address from a route so it loads.
  test('a pop-up that loaded a link-local address is closed and never listed', async () => {
    const context = bm.getPage().context();
    await context.route(LINK_LOCAL, (route) => route.fulfill({ contentType: 'text/html', body: 'secret' }));
    try {
      const reported = bm.getPage().waitForEvent('popup');
      await run('click', ['#blocked']);
      const popup = await reported;
      const listed: string[] = [];
      await until('the blocked pop-up to close', async () => {
        listed.push(...(await tabs()).map((t) => t.url));
        return popup.isClosed();
      });
      expect(listed).not.toContain(LINK_LOCAL);
      expect(bm.getTabCount()).toBe(1);
    } finally {
      await context.unroute(LINK_LOCAL);
    }
  }, 30_000);
});
