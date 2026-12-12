/**
 * Single-tab scoped CDP relay for headless `$B run-code`.
 *
 * Security invariants:
 *   1. Deny-default allowlists and allowlist field projection from
 *      run-code-cdp-allowlist.ts (pinned to playwright-core@1.65.2 census).
 *   2. Root commands synthesized locally; tab-level Target.setAutoAttach
 *      replies {} synthetically so Chromium never freezes subframes.
 *   3. Pre-dispatch navigation & popup boundary (dedicated guard CDPSession
 *      with Fetch.enable on Document requests + context.route pre-dispatch
 *      popup interception + pre-forward URL/history/upload/IO validation)
 *      enforces zero TCP arrivals at disallowed destinations.
 *   4. Independent download bridge armed on page.on('download') writes to
 *      artifactsDir/<guid> (capped at 50 MB / 20 files) and emits root
 *      Browser.downloadWillBegin + Browser.downloadProgress only after flush.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Download, Page, Route } from 'playwright';
import { withBoundedCdpSession } from './cdp-bridge';
import { validateReadPath } from './path-security';
import { blockedNavigationReason, validateNavigationUrl } from './url-validation';
import {
  ROOT_ALLOWED_COMMANDS,
  TAB_ALLOWED_COMMANDS,
  TAB_ALLOWED_EVENTS,
  projectCdpEvent,
  sanitizeCdpResult,
  scrubSensitiveHeaders,
} from './run-code-cdp-allowlist';
import {
  RUN_CODE_DETACH_TIMEOUT_MS,
  RUN_CODE_MAX_ARTIFACT_BYTES,
  RUN_CODE_MAX_ARTIFACT_COUNT,
  RUN_CODE_MAX_INBOUND_FRAME_BYTES,
  RUN_CODE_MAX_OUTBOUND_QUEUE_BYTES,
  RUN_CODE_SCOPED_CONTEXT_ID,
  RUN_CODE_SCOPED_SESSION_ID,
  createArtifactBudget,
  type RunCodeArtifactBudget,
} from './run-code-constants';

export {
  ROOT_ALLOWED_COMMANDS,
  TAB_ALLOWED_COMMANDS,
  TAB_ALLOWED_EVENTS,
  projectCdpEvent,
  sanitizeCdpResult,
  scrubSensitiveHeaders,
};

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, any>;
  result?: Record<string, any>;
  error?: { code: number; message: string };
  sessionId?: string;
}

export interface BridgedDownload {
  guid: string;
  suggestedFilename: string;
  url: string;
  tempPath: string;
  bytes: number;
}

export interface NavigationPolicyCheck {
  /** Return a non-null refusal reason to block, or null to allow. */
  checkUrl(url: string): Promise<string | null>;
}

export interface ScopedCdpProxyOptions {
  page: Page;
  artifactsDir: string;
  sendFrame: (frame: CdpMessage) => void;
  getBufferedOutboundBytes?: () => number;
  onBackpressure?: (reason: string, actualBytes: number, limitBytes: number) => void;
  onArtifactLimit?: (reason: string, actual: number, limit: number) => void;
  onNavigationBlocked?: (url: string, reason: string) => void;
  onDispatchedOp?: (method: string) => void;
  navigationPolicy?: NavigationPolicyCheck;
  maxInboundFrameBytes?: number;
  maxOutboundQueueBytes?: number;
  maxArtifactBytes?: number;
  maxArtifactCount?: number;
  detachTimeoutMs?: number;
  initTimeoutMs?: number;
  artifactBudget?: RunCodeArtifactBudget;
  sessionHooks?: { onAttach?: () => void; onDetach?: () => void };
}

