/**
 * Fast, safe post-action settling for write commands (click, fill, select, press).
 *
 * Replaces unconditional 2,000ms waitForLoadState('networkidle') calls that
 * stall for the full timeout on pages with active polling or SSE streams.
 *
 * Semantics:
 *   1. If the action triggers a real main-frame navigation (including POST -> 302
 *      redirect chains), wait for the destination document to commit and reach
 *      'domcontentloaded' (bounded by navTimeoutMs).
 *   2. If the action itself initiates short-lived XHR/fetch requests (excluding
 *      EventSource / text/event-stream), wait for only those specific requests
 *      to finish (bounded by requestCapMs) and flush one page macrotask so
 *      their DOM updates commit before returning.
 *   3. Pre-existing polling loops, SSE streams, and static local interactions
 *      return immediately without waiting for networkidle.
 */

import type { Frame, Page, Request, Response } from 'playwright';

export interface SettleAfterActionOptions {
  /** Max wait for XHR/fetch requests initiated during the action (ms). Default: 600. */
  requestCapMs?: number;
  /** Max wait for a triggered full-page document load (ms). Default: 2000. */
  navTimeoutMs?: number;
}

const DEFAULT_REQUEST_CAP_MS = 600;
const DEFAULT_NAV_TIMEOUT_MS = 2000;

export function isClosed(page: Page): boolean {
  try {
    return typeof page.isClosed === 'function' && page.isClosed();
  } catch {
    return true;
  }
}

function isTrackableActionRequest(req: Request): boolean {
  const type = req.resourceType();
  if (type !== 'xhr' && type !== 'fetch') return false;
  try {
    const accept = req.headers()['accept'] || '';
    if (accept.toLowerCase().includes('text/event-stream')) return false;
  } catch {
    // Ignore header inspection errors on aborted requests
  }
  return true;
}

async function waitUntil(
  waiters: Set<() => void>,
  isDone: () => boolean,
  capMs: number,
): Promise<boolean> {
  const start = Date.now();
  while (!isDone()) {
    const remaining = capMs - (Date.now() - start);
    if (remaining <= 0) return false;
    const p = new Promise<void>((resolve) => { waiters.add(resolve); });
    if (isDone()) return true;
    const ok = await waitWithCap(p, remaining);
    if (!ok) return isDone();
  }
  return true;
}

function isNonCommittingNavResponse(res: Response): boolean {
  const status = typeof res.status === 'function' ? res.status() : 200;
  if (status === 204 || status === 205) return true;
  try {
    return (res.headers()['content-disposition'] || '').toLowerCase().includes('attachment');
  } catch {
    return false;
  }
}

function waitWithCap(promise: Promise<void>, capMs: number): Promise<boolean> {
  if (capMs <= 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, capMs);
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

async function flushPageMacrotask(page: Page, capMs = 100): Promise<'ok' | 'navigated' | 'error'> {
  if (isClosed(page) || typeof page.evaluate !== 'function') return 'ok';
  let status: 'ok' | 'navigated' | 'error' = 'ok';
  await waitWithCap(
    page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).then(
      () => { status = 'ok'; },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        status = /execution context was destroyed|most likely because of a navigation|frame was detached/i.test(msg)
          ? 'navigated'
          : 'error';
      },
    ),
    capMs,
  );
  return status;
}

