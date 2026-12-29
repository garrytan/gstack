/**
 * Keeps a paired agent on its sites (agent-sites.ts decides which those are).
 *
 *   1. guardTab: while a limited agent has a tab, or runs a command in one,
 *      Chromium asks before each page load, redirect steps included. A load
 *      outside the agent's sites is stopped before anything is sent, and the
 *      tab stays where it was. The same goes for windows the tab opens, and for
 *      pictures and data the page asks another site for with the owner's sign-in.
 *   2. runOnSites: around each command of a limited agent, look at what the tab
 *      really shows, before and after. If that is outside its sites, the agent
 *      gets a refusal instead of the result.
 *
 * Without a limited agent neither does anything.
 *
 * guardFiles holds for every paired agent: a page can send the browser to a
 * file on this machine, and that goes by the same rule as `goto`.
 */
import type { Browser, BrowserContext, Frame, Page } from 'playwright';
import type { BrowserManager } from './browser-manager';
import { hasSite, isInline, isLimited, mayUse, pageSites, runAsClient, sitesOn } from './agent-sites';
import { getOrCreateCdpSession, openBrowserCdpSession } from './cdp-bridge';
import { canonicalizeCommand } from './commands';
import { mayLoadFile } from './path-security';
import { checkScope, getClientSession, listTokens, type TokenInfo } from './token-registry';

type Client = TokenInfo | null | undefined;
type Result = { status: number; result: string; json?: boolean; didNotReachPage?: boolean };

const TREE_TIMEOUT_MS = 5_000;
const LATE_NAVIGATION_MS = 100;
const STOPPED_GRACE_MS = 1_000;
const WINDOW_MS = 10_000;
const HANDOVER_MS = 1_000;

/** They leave the page the tab is on, so it doesn't matter which one that is. */
const LEAVES_PAGE = new Set(['goto', 'back', 'forward', 'diff', 'resume']);
/** Their results say nothing about the page. `chain` checks each of its steps. */
const SAYS_NOTHING = new Set(['newtab', 'closetab', 'tab', 'tabs', 'chain', 'help', 'dialog-accept', 'dialog-dismiss', 'stop', 'restart', 'connect', 'disconnect', 'focus']);
/** They pick their tab themselves or outlive the request, so the request isn't tied to the current one. */
const PICKS_TAB = new Set(['newtab', 'closetab', 'tab', 'tabs', 'chain', 'help', 'handoff', 'resume', 'stop', 'restart', 'connect', 'disconnect']);
/** The owner's use of these is about the browser, not about the current tab. */
const ABOUT_BROWSER = new Set(['status', 'memory', 'inbox', 'watch', 'state', 'skill', 'tab-each']);
/** They read the main or chosen frame only, never another frame, as long as they get no selector. */
const ONE_FRAME = new Set(['text', 'links', 'forms', 'data', 'url', 'status', 'perf', 'cookies']);
const ONE_FRAME_ANY_ARGS = new Set(['js', 'eval', 'storage', 'console', 'network', 'dialog', 'goto', 'back', 'forward', 'reload', 'diff', 'load-html', 'viewport']);
/** Their results say it when a load was stopped; for the rest that is somebody else's business on the page. */
const CAN_NAVIGATE = new Set([
  'goto', 'back', 'forward', 'reload', 'diff', 'click', 'fill', 'select', 'hover', 'type', 'press', 'scroll',
  'wait', 'tap', 'swipe', 'pinch', 'touch', 'js', 'eval', 'load-html', 'download', 'upload', 'cleanup',
]);

const OUTSIDE = 'That address, or one it redirects to, is outside your allowed sites. Nothing from it is shown.';
const AWAY = 'This tab is on a page outside your allowed sites, so nothing from it is shown. Open an allowed page with goto, or use back or closetab.';
const STOPPED = 'The page tried to open an address outside your allowed sites. That was stopped before anything loaded, and the tab is still on the page it was on.';
const FRAME = 'This page has a frame from outside your allowed sites. Run reload, which leaves that frame empty, then try again. If the frame stays, use text, links or js without a selector.';
const UNKNOWN = 'Could not tell which page this tab is on, so nothing from it is shown. Try again, or open an allowed page with goto.';
const dataNote = (hosts: string[]) => `The page asked ${hosts.join(', ')}, outside your allowed sites, for data or pictures with cookies or a sign-in of the browser's owner. That was stopped. If the page looks incomplete, the owner can pair you again with the same --client name and that address added to --domain.`;
/** Named in one note at most. */
const MAX_HOSTS = 5;
const NOT_FOR_LIMITED = 'This command covers pages outside your allowed sites, so it is not available to you.';

function refusal(info: TokenInfo, error: string, didNotReachPage: boolean): Result {
  return {
    status: 403, json: true, didNotReachPage,
    result: JSON.stringify({ error, hint: `Allowed sites: ${info.domains!.join(', ')}` }),
  };
}

function coversOtherSites(command: string, args: string[]): boolean {
  if (command === 'state' || command === 'watch' || command === 'inbox') return true;
  if (command === 'cookie-import-browser') return args.includes('--all');
  if (command === 'style') return args.includes('--undo');
  if (command === 'inspect') return args.includes('--history') || !args.some((arg) => arg && !arg.startsWith('--'));
  return false;
}