export interface ScopedCdpProxyHandle {
  handleInboundRawLine(line: string): void;
  handleInboundMessage(msg: CdpMessage): void;
  fence(): void;
  isFenced(): boolean;
  getDownloads(): BridgedDownload[];
  getBlockedNavigation(): { url: string; reason: string } | null;
  getArtifactLimitError(): string | null;
  terminateRenderer(): Promise<void>;
  drainDownloads(timeoutMs?: number): Promise<void>;
  finalizeDownloads(timeoutMs?: number): Promise<void>;
}

interface ProxyLimits {
  maxInbound: number;
  maxOutbound: number;
  maxArtBytes: number;
  maxArtCount: number;
}

/** Default navigation URL validator combining validateNavigationUrl + blockedNavigationReason. */
export async function defaultCheckNavigationUrl(
  url: string,
  extraCheck?: (url: string) => Promise<string | null> | string | null,
): Promise<string | null> {
  if (!url || url === 'about:blank' || url.startsWith('data:') || url.startsWith('blob:')) {
    return null;
  }
  try {
    await validateNavigationUrl(url);
  } catch (err: any) {
    return err?.message || `Navigation blocked: ${url}`;
  }
  const blocked = await blockedNavigationReason(url);
  if (blocked) return blocked;
  if (extraCheck) {
    const extra = await extraCheck(url);
    if (extra) return extra;
  }
  return null;
}

/**
 * Run `fn` inside a scoped single-tab CDP relay with pre-dispatch navigation
 * & popup guards and an independent download bridge. Acquires both CDP
 * sessions solely through `withBoundedCdpSession` in cdp-bridge.ts.
 */
export async function withScopedCdpProxy<T>(
  opts: ScopedCdpProxyOptions,
  fn: (proxy: ScopedCdpProxyHandle) => Promise<T>,
): Promise<T> {
  const detachTimeoutMs = opts.detachTimeoutMs ?? RUN_CODE_DETACH_TIMEOUT_MS;
  const limits: ProxyLimits = {
    maxInbound: opts.maxInboundFrameBytes ?? RUN_CODE_MAX_INBOUND_FRAME_BYTES,
    maxOutbound: opts.maxOutboundQueueBytes ?? RUN_CODE_MAX_OUTBOUND_QUEUE_BYTES,
    maxArtBytes: opts.maxArtifactBytes ?? RUN_CODE_MAX_ARTIFACT_BYTES,
    maxArtCount: opts.maxArtifactCount ?? RUN_CODE_MAX_ARTIFACT_COUNT,
  };

  const checkUrl = async (url: string): Promise<string | null> => {
    try {
      if (opts.navigationPolicy) return await opts.navigationPolicy.checkUrl(url);
      return await defaultCheckNavigationUrl(url);
    } catch (err: any) {
      return err?.message || `Navigation policy failed closed for ${url}`;
    }
  };

  const attachStartedAt = Date.now();
  const attachDeadlineMs = opts.initTimeoutMs && opts.initTimeoutMs > 0 ? opts.initTimeoutMs : 0;
  let attachCompleted = false;
  let attachTimedOut = false;
  let attachTimer: ReturnType<typeof setTimeout> | null = null;

  const runAttached = async (): Promise<T> => withBoundedCdpSession(opts.page, async (guardCdp) => {
    if (attachTimedOut) return undefined as unknown as T;
    return withBoundedCdpSession(opts.page, async (upstreamCdp) => {
      if (attachTimedOut) return undefined as unknown as T;
      attachCompleted = true;
      if (attachTimer) { clearTimeout(attachTimer); attachTimer = null; }
      const remainingInitMs = attachDeadlineMs > 0
        ? Math.max(1, attachDeadlineMs - (Date.now() - attachStartedAt))
        : opts.initTimeoutMs;
      const state = await initProxySessionWithTimeout(
        { ...opts, initTimeoutMs: remainingInitMs }, upstreamCdp, guardCdp, checkUrl, limits,
      );
      try {
        return await fn(state.handle);
      } finally {
        await state.cleanup();
      }
    }, detachTimeoutMs, opts.sessionHooks);
  }, detachTimeoutMs, opts.sessionHooks);

  if (attachDeadlineMs <= 0) return runAttached();

  const attachedPromise = runAttached();
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    attachTimer = setTimeout(() => {
      if (attachCompleted) return;
      attachTimedOut = true;
      const err: any = new Error(`Scoped CDP proxy attachment exceeded timeout (${attachDeadlineMs} ms).`);
      err.code = 'RUN_CODE_TIMEOUT';
      reject(err);
    }, attachDeadlineMs);
  });
  try {
    return await Promise.race([attachedPromise, timeoutPromise]);
  } catch (err) {
    if (attachTimedOut) void attachedPromise.catch(() => {});
    throw err;
  } finally {
    if (attachTimer) clearTimeout(attachTimer);
  }
}

