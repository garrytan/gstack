/**
 * Redirects of the files browse fetches itself (`download`, `scrape`): one
 * step at a time, so that each goes by the same rules as the first URL.
 */
import { request as playwrightRequest, type APIRequestContext, type APIResponse, type Download, type Page, type Request } from 'playwright';
import { lookup } from 'node:dns/promises';
import { assertSite } from './agent-sites';
import { untilStopped } from './site-guard';
import type { BrowserManager } from './browser-manager';
import { blockedNavigationReason, classifyAddress, validateNavigationUrl } from './url-validation';

const MAX_REDIRECTS = 20;
const FETCH_BUDGET_MS = 30_000;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export interface FetchedFile {
  status: number;
  statusText: string;
  contentType: string;
  body: Buffer;
}

type ServerAddress = { ipAddress: string; port: number } | null;

/** The URL rules, applied to the address that answered. Behind a proxy that address is the proxy's own. */
async function assertAllowedServer(bm: BrowserManager, url: string, address: ServerAddress): Promise<void> {
  const proxy = bm.getProxyConfig();
  if (!address) {
    if (proxy) return;
    throw new Error(`Blocked: could not tell which address answered for ${new URL(url).hostname}. Try again.`);
  }
  const ip = address.ipAddress.split('%')[0];
  if (classifyAddress(ip) !== 'blocked') return;
  if (proxy && await isProxy(proxy.server, ip, address.port)) return;
  throw new Error(`Blocked: ${new URL(url).hostname} answered from a cloud metadata or link-local address. Access is denied for security.`);
}

async function isProxy(server: string, ip: string, port: number): Promise<boolean> {
  const url = new URL(server.includes('://') ? server : `http://${server}`);
  if (port !== (Number(url.port) || { 'https:': 443, 'http:': 80 }[url.protocol] || 1080)) return false;
  const plain = (address: string) => address.replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '').toLowerCase();
  const own = await lookup(plain(url.hostname), { all: true }).catch(() => []);
  return own.some(({ address }) => plain(address) === plain(ip));
}

/** Where a redirect leads, read the way Playwright reads it; null when the answer is the file itself. */
function redirectTarget(response: APIResponse): string | null {
  if (!REDIRECT_STATUS.has(response.status())) return null;
  const header = response.headersArray().find(({ name }) => name.toLowerCase() === 'location')?.value;
  if (!header) return null;
  const location = Buffer.from(header, 'latin1').toString('utf8');
  try {
    return new URL(location, response.url()).href;
  } catch {
    throw new Error(`Redirected to an invalid URL: ${location}`);
  }
}

/**
 * page.request always sends the headers set with `browse header`. After a
 * redirect Playwright drops Cookie, replaces Host, and drops Authorization on
 * another origin, so those hops go through a context of their own that has the
 * same cookies.
 */
async function requestWithout(bm: BrowserManager, page: Page, dropped: Set<string>): Promise<APIRequestContext> {
  const kept = Object.entries(bm.getExtraHeaders()).filter(([name]) => !dropped.has(name.toLowerCase()));
  const userAgent = bm.getUserAgent() ?? await Promise.race([
    page.evaluate(() => navigator.userAgent).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ]);
  return playwrightRequest.newContext({
    extraHTTPHeaders: Object.fromEntries(kept),
    storageState: { cookies: await page.context().cookies(), origins: [] },
    ...(userAgent ? { userAgent } : {}),
    ...(bm.getProxyConfig() ? { proxy: bm.getProxyConfig()! } : {}),
  });
}

/** Hand the cookies a redirect set or cleared in `own` back to the browser. */
async function returnCookies(page: Page, own: APIRequestContext): Promise<void> {
  const context = page.context();
  const id = (cookie: { name: string; domain: string; path: string }) => JSON.stringify([cookie.name, cookie.domain, cookie.path]);
  const { cookies } = await own.storageState();
  const kept = new Set(cookies.map(id));
  for (const { name, domain, path } of (await context.cookies()).filter((cookie) => !kept.has(id(cookie)))) {
    await context.clearCookies({ name, domain, path });
  }
  await context.addCookies(cookies);
}

