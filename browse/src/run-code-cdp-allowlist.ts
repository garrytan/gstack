/**
 * Deny-default CDP command/event allowlists and field projection for
 * headless `$B run-code`, derived from the pinned playwright-core@1.65.2
 * Step-0 census fixture (browse/test/fixtures/run-code-cdp-census.json).
 *
 * Kept separate from browse/src/cdp-allowlist.ts (which governs the raw
 * user-facing `$B cdp` escape hatch).
 */

/** Root-session (no sessionId) CDP methods synthesized by the relay. */
export const ROOT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'Browser.getVersion',
  'Browser.setDownloadBehavior',
  'Target.setAutoAttach',
  'Target.getTargetInfo',
]);

/** Tab-session (scoped-tab-1) CDP methods permitted from the worker. */
export const TAB_ALLOWED_COMMANDS: ReadonlySet<string> = new Set([
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'DOM.describeNode',
  'DOM.getBoxModel',
  'DOM.getContentQuads',
  'DOM.getFrameOwner',
  'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded',
  'DOM.setFileInputFiles',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setEmulatedMedia',
  'Emulation.setFocusEmulationEnabled',
  'Emulation.setTouchEmulationEnabled',
  'Emulation.setUserAgentOverride',
  'IO.close',
  'IO.read',
  'Input.dispatchDragEvent',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Input.dispatchTouchEvent',
  'Input.insertText',
  'Input.setInterceptDrags',
  'Inspector.enable',
  'Log.enable',
  'Network.enable',
  'Network.getResponseBody',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.bringToFront',
  'Page.captureScreenshot',
  'Page.createIsolatedWorld',
  'Page.enable',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Page.getNavigationHistory',
  'Page.handleJavaScriptDialog',
  'Page.navigate',
  'Page.navigateToHistoryEntry',
  'Page.printToPDF',
  'Page.reload',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Page.setFontFamilies',
  'Page.setInterceptFileChooserDialog',
  'Page.setLifecycleEventsEnabled',
  'Page.stopLoading',
  'Runtime.addBinding',
  'Runtime.callFunctionOn',
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.getProperties',
  'Runtime.releaseObject',
  'Runtime.removeBinding',
  'Runtime.runIfWaitingForDebugger',
  'Target.setAutoAttach',
]);

/** Tab-session CDP events permitted to flow Chromium -> worker (projected). */
export const TAB_ALLOWED_EVENTS: ReadonlySet<string> = new Set([
  'DOM.documentUpdated',
  'Input.dragIntercepted',
  'Log.entryAdded',
  'Network.dataReceived',
  'Network.loadingFailed',
  'Network.loadingFinished',
  'Network.policyUpdated',
  'Network.requestServedFromCache',
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Page.backForwardCacheNotUsed',
  'Page.documentOpened',
  'Page.domContentEventFired',
  'Page.fileChooserOpened',
  'Page.frameAttached',
  'Page.frameClearedScheduledNavigation',
  'Page.frameDetached',
  'Page.frameNavigated',
  'Page.frameRequestedNavigation',
  'Page.frameResized',
  'Page.frameScheduledNavigation',
  'Page.frameStartedLoading',
  'Page.frameStartedNavigating',
  'Page.frameStoppedLoading',
  'Page.javascriptDialogClosed',
  'Page.javascriptDialogOpening',
  'Page.lifecycleEvent',
  'Page.loadEventFired',
  'Page.navigatedWithinDocument',
  'Runtime.bindingCalled',
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Runtime.executionContextCreated',
  'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared',
]);

const SENSITIVE_HEADER_NAMES = new Set([
  'cookie',
  'cookie2',
  'set-cookie',
  'authorization',
  'proxy-authorization',
]);

const DROPPED_SENSITIVE_KEYS = new Set([
  'headersText',
  'requestHeaders',
  'requestHeadersText',
  'associatedCookies',
  'blockedCookies',
  'exemptedCookies',
  'cookiePartitionKey',
  'cookiePartitionKeyOpaque',
  'siteHasCookieInOtherPartition',
]);

/** Scrub cookie/auth headers from a header map, preserving non-sensitive headers. */
export function scrubSensitiveHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (SENSITIVE_HEADER_NAMES.has(k.toLowerCase())) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function projectPostDataEntries(entries: unknown): Array<{ bytes: string }> | undefined {
  if (!Array.isArray(entries)) return undefined;
  const projected: Array<{ bytes: string }> = [];
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && typeof (entry as any).bytes === 'string') {
      projected.push({ bytes: (entry as any).bytes });
    }
  }
  return projected.length > 0 ? projected : undefined;
}

export function projectNetworkRequest(req: any): Record<string, unknown> | undefined {
  if (!req || typeof req !== 'object') return undefined;
  const postDataEntries = projectPostDataEntries(req.postDataEntries);
  return {
    url: req.url,
    method: req.method,
    headers: scrubSensitiveHeaders(req.headers) ?? {},
    ...(req.postData !== undefined ? { postData: req.postData } : {}),
    ...(postDataEntries !== undefined ? { postDataEntries } : {}),
    ...(req.hasPostData !== undefined ? { hasPostData: req.hasPostData } : {}),
    ...(req.initialPriority !== undefined ? { initialPriority: req.initialPriority } : {}),
    ...(req.referrerPolicy !== undefined ? { referrerPolicy: req.referrerPolicy } : {}),
    ...(req.isSameSite !== undefined ? { isSameSite: req.isSameSite } : {}),
  };
}