async function installPreDispatchGuards(
  page: Page,
  guardCdp: any,
  checkUrl: (url: string) => Promise<string | null>,
  recordBlock: (url: string, reason: string) => void,
  rollbackCleanups?: Array<() => Promise<void>>,
): Promise<() => Promise<void>> {
  const onRequestPaused = async (ev: any) => {
    const reqUrl = String(ev?.request?.url || '');
    const reason = await checkUrl(reqUrl);
    if (reason) {
      recordBlock(reqUrl, reason);
      await guardCdp.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    } else {
      await guardCdp.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => {});
    }
  };
  const knownExistingPages = new Set<Page>(page.context().pages());
  const onPopup = (popup: Page) => { popup.close().catch(() => {}); };
  const routeHandler = async (route: Route) => {
    const req = route.request();
    if (!req.isNavigationRequest()) return route.fallback();
    let reqPage: Page | null = null;
    try { reqPage = req.frame().page(); } catch { reqPage = null; }
    const reqUrl = req.url();
    if (reqPage === null) {
      const reason = (await checkUrl(reqUrl)) ?? `Popups are not supported in single-tab run-code (blocked ${reqUrl}).`;
      recordBlock(reqUrl, reason);
      return route.abort('blockedbyclient');
    }
    if (reqPage !== page && !knownExistingPages.has(reqPage)) {
      const opener = await reqPage.opener().catch(() => null);
      if (opener === page) {
        const reason = (await checkUrl(reqUrl)) ?? `Popups are not supported in single-tab run-code (blocked ${reqUrl}).`;
        recordBlock(reqUrl, reason);
        return route.abort('blockedbyclient');
      }
    }
    if (reqPage === page) {
      const reason = await checkUrl(reqUrl);
      if (reason) {
        recordBlock(reqUrl, reason);
        return route.abort('blockedbyclient');
      }
    }
    return route.fallback();
  };

  let fetchEnabled = false;
  let popupAttached = false;
  let routeRegistered = false;
  let disposed = false;
  const bounded = (p: Promise<unknown>, ms = 1_500) => Promise.race([p.catch(() => {}), new Promise<void>((r) => setTimeout(r, ms))]);
  const cleanup = async (skipGrace = false) => {
    disposed = true;
    if (!skipGrace && (popupAttached || routeRegistered)) await new Promise<void>((r) => setTimeout(r, 25));
    if (popupAttached) { popupAttached = false; page.off('popup', onPopup); }
    guardCdp.off('Fetch.requestPaused', onRequestPaused);
    if (routeRegistered) { routeRegistered = false; await bounded(page.context().unroute('**/*', routeHandler)); }
    if (fetchEnabled) { fetchEnabled = false; await bounded(guardCdp.send('Fetch.disable')); }
  };
  rollbackCleanups?.push(() => cleanup(true));

  try {
    guardCdp.on('Fetch.requestPaused', onRequestPaused);
    fetchEnabled = true;
    await guardCdp.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
    });
    if (disposed) { await cleanup(true); throw new Error('Scoped CDP guard install cancelled after Fetch.enable.'); }
    page.on('popup', onPopup);
    popupAttached = true;
    routeRegistered = true;
    await page.context().route('**/*', routeHandler);
    if (disposed) { await cleanup(true); throw new Error('Scoped CDP guard install cancelled after route registration.'); }
    return () => cleanup(false);
  } catch (err) {
    await cleanup(true);
    throw err;
  }
}

