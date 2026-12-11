/**
 * Fast, safe post-action settling for write commands (click, fill, select).
 *
 * Replaces unconditional 2,000ms waitForLoadState('networkidle') calls that
 * stall for the full timeout on pages with active polling or SSE streams.
 *
 * Semantics:
 *   1. If the action triggers a real main-frame navigation, wait for the new
 *      document to commit and reach 'domcontentloaded' (bounded by navTimeoutMs).
 *   2. If the action itself initiates short-lived XHR/fetch requests (excluding
 *      EventSource / text/event-stream), wait for only those specific requests
 *      to finish (bounded by requestCapMs) and flush one page macrotask so
 *      their DOM updates commit before returning.
 *   3. Pre-existing polling loops, SSE streams, and static local interactions
 *      return immediately without waiting for networkidle.
 */

import type { Frame, Page, Request, Response } from 'playwright';

export interface SettleAfterActionOptions {
  /** Max wait for XHR/fetch requests initiated during the action (ms). Default: 400. */
  requestCapMs?: number;
  /** Max wait for a triggered full-page document load (ms). Default: 2000. */
  navTimeoutMs?: number;
}

const DEFAULT_REQUEST_CAP_MS = 600;
const DEFAULT_NAV_TIMEOUT_MS = 2000;

function isClosed(page: Page): boolean {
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
  let navRequestDone = false;
  const pendingTriggered = new Set<Request>();

  let resolveDrained: (() => void) | null = null;
  const drainedPromise = new Promise<void>((resolve) => { resolveDrained = resolve; });

  let resolveNavCommit: (() => void) | null = null;
  const navCommitPromise = new Promise<void>((resolve) => { resolveNavCommit = resolve; });

  const checkDrained = () => {
    if (pendingTriggered.size === 0 || fullDocNavStarted) {
      resolveDrained?.();
    }
  };

  const onRequest = (req: Request) => {
    const isMainNav = req.isNavigationRequest() && (!mainFrame || req.frame() === mainFrame);
    if (isMainNav) {
      fullDocNavStarted = true;
      pendingNavRequest = req;
      navRequestDone = false;
      resolveDrained?.();
      return;
    }
    if (!acceptingNewRequests) return;
    if (!isTrackableActionRequest(req)) return;
    pendingTriggered.add(req);
  };

  const onResponse = (res: Response) => {
    const req = res.request();
    if (!pendingTriggered.has(req)) return;
    try {
      const ct = res.headers()['content-type'] || '';
      if (ct.toLowerCase().includes('text/event-stream')) {
        pendingTriggered.delete(req);
        checkDrained();
      }
    } catch {
      // Ignore header inspection errors
    }
  };

  const onRequestDone = (req: Request) => {
    if (req === pendingNavRequest) {
      navRequestDone = true;
      resolveNavCommit?.();
    }
    if (pendingTriggered.delete(req)) {
      checkDrained();
    }
  };

  const onFrameNavigated = (frame: Frame) => {
    // Only treat framenavigated as a full-document commit when a main-frame
    // navigation request was actually issued; same-document SPA pushState/hash
    // navigations must still drain any XHR/fetch requests they triggered.
    if ((!mainFrame || frame === mainFrame) && (pendingNavRequest !== null || fullDocNavStarted)) {
      fullDocNavStarted = true;
      mainFrameNavigated = true;
      resolveNavCommit?.();
      resolveDrained?.();
    }
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  page.on('requestfinished', onRequestDone);
  page.on('requestfailed', onRequestDone);
  page.on('framenavigated', onFrameNavigated);

  try {
    await action();
    if (isClosed(page)) return;

    // Give click/change handlers one page macrotask to kick off synchronous or
    // microtask-queued fetch()/location changes before closing the capture window.
    if (!fullDocNavStarted) {
      const flushStatus = await flushPageMacrotask(page);
      if (flushStatus === 'navigated') fullDocNavStarted = true;
    }

    // Freeze the tracked set so background polling loops firing after the action
    // never keep extending the settle wait.
    acceptingNewRequests = false;

    const waitForTriggeredNav = async () => {
      const navStart = Date.now();
      if (pendingNavRequest && !mainFrameNavigated && !navRequestDone) {
        await waitWithCap(navCommitPromise, navTimeoutMs);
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

    if (pendingTriggered.size > 0) {
      const drained = await waitWithCap(drainedPromise, requestCapMs);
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
    page.off('request', onRequest);
    page.off('response', onResponse);
    page.off('requestfinished', onRequestDone);
    page.off('requestfailed', onRequestDone);
    page.off('framenavigated', onFrameNavigated);
  }
}