export function projectNetworkResponse(res: any): Record<string, unknown> | undefined {
  if (!res || typeof res !== 'object') return undefined;
  return {
    url: res.url,
    status: res.status,
    statusText: res.statusText,
    headers: scrubSensitiveHeaders(res.headers) ?? {},
    mimeType: res.mimeType,
    ...(res.charset !== undefined ? { charset: res.charset } : {}),
    ...(res.remoteIPAddress !== undefined ? { remoteIPAddress: res.remoteIPAddress } : {}),
    ...(res.remotePort !== undefined ? { remotePort: res.remotePort } : {}),
    ...(res.fromDiskCache !== undefined ? { fromDiskCache: res.fromDiskCache } : {}),
    ...(res.fromServiceWorker !== undefined ? { fromServiceWorker: res.fromServiceWorker } : {}),
    ...(res.fromPrefetchCache !== undefined ? { fromPrefetchCache: res.fromPrefetchCache } : {}),
    ...(res.encodedDataLength !== undefined ? { encodedDataLength: res.encodedDataLength } : {}),
    ...(res.timing !== undefined ? { timing: res.timing } : {}),
    ...(res.protocol !== undefined ? { protocol: res.protocol } : {}),
    ...(res.securityState !== undefined ? { securityState: res.securityState } : {}),
  };
}

/**
 * Project an allowed tab CDP event onto its explicit allowlist of required
 * Playwright fields, dropping structured cookie fields and raw header text
 * and scrubbing cookie/authorization headers across nested objects.
 */
export function projectCdpEvent(method: string, params: Record<string, any> | undefined): Record<string, any> | null {
  if (!TAB_ALLOWED_EVENTS.has(method)) return null;
  const p = params ?? {};
  switch (method) {
    case 'Network.requestWillBeSent':
      return {
        requestId: p.requestId,
        loaderId: p.loaderId,
        documentURL: p.documentURL,
        request: projectNetworkRequest(p.request),
        timestamp: p.timestamp,
        wallTime: p.wallTime,
        initiator: p.initiator ? { type: p.initiator.type } : { type: 'other' },
        ...(p.redirectHasExtraInfo !== undefined ? { redirectHasExtraInfo: p.redirectHasExtraInfo } : {}),
        ...(p.redirectResponse ? { redirectResponse: projectNetworkResponse(p.redirectResponse) } : {}),
        ...(p.type !== undefined ? { type: p.type } : {}),
        ...(p.frameId !== undefined ? { frameId: p.frameId } : {}),
        ...(p.hasUserGesture !== undefined ? { hasUserGesture: p.hasUserGesture } : {}),
      };
    case 'Network.requestWillBeSentExtraInfo':
      return {
        requestId: p.requestId,
        headers: scrubSensitiveHeaders(p.headers) ?? {},
        ...(p.connectTiming !== undefined ? { connectTiming: p.connectTiming } : {}),
      };
    case 'Network.responseReceived':
      return {
        requestId: p.requestId,
        loaderId: p.loaderId,
        timestamp: p.timestamp,
        type: p.type,
        response: projectNetworkResponse(p.response),
        ...(p.hasExtraInfo !== undefined ? { hasExtraInfo: p.hasExtraInfo } : {}),
        ...(p.frameId !== undefined ? { frameId: p.frameId } : {}),
      };
    case 'Network.responseReceivedExtraInfo':
      return {
        requestId: p.requestId,
        headers: scrubSensitiveHeaders(p.headers) ?? {},
        ...(p.statusCode !== undefined ? { statusCode: p.statusCode } : {}),
        ...(p.resourceIPAddressSpace !== undefined ? { resourceIPAddressSpace: p.resourceIPAddressSpace } : {}),
      };
    case 'Network.dataReceived':
      return {
        requestId: p.requestId,
        timestamp: p.timestamp,
        dataLength: p.dataLength,
        encodedDataLength: p.encodedDataLength,
      };
    case 'Network.loadingFinished':
      return {
        requestId: p.requestId,
        timestamp: p.timestamp,
        encodedDataLength: p.encodedDataLength,
        ...(p.encodedBodyLength !== undefined ? { encodedBodyLength: p.encodedBodyLength } : {}),
      };
    case 'Network.loadingFailed':
      return {
        requestId: p.requestId,
        timestamp: p.timestamp,
        type: p.type,
        errorText: p.errorText,
        ...(p.canceled !== undefined ? { canceled: p.canceled } : {}),
        ...(p.blockedReason !== undefined ? { blockedReason: p.blockedReason } : {}),
      };
    case 'Network.requestServedFromCache':
      return { requestId: p.requestId };
    case 'Network.policyUpdated':
      return {};
    default:
      return p;
  }
}

/** Sanitize a forwarded CDP command response (scrubbing any nested headers/cookie records). */
export function sanitizeCdpResult(result: unknown): Record<string, any> {
  if (!result || typeof result !== 'object') return {};
  const obj = result as Record<string, any>;
  let needsCopy = false;
  for (const k of Object.keys(obj)) {
    if (DROPPED_SENSITIVE_KEYS.has(k) || k === 'headers' || k === 'response' || k === 'redirectResponse' || k === 'request') {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) return obj;
  const clean: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (DROPPED_SENSITIVE_KEYS.has(k)) continue;
    if (k === 'headers') clean[k] = scrubSensitiveHeaders(v) ?? {};
    else if (k === 'response' || k === 'redirectResponse') clean[k] = projectNetworkResponse(v);
    else if (k === 'request') clean[k] = projectNetworkRequest(v);
    else clean[k] = v;
  }
  return clean;
}