async function initProxySessionWithTimeout(
  opts: ScopedCdpProxyOptions,
  upstreamCdp: any,
  guardCdp: any,
  checkUrl: (url: string) => Promise<string | null>,
  limits: ProxyLimits,
): Promise<{ handle: ScopedCdpProxyHandle; cleanup: () => Promise<void> }> {
  const rollbackCleanups: Array<() => Promise<void>> = [];
  if (!opts.initTimeoutMs || opts.initTimeoutMs <= 0) {
    return initProxySession(opts, upstreamCdp, guardCdp, checkUrl, limits, rollbackCleanups);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const initPromise = initProxySession(opts, upstreamCdp, guardCdp, checkUrl, limits, rollbackCleanups);
  try {
    return await Promise.race([
      initPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err: any = new Error(`Scoped CDP proxy initialization exceeded timeout (${opts.initTimeoutMs} ms).`);
          err.code = 'RUN_CODE_TIMEOUT';
          reject(err);
        }, opts.initTimeoutMs);
      }),
    ]);
  } catch (err) {
    if (timedOut) {
      await Promise.race([
        guardCdp.send('Runtime.terminateExecution').catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 500)),
      ]);
    }
    await Promise.allSettled(rollbackCleanups.map((fn) => fn()));
    void initPromise.then((s) => s.cleanup()).catch(() => {});
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function initProxySession(
  opts: ScopedCdpProxyOptions,
  upstreamCdp: any,
  guardCdp: any,
  checkUrl: (url: string) => Promise<string | null>,
  limits: ProxyLimits,
  rollbackCleanups?: Array<() => Promise<void>>,
): Promise<{ handle: ScopedCdpProxyHandle; cleanup: () => Promise<void> }> {
  const frameTree = await upstreamCdp.send('Page.getFrameTree');
  const mainFrameId: string = frameTree.frameTree.frame.id;
  const targetInfoResp = await upstreamCdp.send('Target.getTargetInfo');
  const realTargetId: string = targetInfoResp.targetInfo.targetId;
  const browserVersion = await upstreamCdp.send('Browser.getVersion');

  let fenced = false;
  let blockedNav: { url: string; reason: string } | null = null;
  let artifactLimitError: string | null = null;
  const budget = opts.artifactBudget ?? createArtifactBudget(limits.maxArtCount, limits.maxArtBytes);
  const downloads: BridgedDownload[] = [];
  const activeDownloads = new Set<Download>();
  const pendingDownloads = new Set<Promise<void>>();
  const issuedIoHandles = new Set<string>();

  const recordBlock = (url: string, reason: string) => {
    if (!blockedNav) blockedNav = { url, reason };
    opts.onNavigationBlocked?.(url, reason);
  };

  const emitGuarded = (frame: CdpMessage) => {
    if (fenced) return;
    const serializedBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8') + 1;
    const buffered = opts.getBufferedOutboundBytes?.() ?? 0;
    if (buffered + serializedBytes > limits.maxOutbound) {
      fenced = true;
      opts.onBackpressure?.(
        `Outbound IPC queue exceeded ${Math.round(limits.maxOutbound / (1024 * 1024))} MB limit (${Math.round((buffered + serializedBytes) / (1024 * 1024))} MB queued).`,
        buffered + serializedBytes,
        limits.maxOutbound,
      );
      return;
    }
    opts.sendFrame(frame);
  };

  const cleanupGuards = await installPreDispatchGuards(opts.page, guardCdp, checkUrl, recordBlock, rollbackCleanups);

  const cancelActiveDownloads = () => { for (const dl of activeDownloads) void dl.cancel().catch(() => {}); };
  const onDownload = createDownloadListener({
    artifactsDir: opts.artifactsDir, mainFrameId, budget, activeDownloads, pendingDownloads,
    isFenced: () => fenced, emitGuarded,
    onSaved: (record) => { downloads.push(record); },
    onLimit: (reason, actual, limit) => {
      if (!artifactLimitError) artifactLimitError = reason;
      opts.onArtifactLimit?.(reason, actual, limit);
    },
  });
  opts.page.on('download', onDownload);

  const onUpstreamEvent = (ev: { method: string; params?: Record<string, any> }) => {
    if (fenced) return;
    const projected = projectCdpEvent(ev.method, ev.params);
    if (projected === null) return;
    emitGuarded({ sessionId: RUN_CODE_SCOPED_SESSION_ID, method: ev.method, params: projected });
  };
  upstreamCdp.on('event', onUpstreamEvent);

  const handleInboundMessage = (msg: CdpMessage) => {
    if (fenced) return;
    const { id, method, params, sessionId } = msg;
    if (typeof id !== 'number' || typeof method !== 'string') return;
    if (!sessionId) {
      dispatchRootCommand(id, method, { browserVersion, realTargetId, page: opts.page, emitGuarded });
      return;
    }
    if (sessionId !== RUN_CODE_SCOPED_SESSION_ID) {
      emitGuarded({ id, sessionId, error: { code: -32000, message: `Scoped CDP denied: unknown session ${sessionId}` } });
      return;
    }
    void dispatchTabCommand({
      id, method, params: params ?? {}, sessionId, page: opts.page, upstreamCdp,
      checkUrl, issuedIoHandles, recordBlock, onDispatchedOp: opts.onDispatchedOp,
      emitGuarded, isFenced: () => fenced,
    });
  };

  const handle: ScopedCdpProxyHandle = {
    handleInboundRawLine(line: string) {
      if (fenced) return;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (bytes > limits.maxInbound) {
        fenced = true;
        opts.onBackpressure?.(
          `Inbound worker IPC frame exceeded ${Math.round(limits.maxInbound / (1024 * 1024))} MB limit (${Math.round(bytes / (1024 * 1024))} MB received).`,
          bytes,
          limits.maxInbound,
        );
        return;
      }
      try { handleInboundMessage(JSON.parse(line) as CdpMessage); } catch {}
    },
    handleInboundMessage,
    fence() { fenced = true; cancelActiveDownloads(); },
    isFenced() { return fenced; },
    getDownloads() { return [...downloads]; },
    getBlockedNavigation() { return blockedNav; },
    getArtifactLimitError() { return artifactLimitError; },
    async terminateRenderer() {
      await Promise.race([
        guardCdp.send('Runtime.terminateExecution').catch(() => {}),
        new Promise<void>((r) => setTimeout(r, 500)),
      ]);
    },
    async drainDownloads(timeoutMs = 2_000) {
      if (pendingDownloads.size === 0) return;
      await Promise.race([Promise.allSettled([...pendingDownloads]), new Promise<void>((r) => setTimeout(r, timeoutMs))]);
    },
    async finalizeDownloads(timeoutMs = 1_000) {
      opts.page.off('download', onDownload);
      if (!fenced) await handle.drainDownloads(timeoutMs);
      fenced = true;
      if (activeDownloads.size > 0) {
        const unsettled = activeDownloads.size;
        cancelActiveDownloads();
        await handle.drainDownloads(500);
        if (!artifactLimitError) {
          artifactLimitError = `${unsettled} download(s) did not finish before run teardown and were cancelled.`;
        }
      }
    },
  };

  const cleanup = async () => {
    upstreamCdp.off('event', onUpstreamEvent);
    await handle.finalizeDownloads(1_000);
    await cleanupGuards();
  };

  return { handle, cleanup };
}