// ─── What a tab shows ───────────────────────────────────────

interface FrameInfo { url: string; parentId?: string; loaderId?: string; securityOrigin?: string; unreachableUrl?: string }
interface FrameTree { frame: FrameInfo & { id: string }; childFrames?: FrameTree[] }

/** Whose document this is. A blank or inline one belongs to whoever filled it. */
function documentSite({ url, securityOrigin, unreachableUrl }: FrameInfo): string {
  if (unreachableUrl) return unreachableUrl;
  if (!hasSite(url) && securityOrigin && securityOrigin !== '://' && securityOrigin !== 'null') return securityOrigin;
  return url;
}

const frameOutside = (info: TokenInfo, url: string) => !isInline(url) && !mayUse(info, url);

async function frameTreeOf(page: Page): Promise<FrameTree> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const session = await tabSession(page);
    const { frameTree } = await Promise.race([
      session.send('Page.getFrameTree'),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), TREE_TIMEOUT_MS); }),
    ]);
    return frameTree;
  } finally {
    clearTimeout(timer);
  }
}

/** What keeps `info` from using what `page` shows now, or null. */
async function problemOn(info: TokenInfo, page: Page, chosen: Frame | null, everyFrame: boolean): Promise<string | null> {
  if (!pageSites(page).every((site) => mayUse(info, site))) return AWAY;
  let tree: FrameTree;
  try {
    tree = await frameTreeOf(page);
  } catch {
    return UNKNOWN;
  }
  if (!mayUse(info, documentSite(tree.frame))) return AWAY;
  // A blank or inline frame can belong to any other frame of the page.
  const all = everyFrame || (chosen !== null && !hasSite(chosen.url()));
  const inside = ({ childFrames = [] }: FrameTree): string[] => childFrames.flatMap((child) => [documentSite(child.frame), ...inside(child)]);
  if (all && [...inside(tree), ...page.frames().map((frame) => frame.url())].some((url) => frameOutside(info, url))) return FRAME;
  return chosen && frameOutside(info, chosen.url()) ? FRAME : null;
}

// ─── Before a load ──────────────────────────────────────────

/** `stops` counts the loads stopped in this tab, `told` those an agent has heard about. */
interface Guard { page: Page; limits: TokenInfo[]; targetId: string; listening: boolean; stops: number; told: number; dataStopped: Set<string>; ready: Promise<any>; onStop: Set<() => void> }

/** What Chromium asks about. Scripts, styles and fonts from elsewhere are part of the page and go on. */
const ASKED = ['Document', 'Image', 'Media', 'XHR', 'Fetch', 'EventSource', 'Ping', 'Other'];
const patterns = (types: string[]) => ({ patterns: types.map((resourceType) => ({ urlPattern: '*', resourceType })) });

const sessions = new WeakMap<Page, any>();
const guards = new Map<Page, Guard>();
/** Who runs a command in a tab right now; null stands for someone without a limit. */
const running = new Map<Page, Client[]>();
/** For a tab that a running command opened or rebuilt: whose commands those are. Empty once they are done. */
const startedBy = new WeakMap<Page, Client[]>();
const usersOf = (page: Page): Client[] => (running.get(page)?.length ? running.get(page) : startedBy.get(page)) ?? [];
/** The limited agents that ran a command on the page a tab shows: what they set off there may still be to come. */
const lastUsers = new WeakMap<Page, string[]>();
/** Tabs the owner ran a command in since then. The page can still be the agent's, with what it set off there. */
const takenOver = new WeakSet<Page>();
/** The page load a command started in a tab, with the limited agents among those at work there. */
const loads = new WeakMap<Page, { loaderId: string; by: string[] }>();
/** Guards of tabs that are gone: a window they opened may only now start to load. */
const closedGuards = new Set<Guard>();
/** Which window opened which, by target. Only where a guarded tab is behind it: any other window is the owner's. */
const openerOf = new Map<string, string | undefined>();
/** Shared and service workers, by target: they belong to a site, not to a tab. */
const workers = new Map<string, string>();
/** Windows that have no guard of their own yet, with that of the tab they came from. */
const opening = new Map<string, Guard>();
const windowWatch = new WeakMap<Browser, Promise<any>>();

async function tabSession(page: Page): Promise<any> {
  const known = sessions.get(page);
  if (known) return known;
  const session = await getOrCreateCdpSession(page, sessions);
  session.on('close', () => { if (sessions.get(page) === session) sessions.delete(page); });
  return session;
}

/**
 * Who limits this tab: the agents using it now, together with those that used
 * its page; else the one that owns it. Another page is for those at work to open.
 */
function limitsOn(bm: BrowserManager, page: Page, wholePage = false): TokenInfo[] {
  const now = usersOf(page);
  if (now.length === 0) return standingOn(bm, page);
  const agents = now.filter(isLimited) as TokenInfo[];
  if (wholePage) return agents.length === now.length ? agents : [];
  return [...pageUsers(page), ...agents];
}

const limitedOnes = (ids: (string | null)[]) => ids.map((id) => id ? getClientSession(id) : null).filter(isLimited) as TokenInfo[];
const pageUsers = (page: Page) => limitedOnes(lastUsers.get(page) ?? []);

