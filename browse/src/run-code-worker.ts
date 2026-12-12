#!/usr/bin/env -S bun --no-env-file --config=/dev/null
/**
 * Out-of-process Playwright worker for headless `$B run-code`.
 *
 * Connects real playwright-core over inherited duplex stdio NDJSON to the
 * browse daemon's single-tab scoped CDP relay. Runs user code inside a clean
 * node:vm realm (accidental-global hygiene, NOT an adversarial OS sandbox)
 * with Aside-compatible helpers and strict single-tab guards.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { settleAfterAction, type SettleAfterActionOptions } from './action-settle';
import {
  RUN_CODE_MAX_ARTIFACT_BYTES,
  RUN_CODE_MAX_ARTIFACT_COUNT,
  RUN_CODE_MAX_LOG_BYTES,
  RUN_CODE_MAX_RESULT_BYTES,
} from './run-code-constants';

const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface WorkerRunMessage {
  kind: 'run';
  script: string;
  timeoutMs: number;
  maxResultBytes?: number;
  maxLogBytes?: number;
  maxArtifactBytes?: number;
  maxArtifactCount?: number;
  artifactsDir: string;
}

interface SavedWorkerArtifact {
  name: string;
  tempPath: string;
  bytes: number;
}

function writeIpc(msg: Record<string, unknown>): void {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch {
    // Parent closed pipe
  }
}

function skipLeadingTrivia(src: string, start: number): number {
  let i = start;
  const n = src.length;
  while (i < n) {
    const ch = src[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function findMatchingCloseParen(src: string, openIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isOnlyOptionalSemicolonAndTrivia(src: string, start: number): boolean {
  let i = skipLeadingTrivia(src, start);
  while (i < src.length && src[i] === ';') {
    i = skipLeadingTrivia(src, i + 1);
  }
  return i >= src.length;
}

function stripTrailingSemicolonsPreservingLines(src: string): string {
  const codeIndices: number[] = [];
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) { quote = null; codeIndices.push(i); }
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (!/\s/.test(c)) codeIndices.push(i);
  }
  let out = src;
  for (let k = codeIndices.length - 1; k >= 0; k--) {
    const idx = codeIndices[k]!;
    if (out[idx] === ';') {
      out = out.slice(0, idx) + ' ' + out.slice(idx + 1);
    } else {
      break;
    }
  }
  return out;
}

/**
 * Strip leading whitespace, JS comments, and outer grouping parens, then
 * deterministically classify whether the script is a function expression
 * (arrow or `function`) vs a top-level async function body. Never evaluates.
 */
export function isFunctionExpressionScript(script: string): boolean {
  let rest = script.slice(skipLeadingTrivia(script, 0));
  while (rest.startsWith('(')) {
    const closeIdx = findMatchingCloseParen(rest, 0);
    if (closeIdx < 0) return false;
    const afterStart = skipLeadingTrivia(rest, closeIdx + 1);
    if (rest.slice(afterStart).startsWith('=>')) return true;
    if (!isOnlyOptionalSemicolonAndTrivia(rest, afterStart)) return false;
    rest = rest.slice(1, closeIdx);
    rest = rest.slice(skipLeadingTrivia(rest, 0));
  }
  if (/^async(?:\s+|(?=\()|(?=\/\*))/.test(rest)) {
    rest = rest.slice(5);
    rest = rest.slice(skipLeadingTrivia(rest, 0));
  }
  if (/^function\b/.test(rest)) return true;
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(rest)) return true;
  if (rest.startsWith('(')) {
    const closeIdx = findMatchingCloseParen(rest, 0);
    if (closeIdx < 0) return false;
    const afterStart = skipLeadingTrivia(rest, closeIdx + 1);
    return rest.slice(afterStart).startsWith('=>');
  }
  return false;
}

/** Compile script inside vm context with 1-line wrapper offset for exact script:LINE:COL reporting. */
export function compileUserScript(script: string, vmContext: vm.Context): {
  fn: (page: Page, helpers: Record<string, unknown>) => Promise<unknown>;
  wrapperPrefixLines: number;
} {
  if (isFunctionExpressionScript(script)) {
    const exprSrc = stripTrailingSemicolonsPreservingLines(script);
    try {
      const compiledExpr = new vm.Script(`(\n${exprSrc}\n)`, { filename: 'script.js' });
      const fn = compiledExpr.runInContext(vmContext);
      if (typeof fn === 'function') return { fn, wrapperPrefixLines: 1 };
      throw new SyntaxError('Function-expression script did not evaluate to a function.');
    } catch (err: any) {
      if (!(err instanceof SyntaxError) || err.message === 'Function-expression script did not evaluate to a function.') {
        throw err;
      }
    }
  }
  const wrapped = `(async (page, helpers) => { const { saveArtifact, snapshot, sleep, settle, openTab, closeTab } = helpers;\n${script}\n})`;
  const compiled = new vm.Script(wrapped, { filename: 'script.js' });
  const fn = compiled.runInContext(vmContext);
  if (typeof fn !== 'function') {
    throw new SyntaxError('Script must evaluate to a function or top-level statements.');
  }
  return { fn, wrapperPrefixLines: 1 };
}