function dispatchRootCommand(
  id: number,
  method: string,
  ctx: { browserVersion: any; realTargetId: string; page: Page; emitGuarded: (frame: CdpMessage) => void },
): void {
  if (!ROOT_ALLOWED_COMMANDS.has(method)) {
    ctx.emitGuarded({ id, error: { code: -32000, message: `Scoped CDP denied: root command ${method} is not allowed` } });
    return;
  }
  if (method === 'Browser.getVersion') {
    ctx.emitGuarded({ id, result: ctx.browserVersion });
    return;
  }
  if (method === 'Browser.setDownloadBehavior') {
    ctx.emitGuarded({ id, result: {} });
    return;
  }
  if (method === 'Target.setAutoAttach') {
    ctx.emitGuarded({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: RUN_CODE_SCOPED_SESSION_ID,
        targetInfo: {
          targetId: ctx.realTargetId,
          browserContextId: RUN_CODE_SCOPED_CONTEXT_ID,
          type: 'page',
          title: '',
          url: ctx.page.isClosed() ? 'about:blank' : ctx.page.url(),
          attached: true,
          canAccessOpener: false,
        },
        waitingForDebugger: false,
      },
    });
    ctx.emitGuarded({ id, result: {} });
    return;
  }
  if (method === 'Target.getTargetInfo') {
    ctx.emitGuarded({
      id,
      result: {
        targetInfo: {
          targetId: 'browser',
          type: 'browser',
          title: '',
          url: '',
          attached: true,
          canAccessOpener: false,
        },
      },
    });
  }
}