/** Who limits this tab once the commands running in it are done. */
function standingOn(bm: BrowserManager, page: Page): TokenInfo[] {
  const tabId = bm.getTabIdForPage(page);
  // A client that was removed since then says nothing any more; the tab's own one still does.
  const used = pageUsers(page);
  return used.length > 0 ? used : limitedOnes([tabId === undefined ? null : bm.getTabOwner(tabId)]);
}

/**
 * The owner runs a command in this tab, or nobody does, no agent owns it and he
 * can be using it: at the window, or since a command of his. It may go anywhere,
 * but until a page of his is there, his sign-in only goes along to the site the
 * tab shows, and never for a page an agent can read.
 */
function sharedWithOwner(bm: BrowserManager, page: Page): boolean {
  const now = usersOf(page);
  if (now.length > 0) return !now.every(isLimited);
  if (bm.getConnectionMode() !== 'headed' && !takenOver.has(page)) return false;
  const tabId = bm.getTabIdForPage(page);
  if (tabId === undefined) return false;
  const owner = bm.getTabOwner(tabId);
  return !(owner && isLimited(getClientSession(owner)));
}

/** Whether a request in this tab is to be stopped. `asking` tells the page it shows and the frame that asks, and fails when it can't. */
async function mustStop(bm: BrowserManager, page: Page, limits: TokenInfo[], event: any, wholePage: boolean, asking: () => Promise<string[]>): Promise<boolean> {
  const { url } = event.request;
  if (!outside(limits, url)) return false;
  if (sharedWithOwner(bm, page)) {
    if (wholePage) return false;
    const [shown, ...frames] = await asking().catch(() => []);
    if (shown && [shown, ...frames].every((from) => hasSite(from) && !limits.some((info) => mayUse(info, from))) && isSameSite(shown, url)) return false;
  } else if (event.resourceType === 'Document') return true;
  const places = [page.url(), ...page.frames().map((frame) => frame.url()), ...sitesOn(page)];
  return carriesSignIn(limits, [page.context()], places, event.request).catch(() => true);
}

/**
 * The same for a worker. It can answer any tab of its site, so it goes by every
 * agent that may use the site, and by those whose tab shows it.
 */
async function mustStopWorker(bm: BrowserManager, browser: Browser, worker: string, { request }: any): Promise<boolean> {
  const from = worker.replace(/^blob:/i, '');
  const readers = (listTokens().filter(isLimited) as TokenInfo[]).filter((info) => (!hasSite(from) || mayUse(info, from)) && outside([info], request.url));
  const shows = (page: Page) => page.frames().some((frame) => hasSite(frame.url()) && new URL(frame.url().replace(/^blob:/i, '')).host === new URL(from).host);
  const visitors = !hasSite(from) || isSameSite(from, request.url) ? [] : [...guards.values()].filter((guard) => shows(guard.page)).flatMap((guard) => standingOn(bm, guard.page)).filter((info) => outside([info], request.url));
  const limits = [...readers, ...visitors];
  return limits.length > 0 && carriesSignIn(limits, browser.contexts(), [from], request);
}

const isGone = (bm: BrowserManager, guard: Guard) => guard.page.isClosed() || bm.getTabIdForPage(guard.page) === undefined;

/** A tab that is gone has no owner any more, so its last limits count. */
function limitsOf(bm: BrowserManager, guard: Guard, wholePage = false): TokenInfo[] {
  if (isGone(bm, guard)) return guard.limits;
  const limits = limitsOn(bm, guard.page, wholePage);
  // None can be there while the owner's own command runs: that says nothing about later.
  if (limits.length > 0) guard.limits = limits;
  return limits;
}

/** Who limits what this tab opens: the owner's own command doesn't lift the limits of an agent that is still at it. */
function limitsBehind(bm: BrowserManager, guard: Guard): TokenInfo[] {
  if (isGone(bm, guard)) return guard.limits;
  const now = usersOf(guard.page).filter(isLimited) as TokenInfo[];
  return now.length > 0 ? now : standingOn(bm, guard.page);
}

const outside = (limits: TokenInfo[], url: string) => hasSite(url) && !limits.every((info) => mayUse(info, url));

/** Sure to be one site; of `a.co.uk` and `b.co.uk` it isn't. */
function isSameSite(one: string, other: string): boolean {
  const site = (url: string) => {
    const { hostname } = new URL(url.replace(/^blob:/i, ''));
    const parts = hostname.replace(/\.$/, '').split('.');
    return /^[\d.]+$|:/.test(hostname) ? hostname : parts.slice(parts.length > 2 && parts.at(-2)!.length <= 3 ? -3 : -2).join('.');
  };
  return site(one) === site(other);
}

const hostTail = (url: string) => new URL(url).hostname.split('.').slice(-2).join('.');

/**
 * A picture, video or answer from elsewhere is part of an allowed page, unless
 * the owner's sign-in there would go with the request: then it can be private.
 */
