/**
 * #5848: a window the page opens itself (target=_blank, window.open) must be a
 * tab in headless mode too. Only launchHeaded() listened for new pages, so the
 * click succeeded while the window stayed out of `tabs` and out of reach.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { BrowserManager } from '../src/browser-manager';
import { handleMetaCommand } from '../src/meta-commands';
import { handleWriteCommand } from '../src/write-commands';

const LINK_LOCAL = 'http://169.254.170.2/v2/credentials';

let bm: BrowserManager;
let server: ReturnType<typeof Bun.serve>;
let base: string;
let opener: number;

beforeAll(async () => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname } = new URL(req.url);
      const html = (body: string) => new Response(`<!doctype html><html><body>${body}</body></html>`, { headers: { 'Content-Type': 'text/html' } });
      if (pathname === '/popup') return html(`<button id="approve" onclick="opener.postMessage('approved', '*'); window.close()">Approve</button><button id="nested" onclick="window.open('/plain')">More</button>`);
      if (pathname === '/leaving') return html(`<button id="late" disabled>Late</button><script>setTimeout(() => window.close(), 400)</script>`);
      if (pathname === '/plain') return html('<p>plain</p>');
      if (pathname === '/relay') return html(`<script>window.open('/plain'); window.close();</script>`);
      return html(`<a id="blank" href="/plain" target="_blank">new window</a>
        <button id="open" onclick="window.open('/popup')">open</button>
        <button id="leave" onclick="window.open('/leaving')">leave</button>
        <button id="relay" onclick="window.open('/relay')">relay</button>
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

beforeEach(async () => {
  await bm.closeAllPages();
  opener = await bm.newTab(`${base}/`);
});

const click = (selector: string) => handleWriteCommand('click', [selector], bm.getActiveSession(), bm);
const meta = (command: string, args: string[] = []) => handleMetaCommand(command, args, bm, async () => {});

async function until<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await Bun.sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const tabAt = (path: string) => until(`a tab at ${path}`, async () => (await bm.getTabListWithTitles()).find((t) => t.url === base + path));

describe('windows a page opens (headless)', () => {
  for (const [name, selector, path] of [['a target=_blank link', '#blank', '/plain'], ['window.open()', '#open', '/popup']] as const) {
    test(`${name} shows up in tabs, can be reached with tab <id>, and leaves the opener active`, async () => {
      await click(selector);
      const popup = await tabAt(path);
      expect(popup.id).not.toBe(opener);
      expect(bm.getActiveTabId()).toBe(opener);
      expect(await meta('tabs')).toContain(`[${popup.id}]`);
      await meta('tab', [String(popup.id)]);
      expect(bm.getPage().url()).toBe(base + path);
      expect(bm.getTabCount()).toBe(2);
    }, 30_000);
  }

  test('a pop-up can message its opener and leaves the list when it closes', async () => {
    await click('#open');
    bm.switchTab((await tabAt('/popup')).id);
    await click('#approve');
    await until('the pop-up to leave the tab list', () => bm.getTabCount() === 1);
    expect(bm.getActiveTabId()).toBe(opener);
    await until('the opener to get the message', async () => (await bm.getPage().textContent('#got')) === 'approved');
  }, 30_000);

  // Playwright can lose the reply to a click that closes the window, about 1 time in 100.
  test('a click that closes its own window is a click, also when the reply gets lost', async () => {
    await click('#open');
    bm.switchTab((await tabAt('/popup')).id);
    const popup = bm.getPage();
    const locate = popup.locator.bind(popup);
    popup.locator = ((selector: string) => Object.assign(locate(selector), {
      click: async () => {
        const closed = popup.waitForEvent('close');
        await popup.evaluate(() => { setTimeout(() => document.querySelector<HTMLElement>('#approve')!.click(), 0); });
        await closed;
        throw new Error("click: Target page, context or browser has been closed\nCall log:\n  - waiting for locator('#approve')\n  - attempting click action\n    - performing click action\n");
      },
    })) as typeof popup.locator;
    expect(await click('#approve')).toBe('Clicked #approve → its window closed');
    await until('the opener to get the message', async () => (await bm.getPage().textContent('#got')) === 'approved');
  }, 30_000);

  test('a window that closes before the click gets there is an error', async () => {
    await click('#leave');
    bm.switchTab((await tabAt('/leaving')).id);
    await expect(click('#late')).rejects.toThrow('has been closed');
  }, 30_000);

  test('a pop-up opened by a pop-up is a tab', async () => {
    await click('#open');
    bm.switchTab((await tabAt('/popup')).id);
    await click('#nested');
    await tabAt('/plain');
    expect(bm.getTabCount()).toBe(3);
  }, 30_000);

  test('a window opened by a pop-up that closes itself right away is a tab', async () => {
    await click('#relay');
    await tabAt('/plain');
    await until('the closed pop-up to be gone', () => bm.getTabCount() === 2);
  }, 30_000);

  test('a pop-up belongs to the client that owns its opener', async () => {
    bm.transferTab(opener, 'agent-a');
    await click('#open');
    const popup = await tabAt('/popup');
    expect(bm.checkTabAccess(popup.id, 'agent-a', { ownOnly: true })).toBe(true);
    expect(bm.checkTabAccess(popup.id, 'agent-b', { ownOnly: true })).toBe(false);
  }, 30_000);

  test('pop-ups are still tracked after the context is rebuilt, and restored tabs count once', async () => {
    await bm.newTab();
    expect(await bm.recreateContext()).toBeNull();
    expect(bm.getTabCount()).toBe(2);
    bm.switchTab((await tabAt('/')).id);
    await click('#open');
    await tabAt('/popup');
    expect(bm.getTabCount()).toBe(3);
  }, 60_000);

  // The first request is sent before Playwright reports the page, so
  // guardNavigations never sees it. Serve the blocked address from a route so it loads.
  test('a pop-up that lands on a blocked address is closed and never listed', async () => {
    const context = bm.getPage().context();
    await context.route(LINK_LOCAL, (route) => route.fulfill({ contentType: 'text/html', body: 'secret' }));
    try {
      const reported = bm.getPage().waitForEvent('popup');
      await click('#blocked');
      const popup = await reported;
      expect(popup.url()).toBe(LINK_LOCAL);
      const listed: string[] = [];
      await until('the blocked pop-up to close', async () => {
        listed.push(...(await bm.getTabListWithTitles()).map((t) => t.url));
        return popup.isClosed();
      });
      expect(listed).not.toContain(LINK_LOCAL);
      expect(bm.getTabCount()).toBe(1);
    } finally {
      await context.unroute(LINK_LOCAL);
    }
  }, 30_000);
});