async function dispatchTabCommand(ctx: {
  id: number;
  method: string;
  params: Record<string, any>;
  sessionId: string;
  page: Page;
  upstreamCdp: any;
  checkUrl: (url: string) => Promise<string | null>;
  issuedIoHandles: Set<string>;
  recordBlock: (url: string, reason: string) => void;
  onDispatchedOp?: (method: string) => void;
  emitGuarded: (frame: CdpMessage) => void;
  isFenced: () => boolean;
}): Promise<void> {
  const { id, method, params, sessionId, emitGuarded } = ctx;
  if (!TAB_ALLOWED_COMMANDS.has(method)) {
    emitGuarded({ id, sessionId, error: { code: -32000, message: `Scoped CDP denied: tab command ${method} is not allowed` } });
    return;
  }
  if (method === 'Target.setAutoAttach') {
    emitGuarded({ id, sessionId, result: {} });
    return;
  }

  const gateError = await validateTabCommandGate(method, params, ctx.page, ctx.upstreamCdp, ctx.checkUrl, ctx.issuedIoHandles, ctx.recordBlock);
  if (gateError) {
    emitGuarded({ id, sessionId, error: { code: -32000, message: gateError } });
    return;
  }
  if (ctx.isFenced()) return;

  ctx.onDispatchedOp?.(method);
  try {
    const raw = await ctx.upstreamCdp.send(method, params);
    if (ctx.isFenced()) return;
    if (method === 'Page.printToPDF' && raw && typeof raw.stream === 'string') {
      ctx.issuedIoHandles.add(raw.stream);
    }
    if (method === 'IO.close' && typeof params.handle === 'string') {
      ctx.issuedIoHandles.delete(params.handle);
    }
    emitGuarded({ id, sessionId, result: sanitizeCdpResult(raw) });
  } catch (err: any) {
    if (ctx.isFenced()) return;
    emitGuarded({ id, sessionId, error: { code: -32000, message: err?.message || String(err) } });
  }
}