/** Follow `first` (fetched with maxRedirects: 0 at `startedAt`) to the file, checking every step. */
export async function followRedirects(bm: BrowserManager, page: Page, first: APIResponse, startedAt: number): Promise<FetchedFile> {
  const deadline = startedAt + FETCH_BUDGET_MS;
  const extraNames = new Set(Object.keys(bm.getExtraHeaders()).map((name) => name.toLowerCase()));
  const dropped = new Set<string>();
  let own: APIRequestContext | null = null;
  let response = first;
  try {
    for (let hops = 0; ; hops++) {
      await assertAllowedServer(bm, response.url(), await response.serverAddr());
      if (own && response.headers()['set-cookie']) await returnCookies(page, own).catch(() => {});
      const target = redirectTarget(response);
      if (!target) {
        return {
          status: response.status(),
          statusText: response.statusText(),
          contentType: response.headers()['content-type'] || 'application/octet-stream',
          body: Buffer.from(await response.body()),
        };
      }
      if (hops === MAX_REDIRECTS) throw new Error('Max redirect count exceeded');
      await validateNavigationUrl(target);

      const before = dropped.size;
      for (const name of ['cookie', 'host']) if (extraNames.has(name)) dropped.add(name);
      if (extraNames.has('authorization') && new URL(target).origin !== new URL(response.url()).origin) dropped.add('authorization');
      if (dropped.size > before) {
        const next = await requestWithout(bm, page, dropped);
        await own?.dispose();
        own = next;
      }

      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error(`Redirects took longer than ${FETCH_BUDGET_MS / 1000}s`);
      const next = await (own ?? page.request).fetch(target, { timeout, maxRedirects: 0 });
      await response.dispose();
      response = next;
    }
  } finally {
    await response.dispose().catch(() => {});
    await own?.dispose();
  }
}

/**
 * The same rules for a download the browser itself makes (`--navigate`): run
 * `work`, then check every navigation it caused, and the file's final URL,
 * before the file is used.
 */
export async function downloadChecked(bm: BrowserManager, page: Page, work: () => Promise<Download>): Promise<Download> {
  const requests: Request[] = [];
  const record = (req: Request) => { requests.push(req); };
  const withoutFragment = (url: string) => url.replace(/#.*$/s, '');
  page.context().on('request', record);
  let download: Download | undefined;
  try {
    const started = work().then((value) => (download = value));
    await bm.failIfNavigationBlocked(page, untilStopped(page, started));
    for (const url of [...requests.filter((req) => req.isNavigationRequest()).map((req) => req.url()), download!.url()]) assertSite(url);
    const reason = await blockedNavigationReason(download!.url());
    if (reason) throw new Error(reason);
    const answered = (req: Request) => Promise.race([
      req.response().then((response) => response?.serverAddr() ?? null).catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
    ]);
    const file = withoutFragment(download!.url());
    const isFile = (req: Request) => withoutFragment(req.url()) === file;
    // A same-origin <a download> makes no request event; any other file without one has an unknown address.
    const sameOrigin = (req: Request) => req.isNavigationRequest() && new URL(req.url()).origin === new URL(file).origin;
    if (/^https?:/.test(file) && !requests.some((req) => isFile(req) || sameOrigin(req))) {
      throw new Error(`Blocked: could not tell which address answered for ${new URL(file).hostname}. Download ${file} without --navigate.`);
    }
    await Promise.all(requests.filter((req) => req.isNavigationRequest() || isFile(req)).map(async (req) => {
      const address = await answered(req);
      if (address || isFile(req)) await assertAllowedServer(bm, req.url(), address);
    }));
    return download!;
  } catch (err) {
    await download?.cancel().catch(() => {});
    await download?.delete().catch(() => {});
    throw err;
  } finally {
    page.context().off('request', record);
  }
}