async function carriesSignIn(limits: TokenInfo[], contexts: BrowserContext[], places: string[], { url, headers }: { url: string; headers: Record<string, string> }): Promise<boolean> {
  // The page's address can lag behind what it loads, so the request itself says where it comes from.
  const from = headers.Referer ?? headers.referer;
  const askers = [...(from ? [from] : []), ...places]
    .filter(hasSite).map((site) => site.replace(/^blob:/i, ''));
  const sameSite = askers.some((asker) => hostTail(asker) === hostTail(url))
    || (!from && limits.some((info) => info.domains!.some((domain) => domain === '*' || domain.split('.').slice(-2).join('.') === hostTail(url))));
  // A cookie that scripts of the page can read as well is no secret from it.
  const readable = (cookie: { domain: string; httpOnly: boolean }) => !cookie.httpOnly && cookie.domain.startsWith('.')
    && askers.some((asker) => `.${new URL(asker).hostname}`.endsWith(cookie.domain));
  return (await Promise.all(contexts.map((context) => context.cookies(url)))).flat()
    .some((cookie) => cookie.sameSite === 'None' || (sameSite && !readable(cookie)));
}

const answer = (session: any, requestId: string, stop: boolean) => session
  .send(stop ? 'Fetch.failRequest' : 'Fetch.continueRequest', stop ? { requestId, errorReason: 'Aborted' } : { requestId })
  .catch(() => {});

/** A command put another page into this tab: what earlier agents set off went with the old one. */
function arrived(bm: BrowserManager, page: Page, { parentId, loaderId }: FrameInfo): void {
  const load = loads.get(page);
  if (parentId || !load || loaderId !== load.loaderId) return;
  loads.delete(page);
  lastUsers.delete(page);
  takenOver.delete(page);
  setLastUsers(page, load.by);
  const guard = guards.get(page);
  if (guard) guard.limits = standingOn(bm, page);
}

/** The new page can ask for something before Chromium says that it is there. */
async function settle(bm: BrowserManager, page: Page): Promise<void> {
  if (loads.has(page)) await frameTreeOf(page).then(({ frame }) => arrived(bm, page, frame)).catch(() => {});
}

/** Start (or keep) asking before this tab loads a page. Throws when that can't be set up. */
export async function guardTab(bm: BrowserManager, page: Page): Promise<void> {
  const existing = guards.get(page);
  // While the owner's own command runs here everything goes on, but the agent's may outlast it.
  let limits = usersOf(page).filter(isLimited) as TokenInfo[];
  if (limits.length === 0) limits = standingOn(bm, page);
  if (!existing && limits.length === 0 && opening.size + guards.size + closedGuards.size === 0) return;
  const browser = page.context().browser();
  if (existing) {
    if (limits.length > 0) existing.limits = limits;
    await existing.ready;
    return watchWindows(bm, browser);
  }
  if (limits.length === 0) {
    // The tab that opened this window may be gone; what limited that one limits this one.
    const { targetInfo } = await (await tabSession(page)).send('Target.getTargetInfo');
    if (guards.has(page)) return guardTab(bm, page);
    const opener = opening.get(targetInfo.targetId) ?? openingGuard(targetInfo.targetId);
    if (opener) setLastUsers(page, limitsBehind(bm, opener).map((info) => info.clientId), takenOver.has(opener.page));
    limits = standingOn(bm, page);
    if (limits.length === 0) {
      openerOf.set(targetInfo.targetId, undefined);
      opening.delete(targetInfo.targetId);
      return;
    }
  }
  // A tab opened for an agent shows its page from the start.
  if (!lastUsers.has(page)) setLastUsers(page, limits.map((info) => info.clientId));
  const guard: Guard = { page, limits, targetId: '', listening: false, stops: 0, told: 0, dataStopped: new Set(), ready: Promise.resolve(), onStop: new Set() };
  guards.set(page, guard);
  page.once('close', () => retire(page));
  guard.ready = (async () => {
    const session = await tabSession(page);
    guard.targetId = (await session.send('Target.getTargetInfo')).targetInfo.targetId;
    if (!guardedSessions.has(session)) {
      guardedSessions.add(session);
      session.on('close', () => retire(page));
      session.on('Page.frameNavigated', ({ frame }: any) => arrived(bm, page, frame));
      onRequests(session, async (event: any) => {
        const wholePage = event.resourceType === 'Document' && event.frameId === guards.get(page)?.targetId;
        if (!wholePage) await settle(bm, page);
        const now = guards.get(page);
        const limits = now ? limitsOf(bm, now, wholePage) : limitsOn(bm, page, wholePage);
        const users = usersOf(page);
        if (wholePage && users.length > 0) loads.set(page, { loaderId: event.networkId, by: (users.filter(isLimited) as TokenInfo[]).map((info) => info.clientId) });
        const stop = await mustStop(bm, page, limits, event, wholePage, async () => {
          const { frame: main, childFrames = [] } = await frameTreeOf(page);
          const find = (trees: FrameTree[]): FrameTree | undefined => trees.map((tree) => tree.frame.id === event.frameId ? tree : find(tree.childFrames ?? [])).find(Boolean);
          return [documentSite(main), ...(event.frameId === main.id ? [] : [documentSite(find(childFrames)!.frame)])];
        });
        const current = guards.get(page);
        if (stop && current && event.resourceType !== 'Document') {
          // The page itself named this address; where a redirect leads is not the agent's to know.
          if (!sharedWithOwner(bm, page) && !['Ping', 'Other'].includes(event.resourceType)) current.dataStopped.add(event.redirectedRequestId ? 'another address' : new URL(event.request.url).hostname);
        } else if (stop && current && event.frameId === current.targetId) markStopped(current);
        return stop;
      });
    }
    await Promise.all([session.send('Page.enable'), askFor(session)]);
    guard.listening = true;
    await watchWindows(bm, browser);
    // A request may be on its way past this guard while it starts: the other one keeps asking a little longer.
    setTimeout(() => opening.delete(guard.targetId), HANDOVER_MS).unref();
  })();
  try {
    await guard.ready;
  } catch (err) {
    guards.delete(page);
    throw err;
  }
}