async function validateTabCommandGate(
  method: string,
  params: Record<string, any>,
  page: Page,
  upstreamCdp: any,
  checkUrl: (url: string) => Promise<string | null>,
  issuedIoHandles: Set<string>,
  recordBlock: (url: string, reason: string) => void,
): Promise<string | null> {
  if (method === 'Page.navigate') {
    const url = typeof params.url === 'string' ? params.url : '';
    const reason = await checkUrl(url);
    if (reason) {
      recordBlock(url, reason);
      return `Scoped CDP navigation blocked: ${reason}`;
    }
    return null;
  }
  if (method === 'Page.reload') {
    const currentUrl = page.isClosed() ? '' : page.url();
    const reason = await checkUrl(currentUrl);
    if (reason) {
      recordBlock(currentUrl, reason);
      return `Scoped CDP reload blocked: ${reason}`;
    }
    return null;
  }
  if (method === 'Page.navigateToHistoryEntry') {
    const entryId = params.entryId;
    if (typeof entryId !== 'number') return 'Scoped CDP denied: invalid history entryId';
    try {
      const history = await upstreamCdp.send('Page.getNavigationHistory');
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const target = entries.find((e: any) => e?.id === entryId);
      if (!target || typeof target.url !== 'string') {
        return `Scoped CDP history navigation blocked: entry ${entryId} not found`;
      }
      const reason = await checkUrl(target.url);
      if (reason) {
        recordBlock(target.url, reason);
        return `Scoped CDP history navigation blocked: ${reason}`;
      }
    } catch (err: any) {
      return `Scoped CDP history validation failed closed: ${err?.message || String(err)}`;
    }
    return null;
  }
  if (method === 'DOM.setFileInputFiles') {
    const files = params.files;
    if (!Array.isArray(files)) return 'Scoped CDP denied: DOM.setFileInputFiles requires files array';
    for (const f of files) {
      if (typeof f !== 'string') return 'Scoped CDP denied: non-string file path in DOM.setFileInputFiles';
      try {
        validateReadPath(f);
      } catch (err: any) {
        return `Scoped CDP file upload denied: ${err?.message || String(err)}`;
      }
    }
    return null;
  }
  if (method === 'IO.read' || method === 'IO.close') {
    const handle = params.handle;
    if (typeof handle !== 'string' || !issuedIoHandles.has(handle)) {
      return 'Scoped CDP denied: IO handle was not issued by this session';
    }
  }
  return null;
}

function createDownloadListener(ctx: {
  artifactsDir: string;
  mainFrameId: string;
  budget: RunCodeArtifactBudget;
  activeDownloads: Set<Download>;
  pendingDownloads: Set<Promise<void>>;
  isFenced: () => boolean;
  emitGuarded: (frame: CdpMessage) => void;
  onSaved: (record: BridgedDownload) => void;
  onLimit: (reason: string, actual: number, limit: number) => void;
}): (download: Download) => void {
  return (download: Download) => {
    if (ctx.isFenced()) { void download.cancel().catch(() => {}); return; }
    const slot = ctx.budget.tryReserveFile();
    if (!slot.ok) {
      ctx.onLimit(`Download artifact count exceeded limit (${slot.actual} > ${slot.limit} files).`, slot.actual, slot.limit);
      void download.cancel().catch(() => {});
      return;
    }
    ctx.activeDownloads.add(download);
    const task = handleBridgedDownload({
      download, artifactsDir: ctx.artifactsDir, mainFrameId: ctx.mainFrameId, slotIndex: slot.count,
      budget: ctx.budget, isFenced: ctx.isFenced,
      onSaved: ctx.onSaved, onLimit: ctx.onLimit, emitGuarded: ctx.emitGuarded,
    }).finally(() => {
      ctx.activeDownloads.delete(download);
      ctx.pendingDownloads.delete(task);
    });
    ctx.pendingDownloads.add(task);
  };
}