function parseScriptLocation(err: any, wrapperPrefixLines: number): { line?: number; col?: number } {
  const stack = typeof err?.stack === 'string' ? err.stack : '';
  const match = stack.match(/script\.js:(\d+)(?::(\d+))?/);
  if (match) {
    const rawLine = Number(match[1]);
    const line = Math.max(1, rawLine - wrapperPrefixLines);
    const col = match[2] ? Number(match[2]) : undefined;
    return { line, col };
  }
  if (typeof err?.line === 'number' && Number.isFinite(err.line)) {
    return {
      line: Math.max(1, err.line - wrapperPrefixLines),
      col: typeof err?.column === 'number' ? err.column : undefined,
    };
  }
  return {};
}

function extractFailedSelector(message: string): string | undefined {
  const patterns = [
    /waiting for locator\((['"`])([^'"`]+)\1\)/i,
    /locator\((['"`])([^'"`]+)\1\) resolved to \d+ elements/i,
    /waiting for (getBy[A-Za-z]+\([^)\n]+\))/i,
  ];
  for (const re of patterns) {
    const m = message.match(re);
    if (m) return (m[2] ?? m[1])?.slice(0, 160);
  }
  return undefined;
}

function sanitizeForJson(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  const obj = value as any;
  if (typeof obj.toJSON === 'function') {
    const converted = obj.toJSON();
    if (converted !== value) return sanitizeForJson(converted, ancestors);
  }
  if (ancestors.has(obj)) return '[Circular]';
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeForJson(item, ancestors));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined && typeof v !== 'function' && typeof v !== 'symbol') {
        out[k] = sanitizeForJson(v, ancestors);
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

function serializeResultBounded(value: unknown, maxBytes: number): { value: unknown; truncated: boolean } {
  if (value === undefined) return { value: null, truncated: false };
  let jsonStr: string;
  try {
    jsonStr = JSON.stringify(sanitizeForJson(value, new Set()));
  } catch {
    jsonStr = JSON.stringify(String(value));
  }
  if (jsonStr === undefined) return { value: null, truncated: false };
  const bytes = Buffer.byteLength(jsonStr, 'utf8');
  if (bytes <= maxBytes) {
    try { return { value: JSON.parse(jsonStr), truncated: false }; } catch { return { value: String(value), truncated: false }; }
  }
  const notice = `\n[truncated from ${bytes} bytes to ${Math.round(maxBytes / 1024)} KB limit — slice/map the result or save large payloads with saveArtifact("data.json", JSON.stringify(data))]`;
  const keepBytes = Math.max(256, maxBytes - Buffer.byteLength(notice, 'utf8'));
  const slice = Buffer.from(jsonStr, 'utf8').subarray(0, keepBytes).toString('utf8');
  return { value: slice + notice, truncated: true };
}

/**
 * Shadow unsafe Playwright client-side host bypasses (page.request,
 * context.request, path-writing screenshot/pdf, multi-tab lifecycle methods)
 * while leaving the full Page/Locator API surface intact.
 */
function patchPrototypeScreenshot(proto: any, label: string): void {
  if (!proto || proto.__gstackScreenshotPatched || typeof proto.screenshot !== 'function') return;
  const orig = proto.screenshot;
  proto.screenshot = async function patchedScreenshot(this: any, opts?: any) {
    if (opts && typeof opts === 'object' && opts.path !== undefined) {
      throw new Error(`${label}.screenshot({ path }) is disabled in $B run-code; call saveArtifact("elem.png", await ${label}.screenshot()) instead.`);
    }
    return orig.call(this, opts);
  };
  proto.__gstackScreenshotPatched = true;
}

function wrapElementHandleFactory(proto: any, method: string): void {
  if (!proto || typeof proto[method] !== 'function' || proto[`__gstackWrap_${method}`]) return;
  const orig = proto[method];
  proto[method] = async function wrappedElFactory(this: any, ...args: any[]) {
    const res = await orig.apply(this, args);
    if (Array.isArray(res)) {
      for (const item of res) {
        if (item && typeof item === 'object') patchPrototypeScreenshot(Object.getPrototypeOf(item), 'elementHandle');
      }
    } else if (res && typeof res === 'object') {
      const el = typeof res.asElement === 'function' ? res.asElement() : res;
      if (el && typeof el === 'object') patchPrototypeScreenshot(Object.getPrototypeOf(el), 'elementHandle');
      const resProto = Object.getPrototypeOf(res);
      if (resProto && typeof resProto.evaluateHandle === 'function') {
        wrapElementHandleFactory(resProto, 'evaluateHandle');
      }
    }
    return res;
  };
  proto[`__gstackWrap_${method}`] = true;
}

function hardenPlaywrightPage(page: Page, context: BrowserContext): void {
  const blockRequest = () => {
    throw new Error('page.request / context.request are disabled in $B run-code; use page.evaluate(() => fetch(...)) inside the browser tab instead.');
  };
  Object.defineProperty(page, 'request', { get: blockRequest, configurable: true });
  Object.defineProperty(context, 'request', { get: blockRequest, configurable: true });

  const origScreenshot = page.screenshot.bind(page);
  (page as any).screenshot = async (opts?: any) => {
    if (opts && typeof opts === 'object' && opts.path !== undefined) {
      throw new Error('page.screenshot({ path }) is disabled in $B run-code; call saveArtifact("name.png", await page.screenshot()) instead.');
    }
    return origScreenshot(opts);
  };

  const origPdf = page.pdf.bind(page);
  (page as any).pdf = async (opts?: any) => {
    if (opts && typeof opts === 'object' && opts.path !== undefined) {
      throw new Error('page.pdf({ path }) is disabled in $B run-code; call saveArtifact("page.pdf", await page.pdf()) instead.');
    }
    return origPdf(opts);
  };

  // Patch Locator.prototype and wrap ElementHandle-returning methods synchronously
  // (zero extra CDP calls during connect) so chained locators and element handles
  // can never bypass the path-write guard.
  const locProto = Object.getPrototypeOf(page.locator('body'));
  patchPrototypeScreenshot(locProto, 'locator');
  for (const m of ['elementHandle', 'elementHandles', 'evaluateHandle']) {
    wrapElementHandleFactory(locProto, m);
  }
  const frameProto = Object.getPrototypeOf(page.mainFrame());
  for (const m of ['$', '$$', 'waitForSelector', 'evaluateHandle', 'frameElement', 'addScriptTag', 'addStyleTag']) {
    wrapElementHandleFactory(frameProto, m);
  }
  const pageProto = Object.getPrototypeOf(page);
  for (const m of ['$', '$$', 'waitForSelector', 'evaluateHandle', 'addScriptTag', 'addStyleTag']) {
    wrapElementHandleFactory(pageProto, m);
  }

  (page as any).close = async () => {
    throw new Error('page.close() is not supported in single-tab $B run-code; manage tabs outside run-code with $B closetab [id].');
  };
  (context as any).newPage = async () => {
    throw new Error('context.newPage() is not supported in single-tab $B run-code; open tabs outside run-code with $B newtab [url].');
  };
  (context as any).close = async () => {
    throw new Error('context.close() is not supported in single-tab $B run-code.');
  };
}

function buildHelpers(ctx: {
  page: Page;
  artifactsDir: string;
  deadlineAt: number;
  maxArtifactBytes: number;
  maxArtifactCount: number;
  artifacts: SavedWorkerArtifact[];
  getArtifactBytes: () => number;
  addArtifactBytes: (n: number) => void;
}): Record<string, unknown> {
  return {
    async saveArtifact(name: string, data: Buffer | Uint8Array | string) {
      const safeName = String(name);
      if (!ARTIFACT_NAME_RE.test(safeName)) {
        throw new Error(`saveArtifact: invalid filename ${JSON.stringify(safeName)} (letters, digits, . _ - only; no directories or '..').`);
      }
      if (ctx.artifacts.length + 1 > ctx.maxArtifactCount) {
        const err: any = new Error(`Artifact count limit exceeded (${ctx.artifacts.length + 1} > ${ctx.maxArtifactCount} files).`);
        err.code = 'RUN_CODE_ARTIFACT_LIMIT';
        throw err;
      }
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
      const nextBytes = ctx.getArtifactBytes() + buf.length;
      if (nextBytes > ctx.maxArtifactBytes) {
        const err: any = new Error(`Artifact byte limit exceeded (${nextBytes} > ${ctx.maxArtifactBytes} bytes).`);
        err.code = 'RUN_CODE_ARTIFACT_LIMIT';
        throw err;
      }
      const tempPath = path.join(ctx.artifactsDir, `art-${ctx.artifacts.length + 1}-${safeName}`);
      fs.writeFileSync(tempPath, buf, { mode: 0o600 });
      ctx.addArtifactBytes(buf.length);
      ctx.artifacts.push({ name: safeName, tempPath, bytes: buf.length });
      writeIpc({ kind: 'artifact', name: safeName, tempPath, bytes: buf.length });
      return { name: safeName, bytes: buf.length };
    },
    async snapshot(pageOrOpts?: any, maybeOpts?: any) {
      const targetPage: Page = pageOrOpts && typeof pageOrOpts.locator === 'function' ? pageOrOpts : ctx.page;
      const _opts = pageOrOpts && typeof pageOrOpts.locator === 'function' ? maybeOpts : pageOrOpts;
      const tree = await targetPage.locator('body').ariaSnapshot();
      const title = await targetPage.title().catch(() => '');
      return { tree, url: targetPage.url(), title, interactive: Boolean(_opts?.interactive) };
    },
    async sleep(ms: number) {
      const remaining = Math.max(0, ctx.deadlineAt - Date.now());
      const waitMs = Math.max(0, Math.min(Number(ms) || 0, remaining));
      await new Promise<void>((r) => setTimeout(r, waitMs));
    },
    async settle<T = void>(fnOrOpts?: (() => Promise<T>) | SettleAfterActionOptions, opts?: SettleAfterActionOptions): Promise<T> {
      if (typeof fnOrOpts === 'function') {
        let out!: T;
        await settleAfterAction(ctx.page, async () => { out = await fnOrOpts(); }, opts);
        return out;
      }
      await settleAfterAction(ctx.page, async () => {}, fnOrOpts);
      return undefined as T;
    },
    async openTab() {
      throw new Error('openTab() is not supported in single-tab $B run-code. Manage tabs outside run-code with $B newtab [url] and $B tab <id>, then target with --tab-id <N>.');
    },
    async closeTab() {
      throw new Error('closeTab() is not supported in single-tab $B run-code (never a silent no-op). Close tabs outside run-code with $B closetab [id].');
    },
  };
}

function createLogCollector(maxLogBytes: number) {
  const logs: string[] = [];
  let totalBytes = 0;
  let truncated = false;

  const append = (level: string, args: unknown[]) => {
    const line = (level === 'log' ? '' : `[${level}] `) + args.map((a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (totalBytes + bytes > maxLogBytes) {
      if (!truncated) {
        truncated = true;
        logs.push(`[logs truncated at ${Math.round(maxLogBytes / 1024)} KB limit]`);
      }
      return;
    }
    totalBytes += bytes;
    logs.push(line);
  };

  return {
    logs,
    isTruncated: () => truncated,
    consoleObj: {
      log: (...a: unknown[]) => append('log', a),
      info: (...a: unknown[]) => append('info', a),
      warn: (...a: unknown[]) => append('warn', a),
      error: (...a: unknown[]) => append('error', a),
      debug: (...a: unknown[]) => append('debug', a),
    },
  };
}

function createWorkerStdinTransport(): {
  transport: { send(msg: any): void; close(): void; onmessage?: (msg: any) => void; onclose?: (reason?: string) => void };
  runMsgPromise: Promise<WorkerRunMessage>;
} {
  let runResolve!: (msg: WorkerRunMessage) => void;
  const runMsgPromise = new Promise<WorkerRunMessage>((r) => { runResolve = r; });
  const transport: {
    send(msg: any): void;
    close(): void;
    onmessage?: (msg: any) => void;
    onclose?: (reason?: string) => void;
  } = {
    send(msg: any) { writeIpc({ kind: 'cdp', payload: msg }); },
    close() {
      writeIpc({ kind: 'close' });
      queueMicrotask(() => transport.onclose?.('closed'));
    },
  };
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.kind === 'cdp') {
        setImmediate(() => {
          try { Promise.resolve(transport.onmessage?.(msg.payload)).catch(() => {}); } catch {}
        });
      } else if (msg.kind === 'run') {
        setImmediate(() => runResolve(msg as WorkerRunMessage));
      }
    }
  });
  process.stdin.on('end', () => {
    setImmediate(() => {
      transport.onclose?.('stdin eof');
      process.exit(0);
    });
  });
  return { transport, runMsgPromise };
}

async function runWorkerMain(): Promise<void> {
  const artifactsDir = process.env.GSTACK_RUN_CODE_ARTIFACTS_DIR || process.cwd();
  const parentPid = Number(process.env.GSTACK_RUN_CODE_PARENT_PID || 0);
  const parentPoll = parentPid > 1 ? setInterval(() => {
    try { process.kill(parentPid, 0); } catch { process.exit(1); }
  }, 1_000) : null;
  parentPoll?.unref();

  const { transport, runMsgPromise } = createWorkerStdinTransport();

  let browser: any;
  let page: Page;
  let context: BrowserContext;
  try {
    browser = await (chromium as any).connectOverCDP(transport, { isLocal: true, artifactsDir });
    context = browser.contexts()[0];
    page = context?.pages()[0];
    if (!page) throw new Error('No authorized tab attached over scoped CDP.');
    hardenPlaywrightPage(page, context);
  } catch (err: any) {
    writeIpc({
      kind: 'done',
      ok: false,
      phase: 'connect',
      error: { name: err?.name || 'Error', message: err?.message || String(err) },
      logs: [],
      artifacts: [],
    });
    process.exit(0);
  }

  writeIpc({ kind: 'ready' });
  const runMsg = await runMsgPromise;

  const maxLogBytes = runMsg.maxLogBytes ?? RUN_CODE_MAX_LOG_BYTES;
  const maxResultBytes = runMsg.maxResultBytes ?? RUN_CODE_MAX_RESULT_BYTES;
  const maxArtifactBytes = runMsg.maxArtifactBytes ?? RUN_CODE_MAX_ARTIFACT_BYTES;
  const maxArtifactCount = runMsg.maxArtifactCount ?? RUN_CODE_MAX_ARTIFACT_COUNT;
  const deadlineAt = Date.now() + runMsg.timeoutMs;
  const logCollector = createLogCollector(maxLogBytes);
  const artifacts: SavedWorkerArtifact[] = [];
  let artifactBytes = 0;

  const helpers = buildHelpers({
    page,
    artifactsDir: runMsg.artifactsDir || artifactsDir,
    deadlineAt,
    maxArtifactBytes,
    maxArtifactCount,
    artifacts,
    getArtifactBytes: () => artifactBytes,
    addArtifactBytes: (n) => { artifactBytes += n; },
  });

  // Clean node:vm context for accidental-global hygiene (NOT an OS sandbox).
  const vmContext = vm.createContext({
    console: logCollector.consoleObj,
    setTimeout, clearTimeout, setInterval, clearInterval,
    URL, URLSearchParams, TextEncoder, TextDecoder,
    Buffer, Uint8Array, AbortController, AbortSignal,
    structuredClone, atob, btoa,
  }, { codeGeneration: { strings: true, wasm: false } });

  let compiled: ReturnType<typeof compileUserScript>;
  try {
    compiled = compileUserScript(runMsg.script, vmContext);
  } catch (err: any) {
    const loc = parseScriptLocation(err, 1);
    writeIpc({
      kind: 'done',
      ok: false,
      phase: 'syntax',
      error: { name: err?.name || 'SyntaxError', message: err?.message || String(err), ...loc },
      logs: logCollector.logs,
      logsTruncated: logCollector.isTruncated(),
      artifacts,
    });
    await browser.close().catch(() => {});
    process.exit(0);
  }

  // Signal daemon right before executing user code so safe_to_retry flips to false.
  writeIpc({ kind: 'started' });

  try {
    const rawResult = await compiled.fn(page, helpers);
    const bounded = serializeResultBounded(rawResult, maxResultBytes);
    writeIpc({
      kind: 'done',
      ok: true,
      result: bounded.value,
      resultTruncated: bounded.truncated,
      logs: logCollector.logs,
      logsTruncated: logCollector.isTruncated(),
      artifacts,
    });
  } catch (err: any) {
    const loc = parseScriptLocation(err, compiled.wrapperPrefixLines);
    const rawMsg = String(err?.message || err || 'Script error');
    const msg = rawMsg.length > 16_384 ? rawMsg.slice(0, 16_384) + ' [error message truncated]' : rawMsg;
    const phase = err?.code === 'RUN_CODE_ARTIFACT_LIMIT' ? 'artifact_limit' : 'script';
    writeIpc({
      kind: 'done',
      ok: false,
      phase,
      error: {
        name: err?.name || 'Error',
        message: msg,
        ...loc,
        failedSelector: extractFailedSelector(msg),
        frameUrl: (() => { try { return page.isClosed() ? '' : page.url(); } catch { return ''; } })(),
      },
      logs: logCollector.logs,
      logsTruncated: logCollector.isTruncated(),
      artifacts,
    });
  } finally {
    if (parentPoll) clearInterval(parentPoll);
    await browser.close().catch(() => {});
    process.exit(0);
  }
}

if (import.meta.main) {
  void runWorkerMain();
}