const guardedSessions = new WeakSet<object>();

/** The tab or its session is gone. Its limits stay known for the windows it opened. */
function retire(page: Page): void {
  const guard = guards.get(page);
  guards.delete(page);
  if (guard?.targetId) closedGuards.add(guard);
}

/** Windows that closed but are still known, because a window they opened is open. */
const goneWindows = new Set<string>();

/** A window closed: the ones it opened count as opened by its own opener. */
function forgetWindow(targetId: string): void {
  goneWindows.add(targetId);
  const opener = openerOf.get(targetId);
  const children = [...openerOf].filter(([, by]) => by === targetId).map(([id]) => id);
  if (children.length > 0 && (!opener || [...closedGuards].some((guard) => guard.targetId === targetId))) return;
  for (const id of children) openerOf.set(id, opener);
  openerOf.delete(targetId);
  goneWindows.delete(targetId);
  for (const guard of closedGuards) if (guard.targetId === targetId) closedGuards.delete(guard);
  if (opener && goneWindows.has(opener)) forgetWindow(opener);
}

const FRAMES_ONLY = [{ type: 'iframe', exclude: false }, { exclude: true }];

const askFor = (session: any) => Promise.all([
  session.send('Fetch.enable', patterns(ASKED)),
  session.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false, filter: FRAMES_ONLY }),
]);

/**
 * Let `decide` answer for each request of a tab. A frame of another site can run
 * in a process of its own, with a session of its own: it waits until that is set
 * up, and stays empty when it can't be.
 */
function onRequests(session: any, decide: (event: any) => Promise<boolean>): void {
  session.on('Fetch.requestPaused', async (event: any) => answer(session, event.requestId, await decide(event)));
  session.on('Target.attachedToTarget', ({ sessionId }: { sessionId: string }) => {
    const frame = frameSession(session, sessionId);
    onRequests(frame, decide);
    void askFor(frame).then(() => frame.send('Runtime.runIfWaitingForDebugger')).catch(() => {});
  });
}

/** A session inside another one: its messages travel in those of the outer one. */
function frameSession(outer: any, sessionId: string) {
  const listeners = new Map<string, (params: any) => void>();
  const waiting = new Map<number, { resolve: (result: any) => void; reject: (err: Error) => void }>();
  let last = 0;
  outer.on('Target.receivedMessageFromTarget', (event: { sessionId: string; message: string }) => {
    if (event.sessionId !== sessionId) return;
    const { id, method, params, result, error } = JSON.parse(event.message);
    if (method) return listeners.get(method)?.(params);
    const call = waiting.get(id);
    waiting.delete(id);
    if (error) call?.reject(new Error(error.message));
    else call?.resolve(result);
  });
  return {
    on(method: string, listener: (params: any) => void) {
      const earlier = listeners.get(method);
      listeners.set(method, earlier ? (params) => { earlier(params); listener(params); } : listener);
    },
    send(method: string, params: object = {}): Promise<any> {
      const id = ++last;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        outer.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
      });
    },
  };
}

/**
 * Stop asking once no limited agent has anything to do with the tab.
 */
async function releaseTab(bm: BrowserManager, page: Page): Promise<void> {
  const guard = guards.get(page);
  await guard?.ready.catch(() => {});
  if (!guard || guards.get(page) !== guard || usersOf(page).length > 0 || limitsOf(bm, guard).length > 0) return;
  guards.delete(page);
  openerOf.set(guard.targetId, undefined);
  opening.delete(guard.targetId);
  const session = sessions.get(page);
  await Promise.all([
    session?.send('Fetch.disable').catch(() => {}),
    session?.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: false }).catch(() => {}),
  ]);
}

/**
 * A new window makes its first requests before Playwright reports it, so those
 * are asked about at the browser too (with a service worker on the page, some
 * of a tab's requests show up only there): one that a guarded tab opened, directly or
 * through another window, goes by that tab's sites. Until the window has its
 * own guard, so does what it loads. The same for shared and service workers,
 * which no tab's guard sees. Everything else goes on.
 */