export async function settleAfterAction(
  page: Page,
  action: () => Promise<void>,
  opts?: SettleAfterActionOptions,
): Promise<void> {
  if (!page || typeof page.on !== 'function' || typeof page.off !== 'function') {
    await action();
    return;
  }

  const requestCapMs = opts?.requestCapMs ?? DEFAULT_REQUEST_CAP_MS;
  const navTimeoutMs = opts?.navTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const mainFrame = typeof page.mainFrame === 'function' ? page.mainFrame() : null;

  let acceptingNewRequests = true;
  let fullDocNavStarted = false;
  let mainFrameNavigated = false;
  let pendingNavRequest: Request | null = null;
  let navRequestAbortedOrEmpty = false;
  const redirectNavRequests = new Set<Request>();
  const pendingTriggered = new Set<Request>();
  const trackedOriginals = new Set<Request>();
  const pendingRedirectHandoffs = new Map<Request, ReturnType<typeof setTimeout>>();

  const drainWaiters = new Set<() => void>();
  const navWaiters = new Set<() => void>();

  const notifyDrain = () => {
    if (!acceptingNewRequests && ((pendingTriggered.size === 0 && pendingRedirectHandoffs.size === 0) || fullDocNavStarted)) {
      for (const fn of drainWaiters) fn();
      drainWaiters.clear();
    }
  };

  const notifyNav = () => {
    if (mainFrameNavigated || navRequestAbortedOrEmpty) {
      for (const fn of navWaiters) fn();
      navWaiters.clear();
    }
  };

  const findTrackedRedirectAncestor = (req: Request): Request | null => {
    if (typeof req.redirectedFrom !== 'function') return null;
    let cur = req.redirectedFrom();
    let hops = 0;
    while (cur && hops < 10) {
      if (trackedOriginals.has(cur)) return cur;
      cur = typeof cur.redirectedFrom === 'function' ? cur.redirectedFrom() : null;
      hops++;
    }
    return null;
  };

  const onRequest = (req: Request) => {
    const isMainNav = req.isNavigationRequest() && (!mainFrame || req.frame() === mainFrame);
    if (isMainNav) {
      fullDocNavStarted = true;
      pendingNavRequest = req;
      navRequestAbortedOrEmpty = false;
      notifyDrain();
      return;
    }
    const ancestor = findTrackedRedirectAncestor(req);
    if (!acceptingNewRequests && !ancestor) return;
    if (!isTrackableActionRequest(req)) return;
    if (ancestor) {
      const handoffTimer = pendingRedirectHandoffs.get(ancestor);
      if (handoffTimer) {
        clearTimeout(handoffTimer);
        pendingRedirectHandoffs.delete(ancestor);
      }
    }
    trackedOriginals.add(req);
    pendingTriggered.add(req);
  };

  const onResponse = (res: Response) => {
    const req = res.request();
    if (req === pendingNavRequest) {
      const status = typeof res.status === 'function' ? res.status() : 200;
      if (status >= 300 && status < 400) {
        redirectNavRequests.add(req);
      } else if (isNonCommittingNavResponse(res)) {
        navRequestAbortedOrEmpty = true;
        notifyNav();
      }
      return;
    }
    if (!pendingTriggered.has(req)) return;
    try {
      const headers = res.headers();
      const ct = headers['content-type'] || '';
      if (ct.toLowerCase().includes('text/event-stream')) {
        pendingTriggered.delete(req);
        notifyDrain();
        return;
      }
      const status = typeof res.status === 'function' ? res.status() : 200;
      if (status >= 300 && status < 400 && headers['location'] && !pendingRedirectHandoffs.has(req)) {
        const timer = setTimeout(() => {
          pendingRedirectHandoffs.delete(req);
          notifyDrain();
        }, 120);
        pendingRedirectHandoffs.set(req, timer);
      }
    } catch {
      // Ignore header inspection errors
    }
  };

  const onRequestFinished = (req: Request) => {
    if (pendingTriggered.delete(req)) {
      notifyDrain();
    }
  };

  const onRequestFailed = (req: Request) => {
    if (req === pendingNavRequest && !redirectNavRequests.has(req)) {
      let redirected = false;
      try { redirected = typeof req.redirectedTo === 'function' && req.redirectedTo() !== null; } catch {}
      if (!redirected) {
        navRequestAbortedOrEmpty = true;
        notifyNav();
      }
    }
    if (pendingTriggered.delete(req)) {
      notifyDrain();
    }
  };

  const onFrameNavigated = (frame: Frame) => {
    // Only treat framenavigated as a full-document commit when a main-frame
    // navigation request was actually issued; same-document SPA pushState/hash
    // navigations must still drain any XHR/fetch requests they triggered.
    if ((!mainFrame || frame === mainFrame) && (pendingNavRequest !== null || fullDocNavStarted)) {
      fullDocNavStarted = true;
      mainFrameNavigated = true;
      notifyNav();
      notifyDrain();
    }
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfinished', onRequestFinished);
  page.on('requestfailed', onRequestFailed);
  page.on('framenavigated', onFrameNavigated);

  try {
    await action();
    if (isClosed(page)) return;

    if (!fullDocNavStarted) {
      const flushStatus = await flushPageMacrotask(page);
      if (flushStatus === 'navigated') fullDocNavStarted = true;
    }

    // Freeze the tracked set so background polling loops firing after the action
    // never keep extending the settle wait.
    acceptingNewRequests = false;

    const waitForTriggeredNav = async () => {
      const navStart = Date.now();
      if (pendingNavRequest) {
        await waitUntil(navWaiters, () => mainFrameNavigated || navRequestAbortedOrEmpty, navTimeoutMs);
      }
      if (isClosed(page)) return;
      const remaining = Math.max(0, navTimeoutMs - (Date.now() - navStart));
      if (remaining > 0) {
        await page.waitForLoadState('domcontentloaded', { timeout: remaining }).catch(() => {});
      }
    };

    if (fullDocNavStarted) {
      await waitForTriggeredNav();
      return;
    }

    if (pendingTriggered.size > 0 || pendingRedirectHandoffs.size > 0) {
      const drained = await waitUntil(drainWaiters, () => (pendingTriggered.size === 0 && pendingRedirectHandoffs.size === 0) || fullDocNavStarted, requestCapMs) && !fullDocNavStarted;
      if (isClosed(page)) return;
      if (fullDocNavStarted) {
        await waitForTriggeredNav();
        return;
      }
      if (drained) {
        const postFlush = await flushPageMacrotask(page);
        if (postFlush === 'navigated' || fullDocNavStarted) {
          await waitForTriggeredNav();
        }
      }
    }
  } finally {
    for (const timer of pendingRedirectHandoffs.values()) clearTimeout(timer);
    pendingRedirectHandoffs.clear();
    drainWaiters.clear();
    navWaiters.clear();
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfinished', onRequestFinished);
    page.off('requestfailed', onRequestFailed);
    page.off('framenavigated', onFrameNavigated);
  }
}