async function streamDownloadBounded(
  download: Download,
  destPath: string,
  budget: RunCodeArtifactBudget,
  isFenced: () => boolean,
): Promise<{ ok: true; bytes: number } | { ok: false; limitExceeded?: { actual: number; limit: number }; streamError?: string }> {
  const readStream = await download.createReadStream();
  if (!readStream) {
    budget.releaseFile(0);
    return { ok: false, streamError: 'Download stream was unavailable or failed before data arrived.' };
  }
  const writeStream = fs.createWriteStream(destPath, { mode: 0o600 });
  let written = 0;
  let limitExceeded: { actual: number; limit: number } | undefined;
  let streamError: string | undefined;
  let aborted = false;

  await new Promise<void>((resolve) => {
    const finish = () => resolve();
    readStream.on('data', (chunk: Buffer | string) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (isFenced()) {
        aborted = true;
        readStream.destroy();
        writeStream.destroy();
        void download.cancel().catch(() => {});
        return;
      }
      const res = budget.tryReserveBytes(buf.length);
      if (!res.ok) {
        aborted = true;
        limitExceeded = { actual: res.actual, limit: res.limit };
        readStream.destroy();
        writeStream.destroy();
        void download.cancel().catch(() => {});
        return;
      }
      written += buf.length;
      if (!writeStream.write(buf)) {
        readStream.pause();
        writeStream.once('drain', () => { if (!aborted) readStream.resume(); });
      }
    });
    readStream.once('end', () => { if (!aborted) writeStream.end(); });
    readStream.once('error', (err: any) => { if (!aborted) streamError = err?.message || 'Download read stream error'; aborted = true; writeStream.destroy(); finish(); });
    writeStream.once('finish', finish);
    writeStream.once('close', finish);
    writeStream.once('error', (err: any) => { if (!aborted) streamError = err?.message || 'Download write stream error'; aborted = true; readStream.destroy(); finish(); });
  });

  if (aborted || isFenced()) {
    budget.releaseFile(written);
    fs.rmSync(destPath, { force: true });
    return { ok: false, limitExceeded, streamError };
  }
  return { ok: true, bytes: written };
}

async function handleBridgedDownload(ctx: {
  download: Download;
  artifactsDir: string;
  mainFrameId: string;
  slotIndex: number;
  budget: RunCodeArtifactBudget;
  isFenced: () => boolean;
  onSaved: (record: BridgedDownload) => void;
  onLimit: (reason: string, actual: number, limit: number) => void;
  emitGuarded: (frame: CdpMessage) => void;
}): Promise<void> {
  const { download, artifactsDir, mainFrameId, slotIndex, budget, isFenced } = ctx;
  const guid = crypto.randomUUID();
  const destPath = path.join(artifactsDir, guid);
  try {
    const res = await streamDownloadBounded(download, destPath, budget, isFenced);
    if (!res.ok) {
      if (res.limitExceeded) {
        ctx.onLimit(
          `Download artifact bytes exceeded limit (${res.limitExceeded.actual} > ${res.limitExceeded.limit} bytes).`,
          res.limitExceeded.actual,
          res.limitExceeded.limit,
        );
      } else if (res.streamError && !isFenced()) {
        ctx.onLimit(`Download failed while streaming: ${res.streamError}`, 0, 0);
      }
      return;
    }
    const suggestedFilename = download.suggestedFilename() || `download-${slotIndex}`;
    const url = download.url();
    ctx.onSaved({ guid, suggestedFilename, url, tempPath: destPath, bytes: res.bytes });
    ctx.emitGuarded({
      method: 'Browser.downloadWillBegin',
      params: { frameId: mainFrameId, guid, url, suggestedFilename },
    });
    ctx.emitGuarded({
      method: 'Browser.downloadProgress',
      params: { guid, totalBytes: res.bytes, receivedBytes: res.bytes, state: 'completed' },
    });
  } catch (err: any) {
    budget.releaseFile(0);
    fs.rmSync(destPath, { force: true });
    if (!isFenced()) {
      ctx.onLimit(`Download failed: ${err?.message || String(err)}`, 0, 0);
    }
  } finally {
    void download.delete().catch(() => {});
  }
}