async function watchWindows(bm: BrowserManager, browser: Browser | null): Promise<void> {
  if (!browser) throw new Error('No browser connection');
  const known = windowWatch.get(browser);
  if (known) return void await known;
  const starting = (async () => {
    const session = await openBrowserCdpSession(browser);
    let watching = false;
    session.on('close', () => windowWatch.delete(browser));
    session.on('Target.targetCreated', ({ targetInfo }: any) => {
      const { type, targetId, openerId } = targetInfo;
      if (type.endsWith('_worker')) workers.set(targetId, targetInfo.url);
      if (type !== 'page' || openerOf.has(targetId)) return;
      const behind = watching ? guardOf(openerId) ?? opening.get(openerId) ?? openingGuard(openerId) : undefined;
      const limited = behind && limitsBehind(bm, behind).length > 0;
      openerOf.set(targetId, limited ? openerId : undefined);
      // A blank window loads no page of its own, but can ask for data at once.
      if (limited && !guardOf(targetId)) opening.set(targetId, behind);
    });
    session.on('Target.targetDestroyed', ({ targetId }: any) => {
      opening.delete(targetId);
      workers.delete(targetId);
      setTimeout(() => forgetWindow(targetId), WINDOW_MS).unref();
    });
    session.on('Fetch.requestPaused', async (event: any) => {
      const { headers } = event.request;
      const isDocument = event.resourceType === 'Document';
      const isWindow = openerOf.has(event.frameId);
      const known = guardOf(event.frameId);
      const own = known?.listening ? known : undefined;
      const opener = isWindow ? own ?? opening.get(event.frameId) ?? openingGuard(event.frameId) : undefined;
      const worker = workers.get(event.frameId);
      let stop = false;
      try {
        if (worker !== undefined) return void await answer(session, event.requestId, await mustStopWorker(bm, browser, worker, event));
        const from = headers.Referer ?? headers.referer;
        let home: string | null | undefined;
        const tabs = [...guards.values()].map((guard) => [guard.targetId, guard] as const);
        for (const [windowId, behind] of isWindow ? [[event.frameId, opener] as const] : new Map([...opening, ...tabs])) {
          const itsOwn = guardOf(windowId);
          const guard = itsOwn?.listening ? itsOwn : behind;
          if (!guard) continue;
          if (guard === own && !isDocument) await settle(bm, guard.page);
          const limits = limitsOf(bm, guard, isDocument && isWindow);
          if (!outside(limits, event.request.url)) continue;
          // A frame doesn't say which window it is in; one that some other page opened goes on.
          if (!isWindow && from && outside(limits, from)) continue;
          if (!isWindow && home === undefined) home = await windowOf(browser, event.frameId);
          if (!isWindow && home !== null && home !== windowId) continue;
          const shown = async () => {
            if (!isWindow) throw new Error('Which frame asks is not known yet');
            return [(await session.send('Target.getTargetInfo', { targetId: windowId })).targetInfo.url];
          };
          stop ||= await mustStop(bm, guard.page, limits, event, isDocument && isWindow, shown);
        }
        if (stop && opener && isDocument) markStopped(opener);
        else if (opener && !own && isDocument && !opening.has(event.frameId)) opening.set(event.frameId, opener);
      } catch {
        stop = true;
      }
      await answer(session, event.requestId, stop);
      if (!stop || !isWindow || !isDocument || own) return;
      opening.delete(event.frameId);
      await session.send('Target.closeTarget', { targetId: event.frameId }).catch(() => {});
    });
    await session.send('Target.setDiscoverTargets', { discover: true, filter: [...['page', 'shared_worker', 'service_worker'].map((type) => ({ type, exclude: false })), { exclude: true }] });
    watching = true;
    await session.send('Fetch.enable', patterns(ASKED));
    return session;
  })();
  windowWatch.set(browser, starting);
  await starting.catch((err) => { windowWatch.delete(browser); throw err; });
}

/** The window this frame is in. Null when no page knows it: Playwright may not have reported it yet, and a frame of another site isn't in its page's tree. */
async function windowOf(browser: Browser, frameId: string): Promise<string | null> {
  const has = (tree: FrameTree): boolean => tree.frame.id === frameId || (tree.childFrames ?? []).some(has);
  const pages = browser.contexts().flatMap((context) => context.pages());
  // The first page that has it answers, so a stuck tab holds nobody up.
  return Promise.any(pages.map(async (page) => {
    const tree = await frameTreeOf(page);
    if (!has(tree)) throw new Error('Not here');
    return tree.frame.id;
  })).catch(() => null);
}

const guardOf = (targetId: string): Guard | undefined => [...guards.values(), ...closedGuards].find((guard) => guard.targetId === targetId);

/** The guard of the tab that opened this window, directly or through others; none once the window has its own. */
function openingGuard(targetId: string): Guard | undefined {
  if (guardOf(targetId)?.listening) return undefined;
  const seen = new Set<string>();
  for (let id = openerOf.get(targetId); id && !seen.has(id); id = openerOf.get(id)) {
    const guard = guardOf(id);
    if (guard) return guard;
    seen.add(id);
  }
  return undefined;
}

/** Whether a tab with limits opened this window, also when that tab is gone. */
export async function openedByLimited(page: Page): Promise<boolean> {
  if (guards.size + closedGuards.size === 0) return false;
  try {
    const { targetInfo } = await (await tabSession(page)).send('Target.getTargetInfo');
    return (opening.get(targetInfo.targetId) ?? openingGuard(targetInfo.targetId)) !== undefined;
  } catch {
    return false;
  }
}

/** `to` takes the place of `from`, or was opened by it: who is limited in one is limited in the other. */
export function sameUsers(from: Page, to: Page): void {
  const now = usersOf(from);
  if (now.length > 0 && !running.has(to)) startedBy.set(to, now);
  setLastUsers(to, lastUsers.get(from), takenOver.has(from));
}

export const lastUsersOf = (page: Page): string[] | undefined => lastUsers.get(page);
export const isTakenOver = (page: Page): boolean => takenOver.has(page);

export function setLastUsers(page: Page, clientIds: string[] = [], ownerSince = false): void {
  if (clientIds.length === 0) return;
  lastUsers.set(page, [...new Set(clientIds)]);
  if (ownerSince) takenOver.add(page);
  else takenOver.delete(page);
}

function markStopped(guard: Guard): void {
  guard.stops++;
  for (const tell of [...guard.onStop]) tell();
}

/**
 * Wait for a load, but not for long once the guard has stopped it: Chromium
 * doesn't always report the end of a load that a page's own script replaced.
 */
export async function untilStopped<T>(page: Page, load: Promise<T>): Promise<T> {
  const guard = guards.get(page);
  if (!guard) return load;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tell = () => {};
  const stopped = new Promise<never>((_, reject) => {
    tell = () => { timer ??= setTimeout(() => reject(new Error(STOPPED)), STOPPED_GRACE_MS); };
    guard.onStop.add(tell);
  });
  try {
    return await Promise.race([load, stopped]);
  } finally {
    guard.onStop.delete(tell);
    clearTimeout(timer);
    load.catch(() => {});
  }
}

/** How many loads were stopped in this tab. */
export const stopsIn = (page: Page): number => guards.get(page)?.stops ?? 0;

// ─── Files on this machine ──────────────────────────────────

const fileWatch = new WeakMap<Browser, Promise<void>>();

/** Chromium asks before it loads a file:// address, in any tab, frame or new window; web pages aren't asked about here. */
export function guardFiles(browser: Browser): Promise<void> {
  const known = fileWatch.get(browser);
  if (known) return known;
  const starting = (async () => {
    const session = await openBrowserCdpSession(browser);
    session.on('close', () => fileWatch.delete(browser));
    session.on('Fetch.requestPaused', (event: any) => answer(session, event.requestId, !mayLoadFile(event.request.url)));
    await session.send('Fetch.enable', { patterns: [{ urlPattern: 'file:*' }] });
  })();
  fileWatch.set(browser, starting);
  starting.catch(() => fileWatch.delete(browser));
  return starting;
}

// ─── Around a command ───────────────────────────────────────

const currentPage = (bm: BrowserManager): Page | null => {
  try { return bm.getPage(); } catch { return null; }
};

async function whileRunning<R>(bm: BrowserManager, page: Page | null, info: Client, work: () => Promise<R>): Promise<R> {
  if (!page) return work();
  const now = running.get(page) ?? [];
  running.set(page, now);
  const agentAtWork = () => [...now, ...startedBy.get(page) ?? []].some(isLimited);
  // The owner's command makes the tab his, but not before an agent's command there is done.
  const takeOver = () => {
    startedBy.delete(page);
    if (lastUsers.has(page)) takenOver.add(page);
    const guard = guards.get(page);
    if (guard) guard.limits = standingOn(bm, page);
  };
  const overlaps = agentAtWork();
  if (isLimited(info)) startedBy.delete(page);
  else if (!overlaps) takeOver();
  now.push(info);
  try {
    return await work();
  } finally {
    now.splice(now.indexOf(info), 1);
    if (!isLimited(info) && overlaps && !agentAtWork()) takeOver();
    if (now.length === 0) running.delete(page);
    await releaseTab(bm, page);
    const left = currentPage(bm);
    if (left && left !== page) await releaseTab(bm, left);
  }
}

export function runOnSites<R extends Result>(
  bm: BrowserManager,
  body: { command: string; args?: string[]; tabId?: number },
  info: Client,
  run: () => Promise<R>,
): Promise<R | Result> {
  return runAsClient<R | Result>(info, async (scope) => {
    const command = canonicalizeCommand(body.command ?? '');
    if (info && info.clientId !== 'root') {
      const browser = bm.getBrowser?.();
      if (browser) await guardFiles(browser);
    }
    if (!isLimited(info)) return guards.size > 0 && !PICKS_TAB.has(command) && !ABOUT_BROWSER.has(command) ? whileRunning(bm, currentPage(bm), null, run) : run();
    const args = body.args ?? [];
    // The checks that need no page give their own answer.
    if (!checkScope(info, command)) return run();
    if (coversOtherSites(command, args)) return refusal(info, NOT_FOR_LIMITED, true);
    // A tab opened while the command runs would have no guard yet; when none can be opened, the command says so.
    if (!PICKS_TAB.has(command) && !currentPage(bm)) await bm.ensureActiveTab().catch(() => {});
    const tabId = bm.getActiveTabId();
    if (command !== 'newtab' && !bm.checkTabAccess(tabId, info.clientId, { ownOnly: info.tabPolicy === 'own-only' })) return run();
    const limited = () => whileRunning(bm, PICKS_TAB.has(command) ? null : currentPage(bm), info, () => runLimited(bm, command, args, info, scope, run));
    return PICKS_TAB.has(command) || !bm.hasTab(tabId) ? limited() : bm.runInTab({ tabId }, limited);
  });
}

async function runLimited<R extends Result>(
  bm: BrowserManager,
  command: string,
  args: string[],
  info: TokenInfo,
  scope: { readonly refused: boolean },
  run: () => Promise<R>,
): Promise<R | Result> {
  if (SAYS_NOTHING.has(command)) {
    let result: R;
    try {
      result = await run();
    } catch (err) {
      if (scope.refused) return refusal(info, OUTSIDE, false);
      throw err;
    }
    if (result.status === 200) return result;
    if (scope.refused) return refusal(info, OUTSIDE, false);
    const page = bm.checkTabAccess(bm.getActiveTabId(), info.clientId, { ownOnly: info.tabPolicy === 'own-only' }) ? currentPage(bm) : null;
    const problem = page && await problemOn(info, page, null, true);
    return problem ? refusal(info, problem, false) : result;
  }

  const oneFrame = (command === 'frame' && args[0] === 'main') || ONE_FRAME_ANY_ARGS.has(command) || (command === 'html' && args.length === 0) || (ONE_FRAME.has(command) && args.every((arg) => arg.startsWith('--')));
  const chosenFrame = () => {
    try { return bm.getActiveSession().getFrame(); } catch { return null; }
  };
  const before = currentPage(bm);
  let stops = 0;
  const usedBefore = before ? lastUsers.get(before) : undefined;
  const ownerSince = before !== null && takenOver.has(before);
  const theirs = before && !pageSites(before).every((site) => mayUse(info, site)) ? before.url() : null;
  // Still somebody else's page: the command changed nothing there, so it leaves no limits either.
  const giveBack = () => {
    if (!before || theirs === null || before.url() !== theirs) return;
    const others = (lastUsers.get(before) ?? []).filter((id) => id !== info.clientId || usedBefore?.includes(id));
    lastUsers.delete(before);
    setLastUsers(before, others, ownerSince && others.every((id) => usedBefore?.includes(id)));
  };
  let strayed: string | null = null;
  const onNavigated = (frame: Frame) => {
    if (frame === before?.mainFrame() ? !mayUse(info, frame.url()) : !oneFrame && frameOutside(info, frame.url())) {
      strayed ??= frame === before?.mainFrame() ? AWAY : FRAME;
    }
  };

  if (before) {
    // Look first: a tab that shows something else isn't the agent's to watch over.
    if (!LEAVES_PAGE.has(command)) {
      const problem = await problemOn(info, before, command === 'frame' ? null : chosenFrame(), !oneFrame);
      if (problem) return refusal(info, problem, true);
    }
    if (!PICKS_TAB.has(command)) setLastUsers(before, [...lastUsers.get(before) ?? [], info.clientId]);
    try {
      await guardTab(bm, before);
    } catch {
      giveBack();
      return refusal(info, UNKNOWN, true);
    }
    stops = stopsIn(before);
    if (!LEAVES_PAGE.has(command)) dropForeignSnapshot(bm, info);
    before.on('framenavigated', onNavigated);
  }

  let result: R | undefined;
  try {
    result = await run();
    if (before && !result.didNotReachPage && CAN_NAVIGATE.has(command)) await new Promise((resolve) => setTimeout(resolve, LATE_NAVIGATION_MS));
  } finally {
    before?.off('framenavigated', onNavigated);
    giveBack();
  }

  if (result.status !== 200 && scope.refused) return refusal(info, OUTSIDE, false);
  const stopped = before !== null && stopsIn(before) > stops;
  const guard = before ? guards.get(before) : undefined;
  if (stopped && CAN_NAVIGATE.has(command)) {
    if (guard) guard.told = guard.stops;
    return refusal(info, STOPPED, false);
  }
  const after = currentPage(bm);
  const problem = strayed ?? (after ? await problemOn(info, after, chosenFrame(), !oneFrame) : null);
  if (problem) {
    if (command === 'frame') bm.setFrame(null);
    return refusal(info, problem, false);
  }
  if (guard && result.status === 200 && (command === 'text' || command === 'snapshot')) {
    const notes = [...(guard.stops > guard.told ? [STOPPED] : []), ...(guard.dataStopped.size > 0 ? [dataNote([...guard.dataStopped].slice(0, MAX_HOSTS))] : [])];
    guard.told = guard.stops;
    guard.dataStopped.clear();
    if (notes.length > 0) return { ...result, result: [result.result, ...notes.map((note) => `[browse] ${note}`)].join('\n') };
  }
  return result;
}

/** The last snapshot and its refs may be of a page somebody else had open here. */
function dropForeignSnapshot(bm: BrowserManager, info: TokenInfo): void {
  const session = bm.getActiveSession();
  const mine = (sites: string[]) => sites.every((site) => mayUse(info, site));
  if (!mine(session.getLastSnapshotSites())) session.setLastSnapshot(null);
  if (!mine(session.getRefSites())) session.clearRefs();
}
